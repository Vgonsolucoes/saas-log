import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ExternalOrder as LedgerRow, MarketplaceConnection, Prisma } from '@prisma/client';
import { syncExternalInvoice } from '../fiscal/external-invoice';
import { AuditService } from '../audit/audit.service';
import { AuthContext, systemContext } from '../common/auth';
import { PrismaService } from '../prisma/prisma.service';
import { SalesService } from '../sales/sales.service';
import { ExternalOrder } from './connector';
import { lineFactor, marketplaceLabel, ORDER_BUYER, orderBuyerKey } from './marketplace';

type Tx = Prisma.TransactionClient;

export interface ImportSummary {
  imported: number;
  cancelled: number;
  awaitingPayment: number;
  needsAttention: number;
  unchanged: number;
  /** Saíram antes de a conexão controlar o estoque: ficam só como histórico, sem mexer no saldo. */
  history: number;
}

/** `automatic`: nova tentativa do sistema sobre um pedido pendente (não repete a auditoria quando nada mudou). */
export interface ImportOptions { automatic?: boolean }

type Outcome = keyof ImportSummary;

const date = (v?: string) => { const d = v ? new Date(v) : null; return d && !Number.isNaN(d.getTime()) ? d : null; };
const money = (n?: number) => (n === undefined || !Number.isFinite(n) ? null : n.toFixed(2));

const PAID = new Set(['paid']);
const CANCELLED = new Set(['cancelled', 'invalid']);

const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';

/**
 * Importa pedidos de canais para pedidos de venda do ERP, com idempotência em três camadas:
 * livro `external_orders` (único por conexão+id externo), chave única do pedido (origem+referência) e reservas de estoque
 * com chave por pedido. Importar o mesmo pedido N vezes (webhook duplicado, reconciliação, reprocessamento) é seguro.
 */
@Injectable()
export class OrderImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sales: SalesService,
    private readonly audit: AuditService,
  ) {}

  async importOrders(tenantId: string, connectionId: string, orders: ExternalOrder[], opts: ImportOptions = {}): Promise<ImportSummary> {
    const summary: ImportSummary = { imported: 0, cancelled: 0, awaitingPayment: 0, needsAttention: 0, unchanged: 0, history: 0 };
    for (const o of orders) summary[await this.importOne(tenantId, connectionId, o, opts)]++;
    return summary;
  }

  private async importOne(tenantId: string, connectionId: string, order: ExternalOrder, opts: ImportOptions): Promise<Outcome> {
    const run = () => this.prisma.withContext({ tenantId }, async (tx) => {
      // nota já cancelada no hub antes do processamento: deixa o cancelamento automático da venda seguir
      await this.invoiceFor(tx, tenantId, connectionId, order);
      const outcome = await this.processInTx(tx, tenantId, connectionId, order, opts);
      await this.invoiceFor(tx, tenantId, connectionId, order);
      return outcome;
    });
    try {
      return await run();
    } catch (e) {
      if (isUnique(e)) return run(); // processamento concorrente do mesmo pedido: a segunda execução enxerga o resultado da primeira
      throw e;
    }
  }

  /** A NF-e que o hub emitiu para a venda entra no ERP como emitida (só registro: quem emite, cancela e guarda é o hub). */
  private async invoiceFor(tx: Tx, tenantId: string, connectionId: string, order: ExternalOrder) {
    const invoice = order.details?.invoice;
    if (!invoice?.key) return;
    const ledger = await tx.externalOrder.findUnique({ where: { connectionId_externalId: { connectionId, externalId: order.externalId } }, select: { id: true, salesOrderId: true, channelUpdatedAt: true, orderNumber: true, connection: { select: { provider: true } } } });
    if (!ledger?.salesOrderId) return;
    // leitura mais antiga que a já gravada não volta a situação da nota
    const at = date(order.details?.updatedAt);
    if (ledger.channelUpdatedAt && at && at < ledger.channelUpdatedAt) return;
    const so = await tx.salesOrder.findFirst({ where: { id: ledger.salesOrderId, tenantId }, select: { total: true } });
    await syncExternalInvoice(tx, {
      tenantId, salesOrderId: ledger.salesOrderId, invoice, total: so ? Number(so.total) : order.total,
      origin: { origin: ledger.connection.provider, connectionId, externalOrderId: ledger.id, orderNumber: ledger.orderNumber },
    });
  }

  private async processInTx(tx: Tx, tenantId: string, connectionId: string, order: ExternalOrder, opts: ImportOptions): Promise<Outcome> {
    const ctx = systemContext(tenantId);
    const conn = await tx.marketplaceConnection.findFirst({ where: { id: connectionId, tenantId } });
    if (!conn) throw new NotFoundException('Conexão não encontrada.');
    const ledger = await tx.externalOrder.findUnique({ where: { connectionId_externalId: { connectionId, externalId: order.externalId } } });
    const payload = order as unknown as Prisma.InputJsonValue;
    const d = order.details;
    const source = d?.marketplace ?? conn.provider;
    const ref = d?.number ?? order.externalId;
    const externalStatus = d?.channelStatus ?? order.status;
    const channelAt = date(d?.updatedAt);
    // Leituras podem chegar fora de ordem (nova tentativa, página repetida): a mais antiga nunca desfaz a mais nova.
    if (ledger?.channelUpdatedAt && channelAt && channelAt < ledger.channelUpdatedAt) return 'unchanged';
    // Pendência que o usuário deu como tratada só volta se a situação no canal mudar.
    if (ledger?.resolvedAt && ledger.externalStatus === externalStatus) return 'unchanged';
    const facts = {
      marketplace: source, orderNumber: ref, stage: d?.stage ?? null, statusLabel: d?.statusLabel ?? null, hubOrderId: d?.hubId ?? null, storeId: d?.storeId ?? null, storeName: d?.storeName ?? null,
      orderedAt: date(order.createdAt) ?? ledger?.orderedAt ?? new Date(), paidAt: date(d?.paidAt), channelUpdatedAt: channelAt, total: money(order.total),
      shippingFee: money(d?.shippingFee), discount: money(d?.discount), carrier: d?.carrier ?? null, trackingCode: d?.tracking ?? null, resolvedAt: null, resolvedById: null,
    };
    const save = async (status: string, extra: { reason?: string | null; salesOrderId?: string | null } = {}) => {
      const row = await tx.externalOrder.upsert({
        where: { connectionId_externalId: { connectionId, externalId: order.externalId } },
        create: { tenantId, connectionId, externalId: order.externalId, status, externalStatus, payload, reason: extra.reason ?? null, salesOrderId: extra.salesOrderId ?? null, ...facts },
        update: { status, externalStatus, payload, reason: extra.reason ?? null, ...(extra.salesOrderId !== undefined ? { salesOrderId: extra.salesOrderId } : {}), ...facts },
      });
      if (!ledger || ledger.status !== status || ledger.externalStatus !== externalStatus) {
        await tx.externalOrderEvent.create({ data: { tenantId, externalOrderId: row.id, externalStatus, statusLabel: d?.statusLabel ?? null, status, reason: extra.reason ?? null, channelAt } });
      }
      return row;
    };

    // ── o mesmo pedido já entrou por outra conexão (canal direto, ou a mesma conta reconectada): liga ao pedido que existe, sem nova baixa
    if (!ledger?.salesOrderId) {
      const known = await tx.salesOrder.findUnique({ where: { tenantId_externalSource_externalRef: { tenantId, externalSource: source, externalRef: ref } }, select: { id: true, status: true, approvalReason: true } });
      if (known) {
        const pending = known.status === 'PENDING_APPROVAL';
        await save(pending ? 'NEEDS_ATTENTION' : 'IMPORTED', { salesOrderId: known.id, reason: pending ? known.approvalReason : null });
        return this.processInTx(tx, tenantId, connectionId, order, opts);
      }
    }

    if (d) {
      const hub = await this.hubStage(tx, ctx, conn, order, ledger, save, opts);
      if (hub) return hub;
    }

    // ── cancelado no canal
    if (CANCELLED.has(order.status)) {
      if (ledger?.status === 'CANCELLED') return 'unchanged';
      if (ledger?.salesOrderId) {
        const so = await tx.salesOrder.findFirstOrThrow({ where: { id: ledger.salesOrderId, tenantId } });
        const policy = (conn.config as { cancellationPolicy?: string }).cancellationPolicy ?? 'RELEASE_RESERVATION';
        if (so.status === 'CANCELLED') { await save('CANCELLED', { reason: null }); return 'cancelled'; }
        if (policy === 'MANUAL_REVIEW') { await save('NEEDS_ATTENTION', { reason: `Cancelado no canal; revise o pedido ${so.number} (política: revisão manual).` }); return 'needsAttention'; }
        if (['DRAFT', 'PENDING_APPROVAL', 'CONFIRMED', 'PICKING', 'PACKED'].includes(so.status)) {
          const needsFiscalReview = await tx.fiscalDocument.findFirst({
            where: { tenantId, salesOrderId: so.id, direction: 'EXIT', purpose: 'NORMAL', status: { in: ['AUTHORIZED', 'TRANSMITTING', 'PENDING_CONSULT', 'COMMUNICATION_FAILURE'] } },
            select: { id: true },
          });
          if (needsFiscalReview) {
            await save('NEEDS_ATTENTION', { reason: `Cancelado no canal. Cancele o pedido ${so.number} em Vendas para tratar os documentos fiscais vinculados.` });
            return 'needsAttention';
          }
          await this.sales.cancelInTx(tx, ctx, so.id, 'Cancelado no marketplace');
          await save('CANCELLED', { reason: null });
          return 'cancelled';
        }
        await save('NEEDS_ATTENTION', { reason: `Cancelado no canal, mas o pedido ${so.number} já foi expedido: registre a devolução, se aplicável.` });
        return 'needsAttention';
      }
      await save('CANCELLED', { reason: null });
      return 'cancelled';
    }

    // ── ainda não pago: só registra
    if (!PAID.has(order.status)) {
      if (ledger?.salesOrderId) return 'unchanged';
      await save('AWAITING_PAYMENT', { reason: `Situação no canal: ${order.status || 'desconhecida'}` });
      return 'awaitingPayment';
    }

    // ── pago e já importado: reavalia só se ficou pendente de estoque
    if (ledger?.salesOrderId) {
      const so = await tx.salesOrder.findFirstOrThrow({ where: { id: ledger.salesOrderId, tenantId } });
      if (so.status !== 'PENDING_APPROVAL' || ledger.status !== 'NEEDS_ATTENTION') return 'unchanged';
      const r = await this.sales.confirmExternal(tx, ctx, so.id);
      if (r.confirmed) { await save('IMPORTED', { reason: null }); return 'imported'; }
      await save('NEEDS_ATTENTION', { reason: r.reason });
      return 'needsAttention';
    }

    // ── pago e novo: precisa de depósito, itens vinculados e comprador
    if (!conn.warehouseId) { await save('NEEDS_ATTENTION', { reason: 'Defina o depósito de origem da conexão para importar pedidos.' }); return 'needsAttention'; }
    const items = order.items ?? [];
    if (!items.length) { await save('NEEDS_ATTENTION', { reason: 'Pedido sem itens na resposta do canal.' }); return 'needsAttention'; }

    const merged = new Map<string, { productId: string; quantity: number; unitPrice: number }>();
    const missing: string[] = [];
    for (const it of items) {
      const map = await tx.externalEntityMapping.findUnique({ where: { connectionId_entityType_externalId: { connectionId, entityType: 'LISTING', externalId: it.externalItemId } } });
      const product = map?.internalId
        ? await tx.product.findFirst({ where: { id: map.internalId, tenantId, active: true, kind: 'PHYSICAL' } })
        : it.sku ? await tx.product.findFirst({ where: { tenantId, sku: it.sku, active: true, kind: 'PHYSICAL' } }) : null;
      if (!product || !(it.quantity > 0) || !(it.unitPrice >= 0)) { missing.push(it.sku || it.externalItemId || it.title || '?'); continue; }
      const cur = merged.get(product.id);
      if (d) {
        // Anúncio de pacote: 1 vendido = N unidades do produto. O mesmo produto em duas linhas (ex.: um de brinde) vira uma só, pelo preço médio.
        // Anúncio associado direto no ERP guarda aqui o tamanho do pacote; ligado no hub, quem sabe é o hub.
        const own = Number((map?.metadata as { quantityFactor?: number } | null)?.quantityFactor);
        const factor = map?.internalId && Number.isInteger(own) && own > 0 ? own : await lineFactor(tx, connectionId, source, it);
        const quantity = it.quantity * factor;
        const cents = Math.round(it.unitPrice * 100) * it.quantity + (cur ? Math.round(cur.unitPrice * 100 * cur.quantity) : 0);
        const total = quantity + (cur?.quantity ?? 0);
        merged.set(product.id, { productId: product.id, quantity: total, unitPrice: Math.round(cents / total) / 100 });
        continue;
      }
      if (cur && cur.unitPrice !== it.unitPrice) { missing.push(`${product.sku} (preços diferentes na mesma ordem)`); continue; }
      merged.set(product.id, { productId: product.id, quantity: (cur?.quantity ?? 0) + it.quantity, unitPrice: it.unitPrice });
    }
    if (missing.length) {
      await save('NEEDS_ATTENTION', { reason: `Itens sem vínculo com produto do ERP: ${missing.join(', ')}. Cadastre um produto com o mesmo SKU ou vincule o anúncio ao produto.` });
      return 'needsAttention';
    }
    if (!order.buyer?.id) { await save('NEEDS_ATTENTION', { reason: 'Pedido sem identificação do comprador.' }); return 'needsAttention'; }

    // comprador importado por planilha antes de a venda entrar
    const known = await tx.externalEntityMapping.findFirst({ where: { tenantId, entityType: ORDER_BUYER, externalId: orderBuyerKey(source, ref), internalId: { not: null } }, select: { internalId: true } });
    const customerId = known?.internalId ?? await this.customerFor(tx, tenantId, connectionId, conn.provider, order.buyer, d ? source : undefined);
    const created = await this.sales.createFromExternal(tx, ctx, {
      customerId, warehouseId: conn.warehouseId, source, ref,
      notes: d ? `Pedido ${ref} de ${marketplaceLabel(source)}${d.storeName ? ` (${d.storeName})` : ''}, importado por ${conn.label}` : `Pedido ${order.externalId} importado de ${conn.label}`, items: [...merged.values()],
    });
    const r = await this.sales.confirmExternal(tx, ctx, created.id);
    if (r.confirmed) {
      await this.audit.record(tx, ctx, { action: 'integration.order_imported', entity: 'sales_order', entityId: created.id, metadata: { externalId: order.externalId, connectionId } });
      if (d) { const f = d.stage === 'CANCEL_REQUESTED' ? `O comprador pediu o cancelamento: não envie o pedido ${created.number} até o canal decidir.` : await this.follow(tx, ctx, conn, created.id, d.stage); await save(f ? 'NEEDS_ATTENTION' : 'IMPORTED', { salesOrderId: created.id, reason: f }); return f ? 'needsAttention' : 'imported'; }
      await save('IMPORTED', { salesOrderId: created.id, reason: null });
      return 'imported';
    }
    await save('NEEDS_ATTENTION', { salesOrderId: created.id, reason: r.reason });
    return 'needsAttention';
  }

  /**
   * Regras que só fazem sentido quando o hub informa a etapa do pedido: envio, devolução, cancelamento pedido e o marco de início do
   * controle de estoque. Devolve null para seguir o fluxo comum (cancelamento, pagamento pendente e criação do pedido).
   */
  private async hubStage(
    tx: Tx, ctx: AuthContext, conn: MarketplaceConnection, order: ExternalOrder, ledger: LedgerRow | null,
    save: (status: string, extra?: { reason?: string | null; salesOrderId?: string | null }) => Promise<unknown>, opts: ImportOptions,
  ): Promise<Outcome | null> {
    const tenantId = ctx.tenantId!;
    const d = order.details!;
    const so = ledger?.salesOrderId ? await tx.salesOrder.findFirstOrThrow({ where: { id: ledger.salesOrderId, tenantId }, include: { items: { select: { productId: true, quantity: true } } } }) : null;
    const attention = async (reason: string) => { await save('NEEDS_ATTENTION', { reason }); return 'needsAttention' as const; };

    if (!so) {
      // O que saiu do estoque antes da ativação já não está no saldo do ERP: baixar de novo descontaria duas vezes.
      const cutover = date((conn.config as { stockCutoverAt?: string }).stockCutoverAt);
      const left = ['SHIPPED', 'DELIVERED', 'RETURN'].includes(d.stage) ? date(d.shippedAt) ?? date(d.paidAt) ?? date(order.createdAt) : null;
      if (left && cutover && left < cutover) { await save('HISTORY', { reason: 'Enviado antes de esta conexão controlar o estoque: registrado só para consulta.' }); return 'history'; }
      if (d.stage === 'RETURN') return attention('Devolução ou reembolso de um pedido que não chegou a entrar no ERP: confira se o produto saiu e se voltou ao estoque.');
      return null;
    }

    if (d.stage === 'CANCELLED' || d.stage === 'UNPAID') return null;
    if (d.stage === 'RETURN') {
      if (so.status === 'CANCELLED') { await save('RETURNED'); return 'cancelled'; }
      if (await tx.returnRequest.findFirst({ where: { tenantId, orderId: so.id }, select: { id: true } })) { await save('RETURNED'); return 'unchanged'; }
      return attention(['SHIPPED', 'DELIVERED', 'CLOSED'].includes(so.status)
        ? `Em devolução ou reembolso no canal: quando o produto voltar e for conferido, registre a devolução no pedido ${so.number}.`
        : `Em devolução ou reembolso no canal, mas o pedido ${so.number} ainda não saiu: cancele-o em Vendas para liberar o estoque.`);
    }
    if (so.status === 'CANCELLED') return attention(`O pedido ${so.number} foi cancelado no ERP, mas continua ativo no canal.`);
    if (so.status === 'PENDING_APPROVAL') {
      if (opts.automatic && !(await this.canReserve(tx, tenantId, so))) return 'unchanged';
      const r = await this.sales.confirmExternal(tx, ctx, so.id);
      if (!r.confirmed) return attention(r.reason ?? 'Estoque insuficiente.');
    }
    if (d.stage === 'CANCEL_REQUESTED') return attention(`O comprador pediu o cancelamento: não envie o pedido ${so.number} até o canal decidir.`);
    const reason = await this.follow(tx, ctx, conn, so.id, d.stage);
    if (reason) return attention(reason);
    const changed = ledger!.status !== 'IMPORTED';
    await save('IMPORTED');
    return changed ? 'imported' : 'unchanged';
  }

  /** Leva o pedido do ERP até a etapa em que o canal já está: enviado lá = baixa do físico aqui. Devolve o motivo quando não dá. */
  private async follow(tx: Tx, ctx: AuthContext, conn: MarketplaceConnection, orderId: string, stage: string): Promise<string | null> {
    if ((stage !== 'SHIPPED' && stage !== 'DELIVERED') || (conn.config as { autoShip?: boolean }).autoShip === false) return null;
    const r = await this.sales.followExternal(tx, ctx, orderId, stage);
    return r.ok ? null : `Enviado no canal, mas sem baixa no ERP: ${r.reason}`;
  }

  private async canReserve(tx: Tx, tenantId: string, so: { warehouseId: string; items: { productId: string; quantity: number }[] }) {
    const balances = await tx.stockBalance.findMany({ where: { tenantId, warehouseId: so.warehouseId, productId: { in: so.items.map((i) => i.productId) } } });
    return so.items.every((i) => { const b = balances.find((x) => x.productId === i.productId); return !!b && b.onHand - b.reserved - b.blocked >= i.quantity; });
  }

  private async customerFor(tx: Tx, tenantId: string, connectionId: string, provider: string, buyer: { id: string; nickname?: string }, marketplace?: string): Promise<string> {
    const key = { connectionId_entityType_externalId: { connectionId, entityType: 'BUYER', externalId: buyer.id } };
    const map = await tx.externalEntityMapping.findUnique({ where: key });
    if (map?.internalId) return map.internalId;
    const channel = marketplace ? marketplaceLabel(marketplace) : provider === 'MERCADO_LIVRE' ? 'Mercado Livre' : provider === 'MAGALU' ? 'Magalu' : provider;
    // Conta de hub reconectada: continua usando o cliente da loja que já existe.
    const previous = marketplace ? await tx.externalEntityMapping.findFirst({ where: { tenantId, entityType: 'BUYER', externalId: buyer.id, internalId: { not: null }, connection: { provider } }, select: { internalId: true } }) : null;
    const id = previous?.internalId ?? (await tx.customer.create({ data: { tenantId, kind: 'PF', name: `${channel} — ${buyer.nickname ?? buyer.id}`.slice(0, 200) } })).id;
    await tx.externalEntityMapping.create({ data: { tenantId, connectionId, entityType: 'BUYER', externalId: buyer.id, internalId: id, metadata: { nickname: buyer.nickname ?? null } } });
    return id;
  }

  // ───────────── operação manual ─────────────

  listLedger(ctx: AuthContext, connectionId: string, status?: string) {
    return this.prisma.withContext(ctx, (tx) =>
      tx.externalOrder.findMany({
        where: { tenantId: ctx.tenantId!, connectionId, ...(status ? { status } : {}) },
        orderBy: { updatedAt: 'desc' }, take: 100,
        select: { id: true, externalId: true, status: true, externalStatus: true, reason: true, salesOrderId: true, updatedAt: true },
      }),
    );
  }

  /** Vincula um anúncio do canal (item) a um produto do ERP. */
  mapListing(ctx: AuthContext, connectionId: string, dto: { externalItemId: string; productId: string }) {
    return this.prisma.withContext(ctx, async (tx) => {
      if (!(await tx.marketplaceConnection.findFirst({ where: { id: connectionId, tenantId: ctx.tenantId! }, select: { id: true } }))) throw new NotFoundException('Conexão não encontrada.');
      if (!(await tx.product.findFirst({ where: { id: dto.productId, tenantId: ctx.tenantId!, kind: 'PHYSICAL' }, select: { id: true } }))) throw new BadRequestException('Produto inválido.');
      const key = { connectionId_entityType_externalId: { connectionId, entityType: 'LISTING', externalId: dto.externalItemId } };
      await tx.externalEntityMapping.upsert({
        where: key,
        create: { tenantId: ctx.tenantId!, connectionId, entityType: 'LISTING', externalId: dto.externalItemId, internalId: dto.productId },
        update: { internalId: dto.productId },
      });
      await this.audit.record(tx, ctx, { action: 'integration.listing_mapped', entity: 'marketplace_connection', entityId: connectionId, metadata: { externalItemId: dto.externalItemId, productId: dto.productId } });
      return { ok: true };
    });
  }

  /** Reprocessa pedidos pendentes de atenção (depois de vincular SKU, repor estoque ou definir o depósito). */
  async reprocess(ctx: AuthContext, connectionId: string, ledgerId?: string): Promise<ImportSummary> {
    const rows = await this.prisma.withContext(ctx, (tx) =>
      tx.externalOrder.findMany({ where: { tenantId: ctx.tenantId!, connectionId, status: 'NEEDS_ATTENTION', ...(ledgerId ? { id: ledgerId } : {}) } }),
    );
    if (ledgerId && !rows.length) throw new NotFoundException('Pedido pendente não encontrado.');
    return this.importOrders(ctx.tenantId!, connectionId, rows.map((r) => r.payload as unknown as ExternalOrder));
  }

  /**
   * Recupera pedidos que ficaram pendentes (SKU ainda não vinculado, falta de estoque): tenta de novo os que esperam há mais tempo.
   * `refresh` busca a versão atual no canal, porque um vínculo feito depois não muda o que já foi recebido.
   */
  async recoverPending(tenantId: string, connectionId: string, refresh: (row: LedgerRow) => Promise<ExternalOrder | null>, take = 20): Promise<{ tried: number; recovered: number }> {
    const rows = await this.prisma.withContext({ tenantId }, (tx) =>
      tx.externalOrder.findMany({ where: { tenantId, connectionId, status: 'NEEDS_ATTENTION' }, orderBy: { lastCheckedAt: { sort: 'asc', nulls: 'first' } }, take }));
    let recovered = 0;
    for (const row of rows) {
      const fresh = row.salesOrderId ? null : await refresh(row);
      await this.importOrders(tenantId, connectionId, [fresh ?? (row.payload as unknown as ExternalOrder)], { automatic: true });
      await this.prisma.withContext({ tenantId }, async (tx) => {
        const now = await tx.externalOrder.update({ where: { id: row.id }, data: { lastCheckedAt: new Date() }, select: { status: true } });
        if (now.status !== 'NEEDS_ATTENTION') recovered++;
      });
    }
    return { tried: rows.length, recovered };
  }

  /** Dá uma pendência como tratada fora do sistema (ex.: devolução já acertada). Volta sozinha se a situação no canal mudar. */
  resolve(ctx: AuthContext, ledgerId: string, note: string) {
    return this.prisma.withContext(ctx, async (tx) => {
      const row = await tx.externalOrder.findFirst({ where: { id: ledgerId, tenantId: ctx.tenantId! } });
      if (!row) throw new NotFoundException('Pedido não encontrado.');
      if (row.status !== 'NEEDS_ATTENTION') throw new BadRequestException('Este pedido não tem pendência.');
      const status = row.stage === 'RETURN' ? 'RETURNED' : row.salesOrderId ? 'IMPORTED' : 'HISTORY';
      const reason = `Tratado manualmente: ${note}`;
      await tx.externalOrder.update({ where: { id: row.id }, data: { status, reason, resolvedAt: new Date(), resolvedById: ctx.userId } });
      await tx.externalOrderEvent.create({ data: { tenantId: ctx.tenantId!, externalOrderId: row.id, externalStatus: row.externalStatus, statusLabel: row.statusLabel, status, reason } });
      await this.audit.record(tx, ctx, { action: 'integration.order_resolved', entity: 'external_order', entityId: row.id, metadata: { orderNumber: row.orderNumber, marketplace: row.marketplace, previous: row.reason, note } });
      return { id: row.id, status };
    });
  }
}

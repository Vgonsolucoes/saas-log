import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, StreamableFile } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { AuthContext, CurrentAuth, RequirePermissions } from '../common/auth';
import { isValidCnpj, onlyDigits } from '../common/cnpj';
import { normalizePhone } from '../lookup/lookup';
import { PAYMENT_CODE } from '../fiscal/focus-nfe.provider';
import { MARKETPLACE_FISCAL_KEY, marketplaceFiscal, MarketplaceFiscalConfig } from '../fiscal/intermediary';
import { marketplaceInvoiceBlock, SHARED_BUYER_PREFIX } from '../fiscal/marketplace-invoice';
import { IbgeService } from '../fiscal/sefaz/ibge';
import { toXlsx } from '../reports/export';
import { PrismaService } from '../prisma/prisma.service';
import { BuyerError, BuyerRow, mapBuyers, MAX_BUYER_ROWS, readTable, SheetError } from './buyer-sheet';
import { ExternalOrder } from './connector';
import { marketplaceLabel, ORDER_BUYER, orderBuyerKey } from './marketplace';
import { OrderImportService } from './order-import.service';

type Tx = Prisma.TransactionClient;
const PAGE = 50;
const LIVE_STAGES = ['PAID', 'SHIPPED', 'DELIVERED'];
/** Depois daqui o destinatário já foi para a SEFAZ (ou pode ter ido): o comprador não muda mais. */
const EDITABLE_DOC = ['DRAFT', 'PENDING_VALIDATION', 'READY_TO_TRANSMIT', 'REJECTED'];

export type InvoicingState = 'ITEMS' | 'BUYER' | 'ORDER' | 'PREPARE' | 'FIX' | 'TRANSMIT' | 'CONSULT' | 'DONE' | 'EXTERNAL';

const isDone = (s: InvoicingState) => s === 'DONE' || s === 'EXTERNAL';

class InvoicingQuery {
  @IsOptional() @IsIn(['TODO', 'DONE', 'ITEMS', 'BUYER', 'ORDER', 'PREPARE', 'FIX', 'TRANSMIT']) view?: string;
  @IsOptional() @IsString() @MaxLength(100) q?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1000) page?: number;
}
class BuyersDto {
  @IsString() @MaxLength(5_000_000) fileBase64: string;
  @IsBoolean() dryRun: boolean;
}
class MapItemDto {
  @Type(() => Number) @IsInt() @Min(0) @Max(499) index: number;
  @IsUUID() productId: string;
  @Type(() => Number) @IsInt() @Min(1) @Max(1000) quantityFactor: number;
}
class IntermediaryDto {
  @IsString() @Length(2, 40) marketplace: string;
  @IsString() @MaxLength(20) cnpj: string;
  @IsString() @MaxLength(60) sellerId: string;
}
class FiscalConfigDto {
  @IsIn(Object.keys(PAYMENT_CODE)) paymentMethod: string;
  @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => IntermediaryDto) intermediaries: IntermediaryDto[];
}

interface Located { row: BuyerRow; id: string; connectionId: string; marketplace: string; salesOrderId: string | null; status: string; payload: Prisma.JsonValue }

/** Notas das vendas de marketplace emitidas pelo ERP: o que falta em cada venda, comprador por planilha, associação de itens e dados do intermediador. */
@Injectable()
export class MarketplaceInvoicingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly importer: OrderImportService,
    private readonly ibge: IbgeService,
  ) {}

  // ───────────── fila de notas ─────────────

  private async queue(tx: Tx, tenantId: string, q: { q?: string }) {
    const orders = await tx.externalOrder.findMany({
      where: {
        tenantId, stage: { in: LIVE_STAGES }, status: { in: ['IMPORTED', 'NEEDS_ATTENTION'] }, marketplace: { not: 'LOJEXA' }, orderedAt: { gte: new Date(Date.now() - 60 * 86_400_000) },
        ...(q.q?.trim() ? { orderNumber: { contains: q.q.trim(), mode: 'insensitive' as const } } : {}),
      },
      orderBy: [{ orderedAt: 'desc' }, { id: 'asc' }], take: 3000,
      select: { id: true, marketplace: true, orderNumber: true, storeName: true, orderedAt: true, total: true, reason: true, payload: true, salesOrder: { select: { id: true, number: true, status: true, customerId: true, customer: { select: { name: true, city: true, state: true } } } } },
    });
    const saleIds = orders.flatMap((o) => (o.salesOrder ? [o.salesOrder.id] : []));
    const docs = saleIds.length ? await tx.fiscalDocument.findMany({
      where: { tenantId, salesOrderId: { in: saleIds }, direction: 'EXIT', purpose: 'NORMAL', NOT: { status: 'CANCELLED' } }, orderBy: { createdAt: 'desc' },
      select: { id: true, salesOrderId: true, status: true, number: true, series: true, issues: true },
    }) : [];
    const docOf = new Map(docs.map((d) => [d.salesOrderId!, d]));
    const shared = new Set((await tx.externalEntityMapping.findMany({ where: { tenantId, entityType: 'BUYER', externalId: { startsWith: SHARED_BUYER_PREFIX }, internalId: { not: null } }, select: { internalId: true } })).map((m) => m.internalId!));
    const buyers = new Set((await tx.externalEntityMapping.findMany({ where: { tenantId, entityType: ORDER_BUYER, internalId: { not: null } }, select: { externalId: true } })).map((m) => m.externalId));
    const seen = new Set<string>();
    const rows = [];
    for (const o of orders) {
      const key = orderBuyerKey(o.marketplace, o.orderNumber);
      if (seen.has(key)) continue; // o mesmo pedido lido por duas conexões
      seen.add(key);
      const doc = o.salesOrder ? docOf.get(o.salesOrder.id) : undefined;
      const buyerReady = buyers.has(key) || (!!o.salesOrder && !shared.has(o.salesOrder.customerId));
      const external = marketplaceInvoiceBlock({ payload: o.payload, sharedBuyer: false });
      const issues = ((doc?.issues ?? []) as { severity: string; message: string }[]).filter((i) => i.severity === 'BLOCKING').map((i) => i.message);
      const state: InvoicingState = doc?.status === 'AUTHORIZED' ? 'DONE' : external ? 'EXTERNAL'
        : !o.salesOrder ? 'ITEMS' : ['PENDING_APPROVAL', 'DRAFT', 'CANCELLED'].includes(o.salesOrder.status) ? 'ORDER'
        : !buyerReady ? 'BUYER' : !doc ? 'PREPARE'
        : doc.status === 'READY_TO_TRANSMIT' ? 'TRANSMIT' : ['PENDING_VALIDATION', 'DRAFT', 'REJECTED'].includes(doc.status) ? 'FIX' : 'CONSULT';
      rows.push({
        id: o.id, marketplace: o.marketplace, marketplaceLabel: marketplaceLabel(o.marketplace), orderNumber: o.orderNumber, storeName: o.storeName, orderedAt: o.orderedAt, total: o.total === null ? null : Number(o.total),
        salesOrderId: o.salesOrder?.id ?? null, salesOrderNumber: o.salesOrder?.number ?? null, state, buyerReady,
        buyer: o.salesOrder && buyerReady && !shared.has(o.salesOrder.customerId) ? [o.salesOrder.customer.name, [o.salesOrder.customer.city, o.salesOrder.customer.state].filter(Boolean).join('/')].filter(Boolean).join(' · ') : null,
        document: doc ? { id: doc.id, status: doc.status, number: doc.number, series: doc.series } : null,
        detail: state === 'FIX' ? issues : state === 'EXTERNAL' && external ? [external] : !['ITEMS', 'ORDER'].includes(state) || !o.reason ? [] : [o.reason.startsWith('Itens sem vínculo') ? 'O ERP ainda não sabe qual produto é este anúncio.' : o.reason],
      });
    }
    return rows;
  }

  list(ctx: AuthContext, q: InvoicingQuery) {
    return this.prisma.withContext(ctx, async (tx) => {
      const rows = await this.queue(tx, ctx.tenantId!, q);
      const counts: Record<string, number> = { TODO: 0, DONE: 0, ITEMS: 0, BUYER: 0, ORDER: 0, PREPARE: 0, FIX: 0, TRANSMIT: 0 };
      for (const r of rows) { counts[isDone(r.state) ? 'DONE' : 'TODO']++; if (!isDone(r.state) && r.state in counts) counts[r.state]++; }
      const view = q.view ?? 'TODO';
      const chosen = rows.filter((r) => (view === 'DONE' ? isDone(r.state) : view === 'TODO' ? !isDone(r.state) : r.state === view));
      const page = q.page ?? 1;
      return { total: chosen.length, page, pageSize: PAGE, counts, items: chosen.slice((page - 1) * PAGE, page * PAGE) };
    }, 30_000);
  }

  // ───────────── compradores por planilha ─────────────

  /** `dryRun`: confere tudo sem gravar. Cada linha boa vira cliente e passa a ser o destinatário da venda daquele pedido. */
  async buyers(ctx: AuthContext, dto: BuyersDto) {
    let parsed: { rows: BuyerRow[]; errors: BuyerError[] };
    try { parsed = mapBuyers(readTable(new Uint8Array(Buffer.from(dto.fileBase64, 'base64')))); } catch (e) { if (e instanceof SheetError) throw new BadRequestException(e.message); throw e; }
    const { rows, errors } = parsed;
    for (const uf of new Set(rows.map((r) => r.state))) await this.ibge.warm(uf);

    const located = await this.prisma.withContext(ctx, (tx) => this.locate(tx, ctx.tenantId!, rows, errors));
    const ready: { line: number; orderNumber: string; marketplace: string; name: string; warning: string | null }[] = [];
    for (const l of located) {
      const warning = this.ibge.lookup(l.row.city, l.row.state) ? null : `Cidade "${l.row.city}/${l.row.state}" não encontrada no IBGE: confira a escrita, senão a nota fica bloqueada.`;
      try {
        // uma transação por pedido: um problema em uma linha não desfaz as outras
        await this.prisma.withContext(ctx, (tx) => this.assign(tx, ctx, l, dto.dryRun));
        ready.push({ line: l.row.line, orderNumber: l.row.orderNumber, marketplace: marketplaceLabel(l.marketplace), name: l.row.name, warning });
      } catch (e) {
        if (!(e instanceof ConflictException)) throw e;
        errors.push({ line: l.row.line, orderNumber: l.row.orderNumber, message: e.message });
      }
    }
    if (!dto.dryRun && ready.length) {
      await this.prisma.withContext(ctx, (tx) => this.audit.record(tx, ctx, { action: 'marketplace.buyers_imported', entity: 'customer', metadata: { orders: ready.length, rejected: errors.length } }));
    }
    return { committed: !dto.dryRun, ready, errors: errors.sort((a, b) => a.line - b.line) };
  }

  /** Planilha com os pedidos que esperam o comprador: o número já vai como texto (o Excel arredondaria o do TikTok) e só falta preencher o resto. */
  async template(ctx: AuthContext): Promise<Buffer> {
    const rows = await this.prisma.withContext(ctx, (tx) => this.queue(tx, ctx.tenantId!, {}), 30_000);
    const labels = ['Pedido', 'Marketplace', 'Nome', 'CPF/CNPJ', 'CEP', 'Endereço', 'Número', 'Complemento', 'Bairro', 'Cidade', 'UF', 'Telefone', 'E-mail'];
    const waiting = rows.filter((r) => !r.buyerReady && !isDone(r.state)).slice(0, MAX_BUYER_ROWS);
    return toXlsx('Compradores', labels.map((label) => ({ key: label, label })), waiting.map((r) => ({ Pedido: r.orderNumber, Marketplace: r.marketplaceLabel })));
  }

  private async locate(tx: Tx, tenantId: string, rows: BuyerRow[], errors: BuyerError[]): Promise<Located[]> {
    const found = rows.length ? await tx.externalOrder.findMany({
      where: { tenantId, orderNumber: { in: rows.map((r) => r.orderNumber) } }, orderBy: [{ salesOrderId: { sort: 'asc', nulls: 'last' } }, { updatedAt: 'desc' }],
      select: { id: true, connectionId: true, marketplace: true, orderNumber: true, salesOrderId: true, status: true, payload: true },
    }) : [];
    const out: Located[] = [];
    for (const row of rows) {
      const hits = found.filter((f) => f.orderNumber === row.orderNumber);
      const reject = (message: string) => errors.push({ line: row.line, orderNumber: row.orderNumber, message });
      if (!hits.length) { reject('pedido não encontrado no ERP: busque os pedidos em Marketplaces → Pedidos e confira o número'); continue; }
      if (new Set(hits.map((h) => h.marketplace)).size > 1) { reject('este número existe em mais de um marketplace: informe o comprador pelo cadastro de clientes'); continue; }
      const o = hits[0];
      if (o.status === 'CANCELLED') { reject('pedido cancelado no marketplace'); continue; }
      const external = marketplaceInvoiceBlock({ payload: o.payload, sharedBuyer: false });
      if (external) { reject(external); continue; }
      out.push({ row, id: o.id, connectionId: o.connectionId, marketplace: o.marketplace, salesOrderId: o.salesOrderId, status: o.status, payload: o.payload });
    }
    return out;
  }

  private async assign(tx: Tx, ctx: AuthContext, l: Located, dryRun: boolean) {
    const tenantId = ctx.tenantId!;
    if (l.salesOrderId) {
      await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${l.salesOrderId}::uuid AND tenant_id = ${tenantId}::uuid FOR UPDATE`;
      const so = await tx.salesOrder.findFirstOrThrow({ where: { id: l.salesOrderId, tenantId }, select: { status: true } });
      if (so.status === 'CANCELLED') throw new ConflictException('a venda foi cancelada no ERP');
      const docs = await tx.fiscalDocument.findMany({ where: { tenantId, salesOrderId: l.salesOrderId, direction: 'EXIT', NOT: { status: 'CANCELLED' } }, select: { status: true } });
      if (docs.some((d) => !EDITABLE_DOC.includes(d.status))) throw new ConflictException('a nota desta venda já foi enviada: o comprador não pode mais mudar');
    }
    if (dryRun) return;

    const { row } = l;
    const address = { zipCode: row.zipCode, street: row.street, number: row.number, district: row.district, city: row.city, state: row.state, ibgeCode: this.ibge.lookup(row.city, row.state) };
    const contact = { ...(row.phone && normalizePhone(row.phone) ? { phone: normalizePhone(row.phone) } : {}), ...(row.email ? { email: row.email } : {}) };
    const existing = await tx.customer.findUnique({ where: { tenantId_document: { tenantId, document: row.document } } });
    let customerId: string;
    if (!existing) {
      // sem avisos automáticos: o contato com o comprador é pelo canal, não pelo ERP
      customerId = (await tx.customer.create({ data: { tenantId, kind: row.document.length === 14 ? 'PJ' : 'PF', name: row.name, document: row.document, ...address, ...contact, notifyOptOut: true } })).id;
    } else {
      customerId = existing.id;
      const fromMarketplace = await tx.externalEntityMapping.findFirst({ where: { tenantId, entityType: ORDER_BUYER, internalId: existing.id }, select: { id: true } });
      const complete = !!(existing.street && existing.city && existing.state && existing.zipCode);
      // cliente que a empresa cadastrou com endereço: a planilha não o reescreve
      if (fromMarketplace || !complete) await tx.customer.update({ where: { id: existing.id }, data: { ...address, ...(fromMarketplace ? contact : {}) } });
    }
    const externalId = orderBuyerKey(l.marketplace, row.orderNumber);
    await tx.externalEntityMapping.upsert({
      where: { connectionId_entityType_externalId: { connectionId: l.connectionId, entityType: ORDER_BUYER, externalId } },
      create: { tenantId, connectionId: l.connectionId, entityType: ORDER_BUYER, externalId, internalId: customerId }, update: { internalId: customerId },
    });
    if (l.salesOrderId) {
      await tx.salesOrder.update({ where: { id: l.salesOrderId }, data: { customerId } });
      await tx.financialTitle.updateMany({ where: { tenantId, origin: 'SALES_ORDER', originRef: { startsWith: `${l.salesOrderId}:` }, customerId: { not: null } }, data: { customerId, counterpartyName: row.name } });
      // nota já preparada com o comprador antigo: precisa ser conferida de novo antes de transmitir
      await tx.fiscalDocument.updateMany({ where: { tenantId, salesOrderId: l.salesOrderId, direction: 'EXIT', status: { in: EDITABLE_DOC } }, data: { recipientDoc: row.document, status: 'PENDING_VALIDATION' } });
      await this.audit.record(tx, ctx, { action: 'marketplace.buyer_assigned', entity: 'sales_order', entityId: l.salesOrderId, metadata: { customerId, orderNumber: row.orderNumber, marketplace: l.marketplace } });
    }
  }

  // ───────────── itens sem produto ─────────────

  /** Associa o anúncio de um item ao produto do ERP, sem mexer no hub. Vale para os próximos pedidos e reprocessa os pendentes com o mesmo anúncio. */
  async mapItem(ctx: AuthContext, id: string, dto: MapItemDto) {
    const tenantId = ctx.tenantId!;
    const { connectionId, payloads } = await this.prisma.withContext(ctx, async (tx) => {
      const o = await tx.externalOrder.findFirst({ where: { id, tenantId }, select: { connectionId: true, payload: true } });
      if (!o) throw new NotFoundException('Pedido não encontrado.');
      const item = (o.payload as unknown as ExternalOrder).items?.[dto.index];
      if (!item) throw new NotFoundException('Item não encontrado no pedido.');
      if (!item.externalItemId.startsWith('anuncio:')) throw new ConflictException('Este item já está ligado a um SKU no hub: associe o produto em Produtos e anúncios.');
      const product = await tx.product.findFirst({ where: { id: dto.productId, tenantId, active: true, kind: 'PHYSICAL' }, select: { id: true, sku: true } });
      if (!product) throw new BadRequestException('Produto inválido ou inativo.');
      const data = { internalId: product.id, metadata: { quantityFactor: dto.quantityFactor } };
      await tx.externalEntityMapping.upsert({
        where: { connectionId_entityType_externalId: { connectionId: o.connectionId, entityType: 'LISTING', externalId: item.externalItemId } },
        create: { tenantId, connectionId: o.connectionId, entityType: 'LISTING', externalId: item.externalItemId, ...data }, update: data,
      });
      await this.audit.record(tx, ctx, { action: 'integration.listing_mapped', entity: 'marketplace_connection', entityId: o.connectionId, metadata: { externalItemId: item.externalItemId, productId: product.id, sku: product.sku, quantityFactor: dto.quantityFactor } });
      const rows = await tx.$queryRaw<{ payload: unknown }[]>`
        SELECT payload FROM external_orders WHERE tenant_id = ${tenantId}::uuid AND connection_id = ${o.connectionId}::uuid AND status = 'NEEDS_ATTENTION' AND sales_order_id IS NULL
          AND payload->'items' @> ${JSON.stringify([{ externalItemId: item.externalItemId }])}::jsonb ORDER BY ordered_at LIMIT 50`;
      return { connectionId: o.connectionId, payloads: rows.map((r) => r.payload as ExternalOrder) };
    });
    const summary = await this.importer.importOrders(tenantId, connectionId, payloads);
    return { reprocessed: payloads.length, imported: summary.imported };
  }

  // ───────────── dados para a nota ─────────────

  config(ctx: AuthContext) {
    return this.prisma.withContext(ctx, async (tx) => {
      const cfg = await marketplaceFiscal(tx, ctx.tenantId!);
      const used = await tx.externalOrder.findMany({ where: { tenantId: ctx.tenantId!, marketplace: { not: 'LOJEXA' } }, distinct: ['marketplace'], select: { marketplace: true } });
      const names = [...new Set(['SHOPEE', 'TIKTOK_SHOP', ...used.map((u) => u.marketplace), ...Object.keys(cfg.intermediaries)])];
      return { paymentMethod: cfg.paymentMethod, intermediaries: names.map((m) => ({ marketplace: m, label: marketplaceLabel(m), cnpj: cfg.intermediaries[m]?.cnpj ?? '', sellerId: cfg.intermediaries[m]?.sellerId ?? '' })) };
    });
  }

  async saveConfig(ctx: AuthContext, dto: FiscalConfigDto) {
    const intermediaries: MarketplaceFiscalConfig['intermediaries'] = {};
    for (const i of dto.intermediaries) {
      const cnpj = onlyDigits(i.cnpj);
      const sellerId = i.sellerId.trim();
      if (!cnpj && !sellerId) continue;
      if (!isValidCnpj(cnpj)) throw new BadRequestException(`${marketplaceLabel(i.marketplace)}: CNPJ da plataforma inválido.`);
      if (sellerId.length < 2) throw new BadRequestException(`${marketplaceLabel(i.marketplace)}: informe o cadastro da sua loja na plataforma.`);
      intermediaries[i.marketplace] = { cnpj, sellerId };
    }
    await this.prisma.withContext(ctx, async (tx) => {
      const value = { paymentMethod: dto.paymentMethod, intermediaries } as unknown as Prisma.InputJsonValue;
      const key = { tenantId: ctx.tenantId!, key: MARKETPLACE_FISCAL_KEY };
      await tx.tenantSetting.upsert({ where: { tenantId_key: key }, create: { ...key, value }, update: { value } });
      await this.audit.record(tx, ctx, { action: 'fiscal.marketplace_config_saved', entity: 'tenant_setting', metadata: { paymentMethod: dto.paymentMethod, intermediaries: JSON.parse(JSON.stringify(intermediaries)) } });
    });
    return this.config(ctx);
  }
}

@Controller('marketplaces/invoicing')
export class MarketplaceInvoicingController {
  constructor(private readonly svc: MarketplaceInvoicingService) {}

  @Get() @RequirePermissions('integrations.view', 'fiscal.view')
  list(@CurrentAuth() ctx: AuthContext, @Query() q: InvoicingQuery) { return this.svc.list(ctx, q); }

  @Post('buyers') @HttpCode(200) @RequirePermissions('fiscal.emit', 'customers.manage')
  buyers(@CurrentAuth() ctx: AuthContext, @Body() dto: BuyersDto) { return this.svc.buyers(ctx, dto); }

  @Get('buyers/template') @RequirePermissions('integrations.view', 'fiscal.view')
  async template(@CurrentAuth() ctx: AuthContext) {
    return new StreamableFile(await this.svc.template(ctx), { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', disposition: 'attachment; filename="compradores-pendentes.xlsx"' });
  }

  @Post('orders/:id/map-item') @HttpCode(200) @RequirePermissions('integrations.manage')
  mapItem(@CurrentAuth() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: MapItemDto) { return this.svc.mapItem(ctx, id, dto); }

  @Get('config') @RequirePermissions('fiscal.view')
  config(@CurrentAuth() ctx: AuthContext) { return this.svc.config(ctx); }

  @Put('config') @RequirePermissions('fiscal.manage')
  saveConfig(@CurrentAuth() ctx: AuthContext, @Body() dto: FiscalConfigDto) { return this.svc.saveConfig(ctx, dto); }
}

import { lockCreditCustomer, creditBalance, applyCustomerCredit } from '../finance/customer-credits';
import { offsetPlan, resolvePaymentTerm } from './payment-terms';
import { buildFiscalPreview } from './fiscal-preview';
import { asDateColumn, computeDispatch, localToday } from './cutoff';
import { boletoPlan, DueContext, normalizePayment, PaymentInput } from './payment';
import { canOverrideDue, resolveDueRule } from './due-rules';
import { creditCheck } from '../finance/credit';
import { validShelfLifeQty } from '../stock/lots-core';
import { purchaseProfiles } from '../customers/purchase-profile';
import { DelinquencyService } from '../finance/delinquency';
import { assertWithinPlan } from '../billing/limits';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { FiscalDocChoice, OrderStatus, Prisma, SalesChannel } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { AuthContext } from '../common/auth';
import { CommissionsService, fromCents, toCents } from '../commissions/commissions.service';
import { NotificationsService } from '../notify/notifications';
import { ensureSalesperson } from './ensure-salesperson';
import { externalLabel, externalOrigin } from '../fiscal/marketplace-invoice';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { StockService } from '../stock/stock.service';
import { FiscalOutgoingService } from '../fiscal/fiscal-outgoing.service';
import { MdfeService } from '../fiscal/mdfe/mdfe.service';
import { assertNoFiscalCancellation } from './fiscal-cancellation';

type Tx = Prisma.TransactionClient;

export interface OrderInput extends PaymentInput {
  paymentTermId?: string;
  customerId: string;
  warehouseId: string;
  salespersonId?: string;
  /** Tabela de preço: vazio = a padrão do cliente. */
  priceTable?: 'RETAIL' | 'WHOLESALE';
  channel?: SalesChannel;
  fiscalDocType?: FiscalDocChoice;
  shipping?: number;
  notes?: string;
  items: { productId: string; quantity: number; unitPrice?: number; discountPct?: number; sellMode?: 'UNIT' | 'PACK' }[];
}

const PAYMENT_NAME: Record<string, string> = { CASH: 'dinheiro', PIX: 'pix', DEBIT: 'débito', CREDIT: 'crédito', BOLETO: 'boleto', CHECK: 'cheque', OTHER: 'outra forma' };
const NEXT: Partial<Record<OrderStatus, OrderStatus>> = { CONFIRMED: 'PICKING', PICKING: 'PACKED', PACKED: 'SHIPPED', SHIPPED: 'DELIVERED', DELIVERED: 'CLOSED' };
const CANCELLABLE: OrderStatus[] = ['DRAFT', 'PENDING_APPROVAL', 'CONFIRMED', 'PICKING', 'PACKED'];
const RETURNABLE: OrderStatus[] = ['SHIPPED', 'DELIVERED', 'CLOSED'];

/** Valor da linha em centavos: preço × qtd × (1 − desconto), desconto em pontos-base (2 casas). */
export const lineCents = (unitCents: number, qty: number, discountPct: number) =>
  Math.round((unitCents * qty * (10000 - Math.round(discountPct * 100))) / 10000);

/** Opções de precificação: `trustPrices` = cópia de documento já existente; `allowedPrices` = preços já gravados no documento em edição. */
export interface PriceOpts { skipDelinquency?: boolean; trustPrices?: boolean; allowedPrices?: Map<string, number[]> }
export const pricesOf = (items: { productId: string; unitPrice: unknown; packPrice?: unknown }[]): Map<string, number[]> => { const m = new Map<string, number[]>(); for (const i of items) m.set(i.productId, [...(m.get(i.productId) ?? []), Number(i.unitPrice), ...(i.packPrice != null ? [Number(i.packPrice)] : [])]); return m; };
/** Produto vendido por caixa: unidade CX com unidades por caixa informadas. O preço cadastrado é o da caixa; o da unidade é a caixa dividida. */
/** Item gravado → item de entrada (caixa fechada volta a ser "N caixas" ao preço da caixa). */
export const itemInput = (i: { productId: string; quantity: number; unitPrice: unknown; discountPct: unknown; sellMode?: string; packSize?: number | null; packPrice?: unknown }) =>
  i.sellMode === 'PACK' && i.packSize && i.packPrice != null
    ? { productId: i.productId, quantity: i.quantity / i.packSize, unitPrice: Number(i.packPrice), discountPct: Number(i.discountPct), sellMode: 'PACK' as const }
    : { productId: i.productId, quantity: i.quantity, unitPrice: Number(i.unitPrice), discountPct: Number(i.discountPct) };
export const packOf = (p: { saleUnit: string; unitsPerBox: number | null }): number | null => (p.saleUnit === 'CX' && (p.unitsPerBox ?? 0) >= 2 ? (p.unitsPerBox as number) : null);

@Injectable()
export class SalesService {
  private readonly logger = new Logger(SalesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly stock: StockService,
    private readonly commissions: CommissionsService,
    private readonly settings: SettingsService,
    private readonly delinquency: DelinquencyService,
    private readonly notifications: NotificationsService,
    private readonly fiscal: FiscalOutgoingService,
    private readonly mdfe: MdfeService,
  ) {}

  // ───────────── consulta ─────────────

  private async scope(tx: Tx, ctx: AuthContext): Promise<Prisma.SalesOrderWhereInput> {
    if (ctx.permissions.has('sales.view_all')) return {};
    const mine = await tx.salesperson.findFirst({ where: { tenantId: ctx.tenantId!, userId: ctx.userId }, select: { id: true } });
    return { OR: [{ createdById: ctx.userId }, ...(mine ? [{ salespersonId: mine.id }] : [])] };
  }

  list(ctx: AuthContext, q: { status?: OrderStatus; group?: string; search?: string; limit?: number; offset?: number }) {
    return this.prisma.withContext(ctx, async (tx) => {
      const num = q.search && /^\d+$/.test(q.search) ? Number(q.search) : undefined;
      const groups: Record<string, OrderStatus[]> = {
        draft: ['DRAFT'], approval: ['PENDING_APPROVAL'], warehouse: ['CONFIRMED', 'PICKING', 'PACKED'], transit: ['SHIPPED'], done: ['DELIVERED', 'CLOSED'],
      };
      const base: Prisma.SalesOrderWhereInput = { tenantId: ctx.tenantId!, AND: [await this.scope(tx, ctx)] };
      const where: Prisma.SalesOrderWhereInput = {
        ...base,
        ...(q.status ? { status: q.status } : {}),
        ...(!q.status && q.group && groups[q.group] ? { status: { in: groups[q.group] } } : {}),
        ...(q.search ? { OR: [...(num ? [{ number: num }] : []), { customer: { name: { contains: q.search, mode: 'insensitive' } } }] } : {}),
      };
      const [items, total, byStatus] = await Promise.all([
        tx.salesOrder.findMany({
          where, orderBy: { number: 'desc' }, take: q.limit ?? 50, skip: q.offset ?? 0,
          select: {
            id: true, number: true, status: true, channel: true, paymentMethod: true, total: true, createdAt: true, customerType: true, dispatchDate: true, dispatchDeferred: true, customer: { select: { name: true } }, salesperson: { select: { name: true } },
            // o que já foi feito com o pedido, para a lista: impressão e nota autorizada
            fiscalDocType: true, printedAt: true, printCount: true,
            fiscalDocuments: { where: { direction: 'EXIT', purpose: 'NORMAL', status: 'AUTHORIZED' }, select: { model: true, number: true }, orderBy: { createdAt: 'asc' } },
          },
        }),
        tx.salesOrder.count({ where }),
        tx.salesOrder.groupBy({ by: ['status'], where: base, _count: { _all: true } }),
      ]);
      const statusCounts = Object.fromEntries(byStatus.map((x) => [x.status, x._count._all]));
      const summary = Object.fromEntries(Object.entries(groups).map(([key, statuses]) => [key, statuses.reduce((sum, status) => sum + (statusCounts[status] ?? 0), 0)]));
      return { total, items, summary };
    });
  }

  /** Marca (ou desmarca) pedidos como impressos. Chamado depois de imprimir a venda ou o pacote; também pela marca manual na lista. */
  markPrinted(ctx: AuthContext, ids: string[], printed: boolean) {
    return this.prisma.withContext(ctx, async (tx) => {
      const orders = await tx.salesOrder.findMany({ where: { id: { in: ids }, tenantId: ctx.tenantId!, AND: [await this.scope(tx, ctx)] }, select: { id: true } });
      const found = orders.map((o) => o.id);
      if (!found.length) throw new NotFoundException('Pedido não encontrado.');
      await tx.salesOrder.updateMany({
        where: { id: { in: found }, tenantId: ctx.tenantId! },
        data: printed ? { printedAt: new Date(), printedById: ctx.userId, printCount: { increment: 1 } } : { printedAt: null, printedById: null },
      });
      for (const id of found) await this.audit.record(tx, ctx, { action: printed ? 'sales.order_printed' : 'sales.order_print_cleared', entity: 'sales_order', entityId: id });
      return { updated: found.length, printed };
    });
  }

  get(ctx: AuthContext, id: string) {
    return this.prisma.withContext(ctx, async (tx) => {
      const order = await tx.salesOrder.findFirst({
        where: { id, tenantId: ctx.tenantId!, AND: [await this.scope(tx, ctx)] },
        include: {
          customer: { select: { id: true, name: true, document: true, stateRegistration: true, phone: true, email: true, zipCode: true, street: true, number: true, district: true, city: true, state: true } }, salesperson: { select: { id: true, name: true } }, warehouse: { select: { code: true, name: true } },
          items: { include: { product: { select: { sku: true, name: true, images: { where: { position: 0 }, select: { id: true }, take: 1 } } }, returnItems: { select: { quantity: true } } }, orderBy: { id: 'asc' } },
          returns: { include: { items: true }, orderBy: { createdAt: 'desc' } },
        },
      });
      if (!order) throw new NotFoundException('Pedido não encontrado.');
      const titles = await tx.financialTitle.findMany({ where: { tenantId: ctx.tenantId!, origin: 'SALES_ORDER', originRef: { startsWith: `${id}:` } }, orderBy: { installmentNo: 'asc' }, select: { id: true, installmentNo: true, installmentTotal: true, dueDate: true, amount: true, status: true, cancelReason: true } });
      const fiscalDocuments = await tx.fiscalDocument.findMany({ where: { tenantId: ctx.tenantId!, salesOrderId: id, direction: 'EXIT' }, orderBy: [{ splitIndex: 'asc' }, { createdAt: 'asc' }], select: { id: true, model: true, number: true, series: true, status: true, accessKey: true, environment: true, authProtocol: true, purpose: true, splitIndex: true, splitTotal: true, totalInvoice: true } });
      const uids = [order.pickingById, order.packedById].filter((x): x is string => !!x);
      const unames = uids.length ? new Map((await tx.user.findMany({ where: { id: { in: uids } }, select: { id: true, name: true } })).map((u) => [u.id, u.name])) : new Map<string, string>();
      const fulfillment = { pickingBy: order.pickingById ? unames.get(order.pickingById) ?? null : null, packedBy: order.packedById ? unames.get(order.packedById) ?? null : null };
      const boletoIds = new Set((await tx.titleBoletoFile.findMany({ where: { tenantId: ctx.tenantId!, titleId: { in: titles.map(t => t.id) } }, select: { titleId: true } })).map(f => f.titleId));
      return { ...order, fulfillment, installments: titles.map(t => ({ ...t, hasBoleto: boletoIds.has(t.id) })), fiscalDocuments, items: order.items.map(({ returnItems, ...i }) => ({ ...i, returnedQty: returnItems.reduce((s, r) => s + r.quantity, 0) })) };
    });
  }

  /** Dados da empresa emitente para o cabeçalho da impressão (estabelecimento do depósito do pedido). */
  printCompany(ctx: AuthContext, id: string) {
    return this.prisma.withContext(ctx, async (tx) => {
      const o = await tx.salesOrder.findFirst({ where: { id, tenantId: ctx.tenantId!, AND: [await this.scope(tx, ctx)] }, select: { warehouseId: true } });
      if (!o) throw new NotFoundException('Pedido não encontrado.');
      return this.companyOfWarehouse(tx, ctx.tenantId!, o.warehouseId);
    });
  }

  /** Cabeçalho de documento impresso (venda, orçamento): empresa e endereço do estabelecimento a que o depósito pertence. */
  async companyOfWarehouse(tx: Tx, tenantId: string, warehouseId: string) {
    const w = await tx.warehouse.findFirst({ where: { id: warehouseId, tenantId }, select: { establishment: { select: { name: true, cnpj: true, stateRegistration: true, street: true, number: true, district: true, city: true, state: true, zipCode: true, company: { select: { legalName: true, tradeName: true, cnpj: true, contactPhone: true, contactEmail: true } } } } } });
    if (!w) throw new NotFoundException('Depósito não encontrado.');
    const e = w.establishment;
    return { name: e.company.tradeName ?? e.company.legalName, legalName: e.company.legalName, cnpj: e.cnpj ?? e.company.cnpj, stateRegistration: e.stateRegistration, address: [e.street && `${e.street}${e.number ? `, ${e.number}` : ''}`, e.district, e.city && `${e.city}${e.state ? `/${e.state}` : ''}`, e.zipCode].filter(Boolean).join(' · '), phone: e.company.contactPhone, email: e.company.contactEmail };
  }

  async assertDocumentOfOrder(ctx: AuthContext, orderId: string, docId: string) {
    const ok = await this.prisma.withContext(ctx, async (tx) => {
      const own = await tx.salesOrder.findFirst({ where: { id: orderId, tenantId: ctx.tenantId!, AND: [await this.scope(tx, ctx)] }, select: { id: true } });
      return own ? tx.fiscalDocument.findFirst({ where: { id: docId, tenantId: ctx.tenantId!, salesOrderId: orderId, direction: 'EXIT' }, select: { id: true } }) : null;
    });
    if (!ok) throw new NotFoundException('Documento não encontrado nesta venda.');
  }

  /** Espelho (DANFE/cupom) e pendências para emitir o documento fiscal escolhido. Respeita o escopo do usuário. */
  fiscalPreview(ctx: AuthContext, id: string) {
    return this.prisma.withContext(ctx, async (tx) => {
      const own = await tx.salesOrder.findFirst({ where: { id, tenantId: ctx.tenantId!, AND: [await this.scope(tx, ctx)] }, select: { id: true } });
      if (!own) throw new NotFoundException('Pedido não encontrado.');
      return buildFiscalPreview(tx, ctx.tenantId!, id);
    });
  }

  /** Perfil do cliente agora (primeira compra, ativo ou que voltou); guardado no pedido e refeito na confirmação. */
  private async customerTypeOf(tx: Tx, ctx: AuthContext, customerId: string, excludeOrderId?: string) {
    const cfg = await this.settings.load(tx, ctx);
    return (await purchaseProfiles(tx, ctx.tenantId!, [customerId], cfg['customers.inactiveAfterDays'], { excludeOrderId })).get(customerId)?.type;
  }

  /** Regra do horário de corte e quando sairia um pedido confirmado agora (vendas fora de marketplace). */
  cutoffInfo(ctx: AuthContext) {
    return this.prisma.withContext(ctx, async (tx) => {
      const cfg = await this.settings.load(tx, ctx);
      const time = cfg['sales.cutoffTime'];
      if (!time) return { enabled: false as const, cutoffTime: null, businessDaysOnly: cfg['sales.cutoffBusinessDaysOnly'], dispatchDate: null, deferred: false, today: null };
      const d = computeDispatch(new Date(), time, cfg['sales.cutoffBusinessDaysOnly']);
      return { enabled: true as const, cutoffTime: time, businessDaysOnly: cfg['sales.cutoffBusinessDaysOnly'], dispatchDate: d.dispatchDate, deferred: d.deferred, today: d.today };
    });
  }

  // ───────────── rascunho ─────────────

  create(ctx: AuthContext, dto: OrderInput) {
    return this.prisma.withContext(ctx, (tx) => this.createInTx(tx, ctx, dto));
  }

  async createInTx(tx: Tx, ctx: AuthContext, dto: OrderInput, opts: PriceOpts = {}) {
    {
      await assertWithinPlan(tx, ctx.tenantId!, 'ordersPerMonth');
      const data = await this.prepare(tx, ctx, dto, opts);
      const number = await this.settings.nextNumber(tx, ctx, 'sales_order');
      const order = await tx.salesOrder.create({
        data: {
          tenantId: ctx.tenantId!, number, customerId: dto.customerId, warehouseId: dto.warehouseId, salespersonId: data.salespersonId,
          priceTable: data.priceTable, channel: dto.channel ?? 'DIRECT', fiscalDocType: dto.fiscalDocType ?? 'NONE', customerType: await this.customerTypeOf(tx, ctx, dto.customerId), notes: dto.notes, createdById: ctx.userId, ...(await this.paymentData(tx, ctx, dto, data.salespersonId)), ...data.totals,
        },
      });
      await tx.salesOrderItem.createMany({ data: data.rows.map((r) => ({ ...r, orderId: order.id })) });
      // cliente sem carteira entra na carteira do vendedor da primeira venda
      if (data.salespersonId) await tx.customer.updateMany({ where: { id: dto.customerId, tenantId: ctx.tenantId!, salespersonId: null }, data: { salespersonId: data.salespersonId } });
      await this.audit.record(tx, ctx, { action: 'sales.created', entity: 'sales_order', entityId: order.id, metadata: { number, total: data.totals.total } });
      return { id: order.id, number };
    }
  }

  private async paymentData(tx: Tx, ctx: AuthContext, dto: OrderInput, seller: string | null, draft?: { customerId: string; firstDueDate: Date | null; installmentIntervalDays: number; dueDay: number | null }) {
    const term = await resolvePaymentTerm(tx, ctx, dto, localToday());
    return term ?? { ...normalizePayment(dto, localToday(), await this.dueContext(tx, ctx, dto, seller, draft)), paymentTermId: null, paymentTermName: null, paymentOffsets: [] };
  }

  /** Cópia sempre em rascunho, sem reservas, títulos, notas ou comprovantes do original. */
  duplicate(ctx: AuthContext, id: string) {
    return this.prisma.withContext(ctx, async tx => {
      const o = await this.lock(tx, ctx, id);
      const copy = await this.createInTx(tx, ctx, { customerId: o.customerId, warehouseId: o.warehouseId, salespersonId: o.salespersonId ?? undefined, priceTable: o.priceTable as 'RETAIL' | 'WHOLESALE', channel: o.channel === 'MARKETPLACE' ? 'DIRECT' : o.channel, fiscalDocType: o.fiscalDocType, shipping: Number(o.shipping), notes: o.notes ?? undefined,
        // A condição é escolhida de novo: a anterior pode estar vencida ou sem autorização.
        items: o.items.map(i => itemInput(i)) }, { trustPrices: true });
      await this.audit.record(tx, ctx, { action: 'sales.duplicated', entity: 'sales_order', entityId: copy.id, metadata: { sourceId: id } });
      return copy;
    });
  }

  /** Regra de vencimento do boleto que vale para a venda (marketplace não segue regra). */
  private async dueContext(tx: Tx, ctx: AuthContext, dto: OrderInput, salespersonId: string | null, draft?: { customerId: string; firstDueDate: Date | null; installmentIntervalDays: number; dueDay: number | null }): Promise<DueContext> {
    const applies = dto.paymentMethod === 'BOLETO' && dto.channel !== 'MARKETPLACE';
    return {
      rule: applies ? await resolveDueRule(tx, ctx.tenantId!, dto.customerId, salespersonId) : null,
      canOverride: canOverrideDue(ctx),
      keep: draft?.firstDueDate && draft.customerId === dto.customerId ? { firstDueDate: draft.firstDueDate.toISOString().slice(0, 10), intervalDays: draft.installmentIntervalDays, dueDay: draft.dueDay } : null,
    };
  }

  update(ctx: AuthContext, id: string, dto: OrderInput) {
    return this.prisma.withContext(ctx, async (tx) => {
      const order = await this.lock(tx, ctx, id);
      if (order.status !== 'DRAFT') throw new ConflictException('Somente pedidos em rascunho podem ser editados.');
      const data = await this.prepare(tx, ctx, dto, { allowedPrices: pricesOf(order.items) });
      await tx.salesOrderItem.deleteMany({ where: { orderId: id, tenantId: ctx.tenantId! } });
      await tx.salesOrder.update({
        where: { id },
        data: {
          customerId: dto.customerId, warehouseId: dto.warehouseId, salespersonId: data.salespersonId, priceTable: data.priceTable, channel: dto.channel ?? 'DIRECT', fiscalDocType: dto.fiscalDocType ?? 'NONE', customerType: await this.customerTypeOf(tx, ctx, dto.customerId, id), notes: dto.notes, ...(await this.paymentData(tx, ctx, dto, data.salespersonId, order)), ...data.totals,
        },
      });
      await tx.salesOrderItem.createMany({ data: data.rows.map((r) => ({ ...r, orderId: id })) });
      await this.audit.record(tx, ctx, { action: 'sales.updated', entity: 'sales_order', entityId: id, metadata: { total: data.totals.total } });
      return { id };
    });
  }

  // ───────────── fluxo ─────────────

  submit(ctx: AuthContext, id: string) {
    return this.prisma.withContext(ctx, (tx) => this.submitInTx(tx, ctx, id));
  }

  async submitInTx(tx: Tx, ctx: AuthContext, id: string) {
    {
      const order = await this.lock(tx, ctx, id);
      if (order.status !== 'DRAFT') throw new ConflictException(`Operação inválida: o pedido está "${order.status}".`);
      if (!order.items.length) throw new BadRequestException('O pedido não possui itens.');
      await this.delinquency.assertNotBlocked(tx, ctx.tenantId!, order.customerId);
      const cfg = await this.settings.load(tx, ctx);
      if (order.channel !== 'MARKETPLACE' && ['BOLETO', 'CHECK', 'OTHER'].includes(order.paymentMethod ?? '')) {
        const c = await tx.customer.findFirstOrThrow({ where: { id: order.customerId, tenantId: ctx.tenantId! } });
        if (!c.creditApproved) throw new BadRequestException('Cliente liberado somente para venda à vista. Solicite aprovação de crédito.');
        const currentTerm = await resolvePaymentTerm(tx, ctx, { customerId: order.customerId, paymentMethod: order.paymentMethod as 'BOLETO', paymentTermId: order.paymentTermId ?? undefined }, localToday());
        if (currentTerm && JSON.stringify(currentTerm.paymentOffsets) !== JSON.stringify(order.paymentOffsets)) throw new BadRequestException('A condição de pagamento foi alterada. Edite o rascunho e selecione a condição novamente.');
      }
      const reasons: string[] = [];
      // preço mínimo de todos os produtos do pedido em uma única consulta (evita N+1)
      const minPrices = new Map((await tx.product.findMany({ where: { id: { in: order.items.map((i) => i.productId) } }, select: { id: true, minPrice: true, saleUnit: true, unitsPerBox: true } })).map((p) => [p.id, { min: p.minPrice, per: packOf(p) }]));
      for (const i of order.items) {
        if (Number(i.discountPct) > cfg['sales.maxDiscountPct']) reasons.push(`${i.product.sku}: desconto de ${Number(i.discountPct)}% acima do limite de ${cfg['sales.maxDiscountPct']}%`);
        // o preço mínimo cadastrado é o da unidade de venda (a caixa, quando o produto é vendido por caixa)
        const mp = minPrices.get(i.productId);
        const packLine = i.sellMode === 'PACK' && i.packPrice != null;
        const min = mp?.min == null ? null : packLine || !mp.per ? toCents(mp.min) : Math.round(toCents(mp.min) / mp.per);
        const net = toCents(packLine ? i.packPrice! : i.unitPrice) * (10000 - Math.round(Number(i.discountPct) * 100)) / 10000;
        if (min && net < min) reasons.push(`${i.product.sku}: preço líquido abaixo do mínimo autorizado`);
      }
      if (order.channel !== 'MARKETPLACE') {
        await lockCreditCustomer(tx, ctx.tenantId!, order.customerId);
        const credit = await creditCheck(tx, ctx.tenantId!, order.customerId, toCents(order.total), order.paymentMethod);
        if (credit.exceeded) reasons.push(credit.message);
      }
      if (reasons.length) {
        await tx.salesOrder.update({ where: { id }, data: { status: 'PENDING_APPROVAL', approvalReason: reasons.join('; ') } });
        await this.audit.record(tx, ctx, { action: 'sales.approval_requested', entity: 'sales_order', entityId: id, metadata: { reasons } });
        return { id, status: 'PENDING_APPROVAL' as const, reasons };
      }
      await this.confirm(tx, ctx, order);
      return { id, status: 'CONFIRMED' as const, reasons };
    }
  }

  approve(ctx: AuthContext, id: string) {
    return this.prisma.withContext(ctx, async (tx) => {
      const order = await this.lock(tx, ctx, id);
      if (order.status !== 'PENDING_APPROVAL') throw new ConflictException(`Operação inválida: o pedido está "${order.status}".`);
      // Segregação de funções: quem criou não aprova (exceto o proprietário da empresa).
      if (order.createdById === ctx.userId && !ctx.permissions.has('tenant.manage')) throw new ForbiddenException('A aprovação deve ser feita por outro usuário.');
      await tx.salesOrder.update({ where: { id }, data: { approvedById: ctx.userId } });
      await this.confirm(tx, ctx, order);
      await this.audit.record(tx, ctx, { action: 'sales.approved', entity: 'sales_order', entityId: id, metadata: { reason: order.approvalReason } });
      return { id, status: 'CONFIRMED' as const };
    });
  }

  reject(ctx: AuthContext, id: string, reason: string) {
    return this.prisma.withContext(ctx, async (tx) => {
      const order = await this.lock(tx, ctx, id);
      if (order.status !== 'PENDING_APPROVAL') throw new ConflictException(`Operação inválida: o pedido está "${order.status}".`);
      await tx.salesOrder.update({ where: { id }, data: { status: 'DRAFT', approvalReason: `Rejeitado: ${reason}` } });
      await this.audit.record(tx, ctx, { action: 'sales.rejected', entity: 'sales_order', entityId: id, metadata: { reason } });
      return { id, status: 'DRAFT' as const };
    });
  }

  advance(ctx: AuthContext, id: string, to: OrderStatus) {
    return this.prisma.withContext(ctx, (tx) => this.advanceInTx(tx, ctx, id, to));
  }

  /**
   * Avança a situação do pedido dentro de uma transação já aberta. `unscoped` ignora o escopo "só meus pedidos": usado pelas rotas de entrega,
   * em que quem inicia a rota (expedição) e quem confirma a entrega (motorista) não são os vendedores do pedido.
   */
  async advanceInTx(tx: Tx, ctx: AuthContext, id: string, to: OrderStatus, opts: { unscoped?: boolean } = {}) {
    {
      const order = await this.lock(tx, ctx, id, !opts.unscoped);
      assertNoFiscalCancellation(order.fiscalCancellationStartedAt);
      if (NEXT[order.status] !== to) throw new ConflictException(`Transição inválida: ${order.status} → ${to}.`);
      if (to === 'PACKED' && (await this.settings.load(tx, ctx))['warehouse.requireCheck']) {
        const last = await tx.orderCheck.findFirst({ where: { tenantId: ctx.tenantId!, orderId: id }, orderBy: { createdAt: 'desc' }, select: { status: true } });
        if (last?.status !== 'OK') throw new ConflictException(last ? 'A última conferência do pedido teve divergência: confira de novo (Armazém → Conferência) antes de embalar.' : 'Este pedido ainda não foi conferido: faça a conferência (Armazém → Conferência) antes de embalar.');
      }
      const data: Prisma.SalesOrderUpdateInput = { status: to };
      // Expedição: quem começou a separação / embalou e quando (alimenta o painel e os alertas de "parado na etapa")
      if (to === 'PICKING') { data.pickingStartedAt = new Date(); data.pickingById = ctx.userId; }
      if (to === 'PACKED') { data.packedAt = new Date(); data.packedById = ctx.userId; }
      if (to === 'SHIPPED') {
        // Efetiva a venda: consome as reservas (baixa o físico e grava SALE_EXIT no razão).
        for (const i of order.items) if (i.reservationId) await this.stock.resolveReservationTx(tx, ctx, i.reservationId, 'CONSUMED');
        data.shippedAt = new Date();
      }
      if (to === 'DELIVERED') data.deliveredAt = new Date();
      await tx.salesOrder.update({ where: { id }, data });
      if (to === 'SHIPPED') await this.commissions.onOrderEvent(tx, ctx, id, 'SHIPPED');
      if (to === 'DELIVERED') await this.commissions.onOrderEvent(tx, ctx, id, 'DELIVERED');
      await this.audit.record(tx, ctx, { action: `sales.${to.toLowerCase()}`, entity: 'sales_order', entityId: id });
      await this.notifications.onOrderStatus(tx, ctx.tenantId!, id, to);
      return { id, status: to };
    }
  }

  async cancel(ctx: AuthContext, id: string, reason: string) {
    reason = reason.trim();
    if (!reason) throw new BadRequestException('Informe o motivo do cancelamento.');
    const plan = await this.prisma.withContext(ctx, async (tx) => {
      const order = await this.lock(tx, ctx, id);
      assertNoFiscalCancellation(order.fiscalCancellationStartedAt);
      await this.cancellableTitles(tx, ctx, order);
      const documents = await this.fiscalCancellationPlan(tx, ctx, id);
      if (!documents.invoices.length && !documents.manifests.length) {
        return { result: await this.cancelInTx(tx, ctx, id, reason) };
      }
      if (!ctx.permissions.has('fiscal.emit')) throw new ForbiddenException('O pedido possui documentos fiscais autorizados. É necessária a permissão de emissão fiscal para cancelá-los junto com o pedido.');
      if (reason.length < 15 || reason.length > 255) throw new BadRequestException('Para cancelar documentos fiscais, informe uma justificativa de 15 a 255 caracteres.');
      const startedAt = new Date();
      await tx.salesOrder.update({ where: { id }, data: { fiscalCancellationStartedAt: startedAt } });
      return { ...documents, startedAt };
    });
    if (plan.result) return plan.result;

    const cancelled: string[] = [];
    let step = 'a venda';
    try {
      for (const manifest of plan.manifests) {
        step = `MDF-e ${manifest.number ?? manifest.id}`;
        await this.mdfe.cancel(ctx, manifest.id, reason);
        cancelled.push(step);
      }
      for (const invoice of plan.invoices) {
        step = `${invoice.model === '65' ? 'NFC-e' : 'NF-e'} ${invoice.number ?? invoice.id}`;
        await this.fiscal.cancel(ctx, invoice.id, reason);
        cancelled.push(step);
      }
      step = 'a venda';
      return await this.prisma.withContext(ctx, (tx) => this.cancelInTx(tx, ctx, id, reason, plan.startedAt));
    } catch (error) {
      await this.prisma.withContext(ctx, (tx) => tx.salesOrder.updateMany({
        where: { id, tenantId: ctx.tenantId!, fiscalCancellationStartedAt: plan.startedAt },
        data: { fiscalCancellationStartedAt: null },
      })).catch((cleanupError) => this.logger.error(`Falha ao liberar o cancelamento do pedido ${id}.`, cleanupError));
      const message = error instanceof Error ? error.message : 'Falha inesperada.';
      const progress = cancelled.length ? ` Já cancelados: ${cancelled.join(', ')}.` : '';
      throw new ConflictException(`Não foi possível concluir o cancelamento de ${step}. ${message}${progress} A venda continua ativa. Após resolver a pendência, tente novamente.`);
    }
  }

  private async cancellableTitles(tx: Tx, ctx: AuthContext, order: { id: string; status: OrderStatus }) {
    if (!CANCELLABLE.includes(order.status)) {
      throw new ConflictException(order.status === 'CANCELLED' ? 'O pedido já está cancelado.' : 'Pedido já expedido: registre uma devolução em vez de cancelar.');
    }
    const titles = await tx.$queryRaw<{ id: string; paidPrincipal: Prisma.Decimal }[]>`
      SELECT id, paid_principal AS "paidPrincipal"
      FROM financial_titles
      WHERE tenant_id = ${ctx.tenantId}::uuid AND origin = 'SALES_ORDER'
        AND origin_ref LIKE ${`${order.id}:%`} AND status <> 'CANCELLED'
      ORDER BY id FOR UPDATE
    `;
    if (titles.some((t) => toCents(t.paidPrincipal) > 0)) throw new ConflictException('Há parcelas deste pedido já pagas: estorne a baixa no Financeiro antes de cancelar.');
    return titles;
  }

  private async fiscalCancellationPlan(tx: Tx, ctx: AuthContext, id: string) {
    const linkedNotes = await tx.fiscalDocument.findMany({
      where: { tenantId: ctx.tenantId!, salesOrderId: id, direction: 'EXIT', purpose: 'NORMAL' },
      select: { id: true, model: true, number: true, status: true, providerState: true },
      orderBy: [{ splitIndex: 'asc' }, { id: 'asc' }],
    });
    const notes = linkedNotes.filter((note) => note.status !== 'CANCELLED');
    const external = notes.find((note) => note.status === 'AUTHORIZED' && externalOrigin(note.providerState));
    if (external) throw new ConflictException(`A NF-e ${external.number ?? ''} deste pedido foi emitida ${externalLabel(externalOrigin(external.providerState)!)}: cancele a nota lá primeiro. O ERP atualiza a situação na próxima leitura do pedido e então o pedido pode ser cancelado.`);
    const uncertain = notes.find((note) => !['AUTHORIZED', 'DRAFT', 'PENDING_VALIDATION', 'READY_TO_TRANSMIT', 'REJECTED'].includes(note.status));
    if (uncertain) throw new ConflictException(`Consulte a situação da ${uncertain.model === '65' ? 'NFC-e' : 'NF-e'} ${uncertain.number ?? uncertain.id} antes de cancelar o pedido (transmissão em andamento ou situação pendente).`);

    // O vínculo fiscal vem das chaves gravadas no manifesto, mesmo se a rota tiver sido editada.
    const manifests = linkedNotes.some((note) => note.model === '55') ? await tx.$queryRaw<{ id: string; number: number | null; status: string; startedAt: Date | null }[]>`
      SELECT m.id, m.number, m.status, r.started_at AS "startedAt"
      FROM mdfe_documents m
      LEFT JOIN delivery_routes r ON r.tenant_id = m.tenant_id AND r.id = m.route_id
      WHERE m.tenant_id = ${ctx.tenantId}::uuid AND m.status NOT IN ('CANCELLED', 'REJECTED', 'DRAFT')
        AND EXISTS (
          SELECT 1 FROM fiscal_documents n
          CROSS JOIN LATERAL jsonb_array_elements(COALESCE(m.payload->'unload', '[]'::jsonb)) AS city(data)
          WHERE n.tenant_id = m.tenant_id AND n.sales_order_id = ${id}::uuid
            AND n.direction = 'EXIT' AND n.purpose = 'NORMAL' AND n.model = '55'
            AND COALESCE(n.environment, 'HOMOLOGACAO') = m.environment
            AND (city.data->'nfeKeys') ? n.access_key
        )
      ORDER BY m.id
    ` : [];
    for (const manifest of manifests) {
      const label = `MDF-e ${manifest.number ?? manifest.id}`;
      if (manifest.status === 'CLOSED' || manifest.startedAt) throw new ConflictException(`${label}: a viagem já foi iniciada ou encerrada. O cancelamento conjunto foi bloqueado.`);
      if (manifest.status !== 'AUTHORIZED') throw new ConflictException(`Consulte a situação do ${label} antes de cancelar o pedido.`);
    }
    return { manifests, invoices: notes.filter((note) => note.status === 'AUTHORIZED'), drafts: notes.filter((note) => note.status !== 'AUTHORIZED') };
  }

  async cancelInTx(tx: Tx, ctx: AuthContext, id: string, reason: string, startedAt?: Date) {
    const order = await this.lock(tx, ctx, id);
    if (startedAt) {
      if (order.fiscalCancellationStartedAt?.getTime() !== startedAt.getTime()) throw new ConflictException('A operação de cancelamento precisa ser retomada.');
    } else {
      assertNoFiscalCancellation(order.fiscalCancellationStartedAt);
    }
    const titles = await this.cancellableTitles(tx, ctx, order);
    const plan = await this.fiscalCancellationPlan(tx, ctx, id);
    if (plan.invoices.length || plan.manifests.length) throw new ConflictException('Cancele o pedido pelo painel de Vendas para cancelar também os documentos fiscais autorizados.');
    const now = new Date();
    for (const i of order.items) if (i.reservationId) await this.stock.resolveReservationTx(tx, ctx, i.reservationId, 'RELEASED');
    if (titles.length) await tx.financialTitle.updateMany({ where: { tenantId: ctx.tenantId!, id: { in: titles.map((t) => t.id) } }, data: { status: 'CANCELLED', cancelledAt: now, cancelReason: `Pedido ${order.number} cancelado: ${reason}` } });
    for (const draft of plan.drafts) {
      await tx.fiscalDocument.update({ where: { id: draft.id }, data: { status: 'CANCELLED' } });
      await this.audit.record(tx, ctx, { action: 'fiscal.discarded', entity: 'fiscal_document', entityId: draft.id, metadata: { reason, orderId: id } });
    }
    await tx.deliveryStop.updateMany({ where: { tenantId: ctx.tenantId!, salesOrderId: id, status: 'PENDING' }, data: { status: 'CANCELLED' } });
    await this.commissions.reverseAll(tx, ctx, id, `Cancelamento: ${reason}`);
    await tx.salesOrder.update({ where: { id }, data: { status: 'CANCELLED', cancelledAt: now, cancelReason: reason, fiscalCancellationStartedAt: null } });
    await this.notifications.onOrderStatus(tx, ctx.tenantId!, id, 'CANCELLED');
    await this.audit.record(tx, ctx, { action: 'sales.cancelled', entity: 'sales_order', entityId: id, metadata: { reason, from: order.status } });
    return { id, status: 'CANCELLED' as const };
  }

  /** Devolução total/parcial de itens já expedidos. Repõe estoque (se `restock`) e estorna comissão proporcional. */
  createReturn(ctx: AuthContext, id: string, dto: { reason: string; restock?: boolean; items: { orderItemId: string; quantity: number }[] }) {
    return this.prisma.withContext(ctx, async (tx) => {
      const order = await this.lock(tx, ctx, id);
      if (!RETURNABLE.includes(order.status)) throw new ConflictException('Só é possível devolver pedidos já expedidos.');
      // Mesma ordem de travas da confirmação: cliente antes de estoque e títulos.
      await lockCreditCustomer(tx, ctx.tenantId!, order.customerId);
      const restock = dto.restock ?? true;
      const lines: { orderItemId: string; itemQty: number; returnedBefore: number; returnedNow: number; productId: string; reservationId: string | null }[] = [];
      for (const it of dto.items) {
        const oi = order.items.find((x) => x.id === it.orderItemId);
        if (!oi) throw new BadRequestException('Item não pertence ao pedido.');
        if (lines.some((l) => l.orderItemId === it.orderItemId)) throw new BadRequestException('Item repetido na devolução.');
        const done = await tx.returnItem.aggregate({ where: { tenantId: ctx.tenantId!, orderItemId: oi.id }, _sum: { quantity: true } });
        const before = done._sum.quantity ?? 0;
        if (it.quantity + before > oi.quantity) throw new ConflictException(`Quantidade devolvida excede o vendido para ${oi.product.sku} (vendido ${oi.quantity}, já devolvido ${before}).`);
        lines.push({ orderItemId: oi.id, itemQty: oi.quantity, returnedBefore: before, returnedNow: it.quantity, productId: oi.productId, reservationId: oi.reservationId });
      }
      const ret = await tx.returnRequest.create({ data: { tenantId: ctx.tenantId!, orderId: id, reason: dto.reason, restock, createdById: ctx.userId } });
      await tx.returnItem.createMany({ data: lines.map((l) => ({ tenantId: ctx.tenantId!, returnId: ret.id, orderItemId: l.orderItemId, quantity: l.returnedNow })) });
      if (restock) {
        for (const l of lines) {
          await this.stock.applyMovement(tx, ctx, {
            productId: l.productId, warehouseId: order.warehouseId, type: 'RETURN_ENTRY', quantity: l.returnedNow,
            reason: `Devolução do pedido ${order.number}`, reference: `pedido:${order.number}`, idempotencyKey: `return:${ret.id}:${l.productId}`,
            restoreFrom: l.reservationId ? `reserva:${l.reservationId}` : undefined,
          });
        }
      }
      // Devoluções geram crédito uma única vez. O delta cumulativo evita perder centavos em devoluções fracionadas.
      let cents = lines.reduce((sum, l) => {
        const item = order.items.find(i => i.id === l.orderItemId)!;
        return sum + Math.round(toCents(item.total) * (l.returnedBefore + l.returnedNow) / l.itemQty) - Math.round(toCents(item.total) * l.returnedBefore / l.itemQty);
      }, 0);
      const returned = await tx.returnItem.findMany({ where: { tenantId: ctx.tenantId!, orderItem: { orderId: id } } });
      const full = order.items.every(i => returned.filter(r => r.orderItemId === i.id).reduce((n, r) => n + r.quantity, 0) === i.quantity);
      // Em devolução integral também devolvemos o frete cobrado.
      if (full) cents += toCents(order.shipping);
      if (order.channel !== 'MARKETPLACE' && cents > 0) {
        await tx.customerCreditEntry.create({ data: { tenantId: ctx.tenantId!, customerId: order.customerId, orderId: id, returnId: ret.id, amount: fromCents(cents), reason: `Devolução do pedido ${order.number}: ${dto.reason}`, createdById: ctx.userId } });
        if (full) {
          const titles = await tx.financialTitle.findMany({ where: { tenantId: ctx.tenantId!, origin: 'SALES_ORDER', originRef: { startsWith: `${id}:` }, status: { in: ['OPEN', 'PARTIAL'] } }, orderBy: [{ dueDate: 'asc' }, { id: 'asc' }] });
          for (const title of titles) {
            const outstanding = toCents(title.amount) - toCents(title.paidPrincipal);
            const available = await creditBalance(tx, ctx.tenantId!, order.customerId);
            const use = Math.min(outstanding, available);
            if (use > 0) await applyCustomerCredit(tx, ctx, title.id, use, order.customerId, `Abatimento por devolução integral do pedido ${order.number}`);
          }
        }
      }
      await this.commissions.reverseForReturn(tx, ctx, id, ret.id, lines);
      await this.audit.record(tx, ctx, { action: 'sales.returned', entity: 'sales_order', entityId: id, metadata: { returnId: ret.id, restock, items: lines.length, reason: dto.reason } });
      return { id: ret.id, creditGenerated: order.channel === 'MARKETPLACE' ? '0.00' : fromCents(cents), fullReturn: full };
    });
  }

  // ───────────── pedidos vindos de canais externos ─────────────

  /**
   * Cria um pedido a partir de um canal (a venda já aconteceu no marketplace): preço vem do canal, sem vendedor,
   * origem MARKETPLACE. A chave (origem, referência externa) é única no banco: nunca há pedido duplicado.
   */
  async createFromExternal(
    tx: Tx, ctx: AuthContext,
    input: { customerId: string; warehouseId: string; source: string; ref: string; notes?: string; items: { productId: string; quantity: number; unitPrice: number }[] },
  ) {
    const data = await this.prepare(tx, ctx, { customerId: input.customerId, warehouseId: input.warehouseId, channel: 'MARKETPLACE', notes: input.notes, items: input.items });
    const number = await this.settings.nextNumber(tx, ctx, 'sales_order');
    const order = await tx.salesOrder.create({
      data: {
        tenantId: ctx.tenantId!, number, customerId: input.customerId, warehouseId: input.warehouseId, salespersonId: null, channel: 'MARKETPLACE',
        notes: input.notes, externalSource: input.source, externalRef: input.ref, ...data.totals,
      },
    });
    await tx.salesOrderItem.createMany({ data: data.rows.map((r) => ({ ...r, orderId: order.id })) });
    await this.audit.record(tx, ctx, { action: 'sales.imported', entity: 'sales_order', entityId: order.id, metadata: { number, source: input.source, ref: input.ref } });
    return { id: order.id, number };
  }

  /**
   * Confirma (reserva estoque) um pedido importado. Se faltar estoque, o pedido NÃO é perdido: fica em
   * PENDING_APPROVAL com o motivo, para tratamento manual (a venda existe no canal).
   */
  async confirmExternal(tx: Tx, ctx: AuthContext, id: string): Promise<{ confirmed: boolean; reason?: string }> {
    const order = await this.lock(tx, ctx, id);
    await tx.$executeRawUnsafe('SAVEPOINT import_confirm');
    try {
      await this.confirm(tx, ctx, order);
      await tx.$executeRawUnsafe('RELEASE SAVEPOINT import_confirm');
      return { confirmed: true };
    } catch (e) {
      if (!(e instanceof ConflictException)) throw e;
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT import_confirm');
      const reason = 'Importado do marketplace: ' + e.message;
      await tx.salesOrder.update({ where: { id }, data: { status: 'PENDING_APPROVAL', approvalReason: reason } });
      await this.audit.record(tx, ctx, { action: 'sales.import_needs_attention', entity: 'sales_order', entityId: id, metadata: { reason } });
      return { confirmed: false, reason };
    }
  }

  /**
   * Acompanha no ERP o envio que o canal já informou: percorre as etapas até `to`, com as mesmas regras do avanço manual (a expedição
   * baixa o físico). Se uma regra impedir, nada fica pela metade e o motivo volta para quem chamou.
   */
  async followExternal(tx: Tx, ctx: AuthContext, id: string, to: 'SHIPPED' | 'DELIVERED'): Promise<{ ok: boolean; reason?: string }> {
    const flow: OrderStatus[] = ['CONFIRMED', 'PICKING', 'PACKED', 'SHIPPED', 'DELIVERED'];
    const { status } = await this.lock(tx, ctx, id);
    const from = flow.indexOf(status);
    if (from < 0) return status === 'CLOSED' ? { ok: true } : { ok: false, reason: `o pedido está na situação ${status}.` };
    await tx.$executeRawUnsafe('SAVEPOINT follow_external');
    try {
      for (const next of flow.slice(from + 1, flow.indexOf(to) + 1)) await this.advanceInTx(tx, ctx, id, next, { unscoped: true });
      await tx.$executeRawUnsafe('RELEASE SAVEPOINT follow_external');
      return { ok: true };
    } catch (e) {
      if (!(e instanceof ConflictException)) throw e;
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT follow_external');
      return { ok: false, reason: e.message };
    }
  }

  // ───────────── internos ─────────────

  private async confirm(tx: Tx, ctx: AuthContext, order: Awaited<ReturnType<SalesService['lock']>>) {
    if (order.channel !== 'MARKETPLACE') {
      await lockCreditCustomer(tx, ctx.tenantId!, order.customerId);
      const customer = await tx.customer.findFirstOrThrow({ where: { tenantId: ctx.tenantId!, id: order.customerId } });
      if (!customer.creditApproved && (!order.paymentMethod || ['BOLETO', 'CHECK', 'OTHER'].includes(order.paymentMethod))) throw new BadRequestException('Cliente liberado somente para venda à vista. Informe dinheiro, Pix ou cartão, ou solicite aprovação de crédito.');
    }

    let minDays = 0;
    if (order.channel === 'MARKETPLACE') {
      const st = await tx.tenantSetting.findFirst({ where: { tenantId: ctx.tenantId!, key: 'lots.marketplaceMinShelfLifeDays' } });
      minDays = typeof st?.value === 'number' ? st.value : 0;
    } else minDays = (await tx.customer.findFirst({ where: { id: order.customerId, tenantId: ctx.tenantId! }, select: { minShelfLifeDays: true } }))?.minShelfLifeDays ?? 0;
    if (minDays > 0) {
      for (const i of order.items) {
        const ok = await validShelfLifeQty(tx, ctx.tenantId!, i.productId, order.warehouseId, minDays);
        if (ok !== null && ok < i.quantity) throw new ConflictException(`${i.product.sku}: só há ${ok} unidade(s) em lotes com pelo menos ${minDays} dia(s) de validade, que este cliente exige.`);
      }
    }
    const cfg = await this.settings.load(tx, { tenantId: ctx.tenantId });
    // venda sem estoque: liberada por padrão (Configurações); pedido de marketplace sempre exige saldo
    const allowNegative = order.channel !== 'MARKETPLACE' && cfg['sales.allowNegativeStock'];
    const negativeStock: string[] = [];
    for (const i of order.items) {
      const res = await this.stock
        .reserveTx(tx, ctx, { productId: i.productId, warehouseId: order.warehouseId, quantity: i.quantity, reference: `pedido:${order.number}`, idempotencyKey: `order:${order.id}:${i.productId}` }, { allowNegative })
        .catch((e) => {
          if (e instanceof ConflictException) throw new ConflictException(`Estoque insuficiente para ${i.product.sku} no depósito do pedido.`);
          throw e;
        });
      if (res.negative) negativeStock.push(i.product.sku);
      await tx.salesOrderItem.update({ where: { id: i.id }, data: { reservationId: res.reservation.id } });
    }
    const now = new Date();
    const cut = order.channel !== 'MARKETPLACE' && cfg['sales.cutoffTime'] ? computeDispatch(now, cfg['sales.cutoffTime'], cfg['sales.cutoffBusinessDaysOnly']) : null;
    const profile = (await purchaseProfiles(tx, ctx.tenantId!, [order.customerId], cfg['customers.inactiveAfterDays'], { now, excludeOrderId: order.id })).get(order.customerId);
    await tx.salesOrder.update({
      where: { id: order.id },
      data: { status: 'CONFIRMED', confirmedAt: now, customerType: profile?.type, ...(cut ? { dispatchDate: asDateColumn(cut.dispatchDate), dispatchDeferred: cut.deferred } : {}) },
    });
    await this.createReceivables(tx, ctx, order);
    const n = await this.commissions.accrue(
      tx, ctx, { id: order.id, salespersonId: order.salespersonId, customerId: order.customerId, channel: order.channel },
      order.items.map((i) => ({ id: i.id, productId: i.productId, quantity: i.quantity, total: i.total, categoryId: i.product.categoryId })),
    );
    await this.audit.record(tx, ctx, { action: 'sales.confirmed', entity: 'sales_order', entityId: order.id, metadata: { number: order.number, commissionEntries: n, ...(negativeStock.length ? { negativeStock } : {}) } });
    await this.notifications.onOrderStatus(tx, ctx.tenantId!, order.id, 'CONFIRMED');
  }

  /**
   * Toda venda fora de marketplace entra em Contas a receber ao ser confirmada: boleto gera uma conta por parcela; as demais formas
   * (ou pedido sem forma informada) geram uma conta à vista, com vencimento no dia da venda, para ser baixada quando o dinheiro entrar.
   * Pedido de marketplace entra pela conciliação. `backfill` aceita vencimento já passado (vendas antigas sem conta).
   */
  private async createReceivables(tx: Tx, ctx: AuthContext, order: Awaited<ReturnType<SalesService['lock']>>, opts: { backfill?: boolean } = {}) {
    if (order.channel === 'MARKETPLACE') return 0;
    if (await tx.financialTitle.findFirst({ where: { tenantId: ctx.tenantId!, origin: 'SALES_ORDER', originRef: { startsWith: `${order.id}:` } }, select: { id: true } })) return 0;
    const customer = await tx.customer.findFirstOrThrow({ where: { id: order.customerId, tenantId: ctx.tenantId! }, select: { name: true } });
    const boleto = order.paymentMethod === 'BOLETO';
    if (boleto && !order.firstDueDate) throw new BadRequestException('Boleto sem data de vencimento: edite o pedido.');
    if (boleto && !opts.backfill && order.firstDueDate!.toISOString().slice(0, 10) < localToday()) throw new ConflictException('O vencimento do boleto já passou: edite o rascunho e informe uma nova data.');
    const today = new Date(`${(opts.backfill && order.confirmedAt ? localToday(order.confirmedAt) : localToday())}T00:00:00Z`);
    const plan = boleto
      ? order.paymentOffsets.length ? offsetPlan(toCents(order.total), order.paymentOffsets, localToday(order.createdAt)) : boletoPlan(toCents(order.total), order.installmentCount, order.firstDueDate!, order.installmentIntervalDays, order.dueDay)
      : [{ due: today, cents: toCents(order.total) }];
    const how = order.paymentMethod ? PAYMENT_NAME[order.paymentMethod] ?? 'a receber' : 'forma não informada';
    for (const [i, p] of plan.entries()) {
      await tx.financialTitle.create({
        data: {
          tenantId: ctx.tenantId!, direction: 'RECEIVABLE', counterpartyKind: 'CUSTOMER', customerId: order.customerId, counterpartyName: customer.name, description: `Pedido ${order.number} — ${customer.name} (${how})`,
          documentRef: String(order.number), installmentNo: i + 1, installmentTotal: plan.length, issueDate: new Date(), dueDate: p.due, amount: fromCents(p.cents), origin: 'SALES_ORDER', originRef: `${order.id}:${i + 1}`, createdById: ctx.userId,
        },
      });
    }
    return plan.length;
  }

  /** Cria as contas a receber das vendas já confirmadas que ainda não têm nenhuma (vendas feitas antes de existir a geração automática). */
  syncReceivables(ctx: AuthContext) {
    return this.prisma.withContext(ctx, async (tx) => {
      const candidates = await tx.salesOrder.findMany({
        where: { tenantId: ctx.tenantId!, channel: { not: 'MARKETPLACE' }, status: { in: ['CONFIRMED', 'PICKING', 'PACKED', 'SHIPPED', 'DELIVERED', 'CLOSED'] } },
        select: { id: true }, orderBy: { number: 'asc' }, take: 1000,
      });
      let orders = 0; let titles = 0;
      for (const c of candidates) {
        const order = await this.lock(tx, ctx, c.id, false);
        const n = await this.createReceivables(tx, ctx, order, { backfill: true });
        if (n) { orders++; titles += n; }
      }
      await this.audit.record(tx, ctx, { action: 'finance.receivables_synced', entity: 'sales_order', metadata: { orders, titles } });
      return { orders, titles };
    });
  }

  private async lock(tx: Tx, ctx: AuthContext, id: string, scoped = true) {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM sales_orders WHERE id = ${id}::uuid AND tenant_id = ${ctx.tenantId}::uuid FOR UPDATE`;
    const order = rows.length
      ? await tx.salesOrder.findFirst({
          where: { id, tenantId: ctx.tenantId!, ...(scoped ? { AND: [await this.scope(tx, ctx)] } : {}) },
          include: { items: { include: { product: { select: { sku: true, categoryId: true } } }, orderBy: { id: 'asc' } } },
        })
      : null;
    if (!order) throw new NotFoundException('Pedido não encontrado.');
    return order;
  }

  /** Valida referências do tenant, calcula preços/descontos/totais em centavos e resolve o vendedor. */
  /** Calcula preços, descontos e totais (usado também pelos orçamentos). */
  async priceItems(tx: Tx, ctx: AuthContext, dto: OrderInput, opts: PriceOpts = {}) { return this.prepare(tx, ctx, dto, opts); }

  private async prepare(tx: Tx, ctx: AuthContext, dto: OrderInput, opts: PriceOpts = {}) {
    if (dto.channel === 'MARKETPLACE' && ctx.roleKey !== 'system') throw new BadRequestException('Pedidos de marketplace são criados somente pela integração.');
    const [customer, wh] = await Promise.all([
      tx.customer.findFirst({ where: { id: dto.customerId, tenantId: ctx.tenantId!, active: true } }),
      tx.warehouse.findFirst({ where: { id: dto.warehouseId, tenantId: ctx.tenantId!, active: true } }),
    ]);
    if (!customer) throw new BadRequestException('Cliente inválido ou inativo.');
    if (dto.channel !== 'MARKETPLACE' && ['BOLETO', 'CHECK', 'OTHER'].includes(dto.paymentMethod ?? '') && !customer.creditApproved) throw new BadRequestException('Cliente liberado somente para venda à vista. Solicite à administração a aprovação de crédito no cadastro do cliente.');
    if (dto.channel !== 'MARKETPLACE' && !opts.skipDelinquency) await this.delinquency.assertNotBlocked(tx, ctx.tenantId!, customer.id);
    if (!wh) throw new BadRequestException('Depósito inválido ou inativo.');
    if (!dto.items.length) throw new BadRequestException('Inclua ao menos um item.');
    if (new Set(dto.items.map((i) => i.productId)).size !== dto.items.length) throw new BadRequestException('Produto repetido no pedido: some as quantidades em uma linha.');

    let salespersonId = dto.salespersonId ?? null;
    // Quem registra a venda é o vendedor: se o usuário ainda não tem cadastro de vendedor, ele é criado com o nome dele.
    const mine = dto.channel !== 'MARKETPLACE' && !opts.skipDelinquency ? await ensureSalesperson(tx, ctx, this.audit) : ctx.userId ? await tx.salesperson.findFirst({ where: { tenantId: ctx.tenantId!, userId: ctx.userId, active: true }, select: { id: true } }) : null;
    if (!ctx.permissions.has('sales.view_all')) salespersonId = mine?.id ?? null; // vendedor só vende em seu próprio nome
    else if (!salespersonId) salespersonId = mine?.id ?? null;
    if (salespersonId && !(await tx.salesperson.findFirst({ where: { id: salespersonId, tenantId: ctx.tenantId!, active: true } }))) throw new BadRequestException('Vendedor inválido ou inativo.');

    const products = await tx.product.findMany({ where: { tenantId: ctx.tenantId!, id: { in: dto.items.map((i) => i.productId) }, active: true, kind: 'PHYSICAL' } });
    const byId = new Map(products.map((p) => [p.id, p]));
    const priceTable: 'RETAIL' | 'WHOLESALE' = dto.priceTable ?? (customer.priceTable === 'WHOLESALE' ? 'WHOLESALE' : 'RETAIL');
    let subtotal = 0;
    let net = 0;
    const rows = dto.items.map((i) => {
      const p = byId.get(i.productId);
      if (!p) throw new BadRequestException('Produto inválido, inativo ou não físico.');
      // Venda por caixa: o preço cadastrado é o da caixa fechada; o da unidade é a caixa dividida (em centavos).
      const per = packOf(p);
      const mode: 'UNIT' | 'PACK' = i.sellMode ?? 'UNIT';
      if (mode === 'PACK' && per === null) throw new BadRequestException(`${p.sku} não é vendido por caixa: cadastre a unidade de venda "Caixa" e as unidades por caixa, ou venda por unidade.`);
      const basePrice = priceTable === 'WHOLESALE' && p.wholesalePrice != null ? Number(p.wholesalePrice) : p.suggestedPrice ? Number(p.suggestedPrice) : undefined;
      const tablePrice = basePrice === undefined ? undefined : per !== null && mode === 'UNIT' ? Math.round((basePrice / per) * 100) / 100 : basePrice;
      // Preço travado: quem não tem 'sales.price_edit' vende sempre pelo preço da tabela (ou por um preço já gravado no próprio documento
      // por um gerente). Integrações (contexto de sistema) e cópias internas de documentos já existentes não passam por esta trava.
      const canEditPrice = ctx.roleKey === 'system' || opts.trustPrices || ctx.permissions.has('sales.price_edit');
      if (!canEditPrice && i.unitPrice !== undefined) {
        const same = (a: number, b: number) => Math.abs(a - b) < 0.005;
        const ok = (tablePrice !== undefined && same(i.unitPrice, tablePrice)) || (opts.allowedPrices?.get(p.id) ?? []).some((v) => same(v, i.unitPrice!));
        if (!ok) throw new BadRequestException(`O preço de ${p.sku}${mode === 'PACK' ? ' (caixa)' : ''} é definido pela tabela${tablePrice !== undefined ? ` (R$ ${tablePrice.toFixed(2).replace('.', ',')})` : ''} e não pode ser alterado por você. Peça a um gerente para ajustar.`);
      }
      const price = i.unitPrice ?? tablePrice;
      if (price === undefined) throw new BadRequestException(canEditPrice ? `Informe o preço de ${p.sku} (sem preço sugerido).` : `${p.sku} está sem preço cadastrado. Peça a um gerente para cadastrar o preço do produto.`);
      const disc = i.discountPct ?? 0;
      // `quantity` gravada é SEMPRE em unidades (estoque, separação e nota usam unidades); na caixa fechada o total é exato (caixas × preço da caixa).
      const priceCents = Math.round(price * 100);
      const packs = mode === 'PACK' ? i.quantity : 0;
      const units = mode === 'PACK' ? i.quantity * (per as number) : i.quantity;
      const unitCents = mode === 'PACK' ? Math.round(priceCents / (per as number)) : priceCents;
      const total = mode === 'PACK' ? lineCents(priceCents, packs, disc) : lineCents(unitCents, units, disc);
      subtotal += mode === 'PACK' ? priceCents * packs : unitCents * units;
      net += total;
      const unitCost = p.costPrice != null && per !== null ? Number(p.costPrice) / per : p.costPrice; // o custo cadastrado também é o da caixa
      return {
        tenantId: ctx.tenantId!, productId: p.id, quantity: units, unitPrice: fromCents(unitCents), discountPct: disc, total: fromCents(total), costSnapshot: unitCost,
        sellMode: mode, packSize: mode === 'PACK' ? per : null, packPrice: mode === 'PACK' ? fromCents(priceCents) : null,
      };
    });
    const shippingCents = Math.round((dto.shipping ?? 0) * 100);
    return {
      salespersonId, rows, priceTable,
      totals: { subtotal: fromCents(subtotal), discountTotal: fromCents(subtotal - net), shipping: fromCents(shippingCents), total: fromCents(net + shippingCents) },
    };
  }
}

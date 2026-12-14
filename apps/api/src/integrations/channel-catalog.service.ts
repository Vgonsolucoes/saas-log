import { BadRequestException, ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { ChannelListing, MarketplaceConnection, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AuditService } from '../audit/audit.service';
import { AuthContext } from '../common/auth';
import { PrismaService } from '../prisma/prisma.service';
import { ConnectionConfig, ConnectionsService } from './connections.service';
import { ExternalOrder, RemoteStock, RETRYABLE } from './connector';
import { redactSecrets } from './crypto.service';
import { JobQueue } from './job-queue';
import { planStock, RemoteState } from './marketplace';
import { breakEvenPrice, checkPrice, evaluate, FeeProfile, normalizeFees, priceForMargin, publishableQty } from './pricing';

type Tx = Prisma.TransactionClient;
const num = (d: Prisma.Decimal | null | undefined) => (d === null || d === undefined ? null : Number(d));

export type SyncOutcome = { ok: true; result: Record<string, unknown> } | { ok: false; retryable: boolean; message: string; retryAfterMs?: number };

/** Anúncios, preços e categorias por canal + sincronização de estoque/preço (idempotente: só envia o que mudou). */
@Injectable()
export class ChannelCatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly connections: ConnectionsService,
    private readonly queue: JobQueue,
  ) {}

  private async conn(tx: Tx, ctx: Pick<AuthContext, 'tenantId'>, id: string) {
    const c = await tx.marketplaceConnection.findFirst({ where: { id, tenantId: ctx.tenantId! } });
    if (!c) throw new NotFoundException('Conexão não encontrada.');
    return c;
  }

  // ───────────── anúncios ─────────────

  listListings(ctx: AuthContext, connectionId: string) {
    return this.prisma.withContext(ctx, async (tx) => {
      const c = await this.conn(tx, ctx, connectionId);
      const cfg = c.config as ConnectionConfig;
      const fees = normalizeFees((c.config as { fees?: unknown }).fees);
      const seeCosts = ctx.permissions.has('pricing.view');
      const rows = await tx.channelListing.findMany({
        where: { tenantId: ctx.tenantId!, connectionId }, orderBy: { createdAt: 'asc' },
        include: { product: { select: { sku: true, name: true, costPrice: true, extraCost: true, minPrice: true } } },
      });
      const avail = await this.availability(tx, ctx.tenantId!, c.warehouseId, rows.map((r) => r.productId));
      return rows.map((r) => {
        const a = avail.get(r.productId) ?? 0;
        const price = num(r.price);
        const cost = num(r.product.costPrice);
        return {
          productId: r.productId, sku: r.product.sku, name: r.product.name, externalItemId: r.externalItemId, title: r.title, status: r.status,
          price, lastPublishedPrice: num(r.lastPublishedPrice), lastPublishedQty: r.lastPublishedQty, syncStatus: r.syncStatus, syncError: r.syncError, lastSyncAt: r.lastSyncAt,
          availableQty: a, publishableQty: publishableQty(a, cfg),
          ...(seeCosts ? { minPrice: num(r.product.minPrice), margin: price !== null && cost !== null ? evaluate(price, { cost, extraCost: num(r.product.extraCost) ?? 0 }, fees) : null } : {}),
        };
      });
    });
  }

  upsertListing(ctx: AuthContext, connectionId: string, dto: { productId: string; externalItemId?: string; title?: string }) {
    return this.prisma.withContext(ctx, async (tx) => {
      const c = await this.conn(tx, ctx, connectionId);
      if (c.status === 'DISCONNECTED') throw new ConflictException('Conexão desconectada.');
      if (!(await tx.product.findFirst({ where: { id: dto.productId, tenantId: ctx.tenantId!, kind: 'PHYSICAL', active: true }, select: { id: true } }))) throw new BadRequestException('Produto inválido, inativo ou não físico.');
      const current = await tx.channelListing.findUnique({ where: { connectionId_productId: { connectionId, productId: dto.productId } } });
      const ext = dto.externalItemId?.trim() || null;
      if (ext) {
        const taken = await tx.channelListing.findFirst({ where: { connectionId, externalItemId: ext, NOT: { productId: dto.productId } } });
        if (taken) throw new ConflictException('Este anúncio do canal já está vinculado a outro produto.');
      }
      const data = { externalItemId: ext, title: dto.title ?? current?.title ?? null, status: ext ? 'LINKED' : 'DRAFT' };
      const row = current
        ? await tx.channelListing.update({ where: { id: current.id }, data })
        : await tx.channelListing.create({ data: { tenantId: ctx.tenantId!, connectionId, productId: dto.productId, ...data } });
      // O vínculo alimenta a importação de pedidos (anúncio → produto).
      if (current?.externalItemId && current.externalItemId !== ext) {
        await tx.externalEntityMapping.updateMany({ where: { connectionId, entityType: 'LISTING', externalId: current.externalItemId }, data: { internalId: null } });
      }
      if (ext) {
        await tx.externalEntityMapping.upsert({
          where: { connectionId_entityType_externalId: { connectionId, entityType: 'LISTING', externalId: ext } },
          create: { tenantId: ctx.tenantId!, connectionId, entityType: 'LISTING', externalId: ext, internalId: dto.productId },
          update: { internalId: dto.productId },
        });
      }
      await this.audit.record(tx, ctx, { action: 'channel_listing.saved', entity: 'marketplace_connection', entityId: connectionId, metadata: { productId: dto.productId, externalItemId: ext } });
      return { id: row.id };
    });
  }

  // ───────────── preços ─────────────

  getFees(ctx: AuthContext, connectionId: string) {
    return this.prisma.withContext(ctx, async (tx) => normalizeFees(((await this.conn(tx, ctx, connectionId)).config as { fees?: unknown }).fees));
  }

  setFees(ctx: AuthContext, connectionId: string, fees: FeeProfile) {
    return this.prisma.withContext(ctx, async (tx) => {
      const c = await this.conn(tx, ctx, connectionId);
      const before = normalizeFees((c.config as { fees?: unknown }).fees);
      await tx.marketplaceConnection.update({ where: { id: connectionId }, data: { config: { ...(c.config as object), fees } as unknown as Prisma.InputJsonValue } });
      await this.audit.record(tx, ctx, { action: 'pricing.fees_changed', entity: 'marketplace_connection', entityId: connectionId, metadata: { before, after: fees } });
      return fees;
    });
  }

  /** Define o preço aprovado do anúncio, validando piso do produto e margem mínima do canal. Registra histórico. */
  setPrice(ctx: AuthContext, connectionId: string, productId: string, dto: { price: number; reason: string; confirmLargeChange?: boolean }) {
    return this.prisma.withContext(ctx, async (tx) => {
      const c = await this.conn(tx, ctx, connectionId);
      const listing = await tx.channelListing.findUnique({ where: { connectionId_productId: { connectionId, productId } }, include: { product: true } });
      if (!listing) throw new NotFoundException('Crie o anúncio deste produto no canal antes de definir o preço.');
      const fees = normalizeFees((c.config as { fees?: unknown }).fees);
      const p = listing.product;
      const check = checkPrice(dto.price, { cost: num(p.costPrice), extraCost: num(p.extraCost), minPrice: num(p.minPrice) }, fees);
      if (!check.ok) throw new UnprocessableEntityException({ message: check.reason, evaluation: check.evaluation });
      const prev = num(listing.price);
      if (prev && Math.abs(dto.price - prev) / prev > 0.2 && !dto.confirmLargeChange) {
        throw new ConflictException({ message: 'Variação de preço acima de 20%: confirme explicitamente a alteração.', requiresConfirmation: true, from: prev, to: dto.price });
      }
      await tx.channelListing.update({ where: { id: listing.id }, data: { price: dto.price.toFixed(2) } });
      await tx.priceHistory.create({
        data: { tenantId: ctx.tenantId!, productId, connectionId, oldPrice: prev === null ? null : prev.toFixed(2), newPrice: dto.price.toFixed(2), marginPct: check.evaluation ? check.evaluation.marginPct.toFixed(2) : null, reason: dto.reason, userId: ctx.userId },
      });
      await this.audit.record(tx, ctx, { action: 'pricing.channel_price_set', entity: 'product', entityId: productId, metadata: { connectionId, from: prev, to: dto.price, marginPct: check.evaluation?.marginPct ?? null, reason: dto.reason } });
      return { price: dto.price, evaluation: check.evaluation, appliesAt: c.config && (c.config as ConnectionConfig).priceSync ? 'próxima sincronização' : 'não será enviado ao canal (envio de preços desligado na conexão)' };
    });
  }

  priceHistory(ctx: AuthContext, connectionId: string, productId?: string) {
    return this.prisma.withContext(ctx, async (tx) => {
      await this.conn(tx, ctx, connectionId);
      const rows = await tx.priceHistory.findMany({ where: { tenantId: ctx.tenantId!, connectionId, ...(productId ? { productId } : {}) }, orderBy: { id: 'desc' }, take: 100 });
      return rows.map((r) => ({ ...r, id: r.id.toString() }));
    });
  }

  // ───────────── categorias ─────────────

  listCategoryMap(ctx: AuthContext, connectionId: string) {
    return this.prisma.withContext(ctx, async (tx) => {
      await this.conn(tx, ctx, connectionId);
      return tx.channelCategoryMapping.findMany({ where: { tenantId: ctx.tenantId!, connectionId }, include: { category: { select: { name: true } } }, orderBy: { createdAt: 'asc' } });
    });
  }

  setCategoryMap(ctx: AuthContext, connectionId: string, dto: { categoryId: string; externalCategoryId: string; externalCategoryName?: string }) {
    return this.prisma.withContext(ctx, async (tx) => {
      await this.conn(tx, ctx, connectionId);
      if (!(await tx.productCategory.findFirst({ where: { id: dto.categoryId, tenantId: ctx.tenantId! }, select: { id: true } }))) throw new BadRequestException('Categoria inválida.');
      const row = await tx.channelCategoryMapping.upsert({
        where: { connectionId_categoryId: { connectionId, categoryId: dto.categoryId } },
        create: { tenantId: ctx.tenantId!, connectionId, categoryId: dto.categoryId, externalCategoryId: dto.externalCategoryId.trim(), externalCategoryName: dto.externalCategoryName },
        update: { externalCategoryId: dto.externalCategoryId.trim(), externalCategoryName: dto.externalCategoryName },
      });
      await this.audit.record(tx, ctx, { action: 'channel_category.mapped', entity: 'marketplace_connection', entityId: connectionId, metadata: { categoryId: dto.categoryId, externalCategoryId: dto.externalCategoryId } });
      return row;
    });
  }

  removeCategoryMap(ctx: AuthContext, connectionId: string, categoryId: string) {
    return this.prisma.withContext(ctx, async (tx) => {
      const n = await tx.$executeRaw`DELETE FROM channel_category_mappings WHERE tenant_id = ${ctx.tenantId}::uuid AND connection_id = ${connectionId}::uuid AND category_id = ${categoryId}::uuid`;
      if (!n) throw new NotFoundException('Mapeamento não encontrado.');
      await this.audit.record(tx, ctx, { action: 'channel_category.unmapped', entity: 'marketplace_connection', entityId: connectionId, metadata: { categoryId } });
      return { ok: true };
    });
  }

  // ───────────── sincronização ─────────────

  requestSync(ctx: AuthContext, connectionId: string) {
    return this.prisma.withContext(ctx, async (tx) => {
      const c = await this.conn(tx, ctx, connectionId);
      if (!['ACTIVE', 'SYNC_ERROR'].includes(c.status)) throw new ConflictException('Ative a conexão para sincronizar anúncios.');
      const job = await this.queue.enqueue(tx, ctx.tenantId!, { type: 'channel.sync', connectionId, idempotencyKey: `sync-manual:${connectionId}:${Math.floor(Date.now() / 30_000)}` });
      return { jobId: job.id, alreadyQueued: !job.created };
    });
  }

  private async availability(tx: Tx, tenantId: string, warehouseId: string | null, productIds: string[]): Promise<Map<string, number>> {
    if (!warehouseId || !productIds.length) return new Map();
    const rows = await tx.stockBalance.findMany({ where: { tenantId, warehouseId, productId: { in: productIds } } });
    return new Map(rows.map((b) => [b.productId, b.onHand - b.reserved - b.blocked]));
  }

  /**
   * Envia ao canal apenas o que mudou desde o último envio (estoque publicável e preço aprovado). Repetir é seguro.
   * Conectores sem a operação (NOT_IMPLEMENTED/UNSUPPORTED) deixam o anúncio como BLOCKED — nunca "sincronizado".
   */
  async sync(tenantId: string, connectionId: string, productIds?: string[]): Promise<SyncOutcome> {
    const ctx = { tenantId };
    const loaded = await this.prisma.withContext(ctx, async (tx) => {
      const c = await tx.marketplaceConnection.findFirst({ where: { id: connectionId, tenantId } });
      if (!c) return null;
      const listings = await tx.channelListing.findMany({ where: { tenantId, connectionId, externalItemId: { not: null }, status: 'LINKED', ...(productIds ? { productId: { in: productIds } } : {}) }, include: { product: true }, orderBy: { createdAt: 'asc' } });
      return { c, listings, avail: await this.availability(tx, tenantId, c.warehouseId, listings.map((l) => l.productId)) };
    });
    if (!loaded) return { ok: false, retryable: false, message: 'Conexão não encontrada.' };
    const { c, listings, avail } = loaded;
    const cfg = c.config as ConnectionConfig;
    if (this.connections.supports(c.provider, 'readInventory')) return this.syncHub(tenantId, c, listings);
    const fees = normalizeFees((c.config as { fees?: unknown }).fees);
    if (!cfg.stockSync && !cfg.priceSync) return { ok: true, result: { skipped: 'envio de estoque e preço desligado na conexão' } };
    if (!c.warehouseId) return { ok: true, result: { skipped: 'depósito de origem não definido' } };

    const sum = { checked: listings.length, stockSent: 0, priceSent: 0, unchanged: 0, blocked: 0, errors: 0 };
    for (const l of listings) {
      const update: Prisma.ChannelListingUncheckedUpdateInput = {};
      const notes: string[] = [];
      let blocked: string | null = null;
      let failed: string | null = null;
      let touched = false;

      const qty = cfg.stockSync ? publishableQty(avail.get(l.productId) ?? 0, cfg) : null;
      if (qty !== null && qty !== l.lastPublishedQty) {
        touched = true;
        const r = await this.connections.call(tenantId, connectionId, 'updateInventory', (cn, cc) => cn.updateInventory(cc, { externalId: l.externalItemId!, quantity: qty }));
        if (r.ok) { update.lastPublishedQty = qty; sum.stockSent++; }
        else if (r.code === 'NOT_IMPLEMENTED' || r.code === 'UNSUPPORTED') blocked = r.message;
        else if (RETRYABLE.includes(r.code)) { await this.persist(tenantId, l.id, update); return { ok: false, retryable: true, message: `${r.code}: ${r.message}`, retryAfterMs: r.retryAfterMs }; }
        else if (r.code === 'AUTH') return { ok: false, retryable: false, message: `AUTH: ${r.message}` };
        else failed = `estoque: ${r.message}`;
      }

      const price = cfg.priceSync ? num(l.price) : null;
      if (price !== null && price !== num(l.lastPublishedPrice)) {
        // Revalida no momento do envio: custo/tarifas podem ter mudado desde a aprovação.
        const check = checkPrice(price, { cost: num(l.product.costPrice), extraCost: num(l.product.extraCost), minPrice: num(l.product.minPrice) }, fees);
        if (!check.ok) { failed = `preço não enviado: ${check.reason}`; touched = true; }
        else {
          touched = true;
          const r = await this.connections.call(tenantId, connectionId, 'updatePrice', (cn, cc) => cn.updatePrice(cc, { externalId: l.externalItemId!, price }));
          if (r.ok) { update.lastPublishedPrice = price.toFixed(2); sum.priceSent++; }
          else if (r.code === 'NOT_IMPLEMENTED' || r.code === 'UNSUPPORTED') blocked = blocked ?? r.message;
          else if (RETRYABLE.includes(r.code)) { await this.persist(tenantId, l.id, update); return { ok: false, retryable: true, message: `${r.code}: ${r.message}`, retryAfterMs: r.retryAfterMs }; }
          else if (r.code === 'AUTH') return { ok: false, retryable: false, message: `AUTH: ${r.message}` };
          else failed = `preço: ${r.message}`;
        }
      }

      if (!touched) { sum.unchanged++; continue; }
      if (blocked) { sum.blocked++; notes.push(blocked); }
      if (failed) { sum.errors++; notes.push(failed); }
      update.syncStatus = failed ? 'ERROR' : blocked ? 'BLOCKED' : 'OK';
      update.syncError = notes.length ? redactSecrets(notes.join(' | ')).slice(0, 500) : null;
      update.lastSyncAt = new Date();
      await this.persist(tenantId, l.id, update);
    }
    return { ok: true, result: sum };
  }

  /**
   * Hub: um SKU de lá alimenta todos os anúncios ligados a ele, então basta manter UM saldo certo. A cada passada lemos o saldo do hub,
   * comparamos com o publicável do ERP e corrigimos a diferença, venha ela de onde vier. Com o envio desligado, só lê e mostra a diferença.
   */
  private async syncHub(tenantId: string, c: MarketplaceConnection, listings: ChannelListing[]): Promise<SyncOutcome> {
    const cfg = c.config as ConnectionConfig;
    const push = cfg.stockSync === true && !!c.warehouseId;
    const sum = { checked: 0, stockSent: 0, unchanged: 0, waiting: 0, blocked: 0, errors: 0, divergent: 0 };
    // Os conferidos há mais tempo primeiro: se o limite de chamadas interromper, a próxima tentativa continua de onde parou.
    const queue = [...listings].sort((a, b) => (a.remoteCheckedAt?.getTime() ?? 0) - (b.remoteCheckedAt?.getTime() ?? 0));
    for (let i = 0; i < queue.length; i += 100) {
      const chunk = queue.slice(i, i + 100);
      const read = await this.connections.call(tenantId, c.id, 'readInventory', (cn, cc) => cn.readInventory!(cc, { externalIds: chunk.map((l) => l.externalItemId!) }));
      if (!read.ok) return this.hubFailure(tenantId, push ? chunk : [], read);
      const remote = new Map(read.data.map((r) => [r.externalId.toLowerCase(), r]));
      // O saldo do ERP é lido DEPOIS do saldo do hub: o que mudar daqui em diante gera outra tarefa.
      const { targets, ordersReadAt } = await this.hubTargets(tenantId, c.id, chunk.map((l) => l.productId));
      const now = new Date();
      const updates = new Map<string, Prisma.ChannelListingUncheckedUpdateInput>();
      const toSend: { l: ChannelListing; r: RemoteStock; onHand: number; target: number; state: RemoteState }[] = [];
      for (const l of chunk) {
        sum.checked++;
        const r = remote.get(l.externalItemId!.toLowerCase());
        if (!r || !r.active) {
          sum.errors++;
          updates.set(l.id, { remoteQty: null, remoteState: Prisma.DbNull, remoteCheckedAt: now, syncStatus: 'ERROR', syncError: r ? 'O SKU está inativo no canal.' : 'O SKU não existe mais no canal: associe o produto de novo.' });
          continue;
        }
        const target = targets.get(l.productId) ?? 0;
        const plan = planStock({ target, remote: r, known: l.remoteState as unknown as RemoteState | null, now, ordersReadAt });
        const base = { remoteQty: r.available, remoteState: plan.state as unknown as Prisma.InputJsonValue, remoteCheckedAt: now };
        if (r.available !== target) sum.divergent++;
        if (r.isKit) { sum.blocked++; updates.set(l.id, { ...base, syncStatus: 'BLOCKED', syncError: 'É um kit no canal: o saldo vem das peças que o compõem.' }); continue; }
        if (!push) { updates.set(l.id, { ...base, syncStatus: null, syncError: null }); continue; }
        if (plan.action === 'none') { sum.unchanged++; updates.set(l.id, { ...base, lastPublishedQty: target, syncStatus: 'OK', syncError: null }); continue; }
        if (plan.action === 'hold') { sum.waiting++; updates.set(l.id, { ...base, syncStatus: 'PENDING', syncError: 'O saldo mudou no canal: aguardando conferir os pedidos novos antes de aumentar.' }); continue; }
        updates.set(l.id, base);
        toSend.push({ l, r, onHand: plan.onHand, target, state: plan.state });
      }
      if (toSend.length) {
        const sent = await this.connections.call(tenantId, c.id, 'setInventory', (cn, cc) => cn.setInventory!(cc, {
          idempotencyKey: `erp-${randomUUID()}`, items: toSend.map((s) => ({ externalId: s.l.externalItemId!, onHand: s.onHand, expectedOnHand: s.r.onHand })),
        }));
        // Sem resposta confiável nada é dado como enviado: a leitura da próxima passada mostra se o saldo foi ou não gravado.
        if (!sent.ok) { await this.persistAll(tenantId, updates); return this.hubFailure(tenantId, toSend.map((s) => s.l), sent); }
        for (const [n, s] of toSend.entries()) {
          const res = sent.data[n];
          const upd = updates.get(s.l.id)!;
          if (res.ok && res.after) {
            sum.stockSent++;
            sum.divergent--;
            const stores = s.r.stores.map((st) => ({ ...st, push: res.stores?.find((x) => x.marketplace === st.marketplace && x.storeId === st.storeId)?.push }));
            const off = stores.filter((st) => st.push === 'not_queued');
            Object.assign(upd, {
              remoteQty: res.after.available, lastPublishedQty: s.target, lastSyncAt: now, syncStatus: 'OK',
              syncError: off.length ? `Saldo gravado, mas a LOJEXA ainda não enviou para: ${off.map((o) => o.storeName ?? o.marketplace).join(', ')}. Ela repete sozinha em até 1h30.` : null,
              remoteState: { ...s.state, available: res.after.available, onHand: res.after.onHand, stores } as unknown as Prisma.InputJsonValue,
            });
          } else if (res.retry) { sum.waiting++; Object.assign(upd, { syncStatus: 'PENDING', syncError: 'O saldo mudou no canal durante o envio: nova tentativa automática.' }); }
          else if (res.blocked) { sum.blocked++; Object.assign(upd, { syncStatus: 'BLOCKED', syncError: res.message }); }
          else { sum.errors++; Object.assign(upd, { syncStatus: 'ERROR', syncError: redactSecrets(res.message ?? 'Recusado pelo canal.').slice(0, 500) }); }
        }
      }
      await this.persistAll(tenantId, updates);
      // Só os que mudaram no meio do envio voltam já; os que esperam pedidos são retomados depois da próxima leitura de pedidos.
      const again = toSend.filter((s) => updates.get(s.l.id)!.syncStatus === 'PENDING').map((s) => s.l.productId);
      if (again.length) {
        await this.prisma.withContext({ tenantId }, (tx) => this.queue.enqueue(tx, tenantId, { type: 'channel.sync', connectionId: c.id, payload: { productIds: again }, idempotencyKey: `sync-again:${c.id}:${Math.floor(Date.now() / 15_000)}`, runAt: new Date(Date.now() + 15_000) }));
      }
    }
    return { ok: true, result: { ...sum, ...(push ? {} : { readOnly: 'envio de estoque desligado: só conferência' }) } };
  }

  /** Disponível do ERP por produto, já sem as vendas do canal que ainda não conseguiram reservar, e quando os pedidos foram lidos. */
  private hubTargets(tenantId: string, connectionId: string, productIds: string[]) {
    return this.prisma.withContext({ tenantId }, (tx) => this.stockFor(tx, tenantId, connectionId, productIds));
  }

  async stockFor(tx: Tx, tenantId: string, connectionId: string, productIds: string[]) {
    const c = await tx.marketplaceConnection.findFirstOrThrow({ where: { id: connectionId, tenantId } });
    const balances = c.warehouseId ? await tx.stockBalance.findMany({ where: { tenantId, warehouseId: c.warehouseId, productId: { in: productIds } } }) : [];
    const available = new Map(balances.map((b) => [b.productId, b.onHand - b.reserved - b.blocked]));
    const owed = await this.unreserved(tx, tenantId, c, productIds);
    const targets = new Map(productIds.map((id) => [id, publishableQty((available.get(id) ?? 0) - (owed.get(id) ?? 0), c.config as ConnectionConfig)]));
    return { targets, available, reserved: new Map(balances.map((b) => [b.productId, b.reserved])), ordersReadAt: c.lastSyncAt };
  }

  /** Unidades vendidas nos marketplaces e ainda sem reserva no ERP (falta de saldo ou item sem vínculo): não podem ser anunciadas de novo. */
  private async unreserved(tx: Tx, tenantId: string, c: MarketplaceConnection, productIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (!c.warehouseId || !productIds.length) return out;
    const add = (id: string, n: number) => out.set(id, (out.get(id) ?? 0) + n);
    const waiting = await tx.salesOrderItem.groupBy({ by: ['productId'], where: { tenantId, productId: { in: productIds }, order: { channel: 'MARKETPLACE', status: 'PENDING_APPROVAL', warehouseId: c.warehouseId } }, _sum: { quantity: true } });
    for (const w of waiting) add(w.productId, w._sum.quantity ?? 0);
    const orphans = await tx.externalOrder.findMany({ where: { tenantId, connectionId: c.id, status: 'NEEDS_ATTENTION', salesOrderId: null, stage: { in: ['PAID', 'CANCEL_REQUESTED'] } }, select: { payload: true }, take: 500 });
    const items = orphans.flatMap((o) => (o.payload as unknown as ExternalOrder).items ?? []);
    if (items.length) {
      const maps = await tx.externalEntityMapping.findMany({ where: { tenantId, connectionId: c.id, entityType: 'LISTING', externalId: { in: items.map((i) => i.externalItemId) }, internalId: { in: productIds } } });
      const byItem = new Map(maps.map((m) => [m.externalId, m.internalId!]));
      for (const i of items) if (byItem.has(i.externalItemId) && i.quantity > 0) add(byItem.get(i.externalItemId)!, i.quantity);
    }
    return out;
  }

  private async hubFailure(tenantId: string, listings: ChannelListing[], r: { code: string; message: string; retryAfterMs?: number }): Promise<SyncOutcome> {
    const retryable = (RETRYABLE as string[]).includes(r.code);
    if (listings.length) {
      const note = redactSecrets(r.message).slice(0, 400);
      await this.prisma.withContext({ tenantId }, (tx) => tx.channelListing.updateMany({ where: { tenantId, id: { in: listings.map((l) => l.id) } }, data: { syncStatus: retryable ? 'PENDING' : 'ERROR', syncError: retryable ? `${note} Nova tentativa automática.` : note } }));
    }
    return { ok: false, retryable, message: `${r.code}: ${r.message}`, retryAfterMs: r.retryAfterMs };
  }

  private persistAll(tenantId: string, updates: Map<string, Prisma.ChannelListingUncheckedUpdateInput>) {
    return this.prisma.withContext({ tenantId }, async (tx) => { for (const [id, data] of updates) await tx.channelListing.update({ where: { id }, data }); }, 60_000);
  }

  private persist(tenantId: string, id: string, data: Prisma.ChannelListingUncheckedUpdateInput) {
    if (!Object.keys(data).length) return Promise.resolve();
    return this.prisma.withContext({ tenantId }, (tx) => tx.channelListing.update({ where: { id }, data }));
  }
}

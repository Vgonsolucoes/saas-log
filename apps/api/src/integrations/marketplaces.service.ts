import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { MarketplaceConnection, Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { AuthContext } from '../common/auth';
import { PrismaService } from '../prisma/prisma.service';
import { ChannelCatalogService } from './channel-catalog.service';
import { ChannelProductsService } from './channel-products.service';
import { ConnectionConfig, ConnectionsService, throwFor } from './connections.service';
import { ExternalListingLink, ExternalOrder } from './connector';
import { HubCatalogService } from './hub-catalog.service';
import { JobQueue } from './job-queue';
import { marketplaceLabel, RemoteState } from './marketplace';
import { OrderImportService } from './order-import.service';

type Tx = Prisma.TransactionClient;
const sql = Prisma.sql;
const PAGE = 50;
const SYNCABLE = ['ACTIVE', 'SYNC_ERROR'];
const like = (q: string) => `%${q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export interface OrdersFilter { from?: string; to?: string; marketplace?: string; status?: string; q?: string; connectionId?: string; page?: number; pageSize?: number }
export interface ItemsFilter { view?: string; marketplace?: string; q?: string; connectionId?: string; page?: number }

/** Central de Marketplaces: visão única de pedidos, anúncios e saldo de todas as conexões da empresa. Nada aqui grava saldo diretamente. */
@Injectable()
export class MarketplacesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly connections: ConnectionsService,
    private readonly catalog: ChannelCatalogService,
    private readonly products: ChannelProductsService,
    private readonly hub: HubCatalogService,
    private readonly importer: OrderImportService,
    private readonly queue: JobQueue,
  ) {}

  /** Condições da busca de pedidos. As datas são dias no fuso de Brasília. */
  private orderFilter(tenantId: string, q: OrdersFilter) {
    const w: Prisma.Sql[] = [sql`o.tenant_id = ${tenantId}::uuid`];
    if (q.from) w.push(sql`o.ordered_at >= ((${q.from}::date)::timestamp AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'UTC'`);
    if (q.to) w.push(sql`o.ordered_at < ((${q.to}::date + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'UTC'`);
    if (q.marketplace) w.push(sql`o.marketplace = ${q.marketplace}`);
    if (q.connectionId) w.push(sql`o.connection_id = ${q.connectionId}::uuid`);
    if (q.status) w.push(sql`o.status = ${q.status}`);
    if (q.q?.trim()) {
      const t = like(q.q);
      w.push(sql`(o.order_number ILIKE ${t} OR o.tracking_code ILIKE ${t}
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(o.payload->'items') = 'array' THEN o.payload->'items' ELSE '[]'::jsonb END) e WHERE e->>'sku' ILIKE ${t} OR e->>'title' ILIKE ${t})
        OR EXISTS (SELECT 1 FROM sales_order_items i JOIN products p ON p.id = i.product_id WHERE i.tenant_id = o.tenant_id AND i.order_id = o.sales_order_id AND (p.sku ILIKE ${t} OR p.name ILIKE ${t})))`);
    }
    return Prisma.join(w, ' AND ');
  }

  /** Pedidos do período, uma linha por pedido: o mesmo pedido visto por duas conexões conta uma vez. */
  private distinctOrders(tenantId: string, q: OrdersFilter) {
    return sql`SELECT DISTINCT ON (o.marketplace, o.order_number) o.marketplace, o.status, o.ordered_at, coalesce(o.total, s.total, 0) AS total
      FROM external_orders o LEFT JOIN sales_orders s ON s.id = o.sales_order_id AND s.tenant_id = o.tenant_id
      WHERE ${this.orderFilter(tenantId, q)} ORDER BY o.marketplace, o.order_number, o.updated_at DESC`;
  }

  overview(ctx: AuthContext, q: OrdersFilter) {
    const tenantId = ctx.tenantId!;
    return this.prisma.withContext(ctx, async (tx) => {
      const orders = this.distinctOrders(tenantId, q);
      const rows = await tx.$queryRaw<{ marketplace: string; orders: number; revenue: string; waiting: number; unpaid: number; cancelled: number; returned: number }[]>`
        SELECT marketplace,
          count(*) FILTER (WHERE status NOT IN ('CANCELLED', 'AWAITING_PAYMENT', 'RETURNED'))::int AS orders,
          coalesce(sum(total) FILTER (WHERE status NOT IN ('CANCELLED', 'AWAITING_PAYMENT', 'RETURNED')), 0)::text AS revenue,
          count(*) FILTER (WHERE status = 'NEEDS_ATTENTION')::int AS waiting, count(*) FILTER (WHERE status = 'AWAITING_PAYMENT')::int AS unpaid,
          count(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled, count(*) FILTER (WHERE status = 'RETURNED')::int AS returned
        FROM (${orders}) o GROUP BY marketplace ORDER BY sum(total) DESC`;
      const series = await tx.$queryRaw<{ day: string; marketplace: string; orders: number; revenue: string }[]>`
        SELECT to_char(ordered_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') AS day, marketplace, count(*)::int AS orders, sum(total)::text AS revenue
        FROM (${orders}) o WHERE status NOT IN ('CANCELLED', 'AWAITING_PAYMENT', 'RETURNED') AND ordered_at IS NOT NULL GROUP BY 1, 2 ORDER BY 1`;
      const conns = await this.liveConnections(tx, tenantId);
      const unlinked = await tx.channelItem.count({ where: { tenantId, status: 'NEW', connectionId: { in: conns.map((c) => c.id) }, OR: [{ channelStatus: null }, { channelStatus: { not: 'removed' } }] } });
      const failedJobs24h = await tx.backgroundJob.count({ where: { tenantId, connectionId: { not: null }, status: { in: ['FAILED', 'DEAD'] }, createdAt: { gte: new Date(Date.now() - 86_400_000) } } });
      const stock = await this.stockRows(tx, tenantId, conns, q);
      const central = new Map(stock.map((s) => [`${s.warehouseId}:${s.productId}`, Math.max(0, s.available)]));
      const sum = (k: 'orders' | 'waiting' | 'unpaid' | 'cancelled' | 'returned') => rows.reduce((n, r) => n + r[k], 0);
      return {
        generatedAt: new Date().toISOString(),
        totals: {
          orders: sum('orders'), revenue: rows.reduce((n, r) => n + Math.round(Number(r.revenue) * 100), 0) / 100,
          waiting: sum('waiting'), unpaid: sum('unpaid'), cancelled: sum('cancelled'), returned: sum('returned'),
        },
        byMarketplace: rows.map((r) => ({ ...r, label: marketplaceLabel(r.marketplace), revenue: Number(r.revenue) })),
        series: series.map((s) => ({ ...s, revenue: Number(s.revenue) })),
        stock: {
          listedProducts: new Set(stock.map((s) => s.productId)).size, unlinked, centralAvailable: [...central.values()].reduce((n, v) => n + v, 0),
          divergent: stock.filter((s) => s.divergent).length, failing: stock.filter((s) => s.syncStatus === 'ERROR' || s.syncStatus === 'PENDING').length,
        },
        failedJobs24h,
        connections: conns.map((c) => {
          const cfg = c.config as ConnectionConfig;
          return {
            id: c.id, label: c.label, provider: c.provider, status: c.status, account: c.externalAccountId, lastSyncAt: c.lastSyncAt, lastError: c.lastError,
            stockSync: cfg.stockSync === true, orderImport: cfg.orderImport !== false, stores: (cfg.hubInfo?.stores ?? []).map((s) => ({ ...s, marketplaceLabel: marketplaceLabel(s.marketplace) })),
          };
        }),
        marketplaces: await this.marketplaceList(tx, tenantId),
      };
    }, 30_000);
  }

  private liveConnections(tx: Tx, tenantId: string) {
    return tx.marketplaceConnection.findMany({ where: { tenantId, status: { not: 'DISCONNECTED' } }, orderBy: { createdAt: 'asc' } });
  }

  private async marketplaceList(tx: Tx, tenantId: string) {
    const rows = await tx.$queryRaw<{ m: string }[]>`SELECT marketplace AS m FROM external_orders WHERE tenant_id = ${tenantId}::uuid UNION SELECT marketplace FROM channel_item_links WHERE tenant_id = ${tenantId}::uuid`;
    return rows.map((r) => ({ value: r.m, label: marketplaceLabel(r.m) })).sort((a, b) => a.label.localeCompare(b.label, 'pt-BR'));
  }

  // ───────────── pedidos ─────────────

  orders(ctx: AuthContext, q: OrdersFilter) {
    const page = q.page ?? 1;
    const size = q.pageSize ?? PAGE;
    return this.prisma.withContext(ctx, async (tx) => {
      const where = this.orderFilter(ctx.tenantId!, q);
      const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM external_orders o WHERE ${where}`;
      const items = await tx.$queryRaw<{ marketplace: string }[]>`
        SELECT o.id, o.marketplace, o.order_number AS "orderNumber", o.status, o.external_status AS "externalStatus", o.status_label AS "statusLabel", o.stage, o.reason, o.store_name AS "storeName",
          o.ordered_at AS "orderedAt", o.channel_updated_at AS "channelUpdatedAt", o.updated_at AS "updatedAt", coalesce(o.total, s.total)::float8 AS total, o.tracking_code AS "trackingCode", o.carrier,
          o.payload->'details'->>'buyerLabel' AS buyer, o.connection_id AS "connectionId", c.label AS "connectionLabel", o.sales_order_id AS "salesOrderId", s.number AS "salesOrderNumber", s.status::text AS "salesOrderStatus",
          CASE WHEN jsonb_typeof(o.payload->'items') = 'array' THEN jsonb_array_length(o.payload->'items') ELSE 0 END AS "itemCount"
        FROM external_orders o JOIN marketplace_connections c ON c.id = o.connection_id LEFT JOIN sales_orders s ON s.id = o.sales_order_id AND s.tenant_id = o.tenant_id
        WHERE ${where} ORDER BY o.ordered_at DESC NULLS LAST, o.id LIMIT ${size} OFFSET ${(page - 1) * size}`;
      return { total: n, page, pageSize: size, items: items.map((i) => ({ ...i, marketplaceLabel: marketplaceLabel(i.marketplace) })), marketplaces: await this.marketplaceList(tx, ctx.tenantId!) };
    });
  }

  private ledger(ctx: AuthContext, id: string) {
    return this.prisma.withContext(ctx, async (tx) => {
      const o = await tx.externalOrder.findFirst({
        where: { id, tenantId: ctx.tenantId! },
        include: { connection: { select: { id: true, label: true, provider: true } }, salesOrder: { select: { id: true, number: true, status: true, total: true } } },
      });
      if (!o) throw new NotFoundException('Pedido não encontrado.');
      return o;
    });
  }

  async order(ctx: AuthContext, id: string) {
    const { payload, hubOrderId, ...o } = await this.ledger(ctx, id);
    const p = payload as unknown as ExternalOrder;
    const items = p.items ?? [];
    return this.prisma.withContext(ctx, async (tx) => {
      const tenantId = ctx.tenantId!;
      const maps = await tx.externalEntityMapping.findMany({ where: { tenantId, connectionId: o.connectionId, entityType: 'LISTING', externalId: { in: items.map((i) => i.externalItemId) }, internalId: { not: null } } });
      const prods = await tx.product.findMany({
        where: { tenantId, OR: [{ id: { in: maps.map((m) => m.internalId!) } }, { sku: { in: items.map((i) => i.sku).filter((s): s is string => !!s) } }] }, select: { id: true, sku: true, name: true },
      });
      const events = await tx.externalOrderEvent.findMany({ where: { tenantId, externalOrderId: id }, orderBy: { id: 'asc' } });
      return {
        ...o, marketplaceLabel: marketplaceLabel(o.marketplace), buyer: p.details?.buyerLabel ?? p.buyer?.nickname ?? null, cancelReason: p.details?.cancelReason ?? null, invoice: p.details?.invoice ?? null, giftItems: p.details?.giftItems ?? 0,
        canFetchOriginal: !!hubOrderId && this.connections.supports(o.connection.provider, 'fetchOrder'),
        canLinkListings: this.connections.supports(o.connection.provider, 'saveListingLink') && (p.details?.marketplace ?? o.marketplace) !== o.connection.provider,
        items: items.map((i) => {
          const internal = maps.find((m) => m.externalId === i.externalItemId)?.internalId;
          return {
            sku: i.sku ?? null, title: i.title ?? null, quantity: i.quantity, unitPrice: i.unitPrice, externalItemId: i.externalItemId, listingId: i.listingId ?? null, unlinkedListing: i.externalItemId.startsWith('anuncio:'),
            product: prods.find((x) => (internal ? x.id === internal : x.sku === i.sku)) ?? null,
          };
        }),
        events: events.map((e) => ({ ...e, id: e.id.toString() })),
      };
    });
  }

  /** O pedido como está agora no canal, sem gravar nada. */
  async original(ctx: AuthContext, id: string) {
    const o = await this.ledger(ctx, id);
    if (!o.hubOrderId || !this.connections.supports(o.connection.provider, 'fetchOrder')) throw new ConflictException('Este canal não permite consultar o pedido avulso.');
    const r = await this.connections.call(ctx.tenantId!, o.connectionId, 'fetchOrder', (c, cc) => c.fetchOrder!(cc, { hubId: o.hubOrderId! }));
    if (!r.ok) throwFor(r);
    if (!r.data) throw new NotFoundException('O canal não devolveu este pedido.');
    const { raw: _raw, ...order } = r.data;
    return { readAt: new Date().toISOString(), order };
  }

  async reprocess(ctx: AuthContext, id: string) {
    const o = await this.ledger(ctx, id);
    if (o.status !== 'NEEDS_ATTENTION') throw new ConflictException('Este pedido não tem pendência.');
    // Relê no canal quando dá: um vínculo feito depois só aparece na versão atual do pedido.
    let order = o.payload as unknown as ExternalOrder;
    if (o.hubOrderId && this.connections.supports(o.connection.provider, 'fetchOrder')) {
      const r = await this.connections.call(ctx.tenantId!, o.connectionId, 'fetchOrder', (c, cc) => c.fetchOrder!(cc, { hubId: o.hubOrderId! }));
      if (r.ok && r.data) order = r.data;
    }
    await this.importer.importOrders(ctx.tenantId!, o.connectionId, [order]);
    const now = await this.ledger(ctx, id);
    return { id, status: now.status, reason: now.reason };
  }

  // ───────────── ligação de anúncios no hub ─────────────

  /**
   * Liga, no hub, o anúncio de um item de pedido que chegou sem SKU ao SKU do hub que corresponde a um produto do ERP — como o painel do hub
   * faria, sem sair do ERP. O código informado é o SKU do produto no ERP (associado a um SKU do hub nesta conexão) ou o próprio SKU do hub.
   * Depois o pedido pendente é processado de novo, já com o item ligado.
   */
  async linkOrderItem(ctx: AuthContext, id: string, dto: { index: number; sku: string; quantityFactor?: number }) {
    const o = await this.ledger(ctx, id);
    if (!this.connections.supports(o.connection.provider, 'saveListingLink')) throw new ConflictException('Este canal não permite ligar anúncios pelo ERP.');
    const order = o.payload as unknown as ExternalOrder;
    const item = order.items?.[dto.index];
    if (!item) throw new NotFoundException('Item não encontrado no pedido.');
    if (!item.externalItemId.startsWith('anuncio:')) throw new ConflictException('Este item já está ligado a um SKU no hub.');
    const marketplace = order.details?.marketplace ?? o.marketplace;
    const platformSku = item.sku ?? undefined;
    if (!platformSku) throw new ConflictException('O anúncio não tem SKU no canal: cadastre um SKU no anúncio para poder ligá-lo.');
    const hubSku = await this.hubSkuFor(ctx, o.connectionId, dto.sku);
    const r = await this.connections.call(ctx.tenantId!, o.connectionId, 'saveListingLink', (c, cc) => c.saveListingLink!(cc, {
      itemExternalId: hubSku, marketplace, platformSku, storeId: order.details?.storeId, listingId: item.listingId ?? undefined, variationId: item.variationId ?? undefined, quantityFactor: dto.quantityFactor ?? 1,
    }));
    if (!r.ok) throwFor(r);
    await this.saveLink(ctx, o.connectionId, r.data, { orderId: id, listingId: item.listingId ?? null });
    return o.status === 'NEEDS_ATTENTION' ? { link: r.data, order: await this.reprocess(ctx, id) } : { link: r.data, order: { id, status: o.status, reason: o.reason } };
  }

  /** Muda quantas unidades do SKU cada venda do anúncio baixa (anúncio de pacote), no hub e aqui. */
  async setLinkFactor(ctx: AuthContext, linkId: string, quantityFactor: number) {
    const l = await this.prisma.withContext(ctx, (tx) => tx.channelItemLink.findFirst({ where: { id: linkId, tenantId: ctx.tenantId! }, include: { connection: { select: { provider: true } } } }));
    if (!l) throw new NotFoundException('Ligação não encontrada.');
    if (!this.connections.supports(l.connection.provider, 'saveListingLink')) throw new ConflictException('Este canal não permite mudar ligações pelo ERP.');
    if (!l.listingSku) throw new ConflictException('A ligação não guarda o SKU do anúncio: leia o catálogo de novo e tente outra vez.');
    const r = await this.connections.call(ctx.tenantId!, l.connectionId, 'saveListingLink', (c, cc) => c.saveListingLink!(cc, {
      itemExternalId: l.itemExternalId, marketplace: l.marketplace, platformSku: l.listingSku!, storeId: l.storeId ?? undefined, listingId: l.listingId ?? undefined, variationId: l.variationId ?? undefined, quantityFactor,
    }));
    if (!r.ok) throwFor(r);
    await this.saveLink(ctx, l.connectionId, r.data, { linkId });
    return r.data;
  }

  /** Desliga o anúncio do SKU no hub: ele deixa de receber o estoque por esta ligação e as vendas dele voltam a pedir vínculo. */
  async removeLink(ctx: AuthContext, linkId: string) {
    const l = await this.prisma.withContext(ctx, (tx) => tx.channelItemLink.findFirst({ where: { id: linkId, tenantId: ctx.tenantId! }, include: { connection: { select: { provider: true } } } }));
    if (!l) throw new NotFoundException('Ligação não encontrada.');
    if (!this.connections.supports(l.connection.provider, 'removeListingLink')) throw new ConflictException('Este canal não permite desligar anúncios pelo ERP.');
    const r = await this.connections.call(ctx.tenantId!, l.connectionId, 'removeListingLink', (c, cc) => c.removeListingLink!(cc, { externalId: l.externalId }));
    // já desligado no hub (pelo painel): basta esquecer aqui
    if (!r.ok && !/Esta ligação já não existe/.test(r.message)) throwFor(r);
    await this.prisma.withContext(ctx, async (tx) => {
      await tx.channelItemLink.delete({ where: { id: l.id } });
      await this.audit.record(tx, ctx, { action: 'channel_link.removed', entity: 'marketplace_connection', entityId: l.connectionId, metadata: { sku: l.itemExternalId, marketplace: l.marketplace, listingId: l.listingId, variationId: l.variationId } });
    });
    return { removed: true };
  }

  /** O SKU do hub para o código digitado: o SKU de um produto do ERP associado nesta conexão, ou um SKU do próprio hub. */
  private async hubSkuFor(ctx: AuthContext, connectionId: string, code: string) {
    const text = code.trim();
    const found = await this.prisma.withContext(ctx, async (tx) => {
      const product = await tx.product.findFirst({ where: { tenantId: ctx.tenantId!, sku: { equals: text, mode: 'insensitive' } }, select: { id: true } });
      const viaProduct = product ? await tx.channelItem.findMany({ where: { tenantId: ctx.tenantId!, connectionId, productId: product.id, status: { in: ['LINKED', 'IMPORTED'] }, channelStatus: { not: 'removed' } }, select: { externalId: true } }) : [];
      if (viaProduct.length === 1) return viaProduct[0].externalId;
      if (viaProduct.length > 1) throw new ConflictException(`O produto ${text} está associado a mais de um SKU da LOJEXA: informe o SKU da LOJEXA.`);
      const own = await tx.channelItem.findFirst({ where: { tenantId: ctx.tenantId!, connectionId, externalId: { equals: text, mode: 'insensitive' }, channelStatus: { not: 'removed' } }, select: { externalId: true } });
      return own?.externalId ?? null;
    });
    if (!found) throw new NotFoundException(`"${text}" não é o SKU de um produto do ERP associado a esta conexão nem um SKU conhecido do hub. Associe o produto em Marketplaces → Produtos ou leia o catálogo de novo.`);
    return found;
  }

  private async saveLink(ctx: AuthContext, connectionId: string, l: ExternalListingLink, why: Record<string, unknown>) {
    await this.prisma.withContext(ctx, async (tx) => {
      const { externalId, ...rest } = l;
      const data = { ...rest, storeId: l.storeId ?? null, storeName: l.storeName ?? null, listingId: l.listingId ?? null, variationId: l.variationId ?? null, listingSku: l.listingSku ?? null, lastSeenAt: new Date() };
      await tx.channelItemLink.upsert({ where: { connectionId_externalId: { connectionId, externalId } }, create: { tenantId: ctx.tenantId!, connectionId, externalId, ...data }, update: data });
      await this.audit.record(tx, ctx, { action: 'channel_link.saved', entity: 'marketplace_connection', entityId: connectionId, metadata: { sku: l.itemExternalId, marketplace: l.marketplace, listingId: l.listingId ?? null, variationId: l.variationId ?? null, quantityFactor: l.quantityFactor, ...why } });
    });
  }

  // ───────────── produtos e anúncios ─────────────

  items(ctx: AuthContext, q: ItemsFilter) {
    const page = q.page ?? 1;
    const tenantId = ctx.tenantId!;
    return this.prisma.withContext(ctx, async (tx) => {
      const dup = sql`((SELECT count(*) FROM channel_items x WHERE x.connection_id = i.connection_id AND lower(trim(x.sku)) = lower(trim(i.sku)) AND x.channel_status IS DISTINCT FROM 'removed') > 1
        OR (SELECT count(*) FROM products p WHERE p.tenant_id = i.tenant_id AND lower(trim(p.sku)) = lower(trim(i.sku))) > 1)`;
      const base: Prisma.Sql[] = [sql`i.tenant_id = ${tenantId}::uuid`, sql`c.status <> 'DISCONNECTED'`, sql`i.channel_status IS DISTINCT FROM 'removed'`];
      if (q.connectionId) base.push(sql`i.connection_id = ${q.connectionId}::uuid`);
      if (q.marketplace) base.push(sql`(c.provider = ${q.marketplace} OR EXISTS (SELECT 1 FROM channel_item_links k WHERE k.connection_id = i.connection_id AND k.item_external_id = i.external_id AND k.marketplace = ${q.marketplace}))`);
      if (q.q?.trim()) base.push(sql`(i.sku ILIKE ${like(q.q)} OR i.title ILIKE ${like(q.q)} OR i.external_id ILIKE ${like(q.q)} OR i.gtin = ${q.q.trim()})`);
      const view = q.view === 'LINKED' ? sql`i.status IN ('LINKED', 'IMPORTED')`
        : q.view === 'CONFIRM' ? sql`(i.status = 'NEW' AND i.product_id IS NOT NULL)`
        : q.view === 'DUPLICATE' ? dup
        : q.view ? sql`i.status = ${q.view}` : sql`true`;
      const from = sql`FROM channel_items i JOIN marketplace_connections c ON c.id = i.connection_id WHERE ${Prisma.join(base, ' AND ')}`;
      const [counts] = await tx.$queryRaw<Record<string, number>[]>`
        SELECT count(*)::int AS total, count(*) FILTER (WHERE i.status = 'NEW')::int AS "NEW", count(*) FILTER (WHERE i.status IN ('LINKED', 'IMPORTED'))::int AS "LINKED",
          count(*) FILTER (WHERE i.status = 'IGNORED')::int AS "IGNORED", count(*) FILTER (WHERE i.status = 'NEW' AND i.product_id IS NOT NULL)::int AS "CONFIRM", count(*) FILTER (WHERE ${dup})::int AS "DUPLICATE" ${from}`;
      const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n ${from} AND ${view}`;
      const rows = await tx.$queryRaw<{ id: string; connectionId: string; externalId: string; productId: string | null }[]>`
        SELECT i.id, i.connection_id AS "connectionId", c.label AS "connectionLabel", c.provider, i.external_id AS "externalId", i.title, i.sku, i.gtin, i.price::float8 AS price, i.status, i.matched_by AS "matchedBy",
          i.product_id AS "productId", i.last_seen_at AS "lastSeenAt", ${dup} AS "duplicateSku"
        ${from} AND ${view} ORDER BY (i.status = 'NEW') DESC, i.title, i.id LIMIT ${PAGE} OFFSET ${(page - 1) * PAGE}`;
      const links = rows.length ? await tx.channelItemLink.findMany({
        where: { tenantId, connectionId: { in: [...new Set(rows.map((r) => r.connectionId))] }, itemExternalId: { in: rows.map((r) => r.externalId) } }, orderBy: [{ marketplace: 'asc' }, { storeName: 'asc' }],
      }) : [];
      const prods = await tx.product.findMany({ where: { tenantId, id: { in: rows.map((r) => r.productId).filter((x): x is string => !!x) } }, select: { id: true, sku: true, name: true } });
      return {
        total: n, page, pageSize: PAGE, counts,
        items: rows.map((r) => ({
          ...r, product: prods.find((p) => p.id === r.productId) ?? null,
          links: links.filter((l) => l.connectionId === r.connectionId && l.itemExternalId === r.externalId).map((l) => ({
            id: l.id, marketplace: l.marketplace, marketplaceLabel: marketplaceLabel(l.marketplace), storeName: l.storeName, listingId: l.listingId, variationId: l.variationId, listingSku: l.listingSku, quantityFactor: l.quantityFactor,
          })),
        })),
        marketplaces: await this.marketplaceList(tx, tenantId),
      };
    });
  }

  private async item(ctx: AuthContext, id: string) {
    const item = await this.prisma.withContext(ctx, (tx) => tx.channelItem.findFirst({ where: { id, tenantId: ctx.tenantId! } }));
    if (!item) throw new NotFoundException('Item não encontrado.');
    return item;
  }

  async link(ctx: AuthContext, itemId: string, productId: string) {
    const item = await this.item(ctx, itemId);
    const taken = await this.prisma.withContext(ctx, (tx) => tx.channelListing.findFirst({ where: { tenantId: ctx.tenantId!, connectionId: item.connectionId, productId, externalItemId: { not: null }, NOT: { externalItemId: item.externalId } } }));
    if (taken) throw new ConflictException(`Este produto já alimenta o item ${taken.externalItemId} nesta conexão. Ligue os anúncios a um SKU só no canal, ou desfaça a outra associação antes.`);
    const r = await this.products.linkItem(ctx, item.connectionId, itemId, productId);
    // Associação nova: confere o saldo agora, sem esperar a próxima passada.
    await this.prisma.withContext(ctx, async (tx) => {
      const c = await tx.marketplaceConnection.findFirstOrThrow({ where: { id: item.connectionId, tenantId: ctx.tenantId! } });
      if (SYNCABLE.includes(c.status)) await this.queue.enqueue(tx, ctx.tenantId!, { type: 'channel.sync', connectionId: c.id, payload: { productIds: [productId] }, idempotencyKey: `sync-link:${item.id}:${Date.now()}` });
    });
    return r;
  }

  async unlink(ctx: AuthContext, itemId: string) {
    const item = await this.item(ctx, itemId);
    if (!['LINKED', 'IMPORTED'].includes(item.status)) throw new ConflictException('Este item não está associado.');
    const key = { tenantId: ctx.tenantId!, connectionId: item.connectionId };
    return this.prisma.withContext(ctx, async (tx) => {
      await tx.channelListing.updateMany({
        where: { ...key, externalItemId: item.externalId },
        data: { externalItemId: null, status: 'DRAFT', remoteQty: null, remoteState: Prisma.DbNull, remoteCheckedAt: null, lastPublishedQty: null, syncStatus: null, syncError: null },
      });
      await tx.externalEntityMapping.updateMany({ where: { ...key, entityType: 'LISTING', externalId: item.externalId }, data: { internalId: null } });
      // IGNORED impede que a associação automática refaça na próxima leitura o que o usuário acabou de desfazer.
      await tx.channelItem.update({ where: { id: item.id }, data: { status: 'IGNORED', productId: null, matchedBy: null } });
      await this.audit.record(tx, ctx, { action: 'channel_item.unlinked', entity: 'product', entityId: item.productId ?? undefined, metadata: { connectionId: item.connectionId, externalId: item.externalId } });
      return { ok: true };
    });
  }

  async ignore(ctx: AuthContext, itemId: string, ignore: boolean) {
    const item = await this.item(ctx, itemId);
    return this.products.ignoreItem(ctx, item.connectionId, itemId, ignore);
  }

  async autoLink(ctx: AuthContext, connectionId: string) {
    const c = await this.connections.get(ctx, connectionId);
    if (c.status === 'DISCONNECTED') throw new ConflictException('Conexão desconectada.');
    let after: string | undefined;
    let linked = 0;
    do {
      const r = await this.hub.autoLink(ctx.tenantId!, connectionId, after);
      linked += r.linked;
      after = r.after;
    } while (after);
    await this.prisma.withContext(ctx, async (tx) => {
      await this.audit.record(tx, ctx, { action: 'channel_item.auto_linked', entity: 'marketplace_connection', entityId: connectionId, metadata: { linked } });
      if (linked && SYNCABLE.includes(c.status)) await this.queue.enqueue(tx, ctx.tenantId!, { type: 'channel.sync', connectionId, idempotencyKey: `sync-autolink:${connectionId}:${Date.now()}` });
    });
    return { linked };
  }

  scan(ctx: AuthContext, connectionId: string) { return this.enqueueFor(ctx, connectionId, 'channel.scan', 'scan-manual'); }
  importNow(ctx: AuthContext, connectionId: string) { return this.enqueueFor(ctx, connectionId, 'connection.reconcile', 'reconcile-manual'); }
  syncStock(ctx: AuthContext, connectionId: string, productIds?: string[]) {
    return this.enqueueFor(ctx, connectionId, 'channel.sync', productIds ? `sync-products:${[...productIds].sort().join(',').slice(0, 400)}` : 'sync-manual', productIds ? { productIds } : undefined);
  }

  private enqueueFor(ctx: AuthContext, connectionId: string, type: string, key: string, payload?: Record<string, unknown>) {
    return this.prisma.withContext(ctx, async (tx) => {
      const c = await tx.marketplaceConnection.findFirst({ where: { id: connectionId, tenantId: ctx.tenantId! } });
      if (!c) throw new NotFoundException('Conexão não encontrada.');
      if (!SYNCABLE.includes(c.status)) throw new ConflictException('Ative a conexão antes.');
      if (type === 'channel.scan' && !this.connections.supports(c.provider, 'fetchListingLinks')) throw new ConflictException('Neste canal a leitura dos anúncios é feita em Conexões.');
      const job = await this.queue.enqueue(tx, ctx.tenantId!, { type, connectionId, payload, idempotencyKey: `${key}:${connectionId}:${Math.floor(Date.now() / 15_000)}` });
      return { jobId: job.id, alreadyQueued: !job.created };
    });
  }

  // ───────────── estoque ─────────────

  /** Uma linha por produto associado em cada conexão: o que o ERP tem, o que deveria estar anunciado e o que o canal informa. */
  private async stockRows(tx: Tx, tenantId: string, conns: MarketplaceConnection[], q: ItemsFilter) {
    const use = conns.filter((c) => !q.connectionId || c.id === q.connectionId);
    const ids = use.map((c) => c.id);
    const term = q.q?.trim();
    const rows = await tx.channelListing.findMany({
      where: {
        tenantId, connectionId: { in: ids }, status: 'LINKED', externalItemId: { not: null },
        ...(term ? { product: { OR: [{ sku: { contains: term, mode: 'insensitive' } }, { name: { contains: term, mode: 'insensitive' } }] } } : {}),
      },
      include: { product: { select: { sku: true, name: true } } }, orderBy: { product: { name: 'asc' } },
    });
    const links = await tx.channelItemLink.findMany({ where: { tenantId, connectionId: { in: ids } }, select: { connectionId: true, itemExternalId: true, marketplace: true, storeId: true, storeName: true, quantityFactor: true } });
    const byItem = new Map<string, typeof links>();
    for (const l of links) {
      const k = `${l.connectionId}:${l.itemExternalId}`;
      const list = byItem.get(k);
      if (list) list.push(l); else byItem.set(k, [l]);
    }
    const out = [];
    for (const c of use) {
      const mine = rows.filter((r) => r.connectionId === c.id);
      if (!mine.length) continue;
      const hub = this.connections.supports(c.provider, 'readInventory');
      const { targets, available, reserved } = await this.catalog.stockFor(tx, tenantId, c.id, mine.map((r) => r.productId));
      for (const r of mine) {
        const seen = (r.remoteState as unknown as RemoteState | null)?.stores ?? [];
        const channels = hub ? byItem.get(`${c.id}:${r.externalItemId}`) ?? [] : [{ marketplace: c.provider, storeId: null, storeName: c.label, quantityFactor: 1 }];
        if (q.marketplace && !channels.some((x) => x.marketplace === q.marketplace)) continue;
        const target = targets.get(r.productId) ?? 0;
        const announced = hub ? r.remoteQty : r.lastPublishedQty;
        out.push({
          id: r.id, connectionId: c.id, connectionLabel: c.label, provider: c.provider, warehouseId: c.warehouseId, productId: r.productId, sku: r.product.sku, name: r.product.name, externalItemId: r.externalItemId,
          available: available.get(r.productId) ?? 0, reserved: reserved.get(r.productId) ?? 0, target, announced, divergent: announced !== null && announced !== target,
          stockSync: (c.config as ConnectionConfig).stockSync === true, syncStatus: r.syncStatus, syncError: r.syncError, lastSyncAt: r.lastSyncAt, checkedAt: hub ? r.remoteCheckedAt : r.lastSyncAt,
          stores: channels.map((x) => {
            const s = seen.find((y) => y.marketplace === x.marketplace && (y.storeId ?? null) === x.storeId);
            return { marketplace: x.marketplace, marketplaceLabel: marketplaceLabel(x.marketplace), storeName: x.storeName, quantityFactor: x.quantityFactor, pushEnabled: hub ? s?.pushEnabled ?? null : true, push: s?.push ?? null };
          }),
        });
      }
    }
    return out;
  }

  stock(ctx: AuthContext, q: ItemsFilter) {
    const page = q.page ?? 1;
    return this.prisma.withContext(ctx, async (tx) => {
      const conns = await this.liveConnections(tx, ctx.tenantId!);
      const all = await this.stockRows(tx, ctx.tenantId!, conns, q);
      type Row = (typeof all)[number];
      const views: Record<string, (r: Row) => boolean> = {
        DIVERGENT: (r) => r.divergent, PENDING: (r) => r.syncStatus === 'PENDING', ERROR: (r) => r.syncStatus === 'ERROR' || r.syncStatus === 'BLOCKED', OK: (r) => !r.divergent && r.announced !== null,
      };
      const rows = q.view && views[q.view] ? all.filter(views[q.view]) : all;
      return {
        total: rows.length, page, pageSize: PAGE, items: rows.slice((page - 1) * PAGE, page * PAGE),
        counts: { total: all.length, ...Object.fromEntries(Object.entries(views).map(([k, f]) => [k, all.filter(f).length])) },
        // Antes de ligar o envio: quantos anúncios mudariam de número e quantos iriam a zero.
        preview: conns.filter((c) => (c.config as ConnectionConfig).stockSync !== true && all.some((r) => r.connectionId === c.id)).map((c) => {
          const mine = all.filter((r) => r.connectionId === c.id);
          return { connectionId: c.id, label: c.label, linked: mine.length, change: mine.filter((r) => r.divergent).length, toZero: mine.filter((r) => r.target === 0 && (r.announced ?? 0) > 0).length };
        }),
        marketplaces: await this.marketplaceList(tx, ctx.tenantId!),
      };
    }, 30_000);
  }
}

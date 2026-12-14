import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';

/**
 * Servidor de TESTE que segue a documentação oficial da LOJEXA (API v1.4): envelope, códigos de erro, paginação, cursor de pedidos,
 * reserva no pagamento (exceto Shopee) e ajuste de saldo com `expected_on_hand`. Não é a LOJEXA e não é usado fora dos testes.
 */
export interface FakeSku { id: number; sku: string; name: string; onHand: number; reserved: number; damaged: number; safety: number; barcode?: string; price?: number; kit?: boolean; inactive?: boolean }
export interface FakeLink { id: number; sku: string; platform: string; storeId: number; listingId: string; variationId: string; factor: number }
interface FakeOrder { id: number; channel: string; storeId: number; number: string; status: string; createdAt: string; paidAt: string | null; shippedAt: string | null; updatedAt: string; tracking: string | null; total: number; items: { sku: string; master: string | null; qty: number; price: number; listingId: string; variationId: string }[]; taken: 'none' | 'reserved' | 'out' }

const LABEL: Record<string, string> = { UNPAID: 'Aguardando pagamento', READY_TO_SHIP: 'Pronto para envio', SHIPPED: 'Enviado', COMPLETED: 'Concluído', CANCELLED: 'Cancelado', IN_CANCEL: 'Cancelamento solicitado', TO_RETURN: 'Em devolução' };

export class FakeLojexaAccount {
  scopes = ['read:products', 'read:orders', 'write:stock'];
  skus = new Map<string, FakeSku>();
  links: FakeLink[] = [];
  orders: FakeOrder[] = [];
  stores = [
    { channel: 'shopee', store_id: 3, name: 'Loja Shopee', status: 'active', stock_push_enabled: true, warehouse: null },
    { channel: 'tiktok', store_id: 7, name: 'Loja TikTok', status: 'active', stock_push_enabled: true, warehouse: null },
  ];
  /** Próximas respostas de erro, na ordem; `path` limita a um endpoint. */
  failures: { path?: string; status: number; code: string; retryAfter?: number; times: number }[] = [];
  adjustments: { sku: string; quantity: number; expected: number | undefined; key: string }[] = [];
  /** Roda antes de gravar um ajuste (para simular uma venda no meio). */
  beforeAdjust: (() => void) | null = null;
  requests = 0;
  private seq = 100;

  constructor(readonly company: string, readonly key: string) {}

  add(sku: string, onHand: number, extra: Partial<FakeSku> = {}) {
    const s: FakeSku = { id: ++this.seq, sku, name: `Produto ${sku}`, onHand, reserved: 0, damaged: 0, safety: 0, ...extra };
    this.skus.set(sku.toLowerCase(), s);
    return s;
  }
  link(sku: string, platform: string, listingId: string, factor = 1, variationId = '0') {
    const l = { id: ++this.seq, sku, platform, storeId: platform === 'shopee' ? 3 : 7, listingId, variationId, factor };
    this.links.push(l);
    return l;
  }
  available(sku: string) { const s = this.skus.get(sku.toLowerCase())!; return s.inactive ? 0 : Math.max(0, s.onHand - s.reserved - s.damaged - s.safety); }

  /** Venda em um marketplace: TikTok e demais reservam no pagamento; a Shopee só desconta no envio. */
  sale(channel: string, number: string, items: { sku: string; qty: number; price: number; listingId: string; variationId?: string; unlinked?: boolean }[], o: { status?: string; at?: Date } = {}) {
    const at = (o.at ?? new Date()).toISOString();
    const order: FakeOrder = {
      id: ++this.seq, channel, storeId: channel === 'shopee' ? 3 : 7, number, status: 'UNPAID', createdAt: at, paidAt: null, shippedAt: null, updatedAt: at, tracking: null,
      total: items.reduce((n, i) => n + i.qty * i.price, 0), items: items.map((i) => ({ sku: i.sku, master: i.unlinked ? null : i.sku, qty: i.qty, price: i.price, listingId: i.listingId, variationId: i.variationId ?? '0' })), taken: 'none',
    };
    this.orders.push(order);
    this.move(number, o.status ?? 'READY_TO_SHIP', o.at);
    return order;
  }
  move(number: string, status: string, at = new Date()) {
    const o = this.orders.find((x) => x.number === number)!;
    const each = (f: (s: FakeSku, units: number) => void) => o.items.forEach((i) => {
      const s = i.master && this.skus.get(i.master.toLowerCase());
      const factor = this.links.find((l) => l.listingId === i.listingId && l.variationId === i.variationId)?.factor ?? 1;
      if (s) f(s, i.qty * factor);
    });
    if (status !== 'UNPAID' && !o.paidAt) o.paidAt = at.toISOString();
    const out = ['SHIPPED', 'COMPLETED'].includes(status);
    if (status === 'READY_TO_SHIP' && o.taken === 'none' && o.channel !== 'shopee') { each((s, n) => { s.reserved += n; }); o.taken = 'reserved'; }
    if (out && o.taken !== 'out') { each((s, n) => { if (o.taken === 'reserved') s.reserved -= n; s.onHand -= n; }); o.taken = 'out'; o.shippedAt = at.toISOString(); o.tracking = `BR${o.id}`; }
    if (status === 'CANCELLED' && o.taken === 'reserved') { each((s, n) => { s.reserved -= n; }); o.taken = 'none'; }
    o.status = status;
    o.updatedAt = at.toISOString();
  }

  product(s: FakeSku) {
    const kit = !!s.kit;
    return {
      sku_master_id: s.id, sku_code: s.sku, name: s.name, status: s.inactive ? 'inactive' : 'active', barcode: s.barcode ?? null, sale_price: s.price ?? 0, brand: null, image_url: null, images: [],
      stock: { warehouse: { id: 1, code: 'PE', name: 'Principal' }, available: this.available(s.sku), on_hand: kit ? null : s.onHand, reserved: kit ? null : s.reserved, damaged: kit ? null : s.damaged, allocated_mobile: kit ? null : 0, safety_stock: kit ? null : s.safety, is_kit: kit },
      channels: this.channels(s.sku).map(({ push: _p, ...c }) => c),
    };
  }
  channels(sku: string) {
    const ids = [...new Set(this.links.filter((l) => l.sku.toLowerCase() === sku.toLowerCase()).map((l) => l.storeId))];
    return this.stores.filter((s) => ids.includes(s.store_id)).map((s) => ({ channel: s.channel, store_id: s.store_id, store_name: s.name, stock_push_enabled: s.stock_push_enabled, push: s.stock_push_enabled ? 'queued' : 'disabled' }));
  }
  order(o: FakeOrder) {
    return {
      id: o.id, channel: o.channel, store: { id: o.storeId, name: this.stores.find((s) => s.store_id === o.storeId)?.name ?? null }, channel_order_id: o.number,
      status: { channel: o.status, channel_label: LABEL[o.status] ?? o.status, lojexa: o.status.toLowerCase(), lojexa_label: LABEL[o.status] ?? o.status }, cancel_reason: o.status === 'CANCELLED' ? 'Desistência' : null,
      created_at: o.createdAt, paid_at: o.paidAt, updated_at: o.updatedAt, amounts: { currency: 'BRL', total: o.total, items_subtotal: o.total, shipping_fee: null, discount: null },
      items: o.items.map((i, n) => ({ id: o.id * 10 + n, sku: i.sku, master_sku: i.master, name: `Produto ${i.sku}`, variation: null, quantity: i.qty, unit_price: i.price, original_price: null, total: i.qty * i.price, channel_item_id: i.listingId, channel_variation_id: i.variationId, is_gift: false })),
      shipping: { ship_by: null, shipped_at: o.shippedAt, carrier: o.tracking ? 'Transportadora' : null, tracking_code: o.tracking, status: null }, invoice: { status: null, number: null, key: null },
      buyer: { username: 'ma••••••', name: 'M••••• S••••', city: 'Recife', state: 'PE', zip: '50••••••' },
    };
  }
}

export class FakeLojexa {
  accounts: FakeLojexaAccount[] = [];
  private server!: Server;

  account(company: string, key: string) { const a = new FakeLojexaAccount(company, key); this.accounts.push(a); return a; }

  async start(port = 0): Promise<string> {
    this.server = createServer((req, res) => {
      void this.handle(req).then(({ status, body, headers }) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); });
    });
    await new Promise<void>((r) => this.server.listen(port, '127.0.0.1', r));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/api/v1`;
  }
  stop() { return new Promise<void>((r) => { this.server.close(() => r()); this.server.closeAllConnections(); }); }

  private async handle(req: IncomingMessage): Promise<{ status: number; body: unknown; headers?: Record<string, string> }> {
    const url = new URL(req.url!, 'http://x');
    const path = url.pathname.replace('/api/v1', '');
    const q = url.searchParams;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const err = (status: number, code: string, headers: Record<string, string> = {}, details?: unknown) => ({ status, headers, body: { success: false, error: { code, message: code, request_id: 'req-teste', details } } });
    const ok = (data: unknown, meta?: unknown) => ({ status: 200, body: { success: true, data, ...(meta ? { meta } : {}) } });
    const a = this.accounts.find((x) => req.headers.authorization === `Bearer ${x.key}`);
    if (!a) return err(401, req.headers.authorization ? 'INVALID_API_KEY' : 'MISSING_API_KEY');
    a.requests++;
    const f = a.failures.find((x) => x.times > 0 && (!x.path || x.path === path));
    if (f) { f.times--; return err(f.status, f.code, f.retryAfter ? { 'retry-after': String(f.retryAfter) } : {}); }
    const need = path.startsWith('/estoque') ? 'write:stock' : path.startsWith('/orders') ? 'read:orders' : path === '/ping' ? null : 'read:products';
    if (need && !a.scopes.includes(need)) return err(403, 'INSUFFICIENT_SCOPE');
    const paged = <T>(all: T[]) => {
      const page = Number(q.get('page') ?? 1), per = Number(q.get('per_page') ?? 50);
      return { data: all.slice((page - 1) * per, page * per), meta: { current_page: page, per_page: per, total: all.length, last_page: Math.max(1, Math.ceil(all.length / per)) } };
    };

    if (path === '/ping') return ok({ status: 'ok', company: a.company, scopes: a.scopes });
    if (path === '/armazens') return ok([{ id: 1, code: 'PE', name: 'Principal', is_default: true, active: true }], { default_warehouse_id: 1 });
    if (path === '/lojas') return ok(a.stores);
    if (path === '/mapeamentos') {
      const p = paged(a.links.map((l) => ({ id: l.id, sku_master_id: a.skus.get(l.sku.toLowerCase())?.id ?? 0, platform: l.platform, platform_sku: l.sku, platform_product_id: l.listingId, platform_sku_id: l.variationId, store_id: l.storeId, store_name: a.stores.find((s) => s.store_id === l.storeId)?.name, quantity_factor: l.factor, master_sku: l.sku, stock_available: 0, listing_sku: null })));
      return ok(p.data, p.meta);
    }
    if (path === '/produtos') {
      if (q.has('skus') || q.has('sku')) {
        const asked = q.has('sku') ? [q.get('sku')!] : q.get('skus')!.split(',');
        if (asked.length > 100) return err(422, 'INVALID_PARAMETER');
        const found = asked.map((s) => a.skus.get(s.toLowerCase())).filter((s): s is FakeSku => !!s);
        return ok(found.map((s) => a.product(s)), { not_found: asked.filter((s) => !a.skus.has(s.toLowerCase())) });
      }
      const p = paged([...a.skus.values()].filter((s) => !s.inactive).map((s) => a.product(s)));
      return ok(p.data, p.meta);
    }
    if (path === '/orders') {
      if (q.has('cursor') && q.has('updated_since')) return err(422, 'INVALID_PARAMETER');
      const limit = Number(q.get('limit') ?? 50);
      const [at, id] = q.has('cursor') ? Buffer.from(q.get('cursor')!, 'base64').toString().split('|') : [new Date(q.get('updated_since') ?? 0).toISOString(), '0'];
      const all = a.orders.filter((o) => o.updatedAt > at || (o.updatedAt === at && o.id > Number(id))).sort((x, y) => x.updatedAt.localeCompare(y.updatedAt) || x.id - y.id);
      const page = all.slice(0, limit), last = page[page.length - 1];
      return ok(page.map((o) => a.order(o)), { limit, count: page.length, has_more: all.length > limit, next_cursor: Buffer.from(last ? `${last.updatedAt}|${last.id}` : `${at}|${id}`).toString('base64'), sync_horizon: new Date().toISOString() });
    }
    const one = /^\/orders\/(\d+)$/.exec(path);
    if (one) { const o = a.orders.find((x) => x.id === Number(one[1])); return o ? ok(a.order(o)) : err(404, 'ORDER_NOT_FOUND'); }
    if (path === '/estoque/ajustes' && req.method === 'POST') {
      const key = req.headers['idempotency-key'] as string | undefined;
      if (!key) return err(400, 'MISSING_IDEMPOTENCY_KEY');
      a.beforeAdjust?.();
      a.beforeAdjust = null;
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { reason: string; items: { sku: string; type: string; quantity: number; expected_on_hand?: number }[] };
      const items = body.items.map((i, index) => {
        const s = a.skus.get(i.sku.toLowerCase());
        const bad = (code: string, details: unknown = null) => ({ index, sku: i.sku, status: 'error', adjustment: null, error: { code, message: code, details } });
        if (!s || s.inactive) return bad('SKU_NOT_FOUND');
        if (s.kit) return bad('KIT_NOT_ADJUSTABLE');
        if (i.expected_on_hand !== undefined && i.expected_on_hand !== s.onHand) return bad('STOCK_CHANGED', { on_hand: s.onHand, available: a.available(s.sku) });
        a.adjustments.push({ sku: s.sku, quantity: i.quantity, expected: i.expected_on_hand, key });
        s.onHand = i.quantity;
        return { index, sku: i.sku, status: 'ok', error: null, adjustment: { adjustment_id: index + 1, sku_code: s.sku, type: 'set', after: { on_hand: s.onHand, damaged: s.damaged, available: a.available(s.sku) }, channels: a.channels(s.sku) } };
      });
      return ok({ batch_id: 1, status: 'completed', total: items.length, succeeded: items.filter((i) => i.status === 'ok').length, failed: items.filter((i) => i.status !== 'ok').length, items });
    }
    return err(404, 'ENDPOINT_NOT_FOUND');
  }
}

import {
  BaseConnector, CapabilityMatrix, ConnectionContext, ConnectorInfo, Credentials, ExternalInvoice, ExternalListingLink, ListingLinkInput, ExternalOrder, ExternalProduct, fail, HubInfo,
  InventorySetResult, okResult, OpResult, OrderStage, RemoteStock,
} from './connector';

type Json = Record<string, unknown>;
const object = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const rows = (v: unknown): Json[] => (Array.isArray(v) ? v.map(object) : []);
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : undefined);
const num = (v: unknown) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? undefined : Number(v));
const int = (v: unknown) => Math.trunc(num(v) ?? 0);

/** API v1.4 da LOJEXA (https://lojexa.com/docs). Só endpoints documentados são usados. */
export const LOJEXA = {
  provider: 'LOJEXA',
  apiBase: () => (process.env.NODE_ENV === 'test' && process.env.LOJEXA_API_BASE ? process.env.LOJEXA_API_BASE : 'https://lojexa.com/api/v1'),
  timeoutMs: 30_000,
  readScopes: ['read:products', 'read:orders'],
  stockScope: 'write:stock',
};

/** Canais que a LOJEXA chama de outro jeito. Canal novo entra com o próprio nome em maiúsculas. */
const MARKETPLACE: Record<string, string> = { tiktok: 'TIKTOK_SHOP', tiktok_shop: 'TIKTOK_SHOP', mercadolivre: 'MERCADO_LIVRE', ml: 'MERCADO_LIVRE' };
/** O caminho inverso: o canal como a LOJEXA o escreve ao gravar um vínculo (TIKTOK_SHOP → tiktok, MERCADO_LIVRE → mercadolivre). */
export const lojexaPlatform = (marketplace: string) => ({ TIKTOK_SHOP: 'tiktok', MERCADO_LIVRE: 'mercadolivre' } as Record<string, string>)[marketplace] ?? marketplace.toLowerCase().replace(/[^a-z0-9]+/g, '');
export const lojexaMarketplace = (channel: string) => MARKETPLACE[channel.toLowerCase()] ?? channel.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
/** Pedidos criados na própria LOJEXA (painel, PDV, app, lojas próprias): não são venda de marketplace. */
const OWN_CHANNELS = new Set(['manual', 'pdv', 'mobile', 'desktop', 'siteb2c', 'lojab2b', 'api']);
/** Registro da venda feita pela API: já é contada em quem a registrou. */
const SKIP_CHANNELS = new Set(['apivenda']);

const STAGE: Record<string, OrderStage> = {
  UNPAID: 'UNPAID',
  READY_TO_SHIP: 'PAID', PROCESSED: 'PAID', RETRY_SHIP: 'PAID', READY_TO_PICKUP: 'PAID', INVOICE_PENDING: 'PAID',
  SHIPPED: 'SHIPPED', TO_CONFIRM_RECEIVE: 'DELIVERED', DELIVERED: 'DELIVERED', COMPLETED: 'DELIVERED',
  IN_CANCEL: 'CANCEL_REQUESTED', CANCELLED: 'CANCELLED', VOIDED: 'CANCELLED',
  TO_RETURN: 'RETURN', JUDGE_RETURN_REFUND: 'RETURN', RETURNED: 'RETURN', REFUNDED: 'RETURN',
};

/** Situação desconhecida não é adivinhada: só conta como paga se a LOJEXA informar a data do pagamento. */
export function lojexaStage(channelStatus: string, paidAt?: string): OrderStage {
  return STAGE[channelStatus.toUpperCase()] ?? (paidAt ? 'PAID' : 'UNPAID');
}

export function normalizeLojexaOrder(o: Json): ExternalOrder | null {
  const channel = str(o.channel)?.toLowerCase();
  const number = str(o.channel_order_id) ?? (str(o.id) ? `LOJEXA-${str(o.id)}` : undefined);
  if (!channel || !number || SKIP_CHANNELS.has(channel)) return null;
  const status = object(o.status), amounts = object(o.amounts), shipping = object(o.shipping), store = object(o.store), buyer = object(o.buyer), invoice = object(o.invoice);
  const channelStatus = str(status.channel) ?? '';
  const paidAt = str(o.paid_at);
  const stage = lojexaStage(channelStatus, paidAt);
  const storeId = str(store.id);
  const marketplace = OWN_CHANNELS.has(channel) ? 'LOJEXA' : lojexaMarketplace(channel);
  return {
    externalId: `${channel}:${number}`,
    status: stage === 'CANCELLED' ? 'cancelled' : stage === 'UNPAID' ? 'unpaid' : stage === 'RETURN' ? 'return' : 'paid',
    createdAt: str(o.created_at),
    total: num(amounts.total),
    // A LOJEXA só devolve o comprador mascarado: não serve de cadastro. Um cliente por loja de marketplace reúne essas vendas.
    buyer: { id: `store:${channel}:${storeId ?? '0'}`, nickname: str(store.name) ?? 'compradores' },
    items: rows(o.items).map((i) => {
      const listingId = str(i.channel_item_id) ?? null;
      const variationId = str(i.channel_variation_id) ?? null;
      const master = str(i.master_sku);
      return {
        // SKU do estoque LOJEXA; sem vínculo lá, o próprio anúncio identifica o item.
        externalItemId: master ?? `anuncio:${channel}:${listingId ?? str(i.sku) ?? '?'}:${variationId ?? '0'}`,
        sku: master ?? str(i.sku) ?? null,
        title: [str(i.name), str(i.variation)].filter(Boolean).join(' — ') || undefined,
        quantity: int(i.quantity), unitPrice: num(i.unit_price) ?? NaN, listingId, variationId,
      };
    }),
    details: {
      marketplace, number, stage, channelStatus, statusLabel: str(status.channel_label), hubId: str(o.id), storeId, storeName: str(store.name),
      paidAt, shippedAt: str(shipping.shipped_at), updatedAt: str(o.updated_at),
      shippingFee: num(amounts.shipping_fee), discount: num(amounts.discount), carrier: str(shipping.carrier), tracking: str(shipping.tracking_code),
      invoice: lojexaInvoice(invoice), giftItems: rows(o.items).filter((i) => i.is_gift === true).length || undefined,
      cancelReason: str(o.cancel_reason), buyerLabel: [str(buyer.name) ?? str(buyer.username), [str(buyer.city), str(buyer.state)].filter(Boolean).join('/')].filter(Boolean).join(' · ') || undefined,
    },
    raw: o,
  };
}

/**
 * A NF-e do pedido como a LOJEXA a informa (a última emitida por ela ou, sem ela, a espelhada de outro sistema). Sem chave de 44 dígitos não há nota
 * a considerar: "pendente" ou um número solto não impedem o ERP de emitir.
 */
export function lojexaInvoice(i: Json): ExternalInvoice | undefined {
  const key = str(i.key)?.replace(/\D/g, '');
  if (!key || key.length !== 44) return undefined;
  return { status: str(i.status), number: str(i.number), series: str(i.series), key, issuedAt: str(i.issued_at), source: str(i.source) };
}

function normalizeProduct(p: Json): ExternalProduct {
  const stock = object(p.stock);
  const pictures = (Array.isArray(p.images) && p.images.length ? p.images : [p.image_url]).filter((u): u is string => typeof u === 'string' && /^https:\/\//.test(u));
  const price = num(p.sale_price);
  return {
    externalId: String(p.sku_code), title: str(p.name) ?? String(p.sku_code), sku: str(p.sku_code), gtin: str(p.barcode), brand: str(p.brand), description: str(p.description),
    price: price && price > 0 ? price : undefined, quantity: num(stock.available), status: str(p.status), pictures,
    attributes: stock.is_kit === true ? [{ name: 'Kit na LOJEXA', value: 'Sim' }] : [],
  };
}

const stores = (v: unknown) => rows(v).map((c) => ({ marketplace: lojexaMarketplace(str(c.channel) ?? ''), storeId: str(c.store_id), storeName: str(c.store_name) }));

function normalizeStock(p: Json): RemoteStock {
  const s = object(p.stock);
  return {
    externalId: String(p.sku_code), active: p.status !== 'inactive', isKit: s.is_kit === true,
    available: int(s.available), onHand: int(s.on_hand), reserved: int(s.reserved), otherHeld: int(s.damaged) + int(s.allocated_mobile) + int(s.safety_stock),
    stores: rows(p.channels).map((c, i) => ({ ...stores(p.channels)[i], pushEnabled: c.stock_push_enabled === true })),
  };
}

const AUTH_CODES = new Set(['MISSING_API_KEY', 'INVALID_API_KEY', 'API_KEY_REVOKED', 'API_KEY_EXPIRED']);
const AUTH_MESSAGE: Record<string, string> = {
  API_KEY_REVOKED: 'A chave de API foi revogada na LOJEXA. Crie outra e conecte de novo.',
  API_KEY_EXPIRED: 'A chave de API da LOJEXA expirou. Crie outra e conecte de novo.',
};
/** Recusas ao ligar ou desligar um anúncio, em palavras. */
const MAPPING_MESSAGE: Record<string, (details: Json) => string> = {
  MAPPING_CONFLICT: (d) => {
    const owner = str(d.master_sku) ?? str(object(d.mapping).master_sku) ?? str(object(d.owner).sku_code) ?? str(d.sku);
    return `Este anúncio já está ligado a outro SKU na LOJEXA${owner ? ` (${owner})` : ''}. Desligue-o desse SKU primeiro.`;
  },
  SKU_NOT_FOUND: () => 'Esse SKU não existe na LOJEXA ou está inativo.',
  MISSING_STORE: () => 'O pedido não informa a loja do anúncio: sem a loja a LOJEXA não envia estoque a ele.',
  STORE_NOT_FOUND: () => 'A loja deste anúncio não está mais conectada na LOJEXA.',
  INVALID_PLATFORM: () => 'A LOJEXA não aceita ligar anúncios deste canal.',
  MISSING_PLATFORM_SKU: () => 'O anúncio não tem SKU no canal: cadastre um SKU no anúncio para poder ligá-lo.',
  MAPPING_NOT_FOUND: () => 'Esta ligação já não existe na LOJEXA.',
};

/** Recusas por item que passam lendo o saldo de novo. */
const ITEM_RETRY = new Set(['STOCK_CHANGED', 'STOCK_RACE_CONDITION', 'STOCK_ADJUST_FAILED']);

/**
 * LOJEXA: hub que reúne Shopee, TikTok Shop, Mercado Livre e outros sob um estoque só. Aqui ela entrega pedidos, produtos e vínculos de
 * anúncio (leitura) e recebe o saldo do ERP, que ela mesma repassa às lojas. A chave é de cada empresa e nunca sai do servidor.
 */
export class LojexaConnector extends BaseConnector {
  readonly info: ConnectorInfo = {
    provider: LOJEXA.provider, displayName: 'LOJEXA', docsUrl: 'https://lojexa.com/docs', authType: 'API_KEY', category: 'HUB', region: 'BR',
    notes: 'Uma chave conecta todas as suas lojas da LOJEXA (Shopee, TikTok Shop, Mercado Livre e outras). Crie a chave em Canais → Chaves de API, no painel da LOJEXA, com as permissões read:products, read:orders e write:stock (e manage:mappings, para ligar anúncios pelo ERP). O envio de estoque para cada loja é ligado no painel da LOJEXA; a API não publica anúncios nem altera preços.',
    credentialFields: [{ name: 'apiKey', label: 'Chave de API da LOJEXA', secret: true, hint: 'Começa com lj_live_. Crie em Canais → Chaves de API, com read:products, read:orders e write:stock; marque também manage:mappings para ligar anúncios pelo ERP.' }],
  };

  getCapabilities(): CapabilityMatrix {
    return {
      authorization: 'IMPLEMENTED_UNVERIFIED', orders: 'IMPLEMENTED_UNVERIFIED', catalog: 'IMPLEMENTED_UNVERIFIED', inventory: 'IMPLEMENTED_UNVERIFIED',
      publishing: 'UNSUPPORTED', price: 'UNSUPPORTED', shipments: 'UNSUPPORTED', webhooks: 'UNSUPPORTED',
    };
  }

  private async request(key: string, path: string, opts: { query?: Record<string, string | undefined>; body?: unknown; idempotencyKey?: string; method?: 'DELETE' } = {}): Promise<OpResult<Json>> {
    const url = new URL(LOJEXA.apiBase() + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, v);
    let res: Response;
    let body: Json;
    try {
      res = await fetch(url, {
        method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'), redirect: 'manual', signal: AbortSignal.timeout(LOJEXA.timeoutMs),
        headers: {
          authorization: `Bearer ${key}`, accept: 'application/json',
          ...(opts.body === undefined ? {} : { 'content-type': 'application/json' }), ...(opts.idempotencyKey ? { 'idempotency-key': opts.idempotencyKey } : {}),
        },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      });
      body = object(await res.json().catch(() => null));
    } catch (e) {
      return fail('UNAVAILABLE', (e as Error).name === 'TimeoutError' ? 'A LOJEXA demorou a responder.' : 'Não foi possível falar com a LOJEXA.');
    }
    if (res.ok && body.success === true) return okResult(body);
    const code = (str(object(body.error).code) ?? `HTTP_${res.status}`).slice(0, 60);
    const wait = num(res.headers.get('retry-after'));
    const retryAfterMs = wait !== undefined && wait >= 0 ? Math.min(Math.ceil(wait), 3600) * 1000 + 500 : undefined;
    if (AUTH_CODES.has(code) || res.status === 401) return fail('AUTH', AUTH_MESSAGE[code] ?? 'A LOJEXA recusou a chave de API. Confira se copiou a chave inteira.');
    if (code === 'INSUFFICIENT_SCOPE') return fail('VALIDATION', path.startsWith('/mapeamentos') && (opts.method !== undefined || opts.body !== undefined)
      ? 'A chave da LOJEXA não tem a permissão para ligar anúncios. Crie uma chave com read:products, read:orders, write:stock e manage:mappings e conecte de novo.'
      : 'A chave da LOJEXA não tem a permissão necessária. Crie uma chave com read:products, read:orders e write:stock.');
    if (MAPPING_MESSAGE[code]) return fail('VALIDATION', MAPPING_MESSAGE[code](object(object(body.error).details)));
    if (code === 'COMPANY_SUSPENDED') return fail('ERROR', 'A empresa está suspensa na LOJEXA.');
    if (res.status === 429) return fail('RATE_LIMIT', 'Limite de chamadas por minuto da LOJEXA atingido.', retryAfterMs ?? 60_000);
    if (code === 'BATCH_IN_PROGRESS') return fail('UNAVAILABLE', 'A LOJEXA ainda está gravando o envio anterior.', retryAfterMs);
    if (res.status >= 500 || (res.status >= 300 && res.status < 400) || res.ok) return fail('UNAVAILABLE', `LOJEXA indisponível (${code}).`, retryAfterMs);
    return fail(res.status === 404 || res.status === 409 || res.status === 422 || res.status === 400 ? 'VALIDATION' : 'ERROR', `A LOJEXA recusou a operação (${code}).`);
  }

  private key(ctx: ConnectionContext) { return str(ctx.credentials?.apiKey); }
  private async api(ctx: ConnectionContext, path: string, opts: Parameters<LojexaConnector['request']>[2] = {}) {
    const key = this.key(ctx);
    return key ? this.request(key, path, opts) : fail('NOT_CONFIGURED', 'Informe a chave de API da LOJEXA.');
  }
  private warehouse(ctx: ConnectionContext) { return str(ctx.config.hubWarehouse); }

  private async ping(key: string): Promise<OpResult<{ company: string; scopes: string[] }>> {
    const r = await this.request(key, '/ping');
    if (!r.ok) return r;
    const d = object(r.data.data);
    const scopes = Array.isArray(d.scopes) ? d.scopes.map(String) : [];
    const missing = LOJEXA.readScopes.filter((s) => !scopes.includes(s));
    if (missing.length) return fail('VALIDATION', `A chave da LOJEXA está sem a permissão ${missing.join(' e ')}. Crie outra chave com read:products, read:orders e write:stock.`);
    const company = str(d.company);
    return company ? okResult({ company: company.slice(0, 200), scopes }) : fail('UNAVAILABLE', 'A LOJEXA não informou a empresa da chave.');
  }

  async authorizeWithCredentials(_ctx: ConnectionContext, fields: Record<string, string>): Promise<OpResult<Credentials>> {
    const key = typeof fields.apiKey === 'string' ? fields.apiKey.trim() : '';
    if (!/^lj_live_[\x21-\x7e]{8,200}$/.test(key)) return fail('VALIDATION', 'Chave inválida: a chave da LOJEXA começa com lj_live_.');
    const r = await this.ping(key);
    return r.ok ? okResult({ credentials: { apiKey: key }, externalAccountId: r.data.company }) : r;
  }

  async validateConnection(ctx: ConnectionContext): Promise<OpResult<{ externalAccountId?: string; hubInfo?: HubInfo }>> {
    const key = this.key(ctx);
    if (!key) return fail('NOT_CONFIGURED', 'Informe a chave de API da LOJEXA.');
    const p = await this.ping(key);
    if (!p.ok) return p;
    const w = await this.request(key, '/armazens');
    if (!w.ok) return w;
    const l = await this.request(key, '/lojas');
    if (!l.ok) return l;
    const defaultId = str(object(w.data.meta).default_warehouse_id);
    return okResult({
      externalAccountId: p.data.company,
      hubInfo: {
        account: p.data.company, scopes: p.data.scopes,
        warehouses: rows(w.data.data).filter((x) => x.active !== false).map((x) => ({ id: String(x.id), code: str(x.code) ?? null, name: str(x.name) ?? null, isDefault: x.is_default === true || String(x.id) === defaultId })),
        stores: rows(l.data.data).map((x) => ({
          marketplace: lojexaMarketplace(str(x.channel) ?? ''), storeId: String(x.store_id), name: str(x.name) ?? '', status: str(x.status) ?? '',
          pushEnabled: x.stock_push_enabled === true, warehouseId: str(object(x.warehouse).id) ?? null,
        })),
      },
    });
  }

  /** A chave da LOJEXA não se renova nem pode ser revogada pela API: quem faz isso é o dono da conta, no painel dela. */
  refreshAuthorization(): Promise<OpResult<Credentials>> { return Promise.resolve(fail('UNSUPPORTED', 'A chave da LOJEXA não precisa de renovação.')); }
  revokeAuthorization(): Promise<OpResult<null>> { return Promise.resolve(fail('UNSUPPORTED', 'Revogue a chave no painel da LOJEXA (Canais → Chaves de API).')); }

  async fetchOrders(ctx: ConnectionContext, p: { since?: Date; cursor?: string }): Promise<OpResult<{ orders: ExternalOrder[]; nextCursor?: string }>> {
    const r = await this.api(ctx, '/orders', { query: { limit: '100', ...(p.cursor ? { cursor: p.cursor } : { updated_since: (p.since ?? new Date(Date.now() - 7 * 86_400_000)).toISOString() }) } });
    if (!r.ok) return r;
    const own = ctx.config.hubOwnOrders === true;
    const orders = rows(r.data.data).map(normalizeLojexaOrder).filter((o): o is ExternalOrder => !!o && (own || o.details!.marketplace !== 'LOJEXA'));
    const meta = object(r.data.meta);
    return okResult({ orders, nextCursor: meta.has_more === true ? str(meta.next_cursor) : undefined });
  }

  async fetchOrder(ctx: ConnectionContext, p: { hubId: string }): Promise<OpResult<ExternalOrder | null>> {
    if (!/^\d{1,19}$/.test(p.hubId)) return fail('VALIDATION', 'Pedido inválido.');
    const r = await this.api(ctx, `/orders/${p.hubId}`);
    return r.ok ? okResult(normalizeLojexaOrder(object(r.data.data))) : r;
  }

  private async page(ctx: ConnectionContext, path: string, cursor?: string, query: Record<string, string> = {}): Promise<OpResult<{ data: Json[]; nextCursor?: string }>> {
    const page = cursor && /^\d{1,7}$/.test(cursor) ? Number(cursor) : 1;
    const r = await this.api(ctx, path, { query: { page: String(page), per_page: '100', ...query } });
    if (!r.ok) return r;
    const last = int(object(r.data.meta).last_page);
    return okResult({ data: rows(r.data.data), nextCursor: page < last ? String(page + 1) : undefined });
  }

  async fetchProducts(ctx: ConnectionContext, p: { cursor?: string }): Promise<OpResult<{ products: ExternalProduct[]; nextCursor?: string }>> {
    const r = await this.page(ctx, '/produtos', p.cursor, { status: 'active', ...(this.warehouse(ctx) ? { warehouse: this.warehouse(ctx)! } : {}) });
    return r.ok ? okResult({ products: r.data.data.filter((x) => str(x.sku_code)).map(normalizeProduct), nextCursor: r.data.nextCursor }) : r;
  }

  async fetchProductDetail(ctx: ConnectionContext, p: { externalId: string }): Promise<OpResult<ExternalProduct>> {
    const r = await this.api(ctx, '/produtos', { query: { sku: p.externalId } });
    if (!r.ok) return r;
    const found = Array.isArray(r.data.data) ? rows(r.data.data)[0] : object(r.data.data);
    return found && str(found.sku_code) ? okResult(normalizeProduct(found)) : fail('VALIDATION', 'Este SKU não existe mais na LOJEXA.');
  }

  async fetchListingLinks(ctx: ConnectionContext, p: { cursor?: string }): Promise<OpResult<{ links: ExternalListingLink[]; nextCursor?: string }>> {
    const r = await this.page(ctx, '/mapeamentos', p.cursor);
    if (!r.ok) return r;
    return okResult({
      nextCursor: r.data.nextCursor,
      links: r.data.data.filter((m) => str(m.id) && str(m.master_sku)).map((m) => ({
        externalId: String(m.id), itemExternalId: String(m.master_sku), marketplace: lojexaMarketplace(str(m.platform) ?? ''), storeId: str(m.store_id), storeName: str(m.store_name),
        listingId: str(m.platform_product_id), variationId: str(m.platform_sku_id), listingSku: str(m.listing_sku) ?? str(m.platform_sku), quantityFactor: Math.max(1, int(m.quantity_factor) || 1),
      })),
    });
  }

  async saveListingLink(ctx: ConnectionContext, p: ListingLinkInput): Promise<OpResult<ExternalListingLink>> {
    const factor = Math.trunc(p.quantityFactor ?? 1);
    if (!(factor >= 1 && factor <= 1000)) return fail('VALIDATION', 'A quantidade por anúncio vai de 1 a 1000.');
    const r = await this.api(ctx, '/mapeamentos', {
      body: {
        sku: p.itemExternalId, platform: lojexaPlatform(p.marketplace), platform_sku: p.platformSku, quantity_factor: factor,
        ...(p.storeId && /^\d+$/.test(p.storeId) ? { store_id: Number(p.storeId) } : {}),
        ...(p.listingId ? { platform_product_id: p.listingId } : {}),
        // como texto: o id de variação do TikTok tem 19 dígitos e perderia os últimos como número
        ...(p.variationId ? { platform_sku_id: p.variationId } : {}),
      },
    });
    if (!r.ok) return r;
    const m = object(r.data.data);
    return okResult({
      externalId: String(m.id), itemExternalId: str(m.master_sku) ?? p.itemExternalId, marketplace: str(m.platform) ? lojexaMarketplace(str(m.platform)!) : p.marketplace, storeId: str(m.store_id) ?? p.storeId,
      storeName: str(m.store_name), listingId: str(m.platform_product_id) ?? p.listingId, variationId: str(m.platform_sku_id) ?? p.variationId,
      listingSku: str(m.listing_sku) ?? str(m.platform_sku) ?? p.platformSku, quantityFactor: Math.max(1, int(m.quantity_factor) || factor),
    });
  }

  async removeListingLink(ctx: ConnectionContext, p: { externalId: string }): Promise<OpResult<{ removed: true }>> {
    if (!/^\d+$/.test(p.externalId)) return fail('VALIDATION', 'Ligação inválida.');
    const r = await this.api(ctx, `/mapeamentos/${p.externalId}`, { method: 'DELETE' });
    return r.ok ? okResult({ removed: true as const }) : r;
  }

  async readInventory(ctx: ConnectionContext, p: { externalIds: string[] }): Promise<OpResult<RemoteStock[]>> {
    const warehouse = this.warehouse(ctx);
    const out: RemoteStock[] = [];
    // SKU com vírgula não cabe na lista separada por vírgulas: vai sozinho.
    const batch = p.externalIds.filter((s) => !s.includes(','));
    for (const query of [...(batch.length ? [{ skus: batch.join(',') }] : []), ...p.externalIds.filter((s) => s.includes(',')).map((sku) => ({ sku }))]) {
      const r = await this.api(ctx, '/produtos', { query: { ...query, fields: 'stock', ...(warehouse ? { warehouse } : {}) } });
      if (!r.ok) return r;
      const data = Array.isArray(r.data.data) ? rows(r.data.data) : [object(r.data.data)];
      out.push(...data.filter((x) => str(x.sku_code)).map(normalizeStock));
    }
    return okResult(out);
  }

  async setInventory(ctx: ConnectionContext, p: { items: { externalId: string; onHand: number; expectedOnHand: number }[]; idempotencyKey: string }): Promise<OpResult<InventorySetResult[]>> {
    const warehouse = this.warehouse(ctx);
    const r = await this.api(ctx, '/estoque/ajustes', {
      idempotencyKey: p.idempotencyKey,
      body: {
        reason_code: 'other', reason: 'Saldo atualizado pelo ERP', ...(warehouse ? { warehouse: /^\d+$/.test(warehouse) ? Number(warehouse) : warehouse } : {}),
        items: p.items.map((i) => ({ sku: i.externalId, type: 'set', quantity: i.onHand, expected_on_hand: i.expectedOnHand })),
      },
    });
    if (!r.ok) return r;
    const result = rows(object(r.data.data).items);
    return okResult(p.items.map((i, index) => {
      const item = result.find((x) => int(x.index) === index && x.index !== undefined);
      if (item?.status === 'ok') {
        const a = object(item.adjustment), after = object(a.after);
        return {
          externalId: i.externalId, ok: true, after: { onHand: int(after.on_hand), available: int(after.available) },
          stores: stores(a.channels).map((s, n) => ({ ...s, push: str(rows(a.channels)[n].push) ?? '' })),
        };
      }
      const code = str(object(item?.error).code) ?? 'SEM_RESPOSTA';
      if (code === 'KIT_NOT_ADJUSTABLE') return { externalId: i.externalId, ok: false, blocked: true, message: 'É um kit na LOJEXA: o saldo vem das peças que o compõem.' };
      if (code === 'SKU_NOT_FOUND') return { externalId: i.externalId, ok: false, message: 'O SKU não existe ou está inativo na LOJEXA.' };
      return { externalId: i.externalId, ok: false, retry: ITEM_RETRY.has(code) || code === 'SEM_RESPOSTA', message: `A LOJEXA recusou o saldo (${code.slice(0, 60)}).` };
    }));
  }
}

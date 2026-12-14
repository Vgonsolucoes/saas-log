import { createHmac, timingSafeEqual } from 'node:crypto';

// Interface comum dos conectores de marketplace. Nenhum método pode fingir sucesso: o que o provedor ou a
// implementação não oferece retorna um estado explícito (UNSUPPORTED / NOT_IMPLEMENTED / NOT_CONFIGURED).

export type ErrorCode =
  | 'UNSUPPORTED' // o provedor não oferece esta operação
  | 'NOT_IMPLEMENTED' // o provedor oferece, mas este conector ainda não implementa
  | 'NOT_CONFIGURED' // faltam credenciais do aplicativo/conta
  | 'AUTH' // token inválido/expirado/revogado
  | 'RATE_LIMIT'
  | 'UNAVAILABLE' // indisponibilidade/timeout do provedor (reexecutável)
  | 'VALIDATION' // dados recusados pelo provedor (corrigir antes de repetir)
  | 'ERROR';

export type OpResult<T> = { ok: true; data: T } | { ok: false; code: ErrorCode; message: string; retryAfterMs?: number };

export const okResult = <T>(data: T): OpResult<T> => ({ ok: true, data });
export const fail = (code: ErrorCode, message: string, retryAfterMs?: number): OpResult<never> => ({ ok: false, code, message, retryAfterMs });

/** Códigos que valem nova tentativa automática. */
export const RETRYABLE: ErrorCode[] = ['UNAVAILABLE', 'RATE_LIMIT'];

/**
 * SUPPORTED = implementado e validado contra o canal real.
 * IMPLEMENTED_UNVERIFIED = implementado conforme a documentação, testado só com respostas simuladas (falta conta real).
 * PLANNED = prevista no provedor, ainda não implementada. UNSUPPORTED = o canal não oferece.
 */
export type Support = 'SUPPORTED' | 'IMPLEMENTED_UNVERIFIED' | 'PLANNED' | 'UNSUPPORTED';

export interface CapabilityMatrix {
  authorization: Support;
  orders: Support;
  catalog: Support;
  publishing: Support;
  price: Support;
  inventory: Support;
  shipments: Support;
  webhooks: Support;
}

export interface ConnectorInfo {
  provider: string;
  displayName: string;
  docsUrl: string;
  authType: 'OAUTH2' | 'API_KEY' | 'SIGNED_OAUTH2';
  /** Agrupamento na galeria de canais (padrão: MARKETPLACE). */
  category?: 'MARKETPLACE' | 'STORE_PLATFORM' | 'HUB';
  region?: 'BR' | 'GLOBAL';
  /** Verdadeiro somente para o conector de testes. */
  sandbox?: boolean;
  notes?: string;
  /** Domínios (sufixos) de onde as fotos do canal podem ser baixadas na importação. Vazio = não baixa fotos. */
  imageHosts?: string[];
  /** Canais com autorização própria (sem tela de redirecionamento): campos que o usuário informa. `secret` = campo de senha. */
  credentialFields?: { name: string; label: string; secret?: boolean; hint?: string }[];
}

export interface ConnectionContext {
  connectionId: string;
  tenantId: string;
  credentials: Record<string, unknown> | null;
  config: Record<string, unknown>;
  externalAccountId: string | null;
}

export interface Credentials {
  credentials: Record<string, unknown>;
  expiresAt?: Date;
  externalAccountId?: string;
}

export interface ExternalOrderItem {
  externalItemId: string;
  sku?: string | null;
  title?: string;
  quantity: number;
  unitPrice: number;
  /** Anúncio e variação no marketplace de origem (hubs): permite achar o fator de quantidade do anúncio. */
  listingId?: string | null;
  variationId?: string | null;
}

/** Etapa do pedido no canal, comum a todos os marketplaces que chegam por um hub. */
export type OrderStage = 'UNPAID' | 'PAID' | 'SHIPPED' | 'DELIVERED' | 'CANCEL_REQUESTED' | 'CANCELLED' | 'RETURN';

/** O que um hub (um integrador que reúne vários marketplaces) informa além do pedido básico. */
export interface ExternalOrderDetails {
  /** Marketplace de origem, no mesmo vocabulário dos conectores diretos (SHOPEE, TIKTOK_SHOP, MERCADO_LIVRE...). */
  marketplace: string;
  /** Número do pedido no marketplace: com a empresa e o marketplace, forma a chave única do pedido. */
  number: string;
  stage: OrderStage;
  channelStatus: string;
  statusLabel?: string;
  hubId?: string;
  storeId?: string;
  storeName?: string;
  paidAt?: string;
  shippedAt?: string;
  updatedAt?: string;
  shippingFee?: number;
  discount?: number;
  carrier?: string;
  tracking?: string;
  cancelReason?: string;
  buyerLabel?: string;
  /** NF-e que o hub informa para o pedido (emitida por ele ou espelhada do marketplace). Com ela, o ERP não emite outra para a mesma venda. */
  invoice?: ExternalInvoice;
  /** Itens que o canal marca como brinde (preço zero): pedem CFOP de bonificação, não de venda. */
  giftItems?: number;
}

export interface ExternalInvoice {
  status?: string;
  number?: string;
  series?: string;
  /** Chave de acesso de 44 dígitos (só aceita se tiver exatamente 44). */
  key?: string;
  issuedAt?: string;
  /** Quem emitiu: "lojexa" (o próprio hub) ou "externa" (outro sistema, espelhado pelo hub). */
  source?: string;
}

/** Pedido normalizado de um canal. O campo status usa o vocabulário do canal; o importador decide o que fazer. */
export interface ExternalOrder {
  externalId: string;
  status: string;
  createdAt?: string;
  total?: number;
  buyer?: { id: string; nickname?: string; name?: string };
  items?: ExternalOrderItem[];
  details?: ExternalOrderDetails;
  raw?: unknown;
}

/** Ligação de um SKU do hub com um anúncio de uma loja de marketplace. */
export interface ExternalListingLink {
  externalId: string;
  itemExternalId: string;
  marketplace: string;
  storeId?: string;
  storeName?: string;
  listingId?: string;
  variationId?: string;
  listingSku?: string;
  /** Unidades do SKU por unidade vendida no anúncio (pacote com 3 = 3). */
  quantityFactor: number;
}

/** O que o hub precisa para ligar um anúncio a um SKU: o anúncio é identificado por loja + anúncio + variação. */
export interface ListingLinkInput {
  /** SKU do hub. */
  itemExternalId: string;
  /** Marketplace no vocabulário do ERP (SHOPEE, MERCADO_LIVRE, TIKTOK_SHOP...): o conector traduz para o do hub. */
  marketplace: string;
  /** SKU do anúncio (ou da variação) como aparece no canal. */
  platformSku: string;
  storeId?: string;
  listingId?: string;
  variationId?: string;
  quantityFactor?: number;
}

/** Estoque de um SKU no hub, no armazém sincronizado. */
export interface RemoteStock {
  externalId: string;
  active: boolean;
  isKit: boolean;
  available: number;
  onHand: number;
  reserved: number;
  /** Avariado + alocado + estoque de segurança do próprio hub: fica fora do disponível. */
  otherHeld: number;
  stores: { marketplace: string; storeId?: string; storeName?: string; pushEnabled: boolean }[];
}

export interface InventorySetResult {
  externalId: string;
  ok: boolean;
  /** Recusa que se resolve lendo de novo e repetindo (o saldo mudou no meio). */
  retry?: boolean;
  blocked?: boolean;
  message?: string;
  after?: { onHand: number; available: number };
  stores?: { marketplace: string; storeId?: string; storeName?: string; push: string }[];
}

/** Dados da conta no hub, sem nada sigiloso (podem ir para a tela). */
export interface HubInfo {
  account: string;
  scopes: string[];
  warehouses: { id: string; code: string | null; name: string | null; isDefault: boolean }[];
  stores: { marketplace: string; storeId: string; name: string; status: string; pushEnabled: boolean; warehouseId: string | null }[];
}

/** Produto/anúncio normalizado de um canal (leitura). Campos ausentes no canal ficam indefinidos — nada é inventado. */
export interface ExternalProduct {
  externalId: string;
  title: string;
  description?: string;
  sku?: string | null;
  gtin?: string | null;
  brand?: string | null;
  model?: string | null;
  price?: number;
  quantity?: number;
  condition?: 'NEW' | 'USED' | 'REFURBISHED';
  status?: string;
  permalink?: string;
  categoryId?: string;
  pictures?: string[];
  attributes?: { name: string; value: string }[];
  raw?: unknown;
}

/** Anúncio a publicar, montado a partir do cadastro do produto (o mesmo conteúdo para qualquer canal; cada conector converte). */
export interface ItemDraft {
  sku: string;
  title: string;
  description: string;
  price: number;
  quantity: number;
  condition: 'NEW' | 'USED' | 'REFURBISHED';
  brand?: string;
  model?: string;
  gtin?: string;
  mpn?: string;
  warrantyMonths?: number;
  /** Categoria do canal (vem do mapeamento da categoria interna). */
  categoryId?: string;
  attributes: { name: string; value: string }[];
  /** URLs públicas temporárias das fotos, na ordem (a primeira é a principal). */
  pictures: { url: string; width: number; height: number }[];
  weightG?: number;
  heightMm?: number;
  widthMm?: number;
  lengthMm?: number;
  /** Configuração do canal na conexão (ex.: tipo de anúncio). */
  channelConfig?: Record<string, unknown>;
}

export interface Connector {
  readonly info: ConnectorInfo;
  getCapabilities(): CapabilityMatrix;

  // autorização
  authorizeConnection(ctx: ConnectionContext, p: { redirectUri: string; state: string }): Promise<OpResult<{ authorizationUrl: string }>>;
  completeAuthorization(ctx: ConnectionContext, p: { code: string; redirectUri: string; state: string; shopId?: string; sellerId?: string }): Promise<OpResult<Credentials>>;
  /** Autorização própria (opcional): confere as credenciais informadas pelo usuário e devolve o que será guardado cifrado. */
  authorizeWithCredentials?(ctx: ConnectionContext, fields: Record<string, string>): Promise<OpResult<Credentials>>;
  validateConnection(ctx: ConnectionContext): Promise<OpResult<{ externalAccountId?: string; hubInfo?: HubInfo }>>;
  refreshAuthorization(ctx: ConnectionContext): Promise<OpResult<Credentials>>;
  revokeAuthorization(ctx: ConnectionContext): Promise<OpResult<null>>;

  // dados
  fetchOrders(ctx: ConnectionContext, p: { since?: Date; cursor?: string }): Promise<OpResult<{ orders: ExternalOrder[]; nextCursor?: string }>>;
  fetchProducts(ctx: ConnectionContext, p: { cursor?: string }): Promise<OpResult<{ products: ExternalProduct[]; nextCursor?: string }>>;
  /** Um anúncio completo (inclui a descrição, que muitos canais só entregam por chamada separada). */
  fetchProductDetail(ctx: ConnectionContext, p: { externalId: string }): Promise<OpResult<ExternalProduct>>;
  /** Regras do canal que dá para checar ANTES de publicar (sem chamar o canal). Devolve os problemas encontrados. */
  validateDraft?(draft: ItemDraft): string[];
  publishProduct(ctx: ConnectionContext, p: { productId: string; payload: unknown; idempotencyKey: string }): Promise<OpResult<{ externalId: string; permalink?: string }>>;
  updateProduct(ctx: ConnectionContext, p: { externalId: string; payload: unknown }): Promise<OpResult<null>>;
  updatePrice(ctx: ConnectionContext, p: { externalId: string; price: number }): Promise<OpResult<null>>;
  updateInventory(ctx: ConnectionContext, p: { externalId: string; quantity: number }): Promise<OpResult<null>>;
  cancelListing(ctx: ConnectionContext, p: { externalId: string }): Promise<OpResult<null>>;
  getShipment(ctx: ConnectionContext, p: { externalOrderId: string }): Promise<OpResult<unknown>>;

  // hubs (opcional): reúnem vários marketplaces sob um estoque só
  /** Um pedido no estado atual do canal. */
  fetchOrder?(ctx: ConnectionContext, p: { hubId: string }): Promise<OpResult<ExternalOrder | null>>;
  fetchListingLinks?(ctx: ConnectionContext, p: { cursor?: string }): Promise<OpResult<{ links: ExternalListingLink[]; nextCursor?: string }>>;
  /** Liga (ou atualiza) um anúncio de uma loja a um SKU do hub, como o painel do hub faria. */
  saveListingLink?(ctx: ConnectionContext, p: ListingLinkInput): Promise<OpResult<ExternalListingLink>>;
  /** Desfaz a ligação de um anúncio com o SKU do hub (o anúncio fica com o último número enviado). */
  removeListingLink?(ctx: ConnectionContext, p: { externalId: string }): Promise<OpResult<{ removed: true }>>;
  /** Lê até 100 SKUs; os que não existem no hub ficam fora da resposta. */
  readInventory?(ctx: ConnectionContext, p: { externalIds: string[] }): Promise<OpResult<RemoteStock[]>>;
  /** Grava o saldo físico só se ele ainda for `expectedOnHand`: uma venda feita no meio nunca é atropelada. */
  setInventory?(ctx: ConnectionContext, p: { items: { externalId: string; onHand: number; expectedOnHand: number }[]; idempotencyKey: string }): Promise<OpResult<InventorySetResult[]>>;

  // notificações
  verifyWebhook(p: { rawBody: Buffer; headers: Record<string, string | string[] | undefined>; secret: string }): boolean;
  webhookEventId(payload: unknown, headers: Record<string, string | string[] | undefined>): string | null;
  processNotification(ctx: ConnectionContext, p: { eventType: string | null; payload: unknown }): Promise<OpResult<{ handled: boolean; orders?: ExternalOrder[] }>>;
}

/**
 * Base que declara tudo como não implementado. Conectores reais herdam e sobrescrevem SOMENTE o que foi
 * implementado e testado contra a documentação oficial vigente — o restante continua devolvendo NOT_IMPLEMENTED.
 */
export abstract class BaseConnector implements Connector {
  abstract readonly info: ConnectorInfo;
  abstract getCapabilities(): CapabilityMatrix;

  protected notImplemented(op: string): OpResult<never> {
    return fail('NOT_IMPLEMENTED', `${this.info.displayName}: a operação "${op}" ainda não foi implementada neste conector.`);
  }

  authorizeConnection(_c: ConnectionContext, _p: { redirectUri: string; state: string }): Promise<OpResult<{ authorizationUrl: string }>> { return Promise.resolve(this.notImplemented('authorizeConnection')); }
  completeAuthorization(_c: ConnectionContext, _p: { code: string; redirectUri: string; state: string }): Promise<OpResult<Credentials>> { return Promise.resolve(this.notImplemented('completeAuthorization')); }
  validateConnection(_c: ConnectionContext): Promise<OpResult<{ externalAccountId?: string; hubInfo?: HubInfo }>> { return Promise.resolve(this.notImplemented('validateConnection')); }
  refreshAuthorization(_c: ConnectionContext): Promise<OpResult<Credentials>> { return Promise.resolve(this.notImplemented('refreshAuthorization')); }
  revokeAuthorization(_c: ConnectionContext): Promise<OpResult<null>> { return Promise.resolve(this.notImplemented('revokeAuthorization')); }
  fetchOrders(_c: ConnectionContext, _p: { since?: Date; cursor?: string }): Promise<OpResult<{ orders: ExternalOrder[]; nextCursor?: string }>> { return Promise.resolve(this.notImplemented('fetchOrders')); }
  fetchProducts(_c: ConnectionContext, _p: { cursor?: string }): Promise<OpResult<{ products: ExternalProduct[]; nextCursor?: string }>> { return Promise.resolve(this.notImplemented('fetchProducts')); }
  fetchProductDetail(_c: ConnectionContext, _p: { externalId: string }): Promise<OpResult<ExternalProduct>> { return Promise.resolve(this.notImplemented('fetchProductDetail')); }
  publishProduct(_c: ConnectionContext, _p: { productId: string; payload: unknown; idempotencyKey: string }): Promise<OpResult<{ externalId: string; permalink?: string }>> { return Promise.resolve(this.notImplemented('publishProduct')); }
  updateProduct(_c: ConnectionContext, _p: { externalId: string; payload: unknown }): Promise<OpResult<null>> { return Promise.resolve(this.notImplemented('updateProduct')); }
  updatePrice(_c: ConnectionContext, _p: { externalId: string; price: number }): Promise<OpResult<null>> { return Promise.resolve(this.notImplemented('updatePrice')); }
  updateInventory(_c: ConnectionContext, _p: { externalId: string; quantity: number }): Promise<OpResult<null>> { return Promise.resolve(this.notImplemented('updateInventory')); }
  cancelListing(_c: ConnectionContext, _p: { externalId: string }): Promise<OpResult<null>> { return Promise.resolve(this.notImplemented('cancelListing')); }
  getShipment(_c: ConnectionContext, _p: { externalOrderId: string }): Promise<OpResult<unknown>> { return Promise.resolve(this.notImplemented('getShipment')); }
  processNotification(_c: ConnectionContext, _p: { eventType: string | null; payload: unknown }): Promise<OpResult<{ handled: boolean; orders?: ExternalOrder[] }>> { return Promise.resolve(this.notImplemented('processNotification')); }

  /** Padrão genérico (HMAC-SHA256 do corpo com o segredo do webhook). Cada provedor pode definir o seu esquema oficial. */
  verifyWebhook(p: { rawBody: Buffer; headers: Record<string, string | string[] | undefined>; secret: string }): boolean {
    return verifyHmacSignature(p.rawBody, p.headers['x-dh-signature'], p.secret);
  }
  webhookEventId(_payload: unknown, _headers: Record<string, string | string[] | undefined>): string | null { return null; }
}


export function verifyHmacSignature(rawBody: Buffer, header: string | string[] | undefined, secret: string): boolean {
  const given = Array.isArray(header) ? header[0] : header;
  if (!given || !secret) return false;
  const expected = 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

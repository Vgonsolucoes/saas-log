// Contrato com o provedor/biblioteca de transmissão de documentos fiscais (assinatura + webservices da SEFAZ).
// Provedor implementado: Focus NFe (focus-nfe.provider.ts). Sem provedor configurado, `NullFiscalProvider` NUNCA simula autorização.

export const FISCAL_PROVIDER = Symbol('FISCAL_PROVIDER');

export type FiscalEnvironment = 'HOMOLOGACAO' | 'PRODUCAO';
export type FiscalModel = '55' | '65';

/** CSTs de IPI com cálculo (grupo IPITrib). */
export const IPI_TAXED_CST = ['00', '49', '50', '99'];

/**
 * IPI incluso no preço (NF-e): o valor do item já contém o IPI calculado pelo motor fiscal.
 * Devolve quanto do valor do item é IPI; o produto vai na nota pelo líquido (valor − IPI), e o total não muda.
 */
export function includedIpi(item: { taxes?: Record<string, { cst?: string; amount: number }> }, model: FiscalModel): number {
  const ipi = item.taxes?.IPI;
  return model === '55' && ipi && IPI_TAXED_CST.includes(ipi.cst?.trim() ?? '') && ipi.amount > 0 ? ipi.amount : 0;
}

/** Credenciais e identificação do estabelecimento para uma chamada (o token vem decifrado, nunca é registrado em log). */
export interface ProviderCtx {
  tenantId: string;
  /** UF do estabelecimento emitente. */
  uf: string | null;
  /** Certificado A1 do estabelecimento (só para provedores que assinam por conta própria). */
  certificate: { keyPem: string; certPem: string; certBase64: string; cnpj: string | null } | null;
  /** CSC da NFC-e (id + código), quando configurado para emissão direta. */
  csc: { id: string; token: string } | null;
  establishmentId: string;
  providerName: string | null;
  token: string | null;
  model: FiscalModel;
  environment: FiscalEnvironment;
}

export interface OutgoingItem {
  line: number;
  sku: string;
  description: string;
  ncm: string;
  cfop: string;
  unit: string;
  quantity: number;
  unitValue: number;
  total: number;
  origin: number | null;
  /** CEST do produto; só vai na nota em item com substituição tributária (CSOSN 500 / CST 60). */
  cest?: string | null;
  /** ICMS-ST cobrado antes (CST 60 / CSOSN 500): valores já multiplicados pela quantidade do item. */
  stRetained?: StRetained | null;
  /** Códigos vindos do motor tributário (regras fiscais aprovadas). */
  icmsCode: string | null; // CSOSN (Simples) ou CST
  pisCst: string | null;
  cofinsCst: string | null;
  /** Totais calculados pelo motor tributário. */
  taxAmounts: { icms: number; pis: number; cofins: number };
  /** Base, alíquota e valor de cada tributo (para provedores que montam o XML). */
  tax?: { icms: { base: number; rate: number; amount: number }; pis: { base: number; rate: number; amount: number }; cofins: { base: number; rate: number; amount: number } };
  difal?: { base: number; internalPct: number; interPct: number; fcpPct: number; amount: number; fcpAmount: number };
  /** Retrato completo e aprovado do motor fiscal, inclusive IBS/CBS. */
  taxes?: Record<string, { cst?: string; csosn?: string; classCode?: string; base: number; ratePct: number; amount: number }>;
}

/** ICMS cobrado antes por substituição tributária: a SEFAZ exige o CEST no item (rejeição 806). */
export const isIcmsStCode = (code: string | null | undefined) => ['60', '500'].includes(code?.trim() ?? '');

export interface StRetained { base: number; pct: number; substitute: number; value: number; fcpPct: number; fcpValue: number }
type Num = number | string | { toString(): string } | null | undefined;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Valores do ST retido do item: por unidade (cadastro do produto) × quantidade. Sem base, alíquota e ICMS retido não há grupo. */
export function stRetainedFor(p: { stRetBase?: Num; stRetPct?: Num; stRetSubstitute?: Num; stRetValue?: Num; stRetFcpPct?: Num } | null | undefined, quantity: number): StRetained | null {
  const n = (v: Num) => (v === null || v === undefined || v === '' ? null : Number(v.toString()));
  const base = n(p?.stRetBase); const pct = n(p?.stRetPct); const value = n(p?.stRetValue);
  if (base === null || pct === null || value === null || !(quantity > 0)) return null;
  const b = r2(base * quantity); const fcpPct = n(p?.stRetFcpPct) ?? 0;
  return { base: b, pct, substitute: r2((n(p?.stRetSubstitute) ?? 0) * quantity), value: r2(value * quantity), fcpPct, fcpValue: r2((b * fcpPct) / 100) };
}

/** Documento de saída neutro (não depende do provedor); cada provedor converte para o seu formato. */
export interface OutgoingDocument {
  ref: string;
  /** Numeração do sistema (emissão direta): número, série e chave reservados antes do envio. */
  number?: number;
  series?: number;
  accessKey?: string;
  model: FiscalModel;
  environment: FiscalEnvironment;
  issuedAt: Date;
  presence: 'COUNTER' | 'DELIVERY' | 'INTERNET' | 'PHONE' | 'OTHER';
  marketplace?: boolean;
  /** Plataforma que intermediou a venda; ausente quando a empresa ainda não informou os dados dela. */
  intermediary?: { cnpj: string; sellerId: string };
  destination: 1 | 2 | 3; // 1 interna · 2 interestadual · 3 exterior
  finalConsumer: boolean;
  emitter: { cnpj: string; name: string; tradeName: string | null; street: string; number: string; district: string; city: string; cMun: string | null; uf: string; zip: string; ie: string; regime: 1 | 3 | 4; cnae: string | null };
  recipient: { document: string | null; name: string | null; ie: string | null; ieIndicator: 1 | 2 | 9; street: string | null; number: string | null; district: string | null; city: string | null; cMun: string | null; uf: string | null; zip: string | null; phone: string | null; email: string | null } | null;
  items: OutgoingItem[];
  totals: { products: number; freight: number; total: number };
  payments: { method: string; amount: number }[];
  additionalInfo: string | null;
  /** NF-e de devolução de venda: chaves das notas originais (entrada própria, finNFe 4). */
  returnOf?: string[];
}

export interface TransmitInput {
  accessKey: string;
  environment: FiscalEnvironment;
  documentId: string;
  /** Dados completos para provedores que montam o XML por conta própria. */
  document?: OutgoingDocument;
}

export type TransmitResult =
  | { kind: 'AUTHORIZED'; protocol: string; statusCode: string; xml?: string; remote?: RemoteDoc; signedXml?: string }
  | { kind: 'REJECTED'; statusCode: string; reason: string; signedXml?: string }
  | { kind: 'TIMEOUT'; signedXml?: string } // enviado, resposta desconhecida: NÃO retransmitir; consultar pela referência
  | { kind: 'UNAVAILABLE'; reason: string }; // falha antes de o provedor aceitar o envio

/** Dados que o provedor devolve ao autorizar (numeração e arquivos). */
export interface RemoteDoc { accessKey?: string; number?: number; series?: number; xmlPath?: string; danfePath?: string; qrCodeUrl?: string; consultUrl?: string }

export type ConsultResult =
  | { kind: 'AUTHORIZED'; protocol: string; statusCode: string; remote?: RemoteDoc; protXml?: string }
  | { kind: 'REJECTED'; statusCode: string; reason: string }
  | { kind: 'CANCELLED'; statusCode?: string; xmlPath?: string }
  | { kind: 'NOT_FOUND' } // o provedor/SEFAZ não conhece a referência: pode retransmitir
  | { kind: 'UNKNOWN' };

export type CancelResult = { kind: 'CANCELLED'; statusCode: string; xmlPath?: string } | { kind: 'REJECTED'; statusCode: string; reason: string } | { kind: 'UNAVAILABLE'; reason: string };

/** Evento fiscal de uma nota: carta de correção (CC-e) ou manifestação do destinatário. */
export interface EventInput { kind: 'CCE' | 'MANIFEST'; accessKey: string; ref?: string; seq: number; text?: string; action?: 'CIENCIA' | 'CONFIRMACAO' | 'DESCONHECIMENTO' | 'NAO_REALIZADA'; cnpj: string }
export type EventResult = { kind: 'REGISTERED'; statusCode: string; protocol: string } | { kind: 'REJECTED'; statusCode: string; reason: string } | { kind: 'UNAVAILABLE'; reason: string };

export interface ValidationIssue { code: string; message: string; /** padrão: impede a emissão */ severity?: 'BLOCKING' | 'WARNING' }

export interface FiscalProvider {
  readonly name: string;
  /** SYSTEM: o sistema reserva número e chave (padrão). PROVIDER: o provedor numera e devolve a chave ao autorizar. */
  readonly numbering?: 'SYSTEM' | 'PROVIDER';
  numberingFor?(ctx: ProviderCtx): 'SYSTEM' | 'PROVIDER';
  isConfigured(ctx?: ProviderCtx): boolean;
  /** Deve ser idempotente pela chave de acesso (ou pela referência, quando o provedor numera). */
  transmit(input: TransmitInput, ctx?: ProviderCtx): Promise<TransmitResult>;
  consult(key: string, environment: FiscalEnvironment, ctx?: ProviderCtx): Promise<ConsultResult>;
  /** Pendências que só este provedor conhece (ex.: tributos que o conector ainda não mapeia). */
  validate?(doc: OutgoingDocument, ctx: ProviderCtx): ValidationIssue[] | Promise<ValidationIssue[]>;
  /** Verdadeiro quando o provedor monta o XML por conta própria e precisa do documento completo (com número, série e chave reservados). */
  readonly needsDocument?: boolean;
  needsDocumentFor?(ctx: ProviderCtx): boolean;
  cancel?(ref: string, reason: string, ctx: ProviderCtx, doc?: { accessKey?: string | null; protocol?: string | null }): Promise<CancelResult>;
  /** Carta de correção e manifestação do destinatário (emissão direta). */
  sendEvent?(p: EventInput, ctx: ProviderCtx): Promise<EventResult>;
  /** Inutilização de faixa de numeração (emissão direta). */
  inutilize?(p: InutInput, ctx: ProviderCtx): Promise<{ kind: 'OK'; protocol: string; statusCode: string } | { kind: 'REJECTED'; statusCode: string; reason: string } | { kind: 'UNAVAILABLE'; reason: string }>;
  /** Baixa XML/DANFE do provedor (caminho relativo devolvido por ele). */
  download?(path: string, ctx: ProviderCtx): Promise<{ content: Buffer; contentType: string }>;
  /** Confere se o token funciona, sem emitir nada. */
  ping?(ctx: ProviderCtx): Promise<{ ok: boolean; message: string }>;
}

export interface InutInput { model: FiscalModel; series: number; from: number; to: number; reason: string; cnpj?: string }

export class NullFiscalProvider implements FiscalProvider {
  readonly name = 'nenhum';
  isConfigured() { return false; }
  transmit(): Promise<TransmitResult> { return Promise.resolve({ kind: 'UNAVAILABLE', reason: 'Nenhum provedor de transmissão configurado.' }); }
  consult(): Promise<ConsultResult> { return Promise.resolve({ kind: 'UNKNOWN' }); }
}

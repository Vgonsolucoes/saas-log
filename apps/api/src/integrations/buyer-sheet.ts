import { strFromU8, unzipSync } from 'fflate';
import { parseCsv } from '../catalog/csv';
import { isValidCnpj, isValidCpf } from '../common/cnpj';

/**
 * Planilha de compradores de marketplace: o hub entrega o comprador mascarado, e a NF-e exige nome, CPF e endereço. Aceita CSV e XLSX, com os
 * nomes de coluna das exportações da Shopee e do TikTok e variações comuns. Nada é presumido: dado mascarado, incompleto ou inválido vira erro da linha.
 */
export interface BuyerRow {
  line: number; orderNumber: string; name: string; document: string; zipCode: string; street: string; number: string; district: string; city: string; state: string;
  phone?: string; email?: string;
}
export interface BuyerError { line: number; orderNumber: string | null; message: string }

export const MAX_BUYER_ROWS = 1000;
const MAX_UNZIPPED = 30 * 1024 * 1024;

export class SheetError extends Error {}

const norm = (h: string) => h.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

type Field = Exclude<keyof BuyerRow, 'line'> | 'complement';
const ALIASES: Record<Field, string[]> = {
  orderNumber: ['pedido', 'numero do pedido', 'n do pedido', 'no do pedido', 'id do pedido', 'codigo do pedido', 'pedido marketplace', 'order id', 'order sn', 'order number'],
  name: ['nome', 'nome do destinatario', 'destinatario', 'nome do comprador', 'comprador', 'cliente', 'nome do cliente', 'nome completo', 'razao social', 'recipient', 'recipient name', 'buyer name'],
  document: ['cpf', 'cnpj', 'cpf cnpj', 'cnpj cpf', 'documento', 'cpf do comprador', 'cpf do destinatario', 'cpf cnpj do comprador', 'cpf number', 'cpf name', 'tax id'],
  zipCode: ['cep', 'codigo postal', 'zipcode', 'zip code', 'postal code'],
  street: ['endereco', 'rua', 'logradouro', 'endereco de entrega', 'street', 'street name', 'address', 'detail address'],
  number: ['numero', 'n', 'no', 'num', 'numero do endereco', 'house number', 'house name or number', 'street number'],
  complement: ['complemento', 'compl', 'additional address information'],
  district: ['bairro', 'district', 'neighborhood', 'districts'],
  city: ['cidade', 'municipio', 'city'],
  state: ['uf', 'estado', 'state', 'province'],
  phone: ['telefone', 'celular', 'fone', 'phone', 'phone number', 'phone #'].map(norm),
  email: ['email', 'e mail', 'buyer email'],
};
const FIELD_OF = new Map(Object.entries(ALIASES).flatMap(([f, names]) => names.map((n) => [n, f as Field] as const)));
const LABEL: Partial<Record<Field, string>> = { orderNumber: 'número do pedido', name: 'nome', document: 'CPF/CNPJ', zipCode: 'CEP', street: 'endereço', city: 'cidade', state: 'UF' };

const UF: Record<string, string> = {
  acre: 'AC', alagoas: 'AL', amapa: 'AP', amazonas: 'AM', bahia: 'BA', ceara: 'CE', 'distrito federal': 'DF', 'espirito santo': 'ES', goias: 'GO', maranhao: 'MA', 'mato grosso': 'MT', 'mato grosso do sul': 'MS',
  'minas gerais': 'MG', para: 'PA', paraiba: 'PB', parana: 'PR', pernambuco: 'PE', piaui: 'PI', 'rio de janeiro': 'RJ', 'rio grande do norte': 'RN', 'rio grande do sul': 'RS', rondonia: 'RO', roraima: 'RR',
  'santa catarina': 'SC', 'sao paulo': 'SP', sergipe: 'SE', tocantins: 'TO',
};
const UFS = new Set(Object.values(UF));

const unescape = (s: string) => s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const texts = (xml: string) => [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => unescape(m[1])).join('');
const column = (ref: string) => [...ref.replace(/\d+/g, '')].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;

/** Primeira aba de um XLSX como texto. Só o necessário para ler uma tabela simples. */
export function readXlsx(data: Uint8Array): string[][] {
  let files: Record<string, Uint8Array>;
  let total = 0;
  try {
    files = unzipSync(data, {
      filter: (f) => {
        if (!/^xl\/(sharedStrings\.xml|workbook\.xml|_rels\/workbook\.xml\.rels|worksheets\/[^/]+\.xml)$/.test(f.name)) return false;
        total += f.originalSize;
        if (total > MAX_UNZIPPED) throw new SheetError('A planilha é grande demais.');
        return true;
      },
    });
  } catch (e) { throw e instanceof SheetError ? e : new SheetError('Não foi possível abrir a planilha. Salve como .xlsx ou .csv e tente de novo.'); }
  const text = (n: string) => (files[n] ? strFromU8(files[n]) : '');
  // a primeira aba na ordem do arquivo, não a de nome "sheet1"
  const rid = /<sheet\b[^>]*\br:id="([^"]+)"/.exec(text('xl/workbook.xml'))?.[1];
  const rel = rid && [...text('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b[^>]*>/g)].map((m) => m[0]).find((r) => r.includes(`Id="${rid}"`));
  const target = rel ? /Target="\/?(?:xl\/)?([^"]+)"/.exec(rel)?.[1] : undefined;
  const sheet = text(`xl/${target ?? 'worksheets/sheet1.xml'}`);
  if (!sheet) throw new SheetError('A planilha não tem nenhuma aba com dados.');
  const shared = [...text('xl/sharedStrings.xml').matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) => texts(m[1]));
  const out: string[][] = [];
  for (const r of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row: string[] = [];
    for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const at = column(/\br="([A-Z]+\d+)"/.exec(c[1])?.[1] ?? '') ;
      const type = /\bt="([^"]+)"/.exec(c[1])?.[1];
      const v = /<v>([\s\S]*?)<\/v>/.exec(c[2] ?? '')?.[1] ?? '';
      const value = type === 's' ? shared[Number(v)] ?? '' : type === 'inlineStr' ? texts(c[2] ?? '') : unescape(v);
      const i = at >= 0 ? at : row.length;
      if (i < 200) { while (row.length < i) row.push(''); row[i] = value; }
    }
    if (row.some((x) => x.trim() !== '')) out.push(row);
  }
  return out;
}

export function readTable(data: Uint8Array): string[][] {
  if (data[0] === 0x50 && data[1] === 0x4b) return readXlsx(data);
  if (data[0] === 0xd0 && data[1] === 0xcf) throw new SheetError('Formato .xls antigo: salve a planilha como .xlsx ou .csv.');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); } catch { text = new TextDecoder('windows-1252').decode(data); } // CSV salvo pelo Excel em português
  return parseCsv(text);
}

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

export function mapBuyers(table: string[][]): { rows: BuyerRow[]; errors: BuyerError[] } {
  if (table.length < 2) throw new SheetError('A planilha está vazia ou só tem o cabeçalho.');
  if (table.length - 1 > MAX_BUYER_ROWS) throw new SheetError(`Limite de ${MAX_BUYER_ROWS} linhas por planilha.`);
  const used = new Set<Field>();
  const header = table[0].map((h) => { const f = FIELD_OF.get(norm(h)); if (!f || used.has(f)) return undefined; used.add(f); return f; });
  const missing = (Object.keys(LABEL) as Field[]).filter((f) => !used.has(f));
  if (missing.length) throw new SheetError(`Faltam colunas na planilha: ${missing.map((f) => LABEL[f]).join(', ')}. Baixe o modelo para ver os nomes aceitos.`);

  const rows: BuyerRow[] = [];
  const errors: BuyerError[] = [];
  const seen = new Map<string, string>();
  table.slice(1).forEach((cells, idx) => {
    const line = idx + 2;
    const raw = {} as Record<Field, string>;
    header.forEach((f, i) => { if (f) raw[f] = clean(cells[i] ?? ''); });
    if ((Object.keys(raw) as Field[]).every((f) => f === 'orderNumber' || !raw[f])) return; // pedido do modelo que ainda não foi preenchido
    const orderNumber = raw.orderNumber.replace(/^['#]/, '');
    const problems: string[] = [];
    if (!orderNumber) problems.push('sem número do pedido');
    else if (/^\d+([.,]\d+)?E\+\d+$/i.test(orderNumber)) problems.push('o Excel arredondou o número do pedido: formate a coluna como Texto e preencha de novo');

    const required = (['name', 'document', 'zipCode', 'street', 'city', 'state'] as const);
    const masked = required.filter((f) => /\*{2,}/.test(raw[f]));
    if (masked.length) problems.push(`dado escondido pelo marketplace (${masked.map((f) => LABEL[f]).join(', ')})`);
    const empty = required.filter((f) => !raw[f]);
    if (empty.length) problems.push(`falta ${empty.map((f) => LABEL[f]).join(', ')}`);

    let doc = raw.document.replace(/\D/g, '');
    // o Excel tira os zeros da esquerda; o dígito verificador confirma se o número completo é válido
    if (doc.length >= 8 && doc.length < 11) doc = doc.padStart(11, '0'); else if (doc.length > 11 && doc.length < 14) doc = doc.padStart(14, '0');
    if (raw.document && !masked.includes('document') && !(isValidCpf(doc) || isValidCnpj(doc))) problems.push('CPF/CNPJ inválido');
    let zip = raw.zipCode.replace(/\D/g, '');
    if (zip.length === 7) zip = zip.padStart(8, '0');
    if (raw.zipCode && !masked.includes('zipCode') && zip.length !== 8) problems.push('CEP inválido');
    const uf = raw.state.toUpperCase();
    const state = UFS.has(uf) ? uf : UF[norm(raw.state.replace(/^BR-/i, ''))] ?? (UFS.has(uf.replace(/^BR-/, '')) ? uf.replace(/^BR-/, '') : '');
    if (raw.state && !masked.includes('state') && !state) problems.push(`UF "${raw.state}" desconhecida`);

    let street = raw.street;
    let number = raw.number ?? '';
    if (!number) {
      // "Rua das Flores, 123, apto 4": separa o número quando vem junto
      const m = /^(.+?),\s*(?:n[º°o.]*\s*)?(\d+[A-Za-z]?|s\/?n)\b[,\s-]*(.*)$/i.exec(street);
      if (m) { street = m[1]; number = m[2]; if (m[3] && !raw.complement) raw.complement = m[3]; }
    }
    if (raw.complement) street = `${street} - ${raw.complement}`;
    if (orderNumber) {
      const same = [doc, norm(street), norm(number)].join('|');
      const before = seen.get(orderNumber);
      if (before === same) return; // um pedido com vários itens repete o comprador em cada linha
      if (before !== undefined) problems.push('o mesmo pedido aparece antes com outro comprador ou endereço');
      seen.set(orderNumber, same);
    }
    if (problems.length) { errors.push({ line, orderNumber: orderNumber || null, message: problems.join('; ') }); return; }
    const phone = (raw.phone ?? '').replace(/\D/g, '');
    const email = raw.email ?? '';
    rows.push({
      line, orderNumber, name: raw.name.slice(0, 200), document: doc, zipCode: zip, street: street.slice(0, 200), number: (number || 'S/N').slice(0, 20),
      district: (raw.district && !/\*{2,}/.test(raw.district) ? raw.district : 'Não informado').slice(0, 100), city: raw.city.slice(0, 100), state,
      ...(phone.length >= 10 && phone.length <= 13 && !/\*/.test(raw.phone) ? { phone } : {}), ...(/^[^\s@*]+@[^\s@*]+\.[^\s@*]+$/.test(email) ? { email } : {}),
    });
  });
  return { rows, errors };
}

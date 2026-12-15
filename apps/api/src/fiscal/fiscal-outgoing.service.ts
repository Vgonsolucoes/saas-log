import { BadRequestException, ConflictException, HttpException, HttpStatus, Inject, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { BrandingService } from '../branding/branding.service';
import { AuthContext } from '../common/auth';
import { isValidCnpj, isValidCpf, onlyDigits } from '../common/cnpj';
import { Intermediary, marketplaceFiscal } from './intermediary';
import { externalLabel, externalOrigin, marketplaceInvoiceBlock, SHARED_BUYER_PREFIX } from './marketplace-invoice';
import { MAX_XML_BYTES, NfeParseError, parseNfe } from './nfe-xml';
import { NotificationsService } from '../notify/notifications';
import { PrismaService } from '../prisma/prisma.service';
import { lockOrdersForFiscal } from '../sales/fiscal-cancellation';
import { buildChave } from './chave';
import { returnCfop } from './return-cfop';
import { renderDanfce, renderDanfe } from './danfe';
import { ENGINE_VERSION, EngineOutput } from './engine';
import { FISCAL_PROVIDER, FiscalEnvironment, FiscalModel, FiscalProvider, OutgoingDocument, ProviderCtx, RemoteDoc, isIcmsStCode, stRetainedFor } from './fiscal-provider';
import { ProviderContextService } from './fiscal-provider.router';
import { IbgeService } from './sefaz/ibge';
import { nfeProc } from './sefaz/messages';
import { Issue } from './nfe-xml';
import { DEFAULT_NFCE_MAX, splitForLimit, SplitError } from './nfce-split';
import { TaxRulesService } from './tax-rules.service';

type Tx = Prisma.TransactionClient;
const OPEN_FOR_EDIT = ['PENDING_VALIDATION', 'READY_TO_TRANSMIT', 'REJECTED'];

/**
 * Documentos fiscais de SAÍDA (NF-e 55) — preparação e máquina de estados.
 * NÃO gera XML, NÃO assina e NÃO transmite por conta própria: isso depende do provedor/biblioteca (pendente) e do certificado.
 * O que existe aqui garante que, quando houver provedor, nada seja emitido em duplicidade nem marcado como autorizado sem confirmação.
 */
/** Um pedido grande em NFC-e vira dezenas de cupons, cada um montado e validado na mesma transação: o limite padrão (15 s) não basta.
 *  O proxy do web (next.config.ts, `proxyTimeout`) precisa esperar mais do que isto. */
const PREPARE_TIMEOUT_MS = 120_000;

/**
 * Inscrição estadual de contribuinte, ou null. Sem número (vazio, "ISENTO") o destinatário vai como não contribuinte (9):
 * o indicador 2 ("contribuinte isento") é recusado por várias SEFAZ (rejeição 805).
 */
export const contributorIe = (ie: string | null | undefined): string | null => (/\d{2}/.test(ie ?? '') ? ie!.trim() : null);

@Injectable()
export class FiscalOutgoingService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly rules: TaxRulesService,
    @Inject(FISCAL_PROVIDER) private readonly provider: FiscalProvider,
    private readonly pctx: ProviderContextService,
    private readonly ibge: IbgeService,
    private readonly branding: BrandingService,
    private readonly notifications: NotificationsService,
  ) {}

  private readonly log = new Logger('FiscalOutgoing');

  /** O e-mail "nota fiscal emitida" leva o XML autorizado e o DANFE desta nota. */
  onModuleInit() {
    NotificationsService.registerAttachments('FISCAL_DOCUMENT', async (tenantId, id) => {
      const ctx = { tenantId, userId: null, membershipId: null, roleKey: null, permissions: new Set<string>() } as unknown as AuthContext;
      const xml = await this.file(ctx, id, 'xml');
      const danfe = await this.file(ctx, id, 'danfe');
      return [xml, danfe].map((f) => ({ filename: f.name, content: f.content, contentType: f.contentType }));
    });
  }

  /** Depois de gravar a autorização: envia já o e-mail da nota (sem esperar a varredura periódica). Falha aqui nunca afeta a nota. */
  private kickNotices(tenantId: string | null, queued: boolean) {
    if (!queued || !tenantId || process.env.NODE_ENV === 'test') return;
    void this.notifications.dispatchTenant(tenantId).catch((e: unknown) => this.log.warn(`envio do e-mail da nota: ${(e as Error).message}`));
  }

  /** Busca (FORA de transação) os municípios das UFs envolvidas, para o código IBGE do XML; só quando o estabelecimento usa emissão direta. */
  private async warmCities(ctx: AuthContext, ref: { orderId?: string; docId?: string }) {
    const ufs = await this.prisma.withContext(ctx, async (tx) => {
      const doc = ref.docId ? await tx.fiscalDocument.findFirst({ where: { id: ref.docId, tenantId: ctx.tenantId! }, select: { establishmentId: true, salesOrder: { select: { customer: { select: { state: true } } } } } }) : null;
      const order = ref.orderId ? await tx.salesOrder.findFirst({ where: { id: ref.orderId, tenantId: ctx.tenantId! }, select: { customer: { select: { state: true } }, warehouse: { select: { establishmentId: true } } } }) : null;
      const estId = doc?.establishmentId ?? order?.warehouse.establishmentId;
      if (!estId) return [];
      const direct = await tx.fiscalProviderCredential.findFirst({ where: { tenantId: ctx.tenantId!, establishmentId: estId, provider: 'SEFAZ_DIRECT' }, select: { id: true } });
      if (!direct) return [];
      const est = await tx.establishment.findFirst({ where: { id: estId, tenantId: ctx.tenantId! }, select: { state: true } });
      return [est?.state, doc?.salesOrder?.customer.state ?? order?.customer.state];
    });
    for (const uf of new Set(ufs.filter(Boolean))) await this.ibge.warm(uf);
  }

  private numberingOf(pc: ProviderCtx): 'SYSTEM' | 'PROVIDER' {
    return this.provider.numberingFor?.(pc) ?? this.provider.numbering ?? 'SYSTEM';
  }

  list(ctx: AuthContext, status?: string) {
    return this.prisma.withContext(ctx, async (tx) =>
      (await tx.fiscalDocument.findMany({
        where: { tenantId: ctx.tenantId!, direction: 'EXIT', ...(status ? { status } : {}) }, orderBy: { createdAt: 'desc' }, take: 100,
        select: { id: true, model: true, status: true, purpose: true, splitIndex: true, splitTotal: true, number: true, series: true, accessKey: true, environment: true, totalInvoice: true, salesOrderId: true, issues: true, authProtocol: true, authenticity: true, providerState: true, createdAt: true, salesOrder: { select: { number: true, customer: { select: { name: true } } } } },
      })).map(({ providerState, ...d }) => ({ ...d, external: externalOrigin(providerState) })),
    );
  }

  get(ctx: AuthContext, id: string) {
    return this.prisma.withContext(ctx, async (tx) => {
      const d = await tx.fiscalDocument.findFirst({
        where: { id, tenantId: ctx.tenantId!, direction: 'EXIT' },
        include: { items: { orderBy: { line: 'asc' } }, salesOrder: { select: { number: true, customer: { select: { name: true, document: true } } } } },
      });
      if (!d) throw new NotFoundException('Documento não encontrado.');
      const calc = d.calculationId ? await tx.taxCalculation.findFirst({ where: { id: d.calculationId, tenantId: ctx.tenantId! } }) : null;
      const hasXml = !!(await tx.fiscalXmlFile.findFirst({ where: { tenantId: ctx.tenantId!, documentId: id, kind: 'AUTHORIZED' }, select: { id: true } }));
      return { ...d, external: externalOrigin(d.providerState), hasXml, calculation: calc ? { id: calc.id, engineVersion: calc.engineVersion, ruleVersionIds: calc.ruleVersionIds, pendencies: calc.pendencies } : null };
    });
  }

  // ───────────── preparação ─────────────

  async prepare(ctx: AuthContext, dto: { salesOrderId: string; establishmentId?: string; model?: FiscalModel; paymentMethod?: string }) {
    await this.warmCities(ctx, { orderId: dto.salesOrderId });
    return this.prisma.withContext(ctx, async (tx) => {
      await lockOrdersForFiscal(tx, ctx.tenantId!, [dto.salesOrderId]);
      const order = await tx.salesOrder.findFirst({
        where: { id: dto.salesOrderId, tenantId: ctx.tenantId! },
        include: { customer: true, items: { include: { product: true }, orderBy: { id: 'asc' } } },
      });
      if (!order) throw new NotFoundException('Pedido não encontrado.');
      if (['DRAFT', 'PENDING_APPROVAL', 'CANCELLED'].includes(order.status)) throw new ConflictException(`Pedido "${order.status}" não pode ser faturado.`);
      const existingDocs = await tx.fiscalDocument.findMany({ where: { tenantId: ctx.tenantId!, salesOrderId: order.id, direction: 'EXIT', NOT: { status: 'CANCELLED' } }, orderBy: [{ splitIndex: 'asc' }, { createdAt: 'asc' }] });
      if (existingDocs.length) return { id: existingDocs[0].id, ids: existingDocs.map((d) => d.id), existing: true, status: existingDocs[0].status, parts: existingDocs.length };
      let paymentMethod = dto.paymentMethod ?? order.paymentMethod;
      if (order.channel === 'MARKETPLACE') {
        // quem recebe do comprador é a plataforma: a forma de pagamento da nota é a definida para marketplaces
        paymentMethod ??= (await marketplaceFiscal(tx, ctx.tenantId!)).paymentMethod;
        // venda de marketplace: o hub pode já ter emitido a nota, e o comprador pode ser o cadastro geral da loja (sem CPF nem endereço)
        await this.assertMarketplaceInvoice(tx, ctx.tenantId!, order);
      }
      // O documento segue o que foi escolhido na venda (NF-e = 55, NFC-e = 65); sem escolha, NF-e.
      const model: FiscalModel = dto.model ?? (order.fiscalDocType === 'NFCE' ? '65' : '55');

      const est = dto.establishmentId
        ? await tx.establishment.findFirst({ where: { id: dto.establishmentId, tenantId: ctx.tenantId!, active: true }, include: { company: true } })
        : await tx.establishment.findFirst({ where: { tenantId: ctx.tenantId!, active: true }, include: { company: true }, orderBy: [{ kind: 'asc' }, { createdAt: 'asc' }] });
      if (!est) throw new BadRequestException('Estabelecimento emissor não encontrado.');
      const cfg = await tx.fiscalConfiguration.upsert({ where: { tenantId_establishmentId: { tenantId: ctx.tenantId!, establishmentId: est.id } }, create: { tenantId: ctx.tenantId!, establishmentId: est.id }, update: {} });

      // NFC-e: cada cupom tem um valor máximo (configurável). Acima dele o pedido vira vários cupons, sem perder nem sobrar centavos.
      const toCents = (v: unknown) => Math.round(Number(v) * 100);
      let groups: { items: { index: number; quantity: number; totalCents: number }[]; freightCents: number }[] = [{ items: order.items.map((i, n) => ({ index: n, quantity: i.quantity, totalCents: toCents(i.total) })), freightCents: toCents(order.shipping) }];
      if (model === '65') {
        const setting = await tx.tenantSetting.findFirst({ where: { tenantId: ctx.tenantId!, key: 'fiscal.nfceMaxValue' } });
        const maxValue = typeof setting?.value === 'number' ? setting.value : DEFAULT_NFCE_MAX;
        if (maxValue > 0 && toCents(order.total) > Math.round(maxValue * 100)) {
          try { groups = splitForLimit(groups[0].items, groups[0].freightCents, Math.round(maxValue * 100)); } catch (e) { if (e instanceof SplitError) throw new ConflictException(`Não foi possível dividir em cupons: ${e.message}`); throw e; }
        }
      }

      const docs: { id: string; status: string; issues?: Issue[] }[] = [];
      // certificado, CSC e provedor são os mesmos em todos os cupons: abrir o certificado é caro, então só uma vez
      const pc = await this.pctx.resolve(tx, ctx.tenantId!, est.id, model, (cfg.environment as FiscalEnvironment) ?? 'HOMOLOGACAO');
      for (const [gi, g] of groups.entries()) {
        const products = g.items.reduce((s, x) => s + x.totalCents, 0);
        const doc = await tx.fiscalDocument.create({
          data: {
            tenantId: ctx.tenantId!, direction: 'EXIT', model, status: 'DRAFT', providerState: paymentMethod ? { paymentMethod } : {}, environment: cfg.environment, establishmentId: est.id, series: cfg.nfeSeries,
            emitterDoc: est.cnpj ? onlyDigits(est.cnpj) : null, emitterName: est.company.legalName, emitterUf: est.state, recipientDoc: order.customer.document,
            totalProducts: (products / 100).toFixed(2), totalInvoice: ((products + g.freightCents) / 100).toFixed(2), totalFreight: (g.freightCents / 100).toFixed(2), salesOrderId: order.id, importedById: ctx.userId,
            ...(groups.length > 1 ? { splitIndex: gi + 1, splitTotal: groups.length } : {}),
          },
        });
        await tx.fiscalDocumentItem.createMany({
          data: g.items.map((x, idx) => {
            const i = order.items[x.index];
            return {
              tenantId: ctx.tenantId!, documentId: doc.id, line: idx + 1, supplierCode: i.product.sku, gtin: i.product.barcode, description: i.product.name, ncm: i.product.ncm, unit: i.product.unitsPerBox ? 'UN' : i.product.saleUnit,
              quantity: x.quantity.toFixed(4), unitValue: (x.totalCents / 100 / x.quantity).toFixed(6), totalValue: (x.totalCents / 100).toFixed(2), declaredTax: {}, productId: i.productId,
            };
          }),
        });
        const res = await this.evaluate(tx, ctx, doc.id, pc);
        docs.push({ id: doc.id, status: res.status, issues: res.issues });
      }
      await this.audit.record(tx, ctx, { action: 'fiscal.outgoing_prepared', entity: 'fiscal_document', entityId: docs[0].id, metadata: { salesOrderId: order.id, parts: docs.length, documentIds: docs.map((d) => d.id), status: docs[0].status } });
      return { id: docs[0].id, ids: docs.map((d) => d.id), existing: false, status: docs[0].status, issues: docs[0].issues, parts: docs.length };
    }, PREPARE_TIMEOUT_MS);
  }

  // ───────────── devolução de venda ─────────────

  /** Devoluções registradas em Vendas que ainda não têm NF-e de devolução e cuja nota original está autorizada. */
  async returnable(ctx: AuthContext) {
    return this.prisma.withContext(ctx, async (tx) => {
      const rets = await tx.returnRequest.findMany({ where: { tenantId: ctx.tenantId! }, orderBy: { createdAt: 'desc' }, take: 100, include: { items: { include: { orderItem: { include: { product: { select: { sku: true } } } } } }, order: { select: { id: true, number: true, customer: { select: { name: true } } } } } });
      const out = [];
      for (const r of rets) {
        if (await tx.fiscalDocument.findFirst({ where: { tenantId: ctx.tenantId!, returnId: r.id, NOT: { status: 'CANCELLED' } }, select: { id: true } })) continue;
        const originals = await tx.fiscalDocument.findMany({ where: { tenantId: ctx.tenantId!, salesOrderId: r.orderId, direction: 'EXIT', purpose: 'NORMAL', status: 'AUTHORIZED' }, select: { id: true, number: true, series: true, model: true, providerState: true } });
        const ext = originals.length === 1 ? externalOrigin(originals[0].providerState) : null;
        out.push({ returnId: r.id, orderNumber: r.order.number, customer: r.order.customer.name, createdAt: r.createdAt, reason: r.reason, items: r.items.map((i) => ({ sku: i.orderItem.product.sku, quantity: i.quantity })), original: originals.length === 1 ? { id: originals[0].id, number: originals[0].number, series: originals[0].series, model: originals[0].model } : null, blocked: ext ? `A NF-e da venda foi emitida ${externalLabel(ext)}: a devolução fiscal também é feita lá.` : originals.length === 0 ? 'A nota do pedido ainda não foi autorizada.' : originals.length > 1 ? 'O pedido foi dividido em vários cupons: emita a devolução manualmente.' : null });
      }
      return out;
    });
  }

  /**
   * Prepara a NF-e de DEVOLUÇÃO DE VENDA (entrada própria: tpNF 0, finNFe 4, CFOP 1.xxx/2.xxx, referenciando a nota autorizada do pedido) a partir de uma
   * devolução registrada. Tributação: recalculada pelas regras fiscais aprovadas.
   */
  async prepareReturn(ctx: AuthContext, returnId: string) {
    await this.warmCities(ctx, {});
    return this.prisma.withContext(ctx, async (tx) => {
      const ret = await tx.returnRequest.findFirst({ where: { id: returnId, tenantId: ctx.tenantId! }, include: { items: { include: { orderItem: true } }, order: { include: { customer: true } } } });
      if (!ret) throw new NotFoundException('Devolução não encontrada.');
      if (await tx.fiscalDocument.findFirst({ where: { tenantId: ctx.tenantId!, returnId, NOT: { status: 'CANCELLED' } }, select: { id: true } })) throw new ConflictException('Esta devolução já tem uma NF-e de devolução.');
      const originals = await tx.fiscalDocument.findMany({ where: { tenantId: ctx.tenantId!, salesOrderId: ret.orderId, direction: 'EXIT', purpose: 'NORMAL', status: 'AUTHORIZED' }, include: { items: true } });
      if (!originals.length) throw new ConflictException('A nota fiscal do pedido original ainda não foi autorizada: não há o que referenciar.');
      if (originals.length > 1) throw new ConflictException('O pedido original foi dividido em vários cupons: a devolução fiscal precisa ser feita manualmente.');
      const orig = originals[0];
      const ext = externalOrigin(orig.providerState);
      if (ext) throw new ConflictException(`A NF-e da venda foi emitida ${externalLabel(ext)}: a devolução fiscal também é feita lá.`);
      if (!orig.accessKey) throw new ConflictException('A nota original não tem chave de acesso.');
      const est = await tx.establishment.findFirst({ where: { id: orig.establishmentId!, tenantId: ctx.tenantId!, active: true }, include: { company: true } });
      if (!est) throw new BadRequestException('Estabelecimento emissor não encontrado.');
      const cfg = await tx.fiscalConfiguration.upsert({ where: { tenantId_establishmentId: { tenantId: ctx.tenantId!, establishmentId: est.id } }, create: { tenantId: ctx.tenantId!, establishmentId: est.id }, update: {} });
      const lines: { src: (typeof orig.items)[number]; qty: number; cfop: string }[] = [];
      const qtyBy = new Map<string, number>();
      for (const i of ret.items) qtyBy.set(i.orderItem.productId, (qtyBy.get(i.orderItem.productId) ?? 0) + i.quantity);
      for (const [productId, qty] of qtyBy) {
        const src = orig.items.find((x) => x.productId === productId);
        if (!src) throw new ConflictException('Um item devolvido não consta na nota original.');
        const cfop = returnCfop(src.cfop ?? '');
        if (!cfop) throw new ConflictException(`CFOP ${src.cfop ?? '(vazio)'} da nota original sem correspondente de devolução cadastrado: emita a devolução manualmente.`);
        if (qty > Number(src.quantity)) throw new ConflictException('A quantidade devolvida passa da quantidade da nota original.');
        lines.push({ src, qty, cfop });
      }
      const money = lines.map((l) => Math.round(Number(l.src.unitValue) * l.qty * 100));
      const total = money.reduce((a, b) => a + b, 0) / 100;
      const doc = await tx.fiscalDocument.create({
        data: {
          tenantId: ctx.tenantId!, direction: 'EXIT', model: '55', purpose: 'RETURN_SALE', refDocumentId: orig.id, returnId, status: 'DRAFT', providerState: { returnOfKey: orig.accessKey }, environment: cfg.environment, establishmentId: est.id, series: cfg.nfeSeries,
          emitterDoc: est.cnpj ? onlyDigits(est.cnpj) : null, emitterName: est.company.legalName, emitterUf: est.state, recipientDoc: ret.order.customer.document, totalProducts: total.toFixed(2), totalInvoice: total.toFixed(2), totalFreight: '0.00', salesOrderId: ret.orderId, importedById: ctx.userId,
        },
      });
      await tx.fiscalDocumentItem.createMany({
        data: lines.map((l, idx) => ({ tenantId: ctx.tenantId!, documentId: doc.id, line: idx + 1, supplierCode: l.src.supplierCode, gtin: l.src.gtin, description: l.src.description, ncm: l.src.ncm, cfop: l.cfop, unit: l.src.unit, quantity: l.qty.toFixed(4), unitValue: Number(l.src.unitValue).toFixed(6), totalValue: (money[idx] / 100).toFixed(2), declaredTax: {}, productId: l.src.productId })),
      });
      const res = await this.evaluate(tx, ctx, doc.id);
      await this.audit.record(tx, ctx, { action: 'fiscal.return_prepared', entity: 'fiscal_document', entityId: doc.id, metadata: { returnId, originalDocumentId: orig.id, total, status: res.status } });
      return { id: doc.id, status: res.status, issues: res.issues };
    });
  }

  async revalidate(ctx: AuthContext, id: string) {
    await this.warmCities(ctx, { docId: id });
    return this.prisma.withContext(ctx, async (tx) => {
      const doc = await this.lock(tx, ctx, id);
      if (!OPEN_FOR_EDIT.includes(doc.status)) throw new ConflictException(`Documento "${doc.status}" não pode ser revalidado.`);
      const res = await this.evaluate(tx, ctx, id);
      await this.audit.record(tx, ctx, { action: 'fiscal.outgoing_revalidated', entity: 'fiscal_document', entityId: id, metadata: { status: res.status } });
      return { id, status: res.status, issues: res.issues };
    });
  }

  /** Recalcula impostos (motor), confere dados do destinatário/emissor/certificado e define o status de validação. */
  private async evaluate(tx: Tx, ctx: AuthContext, docId: string, resolved?: ProviderCtx): Promise<{ status: string; issues: Issue[]; blocking: number }> {
    const doc = await tx.fiscalDocument.findFirstOrThrow({ where: { id: docId, tenantId: ctx.tenantId! }, include: { items: { include: { product: true }, orderBy: { line: 'asc' } }, salesOrder: { include: { customer: true } } } });
    const est = await tx.establishment.findFirstOrThrow({ where: { id: doc.establishmentId!, tenantId: ctx.tenantId! }, include: { company: true } });
    const cfg = await tx.fiscalConfiguration.findFirstOrThrow({ where: { tenantId: ctx.tenantId!, establishmentId: est.id } });
    const cust = doc.salesOrder!.customer;
    const model = doc.model as FiscalModel;
    const env = (cfg.environment as FiscalEnvironment) ?? 'HOMOLOGACAO';
    const pc = resolved ?? await this.pctx.resolve(tx, ctx.tenantId!, est.id, model, env);
    const numbering = this.numberingOf(pc);
    const issues: Issue[] = [];
    const add = (severity: Issue['severity'], code: string, message: string) => issues.push({ severity, code, message });

    if (!est.cnpj || !isValidCnpj(est.cnpj)) add('BLOCKING', 'ESTABLISHMENT_DATA', 'Estabelecimento sem CNPJ válido.');
    if (!est.stateRegistration) add('BLOCKING', 'ESTABLISHMENT_DATA', 'Estabelecimento sem inscrição estadual.');
    if (!est.state) add('BLOCKING', 'ESTABLISHMENT_DATA', 'Estabelecimento sem UF.');
    if (!est.company.taxRegime) add('BLOCKING', 'ESTABLISHMENT_DATA', 'Regime tributário da empresa não informado.');
    if (model === '55') {
      const docOk = !!cust.document && (isValidCnpj(cust.document) || isValidCpf(cust.document));
      if (!docOk) add('BLOCKING', 'CUSTOMER_DATA', 'Cliente sem CPF/CNPJ válido.');
      if (!cust.street || !cust.city || !cust.state || !cust.zipCode) add('BLOCKING', 'CUSTOMER_DATA', 'Endereço do cliente incompleto (logradouro, município, UF e CEP).');
    } else if (cust.document && !(isValidCnpj(cust.document) || isValidCpf(cust.document))) {
      add('BLOCKING', 'CUSTOMER_DATA', 'O CPF/CNPJ do cliente é inválido (na NFC-e ele é opcional: remova ou corrija).');
    }
    if (numbering === 'PROVIDER') {
      // O provedor assina com o certificado cadastrado NELE (e guarda o CSC da NFC-e): o sistema não consegue conferir isso daqui.
      add('INFO', 'PROVIDER_CERTIFICATE', `O certificado digital A1${model === '65' ? ' e o CSC da NFC-e' : ''} ficam no painel do provedor: confira lá antes de transmitir.`);
    } else {
      const cert = await tx.fiscalCertificate.findFirst({ where: { tenantId: ctx.tenantId!, establishmentId: est.id, status: 'ACTIVE' } });
      if (!cert) add('BLOCKING', 'CERTIFICATE', 'Certificado digital A1 não cadastrado para o estabelecimento.');
      else if (cert.notAfter.getTime() <= Date.now()) add('BLOCKING', 'CERTIFICATE', 'Certificado digital vencido.');
    }
    if (!this.provider.isConfigured(pc)) add('INFO', 'PROVIDER_NOT_CONFIGURED', 'Nenhum provedor de transmissão está configurado para este estabelecimento: o documento pode ser validado, mas não transmitido.');

    // NFC-e sem endereço do consumidor = operação interna (destino = UF do emitente)
    const operation = doc.purpose === 'RETURN_SALE' ? 'RETURN_SALE' : 'SALE';
    const out: EngineOutput = await this.rules.compute(tx, ctx.tenantId!, {
      operation, date: new Date(), originUf: est.state, destUf: cust.state ?? (model === '65' ? est.state : null), regime: est.company.taxRegime, recipientKind: null,
      // mesma condição que a nota usa: outro estado + destinatário sem inscrição estadual (não contribuinte, indIEDest 9)
      nonContributorInterstate: model === '55' && operation === 'SALE' && !!est.state && !!cust.state && est.state !== cust.state.toUpperCase() && !contributorIe(cust.stateRegistration),
      // NFC-e não leva IPI: a regra com IPI vale só para a NF-e
      noIpi: model === '65',
      // consumidor final: o ICMS incide sobre o valor com IPI (IPI incluso no preço)
      finalConsumer: cust.kind === 'PF' || model === '65' || !contributorIe(cust.stateRegistration),
      items: doc.items.map((i) => ({ key: String(i.line), ncm: i.ncm, productOrigin: i.product?.taxOrigin ?? null, value: Number(i.totalValue) })),
    }, est.company.id);
    for (const p of out.pendencies) add('BLOCKING', `TAX_${p.code}`, p.itemKey ? `Item ${p.itemKey}: ${p.message}` : p.message);
    for (const r of out.items) {
      const line = Number(r.key);
      const it = doc.items.find((x) => x.line === line)!;
      await tx.fiscalDocumentItem.update({ where: { id: it.id }, data: { ...(doc.purpose === 'RETURN_SALE' ? {} : { cfop: r.cfop }), declaredTax: JSON.parse(JSON.stringify(r)) as Prisma.InputJsonValue } });
    }
    // Pendências que só o provedor conhece (ex.: tributos que o conector ainda não envia).
    if (this.provider.isConfigured(pc) && this.provider.validate) {
      const items = await tx.fiscalDocumentItem.findMany({ where: { documentId: docId, tenantId: ctx.tenantId! }, orderBy: { line: 'asc' } });
      const built = this.buildDocument({ ...doc, items: items.map((i) => ({ ...i, product: doc.items.find((x) => x.line === i.line)?.product ?? null })) }, est, cust, model, env, await this.intermediaryOf(tx, ctx.tenantId!, doc.salesOrder));
      for (const v of await this.provider.validate(built, pc)) add(v.severity ?? 'BLOCKING', v.code, v.message);
    }
    const calc = await tx.taxCalculation.create({
      data: {
        tenantId: ctx.tenantId!, operation, engineVersion: ENGINE_VERSION, inputs: { documentId: docId, salesOrderId: doc.salesOrderId, originUf: est.state, destUf: cust.state ?? (model === '65' ? est.state : null), regime: est.company.taxRegime } as Prisma.InputJsonValue,
        outputs: JSON.parse(JSON.stringify(out)) as Prisma.InputJsonValue, ruleVersionIds: out.rulesUsed.map((r) => r.versionId), pendencies: out.pendencies as unknown as Prisma.InputJsonValue, createdById: ctx.userId,
      },
    });
    const blocking = issues.filter((i) => i.severity === 'BLOCKING').length;
    // Rejeição anterior continua visível até a revalidação limpar os impeditivos.
    const status = blocking ? 'PENDING_VALIDATION' : 'READY_TO_TRANSMIT';
    await tx.fiscalDocument.update({ where: { id: docId }, data: { status, issues: issues as unknown as Prisma.InputJsonValue, calculationId: calc.id } });
    return { status, issues, blocking };
  }

  // ───────────── transmissão (máquina de estados) ─────────────

  /**
   * Nunca "autoriza" por conta própria. Sequência: (1) reserva número + chave e marca TRANSMITTING (transação curta);
   * (2) chama o provedor SEM transação aberta; (3) grava o resultado. Timeout ⇒ PENDING_CONSULT: proibido retransmitir,
   * só consultar pela chave — evita emissão duplicada.
   */
  async transmit(ctx: AuthContext, id: string) {
    await this.warmCities(ctx, { docId: id });
    const prep = await this.prisma.withContext(ctx, async (tx) => {
      const ref = await tx.fiscalDocument.findFirst({ where: { id, tenantId: ctx.tenantId! }, select: { salesOrderId: true } });
      if (ref?.salesOrderId) await lockOrdersForFiscal(tx, ctx.tenantId!, [ref.salesOrderId]);
      const doc = await this.lock(tx, ctx, id);
      const est = await tx.establishment.findFirstOrThrow({ where: { id: doc.establishmentId!, tenantId: ctx.tenantId! }, include: { company: true } });
      const cfg = await tx.fiscalConfiguration.findFirstOrThrow({ where: { tenantId: ctx.tenantId!, establishmentId: est.id } });
      const model = doc.model as FiscalModel;
      const env = cfg.environment as FiscalEnvironment;
      const pc = await this.pctx.resolve(tx, ctx.tenantId!, est.id, model, env);
      if (!this.provider.isConfigured(pc)) {
        throw new HttpException({ message: 'Nenhum provedor de transmissão configurado para este estabelecimento: o documento não foi enviado e nenhum número foi consumido.', code: 'NOT_CONFIGURED' }, HttpStatus.FAILED_DEPENDENCY);
      }
      if (doc.status === 'PENDING_CONSULT') throw new ConflictException('A resposta da transmissão anterior é desconhecida: use "Consultar situação" antes de qualquer reenvio (reenviar poderia duplicar a nota).');
      if (doc.status === 'TRANSMITTING') throw new ConflictException('Transmissão em andamento.');
      if (doc.status === 'AUTHORIZED') throw new ConflictException('Documento já autorizado.');
      if (!['READY_TO_TRANSMIT', 'COMMUNICATION_FAILURE'].includes(doc.status)) throw new ConflictException(`Documento "${doc.status}" não pode ser transmitido: ${doc.status === 'REJECTED' ? 'corrija e revalide primeiro' : 'resolva as pendências'}.`);
      if (doc.status === 'READY_TO_TRANSMIT') {
        // entre preparar e transmitir, outro sistema pode ter emitido a nota desta venda
        const sale = doc.salesOrderId && doc.purpose === 'NORMAL' ? await tx.salesOrder.findFirst({ where: { id: doc.salesOrderId, tenantId: ctx.tenantId!, channel: 'MARKETPLACE' }, select: { id: true, customerId: true } }) : null;
        if (sale) await this.assertMarketplaceInvoice(tx, ctx.tenantId!, sale);
        const fresh = await this.evaluate(tx, ctx, id); // última checagem antes de consumir numeração
        if (fresh.blocking) throw new ConflictException({ message: 'O documento deixou de estar apto para transmissão.', issues: fresh.issues });
      }
      const numbering = this.numberingOf(pc);
      let { number, accessKey, series } = doc;
      let issuedAtReserved: Date | null = null;
      if (numbering === 'SYSTEM') {
        if (!number || !accessKey) {
          // Numeração atômica e nunca reutilizada.
          const rows = await tx.$queryRaw<{ last: number }[]>`
            INSERT INTO fiscal_series (tenant_id, establishment_id, model, series, environment, last) VALUES (${ctx.tenantId}::uuid, ${est.id}::uuid, ${model}, ${cfg.nfeSeries}, ${cfg.environment}, 1)
            ON CONFLICT (tenant_id, establishment_id, model, series, environment) DO UPDATE SET last = fiscal_series.last + 1 RETURNING last`;
          number = rows[0].last;
          series = cfg.nfeSeries;
          const at = doc.issuedAt ?? new Date();
          accessKey = buildChave({ uf: est.state!, issuedAt: at, cnpj: onlyDigits(est.cnpj!), model, series, number });
          issuedAtReserved = at;
        }
      }
      // Com numeração do provedor a referência é o id do documento: reenviar com ela nunca cria uma segunda nota.
      // Com provedor que numera: NFC-e aceita no máximo ~5 min de diferença, então a data é a de cada tentativa. Com numeração nossa, a data fica
      // atrelada à chave reservada (o AAMM da chave tem de bater com dhEmi).
      const issuedAt = numbering === 'PROVIDER' ? new Date() : (issuedAtReserved ?? doc.issuedAt ?? new Date());
      await tx.fiscalDocument.update({ where: { id }, data: { status: 'TRANSMITTING', number, series, accessKey, issuedAt, environment: cfg.environment } });
      await this.audit.record(tx, ctx, { action: 'fiscal.transmit_started', entity: 'fiscal_document', entityId: id, metadata: { model, numbering, number, series, accessKey, environment: cfg.environment } });
      let document: OutgoingDocument | undefined;
      if (numbering === 'PROVIDER' || this.provider.needsDocumentFor?.(pc)) {
        const items = await tx.fiscalDocumentItem.findMany({ where: { documentId: id, tenantId: ctx.tenantId! }, orderBy: { line: 'asc' } });
        const full = await tx.fiscalDocument.findFirstOrThrow({ where: { id, tenantId: ctx.tenantId! }, include: { salesOrder: { include: { customer: true } } } });
        const products = await tx.product.findMany({ where: { tenantId: ctx.tenantId!, id: { in: items.map((i) => i.productId!).filter(Boolean) } } });
        document = this.buildDocument({ ...full, items: items.map((i) => ({ ...i, product: products.find((p) => p.id === i.productId) ?? null })) }, est, full.salesOrder!.customer, model, env, await this.intermediaryOf(tx, ctx.tenantId!, full.salesOrder));
      }
      return { accessKey: accessKey ?? '', environment: env, pc, document, numbering };
    });

    let result;
    try {
      result = await this.provider.transmit({ accessKey: prep.accessKey, environment: prep.environment, documentId: id, document: prep.document }, prep.pc);
    } catch {
      result = { kind: 'TIMEOUT' as const }; // exceção após o envio é tratada como resposta desconhecida (conservador)
    }
    return this.apply(ctx, id, prep.accessKey, result, prep.pc);
  }

  private async assertMarketplaceInvoice(tx: Tx, tenantId: string, order: { id: string; customerId: string }) {
    const ext = await tx.externalOrder.findFirst({ where: { tenantId, salesOrderId: order.id }, orderBy: { updatedAt: 'desc' }, select: { payload: true, orderNumber: true, marketplace: true } });
    const shared = await tx.externalEntityMapping.findFirst({ where: { tenantId, entityType: 'BUYER', internalId: order.customerId, externalId: { startsWith: SHARED_BUYER_PREFIX } }, select: { id: true } });
    const why = marketplaceInvoiceBlock({ payload: ext?.payload, sharedBuyer: !!shared, orderNumber: ext?.orderNumber, marketplace: ext?.marketplace });
    if (why) throw new ConflictException(why);
  }

  private async intermediaryOf(tx: Tx, tenantId: string, order: { channel: string; externalSource: string | null } | null): Promise<Intermediary | undefined> {
    if (order?.channel !== 'MARKETPLACE' || !order.externalSource) return undefined;
    return (await marketplaceFiscal(tx, tenantId)).intermediaries[order.externalSource];
  }

  /** Monta o documento neutro (a partir do que o motor tributário gravou nos itens) que o provedor converte para o formato dele. */
  private buildDocument(
    doc: { id: string; number?: number | null; series?: number | null; accessKey?: string | null; salesOrder: { channel: string; notes: string | null; number: number } | null; issuedAt: Date | null; totalProducts: Prisma.Decimal | null; totalFreight: Prisma.Decimal | null; totalInvoice: Prisma.Decimal | null; providerState: Prisma.JsonValue;
           items: { line: number; supplierCode: string | null; description: string; ncm: string | null; cfop: string | null; unit: string | null; quantity: Prisma.Decimal; unitValue: Prisma.Decimal; totalValue: Prisma.Decimal; declaredTax: Prisma.JsonValue; product: ({ taxOrigin: number | null; cest: string | null } & Parameters<typeof stRetainedFor>[0]) | null }[] },
    est: Prisma.EstablishmentGetPayload<{ include: { company: true } }>,
    cust: Prisma.CustomerGetPayload<object>, model: FiscalModel, environment: FiscalEnvironment, intermediary?: Intermediary,
  ): OutgoingDocument {
    const channel = doc.salesOrder?.channel ?? 'DIRECT';
    const taxesOf = (i: (typeof doc.items)[number]) => ((i.declaredTax as { taxes?: Record<string, { cst?: string; csosn?: string; classCode?: string; amount?: number; base?: number; ratePct?: number }> } | null)?.taxes ?? {});
    const taxOf = (i: (typeof doc.items)[number], code: string) => taxesOf(i)[code];
    const det = (i: (typeof doc.items)[number], code: string) => ({ base: taxOf(i, code)?.base ?? 0, rate: taxOf(i, code)?.ratePct ?? 0, amount: taxOf(i, code)?.amount ?? 0 });
    const state = (doc.providerState ?? {}) as { paymentMethod?: string; returnOfKey?: string };
    const total = Number(doc.totalInvoice ?? 0);
    const regime = est.company.taxRegime === 'MEI' ? 4 : est.company.taxRegime === 'SIMPLES_NACIONAL' ? 1 : 3;
    const cDoc = (cust.document ?? '').replace(/\D/g, '');
    return {
      ref: doc.id, number: doc.number ?? undefined, series: doc.series ?? undefined, accessKey: doc.accessKey ?? undefined, model, environment, issuedAt: doc.issuedAt ?? new Date(),
      // NFC-e: "entrega a domicílio" (a SEFAZ exige o endereço do cliente no XML) só quando o cliente tem endereço cadastrado; consumidor sem endereço = venda presencial.
      presence: model === '65' ? (channel === 'STORE' || !(cust.street && cust.city && cust.state) ? 'COUNTER' : 'DELIVERY') : channel === 'STORE' ? 'COUNTER' : channel === 'WEB' || channel === 'MARKETPLACE' ? 'INTERNET' : channel === 'PHONE' ? 'PHONE' : 'OTHER',
      marketplace: channel === 'MARKETPLACE', intermediary,
      destination: est.state && cust.state && est.state !== cust.state.toUpperCase() ? 2 : 1,
      finalConsumer: cust.kind === 'PF' || model === '65' || !contributorIe(cust.stateRegistration),
      emitter: { cnpj: onlyDigits(est.cnpj ?? ''), name: est.company.legalName, tradeName: est.company.tradeName, street: est.street ?? '', number: est.number ?? 'SN', district: est.district ?? '', city: est.city ?? '', cMun: est.ibgeCode ?? this.ibge.lookup(est.city, est.state), uf: est.state ?? '', zip: onlyDigits(est.zipCode ?? ''), ie: est.stateRegistration ?? '', regime: regime as 1 | 3 | 4, cnae: est.cnae ? onlyDigits(est.cnae) : null },
      recipient: cDoc || cust.name ? {
        document: cDoc || null, name: cust.name, ie: contributorIe(cust.stateRegistration), ieIndicator: contributorIe(cust.stateRegistration) ? 1 : 9,
        street: cust.street, number: cust.number ?? 'SN', district: cust.district, city: cust.city, cMun: cust.ibgeCode ?? this.ibge.lookup(cust.city, cust.state), uf: cust.state?.toUpperCase() ?? null, zip: onlyDigits(cust.zipCode ?? '') || null, phone: onlyDigits(cust.phone ?? '') || null, email: cust.email,
      } : null,
      items: doc.items.map((i) => ({
        line: i.line, sku: i.supplierCode ?? String(i.line), description: i.description, ncm: i.ncm ?? '', cfop: i.cfop ?? '', unit: i.unit ?? 'UN', quantity: Number(i.quantity), unitValue: Number(i.unitValue), total: Number(i.totalValue),
        origin: i.product?.taxOrigin ?? null,
        cest: isIcmsStCode(taxOf(i, 'ICMS')?.csosn ?? taxOf(i, 'ICMS')?.cst) ? i.product?.cest ?? null : null,
        stRetained: isIcmsStCode(taxOf(i, 'ICMS')?.csosn ?? taxOf(i, 'ICMS')?.cst) ? stRetainedFor(i.product, Number(i.quantity)) : null,
        icmsCode: taxOf(i, 'ICMS')?.csosn ?? taxOf(i, 'ICMS')?.cst ?? null, pisCst: taxOf(i, 'PIS')?.cst ?? null, cofinsCst: taxOf(i, 'COFINS')?.cst ?? null,
        taxAmounts: { icms: taxOf(i, 'ICMS')?.amount ?? 0, pis: taxOf(i, 'PIS')?.amount ?? 0, cofins: taxOf(i, 'COFINS')?.amount ?? 0 },
        tax: { icms: det(i, 'ICMS'), pis: det(i, 'PIS'), cofins: det(i, 'COFINS') },
        difal: (i.declaredTax as { difal?: OutgoingDocument['items'][number]['difal'] } | null)?.difal,
        taxes: Object.fromEntries(Object.entries(taxesOf(i)).map(([code, t]) => [code, { ...t, base: t.base ?? 0, ratePct: t.ratePct ?? 0, amount: t.amount ?? 0 }])),
      })),
      totals: { products: Number(doc.totalProducts ?? 0), freight: Number(doc.totalFreight ?? 0), total },
      payments: state.paymentMethod ? [{ method: state.paymentMethod, amount: total }] : [],
      additionalInfo: state.returnOfKey ? `Devolucao de venda referente a NF-e ${state.returnOfKey}${doc.salesOrder ? ` (pedido ${doc.salesOrder.number})` : ''}` : doc.salesOrder ? `Pedido ${doc.salesOrder.number}` : null,
      ...(state.returnOfKey ? { returnOf: [state.returnOfKey] } : {}),
    };
  }

  async consult(ctx: AuthContext, id: string) {
    const doc = await this.prisma.withContext(ctx, async (tx) => {
      const d = await this.lock(tx, ctx, id);
      const stale = d.status === 'TRANSMITTING' && Date.now() - d.updatedAt.getTime() > 2 * 60_000;
      if (!(['PENDING_CONSULT', 'COMMUNICATION_FAILURE'].includes(d.status) || stale)) throw new ConflictException('Não há transmissão pendente de consulta para este documento.');
      const pc = await this.pctx.resolve(tx, ctx.tenantId!, d.establishmentId!, d.model as FiscalModel, ((d.environment as FiscalEnvironment) ?? 'HOMOLOGACAO'));
      if (this.numberingOf(pc) === 'SYSTEM' && !d.accessKey) throw new ConflictException('Não há transmissão pendente de consulta para este documento.');
      return Object.assign(d, { pc });
    });
    const key = this.numberingOf(doc.pc) === 'PROVIDER' ? doc.id : doc.accessKey!;
    const r = await this.provider.consult(key, (doc.environment as FiscalEnvironment) ?? 'HOMOLOGACAO', doc.pc);
    return this.prisma.withContext(ctx, async (tx) => {
      await this.lock(tx, ctx, id);
      let status = doc.status;
      const data: Prisma.FiscalDocumentUpdateInput = {};
      if (r.kind === 'AUTHORIZED') {
        status = 'AUTHORIZED'; data.authProtocol = r.protocol; data.authStatusCode = r.statusCode; data.authenticity = 'VERIFIED';
        if (r.remote) await this.storeRemote(tx, ctx, id, doc.pc, r.remote, data);
        if (r.protXml) {
          const signed = await tx.fiscalXmlFile.findFirst({ where: { tenantId: ctx.tenantId!, documentId: id, kind: 'SIGNED' }, orderBy: { createdAt: 'desc' } });
          if (signed && !(await tx.fiscalXmlFile.findFirst({ where: { tenantId: ctx.tenantId!, documentId: id, kind: 'AUTHORIZED' }, select: { id: true } }))) {
            const proc = nfeProc(signed.content, r.protXml);
            await tx.fiscalXmlFile.create({ data: { tenantId: ctx.tenantId!, documentId: id, kind: 'AUTHORIZED', sha256: (await import('node:crypto')).createHash('sha256').update(proc).digest('hex'), content: proc, source: 'sefaz-consulta', createdById: ctx.userId } });
          }
        }
      }
      else if (r.kind === 'CANCELLED') { status = 'CANCELLED'; data.authStatusCode = r.statusCode ?? null; }
      else if (r.kind === 'REJECTED') { status = 'REJECTED'; data.authStatusCode = r.statusCode; data.issues = [{ severity: 'BLOCKING', code: 'SEFAZ_REJECTION', message: `Rejeição ${r.statusCode}: ${r.reason}` }]; }
      else if (r.kind === 'NOT_FOUND') status = 'READY_TO_TRANSMIT'; // a chave não existe no provedor: reenvio seguro com a MESMA numeração
      await tx.fiscalDocument.update({ where: { id }, data: { ...data, status } });
      await this.audit.record(tx, ctx, { action: 'fiscal.consulted', entity: 'fiscal_document', entityId: id, metadata: { result: r.kind, status } });
      const noticeQueued = status === 'AUTHORIZED' && doc.status !== 'AUTHORIZED' ? await this.notifications.onInvoiceAuthorized(tx, ctx.tenantId!, id) : false;
      return { id, status, result: r.kind, noticeQueued };
    }).then(({ noticeQueued, ...v }) => { this.kickNotices(ctx.tenantId, noticeQueued); return v; });
  }

  private async storeSigned(tx: Tx, ctx: AuthContext, id: string, xml: string) {
    const sha = (await import('node:crypto')).createHash('sha256').update(xml).digest('hex');
    if (await tx.fiscalXmlFile.findFirst({ where: { tenantId: ctx.tenantId!, documentId: id, kind: 'SIGNED', sha256: sha }, select: { id: true } })) return; // uma versão por conteúdo: ao renumerar, o XML novo também é guardado
    await tx.fiscalXmlFile.create({ data: { tenantId: ctx.tenantId!, documentId: id, kind: 'SIGNED', sha256: (await import('node:crypto')).createHash('sha256').update(xml).digest('hex'), content: xml, source: 'assinado antes do envio', createdById: ctx.userId } });
  }

  /** Guarda numeração/chave e os caminhos de XML/DANFE devolvidos pelo provedor; o XML autorizado é copiado para o nosso arquivo (guarda legal). */
  private async storeRemote(tx: Tx, ctx: AuthContext, id: string, pc: ProviderCtx, remote: RemoteDoc, data: Prisma.FiscalDocumentUpdateInput) {
    if (remote.accessKey) data.accessKey = remote.accessKey;
    if (remote.number !== undefined && Number.isFinite(remote.number)) data.number = remote.number;
    if (remote.series !== undefined && Number.isFinite(remote.series)) data.series = remote.series;
    const prev = ((await tx.fiscalDocument.findFirstOrThrow({ where: { id, tenantId: ctx.tenantId! }, select: { providerState: true } })).providerState ?? {}) as Record<string, unknown>;
    data.providerState = { ...prev, xmlPath: remote.xmlPath ?? null, danfePath: remote.danfePath ?? null, qrCodeUrl: remote.qrCodeUrl ?? null, consultUrl: remote.consultUrl ?? null } as Prisma.InputJsonValue;
    if (remote.xmlPath && this.provider.download && !(await tx.fiscalXmlFile.findFirst({ where: { tenantId: ctx.tenantId!, documentId: id, kind: 'AUTHORIZED' }, select: { id: true } }))) {
      try {
        const f = await this.provider.download(remote.xmlPath, pc);
        const xml = f.content.toString('utf8');
        if (xml.trimStart().startsWith('<')) {
          await tx.fiscalXmlFile.create({ data: { tenantId: ctx.tenantId!, documentId: id, kind: 'AUTHORIZED', sha256: (await import('node:crypto')).createHash('sha256').update(xml).digest('hex'), content: xml, source: 'provider', createdById: ctx.userId } });
        }
      } catch { /* a nota está autorizada mesmo assim; o XML pode ser baixado depois pelo link guardado */ }
    }
  }

  private apply(ctx: AuthContext, id: string, accessKey: string, r: Awaited<ReturnType<FiscalProvider['transmit']>>, pc: ProviderCtx) {
    return this.prisma.withContext(ctx, async (tx) => {
      const data: Prisma.FiscalDocumentUpdateInput = {};
      let status: string;
      if ('signedXml' in r && r.signedXml) await this.storeSigned(tx, ctx, id, r.signedXml);
      switch (r.kind) {
        case 'AUTHORIZED':
          status = 'AUTHORIZED'; data.authProtocol = r.protocol; data.authStatusCode = r.statusCode; data.authenticity = 'VERIFIED';
          if (r.remote) await this.storeRemote(tx, ctx, id, pc, r.remote, data);
          if (r.xml) await tx.fiscalXmlFile.create({ data: { tenantId: ctx.tenantId!, documentId: id, kind: 'AUTHORIZED', sha256: (await import('node:crypto')).createHash('sha256').update(r.xml).digest('hex'), content: r.xml, createdById: ctx.userId } });
          break;
        case 'REJECTED': {
          status = 'REJECTED'; data.authStatusCode = r.statusCode; data.issues = [{ severity: 'BLOCKING', code: 'SEFAZ_REJECTION', message: `Rejeição ${r.statusCode}: ${r.reason}` }];
          // 539 = "Duplicidade de NF-e, com diferença na chave": o número JÁ pertence a outra nota autorizada desta empresa (emitida por outro sistema).
          // A nota nunca foi autorizada, então é seguro descartar o número: ao conferir e transmitir de novo, o sistema pega o próximo.
          if (r.statusCode === '539' && this.numberingOf(pc) === 'SYSTEM') {
            data.number = null; data.accessKey = null; data.issuedAt = null;
            data.issues = [{ severity: 'BLOCKING', code: 'SEFAZ_NUMBER_IN_USE', message: `Rejeição 539: este número já foi usado por outra NF-e desta empresa (provavelmente emitida em outro sistema). O sistema vai usar o próximo número ao transmitir de novo. Se isso se repetir, informe o próximo número correto em Fiscal → Parâmetros fiscais → Numeração. Detalhe da SEFAZ: ${r.reason}` }];
          }
          break;
        }
        case 'TIMEOUT':
          status = 'PENDING_CONSULT';
          break;
        default:
          status = 'COMMUNICATION_FAILURE'; data.providerState = { lastError: r.reason };
      }
      await tx.fiscalDocument.update({ where: { id }, data: { ...data, status } });
      await this.audit.record(tx, ctx, { action: 'fiscal.transmit_result', entity: 'fiscal_document', entityId: id, metadata: { accessKey, result: r.kind, status } });
      const noticeQueued = status === 'AUTHORIZED' ? await this.notifications.onInvoiceAuthorized(tx, ctx.tenantId!, id) : false;
      return { id, status, accessKey, noticeQueued };
    }).then(({ noticeQueued, ...v }) => { this.kickNotices(ctx.tenantId, noticeQueued); return v; });
  }

  /** Inutiliza uma faixa de numeração não usada (emissão direta). Fica registrada com o protocolo; só se a SEFAZ confirmar. */
  async inutilize(ctx: AuthContext, dto: { establishmentId: string; model: FiscalModel; series: number; from: number; to: number; reason: string }) {
    const setup = await this.prisma.withContext(ctx, async (tx) => {
      const est = await tx.establishment.findFirst({ where: { id: dto.establishmentId, tenantId: ctx.tenantId! } });
      if (!est) throw new NotFoundException('Estabelecimento não encontrado.');
      const cfg = await tx.fiscalConfiguration.findFirst({ where: { tenantId: ctx.tenantId!, establishmentId: est.id } });
      const pc = await this.pctx.resolve(tx, ctx.tenantId!, est.id, dto.model, ((cfg?.environment as FiscalEnvironment) ?? 'HOMOLOGACAO'));
      if (!this.provider.inutilize || !this.provider.isConfigured(pc)) throw new HttpException({ message: 'O provedor fiscal configurado não oferece inutilização de numeração.', code: 'NOT_SUPPORTED' }, HttpStatus.FAILED_DEPENDENCY);
      // Não inutiliza número que já virou nota (nem a faixa que o sistema já consumiu além do último reservado).
      const used = await tx.fiscalDocument.count({ where: { tenantId: ctx.tenantId!, establishmentId: est.id, model: dto.model, series: dto.series, number: { gte: dto.from, lte: dto.to }, NOT: { status: 'CANCELLED' } } });
      if (used) throw new ConflictException('Há nota(s) emitida(s) ou em andamento nessa faixa: só numeração sem nota pode ser inutilizada.');
      return { pc, cnpj: onlyDigits(est.cnpj ?? '') };
    });
    const r = await this.provider.inutilize!({ model: dto.model, series: dto.series, from: dto.from, to: dto.to, reason: dto.reason.trim(), cnpj: setup.cnpj }, setup.pc);
    if (r.kind !== 'OK') throw new ConflictException(r.kind === 'REJECTED' ? `Inutilização recusada (${r.statusCode}): ${r.reason}` : r.reason);
    return this.prisma.withContext(ctx, async (tx) => {
      const row = await tx.fiscalVoid.create({ data: { tenantId: ctx.tenantId!, establishmentId: dto.establishmentId, model: dto.model, series: dto.series, fromNumber: dto.from, toNumber: dto.to, environment: setup.pc.environment, reason: dto.reason.trim(), protocol: r.protocol, statusCode: r.statusCode, createdById: ctx.userId } });
      await this.audit.record(tx, ctx, { action: 'fiscal.numbering_voided', entity: 'fiscal_void', entityId: row.id, metadata: { model: dto.model, series: dto.series, from: dto.from, to: dto.to, protocol: r.protocol } });
      return row;
    });
  }

  voids(ctx: AuthContext) {
    return this.prisma.withContext(ctx, (tx) => tx.fiscalVoid.findMany({ where: { tenantId: ctx.tenantId! }, orderBy: { createdAt: 'desc' }, take: 100 }));
  }

  /** Cancela uma nota autorizada no provedor/SEFAZ (prazo e regras são do provedor/estado). A nota some da fila de faturamento do pedido. */
  async cancel(ctx: AuthContext, id: string, reason: string) {
    const ref = await this.prisma.withContext(ctx, async (tx) => {
      const d = await this.lock(tx, ctx, id);
      if (d.status !== 'AUTHORIZED') throw new ConflictException('Só é possível cancelar uma nota autorizada.');
      const ext = externalOrigin(d.providerState);
      if (ext) throw new ConflictException(`Esta NF-e foi emitida ${externalLabel(ext)}: o cancelamento é feito lá, e a situação aqui muda sozinha na próxima leitura do pedido.`);
      const pc = await this.pctx.resolve(tx, ctx.tenantId!, d.establishmentId!, d.model as FiscalModel, (d.environment as FiscalEnvironment) ?? 'HOMOLOGACAO');
      if (!this.provider.cancel || !this.provider.isConfigured(pc)) {
        throw new HttpException({ message: 'O provedor configurado não permite cancelar por aqui: faça o cancelamento no provedor/SEFAZ.', code: 'NOT_SUPPORTED' }, HttpStatus.FAILED_DEPENDENCY);
      }
      return { id: d.id, pc, accessKey: d.accessKey, protocol: d.authProtocol };
    });
    let r = await this.provider.cancel!(ref.id, reason.trim(), ref.pc, { accessKey: ref.accessKey, protocol: ref.protocol });
    if (r.kind === 'UNAVAILABLE' || (r.kind === 'REJECTED' && r.statusCode === '573')) {
      const key = this.numberingOf(ref.pc) === 'PROVIDER' ? ref.id : ref.accessKey;
      const situation = key ? await this.provider.consult(key, ref.pc.environment, ref.pc).catch(() => null) : null;
      if (situation?.kind === 'CANCELLED') r = { kind: 'CANCELLED', statusCode: situation.statusCode ?? 'CANCELLED' };
    }
    return this.prisma.withContext(ctx, async (tx) => {
      await this.lock(tx, ctx, id);
      if (r.kind === 'CANCELLED') {
        const prev = ((await tx.fiscalDocument.findFirstOrThrow({ where: { id, tenantId: ctx.tenantId! }, select: { providerState: true } })).providerState ?? {}) as Record<string, unknown>;
        await tx.fiscalDocument.update({ where: { id }, data: { status: 'CANCELLED', authStatusCode: r.statusCode, providerState: { ...prev, cancelReason: reason.trim(), cancelXmlPath: r.xmlPath ?? null } as Prisma.InputJsonValue } });
        await this.audit.record(tx, ctx, { action: 'fiscal.cancelled', entity: 'fiscal_document', entityId: id, metadata: { reason: reason.trim(), statusCode: r.statusCode } });
        return { id, status: 'CANCELLED' as const };
      }
      await this.audit.record(tx, ctx, { action: 'fiscal.cancel_failed', entity: 'fiscal_document', entityId: id, metadata: { result: r.kind } });
      throw new ConflictException(r.kind === 'REJECTED' ? `Cancelamento recusado (${r.statusCode}): ${r.reason}` : r.reason);
    });
  }

  /** Carta de correção (CC-e, evento 110110) de uma NF-e autorizada. Cada carta tem número de sequência (1 a 20); a mais recente prevalece. */
  async correct(ctx: AuthContext, id: string, text: string) {
    const clean = text.trim();
    if (clean.length < 15 || clean.length > 1000) throw new BadRequestException('A correção precisa ter de 15 a 1000 caracteres.');
    const ref = await this.prisma.withContext(ctx, async (tx) => {
      const d = await this.lock(tx, ctx, id);
      if (d.model !== '55') throw new ConflictException('Carta de correção só existe para NF-e (modelo 55); NFC-e não aceita.');
      if (d.status !== 'AUTHORIZED') throw new ConflictException('Só é possível corrigir uma nota autorizada.');
      const ext = externalOrigin(d.providerState);
      if (ext) throw new ConflictException(`Esta NF-e foi emitida ${externalLabel(ext)}: a carta de correção é feita lá.`);
      if (!d.accessKey) throw new ConflictException('Nota sem chave de acesso.');
      const pc = await this.pctx.resolve(tx, ctx.tenantId!, d.establishmentId!, d.model as FiscalModel, (d.environment as FiscalEnvironment) ?? 'HOMOLOGACAO');
      if (!this.provider.sendEvent || !this.provider.isConfigured(pc)) throw new HttpException({ message: 'O provedor configurado não envia carta de correção por aqui.', code: 'NOT_SUPPORTED' }, HttpStatus.FAILED_DEPENDENCY);
      const last = await tx.fiscalEvent.aggregate({ where: { tenantId: ctx.tenantId!, documentId: id, tpEvento: '110110' }, _max: { seq: true } });
      const seq = (last._max.seq ?? 0) + 1;
      if (seq > 20) throw new ConflictException('Limite de 20 cartas de correção por nota atingido.');
      return { pc, accessKey: d.accessKey, seq, cnpj: onlyDigits(d.emitterDoc ?? d.accessKey.slice(6, 20)) };
    });
    const r = await this.provider.sendEvent!({ kind: 'CCE', ref: id, accessKey: ref.accessKey, seq: ref.seq, text: clean, cnpj: ref.cnpj }, ref.pc);
    return this.prisma.withContext(ctx, async (tx) => {
      await this.lock(tx, ctx, id);
      const ok = r.kind === 'REGISTERED';
      const ev = await tx.fiscalEvent.create({ data: { tenantId: ctx.tenantId!, documentId: id, kind: 'CCE', tpEvento: '110110', seq: ref.seq, text: clean, status: ok ? 'REGISTERED' : 'REJECTED', statusCode: r.kind === 'UNAVAILABLE' ? null : r.statusCode, protocol: ok ? r.protocol : null, message: ok ? null : r.reason, createdById: ctx.userId } });
      await this.audit.record(tx, ctx, { action: ok ? 'fiscal.cce_registered' : 'fiscal.cce_failed', entity: 'fiscal_document', entityId: id, metadata: { seq: ref.seq, result: r.kind, statusCode: r.kind === 'UNAVAILABLE' ? null : r.statusCode } });
      if (r.kind === 'REGISTERED') return { id: ev.id, seq: ref.seq, protocol: r.protocol, statusCode: r.statusCode };
      throw new ConflictException(r.kind === 'REJECTED' ? `Carta de correção recusada (${r.statusCode}): ${r.reason}` : r.reason);
    });
  }

  events(ctx: AuthContext, id: string) {
    return this.prisma.withContext(ctx, async (tx) => {
      if (!(await tx.fiscalDocument.findFirst({ where: { id, tenantId: ctx.tenantId! }, select: { id: true } }))) throw new NotFoundException('Documento não encontrado.');
      return tx.fiscalEvent.findMany({ where: { tenantId: ctx.tenantId!, documentId: id }, orderBy: { createdAt: 'desc' }, select: { id: true, kind: true, tpEvento: true, seq: true, text: true, status: true, statusCode: true, protocol: true, message: true, createdAt: true } });
    });
  }

  // ───────────── nota emitida fora do ERP ─────────────

  /**
   * Confere na SEFAZ, com o certificado da empresa, a NF-e que o hub informou: autorizada (guarda o protocolo), cancelada ou desconhecida.
   * Só com emissão direta na SEFAZ (a consulta é pela chave; provedores consultam pela referência deles).
   */
  async verifyExternal(ctx: AuthContext, id: string) {
    const doc = await this.prisma.withContext(ctx, async (tx) => {
      const d = await this.lock(tx, ctx, id);
      if (!externalOrigin(d.providerState)) throw new ConflictException('Esta nota foi emitida pelo ERP: use "Consultar situação".');
      if (!d.accessKey || !d.establishmentId) throw new ConflictException('Nota sem chave de acesso ou sem estabelecimento.');
      const pc = await this.pctx.resolve(tx, ctx.tenantId!, d.establishmentId, d.model as FiscalModel, (d.environment as FiscalEnvironment) ?? 'PRODUCAO');
      if (!this.provider.isConfigured(pc) || this.numberingOf(pc) !== 'SYSTEM') {
        throw new HttpException({ message: 'Para conferir na SEFAZ, configure a emissão direta com o certificado digital do estabelecimento (Fiscal → Configuração).', code: 'NOT_SUPPORTED' }, HttpStatus.FAILED_DEPENDENCY);
      }
      return Object.assign(d, { pc });
    });
    const r = await this.provider.consult(doc.accessKey!, (doc.environment as FiscalEnvironment) ?? 'PRODUCAO', doc.pc);
    return this.prisma.withContext(ctx, async (tx) => {
      const d = await this.lock(tx, ctx, id);
      const state = (d.providerState ?? {}) as Record<string, unknown>;
      const data: Prisma.FiscalDocumentUpdateInput = {};
      let message: string;
      if (r.kind === 'AUTHORIZED') {
        Object.assign(data, { status: 'AUTHORIZED', authProtocol: r.protocol, authStatusCode: r.statusCode, authenticity: 'VERIFIED', providerState: { ...state, protXml: r.protXml ?? state.protXml ?? null, verifiedAt: new Date().toISOString() } });
        message = `Autorizada na SEFAZ (protocolo ${r.protocol}).`;
      } else if (r.kind === 'CANCELLED') {
        Object.assign(data, { status: 'CANCELLED', authStatusCode: r.statusCode ?? null, authenticity: 'VERIFIED', providerState: { ...state, verifiedAt: new Date().toISOString() } });
        message = 'A SEFAZ informa que esta nota foi cancelada.';
      } else if (r.kind === 'NOT_FOUND' || r.kind === 'REJECTED') {
        data.issues = [{ severity: 'WARNING', code: 'SEFAZ_UNKNOWN_KEY', message: 'A SEFAZ não encontrou esta chave: confira a nota no emissor.' }] as unknown as Prisma.InputJsonValue;
        message = 'A SEFAZ não encontrou esta chave de acesso.';
      } else {
        throw new HttpException({ message: 'A SEFAZ não respondeu. Tente de novo em alguns minutos.', code: 'UNAVAILABLE' }, HttpStatus.SERVICE_UNAVAILABLE);
      }
      await tx.fiscalDocument.update({ where: { id }, data });
      await this.audit.record(tx, ctx, { action: 'fiscal.external_verified', entity: 'fiscal_document', entityId: id, metadata: { result: r.kind } });
      return { id, result: r.kind, status: (data.status as string | undefined) ?? d.status, message };
    });
  }

  /**
   * Anexa o XML de uma NF-e emitida fora do ERP: precisa ser a mesma chave, do próprio estabelecimento e autorizado (com protocolo; sem ele, usa o
   * protocolo trazido da SEFAZ na conferência). Passa a valer para download do XML, DANFE e devolução.
   */
  async attachXml(ctx: AuthContext, id: string, xml: string) {
    if (Buffer.byteLength(xml, 'utf8') > MAX_XML_BYTES) throw new BadRequestException('Arquivo grande demais para um XML de NF-e.');
    let parsed;
    try { parsed = parseNfe(xml); } catch (e) {
      if (e instanceof NfeParseError) throw new BadRequestException(`XML inválido: ${e.message}`);
      throw e;
    }
    return this.prisma.withContext(ctx, async (tx) => {
      const d = await this.lock(tx, ctx, id);
      const doc = (await tx.fiscalDocument.findFirstOrThrow({ where: { id, tenantId: ctx.tenantId! }, include: { salesOrder: { include: { items: { include: { product: { select: { id: true, sku: true, barcode: true } } } } } } } }));
      if (!externalOrigin(d.providerState)) throw new ConflictException('Esta nota foi emitida pelo ERP: o XML dela já é guardado aqui.');
      if (parsed.accessKey !== d.accessKey) throw new BadRequestException(`O XML é de outra nota (chave ${parsed.accessKey}); esta é ${d.accessKey}.`);
      if (!parsed.hasSignature) throw new BadRequestException('O XML não tem assinatura digital: use o XML autorizado da nota.');
      const state = (d.providerState ?? {}) as Record<string, unknown>;
      let content = xml.trim().replace(/^<\?xml[^>]*\?>\s*/, '');
      let protocol = parsed.protocol;
      if (!protocol) {
        const prot = typeof state.protXml === 'string' ? state.protXml : null;
        if (!prot) throw new BadRequestException('O XML não traz o protocolo de autorização (procure o arquivo "procNFe" / "nfeProc"), ou use "Conferir na SEFAZ" antes de anexar.');
        content = nfeProc(content.replace(/^<nfeProc[^>]*>|<\/nfeProc>$/g, ''), prot);
        protocol = { number: d.authProtocol ?? '', statusCode: d.authStatusCode ?? '100', reason: null, environment: null };
      } else if (!['100', '150'].includes(protocol.statusCode)) {
        throw new BadRequestException(`O protocolo do XML não é de autorização (código ${protocol.statusCode}).`);
      }
      const sha = (await import('node:crypto')).createHash('sha256').update(content).digest('hex');
      if (await tx.fiscalXmlFile.findFirst({ where: { tenantId: ctx.tenantId!, documentId: id, kind: 'AUTHORIZED', sha256: sha }, select: { id: true } })) return { id, attached: false, message: 'Este XML já estava anexado.' };
      await tx.fiscalXmlFile.create({ data: { tenantId: ctx.tenantId!, documentId: id, kind: 'AUTHORIZED', sha256: sha, content, source: 'anexado (emitida fora do ERP)', createdById: ctx.userId } });
      await tx.fiscalDocument.update({
        where: { id },
        data: {
          recipientDoc: parsed.recipient.doc, totalProducts: parsed.totals.vProd.toFixed(2), totalInvoice: parsed.totals.vNF.toFixed(2), totalFreight: parsed.totals.vFrete.toFixed(2),
          issuedAt: parsed.issuedAt ?? d.issuedAt, authProtocol: protocol.number || d.authProtocol, authStatusCode: protocol.statusCode,
        },
      });
      // itens da nota, ligados aos produtos do pedido pelo código (SKU) ou código de barras: a base para devolução e relatórios
      if (!(await tx.fiscalDocumentItem.count({ where: { tenantId: ctx.tenantId!, documentId: id } }))) {
        const products = doc.salesOrder?.items.map((i) => i.product) ?? [];
        for (const it of parsed.items) {
          const p = products.find((x) => x.sku.trim().toLowerCase() === it.supplierCode.trim().toLowerCase()) ?? (it.gtin ? products.find((x) => x.barcode === it.gtin) : undefined);
          await tx.fiscalDocumentItem.create({
            data: {
              tenantId: ctx.tenantId!, documentId: id, line: it.line, supplierCode: it.supplierCode, gtin: it.gtin, description: it.description.slice(0, 500), ncm: it.ncm, cfop: it.cfop, unit: it.unit,
              quantity: it.quantity.toFixed(4), unitValue: it.unitValue.toFixed(6), totalValue: it.totalValue.toFixed(2), declaredTax: it.declaredTax as Prisma.InputJsonValue, productId: p?.id ?? null, matchedBy: p ? 'SKU' : null,
            },
          });
        }
      }
      await this.audit.record(tx, ctx, { action: 'fiscal.external_xml_attached', entity: 'fiscal_document', entityId: id, metadata: { accessKey: d.accessKey, sha256: sha } });
      return { id, attached: true, message: 'XML anexado: o download do XML e o DANFE já estão disponíveis.' };
    });
  }

  /** DANFE (do provedor, quando ele fornece; senão gerado aqui do XML autorizado) ou XML autorizado (cópia guardada aqui; se faltar, baixa do provedor). */
  async file(ctx: AuthContext, id: string, kind: 'danfe' | 'xml') {
    const d = await this.prisma.withContext(ctx, async (tx) => {
      const doc = await tx.fiscalDocument.findFirst({ where: { id, tenantId: ctx.tenantId!, direction: 'EXIT' } });
      if (!doc) throw new NotFoundException('Documento não encontrado.');
      const xml = await tx.fiscalXmlFile.findFirst({ where: { tenantId: ctx.tenantId!, documentId: id, kind: 'AUTHORIZED' }, orderBy: { createdAt: 'desc' } });
      const pc = await this.pctx.resolve(tx, ctx.tenantId!, doc.establishmentId!, doc.model as FiscalModel, (doc.environment as FiscalEnvironment) ?? 'HOMOLOGACAO');
      return { doc, xml, pc };
    });
    // DANFE gerado aqui a partir do XML autorizado (NF-e retrato A4 / NFC-e A4); sem XML guardado, usa o do provedor.
    const st = (d.doc.providerState ?? {}) as { xmlPath?: string | null; danfePath?: string | null };
    // provedor que entrega o próprio DANFE (leiaute oficial dele) continua valendo; sem isso (emissão direta), geramos aqui
    if (kind === 'danfe' && d.xml && !(st.danfePath && this.provider.download)) {
      const branding = await this.branding.get(ctx).catch((error: unknown) => {
        if (error instanceof NotFoundException) return null;
        throw error;
      });
      const logo = branding ? `data:${branding.contentType};base64,${branding.content.toString('base64')}` : undefined;
      const html = d.doc.model === '65' ? await renderDanfce(d.xml.content, logo) : renderDanfe(d.xml.content, logo);
      return { content: Buffer.from(html, 'utf8'), contentType: 'text/html; charset=utf-8', name: `danfe-${d.doc.accessKey ?? d.doc.id}.html` };
    }
    if (kind === 'xml' && d.xml) return { content: Buffer.from(d.xml.content, 'utf8'), contentType: 'application/xml; charset=utf-8', name: `nfe-${d.doc.accessKey ?? d.doc.id}.xml` };
    const p = kind === 'xml' ? st.xmlPath : st.danfePath;
    if (!p || !this.provider.download) throw new NotFoundException(kind === 'xml' ? 'XML não disponível para este documento.' : 'DANFE não disponível: o documento ainda não foi autorizado por um provedor.');
    try {
      const f = await this.provider.download(p, d.pc);
      return { content: f.content, contentType: kind === 'xml' ? 'application/xml; charset=utf-8' : f.contentType, name: `${kind === 'xml' ? 'nfe' : 'danfe'}-${d.doc.accessKey ?? d.doc.id}.${kind === 'xml' ? 'xml' : /pdf/.test(f.contentType) ? 'pdf' : 'html'}` };
    } catch (e) {
      throw new HttpException({ message: `Não foi possível baixar o arquivo do provedor: ${(e as Error).message}`, code: 'PROVIDER_DOWNLOAD' }, HttpStatus.BAD_GATEWAY);
    }
  }

  private async lock(tx: Tx, ctx: Pick<AuthContext, 'tenantId'>, id: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM fiscal_documents WHERE id = ${id}::uuid AND tenant_id = ${ctx.tenantId}::uuid AND direction = 'EXIT' FOR UPDATE`;
    if (!rows.length) throw new NotFoundException('Documento não encontrado.');
    return tx.fiscalDocument.findFirstOrThrow({ where: { id, tenantId: ctx.tenantId! } });
  }
}

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import * as forge from 'node-forge';
import request from 'supertest';
import { AppModule, configureApp } from '../src/app.module';
import { resetCaCache } from '../src/fiscal/sefaz/soap';
import { mapBuyers, readTable } from '../src/integrations/buyer-sheet';
import { JobWorker } from '../src/integrations/jobs.service';
import { FakeLojexa, FakeLojexaAccount } from './fixtures/lojexa-server';
import { MockSefaz, startMockIbge } from './fixtures/mock-sefaz';

/** LOJEXA e SEFAZ são servidores de TESTE: provam o nosso caminho (pedido → comprador → nota com intermediador), não a autorização real. */
const H = { 'x-dh-csrf': '1' };
const run = Date.now().toString(36);
const EST_CNPJ = '45723174000110';
const PLATFORM = '04252011000110';
let seq = 0;

function makePfx(): string {
  const keys = forge.pki.rsa.generateKeyPair({ bits: 2048 });
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey; cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 86_400_000); cert.validity.notAfter = new Date(Date.now() + 365 * 86_400_000);
  const attrs = [{ name: 'commonName', value: `EMPRESA TESTE:${EST_CNPJ}` }, { name: 'countryName', value: 'BR' }];
  cert.setSubject(attrs); cert.setIssuer(attrs); cert.sign(keys.privateKey, forge.md.sha256.create());
  return Buffer.from(forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], 'p', { algorithm: '3des' })).getBytes(), 'binary').toString('base64');
}

describe('NF-e das vendas de marketplace emitida pelo ERP', () => {
  let app: INestApplication;
  let worker: JobWorker;
  let admin: PrismaClient;
  let pfx: string;
  const fake = new FakeLojexa();
  const sefaz = new MockSefaz();
  let ibge: Awaited<ReturnType<typeof startMockIbge>>;
  const before = process.env.LOJEXA_API_BASE;
  type Agent = ReturnType<typeof request.agent>;
  interface T { owner: Agent; tenantId: string; wh: string; conn: string; acc: FakeLojexaAccount; product: string }

  const drain = async () => { for (let i = 0; i < 30; i++) { await worker.notifyStockChanges(); if ((await worker.runOnce(20)) === 0) break; } };
  const pull = async (t: T) => {
    await admin.$executeRaw`DELETE FROM background_jobs WHERE connection_id = ${t.conn}::uuid AND idempotency_key LIKE 'reconcile-manual:%'`;
    await t.owner.post(`/api/marketplaces/connections/${t.conn}/import`).set(H).expect(200);
    await drain();
  };
  const list = async (t: T, view = 'TODO') => (await t.owner.get(`/api/marketplaces/invoicing?view=${view}`).expect(200)).body;
  const row = async (t: T, n: string) => [...(await list(t)).items, ...(await list(t, 'DONE')).items].find((r: any) => r.orderNumber === n);
  const sheet = (...lines: string[]) => Buffer.from(['Pedido;Nome;CPF/CNPJ;CEP;Endereço;Número;Bairro;Cidade;UF', ...lines].join('\n')).toString('base64');
  const line = (n: string, doc = '529.982.247-25', name = 'Ana Souza') => `${n};${name};${doc};20000-000;Rua B;2;Centro;Rio de Janeiro;RJ`;
  const buyers = (t: T, fileBase64: string, dryRun = false) => t.owner.post('/api/marketplaces/invoicing/buyers').set(H).send({ fileBase64, dryRun });
  const prepare = (t: T, salesOrderId: string) => t.owner.post('/api/fiscal/outgoing/prepare').set(H).send({ salesOrderId, model: '55' });
  const number = (p: string) => `${p}${run}${++seq}`.toUpperCase();

  async function company(label: string): Promise<T> {
    const owner = request.agent(app.getHttpServer());
    const reg = await owner.post('/api/auth/register').set(H).send({ companyName: `${label} ${run}`, name: 'Dono', email: `${label}-${run}@teste.local`, password: 'Senha#Segura123' }).expect(201);
    const c = (await owner.post('/api/companies').set(H).send({ legalName: `${label} LTDA`, tradeName: label, taxRegime: 'SIMPLES_NACIONAL' }).expect(201)).body;
    const est = (await owner.post('/api/establishments').set(H).send({ companyId: c.id, kind: 'MATRIZ', name: 'Matriz', cnpj: EST_CNPJ, stateRegistration: '0623079040081', cnae: '4744-0/99', zipCode: '30110-000', street: 'Rua A', number: '1', district: 'Centro', city: 'Belo Horizonte', state: 'MG' }).expect(201)).body.id;
    const wh = (await owner.post('/api/warehouses').set(H).send({ establishmentId: est, code: 'CD01', name: 'Depósito' }).expect(201)).body.id;
    for (const dest of ['RJ', 'MG']) {
      const r = (await owner.post('/api/fiscal/rules').set(H).send({ rule: { name: `Venda ${dest}`, operation: 'SALE', originUf: 'MG', destUf: dest }, version: { validFrom: '2026-01-01T00:00:00Z', sourceReference: 'Parecer contábil 12/2026 – simulado', config: { cfop: dest === 'MG' ? '5102' : '6102', taxes: { ICMS: { csosn: '102', ratePct: 0 }, PIS: { cst: '49', ratePct: 0 }, COFINS: { cst: '49', ratePct: 0 } } } } }).expect(201)).body;
      await owner.post(`/api/fiscal/rules/versions/${r.versionId}/submit`).set(H).expect(200);
      await owner.post(`/api/fiscal/rules/versions/${r.versionId}/approve`).set(H).expect(200);
    }
    await owner.post(`/api/fiscal/establishments/${est}/certificate`).set(H).send({ pfxBase64: pfx, password: 'p' }).expect((r) => { if (r.status >= 300) throw new Error(JSON.stringify(r.body)); });
    await owner.put(`/api/fiscal/establishments/${est}/provider`).set(H).send({ provider: 'SEFAZ_DIRECT' }).expect(200);
    const product = (await owner.post('/api/products').set(H).send({ sku: `P-${run}`, name: 'Parafuso M8', costPrice: 5, ncm: '73181500', taxOrigin: 0 }).expect(201)).body.id;
    await owner.post('/api/stock/movements').set(H).send({ productId: product, warehouseId: wh, type: 'PURCHASE_ENTRY', quantity: 100 }).expect(201);
    const acc = fake.account(`${label} ${run}`, `lj_live_${label}${run}segredo`);
    const conn = (await owner.post('/api/integrations/connections').set(H).send({ provider: 'LOJEXA', label: 'LOJEXA' }).expect(201)).body.id;
    await owner.put(`/api/integrations/connections/${conn}/config`).set(H).send({ warehouseId: wh, stockSync: false }).expect(200);
    await owner.post(`/api/integrations/connections/${conn}/credentials`).set(H).send({ fields: { apiKey: acc.key } }).expect(200);
    await owner.post(`/api/integrations/connections/${conn}/test`).set(H).expect(200);
    await owner.post(`/api/integrations/connections/${conn}/activate`).set(H).expect(200);
    await drain();
    return { owner, tenantId: reg.body.tenantId, wh, conn, acc, product };
  }
  /** Anúncio sem SKU na LOJEXA, como na conta real. */
  const sell = (t: T, channel: string, n: string, listing: string, qty = 1) => t.acc.sale(channel, n, [{ sku: '', qty, price: 30, listingId: listing, unlinked: true }]);

  let A: T;
  let B: T;
  beforeAll(async () => {
    process.env.LOJEXA_API_BASE = await fake.start();
    await sefaz.start();
    ibge = await startMockIbge();
    Object.assign(process.env, { FISCAL_SEFAZ_URL_OVERRIDE: JSON.stringify({ base: sefaz.base }), FISCAL_SEFAZ_CA_FILE: sefaz.caFile, IBGE_API_BASE: ibge.base, FISCAL_SEFAZ_POLL_ATTEMPTS: '2', FISCAL_SEFAZ_POLL_DELAY_MS: '5' });
    resetCaCache();
    pfx = makePfx();
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    configureApp(app);
    await app.listen(0);
    worker = app.get(JobWorker);
    admin = new PrismaClient({ datasources: { db: { url: process.env.DIRECT_URL } } });
    await admin.$executeRaw`UPDATE marketplace_connections SET status = 'DISCONNECTED' WHERE status IN ('ACTIVE','SYNC_ERROR')`;
    await admin.$executeRaw`UPDATE background_jobs SET status = 'CANCELLED' WHERE status IN ('QUEUED','RUNNING')`;
    A = await company('mnA');
    B = await company('mnB');
  }, 120_000);
  afterAll(async () => {
    for (const k of ['FISCAL_SEFAZ_URL_OVERRIDE', 'FISCAL_SEFAZ_CA_FILE', 'IBGE_API_BASE', 'FISCAL_SEFAZ_POLL_ATTEMPTS', 'FISCAL_SEFAZ_POLL_DELAY_MS']) delete process.env[k];
    if (before === undefined) delete process.env.LOJEXA_API_BASE; else process.env.LOJEXA_API_BASE = before;
    resetCaCache();
    await app?.close();
    await admin?.$disconnect();
    await fake.stop();
    await sefaz.stop();
    ibge.server.close();
  });

  it('Shopee e TikTok: associa o anúncio no ERP, importa o comprador, informa a plataforma e autoriza a nota', async () => {
    const sh = number('SH'), tk = number('TK'), tk2 = number('TK');
    sell(A, 'shopee', sh, 'AN-1', 2);
    sell(A, 'tiktok', tk, 'AN-2');
    sell(A, 'tiktok', tk2, 'AN-2');
    await pull(A);
    expect((await list(A)).counts).toMatchObject({ TODO: 3, ITEMS: 3 });

    // pacote com 3: duas vendas baixam 6 unidades; nada é gravado na LOJEXA
    const shRow = await row(A, sh);
    await A.owner.post(`/api/marketplaces/invoicing/orders/${shRow.id}/map-item`).set(H).send({ index: 0, productId: A.product, quantityFactor: 3 }).expect(200);
    // o mesmo anúncio em dois pedidos: uma associação resolve os dois
    const r = await A.owner.post(`/api/marketplaces/invoicing/orders/${(await row(A, tk)).id}/map-item`).set(H).send({ index: 0, productId: A.product, quantityFactor: 1 }).expect(200);
    expect(r.body).toMatchObject({ reprocessed: 2, imported: 2 });
    expect(A.acc.adjustments).toEqual([]);
    expect((await list(A)).counts).toMatchObject({ ITEMS: 0, BUYER: 3 });
    const sale = await row(A, sh);
    expect(await admin.salesOrderItem.findMany({ where: { orderId: sale.salesOrderId }, select: { quantity: true } })).toEqual([{ quantity: 6 }]);
    expect(Number((await admin.salesOrder.findUniqueOrThrow({ where: { id: sale.salesOrderId } })).total)).toBe(60);
    expect((await prepare(A, sale.salesOrderId).expect(409)).body.message).toMatch(/Importe o comprador/);

    // o modelo já traz os pedidos que esperam o comprador
    const tpl = await A.owner.get('/api/marketplaces/invoicing/buyers/template').buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); }).expect(200);
    const table = readTable(new Uint8Array(tpl.body));
    expect(table.slice(1).map((x) => x[0]).sort()).toEqual([sh, tk, tk2].sort());
    expect(mapBuyers(table)).toEqual({ rows: [], errors: [] });

    // conferir não grava
    const file = sheet(line(sh), line(tk, '111.444.777-35', 'Bia Lima'), line('NAOEXISTE'));
    const dry = (await buyers(A, file, true).expect(200)).body;
    expect(dry).toMatchObject({ committed: false, ready: [{ orderNumber: sh, warning: null }, { orderNumber: tk }], errors: [{ line: 4, message: expect.stringMatching(/não encontrado/) }] });
    expect(await admin.customer.count({ where: { tenantId: A.tenantId, document: { not: null } } })).toBe(0);
    await buyers(A, file).expect(200);
    expect(await row(A, sh)).toMatchObject({ state: 'PREPARE', buyer: 'Ana Souza · Rio de Janeiro/RJ' });
    expect(await row(A, tk2)).toMatchObject({ state: 'BUYER', buyer: null });

    // sem os dados da plataforma a nota não sai
    const d = (await prepare(A, sale.salesOrderId).expect(200)).body;
    expect(d.status).toBe('PENDING_VALIDATION');
    expect(d.issues.map((i: any) => i.code)).toContain('SEFAZ_INTERMEDIARY');
    const cfg = (cnpj: string) => A.owner.put('/api/marketplaces/invoicing/config').set(H).send({ paymentMethod: 'OTHER', intermediaries: [{ marketplace: 'SHOPEE', cnpj, sellerId: 'loja-123' }, { marketplace: 'TIKTOK_SHOP', cnpj: '', sellerId: '' }] });
    await cfg('11.111.111/1111-11').expect(400);
    await cfg('04.252.011/0001-10').expect(200);
    const fixed = (await A.owner.post(`/api/fiscal/outgoing/${d.id}/revalidate`).set(H)).body;
    expect((fixed.issues ?? []).filter((i: any) => i.severity === 'BLOCKING')).toEqual([]);
    expect(await row(A, sh)).toMatchObject({ state: 'TRANSMIT' });

    sefaz.mode = 'authorize';
    const sent = (await A.owner.post(`/api/fiscal/outgoing/${d.id}/transmit`).set(H)).body;
    expect(sent.status).toBe('AUTHORIZED');
    const xml = (await admin.fiscalXmlFile.findFirstOrThrow({ where: { documentId: d.id, kind: 'AUTHORIZED' } })).content;
    expect(xml).toContain('<indPres>2</indPres><indIntermed>1</indIntermed>');
    expect(xml).toContain(`<infIntermed><CNPJ>${PLATFORM}</CNPJ><idCadIntTran>loja-123</idCadIntTran></infIntermed>`);
    expect(xml).toContain('<CPF>52998224725</CPF>');
    expect(xml).toContain('<tPag>99</tPag><xPag>Outros</xPag><vPag>60.00</vPag>');
    expect(await row(A, sh)).toMatchObject({ state: 'DONE', document: { status: 'AUTHORIZED' } });

    // nota enviada: o comprador não muda mais
    expect((await buyers(A, sheet(line(sh, '111.444.777-35', 'Outro'))).expect(200)).body).toMatchObject({ ready: [], errors: [{ message: expect.stringMatching(/já foi enviada/) }] });
    // TikTok sem dados da plataforma continua bloqueado
    expect((await prepare(A, (await row(A, tk)).salesOrderId).expect(200)).body.issues.map((i: any) => i.code)).toContain('SEFAZ_INTERMEDIARY');
  }, 90_000);

  it('comprador importado antes da venda entrar; cadastro da empresa não é reescrito; nota de fora bloqueia a transmissão', async () => {
    const own = (await A.owner.post('/api/customers').set(H).send({ kind: 'PF', name: 'Cliente da Loja', document: '390.533.447-05', zipCode: '30110-000', street: 'Rua Original', number: '9', district: 'Centro', city: 'Belo Horizonte', state: 'MG' }).expect(201)).body.id;
    const n = number('SH');
    sell(A, 'shopee', n, 'AN-9');
    await pull(A);
    expect((await buyers(A, sheet(line(n, '390.533.447-05'))).expect(200)).body.ready).toHaveLength(1);
    expect(await row(A, n)).toMatchObject({ state: 'ITEMS', buyerReady: true });
    await A.owner.post(`/api/marketplaces/invoicing/orders/${(await row(A, n)).id}/map-item`).set(H).send({ index: 0, productId: A.product, quantityFactor: 1 }).expect(200);
    const r = await row(A, n);
    expect(r).toMatchObject({ state: 'PREPARE', buyer: 'Cliente da Loja · Belo Horizonte/MG' });
    expect(await admin.salesOrder.findUniqueOrThrow({ where: { id: r.salesOrderId } })).toMatchObject({ customerId: own });
    expect(await admin.customer.findUniqueOrThrow({ where: { id: own } })).toMatchObject({ street: 'Rua Original' });

    const d = (await prepare(A, r.salesOrderId).expect(200)).body;
    expect(d.status).toBe('READY_TO_TRANSMIT');
    const ext = await admin.externalOrder.findUniqueOrThrow({ where: { id: r.id } });
    const payload = ext.payload as any;
    await admin.externalOrder.update({ where: { id: r.id }, data: { payload: { ...payload, details: { ...payload.details, invoice: { key: '3'.repeat(44), number: '10290', series: '1', source: 'externa', status: 'issued' } } } } });
    const calls = sefaz.calls.length;
    expect((await A.owner.post(`/api/fiscal/outgoing/${d.id}/transmit`).set(H).expect(409)).body.message).toMatch(/já tem NF-e nº 10290/);
    expect(sefaz.calls.length).toBe(calls);
    expect(await row(A, n)).toMatchObject({ state: 'EXTERNAL' });
  }, 60_000);

  it('isolamento entre empresas, permissões e auditoria sem dado pessoal', async () => {
    const n = number('SH');
    sell(A, 'shopee', n, 'AN-1');
    await pull(A);
    const r = await row(A, n);
    expect((await buyers(B, sheet(line(n))).expect(200)).body).toMatchObject({ ready: [], errors: [{ message: expect.stringMatching(/não encontrado/) }] });
    await B.owner.post(`/api/marketplaces/invoicing/orders/${r.id}/map-item`).set(H).send({ index: 0, productId: B.product, quantityFactor: 1 }).expect(404);
    await A.owner.post(`/api/marketplaces/invoicing/orders/${r.id}/map-item`).set(H).send({ index: 0, productId: B.product, quantityFactor: 1 }).expect(400);
    expect((await list(B)).total).toBe(0);
    expect((await B.owner.get('/api/marketplaces/invoicing/config').expect(200)).body.intermediaries.every((i: any) => !i.cnpj)).toBe(true);

    const roles = Object.fromEntries((await A.owner.get('/api/roles').expect(200)).body.map((x: any) => [x.key, x.id]));
    const email = `buyer-${run}@teste.local`;
    await A.owner.post('/api/users').set(H).send({ name: 'Compras', email, password: 'Senha#Segura123', roleId: roles.buyer }).expect(201);
    const u = request.agent(app.getHttpServer());
    await u.post('/api/auth/login').set(H).send({ email, password: 'Senha#Segura123' }).expect(200);
    await u.post('/api/marketplaces/invoicing/buyers').set(H).send({ fileBase64: sheet(line(n)), dryRun: true }).expect(403);
    await u.put('/api/marketplaces/invoicing/config').set(H).send({ paymentMethod: 'PIX', intermediaries: [] }).expect(403);

    const audit = JSON.stringify(await admin.auditLog.findMany({ where: { tenantId: A.tenantId, action: { startsWith: 'marketplace.buyer' } }, select: { action: true, metadata: true } }));
    expect(audit).toContain('marketplace.buyer_assigned');
    for (const secret of ['52998224725', 'Ana Souza', 'Rua B']) expect(audit).not.toContain(secret);
  }, 60_000);
});

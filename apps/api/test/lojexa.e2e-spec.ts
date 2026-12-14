import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { AppModule, configureApp } from '../src/app.module';
import { JobWorker } from '../src/integrations/jobs.service';
import { normalizeLojexaOrder } from '../src/integrations/lojexa.connector';
import { OrderImportService } from '../src/integrations/order-import.service';
import { FakeLojexa, FakeLojexaAccount } from './fixtures/lojexa-server';

const H = { 'x-dh-csrf': '1' };
const run = Date.now().toString(36);
let seq = 0;
const uid = () => `${run}${++seq}`.toUpperCase();

/** Central de Marketplaces contra um servidor que segue a documentação da LOJEXA (não é a conta real). */
describe('Central de Marketplaces via LOJEXA', () => {
  let app: INestApplication;
  let worker: JobWorker;
  let importer: OrderImportService;
  let admin: PrismaClient;
  const fake = new FakeLojexa();
  type Agent = ReturnType<typeof request.agent>;
  interface T { owner: Agent; tenantId: string; wh: string; wh2: string; conn: string; acc: FakeLojexaAccount }
  const originalBase = process.env.LOJEXA_API_BASE;

  const drain = async () => {
    for (let i = 0; i < 30; i++) {
      await worker.notifyStockChanges();
      if ((await worker.runOnce(20)) === 0) break;
    }
  };
  const balance = async (t: T, productId: string, wh = t.wh) => (await admin.stockBalance.findFirst({ where: { tenantId: t.tenantId, productId, warehouseId: wh } })) ?? { onHand: 0, reserved: 0 };
  const importNow = async (t: T) => {
    await admin.$executeRaw`DELETE FROM background_jobs WHERE connection_id = ${t.conn}::uuid AND idempotency_key LIKE 'reconcile-manual:%'`;
    await t.owner.post(`/api/marketplaces/connections/${t.conn}/import`).set(H).expect(200);
    await drain();
  };
  const orders = async (t: T, q = '') => (await t.owner.get(`/api/marketplaces/orders?${q}`).expect(200)).body.items as any[];
  const order = async (t: T, number: string) => (await orders(t, `q=${number}`))[0];
  const stockRow = async (t: T, sku: string) => (await t.owner.get(`/api/marketplaces/stock?q=${sku}`).expect(200)).body.items[0];
  /** Passa o tempo de espera: o saldo estranho foi visto há 10 minutos. */
  const ageRemote = (t: T) => admin.$executeRaw`UPDATE channel_listings SET remote_state = jsonb_set(remote_state, '{since}', to_jsonb(to_char((now() AT TIME ZONE 'UTC') - interval '10 minutes', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) WHERE connection_id = ${t.conn}::uuid AND remote_state IS NOT NULL`;

  async function company(label: string): Promise<T> {
    const owner = request.agent(app.getHttpServer());
    const reg = await owner.post('/api/auth/register').set(H).send({ companyName: `${label} ${run}`, name: 'Dono', email: `${label}-${uid()}@teste.local`.toLowerCase(), password: 'Senha#Segura123' }).expect(201);
    const c = (await owner.post('/api/companies').set(H).send({ legalName: `${label} LTDA` }).expect(201)).body;
    const est = (await owner.post('/api/establishments').set(H).send({ companyId: c.id, kind: 'MATRIZ', name: 'Matriz' }).expect(201)).body;
    const wh = (await owner.post('/api/warehouses').set(H).send({ establishmentId: est.id, code: 'CD01', name: 'Depósito' }).expect(201)).body.id;
    const wh2 = (await owner.post('/api/warehouses').set(H).send({ establishmentId: est.id, code: 'CD02', name: 'Reserva' }).expect(201)).body.id;
    const acc = fake.account(`${label} ${run}`, `lj_live_${label}${run}segredo`);
    return { owner, tenantId: reg.body.tenantId, wh, wh2, conn: '', acc };
  }
  const product = async (t: T, sku: string, stock = 0, extra: object = {}) => {
    const id = (await t.owner.post('/api/products').set(H).send({ sku, name: `Produto ${sku}`, costPrice: 5, ...extra }).expect(201)).body.id as string;
    if (stock) await t.owner.post('/api/stock/movements').set(H).send({ productId: id, warehouseId: t.wh, type: 'PURCHASE_ENTRY', quantity: stock }).expect(201);
    return id;
  };
  async function connect(t: T, cfg: object = { stockSync: true }) {
    t.conn = (await t.owner.post('/api/integrations/connections').set(H).send({ provider: 'LOJEXA', label: 'LOJEXA' }).expect(201)).body.id;
    await t.owner.put(`/api/integrations/connections/${t.conn}/config`).set(H).send({ warehouseId: t.wh, ...cfg }).expect(200);
    await t.owner.post(`/api/integrations/connections/${t.conn}/credentials`).set(H).send({ fields: { apiKey: t.acc.key } }).expect(200);
    await t.owner.post(`/api/integrations/connections/${t.conn}/test`).set(H).expect(200);
    await t.owner.post(`/api/integrations/connections/${t.conn}/activate`).set(H).expect(200);
    await drain();
  }
  /** Empresa com um produto vendido na Shopee e no TikTok a partir do mesmo SKU. */
  async function ready(label: string, stock: number, remote = stock) {
    const t = await company(label);
    const sku = `SKU-${uid()}`;
    const id = await product(t, sku, stock);
    t.acc.add(sku, remote);
    t.acc.link(sku, 'shopee', `SH-${sku}`);
    t.acc.link(sku, 'tiktok', `TT-${sku}`);
    await connect(t);
    // passada a primeira conferência de pedidos, aumentos também são imediatos
    await ageRemote(t);
    await importNow(t);
    return { t, sku, id };
  }

  beforeAll(async () => {
    process.env.LOJEXA_API_BASE = await fake.start();
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    configureApp(app);
    await app.listen(0);
    worker = app.get(JobWorker);
    importer = app.get(OrderImportService);
    admin = new PrismaClient({ datasources: { db: { url: process.env.DIRECT_URL } } });
    await admin.$executeRaw`UPDATE marketplace_connections SET status = 'DISCONNECTED' WHERE status IN ('ACTIVE','SYNC_ERROR')`;
    await admin.$executeRaw`UPDATE background_jobs SET status = 'CANCELLED' WHERE status IN ('QUEUED','RUNNING')`;
    await admin.plan.update({ where: { code: 'trial' }, data: { limits: { users: 100, establishments: 20, warehouses: 20 } } });
  });
  afterAll(async () => {
    if (originalBase === undefined) delete process.env.LOJEXA_API_BASE; else process.env.LOJEXA_API_BASE = originalBase;
    await app.close();
    await admin.$disconnect();
    await fake.stop();
  });

  it('conexão: valida a chave, mostra a conta e nunca devolve nem registra a credencial', async () => {
    const t = await company('con');
    const id = (await t.owner.post('/api/integrations/connections').set(H).send({ provider: 'LOJEXA', label: 'Minha LOJEXA' }).expect(201)).body.id;
    const save = (apiKey: string) => t.owner.post(`/api/integrations/connections/${id}/credentials`).set(H).send({ fields: { apiKey } });
    await save('qualquer coisa').expect(400);
    const wrong = await save('lj_live_chaveerrada123').expect(424);
    expect(JSON.stringify(wrong.body)).toMatch(/recusou a chave/);
    t.acc.scopes = ['read:products'];
    expect(JSON.stringify((await save(t.acc.key).expect(400)).body)).toMatch(/read:orders/);
    t.acc.scopes = ['read:products', 'read:orders'];
    await save(t.acc.key).expect(200);
    const tested = (await t.owner.post(`/api/integrations/connections/${id}/test`).set(H).expect(200)).body;
    expect(tested).toMatchObject({ externalAccountId: t.acc.company, config: { hubInfo: { stores: [{ marketplace: 'SHOPEE' }, { marketplace: 'TIKTOK_SHOP' }] } } });
    // sem permissão de gravar estoque, o envio não liga
    await t.owner.put(`/api/integrations/connections/${id}/config`).set(H).send({ stockSync: true }).expect(400);
    await t.owner.put(`/api/integrations/connections/${id}/config`).set(H).send({ warehouseId: t.wh }).expect(200);
    await t.owner.put(`/api/integrations/connections/${id}/config`).set(H).send({ priceSync: true }).expect(400);

    const visible = JSON.stringify([(await t.owner.get('/api/integrations/connections').expect(200)).body, (await t.owner.get(`/api/integrations/connections/${id}`).expect(200)).body, (await t.owner.get('/api/integrations/logs').expect(200)).body, (await t.owner.get('/api/audit').expect(200)).body]);
    expect(visible).not.toContain(t.acc.key);
    expect(visible).not.toContain('chaveerrada');
    const raw = await admin.marketplaceConnection.findUniqueOrThrow({ where: { id } });
    expect(raw.credentialsEnc).toBeTruthy();
    expect(JSON.stringify(raw)).not.toContain(t.acc.key);

    // chave revogada depois: a conexão avisa e para
    await t.owner.post(`/api/integrations/connections/${id}/activate`).set(H).expect(200);
    const key = t.acc.key;
    (t.acc as { key: string }).key = 'lj_live_outra_chave_nova';
    await drain();
    expect((await t.owner.get(`/api/integrations/connections/${id}`).expect(200)).body.connection.status).toBe('TOKEN_EXPIRED');
    (t.acc as { key: string }).key = key;
    const other = fake.account(`Outra conta ${run}`, `lj_live_outraconta${run}`);
    expect(JSON.stringify((await save(other.key).expect(409)).body)).toMatch(/outra conta/);
    await save(key).expect(200);
    expect((await t.owner.post(`/api/integrations/connections/${id}/disconnect`).set(H).expect(200)).body.status).toBe('DISCONNECTED');
    expect((await admin.marketplaceConnection.findUniqueOrThrow({ where: { id } })).credentialsEnc).toBeNull();
  });

  it('produtos: associa só SKU idêntico; código de barras e nome pedem confirmação', async () => {
    const t = await company('prod');
    const s = uid();
    const a = await product(t, `A-${s}`, 7);
    await product(t, `B-${s}`, 3, { barcode: '7891234567895' });
    await product(t, `C-${s}`, 3, { name: 'Nome idêntico' });
    await product(t, `D-${s}`, 1);
    await product(t, `d-${s}`, 1);
    t.acc.add(`a-${s}`, 2); // só muda a caixa
    t.acc.add(`X-${s}`, 2, { barcode: '7891234567895' });
    t.acc.add(`Y-${s}`, 2, { name: 'Nome idêntico' });
    t.acc.add(`D-${s}`, 2);
    t.acc.link(`a-${s}`, 'shopee', '111');
    t.acc.link(`a-${s}`, 'tiktok', '222', 3);
    await connect(t, { stockSync: false });
    const list = async (q = '') => (await t.owner.get(`/api/marketplaces/items?${q}`).expect(200)).body;
    const all = await list();
    expect(all.counts).toMatchObject({ total: 4, LINKED: 1, NEW: 3, DUPLICATE: 1 });
    const linked = all.items.find((i: any) => i.externalId === `a-${s}`);
    expect(linked).toMatchObject({ matchedBy: 'SKU', product: { id: a }, links: [{ marketplaceLabel: 'Shopee', listingId: '111' }, { marketplaceLabel: 'TikTok Shop', quantityFactor: 3 }] });
    expect(all.items.find((i: any) => i.externalId === `X-${s}`)).toMatchObject({ status: 'NEW', matchedBy: 'GTIN' });
    expect(all.items.find((i: any) => i.externalId === `Y-${s}`)).toMatchObject({ status: 'NEW', product: null });
    expect(all.items.find((i: any) => i.externalId === `D-${s}`)).toMatchObject({ status: 'NEW', duplicateSku: true });

    // envio desligado: só confere, não altera o saldo lá
    expect(await stockRow(t, `A-${s}`)).toMatchObject({ available: 7, target: 7, announced: 2, divergent: true, stockSync: false });
    expect(t.acc.adjustments).toHaveLength(0);
    expect((await t.owner.get('/api/marketplaces/stock').expect(200)).body.preview[0]).toMatchObject({ linked: 1, change: 1, toZero: 0 });

    // um produto não alimenta dois SKUs da mesma conexão; desfazer não volta sozinho
    const x = all.items.find((i: any) => i.externalId === `X-${s}`);
    await t.owner.post(`/api/marketplaces/items/${x.id}/link`).set(H).send({ productId: a }).expect(409);
    await t.owner.post(`/api/marketplaces/items/${linked.id}/unlink`).set(H).expect(200);
    await t.owner.post(`/api/marketplaces/connections/${t.conn}/auto-link`).set(H).expect(200);
    expect((await list()).counts).toMatchObject({ LINKED: 0, IGNORED: 1 });
    await t.owner.post(`/api/marketplaces/items/${linked.id}/link`).set(H).send({ productId: a }).expect(200);
    expect((await list('view=LINKED')).items).toHaveLength(1);
  });

  it('vendas simultâneas do mesmo SKU em dois marketplaces: baixa única, pedido único e saldo igual em todos', async () => {
    const { t, sku, id } = await ready('sim', 10, 25);
    expect(t.acc.available(sku)).toBe(10); // o ERP manda: 25 → 10
    const sh = t.acc.sale('shopee', `SH${uid()}`, [{ sku, qty: 2, price: 30, listingId: `SH-${sku}` }]);
    const tt = t.acc.sale('tiktok', `TT${uid()}`, [{ sku, qty: 3, price: 31.5, listingId: `TT-${sku}` }]);
    const both = [sh, tt].map((o) => normalizeLojexaOrder(JSON.parse(JSON.stringify(t.acc.order(o))))!);
    // os mesmos dois pedidos entram 4 vezes ao mesmo tempo
    await Promise.all(Array.from({ length: 4 }, () => importer.importOrders(t.tenantId, t.conn, both)));
    expect(await balance(t, id)).toMatchObject({ onHand: 10, reserved: 5 });
    await importNow(t);
    await importNow(t);
    expect(await balance(t, id)).toMatchObject({ onHand: 10, reserved: 5 });
    expect(await admin.salesOrder.count({ where: { tenantId: t.tenantId } })).toBe(2);
    expect(await order(t, sh.number)).toMatchObject({ marketplace: 'SHOPEE', storeName: 'Loja Shopee', status: 'IMPORTED', total: 60, salesOrderStatus: 'CONFIRMED', statusLabel: 'Pronto para envio' });
    const so = await admin.salesOrder.findFirstOrThrow({ where: { tenantId: t.tenantId, externalSource: 'TIKTOK_SHOP', externalRef: tt.number } });
    expect(Number(so.total)).toBe(94.5);
    expect(t.acc.available(sku)).toBe(5); // mesmo saldo para Shopee e TikTok
    expect(await stockRow(t, sku)).toMatchObject({ available: 5, reserved: 5, target: 5, announced: 5, divergent: false, syncStatus: 'OK' });
  });

  it('última unidade vendida nos dois canais: um confirma, o outro fica pendente e nada volta a ser anunciado', async () => {
    const { t, sku, id } = await ready('ult', 1);
    const a = t.acc.sale('shopee', `SH${uid()}`, [{ sku, qty: 1, price: 10, listingId: `SH-${sku}` }]);
    const b = t.acc.sale('tiktok', `TT${uid()}`, [{ sku, qty: 1, price: 10, listingId: `TT-${sku}` }]);
    const [oa, ob] = [a, b].map((o) => normalizeLojexaOrder(JSON.parse(JSON.stringify(t.acc.order(o))))!);
    await Promise.all([importer.importOrders(t.tenantId, t.conn, [oa]), importer.importOrders(t.tenantId, t.conn, [ob])]);
    await importNow(t);
    expect(await balance(t, id)).toMatchObject({ onHand: 1, reserved: 1 });
    const found = [await order(t, a.number), await order(t, b.number)];
    expect(found.map((o) => o.status).sort()).toEqual(['IMPORTED', 'NEEDS_ATTENTION']);
    expect(t.acc.available(sku)).toBe(0);
    // chega 1 unidade: ela é do pedido que esperava, não do anúncio
    await t.owner.post('/api/stock/movements').set(H).send({ productId: id, warehouseId: t.wh, type: 'PURCHASE_ENTRY', quantity: 1 }).expect(201);
    expect((await stockRow(t, sku)).target).toBe(0);
    await importNow(t);
    expect((await order(t, a.number)).status).toBe('IMPORTED');
    expect((await order(t, b.number)).status).toBe('IMPORTED');
    expect(await balance(t, id)).toMatchObject({ onHand: 2, reserved: 2 });
    expect(t.acc.available(sku)).toBe(0);
  });

  it('cancelamento libera, envio baixa o físico e devolução espera a conferência', async () => {
    const { t, sku, id } = await ready('cic', 10);
    const c = t.acc.sale('tiktok', `TT${uid()}`, [{ sku, qty: 4, price: 10, listingId: `TT-${sku}` }]);
    const s = t.acc.sale('shopee', `SH${uid()}`, [{ sku, qty: 1, price: 10, listingId: `SH-${sku}` }]);
    await importNow(t);
    expect(t.acc.available(sku)).toBe(5);
    t.acc.move(c.number, 'CANCELLED');
    t.acc.move(s.number, 'SHIPPED');
    await importNow(t);
    expect((await order(t, c.number))).toMatchObject({ status: 'CANCELLED', salesOrderStatus: 'CANCELLED' });
    expect((await order(t, s.number))).toMatchObject({ status: 'IMPORTED', salesOrderStatus: 'SHIPPED', trackingCode: s.tracking });
    expect(await balance(t, id)).toMatchObject({ onHand: 9, reserved: 0 });
    // o saldo lá mudou com o envio e o cancelamento: converge para o do ERP depois que os pedidos foram conferidos
    await ageRemote(t);
    await importNow(t);
    expect(t.acc.available(sku)).toBe(9);

    t.acc.move(s.number, 'TO_RETURN');
    await importNow(t);
    const ret = await order(t, s.number);
    expect(ret).toMatchObject({ status: 'NEEDS_ATTENTION' });
    expect(ret.reason).toMatch(/registre a devolução/);
    expect(await balance(t, id)).toMatchObject({ onHand: 9 }); // nada volta sem conferir o produto
    const so = (await t.owner.get(`/api/sales/orders/${ret.salesOrderId}`).expect(200)).body;
    await t.owner.post(`/api/sales/orders/${ret.salesOrderId}/returns`).set(H).send({ reason: 'Devolvido pelo comprador', items: [{ orderItemId: so.items[0].id, quantity: 1 }] }).expect(201);
    await importNow(t);
    expect((await order(t, s.number)).status).toBe('RETURNED');
    expect(await balance(t, id)).toMatchObject({ onHand: 10, reserved: 0 });
    expect(t.acc.available(sku)).toBe(10);

    const detail = (await t.owner.get(`/api/marketplaces/orders/${ret.id}`).expect(200)).body;
    expect(detail.events.map((e: any) => e.externalStatus)).toEqual(['READY_TO_SHIP', 'SHIPPED', 'TO_RETURN', 'TO_RETURN']);
    expect((await t.owner.get(`/api/marketplaces/orders/${ret.id}/original`).expect(200)).body.order.details).toMatchObject({ channelStatus: 'TO_RETURN', marketplace: 'SHOPEE' });
  });

  it('venda, entrada, ajuste, transferência e bloqueio no ERP atualizam o canal; saída manual lá não faz vender em dobro', async () => {
    const { t, sku, id } = await ready('mov', 10);
    const move = (type: string, quantity: number, reason?: string) => t.owner.post('/api/stock/movements').set(H).send({ productId: id, warehouseId: t.wh, type, quantity, reason }).expect(201);
    await move('PURCHASE_ENTRY', 5);
    await drain();
    expect(t.acc.available(sku)).toBe(15);
    await move('ADJUSTMENT', -2, 'Contagem');
    await drain();
    expect(t.acc.available(sku)).toBe(13);
    await t.owner.post('/api/stock/transfers').set(H).send({ productId: id, fromWarehouseId: t.wh, toWarehouseId: t.wh2, quantity: 3 }).expect(201);
    await drain();
    expect(t.acc.available(sku)).toBe(10);
    const customer = (await t.owner.post('/api/customers').set(H).send({ kind: 'PJ', name: 'Cliente balcão' }).expect(201)).body.id;
    const so = (await t.owner.post('/api/sales/orders').set(H).send({ customerId: customer, warehouseId: t.wh, paymentMethod: 'PIX', items: [{ productId: id, quantity: 4, unitPrice: 20 }] }).expect(201)).body.id;
    await t.owner.post(`/api/sales/orders/${so}/submit`).set(H).expect((r) => { if (r.status >= 300) throw new Error(JSON.stringify(r.body)); });
    await drain();
    expect(await balance(t, id)).toMatchObject({ onHand: 10, reserved: 4 });
    expect(t.acc.available(sku)).toBe(6);

    // saldo caiu lá sem o ERP saber (venda ainda não listada): não repõe antes de conferir os pedidos
    const hidden = t.acc.sale('tiktok', `TT${uid()}`, [{ sku, qty: 2, price: 10, listingId: `TT-${sku}` }]);
    const held = t.acc.orders.pop()!;
    await t.owner.post('/api/marketplaces/stock/sync').set(H).send({ connectionId: t.conn, productIds: [id] }).expect(200);
    await drain();
    expect(t.acc.available(sku)).toBe(4);
    expect(await stockRow(t, sku)).toMatchObject({ target: 6, announced: 4, syncStatus: 'PENDING' });
    // o pedido aparece: vira reserva aqui e o número já está certo
    t.acc.orders.push(held);
    await importNow(t);
    expect((await order(t, hidden.number)).status).toBe('IMPORTED');
    expect(await stockRow(t, sku)).toMatchObject({ target: 4, announced: 4, syncStatus: 'OK' });

    // saldo mexido à mão na LOJEXA, sem pedido: volta ao do ERP depois da conferência
    t.acc.skus.get(sku.toLowerCase())!.onHand -= 1;
    await t.owner.post('/api/marketplaces/stock/sync').set(H).send({ connectionId: t.conn }).expect(200); // a conferência periódica
    await drain();
    expect((await stockRow(t, sku)).syncStatus).toBe('PENDING');
    await ageRemote(t);
    await importNow(t);
    expect(t.acc.available(sku)).toBe(4);
  });

  it('canal fora do ar: a venda fica registrada, o envio fica pendente e se resolve sozinho', async () => {
    const { t, sku, id } = await ready('fail', 8);
    const s = t.acc.sale('tiktok', `TT${uid()}`, [{ sku, qty: 1, price: 10, listingId: `TT-${sku}` }]);
    await t.owner.post('/api/stock/movements').set(H).send({ productId: id, warehouseId: t.wh, type: 'ADJUSTMENT', quantity: -3, reason: 'Avaria' }).expect(201);
    t.acc.failures = [{ path: '/estoque/ajustes', status: 503, code: 'INTERNAL_ERROR', times: 99 }];
    await importNow(t);
    expect((await order(t, s.number))).toMatchObject({ status: 'IMPORTED', salesOrderStatus: 'CONFIRMED' });
    expect(await balance(t, id)).toMatchObject({ onHand: 5, reserved: 1 });
    expect(await stockRow(t, sku)).toMatchObject({ syncStatus: 'PENDING', target: 4, divergent: true });
    t.acc.failures = [];
    const jobs = (await t.owner.get(`/api/integrations/jobs?connectionId=${t.conn}&status=QUEUED`).expect(200)).body;
    expect(jobs).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'channel.sync', attempts: 1 })]));
    await admin.$executeRaw`UPDATE background_jobs SET run_at = now() - interval '1 second' WHERE connection_id = ${t.conn}::uuid AND status = 'QUEUED'`;
    await drain();
    expect(t.acc.available(sku)).toBe(4);
    expect(await stockRow(t, sku)).toMatchObject({ syncStatus: 'OK', divergent: false });

    await ageRemote(t);
    await importNow(t);
    // limite de chamadas: espera o tempo pedido pelo canal
    t.acc.failures = [{ path: '/produtos', status: 429, code: 'RATE_LIMITED', retryAfter: 42, times: 1 }];
    await t.owner.post('/api/stock/movements').set(H).send({ productId: id, warehouseId: t.wh, type: 'PURCHASE_ENTRY', quantity: 1 }).expect(201);
    await drain();
    const waiting = await admin.backgroundJob.findFirstOrThrow({ where: { connectionId: t.conn, type: 'channel.sync', status: 'QUEUED' } });
    expect(waiting.runAt.getTime() - Date.now()).toBeGreaterThan(30_000);

    // venda no meio do envio: o canal recusa e o ERP não atropela
    await admin.$executeRaw`UPDATE background_jobs SET run_at = now() - interval '1 second' WHERE id = ${waiting.id}::uuid`;
    t.acc.beforeAdjust = () => { t.acc.skus.get(sku.toLowerCase())!.onHand -= 1; };
    await drain();
    expect((await stockRow(t, sku)).syncStatus).toBe('PENDING');
    expect(await admin.backgroundJob.count({ where: { connectionId: t.conn, idempotencyKey: { startsWith: 'sync-again:' }, status: 'QUEUED' } })).toBe(1);
  });

  it('anúncio de pacote multiplica a baixa; item sem vínculo espera e entra depois de associado', async () => {
    const t = await company('pac');
    const sku = `PK-${uid()}`;
    const id = await product(t, sku, 30);
    t.acc.add(sku, 30);
    t.acc.link(sku, 'shopee', 'PACOTE3', 3);
    t.acc.link(sku, 'shopee', 'AVULSO', 1);
    const late = `LT-${uid()}`;
    t.acc.add(late, 5);
    await connect(t);
    const p = t.acc.sale('shopee', `SH${uid()}`, [{ sku, qty: 2, price: 30, listingId: 'PACOTE3' }, { sku, qty: 1, price: 0, listingId: 'AVULSO' }]);
    const l = t.acc.sale('tiktok', `TT${uid()}`, [{ sku: late, qty: 1, price: 9, listingId: 'LT' }]);
    await importNow(t);
    expect(await balance(t, id)).toMatchObject({ reserved: 7 }); // 2×3 + 1 brinde
    expect((await order(t, p.number)).status).toBe('IMPORTED');
    expect(await order(t, l.number)).toMatchObject({ status: 'NEEDS_ATTENTION', salesOrderId: null });
    const lateId = await product(t, `OUTRO-${uid()}`, 5);
    const item = (await t.owner.get(`/api/marketplaces/items?q=${late}`).expect(200)).body.items[0];
    await t.owner.post(`/api/marketplaces/items/${item.id}/link`).set(H).send({ productId: lateId }).expect(200);
    await importNow(t);
    expect((await order(t, l.number)).status).toBe('IMPORTED');
    expect(await balance(t, lateId)).toMatchObject({ onHand: 5, reserved: 1 });
  });

  it('o que saiu antes da ativação vira histórico; reconectar a mesma conta não baixa de novo', async () => {
    const t = await company('his');
    const sku = `HI-${uid()}`;
    const id = await product(t, sku, 6);
    t.acc.add(sku, 6);
    t.acc.link(sku, 'shopee', 'HI');
    const old = new Date(Date.now() - 2 * 86_400_000);
    const gone = t.acc.sale('shopee', `SH${uid()}`, [{ sku, qty: 2, price: 10, listingId: 'HI' }], { status: 'SHIPPED', at: old });
    t.acc.skus.get(sku.toLowerCase())!.onHand = 6;
    const open = t.acc.sale('shopee', `SH${uid()}`, [{ sku, qty: 1, price: 10, listingId: 'HI' }], { at: old });
    await connect(t);
    expect(await order(t, gone.number)).toMatchObject({ status: 'HISTORY', salesOrderId: null });
    expect((await order(t, open.number)).status).toBe('IMPORTED');
    expect(await balance(t, id)).toMatchObject({ onHand: 6, reserved: 1 });
    await t.owner.post(`/api/integrations/connections/${t.conn}/disconnect`).set(H).expect(200);
    const first = t.conn;
    await connect(t);
    expect(t.conn).not.toBe(first);
    expect(await balance(t, id)).toMatchObject({ onHand: 6, reserved: 1 });
    expect(await admin.salesOrder.count({ where: { tenantId: t.tenantId } })).toBe(1);
    const [a, b] = (await admin.marketplaceConnection.findMany({ where: { tenantId: t.tenantId } })).map((c) => (c.config as { stockCutoverAt: string }).stockCutoverAt);
    expect(a).toBe(b);
    // o painel conta o pedido visto pelas duas conexões uma vez só
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const ov = (await t.owner.get(`/api/marketplaces/overview?from=${day(-5)}&to=${day(1)}`).expect(200)).body;
    expect(ov).toMatchObject({ totals: { orders: 2, revenue: 30, waiting: 0 }, byMarketplace: [{ marketplace: 'SHOPEE', label: 'Shopee' }], stock: { listedProducts: 1, unlinked: 0, divergent: 0, centralAvailable: 5 } });
  });

  it('pendência tratada à mão só volta se a situação no canal mudar', async () => {
    const { t, sku } = await ready('res', 3);
    const s = t.acc.sale('tiktok', `TT${uid()}`, [{ sku, qty: 1, price: 10, listingId: `TT-${sku}` }]);
    await importNow(t);
    t.acc.move(s.number, 'IN_CANCEL');
    await importNow(t);
    const o = await order(t, s.number);
    expect(o).toMatchObject({ status: 'NEEDS_ATTENTION' });
    await t.owner.post(`/api/marketplaces/orders/${o.id}/resolve`).set(H).send({ note: 'Combinado com o comprador' }).expect(200);
    await importNow(t);
    expect((await order(t, s.number)).status).toBe('IMPORTED');
    t.acc.move(s.number, 'CANCELLED');
    await importNow(t);
    expect(await order(t, s.number)).toMatchObject({ status: 'CANCELLED', salesOrderStatus: 'CANCELLED' });
  });

  it('isolamento: uma empresa não vê nem altera nada da outra', async () => {
    const { t: a, sku, id } = await ready('isoa', 4);
    const { t: b, id: idB } = await ready('isob', 9);
    const s = a.acc.sale('shopee', `SH${uid()}`, [{ sku, qty: 1, price: 10, listingId: `SH-${sku}` }]);
    await importNow(a);
    const o = await order(a, s.number);
    const item = (await a.owner.get('/api/marketplaces/items').expect(200)).body.items[0];
    expect(await orders(b, `q=${s.number}`)).toHaveLength(0);
    for (const path of [`orders/${o.id}`, `orders/${o.id}/original`]) await b.owner.get(`/api/marketplaces/${path}`).expect(404);
    for (const path of [`orders/${o.id}/reprocess`, `items/${item.id}/unlink`, `items/${item.id}/ignore`, `connections/${a.conn}/scan`, `connections/${a.conn}/import`, `connections/${a.conn}/auto-link`]) await b.owner.post(`/api/marketplaces/${path}`).set(H).send({}).expect(404);
    await b.owner.post(`/api/marketplaces/orders/${o.id}/resolve`).set(H).send({ note: 'invasão' }).expect(404);
    await b.owner.post('/api/marketplaces/stock/sync').set(H).send({ connectionId: a.conn }).expect(404);
    await b.owner.post(`/api/marketplaces/items/${item.id}/link`).set(H).send({ productId: idB }).expect(404);
    expect((await b.owner.get(`/api/marketplaces/stock?connectionId=${a.conn}`).expect(200)).body.total).toBe(0);
    await b.owner.get(`/api/integrations/connections/${a.conn}`).expect(404);
    expect(JSON.stringify((await b.owner.get('/api/marketplaces/overview').expect(200)).body)).not.toContain(a.acc.company);
    // o papel da aplicação, sem contexto de empresa, não enxerga as tabelas novas
    const appRole = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
    expect(await appRole.externalOrderEvent.count()).toBe(0);
    expect(await appRole.channelItemLink.count()).toBe(0);
    await expect(appRole.$queryRaw`SELECT 1 FROM channel_stock_changes`).rejects.toThrow(/permission denied/);
    await appRole.$disconnect();
    expect(await balance(a, id)).toMatchObject({ reserved: 1 });
    expect(await balance(b, idB)).toMatchObject({ onHand: 9, reserved: 0 });
  });

  it('agenda: lê pedidos a cada poucos minutos e o catálogo uma vez por dia', async () => {
    const { t } = await ready('age', 1);
    await admin.$executeRaw`DELETE FROM background_jobs WHERE connection_id = ${t.conn}::uuid`;
    const base = new Date('2031-01-01T12:00:00Z');
    await worker.schedule(base);
    await worker.schedule(new Date(base.getTime() + 60_000));
    await worker.schedule(new Date(base.getTime() + 6 * 60_000));
    const jobs = await admin.backgroundJob.groupBy({ by: ['type'], where: { connectionId: t.conn }, _count: true });
    expect(Object.fromEntries(jobs.map((j) => [j.type, j._count]))).toEqual({ 'channel.scan': 1, 'connection.reconcile': 2, 'channel.sync': 2 });
  });
});

import { ConnectionContext } from './connector';
import { LojexaConnector, lojexaMarketplace, lojexaPlatform } from './lojexa.connector';

const ctx: ConnectionContext = { tenantId: 'tenant', connectionId: 'connection', externalAccountId: null, config: {}, credentials: { apiKey: 'lj_live_secret-key-123' } };
const TIKTOK_VARIATION = '1729384756102938475'; // 19 dígitos: como número perderia os últimos

describe('LOJEXA: ligar anúncios pelo ERP', () => {
  const connector = new LojexaConnector();
  let fetchMock: jest.SpyInstance;
  beforeEach(() => { fetchMock = jest.spyOn(global, 'fetch'); });
  afterEach(() => fetchMock.mockRestore());
  const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const sent = (i = 0) => ({ url: new URL(String(fetchMock.mock.calls[i][0])), init: fetchMock.mock.calls[i][1] as RequestInit });

  it('traduz o canal nos dois sentidos', () => {
    for (const m of ['SHOPEE', 'MERCADO_LIVRE', 'TIKTOK_SHOP', 'MAGALU', 'SHEIN']) expect(lojexaMarketplace(lojexaPlatform(m))).toBe(m);
    expect(lojexaPlatform('MERCADO_LIVRE')).toBe('mercadolivre'); expect(lojexaPlatform('TIKTOK_SHOP')).toBe('tiktok');
  });

  it('grava o vínculo com a loja, o anúncio, a variação como texto e o pacote', async () => {
    fetchMock.mockResolvedValueOnce(reply({ success: true, data: { id: 77, master_sku: 'CAM-M', platform: 'tiktok', platform_sku: 'CAM-M-TT', platform_product_id: '555', platform_sku_id: TIKTOK_VARIATION, store_id: 12, store_name: 'Loja TT', quantity_factor: 3, created: true } }, 201));
    const r = await connector.saveListingLink(ctx, { itemExternalId: 'CAM-M', marketplace: 'TIKTOK_SHOP', platformSku: 'CAM-M-TT', storeId: '12', listingId: '555', variationId: TIKTOK_VARIATION, quantityFactor: 3 });
    const { url, init } = sent();
    expect(url.pathname).toBe('/api/v1/mapeamentos'); expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ sku: 'CAM-M', platform: 'tiktok', platform_sku: 'CAM-M-TT', quantity_factor: 3, store_id: 12, platform_product_id: '555', platform_sku_id: TIKTOK_VARIATION });
    expect(String(init.body)).toContain(`"${TIKTOK_VARIATION}"`);
    expect(r).toEqual({ ok: true, data: { externalId: '77', itemExternalId: 'CAM-M', marketplace: 'TIKTOK_SHOP', storeId: '12', storeName: 'Loja TT', listingId: '555', variationId: TIKTOK_VARIATION, listingSku: 'CAM-M-TT', quantityFactor: 3 } });
  });

  it('não chama a LOJEXA com quantidade por anúncio fora de 1 a 1000', async () => {
    const r = await connector.saveListingLink(ctx, { itemExternalId: 'A', marketplace: 'SHOPEE', platformSku: 'A', quantityFactor: 0 });
    expect(r.ok).toBe(false); expect(fetchMock).not.toHaveBeenCalled();
  });

  it('explica as recusas em palavras', async () => {
    fetchMock.mockResolvedValueOnce(reply({ success: false, error: { code: 'MAPPING_CONFLICT', message: 'x', details: { master_sku: 'OUTRO-SKU' } } }, 409));
    const conflict = await connector.saveListingLink(ctx, { itemExternalId: 'A', marketplace: 'SHOPEE', platformSku: 'A', storeId: '1' });
    expect(conflict).toMatchObject({ ok: false, code: 'VALIDATION' }); expect(!conflict.ok && conflict.message).toContain('OUTRO-SKU');

    fetchMock.mockResolvedValueOnce(reply({ success: false, error: { code: 'INSUFFICIENT_SCOPE' } }, 403));
    const scope = await connector.saveListingLink(ctx, { itemExternalId: 'A', marketplace: 'SHOPEE', platformSku: 'A', storeId: '1' });
    expect(!scope.ok && scope.message).toContain('manage:mappings');

    fetchMock.mockResolvedValueOnce(reply({ success: false, error: { code: 'SKU_NOT_FOUND' } }, 404));
    const missing = await connector.saveListingLink(ctx, { itemExternalId: 'A', marketplace: 'SHOPEE', platformSku: 'A', storeId: '1' });
    expect(!missing.ok && missing.message).toContain('não existe na LOJEXA');
  });

  it('remove o vínculo pelo id', async () => {
    fetchMock.mockResolvedValueOnce(reply({ success: true, data: { deleted_id: 77 } }));
    expect(await connector.removeListingLink(ctx, { externalId: '77' })).toEqual({ ok: true, data: { removed: true } });
    expect(sent().url.pathname).toBe('/api/v1/mapeamentos/77'); expect(sent().init.method).toBe('DELETE');
    expect((await connector.removeListingLink(ctx, { externalId: '../x' })).ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

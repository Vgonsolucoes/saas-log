import { lojexaInvoice, normalizeLojexaOrder } from '../integrations/lojexa.connector';
import { marketplaceInvoiceBlock } from './marketplace-invoice';

const KEY = '35261012345678000195550010000015321000015320';
const order = (invoice: unknown, items: unknown[] = [{ sku: 'A', master_sku: 'A', quantity: 1, unit_price: 10 }]) => normalizeLojexaOrder({
  id: 9, channel: 'shopee', channel_order_id: '2512ABC', store: { id: 1, name: 'Loja' }, status: { channel: 'READY_TO_SHIP' }, paid_at: '2026-12-01T10:00:00Z', items, invoice,
})!;

describe('NF-e de pedidos da LOJEXA', () => {
  it('lê a nota informada no pedido e só aceita chave de 44 dígitos', () => {
    expect(order({ status: 'issued', number: '1532', series: '1', key: KEY, issued_at: '2026-12-01T12:00:00Z', source: 'lojexa' }).details!.invoice)
      .toEqual({ status: 'issued', number: '1532', series: '1', key: KEY, issuedAt: '2026-12-01T12:00:00Z', source: 'lojexa' });
    expect(lojexaInvoice({ status: null, number: null, series: null, key: null })).toBeUndefined();
    expect(lojexaInvoice({ number: '1', key: '123' })).toBeUndefined();
    expect(order(null).details!.invoice).toBeUndefined();
  });

  it('conta os brindes', () => {
    expect(order(null, [{ sku: 'A', quantity: 1, unit_price: 10 }, { sku: 'B', quantity: 1, unit_price: 0, is_gift: true }]).details!.giftItems).toBe(1);
    expect(order(null).details!.giftItems).toBeUndefined();
  });

  it('não deixa emitir uma segunda nota para o mesmo pedido', () => {
    const why = marketplaceInvoiceBlock({ payload: order({ status: 'issued', number: '1532', series: '1', key: KEY, source: 'lojexa' }), sharedBuyer: true });
    expect(why).toContain('nº 1532 série 1'); expect(why).toContain('LOJEXA'); expect(why).toContain(KEY);
    // nota cancelada no hub: volta a poder emitir (se o cliente permitir)
    expect(marketplaceInvoiceBlock({ payload: order({ status: 'cancelled', key: KEY }), sharedBuyer: false })).toBeNull();
  });

  it('não deixa emitir para o cadastro geral da loja', () => {
    const why = marketplaceInvoiceBlock({ payload: order(null), sharedBuyer: true, orderNumber: '2512ABC' });
    expect(why).toContain('2512ABC'); expect(why).toContain('cadastro geral da loja');
    expect(marketplaceInvoiceBlock({ payload: order(null), sharedBuyer: false })).toBeNull();
    expect(marketplaceInvoiceBlock({ payload: undefined, sharedBuyer: false })).toBeNull();
  });
});

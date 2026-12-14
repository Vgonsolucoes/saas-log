import { buildChave } from './chave';
import { syncExternalInvoice } from './external-invoice';
import { externalInvoiceStatus, externalOrigin } from './marketplace-invoice';

const CNPJ = '11222333000181';
const KEY = buildChave({ uf: 'SP', issuedAt: new Date('2026-10-23T12:00:00Z'), cnpj: CNPJ, series: 2, number: 1532 });
const origin = { origin: 'LOJEXA', connectionId: 'conn', externalOrderId: 'ext', orderNumber: 'SHP-1' };

/** Banco em memória só com o que a função usa. */
function fakeTx(docs: Record<string, unknown>[] = []) {
  const tx = {
    docs,
    fiscalDocument: {
      findUnique: async ({ where }: { where: { tenantId_accessKey: { accessKey: string } } }) => docs.find((d) => d.accessKey === where.tenantId_accessKey.accessKey) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => { const d = { id: `doc${docs.length + 1}`, ...data }; docs.push(d); return d; },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => Object.assign(docs.find((d) => d.id === where.id)!, data),
    },
    establishment: { findMany: async () => [{ id: 'est1', cnpj: '11.222.333/0001-81', name: 'Loja Matriz' }] },
  };
  return tx as unknown as Parameters<typeof syncExternalInvoice>[0] & { docs: Record<string, unknown>[] };
}

describe('NF-e emitida pelo hub entra no ERP como emitida', () => {
  it('lê a situação informada pelo hub', () => {
    expect(externalInvoiceStatus('issued')).toBe('AUTHORIZED');
    expect(externalInvoiceStatus(undefined)).toBe('AUTHORIZED');
    expect(externalInvoiceStatus('cancelled')).toBe('CANCELLED');
    for (const s of ['denied', 'rejected', 'pending', 'processing', 'error']) expect(externalInvoiceStatus(s)).toBeNull();
    expect(externalOrigin({ origin: 'LOJEXA' })).toEqual({ origin: 'LOJEXA' });
    expect(externalOrigin({ xmlPath: 'x' })).toBeNull();
  });

  it('cria a nota autorizada com número, série e estabelecimento tirados da chave', async () => {
    const tx = fakeTx();
    const r = await syncExternalInvoice(tx, { tenantId: 't', salesOrderId: 'so1', invoice: { key: KEY, status: 'issued', number: '1532', series: '2', issuedAt: '2026-10-23T09:12:44-03:00', source: 'lojexa' }, origin, total: 99.9 });
    expect(r).toBe('created');
    expect(tx.docs[0]).toMatchObject({ direction: 'EXIT', model: '55', status: 'AUTHORIZED', accessKey: KEY, series: 2, number: 1532, establishmentId: 'est1', salesOrderId: 'so1', totalInvoice: '99.90', authenticity: 'UNVERIFIED' });
    expect(externalOrigin(tx.docs[0].providerState)).toMatchObject({ origin: 'LOJEXA', source: 'lojexa', hubStatus: 'issued' });
    // a mesma leitura de novo não muda nada
    expect(await syncExternalInvoice(tx, { tenantId: 't', salesOrderId: 'so1', invoice: { key: KEY, status: 'issued' }, origin })).toBe('unchanged');
  });

  it('acompanha o cancelamento feito no hub', async () => {
    const tx = fakeTx();
    await syncExternalInvoice(tx, { tenantId: 't', salesOrderId: 'so1', invoice: { key: KEY, status: 'issued' }, origin });
    expect(await syncExternalInvoice(tx, { tenantId: 't', salesOrderId: 'so1', invoice: { key: KEY, status: 'cancelled' }, origin })).toBe('updated');
    expect(tx.docs[0].status).toBe('CANCELLED');
  });

  it('ignora chave inválida, nota negada, CNPJ de outra empresa e nota do próprio ERP', async () => {
    const tx = fakeTx([{ id: 'erp', accessKey: KEY, direction: 'EXIT', salesOrderId: 'so1', status: 'AUTHORIZED', providerState: {} }]);
    expect(await syncExternalInvoice(tx, { tenantId: 't', salesOrderId: 'so1', invoice: { key: KEY, status: 'cancelled' }, origin })).toBe('skipped');
    expect(tx.docs[0].status).toBe('AUTHORIZED');
    const empty = fakeTx();
    expect(await syncExternalInvoice(empty, { tenantId: 't', salesOrderId: 'so1', invoice: { key: KEY.slice(0, 43) + ((Number(KEY[43]) + 1) % 10), status: 'issued' }, origin })).toBe('skipped');
    expect(await syncExternalInvoice(empty, { tenantId: 't', salesOrderId: 'so1', invoice: { key: KEY, status: 'denied' }, origin })).toBe('skipped');
    const other = buildChave({ uf: 'SP', issuedAt: new Date('2026-10-23T12:00:00Z'), cnpj: '99888777000166', series: 1, number: 5 });
    expect(await syncExternalInvoice(empty, { tenantId: 't', salesOrderId: 'so1', invoice: { key: other, status: 'issued' }, origin })).toBe('skipped');
    expect(empty.docs).toHaveLength(0);
  });
});

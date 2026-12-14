'use client';

import Link from 'next/link';
import { Link2 } from 'lucide-react';
import { useState } from 'react';
import { Alert, Dialog, Skeleton, useUi } from '@/components/ui';
import { api } from '@/lib/api';
import { brl, ORDER_STATUS } from '@/lib/format';
import { LEDGER, useLive, when } from '../shared';

interface Detail {
  id: string; marketplaceLabel: string; orderNumber: string; status: string; externalStatus: string | null; statusLabel: string | null; reason: string | null; storeName: string | null; orderedAt: string | null; channelUpdatedAt: string | null;
  total: string | null; discount: string | null; shippingFee: string | null; carrier: string | null; trackingCode: string | null; buyer: string | null; cancelReason: string | null; canFetchOriginal: boolean; canLinkListings: boolean;
  invoice: { status?: string; number?: string; series?: string; key?: string; issuedAt?: string; source?: string } | null; giftItems: number;
  salesOrder: { id: string; number: number; status: string } | null;
  items: { sku: string | null; title: string | null; quantity: number; unitPrice: number; externalItemId: string; unlinkedListing: boolean; product: { id: string; sku: string; name: string } | null }[];
  events: { id: string; externalStatus: string | null; statusLabel: string | null; status: string; reason: string | null; createdAt: string }[];
}
interface Original { readAt: string; order: { status: string; total?: number; details?: { statusLabel?: string; channelStatus?: string; tracking?: string }; items: unknown[] } }

/** Detalhe do pedido: itens, histórico, consulta ao vivo no canal e tratamento da pendência. */
export function OrderDialog({ id, manage, onClose, onChanged }: { id: string; manage: boolean; onClose: () => void; onChanged: () => void }) {
  const ui = useUi();
  const { data: o, error, reload } = useLive<Detail>(`/marketplaces/orders/${id}`);
  const [orig, setOrig] = useState<Original | null>(null);
  const [busy, setBusy] = useState('');
  const [linking, setLinking] = useState<{ index: number; sku: string; factor: string } | null>(null);
  const linkListing = () => linking && run('l', async () => {
    const factor = Number(linking.factor.trim() || '1');
    if (!Number.isInteger(factor) || factor < 1 || factor > 1000) throw new Error('Unidades por venda: um número inteiro de 1 a 1000.');
    const r = await api<{ order: { status: string; reason: string | null } }>(`/marketplaces/orders/${id}/link-listing`, 'POST', { index: linking.index, sku: linking.sku.trim(), quantityFactor: factor });
    setLinking(null);
    if (r.order.status === 'NEEDS_ATTENTION') ui.toast.info(`Anúncio ligado na LOJEXA. O pedido continua pendente: ${r.order.reason ?? 'veja o motivo.'}`); else ui.toast.ok('Anúncio ligado na LOJEXA e pedido processado.');
    await reload(); onChanged();
  });
  const run = async (k: string, fn: () => Promise<void>) => { setBusy(k); try { await fn(); } catch (e) { ui.toast.error((e as Error).message); } setBusy(''); };

  const reprocess = () => run('r', async () => {
    const r = await api<{ status: string; reason: string | null }>(`/marketplaces/orders/${id}/reprocess`, 'POST', {});
    if (r.status === 'NEEDS_ATTENTION') ui.toast.info(r.reason ?? 'O pedido continua pendente.'); else ui.toast.ok('Pedido processado.');
    await reload(); onChanged();
  });
  const resolve = async () => {
    const note = await ui.prompt({ title: 'Marcar como resolvido', label: 'O que foi feito', required: true, multiline: true, message: 'Use quando a pendência já foi tratada por fora. Ela só volta se a situação mudar no marketplace.' });
    if (note) await run('s', async () => { await api(`/marketplaces/orders/${id}/resolve`, 'POST', { note }); ui.toast.ok('Pendência encerrada.'); await reload(); onChanged(); });
  };

  return (
    <Dialog wide title={o ? `${o.marketplaceLabel} · ${o.orderNumber}` : 'Pedido'} onClose={onClose}>
      <div className="modal-body">
        {error && <Alert kind="error">{error}</Alert>}
        {!o && !error && <Skeleton rows={5} />}
        {o && (
          <>
            {o.giftItems > 0 && <Alert kind="warn">{o.giftItems === 1 ? 'Um item é brinde' : `${o.giftItems} itens são brindes`} (preço zero no canal): na nota fiscal ele vai como bonificação, não como venda.</Alert>}
            {o.reason && <Alert kind={o.status === 'NEEDS_ATTENTION' ? 'warn' : 'info'}>{o.reason}</Alert>}
            <div className="grid cols-2" style={{ marginBottom: 12 }}>
              <div>
                <div><span className="muted">No marketplace:</span> {o.statusLabel ?? o.externalStatus ?? '—'}{o.cancelReason && ` (${o.cancelReason})`}</div>
                <div><span className="muted">No ERP:</span> {LEDGER[o.status]?.[0] ?? o.status}{o.salesOrder && <> · venda {o.salesOrder.number} ({ORDER_STATUS[o.salesOrder.status] ?? o.salesOrder.status})</>}</div>
                <div><span className="muted">Data do pedido:</span> {when(o.orderedAt)}</div>
                <div><span className="muted">Última mudança no canal:</span> {when(o.channelUpdatedAt)}</div>
              </div>
              <div>
                <div><span className="muted">Loja:</span> {o.storeName ?? '—'}</div>
                <div><span className="muted">Comprador:</span> {o.buyer ?? 'não informado pelo canal'}</div>
                <div><span className="muted">Frete:</span> {brl(o.shippingFee)} · <span className="muted">Desconto:</span> {brl(o.discount)}</div>
                <div><span className="muted">NF-e:</span> {o.invoice?.key ? <>nº {o.invoice.number ?? '—'}{o.invoice.series && ` série ${o.invoice.series}`} · {o.invoice.source === 'lojexa' ? 'emitida pela LOJEXA' : o.invoice.source === 'externa' ? 'emitida por outro sistema' : 'emitida fora do ERP'}{o.invoice.status === 'cancelled' && ' (cancelada)'}<div className="muted mono" style={{ fontSize: '0.78rem' }}>{o.invoice.key}</div></> : 'não informada pelo canal'}</div>
                <div><span className="muted">Rastreio:</span> {o.trackingCode ? `${o.carrier ? `${o.carrier} · ` : ''}${o.trackingCode}` : '—'}</div>
              </div>
            </div>
            <div className="table-wrap"><table>
              <thead><tr><th>Item do anúncio</th><th>Produto do ERP</th><th className="num">Qtd.</th><th className="num">Unitário</th></tr></thead>
              <tbody>{o.items.map((i, n) => (
                <tr key={n}>
                  <td>{i.title ?? '—'}<div className="muted mono" style={{ fontSize: '0.78rem' }}>{i.sku ?? i.externalItemId}</div></td>
                  <td>{i.product ? <Link href={`/produtos/${i.product.id}`}>{i.product.sku} — {i.product.name}</Link> : <Link href={`/marketplaces/produtos?q=${encodeURIComponent(i.sku ?? '')}`} className="badge warn">Sem associação</Link>}
                    {manage && o.canLinkListings && i.unlinkedListing && !i.product && (linking?.index === n
                      ? <div className="row" style={{ gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
                          <input className="input" style={{ width: 170 }} placeholder="SKU do produto" value={linking.sku} onChange={(e) => setLinking({ ...linking, sku: e.target.value })} autoFocus />
                          <input className="input" style={{ width: 90 }} type="number" min={1} max={1000} title="Unidades do produto por venda do anúncio (pacote com 3 = 3)" value={linking.factor} onChange={(e) => setLinking({ ...linking, factor: e.target.value })} />
                          <button className={`btn sm primary ${busy === 'l' ? 'loading' : ''}`} disabled={!!busy || !linking.sku.trim()} onClick={linkListing}>Ligar</button>
                          <button className="btn sm" disabled={!!busy} onClick={() => setLinking(null)}>Cancelar</button>
                          <div className="muted" style={{ fontSize: '0.78rem', width: '100%' }}>SKU do produto no ERP (ou o SKU da LOJEXA) e quantas unidades cada venda do anúncio baixa.</div>
                        </div>
                      : <div><button className="btn sm ghost" style={{ marginTop: 4 }} disabled={!!busy} title="Liga este anúncio a um produto na LOJEXA, sem abrir o painel dela" onClick={() => setLinking({ index: n, sku: i.sku ?? '', factor: '1' })}><Link2 size={14} /> Ligar anúncio</button></div>)}
                  </td>
                  <td className="num">{i.quantity}</td><td className="num">{brl(i.unitPrice)}</td>
                </tr>
              ))}</tbody>
              <tfoot><tr><td colSpan={3} className="num"><strong>Total</strong></td><td className="num"><strong>{brl(o.total)}</strong></td></tr></tfoot>
            </table></div>
            {orig && <Alert kind="info">No canal agora ({when(orig.readAt)}): <strong>{orig.order.details?.statusLabel ?? orig.order.status}</strong>, {orig.order.items.length} item(ns){orig.order.total != null && <>, total {brl(orig.order.total)}</>}{orig.order.details?.tracking && <>, rastreio {orig.order.details.tracking}</>}.</Alert>}
            <h3 style={{ marginTop: 14 }}>Histórico</h3>
            {o.events.length === 0 && <p className="muted">Sem mudanças registradas.</p>}
            <ul style={{ margin: 0, paddingLeft: 18 }}>{o.events.map((e) => <li key={e.id}>{when(e.createdAt)} — {e.statusLabel ?? e.externalStatus ?? '—'} · {LEDGER[e.status]?.[0] ?? e.status}{e.reason && <span className="muted"> · {e.reason}</span>}</li>)}</ul>
          </>
        )}
      </div>
      <div className="modal-foot">
        {o?.canFetchOriginal && <button className={`btn ${busy === 'o' ? 'loading' : ''}`} disabled={!!busy} onClick={() => run('o', async () => setOrig(await api<Original>(`/marketplaces/orders/${id}/original`)))}>Consultar no canal</button>}
        {manage && o?.status === 'NEEDS_ATTENTION' && <><button className="btn" disabled={!!busy} onClick={resolve}>Marcar como resolvido</button><button className={`btn primary ${busy === 'r' ? 'loading' : ''}`} disabled={!!busy} onClick={reprocess}>Reprocessar</button></>}
        <button className="btn" onClick={onClose}>Fechar</button>
      </div>
    </Dialog>
  );
}

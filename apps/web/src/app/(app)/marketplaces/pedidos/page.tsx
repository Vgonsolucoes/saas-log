'use client';

import { RefreshCw, Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { MarketplaceLogo } from '@/components/marketplace-logo';
import { Alert, EmptyState, Pager, Skeleton, useUi } from '@/components/ui';
import { api } from '@/lib/api';
import { brl, ORDER_STATUS } from '@/lib/format';
import { useSession } from '@/lib/session';
import { FilterSelect, isLive, LEDGER, MarketplacesHeader, qs, useLive, when, type Conn, type Option } from '../shared';
import { OrderDialog } from './order-dialog';

interface Row {
  id: string; marketplace: string; marketplaceLabel: string; orderNumber: string; status: string; externalStatus: string | null; statusLabel: string | null; reason: string | null; storeName: string | null; orderedAt: string | null;
  total: number | null; buyer: string | null; salesOrderId: string | null; salesOrderNumber: number | null; salesOrderStatus: string | null; trackingCode: string | null;
}
interface List { total: number; page: number; pageSize: number; items: Row[]; marketplaces: Option[] }

export default function MarketplaceOrdersPage() {
  const ui = useUi();
  const manage = useSession().can('integrations.manage');
  const [f, setF] = useState({ q: '', marketplace: '', status: '', from: '', to: '' });
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<typeof f>) => { setF((x) => ({ ...x, ...p })); setPage(1); };
  useEffect(() => { const s = new URLSearchParams(window.location.search).get('status'); if (s && LEDGER[s]) setF((x) => ({ ...x, status: s })); }, []);
  const { data, error, reload } = useLive<List>(`/marketplaces/orders?${qs({ ...f, q: f.q.trim(), page })}`, 60_000);

  async function importNow() {
    setBusy(true);
    try {
      const conns = (await api<Conn[]>('/integrations/connections')).filter(isLive);
      if (!conns.length) throw new Error('Nenhuma conexão ativa. Ative uma em Conexões.');
      for (const c of conns) await api(`/marketplaces/connections/${c.id}/import`, 'POST', {});
      ui.toast.ok('Busca iniciada. Os pedidos aparecem aqui em instantes.');
      setTimeout(() => void reload(), 6000);
    } catch (e) { ui.toast.error((e as Error).message); }
    setBusy(false);
  }

  return (
    <>
      <MarketplacesHeader description="Cada pedido pago vira um pedido de venda do ERP, com reserva de estoque. O que não pôde entrar fica aqui com o motivo." actions={manage && <button className={`btn ${busy ? 'loading' : ''}`} disabled={busy} onClick={importNow}><RefreshCw aria-hidden />Buscar pedidos agora</button>} />
      {error && <Alert kind="error">{error}</Alert>}
      <div className="toolbar">
        <div className="search"><Search aria-hidden /><input aria-label="Buscar pedido" placeholder="Pedido, produto, SKU ou rastreio" value={f.q} onChange={(e) => set({ q: e.target.value })} /></div>
        <FilterSelect label="Marketplace" all="Todos os marketplaces" value={f.marketplace} options={data?.marketplaces ?? []} onChange={(marketplace) => set({ marketplace })} />
        <FilterSelect label="Situação" all="Todas as situações" value={f.status} options={Object.entries(LEDGER).map(([value, [label]]) => ({ value, label }))} onChange={(status) => set({ status })} />
        <input type="date" aria-label="De" value={f.from} onChange={(e) => set({ from: e.target.value })} style={{ width: 'auto' }} />
        <input type="date" aria-label="Até" value={f.to} onChange={(e) => set({ to: e.target.value })} style={{ width: 'auto' }} />
      </div>
      {!data && !error && <Skeleton rows={6} />}
      {data?.items.length === 0 && <EmptyState title="Nenhum pedido encontrado">Ajuste os filtros ou busque os pedidos agora.</EmptyState>}
      {data && data.items.length > 0 && (
        <section className="card">
          <div className="table-wrap"><table>
            <thead><tr><th>Pedido</th><th>Data</th><th>Comprador</th><th className="num">Total</th><th>No marketplace</th><th>No ERP</th><th /></tr></thead>
            <tbody>{data.items.map((o) => (
              <tr key={o.id}>
                <td><span className="row" style={{ gap: 8, flexWrap: 'nowrap' }}><MarketplaceLogo provider={o.marketplace} name={o.marketplaceLabel} size={26} /><span><strong>{o.orderNumber}</strong><span className="muted" style={{ display: 'block', fontSize: '0.8rem' }}>{o.marketplaceLabel}{o.storeName && ` · ${o.storeName}`}</span></span></span></td>
                <td>{when(o.orderedAt)}</td><td>{o.buyer ?? '—'}</td><td className="num">{brl(o.total)}</td>
                <td>{o.statusLabel ?? o.externalStatus ?? '—'}{o.trackingCode && <div className="muted mono" style={{ fontSize: '0.78rem' }}>{o.trackingCode}</div>}</td>
                <td>
                  <span className={`badge ${LEDGER[o.status]?.[1] ?? ''}`}>{LEDGER[o.status]?.[0] ?? o.status}</span>
                  {o.salesOrderId && <div style={{ fontSize: '0.82rem' }}>Venda {o.salesOrderNumber} · {ORDER_STATUS[o.salesOrderStatus ?? ''] ?? o.salesOrderStatus}</div>}
                  {o.reason && <div className="muted" style={{ fontSize: '0.8rem', maxWidth: 320 }}>{o.reason}</div>}
                </td>
                <td className="actions"><button className="btn sm" onClick={() => setOpen(o.id)}>Detalhes</button></td>
              </tr>
            ))}</tbody>
          </table></div>
          <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} />
        </section>
      )}
      {open && <OrderDialog id={open} manage={manage} onClose={() => setOpen(null)} onChanged={() => void reload()} />}
    </>
  );
}

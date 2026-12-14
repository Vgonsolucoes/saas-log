'use client';

import { RefreshCw, Search } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Alert, EmptyState, Pager, Skeleton, useUi } from '@/components/ui';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';
import { FilterSelect, isLive, MarketplacesHeader, qs, useLive, Views, when, type Conn, type Option } from '../shared';

interface Row {
  id: string; connectionId: string; connectionLabel: string; productId: string; sku: string; name: string; available: number; reserved: number; target: number; announced: number | null; divergent: boolean; stockSync: boolean;
  syncStatus: string | null; syncError: string | null; lastSyncAt: string | null; checkedAt: string | null; stores: { marketplaceLabel: string; storeName: string | null; quantityFactor: number; pushEnabled: boolean | null }[];
}
interface Preview { connectionId: string; label: string; linked: number; change: number; toZero: number }
interface List { total: number; page: number; pageSize: number; counts: Record<string, number>; items: Row[]; preview: Preview[]; marketplaces: Option[] }
const VIEWS = [['', 'Todos'], ['DIVERGENT', 'Divergentes'], ['PENDING', 'Envio pendente'], ['ERROR', 'Com erro'], ['OK', 'Iguais']] as const;
const SYNC: Record<string, [string, string]> = { OK: ['Conferido', 'ok'], PENDING: ['Pendente', 'warn'], ERROR: ['Erro', 'danger'], BLOCKED: ['Bloqueado', 'danger'] };

export default function MarketplaceStockPage() {
  const ui = useUi();
  const manage = useSession().can('integrations.manage');
  const [f, setF] = useState({ view: '', q: '', marketplace: '' });
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState('');
  const set = (p: Partial<typeof f>) => { setF((x) => ({ ...x, ...p })); setPage(1); };
  useEffect(() => { const v = new URLSearchParams(window.location.search).get('view'); if (VIEWS.some(([k]) => k === v)) setF((x) => ({ ...x, view: v! })); }, []);
  const { data, error, reload } = useLive<List>(`/marketplaces/stock?${qs({ ...f, q: f.q.trim(), page })}`, 30_000);

  const run = async (key: string, fn: () => Promise<string>) => { setBusy(key); try { ui.toast.ok(await fn()); } catch (e) { ui.toast.error((e as Error).message); } setBusy(''); await reload(); };
  const syncAll = () => run('all', async () => {
    const conns = (await api<Conn[]>('/integrations/connections')).filter(isLive);
    if (!conns.length) throw new Error('Nenhuma conexão ativa. Ative uma em Conexões.');
    for (const c of conns) await api('/marketplaces/stock/sync', 'POST', { connectionId: c.id });
    setTimeout(() => void reload(), 5000);
    return 'Conferência iniciada em todas as conexões.';
  });
  const syncOne = (r: Row) => run(r.id, async () => { await api('/marketplaces/stock/sync', 'POST', { connectionId: r.connectionId, productIds: [r.productId] }); setTimeout(() => void reload(), 4000); return 'Conferência deste produto iniciada.'; });

  async function turnOn(p: Preview) {
    const ok = await ui.confirm({
      title: `Ligar o envio de estoque — ${p.label}`, danger: p.toZero > 0, confirmLabel: 'Ligar envio',
      message: <>O ERP passa a mandar no estoque dos anúncios. Agora, dos {p.linked} produto(s) associado(s), <strong>{p.change} vão mudar de saldo</strong> e <strong>{p.toZero} vão para zero</strong>. A mudança é feita na conta real e chega aos marketplaces em seguida.</>,
    });
    if (ok) await run('on', async () => { await api(`/integrations/connections/${p.connectionId}/config`, 'PUT', { stockSync: true }); try { await api('/marketplaces/stock/sync', 'POST', { connectionId: p.connectionId }); } catch { /* conexão pausada: envia quando for ativada */ } setTimeout(() => void reload(), 5000); return 'Envio de estoque ligado.'; });
  }

  return (
    <>
      <MarketplacesHeader description="O saldo do ERP é o que vale. Toda venda, entrada, ajuste, cancelamento ou transferência atualiza os anúncios ligados ao produto."
        actions={manage && <button className={`btn primary ${busy === 'all' ? 'loading' : ''}`} disabled={!!busy} onClick={syncAll}><RefreshCw aria-hidden />Conferir e sincronizar</button>} />
      {error && <Alert kind="error">{error}</Alert>}
      {data?.preview.map((p) => (
        <Alert key={p.connectionId} kind="warn">
          <strong>{p.label}: envio de estoque desligado.</strong> O ERP só confere, não altera os anúncios. Se ligar agora, {p.change} produto(s) mudam de saldo e {p.toZero} vão para zero.
          {manage && <div style={{ marginTop: 8 }}><button className="btn sm" disabled={!!busy} onClick={() => turnOn(p)}>Ligar envio…</button></div>}
        </Alert>
      ))}
      <div className="toolbar"><Views value={f.view} views={VIEWS} counts={data?.counts} onChange={(view) => set({ view })} /></div>
      <div className="toolbar">
        <div className="search"><Search aria-hidden /><input aria-label="Buscar produto" placeholder="Produto ou SKU" value={f.q} onChange={(e) => set({ q: e.target.value })} /></div>
        <FilterSelect label="Marketplace" all="Todos os marketplaces" value={f.marketplace} options={data?.marketplaces ?? []} onChange={(marketplace) => set({ marketplace })} />
      </div>
      {!data && !error && <Skeleton rows={6} />}
      {data?.items.length === 0 && <EmptyState title="Nada por aqui" action={data.counts.total ? undefined : <Link className="btn" href="/marketplaces/produtos">Associar produtos</Link>}>{data.counts.total ? 'Mude o filtro para ver os outros produtos.' : 'Associe os anúncios aos produtos do ERP para controlar o estoque.'}</EmptyState>}
      {data && data.items.length > 0 && (
        <section className="card">
          <div className="table-wrap"><table>
            <thead><tr><th>Produto</th><th>Onde está anunciado</th><th className="num">Disponível no ERP</th><th className="num">Reservado</th><th className="num">Deve anunciar</th><th className="num">Anunciado</th><th>Sincronização</th><th /></tr></thead>
            <tbody>{data.items.map((r) => (
              <tr key={r.id}>
                <td><Link href={`/produtos/${r.productId}`}>{r.name}</Link><div className="muted mono" style={{ fontSize: '0.78rem' }}>{r.sku}</div></td>
                <td style={{ fontSize: '0.84rem' }}>{r.stores.length === 0 ? <span className="muted">{r.connectionLabel}, sem anúncio ligado</span> : r.stores.map((s, i) => <div key={i}>{s.marketplaceLabel}{s.storeName && ` · ${s.storeName}`}{s.quantityFactor !== 1 && <span className="muted"> (pacote de {s.quantityFactor})</span>}{s.pushEnabled === false && <span className="badge warn" style={{ marginLeft: 4 }} title="O saldo chega à LOJEXA, mas ela não repassa a esta loja. Ligue o envio de estoque da loja no painel da LOJEXA.">não repassado</span>}</div>)}</td>
                <td className="num">{r.available}</td><td className="num">{r.reserved}</td><td className="num"><strong>{r.target}</strong></td>
                <td className="num">{r.announced ?? '—'}{r.divergent && <div><span className="badge danger">divergente</span></div>}</td>
                <td>{r.syncStatus ? <span className={`badge ${SYNC[r.syncStatus]?.[1] ?? ''}`}>{SYNC[r.syncStatus]?.[0] ?? r.syncStatus}</span> : <span className="muted">{r.checkedAt ? 'Só conferência' : 'Ainda não conferido'}</span>}
                  {r.syncError && <div className="muted" style={{ fontSize: '0.8rem', maxWidth: 260 }}>{r.syncError}</div>}<div className="muted" style={{ fontSize: '0.76rem' }}>{when(r.checkedAt)}</div></td>
                <td className="actions">{manage && <button className={`btn sm ${busy === r.id ? 'loading' : ''}`} disabled={!!busy} onClick={() => syncOne(r)}>Conferir</button>}</td>
              </tr>
            ))}</tbody>
          </table></div>
          <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} />
        </section>
      )}
    </>
  );
}

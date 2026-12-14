'use client';

import { Ban, Boxes, CircleDollarSign, Clock, Link2Off, Package, Scale, Search, ShoppingCart } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { MarketplaceLogo } from '@/components/marketplace-logo';
import { Alert, EmptyState, Skeleton, StatCard } from '@/components/ui';
import { brl } from '@/lib/format';
import { DailySales, type Point } from './daily-sales';
import { CONN_STATUS, dayAgo, FilterSelect, LEDGER, MarketplacesHeader, qs, useLive, when, type Option } from './shared';

interface Overview {
  generatedAt: string; totals: { orders: number; revenue: number; waiting: number; unpaid: number; cancelled: number; returned: number };
  byMarketplace: { marketplace: string; label: string; orders: number; revenue: number; waiting: number; unpaid: number; cancelled: number; returned: number }[];
  series: Point[]; stock: { listedProducts: number; unlinked: number; centralAvailable: number; divergent: number; failing: number }; failedJobs24h: number;
  connections: { id: string; label: string; provider: string; status: string; account: string | null; lastSyncAt: string | null; lastError: string | null; stockSync: boolean; stores: { marketplace: string; marketplaceLabel: string; name: string; pushEnabled: boolean }[] }[];
  marketplaces: Option[];
}

export default function MarketplacesPage() {
  const [f, setF] = useState({ from: dayAgo(29), to: dayAgo(0), marketplace: '', status: '', q: '' });
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const { data, error } = useLive<Overview>(`/marketplaces/overview?${qs({ ...f, q: f.q.trim() })}`, 60_000);
  const t = data?.totals; const s = data?.stock;
  const top = Math.max(1, ...(data?.byMarketplace.map((m) => m.revenue) ?? []));
  return (
    <>
      <MarketplacesHeader description="Vendas, anúncios e estoque de todos os marketplaces conectados. Atualiza sozinha a cada minuto." />
      {error && <Alert kind="error">{error}</Alert>}
      <div className="toolbar">
        <input type="date" aria-label="De" value={f.from} max={f.to} onChange={(e) => set({ from: e.target.value })} style={{ width: 'auto' }} />
        <input type="date" aria-label="Até" value={f.to} min={f.from} onChange={(e) => set({ to: e.target.value })} style={{ width: 'auto' }} />
        <FilterSelect label="Marketplace" all="Todos os marketplaces" value={f.marketplace} options={data?.marketplaces ?? []} onChange={(marketplace) => set({ marketplace })} />
        <FilterSelect label="Situação do pedido" all="Todas as situações" value={f.status} options={Object.entries(LEDGER).map(([value, [label]]) => ({ value, label }))} onChange={(status) => set({ status })} />
        <div className="search"><Search aria-hidden /><input aria-label="Produto ou SKU" placeholder="Produto ou SKU" value={f.q} onChange={(e) => set({ q: e.target.value })} /></div>
      </div>
      {!data && !error && <Skeleton rows={6} />}
      {data && data.connections.length === 0 && <EmptyState title="Nenhuma conta conectada" action={<Link className="btn primary" href="/integracoes">Conectar uma conta</Link>}>Conecte a LOJEXA (Shopee, TikTok Shop e outras) para importar pedidos e anúncios e controlar o estoque por aqui.</EmptyState>}
      {data && t && s && (data.connections.length > 0 || data.byMarketplace.length > 0) && (
        <>
          <div className="grid cols-4" style={{ marginBottom: 16 }}>
            <StatCard label="Valor vendido" value={brl(t.revenue)} icon={<CircleDollarSign />} hint="Sem não pagos, cancelados e devolvidos" />
            <StatCard label="Pedidos" value={t.orders.toLocaleString('pt-BR')} icon={<ShoppingCart />} hint={t.unpaid ? `${t.unpaid} aguardando pagamento` : 'Pagos no período'} />
            <StatCard label="Aguardando processamento" value={t.waiting} icon={<Clock />} tone={t.waiting ? 'warn' : undefined} hint={<Link href="/marketplaces/pedidos?status=NEEDS_ATTENTION">Ver pendências</Link>} />
            <StatCard label="Cancelados" value={t.cancelled} icon={<Ban />} hint={t.returned ? `${t.returned} devolvido(s)` : 'No período'} />
            <StatCard label="Produtos anunciados" value={s.listedProducts} icon={<Package />} hint="Associados a um anúncio" />
            <StatCard label="Sem associação" value={s.unlinked} icon={<Link2Off />} tone={s.unlinked ? 'warn' : undefined} hint={<Link href="/marketplaces/produtos?view=NEW">Associar produtos</Link>} />
            <StatCard label="Estoque central disponível" value={s.centralAvailable.toLocaleString('pt-BR')} icon={<Boxes />} hint="Unidades dos produtos anunciados" />
            <StatCard label="Anúncios com divergência" value={s.divergent} icon={<Scale />} tone={s.divergent ? 'danger' : 'ok'} hint={<Link href="/marketplaces/estoque?view=DIVERGENT">{s.failing ? `${s.failing} com envio pendente` : 'Ver estoque'}</Link>} />
          </div>
          {data.failedJobs24h > 0 && <Alert kind="warn">{data.failedJobs24h} tarefa(s) de sincronização falharam nas últimas 24 horas. <Link href="/marketplaces/historico">Ver e reprocessar</Link></Alert>}
          <div className="grid cols-2" style={{ alignItems: 'start' }}>
            <section className="card"><h2>Vendas por dia</h2><DailySales points={data.series} from={f.from} to={f.to} labels={Object.fromEntries(data.byMarketplace.map((m) => [m.marketplace, m.label]))} /></section>
            <section className="card">
              <h2>Vendas por marketplace</h2>
              {data.byMarketplace.length === 0 ? <p className="empty">Nenhum pedido no período.</p> : (
                <div className="table-wrap"><table>
                  <thead><tr><th>Marketplace</th><th className="num">Pedidos</th><th>Valor</th><th className="num">Cancel.</th></tr></thead>
                  <tbody>{data.byMarketplace.map((m) => (
                    <tr key={m.marketplace}>
                      <td><span className="row" style={{ gap: 8, flexWrap: 'nowrap' }}><MarketplaceLogo provider={m.marketplace} name={m.label} size={24} />{m.label}</span></td>
                      <td className="num">{m.orders}</td>
                      <td style={{ minWidth: 130 }}><div>{brl(m.revenue)}</div><div style={{ height: 6, borderRadius: 3, marginTop: 3, width: `${(m.revenue / top) * 100}%`, background: 'var(--dv-1)' }} aria-hidden /></td>
                      <td className="num">{m.cancelled}</td>
                    </tr>
                  ))}</tbody>
                </table></div>
              )}
            </section>
          </div>
          <section className="card" style={{ marginTop: 16 }}>
            <div className="card-head"><h2>Conexões</h2><Link className="btn sm" href="/integracoes">Gerenciar</Link></div>
            <div className="table-wrap"><table>
              <thead><tr><th>Conexão</th><th>Conta</th><th>Situação</th><th>Lojas</th><th>Envio de estoque</th><th>Última sincronização</th></tr></thead>
              <tbody>{data.connections.map((c) => (
                <tr key={c.id}>
                  <td>{c.label}</td><td>{c.account ?? '—'}</td>
                  <td><span className={`badge ${CONN_STATUS[c.status]?.[1] ?? ''}`}>{CONN_STATUS[c.status]?.[0] ?? c.status}</span>{c.lastError && <div className="muted" style={{ fontSize: '0.8rem' }}>{c.lastError}</div>}</td>
                  <td>{c.stores.length === 0 ? '—' : c.stores.map((x) => <div key={`${x.marketplace}${x.name}`}>{x.marketplaceLabel}: {x.name}{!x.pushEnabled && <span className="badge warn" style={{ marginLeft: 6 }} title="Ligue o envio de estoque desta loja no painel da LOJEXA.">envio desligado na LOJEXA</span>}</div>)}</td>
                  <td>{c.stockSync ? <span className="badge ok">Ligado</span> : <span className="badge">Desligado</span>}</td>
                  <td>{when(c.lastSyncAt)}</td>
                </tr>
              ))}</tbody>
            </table></div>
          </section>
          <p className="muted" style={{ fontSize: '0.78rem' }}>Atualizado em {when(data.generatedAt)}. As datas valem para os pedidos; os números de estoque são sempre os de agora.</p>
        </>
      )}
    </>
  );
}

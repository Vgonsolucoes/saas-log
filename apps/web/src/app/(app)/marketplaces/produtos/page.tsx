'use client';

import { Link2, RefreshCw, Search } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Alert, EmptyState, Pager, Skeleton, useUi } from '@/components/ui';
import { api } from '@/lib/api';
import { brl } from '@/lib/format';
import { useSession } from '@/lib/session';
import { FilterSelect, isLive, MarketplacesHeader, ProductPicker, qs, useLive, Views, type Conn, type Option } from '../shared';

interface Item {
  id: string; connectionId: string; connectionLabel: string; provider: string; externalId: string; title: string | null; sku: string | null; gtin: string | null; price: number | null; status: 'NEW' | 'LINKED' | 'IMPORTED' | 'IGNORED'; matchedBy: string | null;
  duplicateSku: boolean; product: { id: string; sku: string; name: string } | null;
  links: { id: string; marketplaceLabel: string; storeName: string | null; listingId: string; quantityFactor: number }[];
}
interface List { total: number; page: number; pageSize: number; counts: Record<string, number>; items: Item[]; marketplaces: Option[] }
const VIEWS = [['', 'Todos'], ['NEW', 'Sem associação'], ['CONFIRM', 'Para confirmar'], ['LINKED', 'Associados'], ['DUPLICATE', 'SKU duplicado'], ['IGNORED', 'Ignorados']] as const;

export default function MarketplaceItemsPage() {
  const ui = useUi();
  const manage = useSession().can('integrations.manage');
  const [f, setF] = useState({ view: '', q: '', marketplace: '', connectionId: '' });
  const [page, setPage] = useState(1);
  const [picking, setPicking] = useState<Item | null>(null);
  const [busy, setBusy] = useState('');
  const set = (p: Partial<typeof f>) => { setF((x) => ({ ...x, ...p })); setPage(1); };
  useEffect(() => { const s = new URLSearchParams(window.location.search); const view = VIEWS.some(([k]) => k === s.get('view')) ? s.get('view')! : ''; setF((x) => ({ ...x, view, q: s.get('q') ?? '' })); }, []);
  const { data, error, reload } = useLive<List>(`/marketplaces/items?${qs({ ...f, q: f.q.trim(), page })}`);
  const { data: conns } = useLive<Conn[]>('/integrations/connections');

  const run = async (key: string, fn: () => Promise<string>) => {
    setBusy(key);
    try { ui.toast.ok(await fn()); setPicking(null); } catch (e) { ui.toast.error((e as Error).message); }
    setBusy(''); await reload();
  };
  const link = (it: Item, productId: string) => run(it.id, async () => { await api(`/marketplaces/items/${it.id}/link`, 'POST', { productId }); return 'Associado. O estoque deste produto passa a alimentar o anúncio.'; });
  const action = (it: Item, a: string, msg: string) => run(it.id, async () => { await api(`/marketplaces/items/${it.id}/${a}`, 'POST', {}); return msg; });
  const factor = async (it: Item, l: Item['links'][number]) => {
    const v = await ui.prompt({ title: 'Unidades por venda do anúncio', label: 'Quantas unidades do produto cada venda deste anúncio baixa (pacote com 3 = 3)', defaultValue: String(l.quantityFactor), required: true });
    if (v === null) return; const n = Number(v.trim());
    if (!Number.isInteger(n) || n < 1 || n > 1000) { ui.toast.error('Informe um número inteiro de 1 a 1000.'); return; }
    await run(it.id, async () => { await api(`/marketplaces/links/${l.id}/factor`, 'POST', { quantityFactor: n }); return n === 1 ? 'O anúncio volta a vender uma unidade por venda.' : `Cada venda do anúncio baixa ${n} unidades.`; });
  };
  const removeLink = async (it: Item, l: Item['links'][number]) => {
    if (await ui.confirm({ title: 'Desligar o anúncio?', message: `O anúncio ${l.listingId} (${l.marketplaceLabel}${l.storeName ? ` · ${l.storeName}` : ''}) deixa de receber o estoque deste SKU na LOJEXA e fica com o último número enviado. As próximas vendas dele ficam pendentes até ser ligado de novo.`, danger: true, confirmLabel: 'Desligar' }))
      await run(it.id, async () => { await api(`/marketplaces/links/${l.id}/remove`, 'POST', {}); return 'Anúncio desligado.'; });
  };
  const unlink = async (it: Item) => {
    if (await ui.confirm({ title: 'Desfazer a associação?', message: 'O estoque do ERP deixa de ser enviado para este item e as próximas vendas dele ficam pendentes até uma nova associação. O saldo já anunciado não muda.', danger: true, confirmLabel: 'Desfazer' })) await action(it, 'unlink', 'Associação desfeita.');
  };
  const each = (key: string, path: 'scan' | 'auto-link', done: (linked: number) => string) => run(key, async () => {
    const use = (conns ?? []).filter((c) => c.provider === 'LOJEXA' && (path === 'scan' ? isLive(c) : c.status !== 'DISCONNECTED') && (!f.connectionId || c.id === f.connectionId));
    if (!use.length) throw new Error('Nenhuma conexão LOJEXA ativa. Nos canais diretos, a leitura dos anúncios fica em Conexões.');
    let linked = 0;
    for (const c of use) linked += (await api<{ linked?: number }>(`/marketplaces/connections/${c.id}/${path}`, 'POST', {})).linked ?? 0;
    return done(linked);
  });

  return (
    <>
      <MarketplacesHeader description="Ligue cada anúncio ao produto do ERP que abastece o estoque dele. SKU idêntico e único é associado sozinho; nome parecido nunca."
        actions={manage && <><button className={`btn ${busy === 'auto' ? 'loading' : ''}`} disabled={!!busy} onClick={() => each('auto', 'auto-link', (n) => `${n} item(ns) associado(s) por SKU idêntico.`)}><Link2 aria-hidden />Associar por SKU</button><button className={`btn primary ${busy === 'scan' ? 'loading' : ''}`} disabled={!!busy} onClick={() => each('scan', 'scan', () => 'Leitura iniciada. Os itens aparecem aqui conforme são lidos.')}><RefreshCw aria-hidden />Importar anúncios</button></>} />
      {error && <Alert kind="error">{error}</Alert>}
      <div className="toolbar"><Views value={f.view} views={VIEWS} counts={data?.counts} onChange={(view) => set({ view })} /></div>
      <div className="toolbar">
        <div className="search"><Search aria-hidden /><input aria-label="Buscar item" placeholder="Título, SKU ou código de barras" value={f.q} onChange={(e) => set({ q: e.target.value })} /></div>
        <FilterSelect label="Marketplace" all="Todos os marketplaces" value={f.marketplace} options={data?.marketplaces ?? []} onChange={(marketplace) => set({ marketplace })} />
        {(conns?.length ?? 0) > 1 && <FilterSelect label="Conexão" all="Todas as conexões" value={f.connectionId} options={(conns ?? []).filter((c) => c.status !== 'DISCONNECTED').map((c) => ({ value: c.id, label: c.label }))} onChange={(connectionId) => set({ connectionId })} />}
      </div>
      {f.view === 'CONFIRM' && <Alert kind="info">O código encontrado não garante que é o mesmo produto. Confira e confirme cada um.</Alert>}
      {f.view === 'DUPLICATE' && <Alert kind="warn">O mesmo SKU aparece em mais de um item ou em mais de um produto do ERP. Escolha a associação à mão ou corrija o cadastro.</Alert>}
      {!data && !error && <Skeleton rows={6} />}
      {data?.items.length === 0 && <EmptyState title="Nada por aqui">{data.counts.total ? 'Mude o filtro para ver os outros itens.' : 'Importe os anúncios de uma conexão ativa para começar.'}</EmptyState>}
      {data && data.items.length > 0 && (
        <section className="card">
          <div className="table-wrap"><table>
            <thead><tr><th>Item no canal</th><th>Anúncios</th><th className="num">Preço</th><th>Produto do ERP</th><th /></tr></thead>
            <tbody>{data.items.map((it) => {
              const linked = it.status === 'LINKED' || it.status === 'IMPORTED';
              return (
                <tr key={it.id}>
                  <td>{it.title ?? '—'}<div className="muted mono" style={{ fontSize: '0.78rem' }}>{it.sku ?? it.externalId}</div>{it.duplicateSku && <span className="badge warn">SKU duplicado</span>}</td>
                  <td style={{ fontSize: '0.84rem' }}>{it.links.length === 0 ? <span className="muted">{it.provider === 'LOJEXA' ? 'Nenhum anúncio ligado na LOJEXA' : it.connectionLabel}</span> : it.links.map((l) => <div key={l.id}>{l.marketplaceLabel}{l.storeName && ` · ${l.storeName}`} <span className="muted mono">{l.listingId}</span>{l.quantityFactor !== 1 && <span className="badge info" style={{ marginLeft: 4 }} title="Cada unidade vendida neste anúncio baixa esta quantidade do produto.">pacote de {l.quantityFactor}</span>}{manage && it.provider === 'LOJEXA' && <> <button className="btn sm ghost" disabled={!!busy} title="Quantas unidades cada venda deste anúncio baixa" onClick={() => factor(it, l)}>Pacote</button><button className="btn sm ghost" disabled={!!busy} title="Desligar este anúncio do SKU na LOJEXA" onClick={() => removeLink(it, l)}>Desligar</button></>}</div>)}</td>
                  <td className="num">{it.price ? brl(it.price) : '—'}</td>
                  <td>
                    {linked && it.product && <><span className="badge ok">Associado</span> <Link href={`/produtos/${it.product.id}`}>{it.product.sku} — {it.product.name}</Link></>}
                    {it.status === 'NEW' && it.product && <><span className="badge warn">mesmo {it.matchedBy === 'GTIN' ? 'código de barras' : 'SKU'}</span> {it.product.sku} — {it.product.name}</>}
                    {it.status === 'NEW' && !it.product && <span className="muted">Não encontrado no ERP</span>}
                    {it.status === 'IGNORED' && <span className="badge">Ignorado</span>}
                  </td>
                  <td className="actions">{manage && (
                    <span className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                      {it.status === 'NEW' && it.product && <button className="btn sm primary" disabled={!!busy} onClick={() => link(it, it.product!.id)}>Confirmar</button>}
                      {!linked && <button className="btn sm" disabled={!!busy} onClick={() => setPicking(it)}>{it.product ? 'Outro…' : 'Associar…'}</button>}
                      {it.status === 'NEW' && <button className="btn sm ghost" disabled={!!busy} onClick={() => action(it, 'ignore', 'Item ignorado.')}>Ignorar</button>}
                      {it.status === 'IGNORED' && <button className="btn sm ghost" disabled={!!busy} onClick={() => action(it, 'restore', 'Item de volta à lista.')}>Restaurar</button>}
                      {linked && <button className="btn sm" disabled={!!busy} onClick={() => unlink(it)}>Desfazer</button>}
                    </span>
                  )}</td>
                </tr>
              );
            })}</tbody>
          </table></div>
          <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} />
        </section>
      )}
      {picking && <ProductPicker title="Associar a um produto" initial={picking.sku ?? ''} description={<>Item no canal: <strong>{picking.title ?? picking.externalId}</strong>. O estoque do produto escolhido passa a valer para todos os anúncios deste item.</>} onClose={() => setPicking(null)} onPick={(p) => void link(picking, p.id)} />}
    </>
  );
}

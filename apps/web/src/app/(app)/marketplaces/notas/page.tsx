'use client';

import { FileUp, Search, Settings2 } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { MarketplaceLogo } from '@/components/marketplace-logo';
import { Alert, EmptyState, Pager, Skeleton, useUi } from '@/components/ui';
import { api } from '@/lib/api';
import { brl } from '@/lib/format';
import { useSession } from '@/lib/session';
import { MarketplacesHeader, qs, useLive, Views, when } from '../shared';
import { BuyersDialog, FiscalDataDialog, ItemsDialog } from './dialogs';

type State = 'ITEMS' | 'BUYER' | 'ORDER' | 'PREPARE' | 'FIX' | 'TRANSMIT' | 'CONSULT' | 'DONE' | 'EXTERNAL';
interface Row {
  id: string; marketplace: string; marketplaceLabel: string; orderNumber: string; storeName: string | null; orderedAt: string | null; total: number | null; salesOrderId: string | null; salesOrderNumber: number | null;
  state: State; buyerReady: boolean; buyer: string | null; document: { id: string; status: string; number: number | null; series: number | null } | null; detail: string[];
}
interface List { total: number; page: number; pageSize: number; counts: Record<string, number>; items: Row[] }

const STATE: Record<State, [string, string]> = {
  ITEMS: ['Associar produtos', 'warn'], BUYER: ['Falta o comprador', 'warn'], ORDER: ['Venda a liberar', 'warn'], PREPARE: ['Pronta para preparar', 'info'], FIX: ['Corrigir dados', 'danger'],
  TRANSMIT: ['Pronta para transmitir', 'info'], CONSULT: ['Aguardando a SEFAZ', 'warn'], DONE: ['Emitida', 'ok'], EXTERNAL: ['Emitida fora do ERP', ''],
};
const VIEWS = [['TODO', 'A emitir'], ['ITEMS', 'Associar produtos'], ['BUYER', 'Sem comprador'], ['ORDER', 'Venda a liberar'], ['PREPARE', 'Preparar'], ['FIX', 'Corrigir'], ['TRANSMIT', 'Transmitir'], ['DONE', 'Emitidas']] as const;

export default function MarketplaceInvoicesPage() {
  const ui = useUi();
  const { can } = useSession();
  const emit = can('fiscal.emit');
  const [view, setView] = useState('TODO');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState('');
  const [problems, setProblems] = useState<string[]>([]);
  const [dialog, setDialog] = useState<'buyers' | 'data' | null>(null);
  const [items, setItems] = useState<Row | null>(null);
  const { data, error, reload } = useLive<List>(`/marketplaces/invoicing?${qs({ view, q: q.trim(), page })}`, 60_000);

  const go = (v: string) => { setView(v); setPage(1); setPicked(new Set()); };
  const rows = data?.items ?? [];
  const pickable = rows.filter((r) => emit && ['PREPARE', 'FIX', 'TRANSMIT', 'CONSULT'].includes(r.state));
  const chosen = pickable.filter((r) => picked.has(r.id));
  const toPrepare = chosen.filter((r) => r.state === 'PREPARE' || r.state === 'FIX');
  const toSend = chosen.filter((r) => r.state === 'TRANSMIT');
  const toConsult = chosen.filter((r) => r.state === 'CONSULT');
  const toggle = (id: string) => setPicked((s) => { const n = new Set(s); if (!n.delete(id)) n.add(id); return n; });

  /** Uma venda por vez: o problema de uma não impede as outras. */
  async function each(list: Row[], label: string, fn: (r: Row) => Promise<string | null>) {
    const bad: string[] = [];
    for (const [i, r] of list.entries()) {
      setProgress(`${label} ${i + 1} de ${list.length}…`);
      try { const p = await fn(r); if (p) bad.push(`${r.orderNumber}: ${p}`); } catch (e) { bad.push(`${r.orderNumber}: ${(e as Error).message}`); }
    }
    setProgress(''); setProblems(bad); setPicked(new Set()); await reload();
    return list.length - bad.length;
  }

  async function prepare() {
    const ok = await each(toPrepare, 'Preparando', async (r) => {
      const d = r.document
        ? await api<{ status: string }>(`/fiscal/outgoing/${r.document.id}/revalidate`, 'POST')
        : await api<{ status: string }>('/fiscal/outgoing/prepare', 'POST', { salesOrderId: r.salesOrderId, model: '55' });
      return d.status === 'READY_TO_TRANSMIT' ? null : 'tem dados a corrigir (veja a lista na linha do pedido).';
    });
    if (ok) ui.toast.ok(`${ok} nota(s) pronta(s) para transmitir.`);
  }

  async function transmit() {
    const docs = await Promise.all(toSend.map((r) => api<{ environment: string }>(`/fiscal/outgoing/${r.document!.id}`))).catch((e: Error) => { ui.toast.error(e.message); return null; });
    if (!docs) return;
    const prod = docs.some((d) => d.environment === 'PRODUCAO');
    const yes = await ui.confirm({
      title: `Transmitir ${toSend.length} nota(s) à SEFAZ?`, danger: prod, confirmLabel: 'Transmitir agora', cancelLabel: 'Agora não',
      message: (prod ? 'Ambiente de PRODUÇÃO: as notas terão valor fiscal e só podem ser desfeitas por cancelamento, dentro do prazo. ' : 'Ambiente de HOMOLOGAÇÃO (teste): as notas NÃO terão valor fiscal. ')
        + 'Confirme que estes pedidos ainda não foram faturados em outro sistema: o ERP só percebe uma nota de fora quando a LOJEXA a informa.',
    });
    if (!yes) return;
    const ok = await each(toSend, 'Transmitindo', async (r) => {
      const d = await api<{ status: string }>(`/fiscal/outgoing/${r.document!.id}/transmit`, 'POST');
      return d.status === 'AUTHORIZED' ? null : d.status === 'REJECTED' ? 'a SEFAZ rejeitou (veja o motivo na linha do pedido).' : 'a SEFAZ ainda não respondeu. Consulte antes de tentar de novo.';
    });
    if (ok) ui.toast.ok(`${ok} nota(s) autorizada(s) pela SEFAZ.`);
  }

  const consult = () => each(toConsult, 'Consultando', async (r) => {
    const d = await api<{ status: string }>(`/fiscal/outgoing/${r.document!.id}/consult`, 'POST');
    return d.status === 'AUTHORIZED' ? null : 'ainda sem autorização.';
  });

  const busy = !!progress;
  return (
    <>
      <MarketplacesHeader description="Emita pelo ERP a NF-e das vendas da Shopee e do TikTok Shop. Cada linha mostra o que ainda falta." actions={<>
        {can('fiscal.view') && <button className="btn" onClick={() => setDialog('data')}><Settings2 aria-hidden />Dados para a nota</button>}
        {emit && can('customers.manage') && <button className="btn primary" onClick={() => setDialog('buyers')}><FileUp aria-hidden />Importar compradores</button>}
      </>} />
      {error && <Alert kind="error">{error}</Alert>}
      {problems.length > 0 && <Alert kind="warn"><strong>{problems.length} pedido(s) com problema:</strong><ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{problems.map((p) => <li key={p}>{p}</li>)}</ul></Alert>}
      <div className="toolbar">
        <div className="search"><Search aria-hidden /><input aria-label="Buscar pedido" placeholder="Número do pedido" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} /></div>
        <Views value={view} views={VIEWS} counts={data?.counts} onChange={go} />
      </div>
      {!data && !error && <Skeleton rows={6} />}
      {data && rows.length === 0 && <EmptyState title="Nenhuma venda aqui">{view === 'TODO' ? 'Todas as vendas pagas dos últimos 60 dias já têm nota.' : 'Escolha outra situação acima.'}</EmptyState>}
      {data && rows.length > 0 && (
        <section className="card">
          {pickable.length > 0 && (
            <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginBottom: 10 }} aria-live="polite">
              <button className="btn" disabled={busy || !toPrepare.length} onClick={prepare}>Preparar notas ({toPrepare.length})</button>
              <button className="btn primary" disabled={busy || !toSend.length} onClick={transmit}>Transmitir à SEFAZ ({toSend.length})</button>
              {toConsult.length > 0 && <button className="btn" disabled={busy} onClick={consult}>Consultar SEFAZ ({toConsult.length})</button>}
              <span className="muted">{progress || (chosen.length ? `${chosen.length} selecionado(s)` : 'Selecione os pedidos na lista.')}</span>
            </div>
          )}
          <div className="table-wrap"><table>
            <thead><tr>
              <th style={{ width: 34 }}>{pickable.length > 0 && <input type="checkbox" aria-label="Selecionar todos desta página" checked={chosen.length === pickable.length} onChange={(e) => setPicked(new Set(e.target.checked ? pickable.map((r) => r.id) : []))} />}</th>
              <th>Pedido</th><th>Data</th><th>Comprador</th><th className="num">Total</th><th>Situação da nota</th><th />
            </tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.id}>
                <td>{pickable.includes(r) && <input type="checkbox" aria-label={`Selecionar pedido ${r.orderNumber}`} checked={picked.has(r.id)} disabled={busy} onChange={() => toggle(r.id)} />}</td>
                <td><span className="row" style={{ gap: 8, flexWrap: 'nowrap' }}><MarketplaceLogo provider={r.marketplace} name={r.marketplaceLabel} size={26} /><span><strong>{r.orderNumber}</strong><span className="muted" style={{ display: 'block', fontSize: '0.8rem' }}>{r.marketplaceLabel}{r.storeName && ` · ${r.storeName}`}{r.salesOrderNumber !== null && ` · venda ${r.salesOrderNumber}`}</span></span></span></td>
                <td>{when(r.orderedAt)}</td>
                <td>{r.buyer ?? <span className={r.buyerReady ? '' : 'muted'}>{r.buyerReady ? 'Importado' : 'Não informado'}</span>}</td>
                <td className="num">{brl(r.total)}</td>
                <td>
                  <span className={`badge ${STATE[r.state][1]}`}>{STATE[r.state][0]}</span>{r.document?.number && <span style={{ fontSize: '0.82rem' }}> nº {r.document.number} série {r.document.series}</span>}
                  {r.detail.map((d) => <div key={d} className="muted" style={{ fontSize: '0.8rem', maxWidth: 380 }}>{d}</div>)}
                </td>
                <td className="actions">
                  {!['DONE', 'EXTERNAL'].includes(r.state) && can('integrations.manage') && <button className={`btn sm ${r.state === 'ITEMS' ? '' : 'ghost'}`} onClick={() => setItems(r)}>{r.state === 'ITEMS' ? 'Associar' : 'Produtos'}</button>}
                  {r.state === 'ORDER' && <Link className="btn sm" href="/vendas">Ver pedidos</Link>}
                  {r.state === 'DONE' && r.document && <><a className="btn sm" href={`/api/fiscal/outgoing/${r.document.id}/file?kind=danfe`} target="_blank" rel="noreferrer">DANFE</a><a className="btn sm" href={`/api/fiscal/outgoing/${r.document.id}/file?kind=xml`}>XML</a></>}
                </td>
              </tr>
            ))}</tbody>
          </table></div>
          <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={(p) => { setPage(p); setPicked(new Set()); }} />
        </section>
      )}
      {dialog === 'buyers' && <BuyersDialog onClose={() => setDialog(null)} onDone={() => void reload()} />}
      {dialog === 'data' && <FiscalDataDialog canSave={can('fiscal.manage')} onClose={() => setDialog(null)} />}
      {items && <ItemsDialog orderId={items.id} title={`${items.marketplaceLabel} · ${items.orderNumber}`} onClose={() => setItems(null)} onDone={() => void reload()} />}
    </>
  );
}

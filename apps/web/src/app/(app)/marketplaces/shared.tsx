'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Dialog, PageHeader } from '@/components/ui';
import { api } from '@/lib/api';

const TABS = [
  ['/marketplaces', 'Visão geral'], ['/integracoes', 'Conexões'], ['/marketplaces/pedidos', 'Pedidos'], ['/marketplaces/notas', 'Notas fiscais'], ['/marketplaces/produtos', 'Produtos e anúncios'],
  ['/marketplaces/estoque', 'Gestão de estoque'], ['/marketplaces/historico', 'Histórico de sincronização'], ['/marketplaces/configuracoes', 'Configurações'],
] as const;

/** Cabeçalho e abas comuns às páginas da Central de Marketplaces. */
export function MarketplacesHeader({ description, actions }: { description: ReactNode; actions?: ReactNode }) {
  const path = usePathname();
  return (
    <>
      <PageHeader title="Central de Marketplaces" description={description} actions={actions} />
      <nav className="tabs" style={{ overflowY: 'hidden' }} aria-label="Páginas da Central de Marketplaces">
        {TABS.map(([href, label]) => <Link key={href} href={href} className={`tab ${path === href ? 'active' : ''}`} aria-current={path === href ? 'page' : undefined} style={{ textDecoration: 'none', whiteSpace: 'nowrap' }}>{label}</Link>)}
      </nav>
    </>
  );
}

export interface Option { value: string; label: string }
export interface Conn { id: string; provider: string; label: string; status: string; externalAccountId: string | null; warehouseId: string | null; config: Record<string, unknown>; lastSyncAt: string | null }
export interface HubStore { marketplace: string; storeId: string; name: string; status: string; pushEnabled: boolean }
const MARKET: Record<string, string> = { SHOPEE: 'Shopee', TIKTOK_SHOP: 'TikTok Shop', MERCADO_LIVRE: 'Mercado Livre', MAGALU: 'Magalu', AMAZON: 'Amazon', SHEIN: 'SHEIN', TEMU: 'Temu', NUVEMSHOP: 'Nuvemshop', SHOPIFY: 'Shopify' };
export const marketplaceName = (m: string) => MARKET[m] ?? m.split('_').map((w) => w.charAt(0) + w.slice(1).toLowerCase()).join(' ');
export const isLive = (c: { status: string }) => ['ACTIVE', 'SYNC_ERROR'].includes(c.status);
export const CONN_STATUS: Record<string, [string, string]> = {
  NOT_CONNECTED: ['Não conectada', ''], AWAITING_AUTHORIZATION: ['Aguardando autorização', 'warn'], TEST_PENDING: ['Teste pendente', 'warn'], INCOMPLETE_CONFIG: ['Configuração incompleta', 'warn'],
  CONNECTED: ['Pronta para ativar', 'info'], ACTIVE: ['Ativa', 'ok'], PAUSED: ['Pausada', ''], TOKEN_EXPIRED: ['Autorização expirada', 'danger'], SYNC_ERROR: ['Erro de sincronização', 'danger'], DISCONNECTED: ['Desconectada', ''],
};
export const LEDGER: Record<string, [string, string]> = {
  IMPORTED: ['Importado', 'ok'], NEEDS_ATTENTION: ['Precisa de atenção', 'warn'], AWAITING_PAYMENT: ['Aguardando pagamento', ''], CANCELLED: ['Cancelado', 'danger'], RETURNED: ['Devolvido', 'info'], HISTORY: ['Anterior à ativação', ''],
};
export const when = (v: string | null | undefined) => (v ? new Date(v).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '—');
export const qs = (o: Record<string, string | number | undefined>) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [k, String(v)])).toString();
/** Data local de n dias atrás, em AAAA-MM-DD. */
export const dayAgo = (n: number) => { const d = new Date(); d.setDate(d.getDate() - n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/** Lê um endereço da API, refaz a leitura quando ele muda e, se pedido, de tempos em tempos com a aba visível. Resposta atrasada de um filtro antigo é descartada. */
export function useLive<T>(path: string | null, everyMs = 0) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const seq = useRef(0);
  const load = useCallback(async () => {
    if (!path) return;
    const n = ++seq.current;
    try { const r = await api<T>(path); if (n === seq.current) { setData(r); setError(''); } } catch (e) { if (n === seq.current) setError((e as Error).message); }
  }, [path]);
  useEffect(() => {
    const t = setTimeout(() => void load(), 150); // junta as teclas da busca em uma leitura
    const i = everyMs ? setInterval(() => { if (document.visibilityState === 'visible') void load(); }, everyMs) : undefined;
    return () => { clearTimeout(t); clearInterval(i); };
  }, [load, everyMs]);
  return { data, error, reload: load };
}

export function FilterSelect({ label, value, options, onChange, all }: { label: string; value: string; options: Option[]; onChange: (v: string) => void; all: string }) {
  return <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} style={{ width: 'auto' }}><option value="">{all}</option>{options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>;
}

/** Abas de situação com contagem. */
export function Views({ value, views, counts, onChange }: { value: string; views: readonly (readonly [string, string])[]; counts?: Record<string, number>; onChange: (v: string) => void }) {
  return (
    <div className="tabs" role="tablist" aria-label="Filtrar" style={{ margin: 0, border: 0, flex: 1, overflowY: 'hidden' }}>
      {views.map(([k, l]) => <button key={k} role="tab" aria-selected={value === k} className={`tab ${value === k ? 'active' : ''}`} onClick={() => onChange(k)}>{l}{counts ? ` (${counts[k || 'total'] ?? 0})` : ''}</button>)}
    </div>
  );
}

interface ProductLite { id: string; sku: string; name: string }
export function ProductPicker({ title, description, initial, onClose, onPick }: { title: string; description: ReactNode; initial?: string; onClose: () => void; onPick: (p: ProductLite) => void }) {
  const [q, setQ] = useState(initial ?? '');
  const { data } = useLive<{ items: ProductLite[] }>(`/products?${qs({ limit: 10, search: q.trim() })}`);
  return (
    <Dialog title={title} description={description} onClose={onClose}>
      <div className="modal-body">
        <label htmlFor="pp">Buscar produto (SKU, nome ou código de barras)</label>
        <input id="pp" value={q} onChange={(e) => setQ(e.target.value)} />
        <ul className="pick-list">
          {data?.items.length === 0 && <li className="muted">Nenhum produto encontrado.</li>}
          {data?.items.map((p) => <li key={p.id}><button type="button" className="btn sm" onClick={() => onPick(p)}>Associar</button> <span className="mono">{p.sku}</span> — {p.name}</li>)}
        </ul>
      </div>
      <div className="modal-foot"><button className="btn" onClick={onClose}>Cancelar</button></div>
    </Dialog>
  );
}

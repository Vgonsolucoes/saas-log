'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Alert, EmptyState, Skeleton, useUi } from '@/components/ui';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';
import { CONN_STATUS, MarketplacesHeader, useLive, type Conn } from '../shared';

interface Wh { id: string; code: string; name: string; active: boolean }
interface HubInfo { account: string; scopes: string[]; warehouses: { id: string; code: string | null; name: string | null; isDefault: boolean }[]; stores: { marketplace: string; storeId: string; name: string; pushEnabled: boolean }[] }

export default function MarketplaceSettingsPage() {
  const manage = useSession().can('integrations.manage');
  const { data, error, reload } = useLive<Conn[]>('/integrations/connections');
  const { data: structure } = useLive<{ establishments: { warehouses: Wh[] }[] }[]>('/structure');
  const whs = structure?.flatMap((c) => c.establishments.flatMap((e) => e.warehouses)).filter((w) => w.active) ?? [];
  const conns = data?.filter((c) => c.status !== 'DISCONNECTED').sort((a, b) => Number(a.status === 'NOT_CONNECTED') - Number(b.status === 'NOT_CONNECTED'));
  return (
    <>
      <MarketplacesHeader description="Regras de cada conexão: de que depósito sai o estoque, quanto anunciar e o que fazer com pedidos, envios e cancelamentos." />
      {error && <Alert kind="error">{error}</Alert>}
      {(!conns || !structure) && !error && <Skeleton rows={6} />}
      {conns?.length === 0 && <EmptyState title="Nenhuma conexão" action={<Link className="btn primary" href="/integracoes">Conectar uma conta</Link>}>As regras aparecem aqui depois que uma conta for conectada.</EmptyState>}
      {structure && conns?.map((c) => c.status === 'NOT_CONNECTED' ? <Unfinished key={c.id} c={c} /> : <Settings key={c.id} c={c} whs={whs} manage={manage} onSaved={() => void reload()} />)}
    </>
  );
}

/** Tentativa de conexão que não terminou: não tem conta, então não há regra para ajustar. */
function Unfinished({ c }: { c: Conn }) {
  return <Alert kind="warn"><strong>{c.label}: conexão não concluída.</strong> Nenhuma conta foi ligada a ela. Em <Link href="/integracoes">Conexões</Link>, clique em “Gerenciar” e depois em “Conectar conta” para terminar, ou em “Desconectar” para retirá-la da lista.</Alert>;
}

function Settings({ c, whs, manage, onSaved }: { c: Conn; whs: Wh[]; manage: boolean; onSaved: () => void }) {
  const ui = useUi();
  const [busy, setBusy] = useState(false);
  const hub = c.provider === 'LOJEXA';
  const cfg = c.config as Record<string, unknown> & { hubInfo?: HubInfo };
  const num = (k: string, d: number | '') => (typeof cfg[k] === 'number' ? (cfg[k] as number) : d);
  const on = (k: string, d: boolean) => (typeof cfg[k] === 'boolean' ? (cfg[k] as boolean) : d);
  const canWrite = !hub || !cfg.hubInfo || cfg.hubInfo.scopes.includes('write:stock');
  const id = (k: string) => `${k}-${c.id}`;

  async function save(f: FormData) {
    const n = (k: string) => (f.get(k) === '' || f.get(k) === null ? undefined : Number(f.get(k)));
    const stockSync = f.get('stockSync') === 'on';
    if (stockSync && !on('stockSync', false) && !(await ui.confirm({ title: 'Ligar o envio de estoque?', message: <>O ERP passa a alterar o saldo dos anúncios na conta real. Veja antes em <Link href="/marketplaces/estoque">Gestão de estoque</Link> quantos vão mudar e quantos vão para zero.</>, confirmLabel: 'Ligar envio', danger: true }))) return;
    setBusy(true);
    try {
      await api(`/integrations/connections/${c.id}/config`, 'PUT', {
        warehouseId: f.get('warehouseId') || undefined, reconcileMinutes: n('reconcileMinutes'), initialImportDays: n('initialImportDays'), safetyStock: n('safetyStock') ?? 0, maxPublished: n('maxPublished') ?? null,
        cancellationPolicy: f.get('cancellationPolicy'), orderImport: f.get('orderImport') === 'on', stockSync,
        ...(hub ? { autoShip: f.get('autoShip') === 'on', autoLinkSku: f.get('autoLinkSku') === 'on', hubOwnOrders: f.get('hubOwnOrders') === 'on', hubWarehouse: String(f.get('hubWarehouse') ?? '') } : { priceSync: f.get('priceSync') === 'on' }),
      });
      ui.toast.ok('Configuração salva.'); onSaved();
    } catch (e) { ui.toast.error((e as Error).message); }
    setBusy(false);
  }
  const check = (k: string, label: string, def: boolean, hint: string, disabled = false) => (
    <label key={k} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', fontWeight: 400, margin: 0 }}>
      <input type="checkbox" name={k} defaultChecked={on(k, def)} disabled={disabled} style={{ width: 'auto', marginTop: 4 }} />
      <span><strong style={{ fontWeight: 600 }}>{label}</strong><span className="muted" style={{ display: 'block', fontSize: '0.82rem' }}>{hint}</span></span>
    </label>
  );

  return (
    <form className="card" style={{ marginBottom: 16 }} key={JSON.stringify(c.config)} onSubmit={(e) => { e.preventDefault(); void save(new FormData(e.currentTarget)); }}>
      <div className="card-head"><h2>{c.label} <span className={`badge ${CONN_STATUS[c.status]?.[1] ?? ''}`}>{CONN_STATUS[c.status]?.[0] ?? c.status}</span></h2>{c.externalAccountId && <span className="muted">Conta: {c.externalAccountId}</span>}</div>
      <fieldset disabled={!manage || busy} style={{ border: 0, padding: 0, margin: 0 }}>
        <h3>Estoque</h3>
        <div className="form-grid">
          <div><label htmlFor={id('wh')}>Depósito de origem</label><select id={id('wh')} name="warehouseId" defaultValue={c.warehouseId ?? ''} required><option value="">Selecione…</option>{whs.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}</select></div>
          {hub && <div><label htmlFor={id('hw')}>Armazém na LOJEXA</label><select id={id('hw')} name="hubWarehouse" defaultValue={String(cfg.hubWarehouse ?? '')}><option value="">Padrão da conta{cfg.hubInfo?.warehouses.find((w) => w.isDefault)?.name ? ` (${cfg.hubInfo.warehouses.find((w) => w.isDefault)!.name})` : ''}</option>{cfg.hubInfo?.warehouses.map((w) => <option key={w.id} value={w.id}>{w.name ?? w.code}</option>)}</select></div>}
          <div><label htmlFor={id('ss')}>Estoque de segurança</label><input id={id('ss')} name="safetyStock" type="number" min={0} defaultValue={num('safetyStock', 0)} /><span className="muted" style={{ fontSize: '0.78rem' }}>Unidades que nunca são anunciadas.</span></div>
          <div><label htmlFor={id('mp')}>Anunciar no máximo</label><input id={id('mp')} name="maxPublished" type="number" min={0} defaultValue={num('maxPublished', '')} placeholder="Sem limite" /></div>
        </div>
        <div className="stack" style={{ margin: '12px 0' }}>
          {check('stockSync', 'Enviar o estoque do ERP para o canal', false, canWrite ? 'O ERP passa a mandar no saldo dos anúncios associados.' : 'A chave não tem a permissão write:stock. Crie outra na LOJEXA e troque em Conexões.', !canWrite)}
          {!hub && check('priceSync', 'Enviar preços aprovados para o canal', false, 'Usa o preço aprovado de cada anúncio.')}
          {hub && check('autoLinkSku', 'Associar sozinho quando o SKU é idêntico', true, 'Só quando existe um único item e um único produto com o SKU.')}
        </div>
        <h3>Pedidos</h3>
        <div className="form-grid">
          <div><label htmlFor={id('rm')}>Buscar pedidos a cada (min)</label><input id={id('rm')} name="reconcileMinutes" type="number" min={hub ? 2 : 5} max={1440} defaultValue={num('reconcileMinutes', hub ? 5 : 15)} /></div>
          <div><label htmlFor={id('ii')}>Primeira importação: últimos (dias)</label><input id={id('ii')} name="initialImportDays" type="number" min={1} max={60} defaultValue={num('initialImportDays', 7)} /></div>
          <div><label htmlFor={id('cp')}>Quando o pedido é cancelado</label><select id={id('cp')} name="cancellationPolicy" defaultValue={String(cfg.cancellationPolicy ?? 'RELEASE_RESERVATION')}><option value="RELEASE_RESERVATION">Cancelar a venda e liberar a reserva</option><option value="MANUAL_REVIEW">Deixar para eu revisar</option></select></div>
        </div>
        <div className="stack" style={{ margin: '12px 0' }}>
          {check('orderImport', 'Importar pedidos', true, 'Necessário para enviar estoque sem vender em dobro.')}
          {hub && check('autoShip', 'Dar baixa quando o canal informar o envio', true, 'A venda passa a “Enviada” e o estoque físico sai do depósito. Desligue se a equipe expede os pedidos pelo ERP.')}
          {hub && check('hubOwnOrders', 'Importar também pedidos criados na própria LOJEXA', false, 'Balcão e pedidos manuais feitos lá. Deixe desligado se eles já são lançados no ERP.')}
        </div>
        {hub && !!cfg.hubInfo?.stores.some((s) => !s.pushEnabled) && <Alert kind="warn">A LOJEXA não repassa estoque a: {cfg.hubInfo.stores.filter((s) => !s.pushEnabled).map((s) => s.name).join(', ')}. Isso só se liga no painel da LOJEXA; depois use “Testar conexão” em Conexões para atualizar.</Alert>}
        {manage && <button className={`btn primary ${busy ? 'loading' : ''}`}>Salvar</button>}
      </fieldset>
    </form>
  );
}

'use client';

import { Link2, Plus } from 'lucide-react';
import { MarketplaceLogo } from '@/components/marketplace-logo';
import { useUi } from '@/components/ui';
import { marketplaceName, type HubStore } from '../marketplaces/shared';

export type Support = 'SUPPORTED' | 'IMPLEMENTED_UNVERIFIED' | 'PLANNED' | 'UNSUPPORTED';
export interface Provider {
  provider: string; displayName: string; docsUrl: string; authType: string; sandbox?: boolean; notes?: string;
  capabilities: Record<string, Support>;
  /** Canais com autorização própria: campos que o usuário informa (sem redirecionamento). */
  credentialFields?: { name: string; label: string; secret?: boolean; hint?: string }[];
}
interface Account { id: string; label: string; status: string; externalAccountId: string | null; config: Record<string, unknown> }
interface Warehouse { id: string; code: string; name: string }

/** Entrada única dos marketplaces: uma chave da LOJEXA traz todas as lojas ligadas a ela. As lojas mostradas vêm da API, nunca de uma lista fixa. */
export function LojexaCard({ provider, accounts, warehouses, manage, onConnect }: {
  provider?: Provider; accounts: Account[]; warehouses: Warehouse[]; manage: boolean; onConnect: (p: Provider, label: string, warehouseId: string, credentials?: Record<string, string>) => Promise<void>;
}) {
  const ui = useUi();
  const connected = accounts.filter((a) => a.status !== 'NOT_CONNECTED');

  async function connect() {
    if (!provider) return;
    if (!warehouses.length) { ui.toast.error('Cadastre um depósito em Empresa antes de conectar: ele define de onde sai o estoque.'); return; }
    const own = provider.credentialFields ?? [];
    const r = await ui.form({
      title: 'Conectar LOJEXA', confirmLabel: 'Conectar e testar',
      message: <>Informe a chave criada no painel da LOJEXA. Ela é conferida agora, fica guardada cifrada e nunca volta para a tela. Nada muda nos seus anúncios até você ligar o envio de estoque.</>,
      fields: [
        { name: 'label', label: 'Nome da conexão', required: true, defaultValue: 'LOJEXA', hint: 'Aparece na lista de conexões.' },
        { name: 'warehouseId', label: 'Depósito de origem do estoque', type: 'select', required: true, defaultValue: warehouses[0]?.id, options: warehouses.map((w) => ({ value: w.id, label: `${w.code} — ${w.name}` })) },
        ...own.map((f) => ({ name: `cred_${f.name}`, label: f.label, required: true, type: (f.secret ? 'password' : 'text') as 'password' | 'text', hint: f.hint })),
      ],
    });
    if (r) await onConnect(provider, r.label, r.warehouseId, Object.fromEntries(own.map((f) => [f.name, (r[`cred_${f.name}`] ?? '').trim()])));
  }

  return (
    <section className="card" style={{ marginBottom: 16 }} aria-label="Marketplaces pela LOJEXA">
      <div className="card-head">
        <div className="row" style={{ flexWrap: 'nowrap', gap: 12 }}>
          <MarketplaceLogo provider="LOJEXA" name="LOJEXA" />
          <div>
            <h2 style={{ margin: 0 }}>{connected.length ? 'Marketplaces conectados' : 'Conectar a LOJEXA'}</h2>
            <p className="muted" style={{ margin: 0 }}>{connected.length ? 'Lojas informadas pela API da LOJEXA. Uma loja nova ligada lá aparece aqui na leitura diária ou ao clicar em “Testar conexão”.' : 'Uma só chave traz todos os marketplaces que você já ligou na LOJEXA.'}</p>
          </div>
        </div>
        {manage && <button className={`btn ${connected.length ? '' : 'primary'}`} disabled={!provider} onClick={connect}>{connected.length ? <><Plus aria-hidden />Outra conta</> : <><Link2 aria-hidden />Conectar</>}</button>}
      </div>
      {connected.map((a) => {
        const stores = (a.config.hubInfo as { stores?: HubStore[] } | undefined)?.stores ?? [];
        const groups = [...new Set(stores.map((s) => s.marketplace))].sort((x, y) => marketplaceName(x).localeCompare(marketplaceName(y), 'pt-BR'));
        return (
          <div key={a.id} style={{ marginTop: 12 }}>
            <p className="muted" style={{ margin: '0 0 8px' }}>Conta <strong>{a.externalAccountId ?? a.label}</strong></p>
            {groups.length === 0 && <p className="empty" style={{ margin: 0 }}>A LOJEXA não informou nenhuma loja nesta conta. Ligue as lojas no painel da LOJEXA e clique em “Testar conexão”.</p>}
            <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))' }}>
              {groups.map((m) => (
                <article key={m} className="card" style={{ background: 'var(--surface-2)', display: 'flex', gap: 12 }}>
                  <MarketplaceLogo provider={m} name={marketplaceName(m)} />
                  <div style={{ minWidth: 0 }}>
                    <strong>{marketplaceName(m)}</strong>
                    {stores.filter((s) => s.marketplace === m).map((s) => (
                      <div key={s.storeId} style={{ fontSize: '0.86rem', overflowWrap: 'anywhere' }}>{s.name}
                        <div>{s.status && s.status !== 'active' && <span className="badge danger" style={{ marginRight: 4 }}>Loja: {s.status}</span>}{s.pushEnabled ? <span className="badge ok">Recebe estoque</span> : <span className="badge warn" title="Ligue o envio de estoque desta loja no painel da LOJEXA.">Estoque não repassado</span>}</div>
                      </div>
                    ))}
                  </div>
                </article>
              ))}
            </div>
          </div>
        );
      })}
    </section>
  );
}

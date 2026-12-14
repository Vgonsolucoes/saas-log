'use client';

import { Mail } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { useUi } from '@/components/ui';
import { api } from '@/lib/api';

interface MailboxView {
  configured: boolean; enabled: boolean; host: string; port: number; secure: boolean; user: string; folder: string; hasPassword: boolean;
  lastRunAt?: string; lastError?: string | null; waiting?: number;
  lastResult?: { messages: number; xmls: number; attached: number; waiting: number; ignored: number };
}

/**
 * Caixa de e-mail que recebe o XML das notas emitidas fora do ERP (ex.: a exportação automática da LOJEXA). O ERP lê a caixa a cada 10 minutos,
 * sem apagar nem marcar nada, e anexa cada XML à nota com a mesma chave. A senha é cifrada no servidor e nunca volta ao navegador.
 */
export function XmlMailboxCard({ manage, canImport }: { manage: boolean; canImport: boolean }) {
  const ui = useUi();
  const [v, setV] = useState<MailboxView | null>(null);
  const [busy, setBusy] = useState('');
  const load = () => api<MailboxView>('/fiscal/xml-mailbox').then(setV).catch(() => setV(null));
  useEffect(() => { void load(); }, []);

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    const val = (k: string) => String(f.get(k) ?? '').trim();
    setBusy('save');
    try {
      await api('/fiscal/xml-mailbox', 'PUT', {
        enabled: f.get('enabled') === 'on', host: val('host'), port: Number(val('port') || 993), secure: f.get('secure') === 'on', user: val('user'),
        password: String(f.get('password') ?? '') || undefined, folder: val('folder') || 'INBOX',
      });
      (form.elements.namedItem('password') as HTMLInputElement).value = '';
      ui.toast.ok('Caixa de e-mail salva. A senha fica cifrada no servidor.');
      await load();
    } catch (err) { ui.toast.error((err as Error).message); }
    setBusy('');
  }
  async function call(kind: 'test' | 'run') {
    setBusy(kind);
    try { const r = await api<{ message: string }>(`/fiscal/xml-mailbox/${kind}`, 'POST'); ui.toast.ok(r.message); } catch (err) { ui.toast.error((err as Error).message); }
    setBusy(''); await load();
  }

  if (!v) return null;
  const r = v.lastResult;
  return (
    <section className="card" aria-label="Caixa de e-mail dos XML">
      <div className="card-head">
        <h2><Mail size={16} aria-hidden style={{ verticalAlign: '-2px' }} /> XML por e-mail (notas emitidas fora do ERP)</h2>
        {v.configured ? (v.enabled ? <span className="badge ok">Lendo a cada 10 min</span> : <span className="badge">Desligada</span>) : <span className="badge">Não configurada</span>}
      </div>
      <p className="muted">
        Na LOJEXA, ligue a <strong>exportação automática de NF-e por e-mail</strong> para uma caixa só para isso. O ERP lê essa caixa (IMAP), sem apagar nem marcar nada,
        e anexa cada XML à nota emitida pela LOJEXA com a mesma chave: o XML e o DANFE ficam disponíveis aqui. Aceita .xml e .zip. No Gmail e no Outlook, ative o IMAP e use uma senha de app.
      </p>
      {v.configured && (
        <p className="muted" role="status">
          {v.lastRunAt ? `Última leitura ${new Date(v.lastRunAt).toLocaleString('pt-BR')}` : 'Ainda não lida.'}
          {r && !v.lastError && ` · ${r.messages} e-mails, ${r.xmls} XML, ${r.attached} anexados`}
          {!!v.waiting && ` · ${v.waiting} XML aguardando a nota chegar pelo pedido`}
          {v.lastError && <span style={{ color: 'var(--danger)' }}> · Erro: {v.lastError}</span>}
        </p>
      )}
      {manage && (
        <form onSubmit={save} style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', alignItems: 'end' }}>
          <div className="field"><label htmlFor="mx-host">Servidor IMAP</label><input id="mx-host" name="host" defaultValue={v.host} placeholder="imap.gmail.com" required /></div>
          <div className="field"><label htmlFor="mx-port">Porta</label><input id="mx-port" name="port" type="number" min={1} max={65535} defaultValue={v.port || 993} required /></div>
          <div className="field"><label htmlFor="mx-user">Usuário (e-mail)</label><input id="mx-user" name="user" defaultValue={v.user} autoComplete="off" required /></div>
          <div className="field"><label htmlFor="mx-pass">Senha {v.hasPassword && <span className="muted">(deixe em branco para manter)</span>}</label><input id="mx-pass" name="password" type="password" autoComplete="new-password" required={!v.hasPassword} /></div>
          <div className="field"><label htmlFor="mx-folder">Pasta</label><input id="mx-folder" name="folder" defaultValue={v.folder || 'INBOX'} /></div>
          <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" name="secure" defaultChecked={v.secure} /> Conexão segura (SSL/TLS)</label>
          <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" name="enabled" defaultChecked={v.configured ? v.enabled : true} /> Ler automaticamente</label>
          <div className="row" style={{ gap: 6 }}>
            <button className={`btn primary ${busy === 'save' ? 'loading' : ''}`} disabled={!!busy}>Salvar</button>
            {v.configured && <button type="button" className={`btn ${busy === 'test' ? 'loading' : ''}`} disabled={!!busy} onClick={() => call('test')}>Testar conexão</button>}
          </div>
        </form>
      )}
      {v.configured && canImport && <div style={{ marginTop: 10 }}><button className={`btn ${busy === 'run' ? 'loading' : ''}`} disabled={!!busy} onClick={() => call('run')}>Ler a caixa agora</button></div>}
    </section>
  );
}

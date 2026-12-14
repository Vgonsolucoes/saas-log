'use client';

import { useState } from 'react';
import { Alert, EmptyState, Skeleton, useUi } from '@/components/ui';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';
import { FilterSelect, MarketplacesHeader, qs, useLive, Views, when, type Conn } from '../shared';

interface Job { id: string; type: string; connectionId: string | null; status: string; attempts: number; maxAttempts: number; runAt: string; lastError: string | null; createdAt: string; finishedAt: string | null }
interface Log { id: string; connectionId: string | null; level: string; operation: string; message: string; durationMs: number | null; createdAt: string }
const TYPE: Record<string, string> = { 'connection.reconcile': 'Importar pedidos', 'channel.sync': 'Conferir e enviar estoque', 'channel.scan': 'Ler produtos e anúncios', 'webhook.process': 'Processar aviso do canal' };
const STATUS: Record<string, [string, string]> = { QUEUED: ['Na fila', ''], RUNNING: ['Executando', 'info'], SUCCEEDED: ['Concluída', 'ok'], FAILED: ['Falhou', 'danger'], DEAD: ['Falhou após todas as tentativas', 'danger'], CANCELLED: ['Cancelada', ''] };

export default function MarketplaceHistoryPage() {
  const ui = useUi();
  const manage = useSession().can('integrations.manage');
  const [tab, setTab] = useState('jobs');
  const [connectionId, setConnectionId] = useState('');
  const [status, setStatus] = useState('');
  const { data: conns } = useLive<Conn[]>('/integrations/connections');
  const jobs = useLive<Job[]>(`/integrations/jobs?${qs({ connectionId, status, limit: 100 })}`, 15_000);
  const logs = useLive<Log[]>(tab === 'logs' ? `/integrations/logs?${qs({ connectionId, limit: 200 })}` : null, 15_000);
  const label = (id: string | null) => conns?.find((c) => c.id === id)?.label ?? '—';
  // a fila é a mesma do resto do ERP: aqui só o que é de alguma conexão
  const rows = jobs.data?.filter((j) => j.connectionId);

  async function retry(j: Job) {
    try { await api(`/integrations/jobs/${j.id}/retry`, 'POST', {}); ui.toast.ok('Tarefa de volta à fila.'); }
    catch (e) {
      if (/Confirme explicitamente/.test((e as Error).message) && await ui.confirm({ title: 'Repetir a operação?', message: (e as Error).message, danger: true, confirmLabel: 'Repetir' })) await api(`/integrations/jobs/${j.id}/retry`, 'POST', { confirm: true }).catch((x) => ui.toast.error(x.message));
      else ui.toast.error((e as Error).message);
    }
    await jobs.reload();
  }

  return (
    <>
      <MarketplacesHeader description="O que foi lido e enviado a cada canal. Falhas são repetidas sozinhas, com espera crescente; as que esgotam as tentativas podem ser reprocessadas aqui." />
      <div className="toolbar">
        <Views value={tab} views={[['jobs', 'Tarefas'], ['logs', 'Registros das chamadas']]} onChange={setTab} />
        <FilterSelect label="Conexão" all="Todas as conexões" value={connectionId} options={(conns ?? []).map((c) => ({ value: c.id, label: c.label }))} onChange={setConnectionId} />
        {tab === 'jobs' && <FilterSelect label="Situação" all="Todas as situações" value={status} options={Object.entries(STATUS).map(([value, [l]]) => ({ value, label: l }))} onChange={setStatus} />}
      </div>
      {(jobs.error || logs.error) && <Alert kind="error">{jobs.error || logs.error}</Alert>}
      {tab === 'jobs' && (
        <>
          {!rows && !jobs.error && <Skeleton rows={6} />}
          {rows?.length === 0 && <EmptyState title="Nenhuma tarefa">As sincronizações aparecem aqui assim que uma conexão for ativada.</EmptyState>}
          {!!rows?.length && (
            <section className="card"><div className="table-wrap"><table>
              <thead><tr><th>Início</th><th>Conexão</th><th>Tarefa</th><th>Situação</th><th className="num">Tentativas</th><th>Erro</th><th /></tr></thead>
              <tbody>{rows.map((j) => (
                <tr key={j.id}>
                  <td>{when(j.createdAt)}</td><td>{label(j.connectionId)}</td><td>{TYPE[j.type] ?? j.type}</td>
                  <td><span className={`badge ${STATUS[j.status]?.[1] ?? ''}`}>{STATUS[j.status]?.[0] ?? j.status}</span>{j.status === 'QUEUED' && j.attempts > 0 && <div className="muted" style={{ fontSize: '0.78rem' }}>nova tentativa em {when(j.runAt)}</div>}</td>
                  <td className="num">{j.attempts}/{j.maxAttempts}</td><td className="muted" style={{ maxWidth: 360 }}>{j.lastError ?? ''}</td>
                  <td className="actions">{manage && ['FAILED', 'DEAD'].includes(j.status) && <button className="btn sm" onClick={() => retry(j)}>Reprocessar</button>}</td>
                </tr>
              ))}</tbody>
            </table></div></section>
          )}
        </>
      )}
      {tab === 'logs' && (
        <>
          {!logs.data && !logs.error && <Skeleton rows={6} />}
          {logs.data?.length === 0 && <EmptyState title="Sem registros">Nenhuma chamada registrada ainda.</EmptyState>}
          {!!logs.data?.length && (
            <section className="card"><div className="table-wrap"><table>
              <thead><tr><th>Quando</th><th>Conexão</th><th>Nível</th><th>Operação</th><th>Mensagem</th><th className="num">ms</th></tr></thead>
              <tbody>{logs.data.map((l) => <tr key={l.id}><td>{when(l.createdAt)}</td><td>{label(l.connectionId)}</td><td><span className={`badge ${l.level === 'error' ? 'danger' : l.level === 'warn' ? 'warn' : ''}`}>{l.level === 'error' ? 'erro' : l.level === 'warn' ? 'aviso' : 'info'}</span></td><td className="mono">{l.operation}</td><td className="muted">{l.message}</td><td className="num">{l.durationMs ?? ''}</td></tr>)}</tbody>
            </table></div></section>
          )}
        </>
      )}
    </>
  );
}

import { ORDER_GRACE_MS, planStock, RemoteState } from './marketplace';

const now = new Date('2026-12-14T12:00:00Z');
const remote = (available: number, reserved = 0, otherHeld = 0) => ({ externalItemId: 'A', available, reserved, otherHeld, onHand: available + reserved + otherHeld }) as unknown as Parameters<typeof planStock>[0]['remote'];
const known = (available: number, settled: boolean, minutesAgo = 10): RemoteState => ({ available, onHand: available, reserved: 0, since: new Date(now.getTime() - minutesAgo * 60_000).toISOString(), settled });

describe('planStock', () => {
  it('não mexe quando o disponível já é o do ERP', () => {
    expect(planStock({ target: 5, remote: remote(5, 2), known: null, now, ordersReadAt: null }).action).toBe('none');
  });
  it('baixa na hora, mesmo sem conhecer o saldo, e preserva reservas e avarias de lá', () => {
    expect(planStock({ target: 3, remote: remote(10, 2, 1), known: null, now, ordersReadAt: null })).toMatchObject({ action: 'set', onHand: 6 });
  });
  it('segura o aumento enquanto uma venda desconhecida puder explicar o saldo menor', () => {
    const p = { target: 10, remote: remote(8), now };
    expect(planStock({ ...p, known: null, ordersReadAt: null }).action).toBe('hold');
    expect(planStock({ ...p, known: known(10, true), ordersReadAt: new Date(now.getTime() - 60_000) }).action).toBe('hold'); // acabou de mudar
    const since = new Date(known(8, false).since).getTime();
    expect(planStock({ ...p, known: known(8, false), ordersReadAt: new Date(since + ORDER_GRACE_MS - 1) }).action).toBe('hold');
    expect(planStock({ ...p, known: known(8, false), ordersReadAt: new Date(since + ORDER_GRACE_MS) })).toMatchObject({ action: 'set', onHand: 10 });
  });
  it('aumenta na hora quando o saldo lá é o que já se conhecia', () => {
    expect(planStock({ target: 10, remote: remote(8), known: known(8, true), now, ordersReadAt: null })).toMatchObject({ action: 'set', onHand: 10 });
  });
});

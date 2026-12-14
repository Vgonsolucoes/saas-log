'use client';

import { useMemo, useRef, useState } from 'react';
import { brl, dateBr } from '@/lib/format';

export interface Point { day: string; marketplace: string; orders: number; revenue: number }
const DAY = 86_400_000;
const compact = (n: number) => (n >= 1000 ? `${(n / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} mil` : n.toLocaleString('pt-BR', { maximumFractionDigits: 0 }));
const niceMax = (v: number) => { if (v <= 0) return 1; const p = 10 ** Math.floor(Math.log10(v)); const m = v / p; return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p; };

/** Total vendido por dia (por semana, em períodos longos). O detalhe por marketplace aparece ao passar o mouse ou focar a barra. */
export function DailySales({ points, from, to, labels }: { points: Point[]; from: string; to: string; labels: Record<string, string> }) {
  const ref = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<{ i: number; x: number; y: number } | null>(null);
  const bars = useMemo(() => {
    // sem data informada, vai do primeiro ao último dia com venda
    const start = Date.parse(from || points[0]?.day); const end = Date.parse(to || points[points.length - 1]?.day);
    const days = Math.min(1100, Math.round((end - start) / DAY) + 1);
    if (!(days > 0)) return [];
    const step = days > 62 ? 7 : 1;
    const out = Array.from({ length: Math.ceil(days / step) }, (_, i) => ({ day: new Date(start + i * step * DAY).toISOString().slice(0, 10), weekly: step === 7, total: 0, orders: 0, by: {} as Record<string, number> }));
    for (const p of points) {
      const b = out[Math.floor((Date.parse(p.day) - start) / DAY / step)];
      if (b) { b.total += p.revenue; b.orders += p.orders; b.by[p.marketplace] = (b.by[p.marketplace] ?? 0) + p.revenue; }
    }
    return out;
  }, [points, from, to]);
  if (!points.length || !bars.length) return <p className="empty">Nenhuma venda no período.</p>;

  const W = 560, H = 220, L = 46, B = 26, T = 10, R = 6;
  const max = niceMax(Math.max(...bars.map((b) => b.total)));
  const bw = (W - L - R) / bars.length; const w = Math.max(2, Math.min(28, bw - 2));
  const y = (v: number) => T + (H - T - B) * (1 - v / max);
  const every = Math.ceil(bars.length / 7);
  const name = (b: (typeof bars)[number]) => `${b.weekly ? 'Semana de ' : ''}${dateBr(b.day)}`;
  const hot = tip ? bars[tip.i] : undefined;
  return (
    <>
      <div className="dv-wrap" ref={ref} onMouseLeave={() => setTip(null)}>
        <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label="Valor vendido por dia, em reais" style={{ display: 'block' }}>
          {[0, 0.25, 0.5, 0.75, 1].map((k) => <g key={k}><line x1={L} x2={W - R} y1={y(k * max)} y2={y(k * max)} stroke="var(--border)" /><text x={L - 6} y={y(k * max) + 4} textAnchor="end" fontSize="10" fill="var(--muted)">{compact(k * max)}</text></g>)}
          {bars.map((b, i) => {
            const x = L + bw * i + (bw - w) / 2; const h = y(0) - y(b.total); const r = Math.min(4, w / 2, h);
            const move = (e: { clientX: number; clientY: number }) => { const q = ref.current!.getBoundingClientRect(); setTip({ i, x: e.clientX - q.left, y: e.clientY - q.top - 10 }); };
            const focus = () => { const k = ref.current!.getBoundingClientRect().width / W; setTip({ i, x: (x + w / 2) * k, y: y(b.total) * k - 6 }); };
            return (
              <g key={b.day} onMouseMove={move} onMouseEnter={move}>
                <rect x={L + bw * i} y={T} width={bw} height={H - T - B} fill="transparent" />
                {b.total > 0 && <path className="dv-bar" tabIndex={0} aria-label={`${name(b)}: ${brl(b.total)}`} onFocus={focus} onBlur={() => setTip(null)} fill="var(--dv-1)"
                  d={`M${x},${y(0)} V${y(0) - h + r} Q${x},${y(0) - h} ${x + r},${y(0) - h} H${x + w - r} Q${x + w},${y(0) - h} ${x + w},${y(0) - h + r} V${y(0)} Z`} />}
                {i % every === 0 && <text x={L + bw * i + bw / 2} y={H - 9} textAnchor="middle" fontSize="10" fill="var(--muted)">{dateBr(b.day).slice(0, 5)}</text>}
              </g>
            );
          })}
        </svg>
        {tip && hot && (
          <div className="dv-tip" role="status" style={{ left: Math.max(tip.x, 90), top: Math.max(tip.y, 40) }}>
            <b>{name(hot)}</b>{brl(hot.total)} · {hot.orders} pedido(s)
            {Object.entries(hot.by).map(([m, v]) => <span key={m} style={{ display: 'block', color: 'var(--text-2)' }}>{labels[m] ?? m}: {brl(v)}</span>)}
          </div>
        )}
      </div>
      <details style={{ marginTop: 6 }}><summary className="muted">Ver como tabela</summary>
        <div className="table-wrap"><table><thead><tr><th>Dia</th><th className="num">Pedidos</th><th className="num">Valor</th></tr></thead><tbody>{bars.filter((b) => b.orders).map((b) => <tr key={b.day}><td>{name(b)}</td><td className="num">{b.orders}</td><td className="num">{brl(b.total)}</td></tr>)}</tbody></table></div>
      </details>
    </>
  );
}

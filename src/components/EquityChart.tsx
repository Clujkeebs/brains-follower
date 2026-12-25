import { useId, useRef, useState } from 'react';
import type { EquityPoint } from '../lib/types';
import { fmtSignedUsd, fmtTime, fmtUsd } from '../lib/format';

const W = 720;
const H = 180;
const PAD_Y = 14;

/** Closed-trade equity over time. Pointer or arrow keys read out each point; a table has the same values. */
export function EquityChart({ points, starting }: { points: EquityPoint[]; starting: number }) {
  const [at, setAt] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const fillId = useId();
  if (points.length < 2) return null;

  const vals = points.map((p) => p.equity);
  const min = Math.min(starting, ...vals);
  const max = Math.max(starting, ...vals);
  const span = max - min || Math.max(1, max * 0.01);
  const x = (i: number) => (i / (points.length - 1)) * W;
  const y = (v: number) => H - PAD_Y - ((v - min) / span) * (H - PAD_Y * 2);
  const line = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.equity).toFixed(1)}`).join(' ');
  const last = points.length - 1;
  const cur = at === null ? null : points[at];
  const change = at !== null && at > 0 ? points[at].equity - points[at - 1].equity : null;

  const pick = (clientX: number) => {
    const r = box.current?.getBoundingClientRect();
    if (!r || r.width === 0) return;
    setAt(Math.min(last, Math.max(0, Math.round(((clientX - r.left) / r.width) * last))));
  };

  return (
    <figure className="chart">
      <div
        ref={box}
        className="chart-plot"
        tabIndex={0}
        role="img"
        aria-label={`Equity after each closed trade: from ${fmtUsd(starting)} to ${fmtUsd(vals[last])} over ${last} trade${last === 1 ? '' : 's'}. Use the arrow keys to read each point.`}
        onPointerMove={(e) => pick(e.clientX)}
        onPointerDown={(e) => pick(e.clientX)}
        onPointerLeave={() => setAt(null)}
        onBlur={() => setAt(null)}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
          e.preventDefault();
          setAt((v) => Math.min(last, Math.max(0, (v ?? last) + (e.key === 'ArrowRight' ? 1 : v === null ? 0 : -1))));
        }}
      >
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <linearGradient id={fillId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.22" />
              <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d={`${line} L${W},${H} L0,${H} Z`} fill={`url(#${fillId})`} />
          <line x1="0" x2={W} y1={y(starting)} y2={y(starting)} className="chart-base" />
          <path d={line} className="chart-line" />
          {at !== null && <line x1={x(at)} x2={x(at)} y1="0" y2={H} className="chart-cross" />}
        </svg>
        <span className="chart-dot" style={{ left: `${(x(at ?? last) / W) * 100}%`, top: `${(y(vals[at ?? last]) / H) * 100}%` }} />
        {cur && (
          <div className="tip" role="status" style={{ left: `${Math.min(84, Math.max(16, (x(at as number) / W) * 100))}%` }}>
            <b className="num">{fmtUsd(cur.equity)}</b>
            <span>{at === 0 ? 'Start' : `${fmtSignedUsd(change)} · ${fmtTime(cur.ts)}`}</span>
          </div>
        )}
      </div>
      <figcaption>
        <span>Start {fmtUsd(starting)}</span>
        <span>After {last} closed trade{last === 1 ? '' : 's'}</span>
      </figcaption>
      <details className="more">
        <summary>Show as a table</summary>
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Closed</th>
                <th scope="col">Equity</th>
              </tr>
            </thead>
            <tbody>
              {points.map((p, i) => (
                <tr key={`${p.ts}-${i}`}>
                  <td>{i === 0 ? 'Start' : fmtTime(p.ts)}</td>
                  <td className="num">{fmtUsd(p.equity)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}

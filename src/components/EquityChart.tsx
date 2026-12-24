import type { EquityPoint } from '../lib/types';
import { fmtTime, fmtUsd } from '../lib/format';

export function EquityChart({ points, starting }: { points: EquityPoint[]; starting: number }) {
  const W = 720;
  const H = 170;
  const PAD = 10;
  const vals = points.map((p) => p.equity);
  const min = Math.min(starting, ...vals);
  const max = Math.max(starting, ...vals);
  const span = max - min || Math.max(1, Math.abs(max) * 0.01);
  const lo = min - span * 0.12;
  const hi = max + span * 0.12;
  const x = (i: number) => (points.length <= 1 ? W / 2 : PAD + (i / (points.length - 1)) * (W - PAD * 2));
  const y = (v: number) => H - PAD - ((v - lo) / (hi - lo)) * (H - PAD * 2);
  const line = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.equity).toFixed(1)}`).join(' ');
  const area = `${line} L${x(points.length - 1).toFixed(1)},${H - PAD} L${x(0).toFixed(1)},${H - PAD} Z`;
  const last = vals.length > 0 ? vals[vals.length - 1] : starting;
  const up = last >= starting;
  const first = points[0];
  const showStartRow = !(first && first.label.toLowerCase() === 'start' && first.equity === starting);
  const stroke = up ? '#c8f73c' : '#ff6b5e';
  const zeroY = y(starting);
  return (
    <div className="chart">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`Equity curve: start ${fmtUsd(starting)}, now ${fmtUsd(last)}`}
      >
        <title>
          Equity curve from {fmtUsd(starting)} to {fmtUsd(last)}
        </title>
        <defs>
          <linearGradient id="eqfill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={stroke} stopOpacity="0.28" />
            <stop offset="100%" stopColor={stroke} stopOpacity="0" />
          </linearGradient>
        </defs>
        <line x1={PAD} x2={W - PAD} y1={zeroY} y2={zeroY} stroke="#2a3340" strokeDasharray="4 5" strokeWidth="1" />
        {points.length > 1 && <path d={area} fill="url(#eqfill)" />}
        <path d={line} fill="none" stroke={stroke} strokeWidth="2.2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
        {points.length === 1 && <line x1={PAD} x2={W - PAD} y1={y(starting)} y2={y(starting)} stroke={stroke} strokeWidth="2" strokeDasharray="3 4" />}
      </svg>
      <div className="chart-axis">
        <span>start {fmtUsd(starting)}</span>
        <span>now {fmtUsd(last)}</span>
      </div>
      <details className="chart-data">
        <summary>Show equity data table</summary>
        <table>
          <caption>Equity curve data</caption>
          <thead>
            <tr>
              <th scope="col">Point</th>
              <th scope="col">Equity</th>
            </tr>
          </thead>
          <tbody>
            {showStartRow && (
              <tr>
                <td>Start</td>
                <td className="num">{fmtUsd(starting)}</td>
              </tr>
            )}
            {points.map((p, i) => (
              <tr key={`${p.ts}-${i}`}>
                <td>{p.label || fmtTime(p.ts)}</td>
                <td className="num">{fmtUsd(p.equity)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}

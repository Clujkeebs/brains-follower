import type { PositionRow } from '../lib/types';
import { fmtPrice } from '../lib/format';

/** One price axis from the stop to the last target, with entry, targets and the current price at true scale. */
export function PriceLadder({ pos }: { pos: PositionRow }) {
  const entry = pos.entry_price ?? pos.planned_entry;
  const mark = pos.current_price;
  if (entry === null) return null;
  const targets = pos.take_profits.map((t) => t.price);
  const all = [pos.stop_loss, entry, ...targets, ...(mark !== null ? [mark] : [])];
  const lo = Math.min(...all);
  const hi = Math.max(...all);
  if (!(hi > lo)) return null;
  // The stop is always on the left, for longs and shorts.
  const long = pos.direction === 'long';
  const at = (p: number) => ((long ? p - lo : hi - p) / (hi - lo)) * 100;
  const gain = mark !== null && (long ? mark >= entry : mark <= entry);
  const from = mark !== null ? Math.min(at(entry), at(mark)) : 0;
  const width = mark !== null ? Math.abs(at(mark) - at(entry)) : 0;
  const lastTarget = targets[targets.length - 1];
  return (
    <div
      className="ladder"
      role="img"
      aria-label={`Stop ${fmtPrice(pos.stop_loss)}, entry ${fmtPrice(entry)}, now ${fmtPrice(mark)}, targets ${targets.map((t) => fmtPrice(t)).join(', ')}`}
    >
      <div className="ladder-track">
        {mark !== null && <span className={`ladder-fill ${gain ? 'up' : 'down'}`} style={{ left: `${from}%`, width: `${width}%` }} />}
        <span className="ladder-tick stop" style={{ left: `${at(pos.stop_loss)}%` }} />
        <span className="ladder-tick" style={{ left: `${at(entry)}%` }} />
        {pos.take_profits.map((t, i) => (
          <span key={i} className={`ladder-tick target ${t.hitAt ? 'hit' : ''}`} style={{ left: `${at(t.price)}%` }} />
        ))}
        {mark !== null && <span className={`ladder-now ${gain ? 'up' : 'down'}`} style={{ left: `${at(mark)}%` }} />}
      </div>
      <div className="ladder-ends num">
        <span>Stop {fmtPrice(pos.stop_loss)}</span>
        {lastTarget !== undefined && <span>Last target {fmtPrice(lastTarget)}</span>}
      </div>
    </div>
  );
}

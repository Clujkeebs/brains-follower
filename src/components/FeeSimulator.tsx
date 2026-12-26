import { useState } from 'react';
import { simulateFees } from '../lib/fees';
import { fmtPrice, fmtQty, fmtSignedPct, fmtSignedUsd, fmtUsd } from '../lib/format';
import { Facts, Section, signTone } from './ui';

const n = (v: string) => (v.trim() === '' ? NaN : Number(v));

/**
 * Leveraged fee calculator for one trade. It only shows numbers: nothing is saved or traded.
 * The fee, maker fee and slippage come from the trading draft, so unsaved values can be tested.
 */
export function FeeSimulator({ feePct, makerFeePct, slippageBps }: { feePct: number; makerFeePct: number; slippageBps: number }) {
  const [side, setSide] = useState<'long' | 'short'>('long');
  const [orderType, setOrderType] = useState<'market' | 'limit'>('market');
  const [margin, setMargin] = useState('100');
  const [leverage, setLeverage] = useState('10');
  const [entry, setEntry] = useState('100');
  const [exit, setExit] = useState('110');
  const [funding, setFunding] = useState('0');
  const [hours, setHours] = useState('0');

  const r = simulateFees({
    side,
    margin: n(margin),
    leverage: n(leverage),
    entry: n(entry),
    exit: n(exit),
    feePct,
    makerFeePct,
    orderType,
    slippageBps,
    fundingRatePct8h: hours.trim() === '' ? 0 : n(funding) || 0,
    holdHours: hours.trim() === '' ? 0 : n(hours) || 0,
  });

  const pickSide = (next: 'long' | 'short') => {
    if (next === side) return;
    setSide(next);
    // Swap the example exit price so the default example stays profitable.
    if (exit.trim() === '110') setExit('90');
    else if (exit.trim() === '90') setExit('110');
  };

  const fundingText =
    r.fundingCost > 0 ? `-${fmtUsd(r.fundingCost)} paid` : r.fundingCost < 0 ? `+${fmtUsd(-r.fundingCost)} received` : fmtUsd(0);

  return (
    <Section title="Fee simulator">
      <p className="lede">Perp style: margin × leverage = notional. Fees are charged on the notional on both sides. Nothing here is saved or traded.</p>
      <div className="grid">
        <label className="field">
          <span>Direction</span>
          <select className="input" value={side} onChange={(e) => pickSide(e.target.value === 'short' ? 'short' : 'long')}>
            <option value="long">Long (buy)</option>
            <option value="short">Short (sell)</option>
          </select>
        </label>
        <label className="field">
          <span>Order type</span>
          <select className="input" value={orderType} onChange={(e) => setOrderType(e.target.value === 'limit' ? 'limit' : 'market')}>
            <option value="market">Market (taker fee)</option>
            <option value="limit">Limit (maker fee)</option>
          </select>
          <small>A limit entry does not pay slippage. A market entry does.</small>
        </label>
        <label className="field">
          <span>Margin</span>
          <span className="input-unit">
            <input className="input num" type="number" inputMode="decimal" min={1} step={1} value={margin} onChange={(e) => setMargin(e.target.value)} />
            <i>$</i>
          </span>
          <small>The cash you put in. Notional = margin × leverage.</small>
        </label>
        <label className="field">
          <span>Leverage</span>
          <span className="input-unit">
            <input className="input num" type="number" inputMode="decimal" min={1} max={50} step={1} value={leverage} onChange={(e) => setLeverage(e.target.value)} />
            <i>×</i>
          </span>
          <small>1 = no leverage. Up to 50x.</small>
        </label>
        <label className="field">
          <span>Entry price</span>
          <input className="input num" type="number" inputMode="decimal" min={0} step="any" value={entry} onChange={(e) => setEntry(e.target.value)} />
        </label>
        <label className="field">
          <span>Exit price</span>
          <input className="input num" type="number" inputMode="decimal" min={0} step="any" value={exit} onChange={(e) => setExit(e.target.value)} />
        </label>
        <label className="field">
          <span>Funding per 8h</span>
          <span className="input-unit">
            <input className="input num" type="number" inputMode="decimal" step={0.001} value={funding} onChange={(e) => setFunding(e.target.value)} />
            <i>%</i>
          </span>
          <small>Positive = longs pay, shorts receive. Negative = the reverse.</small>
        </label>
        <label className="field">
          <span>Hold time</span>
          <span className="input-unit">
            <input className="input num" type="number" inputMode="decimal" min={0} step={1} value={hours} onChange={(e) => setHours(e.target.value)} />
            <i>hours</i>
          </span>
          <small>Funding is charged every 8 hours you hold.</small>
        </label>
      </div>

      {!r.ok ? (
        <p className="warn">{r.error}</p>
      ) : (
        <>
          <Facts
            rows={[
              ['Margin', fmtUsd(r.margin)],
              ['Notional', fmtUsd(r.notional)],
              ['Quantity', fmtQty(r.qty)],
              ['Entry fill', fmtPrice(r.entryFill)],
              ['Exit fill', fmtPrice(r.exitFill)],
              ['Entry fee', `${fmtUsd(r.entryFee)} (${r.entryFeePct}%)`],
              ['Exit fee', `${fmtUsd(r.exitFee)} (${Number(r.exitFeePct.toFixed(4))}%)`],
              ['Total fees', fmtUsd(r.feesTotal)],
              ['Slippage cost', fmtUsd(r.slippageCost)],
              ['Funding', fundingText],
              ['Gross PnL', <span className={signTone(r.grossPnl)}>{fmtSignedUsd(r.grossPnl)}</span>],
              ['Net PnL', <span className={signTone(r.netPnl)}>{fmtSignedUsd(r.netPnl)}</span>],
              ['Net on margin', <span className={signTone(r.netPnlPct)}>{fmtSignedPct(r.netPnlPct, 2)}</span>],
              ['Breakeven price', fmtPrice(r.breakevenPrice)],
              ['Move to breakeven', `${fmtPrice(Math.abs(r.breakevenMovePct))}%`],
              ['Approx. liquidation', r.liquidationPrice === null ? '— (1x)' : fmtPrice(r.liquidationPrice)],
            ]}
          />
          <p className="meta">
            Estimate only. Funding uses a fixed rate for the hours you enter. Stops and targets in paper trading fill at their level; this shows what fees and slippage do to one trade.
            {r.side === 'short' ? ' A short profits when the price falls.' : ''}
          </p>
        </>
      )}
    </Section>
  );
}

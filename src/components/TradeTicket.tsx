import { useState, type FormEvent } from 'react';
import { normalizeMaxLeverage } from '../config/settings';
import type { AppState } from '../lib/types';
import { api, type ApiError } from '../lib/api';
import { fmtUsd } from '../lib/format';
import { Section } from './ui';

const LIVE_OR_PAPER = (live: boolean, member: boolean, venue: string) =>
  live ? `Live: a real order on ${member ? `your own ${venue} account` : `your ${venue} account`}.` : 'Paper: simulated with practice money.';

/**
 * Manual trade ticket: buy (long) or sell (short), market or limit, on paper or live.
 * The server picks the most leverage the venue allows for the coin and the stop (Kraken's pair
 * limit in paper mode, at least 2x; the live venue's limit in live mode), up to the desk cap,
 * unless a lower whole number is given here. A stop loss is always required.
 */
export function TradeTicket({ state, busy, refresh }: { state: AppState; busy: boolean; refresh: () => Promise<void> }) {
  const live = state.settings.mode === 'live';
  const member = state.viewer.role === 'member';
  const venue = state.exchange.name;
  const perp = state.exchange.kind === 'perp';
  const priceVenue = live ? venue : 'Kraken';
  const [coin, setCoin] = useState('BTC');
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [orderType, setOrderType] = useState<'market' | 'limit'>('market');
  const [limitPrice, setLimitPrice] = useState('');
  const [stopLoss, setStopLoss] = useState('');
  const [tps, setTps] = useState('');
  const [amount, setAmount] = useState('');
  const [leverage, setLeverage] = useState('');
  const [trailing, setTrailing] = useState('');
  const [working, setWorking] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const free = live ? state.exchange.cash?.total ?? null : state.account.freePaperCash;
  const cap = normalizeMaxLeverage(state.settings.max_leverage);
  const long = side === 'buy';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setResult(null);
    const coinText = coin.trim().toUpperCase();
    if (!coinText) return setResult({ ok: false, text: 'Name a coin, for example BTC.' });
    const stop = Number(stopLoss);
    if (!(stop > 0)) return setResult({ ok: false, text: 'Enter a stop loss above zero.' });
    const limit = Number(limitPrice);
    if (orderType === 'limit' && !(limit > 0)) return setResult({ ok: false, text: 'Enter a limit price above zero.' });
    const tpParts = tps
      .split(/[,\s]+/)
      .map((x) => x.trim())
      .filter(Boolean);
    const tpList = tpParts.map(Number);
    if (tpList.some((x) => !Number.isFinite(x) || x <= 0)) return setResult({ ok: false, text: 'Take profits must be prices above zero, separated by commas.' });
    const body: Record<string, unknown> = { coin: coinText, side, order_type: orderType, stop_loss: stop };
    if (orderType === 'limit') body.limit_price = limit;
    if (tpList.length > 0) body.take_profits = tpList;
    if (amount.trim() !== '') {
      const a = Number(amount);
      if (!(a > 0)) return setResult({ ok: false, text: 'Amount must be dollars above zero.' });
      body.amount = a;
    }
    if (leverage.trim() !== '') {
      const l = Number(leverage);
      if (!Number.isInteger(l) || l < 1 || l > cap) return setResult({ ok: false, text: `Leverage must be a whole number between 1x and ${cap}x.` });
      body.leverage = l;
    }
    if (trailing.trim() !== '') {
      const t = Number(trailing);
      if (!Number.isFinite(t) || t < 0 || t > 50) return setResult({ ok: false, text: 'Trailing stop must be 0 (off) or up to 50 percent.' });
      if (t > 0) body.trailing_stop_pct = t;
    }
    setWorking(true);
    try {
      const res = await api<{ ok: boolean; message?: string }>('/api/trade', { method: 'POST', body });
      setResult({ ok: true, text: res.message || 'Order placed.' });
      setLimitPrice('');
      setStopLoss('');
      setTps('');
      setAmount('');
      setLeverage('');
      setTrailing('');
      await refresh();
    } catch (err) {
      setResult({ ok: false, text: (err as ApiError).message || 'The order did not go through.' });
    } finally {
      setWorking(false);
    }
  };

  return (
    <Section title="Trade ticket">
      <form className="form" onSubmit={submit}>
        <div className="grid">
          <label className="field">
            <span>Coin</span>
            <input className="input" value={coin} maxLength={15} autoCapitalize="characters" autoComplete="off" placeholder="BTC" onChange={(e) => setCoin(e.target.value)} />
          </label>
          <div className="field">
            <span>Side</span>
            <div className="tabs" role="group" aria-label="Side">
              <button type="button" className="tab" aria-pressed={long} onClick={() => setSide('buy')}>
                Buy (long)
              </button>
              <button type="button" className="tab" aria-pressed={!long} onClick={() => setSide('sell')}>
                Sell (short)
              </button>
            </div>
            <small>{long ? 'Profit when the price rises.' : !live ? 'Profit when the price falls. Paper allows shorts on every market, with 1x shorts too.' : perp ? `Profit when the price falls. Opens a ${venue} short perpetual.` : 'Profit when the price falls. Needs Kraken spot margin.'}</small>
          </div>
          <div className="field">
            <span>Order type</span>
            <div className="tabs" role="group" aria-label="Order type">
              <button type="button" className="tab" aria-pressed={orderType === 'market'} onClick={() => setOrderType('market')}>
                Market
              </button>
              <button type="button" className="tab" aria-pressed={orderType === 'limit'} onClick={() => setOrderType('limit')}>
                Limit
              </button>
            </div>
            <small>{orderType === 'market' ? `Opens now at the current ${priceVenue} price.` : 'Waits for the price. Cancelled after 24 hours.'}</small>
          </div>
          {orderType === 'limit' && (
            <label className="field">
              <span>Limit price in $</span>
              <input className="input num" type="number" inputMode="decimal" min={0} step="any" value={limitPrice} placeholder="60000" onChange={(e) => setLimitPrice(e.target.value)} />
              <small>{long ? 'Fills at this price or lower.' : 'Fills at this price or higher.'}</small>
            </label>
          )}
          <label className="field">
            <span>Stop loss in $</span>
            <input className="input num" type="number" inputMode="decimal" min={0} step="any" value={stopLoss} placeholder={long ? 'below the entry' : 'above the entry'} onChange={(e) => setStopLoss(e.target.value)} />
            <small>Required. {long ? 'Must be below the entry price.' : 'Must be above the entry price.'} It sits before the approximate liquidation price.</small>
          </label>
          <label className="field">
            <span>Take profits in $</span>
            <input className="input" value={tps} onChange={(e) => setTps(e.target.value)} placeholder="65000, 70000" autoComplete="off" />
            <small>Optional, up to 4, separated by commas. Empty = one target at 2x the risk.</small>
          </label>
          <label className="field">
            <span>Amount in $</span>
            <input className="input num" type="number" inputMode="decimal" min={0} step="any" value={amount} placeholder="all free cash" onChange={(e) => setAmount(e.target.value)} />
            <small>The cash margin this order may use. Empty = all free cash ({fmtUsd(free)}).</small>
          </label>
          <label className="field">
            <span>Leverage</span>
            <input className="input num" type="number" inputMode="numeric" min={1} max={cap} step={1} value={leverage} placeholder={`max (up to ${cap}x)`} onChange={(e) => setLeverage(e.target.value)} />
            <small>Empty = the most {live ? venue : 'the desk'} allows for this coin and stop, up to {cap}x.{live && !perp ? ' 1 = cash only.' : ' 1 = no leverage (shorts still allowed).'}</small>
          </label>
          <div className="field">
            <label htmlFor="ticket-trailing">Trailing stop</label>
            <input id="ticket-trailing" className="input num" type="number" inputMode="decimal" min={0} max={50} step={0.1} value={trailing} placeholder="off" onChange={(e) => setTrailing(e.target.value)} />
            <div className="chips" role="group" aria-label="Trailing stop presets">
              {[
                ['Off', ''],
                ['1%', '1'],
                ['2%', '2'],
                ['5%', '5'],
              ].map(([label, value]) => (
                <button key={label} type="button" className="chip" aria-pressed={trailing === value} onClick={() => setTrailing(value)}>
                  {label}
                </button>
              ))}
            </div>
            <small>Optional, 0 or empty = off. When set, the stop follows the price in your favor at this distance (%) and never moves back. Checked every minute like the stop.</small>
          </div>
        </div>
        <p className="meta">
          {LIVE_OR_PAPER(live, member, venue)} Free cash: {fmtUsd(free)}. Trades use the most leverage {live ? venue : 'the desk'} allows for the coin, up to {cap}x.
        </p>
        <button className="btn primary" type="submit" disabled={busy || working || !coin.trim() || !(Number(stopLoss) > 0)}>
          {working ? 'Placing…' : orderType === 'limit' ? `Place limit order: ${long ? 'long' : 'short'} ${coin.trim().toUpperCase() || 'coin'}` : `Open ${long ? 'long' : 'short'} trade: ${coin.trim().toUpperCase() || 'coin'}`}
        </button>
        {result && (
          <div className={result.ok ? 'notice' : 'notice down'} role={result.ok ? 'status' : 'alert'}>
            <p>{result.text}</p>
          </div>
        )}
        <p className="meta">Leverage multiplies gains and losses. A stop loss is required. Not financial advice.</p>
      </form>
    </Section>
  );
}

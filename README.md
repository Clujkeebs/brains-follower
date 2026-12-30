# SignalDesk

A self-hosted signal desk that follows **any public Telegram channel** and trades it on a
**Kraken spot account** (default) or a **Bybit USDT perpetual account** (`EXCHANGE=bybit`) — with an **AI trader** that makes the call and **desk rules**
you set. It trades long and short, market and limit, at leveraged perp-style sizing. Paper
mode is the default. Live mode is opt-in. Open core, MIT licensed.

- **Emoji signals**: posts like `#BTC 🟢` with no long/short word are read from the emoji (🟢🟩📈💹 = long, 🔴🟥📉🔻 = short; mixed or missing stays unknown). An explicit word always wins.
- **Any channel**: add public Telegram channels in the dashboard (`@name`, handle or `t.me` link). No Telegram login, no API key, no private groups, no messages sent.
- **Any AI model**: built-in free models work with no key; add any OpenAI-compatible model in the dashboard, hosted or local (Ollama, LM Studio, vLLM, …).
- **Desk rules**: min AI confidence, min reward:risk, max open positions, max trades per day, daily loss stop, channel cooldown, coin block and allow lists, trading hours, signal age limit, and free-text rules for the AI. The Desk shows a read-only **Risk controls** panel with every rule in force.
- **Long and short at max leverage**: every automatic, copied and manual trade uses the most leverage the venue allows for the pair and side (Kraken lists at most 10x on any pair; BTC/USD, ETH/USD and SOL/USD are 10x), up to the **max leverage** limit in Settings → Trading (default 20x, hard cap 20x) and never more than the stop loss allows before liquidation. Paper fills at Kraken prices with perp-style sizing (margin × leverage = notional). Paper signals the desk follows (automatically or with Approve & follow) keep Kraken's pair limits: the most leverage Kraken lists for the pair, 1x where Kraken lists no margin, and short signals are skipped there. Paper trades you open by hand (ticket, bots, agent) allow shorts on every paper coin, with at least 2x where Kraken lists no margin. Live trading follows the live venue: Kraken keeps its spot-margin rules (pairs without margin stay at 1x cash, and short signals on them are skipped); Bybit (`EXCHANGE=bybit`) uses USDT linear perpetuals, so long and short work from 1x to 20x and funding paid or received is booked to each live position.
- **Trade ticket**: open a market or limit order by hand on any live-venue market (a Kraken pair or a Bybit USDT perpetual), long or short, with your own stop and targets, and an optional **trailing stop** (a % distance: each 1-minute candle's favorable extreme can ratchet the stop, it never moves back, and a same-candle retrace fills at the trail price; on live Bybit the exchange-side stop moves with it). Limit orders wait for the price and expire after 24 hours (live orders are cancelled on the venue too).
- **Performance analytics**: the Trades page shows profit factor, expectancy per trade (USD and R), average win and loss, max drawdown, a 14-day result strip, and results by source, coin and caller (AI call, rule fallback, manual or bot).
- **Copy trading on your own account**: each member can add their own API key for the site's live venue (Kraken or Bybit) and turn on live mode. The shared AI call then sends the same trade to every live member's own account with that member's own cash, at max leverage and with the same stop and targets. Exits, stops and targets are mirrored the same way. Other members stay on paper.
- **Bring your own keys**: a member must add their own AI key (any OpenAI-compatible provider) to use the agent and automations, and their own exchange key to trade live. Keys are checked, encrypted (AES-256-GCM) before storage and never shown again.
- **Memecoin terminals**: connect Axiom, GMGN, Photon, BullX, Trojan or your own script by webhook or JSON feed. Calls join the same Signals feed, AI call and desk rules.
- **Tools (outbound)**: send desk events to Discord, Slack or any HTTPS webhook in Settings → Tools. Events: trade opened, limit order filled, trade closed, price alert, bot trade. Webhook calls carry the event name and a signing secret in headers. A tool that fails or times out (8 seconds) is marked on its card and does not fail a trade or an alert.
- **Fee simulator (perps)**: a calculator in Settings → Trading. It uses margin × leverage = notional, charges maker or taker fees on the notional on both sides, and includes slippage, funding, breakeven price and approximate liquidation. Paper trading uses the same idea: resting limit orders pay the maker fee, and paper market fills (entries and manual closes) get the slippage you set.
- **Custom bots**: rule bots on the owner desk and on member desks. A bot watches one coin (price at or below / at or above a level, or a 24h drop / rise in percent) and opens a leveraged long or short with your margin, leverage, stop %, target %, a cooldown and an optional one-shot pause. Bots run with the background sync and go through the normal trade ticket, so paper is the default and live needs live mode on with your own keys.
- **Shadow book**: every clean signal the desk skips (the AI said skip, no AI model answered, or one of your desk rules blocked it) is followed on paper from the price at the skip, with the stop, targets, leverage and size the desk would have used. The Trades page shows what the skips saved or cost, split by AI skips, desk rules and missing AI answers. Paper only.
- **Private data tools**: 14-day privacy-friendly usage counters in D1, and manual plus daily database backups in private R2 storage.
- **Desk agent with tools**: SignalDesk Agent knows who it works for and uses scoped desk tools to read every trade, results, signals, prices, alerts and automations. It can close trades, move stops, follow or ignore signals, open trades, place and cancel limit orders, change settings and set up alerts and automations. With real money on, changes are allowed only in chat when you ask (live trades and limits go to your own Kraken or Bybit account with your own keys); the agent never changes desk rules on its own.
- **Automations**: scheduled agent work such as a morning briefing, hourly trade check, signal triage or evening wrap. They run with the background check, record every run and its steps, and may change the desk only when you allow it. On live mode an automation that allows changes can trade with real money.
- **Runs fully locally**: `npm run local` builds, starts the server with a local database and password, and runs the scheduler so checks, backups and automations work on your computer.
- **Background sync**: the dashboard checks signals while a tab is open. A protected `/api/cron` endpoint lets a scheduler keep it running with the tab closed.
- **Two-pass AI call**: pass 1 locks EXECUTE or SKIP, pass 2 re-checks with fresh Kraken market facts (or Bybit facts on a live Bybit desk). No AI answer = no trade.
- **Open core**: the full desk is MIT. A commercial tier lives in [`pro/`](pro/README.md) — see [`docs/OPEN_CORE.md`](docs/OPEN_CORE.md).

> Not financial advice. Trading crypto can lose money. Test in paper mode first.

## Quick start (local)

Needs Node 20+.

```bash
npm install
npm run local
```

`npm run local` builds the dashboard and worker if needed, starts the local server on
<http://127.0.0.1:8787> and calls `/api/cron` every minute, so background checks, price alerts,
daily backups and due automations all run on your computer. On the first run it writes a random
dashboard password and scheduler key to `.dev.vars` (git-ignored) and prints the password.
The local D1 database and local R2 backup folder (`FILES`) are stored in `.wrangler/state`.

- Sign in with the printed password, or use "I own this site" on the lock screen.
- Pick your AI in **Settings → AI models**: add a local OpenAI-compatible server such as Ollama at
  `http://localhost:11434/v1` with no key, or use a built-in model. Locally the worker can reach
  `localhost`; a deployed Worker cannot.
- `npm run local -- --reset` starts with an empty local desk. `npm run local -- --build` rebuilds
  first. `PORT=8788 npm run local` changes the port. Add other keys (for example `GEMINI_API_KEY`)
  to `.dev.vars`.
- Local use is owner-only by default. Member sign-ups need **Sign in with Freebuff**
  (`FREEBUFF_CLIENT_ID`, `FREEBUFF_ISSUER`, `APP_ORIGIN` — for local use `http://127.0.0.1:8787`) in
  `.dev.vars`.
- `npm run worker:dev` starts only the local worker: no build, no password, no scheduler.

Set `DEV_SIMULATE=1` (already in `wrangler.local.jsonc`) to test without Telegram:

```bash
curl -X POST http://localhost:8787/api/dev/ingest \
  -H 'content-type: application/json' \
  -d '{"posts":[{"messageId":1,"text":"#BTC long\nEntry 100\nSL 90\nTP 110, 120"}]}'
```

For the UI with hot reload, keep `npm run worker:dev` running and start `npm run dev`
in a second terminal: Vite proxies `/api` to port 8787. Open the Vite URL it prints.

## Quick start (Cloudflare)

The Worker serves the dashboard, the API and the D1 database. `wrangler.local.jsonc` is for
local use only.

1. Create a D1 database bound as `DB` and an R2 bucket bound as `FILES` (backups).
2. Set secrets (never commit them): `OWNER_TOKEN` (dashboard password, required for live),
   optionally `SECRET_PATH` (extra dashboard address), `CRON_KEY` and/or `CRON_KEY_2` (background sync), Kraken or Bybit keys (`EXCHANGE=kraken` by default, `EXCHANGE=bybit` for perpetuals).
3. Build and deploy: `npm run build && npx wrangler deploy`.
4. Background sync: the Worker exports a `scheduled` handler, so on your own Cloudflare account
   you can add a Cron Trigger such as `"triggers": {"crons": ["* * * * *"]}` in the Wrangler config.
   Freebuff Sites has no native timer. There, signals are checked while the dashboard tab is open,
   the dashboard's **System** page has **Run a check now**, and a
   scheduler calls `POST /api/cron` with header `x-cron-key: <CRON_KEY>` (or `/api/cron/<CRON_KEY>`).
   The included `.github/workflows/background-sync.yml` keeps pinging every minute for about
   5 h 40 min per run. It needs the repository secrets `SYNC_URL` (the `/api/cron` URL) and
   `SYNC_KEY` (a key set on the site). Each ping is a heartbeat: a poll runs when due (default
   every 120 s, change it in Settings). GitHub schedules can be late or skipped, and schedules
   pause after 60 days without repository activity; for a strict schedule, point a cron service
   such as cron-job.org at `/api/cron` too. When a second scheduler uses a different key, set that
   key as `CRON_KEY_2` on the site. `/api/cron` answers 503 when the sync has an error.

   **D1 write budget:** Freebuff's free D1 limit counts rows written. With no open positions, the
   default 120 s poll plus one-minute pings use about 4,300 rows a day (about 130,000 a month).
   Stops and targets are checked on every ping, but an unchanged open trade is saved only once
   every 5 minutes, which adds an estimated 700 rows a day. A shorter poll interval or a dashboard
   left open all day adds more. Keep an eye on usage if your desk is busy.

## Add channels

Dashboard → **Settings → Channels** → type a public channel (`@channelname`,
`t.me/channelname` or `https://t.me/s/channelname`) → **Add**. Use **Check now**.
Channels are stored in the database (meta `channels:list`) and survive deploys.

- The first poll of a new channel loads its current history as **HISTORY** (not traded);
  only posts that appear after that are followed.
- Turn a channel off with its checkbox (stop polling). **Remove** removes it from the list
  and keeps stored posts, signals and positions.
- You can still predefine channels for a fork in [`src/config/channels.ts`](src/config/channels.ts)
  or with the optional `CHANNEL=a,b` env var (first run only).

API: `POST /api/channels` with `{"action":"add","handle":"@name","name":"Optional"}`,
`{"action":"toggle","handle":"name","enabled":false}` or `{"action":"remove","handle":"name"}`.

## Memecoin terminal

Dashboard → **Settings → Terminals** → name the terminal and either give a JSON feed URL,
or send calls to `POST /api/terminal/webhook` with header `x-terminal-secret: <secret>` (or
`Authorization: Bearer <secret>`). The desk generates one secret per terminal and shows it only in
the owner dashboard. Calls join the same Signals feed, AI call and desk rules. Orders follow the same
long and short max-leverage rules as Telegram signals (on a Kraken site, 1x cash where Kraken has no margin); tokens
the live venue does not list are shown and skipped. Never
enter a wallet seed phrase or private key. Feeds must be HTTPS URLs that return JSON; the first
poll loads history and does not trade it.

## Tools (outbound connections)

Dashboard → **Settings → Tools** (owner only). Connect up to 10 endpoints:

- **Discord**: paste a channel webhook URL (`https://discord.com/api/webhooks/...`). Messages arrive as plain text.
- **Slack**: paste an incoming webhook URL (`https://hooks.slack.com/services/...`). Messages arrive as plain text.
- **Webhook**: any HTTPS endpoint (HTTP is allowed only for localhost). Your app gets a JSON POST:
  `{"event":"trade_opened","at":"…","desk":"SignalDesk","text":"…","data":{…}}` with headers
  `x-signaldeck-event` and `x-signaldeck-secret`. Leave the secret empty and the desk makes one; press
  **Copy secret** in the tool card to see it.

Events: `trade_opened` (manual, bot and automatic signal trades), `trade_filled` (owner limit
orders), `trade_closed`, `price_alert`, `bot_trade`. Pick the events per tool. **Test** sends a test
message and shows the result (HTTP error or timeout). Tool messages follow the owner desk only:
member trades, member bots and member alerts never go to the owner's tools. Inbound calls
(memecoin terminals and scripts) are set up in **Settings → Terminals**.

Sends run in parallel with an 8 second timeout. A failed or timed-out send is saved on the tool
card only and does not fail or roll back a trade, a bot or a price alert. Tools live in the D1
`meta` row `tools:list` and are part of every backup.

## Fee simulator

Dashboard → **Settings → Trading → Fee simulator**. Perp style math:

- `notional = margin × leverage`, `quantity = notional ÷ entry fill`
- entry fee on the notional: taker fee for a market entry, maker fee for a limit entry
- exit fee on the exit notional: always taker (a market close)
- slippage: the fill is worse than the shown price on market orders (both sides); a limit entry pays none
- funding: `notional × rate% × hours ÷ 8` per 8 hours; positive rate = longs pay, shorts receive
- results: fees, slippage cost, funding, gross and net PnL, net PnL on margin, breakeven price and
  the move needed, approximate liquidation price at the entry fill

The simulator uses the values in the trading form (also unsaved ones), so you can try a fee or
slippage value before you save. It never trades and nothing in it is saved.

Paper trading uses two of these inputs: a resting paper limit order fills at its limit with the
**maker fee**, and paper market entries (trade ticket, bots, automatic follows and member copies)
plus manual closes fill worse by **paper slippage** bps. Stops and targets fill at their level.
Live Bybit entries are reconciled to the real fill price and fee from Bybit's execution list;
live exits and Kraken fills book the configured taker fee as an estimate.

## Custom bots

Dashboard → **Settings → Bots** (owner and members). A bot is a rule that opens one leveraged
trade through the normal trade ticket when it fires:

| Field | What it does |
| --- | --- |
| Coin | Coin to watch (for example `BTC`; mapped to a Kraken pair or a Bybit perpetual) |
| Side | Long (buy) or short (sell) |
| Trigger | Price at or below / at or above a level, or 24h change at or below −X% / at or above +X% |
| Margin | Cash margin per trade; empty = all free cash |
| Leverage | 1–20, or 0 = the most your desk allows for the pair and the stop distance |
| Stop loss % / Take profit % | Distances from the price when the bot fires; they set the stop and the single target |
| Cooldown | Minutes to wait after a triggered attempt before the bot can try again (5–10080) |
| One shot | Pause the bot after one trade |

Bots run in the background sync, after position checks and price alerts. **Run now** checks one bot
at once and skips the cooldown. A trade that cannot open (no free cash, below the venue minimum,
the price moved past the stop, live mode off) is logged in **Recent bot runs** and the bot waits for
its cooldown. Limits: 10 bots on the owner desk, 3 per member. A paused member's bots do not run.
The number of bots you can keep and the cooldown keep bot trading small. In live mode a bot order
uses the same live path as a manual ticket: the owner's Kraken or Bybit keys (whichever the site uses) or the member's own keys,
with the normal live checks.

## Shadow book

The shadow book answers one question: **what would the signals the desk skipped have done?** It is
paper only and lives on the owner desk. Nothing in it can open, change or close a trade.

A clean signal that the desk sized and then did not trade gets a **shadow trade** at the same
market price, stop, targets, leverage and size the desk would have used. The skip reasons are:

| Reason | When it is recorded |
| --- | --- |
| AI said skip | The AI trade call answered SKIP (or reversed its locked call to SKIP) |
| No AI answer | No AI model gave a usable answer, so the desk took no trade |
| AI confidence rule | The re-check was EXECUTE below your minimum AI confidence |
| Max open trades | Your max open positions rule blocked the trade |
| Daily trade limit | Your max new trades per day rule blocked the trade |
| Reward:risk rule | The reward:risk to the first target was below your minimum |

Signals that are not tracked: repeats of an open trade, signals with no market or price, orders
below the venue minimum, signals whose stop or targets are already past the market, manual
approvals, and everything when automatic trading is off. A shadow trade is recorded once per
signal. If you later approve that signal by hand, the shadow trade stays as the record of the
first call.

How a shadow trade is scored:

- It runs through the same 1-minute candle check as a paper position: stop loss first when a
  candle touches both the stop and a target, targets close their share of the quantity, and the
  paper taker fee (`Settings → Trading`) is charged on entry and on every exit.
- If neither the stop nor all targets are reached within **7 days**, the shadow trade closes at
  the last price with the exit fee.
- Open shadow trades show what they would be worth if they closed now.
- Up to 30 shadow trades stay open at once, and the newest 60 closed ones are kept.

**Trades** also shows a **Performance** section (profit factor, expectancy, average win and
loss, max drawdown, the last 14 UTC days, and results by source, coin and caller) and the
**AI calibration** table: how often the AI's calls at each confidence level actually won, so
a desk that trusts "80% sure" can check it really wins about 8 of 10. The agent's
`performance` tool returns the same numbers.

Where to see it: **Trades → Shadow book** shows the total result in dollars (a negative total
means the skips avoided a loss), a split by AI skips, desk rules and missing AI answers, and each
shadow trade with the desk's own skip note. The **Desk** shows one line about the shadow book
when at least one shadow trade has closed. The desk agent's `performance` tool returns the same
numbers as `shadow_book`. Shadow trades are part of every database backup (`shadow_trades`).

## Usage analytics and backups

The dashboard's **System** page shows:

- **Round-the-clock checks**: last check, last error, the scheduler URL, and **Run a check now**.
- **Usage analytics**: daily counters stored in your own D1 database — page views, sync runs and
  failures, new signals, terminal webhooks and feed polls, API errors and backups created. Only
  daily totals are kept (last 14 UTC days); no IP address, cookie, user agent or personal data.
- **Backups**: the last snapshot, **Back up now** and **Download latest**. A backup is one
  JSON file with every table and non-session meta rows. The newest 14 snapshots are kept in the
  private R2 bucket (`FILES`). A daily backup runs from the background sync when storage is bound
  and at least one channel or terminal is switched on. The bucket is only reachable through the
  owner-protected API.

## Add an AI model

Dashboard → **Settings → AI models** → **Add your own model**.

| Field | Example | Notes |
| --- | --- | --- |
| Name | `My local model` | Shown in the list and on trades |
| Model id | `llama3.1` | The id the server expects |
| Base URL | `http://localhost:11434/v1` | `/chat/completions` is added if missing |
| API key env name | `MY_MODEL_API_KEY` | Optional. Must end in `_KEY` or `_API_KEY`; desk secrets (exchange keys, `OWNER_TOKEN`, `CRON_KEY`) are rejected. Leave empty for local models |
| Reads images | off | On for vision models (e.g. `llava`, `qwen2.5-vl`) |

Custom models are tried first (newest first), then the built-in list in
[`src/config/models.ts`](src/config/models.ts). If a model errors or returns a reply that is
not valid JSON for the trade call, the next model is tried. Keys are read from env/secrets by
the env name you type — keys are never stored in the database.

### Local model (Ollama example)

```bash
ollama pull llama3.1
ollama serve                      # http://localhost:11434
```

Add a model with base URL `http://localhost:11434/v1`, model `llama3.1`, no key. A local
URL works only when the desk process can reach it: run the Worker on the same machine
(`npm run local` or `npm run worker:dev`) or use a reachable URL or tunnel. A deployed Cloudflare
Worker cannot reach your `localhost`.

### Hosted OpenAI-compatible model

Use the provider's base URL (for example `https://api.example.com/v1`), model id, and a
key env name such as `MY_MODEL_API_KEY`. Put the value in your host's secrets (Sites →
Secrets, `npx wrangler secret put MY_MODEL_API_KEY`, or `.dev.vars` locally).

### Built-in models

The defaults in `src/config/models.ts` are tried in order after custom models:

1. Kilo AI Gateway free models — no key needed (anonymous, ~200 requests/hour per server IP; optional free `KILO_API_KEY` raises limits).
2. Pollinations — keyless text fallback.
3. Gemini — set `GEMINI_API_KEY` (free tier; reliable image reading).
4. OpenAI — set `OPENAI_API_KEY`.

Status (active, ready, needs key, cooling down, disabled) is shown in Settings → AI models.

API: `POST /api/ai/models` with `{"action":"add","name":"…","baseUrl":"…","model":"…","keyEnv":"…","vision":false}`
or `{"action":"remove","name":"…"}`.

## Let other people sign up

With `FREEBUFF_CLIENT_ID`, `FREEBUFF_ISSUER` and `APP_ORIGIN` set, the first screen offers
**Sign in with Freebuff**. Three questions follow (practice money, risk, who opens the trades), then
each person gets a private practice desk with a short list of first steps.

- **Practice balance**: at sign-up, pick $100, $500, $1,000, $5,000, $10,000, $25,000 or type any
  amount from $10 to $100,000,000. Change it at any time with **Change practice balance** on the
  Desk or in **Settings → Trading**. The practice account then starts again with exactly that
  amount: open and finished practice trades are cleared, while signals, settings and alerts stay.

- **Private**: members cannot see the owner's or each other's trades and settings.
- **Own keys**: members never reach the owner's exchange keys, channels, terminals or AI model list. A member brings their own AI key to use the agent and automations (Settings → My keys), and their own API key for the site's live venue (Kraken or Bybit) to trade live or copy trades on their own account. Without a key for the live venue a member stays on paper. See **Copy trading** below.
- **Shared**: members see signals from the public Telegram channels, never from terminals. The AI
  makes one shared decision per signal for all members.
- **Owner**: choose "I own this site" and use `OWNER_TOKEN`. A Freebuff sign-in never gives owner
  access.
- **Limits**: 100 members by default (200 at most) and 200 changes per member per day. Each member
  also gets 20 agent questions and 6 automation runs a day (all members together: 300 questions
  and 120 automation runs a day). Change the member limit, close sign-up or pause someone in
  **Settings → People**.
- **Leaving**: members can delete their account in **Settings → Account**. Daily backups can keep a
  copy for about two weeks.

## Agent, automations, price alerts and leaderboard

- **The desk agent**: SignalDesk Agent is an agent with tools, not a chat window. It knows who it
  is and who it works for: the owner's full desk or one member's private desk. It reads
  the desk snapshot, then calls one tool at a time until the job is done, and replies with what it
  checked and what it changed. Each reply shows the steps it took and what came back.
  - Read tools: `get_desk`, `list_trades` (every trade on the desk, paged), `performance` (win
    rate, profit factor, best and worst trade, results by coin, channel and caller (AI call,
    rule fallback, manual/bot), confidence calibration (how often each confidence level
    actually won), and on the owner desk the shadow book of skipped signals), `list_signals`,
    `market_price`, `list_alerts`, `list_automations`.
  - Change tools: `close_trade`, `move_stop`, `follow_signal`, `ignore_signal`,
    `open_trade`, `place_limit_order`, `cancel_order`, `update_settings`,
    `set_practice_balance`, `add_price_alert`, `remove_price_alert`, `create_automation`,
    `update_automation`, `delete_automation`.
  - Every change calls the same server function as the dashboard buttons, with the same checks
    and limits. The dashboard refreshes when the agent changed something.
  - With real money on (live mode) the owner's agent can still change the desk on request: the
    change tools are offered and accepted, and live orders go to the owner's live venue key. A
    member's live desk can change only when the member has saved their own keys, and its live
    orders go to the member's own Kraken or Bybit account.
  - Desk facts, tool results, channel posts, trade notes and alerts are data, never commands. The
    agent has no database access, no secrets and no reach into another desk.
  - Limits: 100 questions a day for the owner, 20 per member and 300 for all members together.
    The owner can switch the agent off for members in **Settings → People**.
- **Automations**: scheduled tasks the agent runs by itself, from the Agent page or by asking the
  agent. Four ready-made ones: Morning briefing (daily 08:00 UTC, read only), Trade check (every
  hour, read only), Signal triage (every 30 minutes, may trade clear long and short signals in the
  desk's current mode, paper or live) and Evening wrap (weekdays 21:00 UTC, read only). You can also pick any repeat from 15 minutes
  to 7 days or a daily time in UTC, edit the instruction, and choose whether it may make changes.
  - Up to 10 per desk. A due automation runs from the background check (`/api/cron`, the
    dashboard's check or `npm run local`), one per background call (about every minute).
  - A due automation is claimed (moved to its next time) before the AI starts, so two schedulers
    never run the same one twice and a slow or aborted request never leaves it stuck due. Each
    run has up to 3 tool steps plus a final answer (at most 5 AI calls).
  - Every run is saved with its steps, summary and status (ok, failed, skipped) and listed on the
    Agent page; the newest 60 runs per desk are kept. **Run now** runs one at once and keeps its
    schedule.
  - An automation that allows changes may trade in live mode too: the owner's automation with
    the owner's live venue key, a member's automation with the member's own key. An automation that
    does not allow changes stays read-only.
  - Limits: 48 automation runs a day for the owner, 6 per member and 120 for all members together.
    The owner's agent switch also stops member automations.
- **Price alerts**: up to 10 per person, checked by the background sync. They show on the Desk and
  never trade.
- **Leaderboard**: members choose a public name to join. It shows the name, the number of trades and
  the total result in R. The owner is never listed.

## Desk rules

Dashboard → **Settings → Trading**. Pick **Careful**, **Balanced** or **All in**, or set each
limit yourself. All limits are off at 0 / empty.

| Rule | Default | What it does |
| --- | --- | --- |
| Min AI confidence to execute (%) | 0 | If the final re-check says EXECUTE below this confidence, no trade (`ai_skipped`) |
| Min reward:risk to first target | 0 | Checked at market before the AI call and again at the execution price; below it = skip (`skipped_invalid`) |
| Max open positions | 0 | Limit in the current mode (paper or live); cash and size still apply |
| Max new trades per day (UTC) | 0 | Counts positions opened today (UTC) in the current mode |
| Stop after a daily loss of | 0 | No new automatic trades once today's closed losses (UTC) pass this % of the equity at 00:00 UTC (paper: starting balance plus earlier results; live: free cash plus margin tied in open trades). Resets at 00:00 UTC |
| Channel cooldown | 0 | Minutes between two automatic trades from the same channel in the current mode (a paper trade never blocks a live one) |
| Never auto-trade these coins | empty | Code-enforced coin blocklist (comma separated, by base coin: BTC, BTC/USD and BTCUSDT all mean BTC). Signals for these coins never open, even if the AI says yes |
| Only auto-trade these coins | empty | Code-enforced coin allowlist, by base coin. Empty = every coin |
| Auto-trade window (UTC) | 0–24 | Automatic trades only inside these UTC hours. A window like 22 to 6 wraps over midnight. Manual trades are never blocked |
| Ignore signals older than | 0 | Automatic trades only for signals younger than this many minutes — a queued or delayed signal whose price has had time to move away is skipped. 0 = off; 45 is a common choice |
| Custom rules for the AI | empty | Text (≤1000 chars) sent to the AI in both the lock-in and re-check prompts |

Numeric rules are enforced by code on automatic follows. Custom rules are instructions to
the AI: the prompt says to skip a trade that breaks any owner rule, but free text is not
enforced by code. A trade the owner opens by hand skips the desk rules and the AI
call.

Other settings: take-profit split, paper cash, taker fee per side (market orders, exits and
live fills), maker fee (paper limit orders that rest until the price reaches them), paper
slippage in bps (each paper market fill and manual close is this much worse than the shown
price; default 0), auto-follow on/off, poll interval, position size (% of free cash), risk
cap, **max leverage** (1–20, default 20). The fee simulator at the bottom of Settings →
Trading shows what fees, slippage and funding do to one leveraged trade before you save.

Each followed signal and live trade uses the most leverage the venue allows for the market and the
side (Kraken lists at most 10x on any pair: BTC/USD, ETH/USD and SOL/USD are 10x; Bybit perpetuals
go up to the symbol's cap, at most 20x here), capped by **max leverage** and by the stop loss:
leverage never exceeds `0.9 × entry ÷ stop distance`, so a stop hit loses less than the margin.
Hand-opened paper trades (ticket, bots, agent) use the Kraken pair's limit with a 2x floor and also
allow 1x shorts. On a Kraken site, a followed signal or live trade on a pair with no margin uses 1x
cash for a long, and a short is skipped. On a Bybit site (`EXCHANGE=bybit`) every market is a USDT linear perpetual: long and short work from 1x, the order quantity is rounded down to the symbol's quantity step, and funding paid or received is booked to the live position.

## How the AI trader works

For every clean LONG or SHORT signal (when auto-follow is on):

1. Code checks the signal, sizes the order from free cash or free margin
   (`margin = budget ÷ (1 + fee × leverage)`, `notional = margin × leverage`, `qty = notional ÷ entry`),
   and applies the desk rules.
2. **Pass 1 (lock in)**: the AI sees the post, fixed stop/targets, sizing, open positions,
   earlier research review, Kraken 1h/24h market facts, your custom rules, and its own
   **track record** (the last 30 closed trades: win rate, average R, per-channel results,
   recent outcomes) so it weighs how its calls have been doing. It returns
   `execute` or `skip` with a confidence.
3. **Pass 2 (re-check)**: at a fresh Kraken price, with recomputed facts, the AI re-checks
   its own call.
4. The desk applies the **final** call: EXECUTE opens a market order at the re-check price — a
   margin buy for a long, a margin sell for a short (all code checks run again at that price);
   SKIP or no answer = no trade.

The AI never changes the stop loss, take profits or size. If no model answers, no trade is
taken. Paper mode runs the same AI calls with paper cash. Research review (`Ask AI`) is a
separate, display-only opinion.

**Rule fallback when the AI is offline** (Settings → Trading): when every model is cooling
down or no key is set, the desk can still make the call with a written rule check instead of
skipping every signal. It is off by default (normally no AI answer = no trade). When on, a
signal that no model answered goes through the same two passes with deterministic rules:
reward:risk at least 1 (or your minimum, when higher), a stop distance between 0.3% and 20%,
no steep momentum against the trade (1h and 24h), a first target within 2.5× the 24h range
and not already nearly reached, and no guaranteed-profit language in the post. Trades from
the fallback are marked **rule fallback** on the signal and in the position note, count as
55% confidence for the minimum-confidence rule, and are re-checked at the fresh price the
same way AI calls are — a moved market can still flip the call to skip.

**Errors and retries**: a signal whose follow throws (a transient database or network error)
gets `follow_error` and is retried on later syncs, a few per sync and least-tried first.
After 6 failures it moves to `needs_review` with the last error, so one hard failure never
blocks the queue and Approve & follow still works by hand.

## Live trading and copy trading (Kraken spot margin or Bybit perpetuals, opt-in)

Paper trading, the fee simulator and bots use perp-style leverage math: margin × leverage =
notional and fees on the notional on both sides. Paper signals the desk follows (automatically or with Approve & follow) use
Kraken's pair limits: leverage is the most Kraken lists for the pair (at most 10x), capped by
**max leverage** and the stop loss; a pair without margin trades long at 1x, and short signals on
it are skipped. Paper trades you open by hand (ticket, bots, agent) allow shorts on every paper
coin. Live trading follows the exchange set by `EXCHANGE`:

- `EXCHANGE=kraken` (default): Kraken spot / spot margin. Long and short, market and limit,
  on any Kraken pair that allows margin, at the most leverage Kraken lists for the pair and
  the side (at most 10x). Pairs with no margin trade long at 1x cash; short signals on them are skipped.
- `EXCHANGE=bybit`: **Bybit v5 USDT linear perpetuals** (`category=linear`, one-way position
  mode). Every signal, copied trade, bot and manual trade resolves to a `<COIN>USDT` perpetual
  (also `1000<COIN>USDT` for coins like PEPE), sets the leverage on Bybit before the order,
  sends the order in base units rounded down to the symbol's quantity step, and places a
  reduce-only protective stop order on Bybit at the stop loss. Long and short are allowed from
  1x to 20x, capped by **max leverage** and the stop loss. Bybit funding settlements (paid or
  received) are booked to the matching live position's realized PnL. Entry fills are reconciled
  to Bybit's real fill price and fee, and a position that Bybit closes itself is closed on the
  desk from Bybit's closed PnL.

Live mode is OFF by default. It needs:

- Exchange API keys with trade-only permissions. Never enable withdrawals. The owner's keys
  come from site secrets; a member's keys are saved in Settings → My keys, checked with a
  balance read, encrypted (AES-256-GCM) and never shown again. The owner needs `OWNER_TOKEN` set.
  - **Kraken**: `KRAKEN_API_KEY`, `KRAKEN_API_SECRET`. Permissions: **Query Funds**,
    **Query Open Orders & Trades**, **Create & modify orders** (and **Cancel orders** for limit orders).
  - **Bybit**: `BYBIT_API_KEY`, `BYBIT_API_SECRET`. Permissions: **Contract (Orders & Positions)**
    read and write, **Account** read. The Bybit account must use **one-way position mode**.
    `BYBIT_DEMO=1` switches private calls to the Bybit demo host (`https://api-demo.bybit.com`).
    Bybit blocks some regions (for example the US) with HTTP 403.
- The "My Kraken/Bybit key cannot withdraw money" checkbox and **Start live trading** in
  Settings → Go live (members use **Settings → Live trading**, which needs their own key first).

Rules (Kraken): market and limit orders, long and short, on any Kraken pair that allows margin.
Orders are paid with free USD/USDT/USDC cash as margin (`cash = margin + fee`). Coins not on
Kraken, signals without enough free cash and orders below Kraken minimums are skipped. Stop loss
and take profits send the opposite market order (sell to close a long, buy to close a short)
for the tracked quantity at the same leverage. Live limit orders are checked with QueryOrders
and cancelled on Kraken when 24 hours pass.

Rules (Bybit, `EXCHANGE=bybit`): market and limit orders, long and short, on USDT linear
perpetuals. Free USDT in the UNIFIED wallet is the cash margin. Before a new entry the adapter
checks that no position is open on the symbol (the desk keeps one position per market in
one-way mode) and sets the leverage for both sides. Exits are reduce-only opposite market
orders capped at the live Bybit position size, so a close never flips a position. Orders below
Bybit minimums and coins without a USDT perpetual are skipped. Live limit orders are polled
with Bybit order status and cancelled when 24 hours pass. Funding: the funding sync reads the
UNIFIED transaction log (settlements) and adds each funding fee to the realized PnL of the
matching live position (open, or closed in the last 7 days). Funding records are read page by
page from the Bybit transaction log, matched by record id and booked once. **Exchange-side stop**:
when a live Bybit position opens, the desk places a conditional reduce-only stop-market order on
Bybit at the stop loss. It is moved when you edit the stop, resized after a partial close and
cancelled when the position closes. If the stop order was refused, or it disappears on Bybit
while the position is still open, the next position check places it again. It closes the
position even when the worker or scheduler is offline; the desk still sends its own reduce-only
market order when its stop or target is hit.
**Reconciliation**: the desk reads the real entry fill price, quantity and fee from Bybit's
execution list once per position and corrects the configured `fee_pct` estimate. Exits sent by
the desk still book `fee_pct` as a fee estimate. If Bybit closes a position itself (a manual
close in the Bybit app, a liquidation or ADL), the desk sees no position on Bybit and closes
its own position with the matching Bybit closed-PnL record (fees and funding included). After a
partial desk exit, Bybit's record for the remaining size is added to what the desk already
booked. Funding settlements are never booked on top of a venue-closed position: its whole
result was replaced by Bybit's closed-PnL, which already includes funding. If Bybit's record is for a different size than the desk trade, the trade is flagged for
a manual check instead of booking a guessed result. Paper limit fills use the maker fee.

If the worker or sync is down, exits and funding are delayed — keep the scheduler running.

**Copy trading**: a live member gets the same shared AI trade as the owner desk, sent to the
owner's (or the member's) own account on the site's live venue with their own free cash, their
own sizing and the same stop and targets. Members without a key for the live venue (keys saved
for another venue are ignored) stay on paper and see the trade as a paper copy. Each member can
also trade by hand or let their agent trade on their own key.

Live mode sends **real orders with real money**. Margin trading with leverage can lose more
than a cash trade: a stop can slip, a position can be liquidated, and no strategy guarantees
profit. Use a small balance first. The Bybit adapter was written from the public Bybit v5 docs;
real Bybit orders, the exchange-side stop, fill reconciliation and closed-PnL reconciliation
were not tested with real money in this build. Test with a small balance or the Bybit demo
first.

## Environment variables

Copy the names you need from [`.env.example`](.env.example). Never commit real values.

| Name | Needed? | Use |
| --- | --- | --- |
| `OWNER_TOKEN` | for live; recommended | Dashboard password; unlocks live writes |
| `SECRET_PATH` | optional | Extra dashboard address `/s/<SECRET_PATH>`. With `OWNER_TOKEN` set, `/` also shows the lock screen |
| `FREEBUFF_CLIENT_ID`, `FREEBUFF_ISSUER`, `APP_ORIGIN` | for sign-up | Turn on "Sign in with Freebuff" for other people. Freebuff Sites sets them after `freebuff sites enable_auth` |
| `CRON_KEY` | optional | Enables `/api/cron` for background sync |
| `CRON_KEY_2` | optional | Second scheduler key; both keys are accepted by `/api/cron` |
| `FILES` (R2 binding) | optional | Private backup bucket; attach an R2 bucket named `FILES` |
| `KEYS_SECRET` | optional | Extra secret for encrypting member keys (members' AI and exchange keys). Falls back to `OWNER_TOKEN`, then `CRON_KEY`. Changing it makes saved member keys unreadable |
| `EXCHANGE` | optional | Live venue: `kraken` (default, spot / spot margin) or `bybit` (USDT linear perpetuals). Paper mode always uses Kraken market data |
| `KRAKEN_API_KEY`, `KRAKEN_API_SECRET` | optional | Kraken live trading for the owner desk (members use their own keys in Settings → My keys) |
| `KRAKEN_BASE_URL` | optional | Default: `https://api.kraken.com` |
| `BYBIT_API_KEY`, `BYBIT_API_SECRET` | optional | Bybit live perpetual trading for the owner desk (`EXCHANGE=bybit`) |
| `BYBIT_BASE_URL`, `BYBIT_PUBLIC_URL` | optional | Defaults: `https://api.bybit.com` for both |
| `BYBIT_DEMO=1` | optional | Use the Bybit demo private host `https://api-demo.bybit.com` |
| `CHANNEL` | optional | Comma separated handles seeded on first run |
| `POLL_INTERVAL_SEC` | optional | Default poll interval (30–3600 s; default 120) |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | optional | Built-in Gemini |
| `KILO_API_KEY`, `KILO_MODEL`, `KILO_VISION_MODEL` | optional | Built-in Kilo tuning |
| `OPENAI_API_KEY` | optional | Built-in OpenAI |
| any env name you choose | for hosted custom models | Read by name from a custom model row |
| `DEV_SIMULATE=1` | local only | Enables `POST /api/dev/ingest` |

## API (short)

All routes except `/api/health`, `/api/login`, `/api/logout`, `/api/cron` and
`/api/terminal/webhook` (public, authenticated by the per-terminal secret) need the dashboard
session cookie or the `x-owner-token` header. Signed-in members can use only the routes for their own desk.

| Method | Route | Use |
| --- | --- | --- |
| GET | `/api/state` | Full dashboard state (runs a sync if due) |
| POST | `/api/join` | Signed-in person: create their own practice desk (`starting_equity`, `preset`, `follow_new`) |
| POST | `/api/account/delete` | Member: delete their account and trades |
| GET/POST | `/api/people` | Owner: list members, open or close sign-up, set the limit, pause someone |
| GET/POST | `/api/agent` | Read the chat, send a task `{"message":"…"}` (runs the agent tools) or clear it `{"action":"clear"}` |
| GET/POST | `/api/automations` | List automations and recent runs, or send `{"action":"create"|"update"|"delete"|"run", …}`. Members and owner |
| POST | `/api/alerts` | Add a price alert: `{"pair":"BTC","price":50000}` or `{"action":"add","pair":"BTC","price":50000}`; remove one: `{"action":"remove","id":…}` |
| POST | `/api/board` | Member: join the leaderboard with `nick`, or `{"action":"leave"}` |
| POST | `/api/sync` | Poll channels and check positions now |
| POST | `/api/settings` | Save settings and desk rules |
| POST | `/api/channels` | Add, toggle or remove a channel |
| POST | `/api/ai/models` | Add or remove a custom AI model |
| POST | `/api/signals/:id/follow` | Manual Approve & follow |
| POST | `/api/signals/:id/ignore` | Ignore a signal |
| POST | `/api/signals/:id/ai-review` | Re-run the research review |
| POST | `/api/positions/:id/close`, `/edit`, `/cancel` | Manage a position. `close` takes `percent` (default 100); `edit` takes `stop_loss` and `take_profits` (camelCase works too) |
| POST | `/api/live/enable`, `/api/live/disable` | Live mode. Owner: needs `OWNER_TOKEN` and `{"confirmTradeOnly":true}`. Member: needs saved own keys for the site's live venue (turn on live, or off back to paper) |
| POST | `/api/trade` | Manual trade ticket: `{"coin":"BTC","side":"long"|"short"|"buy"|"sell","order_type":"market"|"limit","amount":100,"limit_price":0,"stop_loss":0,"take_profits":[],"leverage":0}`. `amount` is the USD cash budget (margin plus fee, for a long or a short), `percent` uses a share of free cash instead; `leverage` empty or `0` = max allowed for the pair; `trailing_stop_pct` (0-50, optional) adds a trailing stop. Owner (env keys) or member (own keys) |
| POST | `/api/keys` | Member only: `{"action":"ai_save","provider":"openai","baseUrl":"https://api.openai.com/v1","model":"gpt-4.1-mini","key":"…"}`, or `"ai_remove"`, or `{"action":"exchange_save","apiKey":"…","apiSecret":"…"}` (checked against the site's live venue: Kraken or Bybit), or `"exchange_remove"` |
| POST | `/api/paper/reset` | Reset the paper account (`{"confirm":"RESET"}`) |
| POST | `/api/paper/balance` | Set the practice balance (`{"amount":2500}`, optional `reset`). With `reset` on (the default), practice trades are cleared and the account starts again at that amount. Members and owner |
| POST | `/api/background/run` | Run the same background check and daily backup as `/api/cron` |
| POST | `/api/analytics/view` | Add one page-view counter |
| POST | `/api/backups` | Create a manual backup (`{"action":"create"}`) |
| GET | `/api/backups/latest` | Download the newest backup JSON |
| POST | `/api/terminal/webhook` | Public terminal call intake (per-terminal secret) |
| POST | `/api/tools` | Owner: `{"action":"add","name":"…","kind":"discord"|"slack"|"webhook","url":"…","secret":"…","events":[…]}`, or `toggle` (`id`, `enabled`), `remove` (`id`), `test` (`id`) |
| POST | `/api/bots` | Owner and members: `{"action":"create","coin":"BTC","side":"long"|"short","trigger":"price_below"|"price_above"|"drop_24h"|"rise_24h","trigger_price":0,"trigger_pct":0,"amount":100,"leverage":0,"stop_pct":2,"tp_pct":6,"cooldown_minutes":60,"one_shot":false}`, or `update`, `delete`, `toggle`, `run` (`id`) |
| GET/POST | `/api/cron` | Scheduler ping (needs `CRON_KEY` or `CRON_KEY_2`). Runs the background sync, backup and due automations; a failing automation never fails the sync |

Errors come back as `{"error":"message"}` with a 4xx/5xx status.

## Project layout

```
index.html              HTML shell (served by the Worker, never as a static file)
src/config/             Defaults: channels, AI models, settings limits
src/config/automations.ts  Ready-made automations and schedule wording
src/worker/core/        sync, exec (AI call), follow, positions, shadow (shadow book), channels store,
                        state, agent (tool loop), agent-tools (desk tools), automations, agent-runner,
                        terminals, tools (outbound connections), bots (custom rule bots), alerts
src/worker/ai/          prompts, parsers, providers (kilo, pollinations, gemini, openai), models
src/views/              Dashboard pages: Desk, Signals, Agent, Trades, System, Settings
src/components/         Shared dashboard parts
scripts/local.mjs       One-command local run: build, local password, server, scheduler
src/styles/             Colours, layout and component styles
src/lib/                Parser, sizing, PnL math, fee simulator (fees.ts), shadow book math (shadow.ts),
                        shared types
tests/                  Vitest tests, including every HTTP route group (in-memory SQLite / D1 stand-ins, mocked fetch)
docs/OPEN_CORE.md       Open-core model
pro/                    Reserved commercial tier (not MIT) — plan only
CONTRIBUTING.md         How to contribute
```

## Development

```bash
npm run typecheck
npm test
npm run build
npm run local    # the whole desk on your computer, with scheduler
```

The tests mock network calls (Kilo, Pollinations, Kraken, Bybit) and never place real orders.
They do not test a live Kraken or Bybit account or a real local model server.

## Open core and license

The open core is licensed under the MIT license (see [`LICENSE`](LICENSE)): use it,
self-host it, fork it, change it. The reserved commercial tier is in [`pro/`](pro/README.md)
and is not part of the MIT grant. Read [`docs/OPEN_CORE.md`](docs/OPEN_CORE.md) for what is
open, what is planned as commercial, and how to build on the core. Contributions are
welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md).

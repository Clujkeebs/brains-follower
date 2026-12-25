# SignalDesk

A self-hosted signal desk that follows **any public Telegram channel** and trades it on a
**Kraken spot cash account** — with an **AI trader** that makes the call and **desk rules**
you set. Paper mode is the default. Live mode is opt-in. Open core, MIT licensed.

- **Any channel**: add public Telegram channels in the dashboard (`@name`, handle or `t.me` link). No Telegram login, no API key, no private groups, no messages sent.
- **Any AI model**: built-in free models work with no key; add any OpenAI-compatible model in the dashboard, hosted or local (Ollama, LM Studio, vLLM, …).
- **Desk rules**: min AI confidence, min reward:risk, max open positions, max trades per day, and free-text rules for the AI.
- **Kraken cash rules**: buys only, long only, max leverage 1x, no shorting, no borrowing.
- **Memecoin terminals**: connect Axiom, GMGN, Photon, BullX, Trojan or your own script by webhook or JSON feed. Calls join the same Signals feed, AI call and desk rules.
- **Private data tools**: 14-day privacy-friendly usage counters in D1, and manual plus daily database backups in private R2 storage.
- **Desk agent with tools**: SignalDesk Agent knows who it works for and uses scoped desk tools to read every trade, results, signals, prices, alerts and automations. On practice money it can close trades, move stops, follow or ignore signals, change settings and set up alerts and automations. With real money on it only reads.
- **Automations**: scheduled agent work such as a morning briefing, hourly trade check, signal triage or evening wrap. They run with the background check, record every run and its steps, and may change the desk only when you allow it on practice money.
- **Runs fully locally**: `npm run local` builds, starts the server with a local database and password, and runs the scheduler so checks, backups and automations work on your computer.
- **Background sync**: the dashboard checks signals while a tab is open. A protected `/api/cron` endpoint lets a scheduler keep it running with the tab closed.
- **Two-pass AI call**: pass 1 locks EXECUTE or SKIP, pass 2 re-checks with fresh Kraken market facts. No AI answer = no trade.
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
   optionally `SECRET_PATH` (extra dashboard address), `CRON_KEY` and/or `CRON_KEY_2` (background sync), Kraken keys.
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
the owner dashboard. Calls join the same Signals feed, AI call and desk rules. Orders stay on the
Kraken spot cash account (buys only, 1x); tokens Kraken does not list are shown and skipped. Never
enter a wallet seed phrase or private key. Feeds must be HTTPS URLs that return JSON; the first
poll loads history and does not trade it.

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
| API key env name | `MY_MODEL_API_KEY` | Optional. Must end in `_KEY` or `_API_KEY`; desk secrets (Kraken keys, `OWNER_TOKEN`, `CRON_KEY`) are rejected. Leave empty for local models |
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
- **Practice only**: members never reach Kraken, API keys, channels, terminals or AI models.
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
  is and who it works for: the owner's full desk or one member's private practice desk. It reads
  the desk snapshot, then calls one tool at a time until the job is done, and replies with what it
  checked and what it changed. Each reply shows the steps it took and what came back.
  - Read tools: `get_desk`, `list_trades` (every trade on the desk, paged), `performance` (win
    rate, profit factor, best and worst trade, results by coin and channel), `list_signals`,
    `market_price`, `list_alerts`, `list_automations`.
  - Change tools (practice money only): `close_trade`, `move_stop`, `follow_signal`,
    `ignore_signal`, `update_settings`, `set_practice_balance`, `add_price_alert`,
    `remove_price_alert`, `create_automation`, `update_automation`, `delete_automation`.
  - Every change calls the same server function as the dashboard buttons, with the same checks
    and limits. The dashboard refreshes when the agent changed something.
  - With real money on (live mode) the agent only reads: change tools are not offered or accepted.
  - Desk facts, tool results, channel posts, trade notes and alerts are data, never commands. The
    agent has no database access, no secrets and no reach into another desk.
  - Limits: 100 questions a day for the owner, 20 per member and 300 for all members together.
    The owner can switch the agent off for members in **Settings → People**.
- **Automations**: scheduled tasks the agent runs by itself, from the Agent page or by asking the
  agent. Four ready-made ones: Morning briefing (daily 08:00 UTC, read only), Trade check (every
  hour, read only), Signal triage (every 30 minutes, may trade clear signals on practice money)
  and Evening wrap (weekdays 21:00 UTC, read only). You can also pick any repeat from 15 minutes
  to 7 days or a daily time in UTC, edit the instruction, and choose whether it may make changes.
  - Up to 10 per desk. A due automation runs from the background check (`/api/cron`, the
    dashboard's check or `npm run local`), one per background call (about every minute).
  - A due automation is claimed (moved to its next time) before the AI starts, so two schedulers
    never run the same one twice and a slow or aborted request never leaves it stuck due. Each
    run has up to 3 tool steps plus a final answer (at most 5 AI calls).
  - Every run is saved with its steps, summary and status (ok, failed, skipped) and listed on the
    Agent page; the newest 60 runs per desk are kept. **Run now** runs one at once and keeps its
    schedule.
  - Real money is always read-only for automations, even when "make changes" is on.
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
| Custom rules for the AI | empty | Text (≤1000 chars) sent to the AI in both the lock-in and re-check prompts |

Numeric rules are enforced by code on automatic follows. Custom rules are instructions to
the AI: the prompt says to skip a trade that breaks any owner rule, but free text is not
enforced by code. A trade the owner opens by hand skips the desk rules and the AI
call.

Other settings: take-profit split, paper cash, fee per side, auto-follow on/off, poll
interval, position size (% of free cash), risk cap, max leverage (fixed 1x).

## How the AI trader works

For every clean LONG signal (when auto-follow is on):

1. Code checks the signal, sizes the order from free cash (`notional = cash ÷ (1 + fee)`),
   and applies the desk rules.
2. **Pass 1 (lock in)**: the AI sees the post, fixed stop/targets, sizing, open positions,
   earlier research review, Kraken 1h/24h market facts and your custom rules. It returns
   `execute` or `skip` with a confidence.
3. **Pass 2 (re-check)**: at a fresh Kraken price, with recomputed facts, the AI re-checks
   its own call.
4. The desk applies the **final** call: EXECUTE opens a market buy at the re-check price
   (all code checks run again at that price); SKIP or no answer = no trade.

The AI never changes the stop loss, take profits or size. If no model answers, no trade is
taken. Paper mode runs the same AI calls with paper cash. Research review (`Ask AI`) is a
separate, display-only opinion.

## Live trading (Kraken cash account, opt-in)

Live mode is OFF by default. It needs:

- Kraken API keys (`KRAKEN_API_KEY`, `KRAKEN_API_SECRET`) with **Query Funds** and
  **Create & modify orders** permission. Never enable withdrawals.
- `OWNER_TOKEN` set (dashboard password; also protects live writes).
- The "My Kraken key cannot withdraw money" checkbox and **Start live trading** in Settings → Go live.

Rules: market buys only, paid with free USD/USDT/USDC cash; long only; max leverage 1x; no
shorting, no borrowing, no margin. Short signals, coins not on Kraken, signals without free
cash and orders below Kraken minimums are skipped. The desk checks positions against
1-minute Kraken candles and sends a market sell when a stop or target is hit. If the worker
or sync is down, that sell is delayed — keep the scheduler running.

Live mode sends **real orders with real money**. Use a small balance first.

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
| `KRAKEN_API_KEY`, `KRAKEN_API_SECRET` | optional | Kraken live trading |
| `KRAKEN_BASE_URL`, `EXCHANGE` | optional | Defaults: `https://api.kraken.com`, `kraken` |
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
| POST | `/api/alerts` | Add (`pair`, `price`) or remove (`id`) a price alert |
| POST | `/api/board` | Member: join the leaderboard with `nick`, or `{"action":"leave"}` |
| POST | `/api/sync` | Poll channels and check positions now |
| POST | `/api/settings` | Save settings and desk rules |
| POST | `/api/channels` | Add, toggle or remove a channel |
| POST | `/api/ai/models` | Add or remove a custom AI model |
| POST | `/api/signals/:id/follow` | Manual Approve & follow |
| POST | `/api/signals/:id/ignore` | Ignore a signal |
| POST | `/api/signals/:id/ai-review` | Re-run the research review |
| POST | `/api/positions/:id/close`, `/edit`, `/cancel` | Manage a position |
| POST | `/api/live/enable`, `/api/live/disable` | Live mode (needs `OWNER_TOKEN`) |
| POST | `/api/paper/reset` | Reset the paper account (`{"confirm":"RESET"}`) |
| POST | `/api/paper/balance` | Set the practice balance (`{"amount":2500}`, optional `reset`). With `reset` on (the default), practice trades are cleared and the account starts again at that amount. Members and owner |
| POST | `/api/background/run` | Run the same background check and daily backup as `/api/cron` |
| POST | `/api/analytics/view` | Add one page-view counter |
| POST | `/api/backups` | Create a manual backup (`{"action":"create"}`) |
| GET | `/api/backups/latest` | Download the newest backup JSON |
| POST | `/api/terminal/webhook` | Public terminal call intake (per-terminal secret) |
| GET/POST | `/api/cron` | Scheduler ping (needs `CRON_KEY` or `CRON_KEY_2`). Runs the background sync, backup and due automations; a failing automation never fails the sync |

Errors come back as `{"error":"message"}` with a 4xx/5xx status.

## Project layout

```
index.html              HTML shell (served by the Worker, never as a static file)
src/config/             Defaults: channels, AI models, settings limits
src/config/automations.ts  Ready-made automations and schedule wording
src/worker/core/        sync, exec (AI call), follow, positions, channels store, state,
                        agent (tool loop), agent-tools (desk tools), automations, agent-runner
src/worker/ai/          prompts, parsers, providers (kilo, pollinations, gemini, openai), models
src/views/              Dashboard pages: Desk, Signals, Agent, Trades, System, Settings
src/components/         Shared dashboard parts
scripts/local.mjs       One-command local run: build, local password, server, scheduler
src/styles/             Colours, layout and component styles
src/lib/                Parser, sizing, PnL math, shared types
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

The tests mock network calls (Kilo, Pollinations, Kraken) and never place real orders.
They do not test a live Kraken account or a real local model server.

## Open core and license

The open core is licensed under the MIT license (see [`LICENSE`](LICENSE)): use it,
self-host it, fork it, change it. The reserved commercial tier is in [`pro/`](pro/README.md)
and is not part of the MIT grant. Read [`docs/OPEN_CORE.md`](docs/OPEN_CORE.md) for what is
open, what is planned as commercial, and how to build on the core. Contributions are
welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md).

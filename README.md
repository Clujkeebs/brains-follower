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
- **Background sync**: the dashboard checks signals while a tab is open. A protected `/api/cron` endpoint lets a scheduler keep it running with the tab closed.
- **Two-pass AI call**: pass 1 locks EXECUTE or SKIP, pass 2 re-checks with fresh Kraken market facts. No AI answer = no trade.
- **Open core**: the full desk is MIT. A commercial tier lives in [`pro/`](pro/README.md) — see [`docs/OPEN_CORE.md`](docs/OPEN_CORE.md).

> Not financial advice. Trading crypto can lose money. Test in paper mode first.

## Quick start (local)

Needs Node 20+.

```bash
npm install
npm run build
npm run worker:dev
```

Open <http://localhost:8787>. Local mode uses no secrets (no dashboard password, no live
trading). The local D1 database and local R2 backup bucket (`FILES`) are stored in `.wrangler/`. Set `DEV_SIMULATE=1` (already in
`wrangler.local.jsonc`) to test without Telegram:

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
(`npm run worker:dev`) or use a reachable URL or tunnel. A deployed Cloudflare Worker
cannot reach your `localhost`.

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
**Sign in with Freebuff**. Each person gets a private practice desk that starts with $1,000 of
practice money and the Balanced risk preset.

- **Private**: members cannot see the owner's or each other's trades and settings.
- **Practice only**: members never reach Kraken, API keys, channels, terminals or AI models.
- **Shared**: members see signals from the public Telegram channels, never from terminals. The AI
  makes one shared decision per signal for all members.
- **Owner**: choose "I own this site" and use `OWNER_TOKEN`. A Freebuff sign-in never gives owner
  access.
- **Limits**: 100 members by default (200 at most) and 200 changes per member per day. Change the
  member limit, close sign-up or pause someone in **Settings → People**.
- **Leaving**: members can delete their account in **Settings → Account**. Daily backups can keep a
  copy for about two weeks.

## Agent, price alerts and leaderboard

- **Agent**: ask about your trades, signals, results or a coin's price. The answer comes from your own
  desk's data and the AI models in Settings → AI models. The agent never acts by itself: it can
  suggest one change as a button, and nothing happens until you press it. In live mode it only
  answers. Limits: 100 questions a day for the owner, 20 per member and 300 for all members. The
  owner can switch it off for members in **Settings → People**.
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
| POST | `/api/join` | Signed-in person: create their own practice desk |
| POST | `/api/account/delete` | Member: delete their account and trades |
| GET/POST | `/api/people` | Owner: list members, open or close sign-up, set the limit, pause someone |
| GET/POST | `/api/agent` | Read the chat, ask `{"message":"…"}` or clear it `{"action":"clear"}` |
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
| POST | `/api/background/run` | Run the same background check and daily backup as `/api/cron` |
| POST | `/api/analytics/view` | Add one page-view counter |
| POST | `/api/backups` | Create a manual backup (`{"action":"create"}`) |
| GET | `/api/backups/latest` | Download the newest backup JSON |
| POST | `/api/terminal/webhook` | Public terminal call intake (per-terminal secret) |
| GET/POST | `/api/cron` | Scheduler ping (needs `CRON_KEY` or `CRON_KEY_2`) |

Errors come back as `{"error":"message"}` with a 4xx/5xx status.

## Project layout

```
index.html              HTML shell (served by the Worker, never as a static file)
src/config/             Defaults: channels, AI models, settings limits
src/worker/core/        sync, exec (AI call), follow, positions, channels store, state
src/worker/ai/          prompts, parsers, providers (kilo, pollinations, gemini, openai), models
src/views/              Dashboard pages: Desk, Signals, Trades, System, Settings
src/components/         Shared dashboard parts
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
```

The tests mock network calls (Kilo, Pollinations, Kraken) and never place real orders.
They do not test a live Kraken account or a real local model server.

## Open core and license

The open core is licensed under the MIT license (see [`LICENSE`](LICENSE)): use it,
self-host it, fork it, change it. The reserved commercial tier is in [`pro/`](pro/README.md)
and is not part of the MIT grant. Read [`docs/OPEN_CORE.md`](docs/OPEN_CORE.md) for what is
open, what is planned as commercial, and how to build on the core. Contributions are
welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md).

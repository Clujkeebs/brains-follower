# SignalDesk

A self-hosted signal desk that follows **any public Telegram channel** and trades it on a
**Kraken spot cash account** — with an **AI trader** that makes the call and **desk rules**
you set. Paper mode is the default. Live mode is opt-in. Open core, MIT licensed.

- **Any channel**: add public Telegram channels in the dashboard (`@name`, handle or `t.me` link). No Telegram login, no API key, no private groups, no messages sent.
- **Any AI model**: built-in free models work with no key; add any OpenAI-compatible model in the dashboard, hosted or local (Ollama, LM Studio, vLLM, …).
- **Desk rules**: min AI confidence, min reward:risk, max open positions, max trades per day, and free-text rules for the AI.
- **Kraken cash rules**: buys only, long only, max leverage 1x, no shorting, no borrowing.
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
trading). The local D1 database is stored in `.wrangler/`. Set `DEV_SIMULATE=1` (already in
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

1. Create a D1 database and set its binding `DB` in a Wrangler config.
2. Set secrets (never commit them): `OWNER_TOKEN` (dashboard password, required for live),
   optionally `SECRET_PATH` (secret URL gate), `CRON_KEY` and/or `CRON_KEY_2` (background sync), Kraken keys.
3. Build and deploy: `npm run build && npx wrangler deploy`.
4. Background sync: schedule a ping to `/api/cron` with header `x-cron-key: <CRON_KEY>`
   (or `/api/cron/<CRON_KEY>`) from a cron service or a GitHub Actions workflow.
   Without it, signals are only checked while the dashboard tab is open.
   The included `.github/workflows/background-sync.yml` keeps pinging every minute for about
   5 h 40 min per run. It needs the repository secrets `SYNC_URL` (the `/api/cron` URL) and
   `SYNC_KEY` (a key set on the site). GitHub schedules can be late; for a strict one-minute
   schedule, point a cron service such as cron-job.org at `/api/cron` too. When a second
   scheduler uses a different key, set that key as `CRON_KEY_2` on the site.

## Add channels

Dashboard → **Settings → Channels** → type a public channel (`@channelname`,
`t.me/channelname` or `https://t.me/s/channelname`) → **Add channel**. Use **Sync now**.
Channels are stored in the database (meta `channels:list`) and survive deploys.

- The first poll of a new channel loads its current history as **HISTORY** (not traded);
  only posts that appear after that are followed.
- Turn a channel off with its checkbox (stop polling). **Remove** removes it from the list
  and keeps stored posts, signals and positions.
- You can still predefine channels for a fork in [`src/config/channels.ts`](src/config/channels.ts)
  or with the optional `CHANNEL=a,b` env var (first run only).

API: `POST /api/channels` with `{"action":"add","handle":"@name","name":"Optional"}`,
`{"action":"toggle","handle":"name","enabled":false}` or `{"action":"remove","handle":"name"}`.

## Add an AI model

Dashboard → **Settings → AI models** → **Add a custom AI model**.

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

Status (active, ready, needs key, cooling down, disabled) is shown in Settings → AI trader.

API: `POST /api/ai/models` with `{"action":"add","name":"…","baseUrl":"…","model":"…","keyEnv":"…","vision":false}`
or `{"action":"remove","name":"…"}`.

## Desk rules

Dashboard → **Settings → Following rules → Desk rules**. All are off at 0 / empty.

| Rule | Default | What it does |
| --- | --- | --- |
| Min AI confidence to execute (%) | 0 | If the final re-check says EXECUTE below this confidence, no trade (`ai_skipped`) |
| Min reward:risk to first target | 0 | Checked at market before the AI call and again at the execution price; below it = skip (`skipped_invalid`) |
| Max open positions | 0 | Limit in the current mode (paper or live); cash and size still apply |
| Max new trades per day (UTC) | 0 | Counts positions opened today (UTC) in the current mode |
| Custom rules for the AI | empty | Text (≤1000 chars) sent to the AI in both the lock-in and re-check prompts |

Numeric rules are enforced by code on automatic follows. Custom rules are instructions to
the AI: the prompt says to skip a trade that breaks any owner rule, but free text is not
enforced by code. **Manual Approve & follow** by the owner skips the desk rules and the AI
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
- The "trade-only keys" checkbox and **Enable live mode** in Settings.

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
| `SECRET_PATH` | optional | Only serve the dashboard at `/s/<SECRET_PATH>` |
| `CRON_KEY` | optional | Enables `/api/cron` for background sync |
| `CRON_KEY_2` | optional | Second scheduler key; both keys are accepted by `/api/cron` |
| `KRAKEN_API_KEY`, `KRAKEN_API_SECRET` | optional | Kraken live trading |
| `KRAKEN_BASE_URL`, `EXCHANGE` | optional | Defaults: `https://api.kraken.com`, `kraken` |
| `CHANNEL` | optional | Comma separated handles seeded on first run |
| `POLL_INTERVAL_SEC` | optional | Default poll interval (30–3600 s) |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | optional | Built-in Gemini |
| `KILO_API_KEY`, `KILO_MODEL`, `KILO_VISION_MODEL` | optional | Built-in Kilo tuning |
| `OPENAI_API_KEY` | optional | Built-in OpenAI |
| any env name you choose | for hosted custom models | Read by name from a custom model row |
| `DEV_SIMULATE=1` | local only | Enables `POST /api/dev/ingest` |

## API (short)

All routes except `/api/health`, `/api/login`, `/api/logout` and `/api/cron` need the
dashboard session cookie or the `x-owner-token` header.

| Method | Route | Use |
| --- | --- | --- |
| GET | `/api/state` | Full dashboard state (runs a sync if due) |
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

Errors come back as `{"error":"message"}` with a 4xx/5xx status.

## Project layout

```
index.html              HTML shell (served by the Worker, never as a static file)
src/config/             Defaults: channels, AI models, settings limits
src/worker/core/        sync, exec (AI call), follow, positions, channels store, state
src/worker/ai/          prompts, parsers, providers (kilo, pollinations, gemini, openai), models
src/components/         Dashboard UI
src/lib/                Parser, sizing, PnL math, shared types
tests/                  Vitest tests (in-memory SQLite / D1 stand-ins, mocked fetch)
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

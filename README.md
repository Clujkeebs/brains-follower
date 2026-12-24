# Brains Follower

An open-source Telegram signal follower for a **Kraken spot cash account**. It reads public Telegram signal channels, parses each post into a trade plan (pair, direction, entry, stop loss, take profits), shows it on a dashboard, and follows clean **LONG** signals on a **paper account by default**. Live trading on Kraken is opt-in.

- **Paper mode by default.** No keys, no accounts, no funds moved.
- **Kraken cash account rules.** Buys only, no shorting, no borrowing. Max leverage is **1x** (1x = the whole cash balance). By default every clean LONG trade uses **all free cash** (USD, USDT or USDC), with the entry fee kept inside the cash.
- **Market entries only, with an AI fill rescue.** Every entry is a market order at the current Kraken price, also when the post gives a limit or range entry. If an entry order does not fill (a rejected live Kraken market buy, or an old pending order from before this rule), the AI picks the next step: retry, fill at market, wait, or cancel, inside the same cash-only, long-only, 1x rules.
- **One line to add a model, one line to add a channel.** See [Add an AI model](#add-an-ai-model) and [Add a Telegram channel](#add-a-telegram-channel).
- **Settings you can change without touching code.** Poll interval, position size, risk cap, paper/live switch and per-channel on/off live in `src/config/settings.ts`, environment variables and the dashboard's Settings drawer.
- **The AI executes (paper and live).** On every clean LONG signal the AI makes the call in two passes: pass 1 **locks in** EXECUTE or SKIP, pass 2 **re-checks** that call with fresh Kraken market facts (price, 1h and 24h change, 24h range, stop distance, reward:risk). The desk applies the final call: EXECUTE opens a market order, SKIP opens nothing. If no AI model answers, no trade is taken. The AI never changes the stop loss, the targets or the size. Manual Approve is your override. Free models work without a key; add a key to a model line to use a better one.
- **Message watch (edits and deletes).** Sees when the channel owner edits or deletes a message and shows it on the dashboard: old text, new text, fields changed, time seen, and a `DELETED` badge on the signal card. A delete is confirmed with Telegram before it is flagged. Open positions are never changed automatically.
- **Clear status and trade log.** See which channel and which AI model each signal and each trade came from, and whether each channel / model is on, ready or waiting for a key.
- **Private by default when hosted.** The dashboard can sit behind a secret URL path and a password with an HttpOnly cookie.

Only public preview pages (`https://t.me/s/<channel>`) are read. No Telegram login, no paid groups, no messages sent.

> **No token or coin.** This project has no crypto token. It is a trading bot and dashboard only.

---

## Contents

1. [Quick start](#quick-start)
2. [Add a Telegram channel](#add-a-telegram-channel)
3. [Add an AI model](#add-an-ai-model)
4. [Settings](#settings)
5. [What it does](#what-it-does)
6. [Live mode on Kraken (opt-in)](#live-mode-on-kraken-opt-in)
7. [Environment variables](#environment-variables)
8. [Security model](#security-model)
9. [API](#api)
10. [Project layout](#project-layout)
11. [Tests](#tests)
12. [Background sync](#background-sync)
13. [Known limits](#known-limits)
14. [Optional Runpod GPU reviewer](#optional-runpod-gpu-reviewer)
15. [Design tooling note](#design-tooling-note)
16. [License](#license)

---

## Quick start

Needs Node.js 20 or newer (tested on Node 24).

```bash
npm install
npm test              # 163 unit tests in 13 files
npm run typecheck
npm run build         # builds dist/assets and site/worker.js

# Local Worker + local D1 + built dashboard on http://127.0.0.1:8787
npm run worker:dev    # uses wrangler.local.jsonc (local D1, DEV_SIMULATE=1)
```

`wrangler.local.jsonc` runs the Worker locally with a local D1 database. Create `.dev.vars` (never commit it) for local secrets:

```bash
OWNER_TOKEN=choose-a-password
SECRET_PATH=a-local-secret-path
DEV_SIMULATE=1
# optional: KRAKEN_API_KEY=..., KRAKEN_API_SECRET=..., GEMINI_API_KEY=..., KILO_API_KEY=..., CRON_KEY=...
```

Then open `http://127.0.0.1:8787/s/a-local-secret-path/`. Without `SECRET_PATH`, the dashboard is served at `/` for local development.

Local simulation of new posts (only when `DEV_SIMULATE=1`; needs the cookie or the `x-owner-token` header). Posts go through the same parse, AI review and follow path as real Telegram posts. `channel` is optional and defaults to the first enabled channel:

```bash
curl -X POST http://127.0.0.1:8787/api/dev/ingest -H 'content-type: application/json' -H 'x-owner-token: choose-a-password' \
  -d '{"posts":[{"messageId":990001,"text":"#ETH long cmp\nSL 1400\nTP 1600\nTP 1700"}]}'
```

### Deploy on Cloudflare

The build output is `site/worker.js` (an ES module Worker with the dashboard HTML embedded) plus `dist/assets/` (JS and CSS). Self-hosting needs a Cloudflare account with Workers and D1:

```bash
npx wrangler d1 create brains-follower      # copy the database_id into wrangler.toml
```

```toml
# wrangler.toml
name = "brains-follower"
main = "site/worker.js"
compatibility_date = "2026-12-01"
assets = { directory = "./dist", binding = "ASSETS", run_worker_first = true }

[[d1_databases]]
binding = "DB"
database_name = "brains-follower"
database_id = "<your D1 database id>"
```

```bash
npm run build
npx wrangler secret put OWNER_TOKEN      # dashboard password (recommended)
npx wrangler secret put SECRET_PATH      # secret URL path (recommended)
npx wrangler deploy
```

The schema is created and migrated automatically on the first request. This project is also deployed on Freebuff Sites, which uses the `freebuff-site.json` manifest (entrypoint `site/worker.js`, assets `./dist`, D1 binding `DB` attached by Sites).

---

## Add a Telegram channel

Add **one line** to the `CHANNELS` list in [`src/config/channels.ts`](src/config/channels.ts):

```ts
export const CHANNELS: ChannelConfig[] = [
  { handle: 'brainssignals', name: 'Brains', enabled: true },
  { handle: 'someothercalls', name: 'Other Calls', enabled: true },   // <- new line
];
```

- `handle` is the part after `t.me/` (no `@`). Only public channels with a preview page (`https://t.me/s/<handle>`) work.
- `enabled` is the default on/off state. You can also switch each channel on or off live in **Settings → Channels**; the saved choice overrides the file default.
- Deploy again (or rebuild for local) to pick up the file change.
- The `CHANNEL` env var (comma separated) can add channels without editing the file.
- On the first poll of a channel, its existing history is stored as `HISTORY` and is **not** followed. Following starts with the next new post.
- One failing channel does not stop the others: each channel has its own last-poll status in the Bot status panel.
- Posts and signals are keyed by `<channel>:<message_id>`, so two channels can have the same numeric message id safely.

---

## Add an AI model

The AI trader tries the models in [`src/config/models.ts`](src/config/models.ts) in order and uses the first one that returns a valid reply: the trade call (lock in + re-check) and the fill rescue use text models, the research review also uses a vision model when the post has images. Add a better model by adding **one line**:

```ts
export const AI_MODELS: AiModelConfig[] = [
  { name: 'Gemini Flash Lite', provider: 'gemini', model: 'gemini-3.5-flash-lite', keyEnv: 'GEMINI_API_KEY', vision: true, modelEnv: 'GEMINI_MODEL', keyUrl: 'https://aistudio.google.com/app/apikey' },
  { name: 'Groq Llama 4 Scout', provider: 'openai-compatible', baseUrl: 'https://api.groq.com/openai/v1/chat/completions', model: 'meta-llama/llama-4-scout-17b-16e-instruct', keyEnv: 'GROQ_API_KEY', vision: true },   // <- new line
  // ...existing lines...
];
```

Fields:

| Field | Meaning |
| --- | --- |
| `name` | Display name shown on cards and in the Bot status panel. |
| `provider` | `gemini`, `kilo`, `pollinations` or `openai-compatible` (any OpenAI-style `/chat/completions` API). |
| `model` | Model id sent to the provider. |
| `keyEnv` | Optional name of the env var / secret that holds the API key (for example `OPENAI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`). |
| `keyOptional` | `true` = works without a key (free tier); a key only raises limits. |
| `baseUrl` | Endpoint URL for `openai-compatible` models. |
| `vision` | `true` = the model can read attached Telegram images. |
| `visionOnly` | `true` = only tried when the post has images (a paired text model handles text). |
| `modelEnv` | Optional env var that can override `model` without editing the file. |
| `keyUrl` | Where to get a key (shown in Settings; optional). |
| `enabled` | `false` keeps the line but skips it. |

**Missing keys are handled cleanly.** A model with a `keyEnv` that is not set (and no `keyOptional`) is skipped without an error. The Bot status panel shows `NEEDS KEY` for it and `ACTIVE` / `READY` for the models in use. If one model fails (rate limit, region block, bad reply, HTTP error), the next model is tried; if all fail, the error lists each model's reason. **The AI makes the call.** For each clean LONG signal the AI locks a call (execute / skip) and then re-checks it with fresh Kraken market facts; the desk applies the final call. If no model answers the lock pass the signal is `AI UNAVAILABLE`; if the re-check gets no answer or an invalid reply the signal is `AI CALLED SKIP`; no trade is taken in both cases. The AI fill rescue (see [Following mode](#following-mode-paper-default)) uses the same model list in two passes (lock + re-check). Press **Ask AI again** on a card to rerun the research review.

Built-in providers:

- **Gemini** (`GEMINI_API_KEY`) — free Google AI Studio key, reads text and up to 2 images. On HTTP 404 it retries `gemini-flash-latest`.
- **Kilo AI Gateway** (`KILO_API_KEY` optional) — free models that work with no key (about 200 requests per hour per IP). The list has a vision model (tried first on image posts) and a text model. Rate-limit and region blocks are remembered in D1 and shown as `COOLDOWN`.
- **OpenAI-compatible** — one generic adapter for any OpenAI-style endpoint (OpenAI, OpenRouter, Groq, Together, a local gateway...). Add `keyEnv` with your key name; the key is sent as `Authorization: Bearer <key>` only when present.
- **Pollinations** — keyless text fallback (about one reply per 45 seconds).

Free endpoints may log prompts. Only public channel posts and their images are sent.

---

## Settings

Defaults live in [`src/config/settings.ts`](src/config/settings.ts) (`DEFAULT_BOT_SETTINGS`). Saved values live in D1 and override the defaults. Environment variables override a default only when nothing has been saved yet. Everything except `max_leverage` can be changed live in **Settings** in the dashboard.

| Setting | Default | Range / values | Where |
| --- | --- | --- | --- |
| `mode` (paper / live) | `paper` | `paper` or `live` | Settings → Live trading (live needs keys + confirmation). Env: `EXCHANGE`, `KRAKEN_*`. |
| `poll_interval_sec` | `45` | 30–3600 | Settings → Poll interval. Default overridden by `POLL_INTERVAL_SEC`. |
| `position_size_pct` | `100` | 1–100 | Percent of free cash used per trade. `100` = all free cash (owner rule). Settings → Position size. |
| `risk_cap_pct` | `100` | 0.1–100 | Max % of free cash that may be lost at the stop. `100` = no extra cap. When below 100, the quantity is scaled down so the loss at the stop stays inside the cap. Settings → Risk cap. |
| `max_leverage` | `1` | fixed `1` | A Kraken spot cash account cannot borrow. `1x` means the whole cash balance (no margin, no leverage). The API rejects any other value. |
| `follow_new` | `true` | on/off | Auto-follow new clean signals. Off = approve each one by hand. |
| `tp_weights` | `[50, 30]` | 1–4 positive numbers, sum < 100 | Take-profit split, nearest first; the last target takes the rest (1 TP = 100%, 2 TPs = 50/50, 3 TPs = 50/30/20). |
| `starting_equity` | `50` | 10–100,000,000 | Paper cash in USD (mirrors a small Kraken cash account). |
| `fee_pct` | `0.26` | 0–1 | Fee per side in percent (Kraken spot taker fee at the lowest tier). |
| `channels` | file defaults | on/off per channel | Per-channel on/off. Defaults are the `enabled` values in `src/config/channels.ts`; saved choices override them. |

How sizing works with the defaults: `notional = free cash ÷ (1 + fee)`, `qty = notional ÷ entry`, `leverage = 1`. With `position_size_pct = 50`, half of the free cash is used and the rest stays free for the next signal. `paperCash` tracks free paper cash exactly the same way.

---

## What it does

### Signal ingestion

- Polls every enabled public channel preview page (`https://t.me/s/<handle>`) on a schedule (default every 45 s) and stores every raw post in D1, deduplicated by `<channel>:<message_id>`.
- **Message watch (edits, deletes, restores).** Every poll compares the stored post with the preview page. A change in text, images or the reply link is stored as a new revision (`post_revisions`, `posts.revision`, `posts.edited_at`) and logged as `EDITED` in `post_changes` with the old and new text. When a stored post is missing from a fetched page range, the bot asks Telegram's single-post embed page (`https://t.me/<channel>/<id>?embed=1`); only a clear "Post not found" marks it `DELETED` and adds a `DELETED` entry. A post that is hidden from the preview but still exists (for example an album item) is not flagged. A flagged post that shows up again is logged as `RESTORED`. Deleting or editing a post never changes an open position automatically: an old pending order is updated to the new levels (as before), an open position stays as it is, and an event notes the edit or delete on the position. The Message watch panel and the Bot status panel show the newest changes and the per-channel counts.
- Parses each post into: pair, direction (long/short), entry (market/CMP, limit price, or entry range), stop loss, take profit(s), leverage, timestamp.
- Captures **reply links**. Trade updates posted as replies to the original signal ("Close 50%", "break even") are linked to the open position and offer one-click buttons to apply them. They are never applied automatically.
- **Images are kept.** Telegram photo/video previews attached to a post (single or album) are stored with the post, shown in the feed and proxied through the worker (`/api/image`, Telegram CDN hosts only). Image-only posts are stored too, but they are not signals and are never traded.
- **Flags instead of guessing.** Every contradiction or missing field becomes a list of issues. Any issue, or a confidence below 75%, marks the post `NEEDS REVIEW` and the follower will not auto-trade it. You can approve it manually (paper) or ignore it.
- **AI review.** Each new trade signal is reviewed by the model list (see [Add an AI model](#add-an-ai-model)). Verdict, confidence, reasons, provider, model id and what it read in the image are stored on the signal and shown on its card. The AI never changes levels, size or stops.
- The original post text and images are shown next to every parsed signal, with an "open in Telegram" link.

The parser handles: `#BTC long cmp Sl 43687 Tp 48379`, one-liners, multi-line posts, `Entry Zone 0.0000120 - 0.0000130`, `TP1/TP2/TP3`, comma thousands (`60,000`), `k` suffix (`68k`), `Leverage: 10x` / `5x leverage`, `Take Profit`, `$BTC`, `BTCUSDT`, and sizing advice (`Use 5% capital` is recorded but not used). Management posts ("Close 50%", "break even", "Moving", "Close fully") are classified as notices, not trades. Chatter is ignored.

### Following mode (paper, default)

- Each new **clean LONG** signal opens a simulated position in a paper cash account worth **$50** by default (Settings → Paper cash). **Short signals are skipped** (`SHORT · SKIPPED`): a cash account can only buy.
- **Every entry is a market order.** CMP, limit and range signals all enter at the first Kraken price after the signal is ingested; the worker does not wait for the signal's entry price. Targets at or below the market entry are dropped; if none are left, or the stop is not below the market price, the signal is skipped. The note on the position records that a limit or range entry was filled as a market order.
- **AI trade call (paper and live).** After the code checks (long only, Kraken market listed, free cash, minimum size, at least one target above the market price), the AI makes the call in two passes:
  1. **Lock in:** the AI gets the post text, the fixed plan (market entry, stop loss, take profits, order size, fee), the code facts (stop distance, first target distance, reward:risk), Kraken hourly market facts (price, 1h and 24h change, 24h high/low, position in the 24h range), the open positions and the earlier research review. It answers `execute` or `skip` with a confidence and a reason.
  2. **Re-check:** the AI sees its locked call and reason again, with a fresh price and fresh hourly market facts, and is asked to prove itself wrong. It answers `execute` or `skip` again; this final call is what the desk applies.
  - Final `execute` → the position opens at market (paper or Kraken, as below). The entry price is the fresh Kraken price from the re-check; before the order, the code checks the stop, the targets, the size and the Kraken minimums again at that price. If any check fails, no trade is taken. Final `skip` → no trade; the signal pill shows `AI CALLED SKIP` and the note says whether the re-check reversed the locked call.
  - No answer on the lock pass → `AI UNAVAILABLE`; no answer or an invalid reply on the re-check → `AI CALLED SKIP`. No trade is taken in both cases. The AI never changes the stop loss, the take profits or the size.
  - Manual **Approve & follow** is the owner's own call: it skips the AI trade call and works even when the AI is down.
  - The whole AI call (lock pass, re-check pass, final call, reversed flag, prices, error) is saved on the signal as `ai_call` and shown in the AI call box on the signal card: `AI CALL: EXECUTE` or `AI CALL: SKIP`, both passes, the models, the reasons and the prices.
- **AI fill rescue.** New entries are market orders, so they fill at once in paper mode and with a Kraken market buy in live mode. If an entry order still does not fill, the AI works in two passes (lock an action, then re-check it) and the final action is applied. In live mode, when Kraken clearly rejects a market buy (Kraken answered with an error, so no order exists), the AI gets one decision: **retry** (read the price and cash again, size with the same rules, then send the market buy once more) or **cancel** (the position is rejected and flagged `LIVE FAILED`). When the Kraken answer is unclear (timeout, network error, bad HTTP reply), the buy is never retried because the first order may exist: the position is rejected and the note tells you to check Kraken. For an old pending limit order (created before entries became market-only), the AI picks **market** (fill now at the current Kraken price when the stop and at least one target are still valid), **wait** (check again in 15 minutes; at most 3 waits, then only market/cancel are offered) or **cancel**. The AI only picks the action: the worker applies it with the cash-only, long-only, 1x rules, drops targets at or below the market price, and never changes the stop loss. If no AI model answers (or a reply is invalid), a failed live buy is cancelled (the old safe behaviour) and an old pending order stays pending, is checked again after 15 minutes, and expires after 24 hours. If the AI already used all 3 waits and then does not answer, the order is filled at market when the code checks pass; otherwise it is cancelled. Each decision is stored as an `ai fill rescue` event, in the position note and (for live) in the live log.
- **Sizing (cash only):** one trade uses the free paper cash (or `position_size_pct` of it). `notional = cash used ÷ (1 + fee)`, so the entry fee fits inside the cash; `qty = notional ÷ entry`; margin = notional. There is **no leverage**; the leverage written in the signal is ignored. If an open position or an old pending order ties up the cash, a new signal is labelled `NO FREE CASH` (you can press Approve later when cash is free). New signals never create pending orders.
- **Kraken listing and minimums:** the pair must be listed on Kraken in USD, USDT or USDC (USD is preferred for paper). Orders below Kraken's minimum size are skipped. Coins not listed on Kraken get `NO PRICE FEED`.
- **Take profits** are split by allocation weights (default 50 / 30 / rest; 1 TP = 100%).
- **Hits:** each check walks 1-minute Kraken candles since the last check. If one candle touches both the stop and a target, the **stop is assumed first**. Gaps fill at the candle open. Fee is charged on entry and on every exit (default 0.26% per side, the Kraken spot taker fee).
- Duplicate reposts (same pair + direction + stop while a position is active) are skipped and labelled `DUPLICATE · SKIPPED`.
- Manual actions on simulated trades: close 50%, close all, edit stop / targets, cancel a pending order.
- Closed trades show net PnL, R multiple and fees. Trade log shows the channel and the AI model behind each trade. Stats: equity, total PnL, open PnL, win rate, average R, total R, profit factor, fees.
- Signals that existed **before** the first sync of a channel are stored and parsed as `HISTORY` but are not followed. Following starts with the first new post after setup.
- **Paper mode runs the same AI calls.** With no Kraken keys the desk stays on paper: the AI locks and re-checks every clean LONG signal, and EXECUTE opens a paper position at the Kraken price. Live mode stays off until you add Kraken keys and enable it.

### Dashboard

- **Rule strip:** Kraken cash account, buys only, max leverage 1x, all free cash per trade (or the chosen position size), AI executes: lock in + re-check, free paper cash or Kraken cash.
- **Bot status panel:** mode, poll interval, position size, risk cap, max leverage, free cash, every channel (ON/OFF, last poll ok/fail, time, signal count, deleted and edited message counts) and every AI model (name, provider, model id, key env set/missing, status ACTIVE / READY / NEEDS KEY / COOLDOWN / OFF).
- **Message watch panel:** newest edits, deletions and restores with channel, message id, time seen, fields changed (`text`, `images`, `reply link`), old and new text excerpts, and a link to the post. Show all / Show fewer toggles the list (newest 40 loaded). The header shows how many stored messages are currently flagged deleted and how many edits were seen.
- **Trade log:** closed, cancelled and rejected positions with entry → exit, risk, R, PnL, fees, source channel and AI model.
- **Signals feed:** status pill, parsed levels, confidence bar, issues, **AI call box** (final `AI CALL: EXECUTE` or `AI CALL: SKIP`, the lock pass, the re-check pass, models, reasons, prices, `reversed` flag), AI research box (provider, model id, TAKE / SKIP verdict, confidence, reasons, image note), channel tag, raw post, images, reply link.
- **Open positions:** live mark, PnL, target chips, stop/target progress bar, event list, close 50% / close all / edit SL-TP / cancel, source channel and AI call model, link to the source post.
- **Settings drawer:** following rules, bot settings, channel on/off, AI model list and status, live trading checklist + enable/disable + live log, paper account reset, lock dashboard.

### Live status warning

Live mode shows a red **LIVE** badge and a warning banner. New clean LONG signals whose final AI call is EXECUTE place real market buys; the desk sends market sells when a stop or target is hit. Short signals, signals with no free cash, coins not listed on Kraken, and signals whose AI call is not EXECUTE are skipped. The AI trader makes each call: lock in, re-check, then the desk acts; no AI answer means no trade. A rejected market buy is retried once only when Kraken clearly rejected it and the AI fill rescue picks retry; otherwise the position is rejected. An unclear Kraken answer (timeout or network error) is never retried.

---

## Live mode on Kraken (opt-in)

Live mode is implemented in [`src/worker/exchange/`](src/worker/exchange/). **Kraken** is the only adapter (`KrakenAdapter`) and uses the public Kraken spot REST API (`api.kraken.com`).

- **Owner rule: trade only the cash in the account.** Before a live trade the desk reads the free cash from Kraken (`BalanceEx`: USD, USDT and USDC each count as $1; falls back to `Balance`). It picks the cash currency with the most money, resolves that market (for example USD cash → `XBTUSD`, USDT cash → `XBTUSDT`), and spends the configured part (default: all) of it minus the fee with a market buy (`AddOrder`, `ordertype=market`, `oflags=viqc` = volume in quote currency). No leverage, no margin, no shorting.
- **What is skipped:** short signals (`SHORT · SKIPPED`), coins not listed on Kraken (`NO PRICE FEED`), signals when no cash is free (`NO FREE CASH`), orders below Kraken's minimum size (`SKIPPED`), parser-invalid signals (`NEEDS REVIEW`), duplicates, live readiness checks, and signals whose AI trade call is not EXECUTE (`AI CALLED SKIP` / `AI UNAVAILABLE`). Only a final EXECUTE after the re-check is sent to Kraken; Manual Approve is the owner's override.
- **Exits:** the desk tracks the stop and every take-profit target on 1-minute Kraken candles and sends a Kraken market sell when a level is hit. Each sell is for the quantity recorded for that slice and is never more than the free coin balance, so coins you already held in the account are not sold. Balance lookup uses the exact Kraken asset key from `AssetPairs` (for example `XXBT` for XBT). There is **no exchange-side stop or target order**. If the site or the background sync stops, the sell is delayed until it runs again. A failed sell is queued and retried on the next position check.
- **Editable levels:** you can change SL/TP on an open live position from the card; the desk uses the new levels for its next sell. Management replies ("close 50%", "break even") can be applied to live positions too.
- **Manual close** sends a Kraken market sell for the chosen part (50% or 100%).
- **Enable check:** enabling live mode reads the Kraken balance first. If Kraken rejects the keys, live mode stays off. Every live call is written to `live_log` visible in Settings. A failed live buy goes to the AI fill rescue (retry or cancel after a clear Kraken rejection; an unclear Kraken answer is not retried); a cancelled buy rejects the position and is shown in the log.

### How to turn on live mode

1. **Make a Kraken API key.** Kraken → Settings → API → Create API key. Give it **Query Funds** and **Create & modify orders** permission. **Never enable withdrawals.** Keep the key private.
2. **Save the keys as secrets.** Cloudflare: `npx wrangler secret put KRAKEN_API_KEY` and `npx wrangler secret put KRAKEN_API_SECRET`. Freebuff Sites: Sites → Secrets. Also set `OWNER_TOKEN` (dashboard password) — live mode cannot be enabled without it.
3. **Check the AI trader.** A free AI (Kilo, no key needed) makes the trade call on every clean long signal: lock in, re-check, then the desk executes or skips. Optional upgrades: `GEMINI_API_KEY` from Google AI Studio (better research and image reading) or `OPENAI_API_KEY` for the model line that uses it.
4. **Deploy again** so new secrets are active, then reload the dashboard.
5. **Check the cash.** Settings → Live trading shows the free Kraken cash (USD, USDT, USDC). Every clean long signal uses the largest of those cash balances (or `position_size_pct` of it), minus the fee. The account cash (about $50) is the full amount at risk; there is no leverage and no shorting.
6. **Enable live.** Settings → Live trading → tick *"I confirm the exchange API keys are trade-only and have NO withdrawal permission"* → **Enable live mode** → confirm. The desk reads the balance once more; if Kraken rejects the keys, live mode stays off.
7. **Start small.** New clean long signals whose final AI call is EXECUTE are sent as real Kraken market buys. The desk sells at market when a tracked stop or target is hit.

To stop, press **Switch to paper** on the red banner or in Settings. Live mode never turns on by itself.

### Honest limits of live mode

- The Kraken adapter was written from the public Kraken REST docs and tested with mocked responses and a local paper-mode run. **It has not placed a real order in this build** and cannot be tested without keys. Validate it with a small amount of cash first.
- Cash is read from Kraken and cached for 10–20 seconds; the buy itself uses `viqc`, so it can never spend more than the chosen quote amount. The coin quantity recorded in the dashboard comes from the public price at signal time, so it can differ from the exact fill; every exit sells the recorded quantity for that slice, capped at the free coin balance. Extra coins left by price rounding stay in the account.
- Sells use the Kraken asset name from `AssetPairs` (for example `XXBT` for XBT) for the balance lookup. A slice below Kraken's minimum order size is refused by Kraken; the error is shown in `live_log` and the sell stays queued.
- A live trade uses all free cash in the largest cash currency (or the configured position size). If the account holds both USD and USDT, only the larger balance is used for that trade.
- Exits are app-managed market sells (no resting stop order on Kraken). A stop is executed at the market price when the 1-minute candle check sees it, so gaps and downtime can make the real exit worse than the tracked price. The tracked PnL uses the public Kraken price at the level, with the configured fee.
- A live buy fills at market when the signal arrives, even when the post gives a limit entry. Paper mode does the same: every entry is a market order. A market buy that Kraken accepts is treated as filled; partial fills are not read back from Kraken. A rejected buy is retried at most once (only after a clear Kraken rejection and only when the AI fill rescue picks retry). A timeout or network error is not retried, because Kraken may have accepted the first order; the position is rejected and the note says the order state is unknown.

### Adding another exchange

Implement `ExchangeAdapter` (`src/worker/exchange/types.ts`: `getBalances`, `getCash`, `placeMarketOrder`, `closePosition`) in a new file and register it in `src/worker/exchange/registry.ts`. Keys stay in environment variables. Paper mode does not touch this layer.

---

## Environment variables

Set these as Worker secrets / Sites secrets (deployed) or in `.dev.vars` (local). See [`.env.example`](.env.example). Everything is optional for paper mode.

| Name | Default | Purpose |
| --- | --- | --- |
| `OWNER_TOKEN` | unset | Dashboard password. Required for live mode. Also the cookie signing key. When unset, the paper dashboard is public. |
| `SECRET_PATH` | unset | Secret URL segment. When set, the dashboard is served only at `/s/<SECRET_PATH>/`; all other paths return 404. Unset = dashboard at `/` (local dev). |
| `CHANNEL` | unset | Adds Telegram channels (comma separated) to the list in `src/config/channels.ts`. |
| `POLL_INTERVAL_SEC` | `45` | Default poll interval in seconds (30–3600) when nothing is saved in Settings. |
| `EXCHANGE` | `kraken` | Live exchange adapter. Only `kraken` is implemented. |
| `KRAKEN_API_KEY` / `KRAKEN_API_SECRET` | unset | Kraken API key and private key. Permissions: Query Funds + Create & modify orders, never withdrawals. Never hardcoded, never returned to the browser (only a `••••1234` hint). |
| `KRAKEN_BASE_URL` | `https://api.kraken.com` | Override for the Kraken API host. |
| `GEMINI_API_KEY` | unset | Key for the Gemini line in `src/config/models.ts`. |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Overrides the Gemini model id. |
| `KILO_API_KEY` | unset | Optional free Kilo AI Gateway token (https://app.kilo.ai/profile). Free models work without it. |
| `KILO_MODEL` / `KILO_VISION_MODEL` | see `src/config/models.ts` | Override the Kilo text / vision model ids. `KILO_VISION_MODEL=off` skips images. |
| `OPENAI_API_KEY` | unset | Key for the OpenAI-compatible line in `src/config/models.ts`. Any key env name works if it is named in the model line. |
| `CRON_KEY` | unset | Secret for `GET/POST /api/cron`. When set, an external scheduler can run background syncs when no dashboard tab is open. Unset = endpoint returns 404. |
| `DEV_SIMULATE` | unset | Local testing only. `1` enables `POST /api/dev/ingest` to inject fake posts. Never set in production. |
| `RUNPOD_API_KEY` / `RUNPOD_ENDPOINT_ID` | unset | Optional Runpod client (`runpod/client.py` only). Never needed by the dashboard or the Worker. |
| `RUNPOD_VISION_MODEL` | `Qwen/Qwen2.5-VL-3B-Instruct` | Vision model id used by the optional Runpod GPU worker (`runpod/handler.py`). |

---

## Security model

- **Secret URL + password + cookie.** With `SECRET_PATH` set, the dashboard is served only at `/s/<SECRET_PATH>/`; every other path (including `/` and `/index.html`) returns a plain 404. The dashboard asks for `OWNER_TOKEN`; with **Remember me** ticked (default) the server sets an HttpOnly, SameSite=Lax, Secure cookie for 180 days. **Lock dashboard** in Settings clears the cookie. Six wrong passwords from one IP lock login for 15 minutes.
- Scripts can use the header `x-owner-token: <password>` instead of a cookie.
- The HTML shell is embedded in the worker bundle and removed from `dist/`, so the static asset layer cannot serve the dashboard at `/`. Only `/assets/*.js|css` are public (they contain no data).
- **Keys never leave the Worker.** Kraken keys and AI keys are read from env/secret bindings only. The browser sees only a `••••1234` hint for the Kraken key.
- **Image proxy allowlist.** `/api/image` proxies only https images on Telegram's own CDNs.
- **Live safety.** `POST /api/settings` ignores `mode` and live fields. Writing in live mode requires `OWNER_TOKEN` to be set. Live enable requires the trade-only confirmation flag, configured keys, an implemented adapter, and a successful balance read. Live sells never exceed the tracked quantity or the free coin balance.
- **Login cookies** are signed with a key derived from `OWNER_TOKEN`; changing the password invalidates every remembered device. A copied session token stays valid until its 180-day expiry or until `OWNER_TOKEN` changes.
- **Secrets in the repo:** none. `.dev.vars`, `.env*`, `.wrangler/`, build output and deployment IDs are git-ignored.

---

## API

All routes are under `/api`. When `OWNER_TOKEN` is set, authenticate with the session cookie (set by `/api/login`) or with the header `x-owner-token: <password>`. `GET /api/health` is public. `POST /api/login` is public but rate-limited. `/api/cron` does not use the dashboard password; it needs `CRON_KEY` (header `x-cron-key: <key>` or path `/api/cron/<key>`).

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/health` | `{ok:true}`. |
| GET/POST | `/api/cron` or `/api/cron/<CRON_KEY>` | Background sync for external schedulers. Runs a normal (due) sync and position check, records `sync.background`, returns `{ok, result}`. 404 when `CRON_KEY` is unset, 401 for a wrong key. |
| POST | `/api/login` | `{password, remember?}` → sets the HttpOnly session cookie (180 days when `remember` is true, default). Six wrong tries per IP = 15 minute lock (HTTP 429). |
| POST | `/api/logout` | Clears the session cookie. |
| GET | `/api/state` | Full dashboard state: settings, channels (on/off, last poll, deleted/edited counts), signals (with channel, raw post, images, deleted flag, AI review model/provider), positions, trades, events, stats, equity curve, sync status, message watch changes, exchange info, AI status + model list, live log. An unsaved-due sync runs when needed. |
| GET | `/api/image?u=<url>` | Proxies Telegram CDN images (allowlisted https hosts only). Needs auth. |
| POST | `/api/sync` | Force poll + position check. |
| POST | `/api/settings` | Update `tp_weights`, `starting_equity`, `fee_pct`, `follow_new`, `poll_interval_sec`, `position_size_pct`, `risk_cap_pct`, `max_leverage` (must be 1), `channels` (`{handle: boolean}`). Never changes mode or live fields. |
| POST | `/api/positions/:id/close` | `{percent: 50}` or `{percent: 100}`. |
| POST | `/api/positions/:id/edit` | `{stopLoss?, takeProfits?: number[]}` (open positions). |
| POST | `/api/positions/:id/cancel` | Cancel a pending order (old pending orders only; new entries are market orders). |
| POST | `/api/signals/:id/follow` | Manually approve and follow a flagged / not-followed / no-cash signal (live confirms first in the UI). |
| POST | `/api/signals/:id/ignore` | Ignore a flagged or AI-skipped signal. |
| POST | `/api/signals/:id/ai-review` | Run or re-run the AI review for one signal; returns `{ok, review, state}`. |
| POST | `/api/signals/:id/apply` | `{action: "close_partial" \| "break_even" \| "close_all", percent?}` — apply a management reply to the open position of the signal it replies to. |
| POST | `/api/live/enable` | `{confirmTradeOnly: true}`. Needs `OWNER_TOKEN` and exchange keys. |
| POST | `/api/live/disable` | Back to paper mode. |
| POST | `/api/paper/reset` | `{confirm: "RESET"}` — clears paper positions, trades and events. |

---

## Project layout

```
src/config/models.ts        AI model list — ONE LINE PER MODEL (name, provider, model, key env)
src/config/channels.ts      Telegram channel list — ONE LINE PER CHANNEL (handle, name, on/off)
src/config/settings.ts      Default bot settings + limits (poll interval, position size, risk cap, leverage, cash)
src/lib/parser.ts           signal parser (token scanner, classification, confidence, issues)
src/lib/engine.ts           sizing (cash, position size, risk cap), TP allocation, PnL, candle evaluation, stats
src/lib/types.ts            shared types (Settings, AppState, ChannelStatus, AiModelStatus, ...)
src/lib/format.ts           number/date formatting for the UI
src/worker/index.ts         API router, password login + session cookie, secret URL gate, image proxy, static serving
src/worker/auth.ts          session token signing/verification, cookie helpers
src/worker/ai.ts            AI entry: runs the model list; re-exports the public helpers (review, trade call, fill rescue)
src/worker/ai/              prompt + checks, review parsing, trade call prompts/parse (exec.ts), fill rescue prompts/parse, model status, gemini / kilo / pollinations / openai-compatible
src/worker/core.ts          public core surface (re-exports src/worker/core/*)
src/worker/core/            common, cash, sync, watch, exec (AI trade call), follow, live, rescue, positions, state
src/worker/telegram.ts      t.me/s preview HTML parser (text, replies, image URLs), post embed check (message watch), Telegram CDN image fetch
src/worker/prices.ts        Kraken public pair lookup, ticker, 1m candles, hourly candles + market summary, symbol resolution
src/worker/db.ts            D1 schema + migrations (multi-channel uid keys, posts.deleted_at, post_changes), mappers, settings
src/worker/env.ts           Worker bindings + env var types
src/worker/exchange/        ExchangeAdapter, KrakenAdapter (cash account), registry
src/App.tsx                 dashboard shell
src/components/             BrandMark, LockScreen, EquityChart, PositionCard, TradeRow, SignalCard, ChangesPanel,
                            SettingsDrawer, BotStatus, shared helpers
src/styles.css              dashboard styles: imports src/styles/{shell,market,overlays,watch}.css
tests/                      Vitest suites (163 tests, 13 files)
scripts/build-worker.mjs    esbuild Worker bundle + embedded index.html
runpod/                     optional Runpod Serverless GPU reviewer (not used by the Worker)
wrangler.local.jsonc        local dev config (local D1, DEV_SIMULATE=1)
freebuff-site.json          Freebuff Sites deploy manifest
```

D1 tables: `posts` (uid = channel:message_id, with `images` and `deleted_at`), `post_revisions`, `post_changes` (message watch: edited / deleted / restored), `signals` (uid, channel, with `ai_review` and `ai_call`), `positions` (with `channel`, `ai_provider`, `ai_model`), `events`, `live_log`, `meta`. Schema creation and old-database migration (including `signals.ai_call`) run automatically on the first request.

---

## Tests

```bash
npm test          # 163 tests in 13 files
npm run typecheck
```

| File | Tests | Covers |
| --- | --- | --- |
| `tests/parser.test.ts` | 25 | signal parsing, management notices, planned entry |
| `tests/engine.test.ts` | 29 | cash sizing, TP allocation, PnL, candle evaluation (stop first), stats, equity curve |
| `tests/kraken.test.ts` | 19 | Kraken signing, rounding, AssetPairs parsing, prices, balance/sell caps, order safety |
| `tests/ai.test.ts` | 20 | prompt, deterministic checks, review parsing, provider status, Kilo/Pollinations helpers |
| `tests/models.test.ts` | 11 | model list: missing-key skip, keyed priority, vision-only, openai-compatible, status list |
| `tests/config.test.ts` | 13 | channel list + overrides, settings defaults/validation, position size + risk cap sizing |
| `tests/migration.test.ts` | 1 | old single-channel D1 schema → multi-channel uid migration (Node SQLite) |
| `tests/telegram.test.ts` | 8 | preview HTML parsing, reply links, image URLs, CDN allowlist, post embed page (exists / Post not found) |
| `tests/watch.test.ts` | 6 | message watch: confirmed deletes, hidden-but-existing posts, older-page sweep and page gaps, empty preview page, edit and restore log, sync integration |
| `tests/auth.test.ts` | 3 | session token sign/verify/expiry, timing-safe compare, cookie helpers |
| `tests/sync.test.ts` | 2 | sync lock busy handling, background ping bookkeeping |
| `tests/exec.test.ts` | 14 | AI trade call: lock-in and re-check prompts + reply parsing, market summary from hourly candles, paper execution without Kraken keys (EXECUTE / reversed to SKIP / re-check upgrade), re-check uses a fresh price and the position opens at that price (no trade when the price moved past the stop), AI unavailable and missing re-check (no trade), paper stays on with keys present until live is enabled, manual Approve bypass |
| `tests/fill.test.ts` | 12 | market-only entries with the AI trade call, AI fill rescue (old pending order: market / AI wait + 15 min retry / max-waits market fallback / cancel / re-check reverses a locked action; failed live buy: retry / fallback cancel / no retry on an unclear Kraken answer), fill prompt, re-check prompt and reply parsing |

---

## Background sync

The app needs something to call it when no dashboard tab is open. Two ways:

- **Tab open:** every dashboard state read (`GET /api/state`) runs a sync when one is due. The dashboard refreshes every 15 s while the tab is visible.
- **Tab closed:** `GET/POST /api/cron` (or `/api/cron/<CRON_KEY>`) runs the same sync for an external scheduler. It needs the `CRON_KEY` secret (sent as `x-cron-key` or in the path) and returns only counts; it never returns dashboard data. Each ping records `sync.background` (`last_ping_at`, `last_ok`, `last_new_posts`, `last_error`), shown in the dashboard footer and Bot status.

A `scheduled()` handler is also exported, so if the Worker is given a Cloudflare cron trigger it will poll too.

- Telegram is polled at most once per `poll_interval_sec` (45 s by default; saved in Settings). Each poll records `last_poll_result` and a per-channel `channel_poll:<handle>` row. "Sync now" forces a poll, but never more than once per 8 s.
- Position checks run at most every 12 s while a sync runs.
- D1 write budget: unchanged posts are not rewritten on every poll, and position checks skip their meta writes when there are no open or pending positions. A 60-second background loop is about 4,300 row writes a day with no positions (daily limit 20,000 on Cloudflare's free plan).
- **Keep-alive scheduler:** the live deployment uses a separate workflow-only repo, [`Clujkeebs/brains-follower-sync`](https://github.com/Clujkeebs/brains-follower-sync). GitHub scheduled runs start every 6 hours and each run pings `/api/cron` about once a minute for 5 h 50 min (the URL and key are GitHub Actions secrets, not in any repo). Expect a handover gap of roughly 10–25 minutes every six hours. To use a different scheduler (cron-job.org every minute, or a Cloudflare cron trigger), call `POST https://<site>/api/cron` with `x-cron-key: <CRON_KEY>`. Keep that sync workflow repo separate from this code repo.

Market data comes from Kraken public spot endpoints: `AssetPairs` (pair name, minimum size, lot decimals), `Ticker` (last price), `OHLC` interval=1 (1-minute candles for position checks) and `OHLC` interval=60 (hourly candles for the AI market facts). Pairs not listed on Kraken in USD, USDT or USDC get `NO PRICE FEED` instead of a guessed price. Pair details are cached in D1 for 24 h; "not listed" is cached for 30 min.

---

## Known limits

- Signals are parsed from the post text. Attached images are shown in the feed and the AI tries to read up to 2 of them. Free vision models can be busy, so reviews often fall back to text only. Image-only posts are never auto-traded.
- Free AI limits: Kilo's anonymous free models allow about 200 requests per hour per IP (Cloudflare Worker egress IPs are shared) and the free endpoints may log prompts. A gateway 429 sets a backoff; upstream model errors do not stop the next model; two 5xx replies pause Kilo for 60 s. Pollinations allows about one reply per 45 seconds per IP and often refuses Cloudflare regions with 503 or rate-limits shared IPs with 402. Every failure mode ends as no trade for the trade call: when no model answers the lock pass the signal is `AI UNAVAILABLE`; when the re-check gets no answer after a locked EXECUTE the signal is `AI CALLED SKIP`; no trade is taken in both cases. Each automatic entry costs two text calls (lock + re-check) plus the research review, so the free hourly limits can be reached on a busy channel. Press **Ask AI again** after the cooldown for a fresh research view. The AI fill rescue uses the same model list in two passes (lock + re-check); when no model answers (or a reply is invalid), the safe fallback is used: a failed live buy is cancelled and an old pending order stays pending (checked again after 15 minutes, expiry after 24 hours). If the AI used all 3 waits and then does not answer, a fillable pending order is filled at market; otherwise it is cancelled.
- The AI call is a judgement, not a guarantee. The code enforces every cash-account rule (long only, no shorting, max 1x, free cash, market entry, fixed stop and targets) and computes the facts (stop distance, reward:risk, 1h and 24h change, 24h range, open positions); the AI weighs the setup at the current price and can skip. Paper mode needs no keys but still needs a working free AI model for the trade call; manual Approve always works.
- A post that mentions both LONG and SHORT is flagged for review (first direction is shown).
- Management replies are linked by Telegram reply id. A management post that is not a reply (for example "Close 50% on this too") has no link and only gets a notice; apply it from the position card.
- If a post that already opened a position is edited, old pending orders are updated to the new levels, but **open positions are not changed automatically** (an event notes the edit). A deleted post also leaves every open position and old pending order unchanged; the event and the Message watch panel only flag it.
- **Message watch limits.** It reads only Telegram's public preview and embed pages. Messages removed before a channel's first sync have no saved text; the gap scan can still flag their ids inside the current preview page, without text. It cannot see an edit or delete that happens and is undone between two polls. On every poll it checks the current preview page; about every 10 minutes it also walks up to 4 older preview pages (roughly the newest 100 posts) and checks missing message ids inside the current preview page. Missing ids are confirmed with the embed page before they are logged, but a non-post channel entry (for example a service message) that has no embed page can also look like a deleted message without text. A post hidden from the preview page but still on Telegram is never flagged. A sweep that cannot read an older page tries again after 2 minutes; each sync stops its embed checks after 12 checks or 20 seconds.
- Paper PnL assumes fills at the observed public price with no slippage beyond fees. Real fills can be worse.
- Kraken cash account rules: short signals are skipped; coins not listed on Kraken (in USD, USDT or USDC) are skipped; a second signal waits when no cash is free. One trade uses the largest single cash balance (USD, USDT or USDC) times the position size.
- Kraken 1-minute `OHLC` returns the last 720 candles (about 12 hours). Positions are checked every minute while sync runs, so this only matters after a long outage.
- Live exits are market sells sent by the desk after a stop or target is hit on a 1-minute candle. There is no resting stop order on Kraken; a delayed sync delays the sell.
- Background sync depends on an external scheduler. While it is alive the app polls about once per minute; at handover there can be a gap. The dashboard footer and Bot status show the last background ping so you can tell whether it is alive.
- Sessions are stored in browser cookies, not localStorage. Private browsing or blocked cookies will ask for the password on each visit.
- Paper mode is not investment advice and past signal performance does not predict future results. Live trading on a cash account can still lose money: the whole cash balance can be in one trade, and a stop can slip in fast markets. Only use money you can afford to lose.

---

## Optional Runpod GPU reviewer

`runpod/` holds an optional self-hosted reviewer that runs on Runpod Serverless with a GPU. It takes a signal post (text, parser output, up to 2 Telegram image URLs), computes the same deterministic pre-checks as `src/worker/ai/`, lets an open-source vision model read the attached images, and returns the same take/skip review shape the dashboard stores (`verdict`, `confidence`, `summary`, `reasons`, `image_read`, `checks`).

- **Not connected.** The Cloudflare Worker does not call this worker. Paper mode, live mode and the cloud AI reviewer behave exactly as before. Deploy it only if you want your own GPU reviewer for signal images.
- **Key.** `runpod/client.py` reads `RUNPOD_API_KEY` and `RUNPOD_ENDPOINT_ID` from the environment; both are optional and empty in `.env.example`. The handler running on Runpod does not need the key. The key is never asked for, printed or hardcoded.
- **Local check without a key (no GPU, no model download).** Needs the Runpod SDK from `runpod/requirements.txt` (`runpod==2.5.0`) in a local virtual env:
  ```bash
  python3 -m venv .venv
  # add runpod==2.5.0 from runpod/requirements.txt to .venv with your package installer
  .venv/bin/python runpod/handler.py --selftest
  .venv/bin/python -m unittest discover -s runpod -p 'test_*.py'
  .venv/bin/python runpod/client.py --dry-run
  ```
- **Deploy it yourself (not done here).** Push the `runpod/` folder to a GitHub repo or build `runpod/Dockerfile` and push the image, then create a Serverless endpoint from it in the Runpod console with a GPU type of your choice. Put `RUNPOD_API_KEY` and `RUNPOD_ENDPOINT_ID` in your local env file (never a tracked file), then send a signal job: `.venv/bin/python runpod/client.py --file signal.json`. The app itself never uploads, deploys or rents a GPU.
- **Honest limits.** The model path (`transformers` `image-text-to-text` pipeline, default `Qwen/Qwen2.5-VL-3B-Instruct`, override with `RUNPOD_VISION_MODEL`) was not run locally: there is no GPU and the model is not downloaded. Verified locally: SDK import, handler logic on sample payloads with a stubbed model reply, fail-closed `unavailable` reply when the model runtime is missing or errors, and the client's no-key check. Any model or runtime error returns `unavailable`.

---

## Design tooling note

Tact MCP tools (missions, recall/remember, fonts, colors, logo, page design, creatives, audit, verify/fix) were **not available** in the environment where this was built, so the dashboard design was built by hand (dark desk theme, lime accent, B-with-follow-cut mark, responsive layout).

---

## License

[MIT](LICENSE) © 2026 Clujkeebs. Use it, change it, ship it. Keep the copyright notice. This software comes with no warranty; trading involves risk of loss. This project has no token or coin.

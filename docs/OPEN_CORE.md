# Open core

SignalDesk is an open-core tool. The whole working desk is open source. A commercial tier
lives in a separate folder and is not needed to run, self-host or change the core.

## What is open (MIT)

Everything in the core repository is MIT licensed (see root `LICENSE`):

- Signal ingestion: public Telegram preview polling, parsing, post edit and delete watch.
- AI trader: lock in + re-check trade call, prompts, reply parsing, fill rescue.
- Any-channel support: add, switch and remove public Telegram channels in the dashboard.
- Any-model support: built-in providers (Kilo keyless, Pollinations keyless, Gemini,
  OpenAI) plus custom OpenAI-compatible models stored in the database, including local
  servers such as Ollama or LM Studio.
- Desk rules: minimum AI confidence, minimum reward:risk, max open positions, max new
  trades per day, and free-text rules sent to the AI.
- Paper account, position management, trade log, equity curve.
- Opt-in live trading on a Kraken spot account: long and short, market and limit orders,
  maximum leverage per pair (capped by the max leverage setting and the stop loss).
- Opt-in live trading on Bybit USDT linear perpetuals (`EXCHANGE=bybit`): long and short from
  1x to 20x, market and limit orders, quantity steps, leverage set per order, reduce-only exits
  and funding fees booked to live positions.
- Trade ticket, copy trading on each member's own exchange account (Kraken or Bybit) with their
  own encrypted keys, bring-your-own AI keys for members, and an agent that can trade in live mode.
- Outbound tool connections (Discord, Slack and HTTPS webhooks with a signing secret).
- Perp-style fee simulator and paper maker fee, slippage and funding math.
- Custom rule bots on the owner desk and member desks (price and 24h change triggers,
  leverage, stop and target percent, cooldown, one shot).
- Shadow book on the owner desk: clean signals the desk skipped (AI skip, no AI answer, or a
  desk rule) are followed on paper so the owner sees what each skip saved or cost.
- The full dashboard UI, API, D1 schema and tests.

You can self-host it, fork it, rebrand it, embed it in a service, or run it for your own
channels with no fee and no permission.

## What is commercial (the `pro/` folder)

`pro/` holds the reserved commercial tier. It is not part of the MIT grant and has its own
license (`pro/LICENSE`). The folder currently holds only the plan and the license; the
open core does not depend on it, does not import it and does not paywall any feature
described above.

Planned commercial additions (not shipped in the open core):

- Managed hosting: the desk runs for you, with scheduled sync, updates and backups.
- Team workspaces: several owners, roles, audit log.
- Additional exchange adapters beyond Kraken and Bybit, and more order types (break-even
  automation, trailing stops).
- Email notifications and alert digests (chat webhooks and Discord/Slack tools are in the open core).
- Priority support and setup help.

Nothing in the commercial tier removes or limits a core feature. Every core improvement
stays MIT.

## Building on the core

- For a paid product, keep the MIT notice and the root `LICENSE` for the core code.
- If you distribute a modified core, publish your changes under MIT.
- The product name "SignalDesk" and the logo are not licensed for use as your own brand
  (see the trademark note in `pro/README.md`).
- Contributions to the core are accepted under the MIT license by sending a pull request.

## Why open core

Trading tools need trust. The parser, the sizing math, the AI prompts and the Kraken and
Bybit rules are all readable and tested, so you can check what the desk does before you point
it at real money. The commercial tier funds maintenance without hiding the core.

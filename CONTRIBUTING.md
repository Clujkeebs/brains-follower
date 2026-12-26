# Contributing to SignalDesk

Thanks for helping. SignalDesk is open source under the MIT license (see [LICENSE](LICENSE)).
The `pro/` folder is the reserved commercial tier and is not part of the MIT grant; do not
edit it in a core pull request.

## Ground rules

- Paper is the default. Never make live trading, keys or real orders the default path.
- Live trading is opt-in only and never makes real orders the default path. Owner keys come from
  env/secrets. Member keys are entered only in Settings → My keys, checked against Kraken,
  encrypted at rest, and never shown again, logged or sent in chat.
- All trades use the most leverage Kraken allows for the pair and side, capped by the max
  leverage setting and the stop loss. Pairs without margin stay at 1x cash; short signals on
  them are skipped. Never promise profit.
- Never fake live trading, prices or trade results. If a check cannot run, say so.
- Never commit secrets, `.dev.vars`, `.env*` files with real values, or build output.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
npm run local        # build if needed, local password, server + scheduler on http://127.0.0.1:8787
npm run worker:dev   # local Worker + D1 only
```

For the dashboard UI with hot reload, keep `npm run worker:dev` running and start
`npm run dev` (Vite) in a second terminal; Vite proxies `/api` to port 8787. For a local AI
model, start Ollama (`ollama serve`, `ollama pull llama3.1`) and add
`http://localhost:11434/v1` in Settings → AI models.

## Where things live

| Path | What it does |
| --- | --- |
| `src/config/` | Defaults: channels, AI models, settings limits |
| `src/worker/core/` | Sync, parsing, AI trade call, follow, positions, channels store, state |
| `src/worker/core/people.ts`, `members.ts` | Sign-up and members' private desks (paper by default, own keys for live copy trading). Scope every query by `user_id` |
| `src/worker/core/agent.ts` | Desk agent. It may only suggest actions; `checkAction` turns a valid one into a button |
| `src/worker/ai/` | Prompts, reply parsers, model providers, model status |
| `src/views/` | Dashboard pages: Desk, Signals, Trades, System, Settings |
| `src/components/` | Shared dashboard parts (React) |
| `src/styles/` | Colours, layout and component styles |
| `src/lib/` | Parsing, sizing, PnL math, shared types |
| `tests/` | Vitest tests with in-memory SQLite / D1 stand-ins |
| `docs/OPEN_CORE.md` | Open-core model, what is MIT and what is commercial |

## Pull requests

1. Keep a change small and focused. One topic per pull request.
2. Add or update a Vitest test when behavior changes (rules, sizing, parsing, model routing).
3. Run `npm run typecheck`, `npm test` and `npm run build` before you open the PR.
4. Describe what you changed and what you checked. Note anything you could not verify
   (for example a live Kraken order or a local model).

## Reporting a security issue

Do not open a public issue for a secret leak or an auth bypass. Contact the maintainer
privately through the GitHub profile linked in the repository.

## Code style

- TypeScript strict, no new runtime dependencies without a strong reason.
- Comments explain why, not what. Match the style of the file you edit.
- UI text is plain English, short, and uses the same wording as the rest of the desk.

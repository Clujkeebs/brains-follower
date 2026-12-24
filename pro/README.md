# SignalDesk Pro (commercial tier)

This folder is reserved for the commercial tier of SignalDesk. It is **not** covered by the
root MIT license. See [LICENSE](LICENSE) in this folder.

The open core in the rest of the repository is complete and MIT licensed. You do not need
anything in this folder to run SignalDesk for yourself or for your own channels. Nothing in
the core imports from `pro/`, and no core feature is paywalled or limited.

## Plan (not shipped yet)

- **Managed hosting**: SignalDesk runs for you on your own domain, with scheduled sync,
  updates and backups. You still use your own Kraken keys.
- **Team workspaces**: several owners, roles and an audit log.
- **More exchanges and order types**: additional adapters, limit entries,
  break-even automation.
- **Alerts**: email and chat webhook notifications for entries, exits and errors.
- **Priority support**: setup help for a live Kraken cash account.

## Boundaries

- The commercial tier never removes, slows or limits a core feature.
- Core code stays MIT. Improvements made while building Pro that belong in the core go
  into the MIT core.
- No fake paywall: while this folder holds only this plan, the software is simply the MIT
  core.

## Name and logo

The MIT license covers the code, not the brand. "SignalDesk" and its logo are reserved by
the maintainer for the official project and any commercial offering. Forks should use
their own name and logo.

## Licensing

Commercial use of the files in `pro/` needs a separate written license from the
maintainer. Until such a license exists, `pro/` is a placeholder and contains no code.

# Self-hosting

This is the entry page. The full six-part guide lives in the engine
repository, [`DevAnyWhereApp/p2p-net`](https://github.com/DevAnyWhereApp/p2p-net),
under its `docs/self-hosting/` directory. This page tells you what you will
build and in which order, then hands you off to each part of that guide.

## What you need

- **One VPS.** This is part of the product definition, not an upsell: "your
  Supabase + your VPS".
- **A free [Supabase](https://supabase.com) project** for the backend
  (database + Edge Functions).
- **About 15 minutes** for the base install.
- **Budget: zero.** A self-hosted instance is free-only and full-featured —
  the hosted service's free tier and a self-hosted instance expose the same
  feature set, and none of the open code is a crippled edition
  ([BOUNDARY.md §1](../BOUNDARY.md#1-the-cut-data-plane-vs-control-plane)).

## The six-part guide

All six parts live in `DevAnyWhereApp/p2p-net` → `docs/self-hosting/`:

| Part | Topic |
|---|---|
| 1 | Supabase setup & `init` bootstrap — create the project, point the engine at it, first boot |
| 2 | Bring your own relay — environment variable reference, security groups, TURN keys |
| 3 | Entitlement gates & free-only mode |
| 4 | The payment-provider interface (bring your own billing) |
| 5 | The `operator.json` schema (branding / white-label) |
| 6 | The client-protocol Edge Functions contract |

Repository address: <https://github.com/DevAnyWhereApp/p2p-net>.

## The base install, in one paragraph

```bash
npm i -g @devanywhere/p2p-net
p2p-net init      # Supabase endpoints + bootstrap
p2p-net start     # engine up; services register
```

Then pair your phone via the PWA — the guide's pairing step is part of the
base install, not an add-on.

## Optional layers on top

- **Workbench UI** — the coding-agent web workbench
  ([`DevAnyWhereApp/devanywhere-ui`](https://github.com/DevAnyWhereApp/devanywhere-ui)).
  The install CLI sets engine and workbench up together and prints the phone
  entry:

  ```bash
  npm i -g @devanywhere/cli
  devanywhere install   # engine + workbench + pairing, one command
  ```

- **Desktop host** — tray-resident component supervision, launch at login and
  self-updating component management, for machines you actually sit at. Get an
  open-source build from this repository's
  [GitHub Releases](https://github.com/DevAnyWhereApp/devanywhere/releases);
  see [oss-install-and-update.md](oss-install-and-update.md) for verification
  and updates.

## Where to go next

- [architecture.md](architecture.md) — how the pieces fit together
- [troubleshooting.md](troubleshooting.md) — when something does not come up
- [`cli/README.md`](../cli/README.md) — the CLI's environment contract
  (manifest and download channels are injected via environment variables)

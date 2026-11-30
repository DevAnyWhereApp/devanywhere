# Security Policy

## Reporting a vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.
Report them privately via this repository's **Security tab → "Report a
vulnerability"** (GitHub private vulnerability reporting). We aim to
acknowledge within 72 hours.

For non-security bugs, open a regular issue.

Engine protocol and workbench vulnerabilities belong in their own repositories:
[`DevAnyWhereApp/p2p-net`](https://github.com/DevAnyWhereApp/p2p-net) and
[`DevAnyWhereApp/devanywhere-ui`](https://github.com/DevAnyWhereApp/devanywhere-ui)
(both have their own security policies).

## Supported versions

Only the latest release line of each component receives security fixes:

- Desktop host: 2.1.x
- Install CLI: 0.3.x

## Scope notes for this repository

- **The desktop host executes installers it downloads.** The component manager
  verifies every component artifact (SHA256 manifest from the configured update
  source) before installing and launching it. The trust anchor is the update
  source configuration on the machine — keep the machine's user account tight,
  and treat the configured update endpoint as part of your trust boundary.
- **Updater endpoints and signing material are build-time injections.** The
  repository copy of `tauri.conf.json` deliberately contains neither endpoints
  nor a public key; open-source builds get them injected by CI at build time
  (see `desktop/check-config.mjs`, which fails if this changes).
- **Pairing tickets** are short-lived, stored with `0600` under the data
  directory, and never injected into component environments.
- The host runs a bundled Node runtime (not your system Node) for the manager
  and components; keeping the host updated keeps that runtime updated.

## What is out of scope here

- The transport protocol's security properties (relay/TURN/pairing wire
  behavior) — `p2p-net`.
- Workbench BYOK credential storage and web-session handling —
  `devanywhere-ui`.
- The hosted service (accounts, quotas, billing) — closed control plane; report
  anything about it via this repository's Security tab and we will route it.

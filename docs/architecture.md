# Architecture

This page is for people who want to contribute to DevAnyWhere or run their own
instance. It explains how the three repositories map onto the running product,
where the lines between them are drawn, and which invariants keep those lines
honest. For what is open and what is not — and the promises about that line —
read [BOUNDARY.md](../BOUNDARY.md) first.

## Repositories and layers

DevAnyWhere is developed in three open repositories:

| Repository | License | Layer |
|---|---|---|
| [`DevAnyWhereApp/p2p-net`](https://github.com/DevAnyWhereApp/p2p-net) | MIT | **P — data plane**: transport engine (tunnels, relay, signaling, pairing), the phone PWA, the self-hosted backend package, protocol contracts |
| [`DevAnyWhereApp/devanywhere-ui`](https://github.com/DevAnyWhereApp/devanywhere-ui) | AGPL-3.0-or-later | **W — workbench**: the coding-agent UI and its local server (provider runtimes, sessions, terminals, files) |
| **`DevAnyWhereApp/devanywhere`** (this repo) | MIT | **F — foundation**: the desktop host (Tauri shell + component manager), the install CLI, product docs, the boundary contract |

The project's open/closed cut runs between the data plane and the control
plane — not between these repositories. Everything a single-tenant,
self-hosted instance needs lives in the table above; hosting operations
(billing, managed relays, managed update distribution) are a closed *service*,
not hidden code ([BOUNDARY.md §1](../BOUNDARY.md#1-the-cut-data-plane-vs-control-plane)).

## The host ↔ component boundary is the design

The desktop host owns distribution and operating-system problems; components
own their own product. The contract between the two sides is deliberately
tiny:

- The host's only interface to a component is **download → verify → install**.
- The component's interface to the host is an **executable entry point** plus
  **machine-readable runtime facts** (a health endpoint, a self-reported port,
  a facts file).

Because of that, the two sides evolve and release independently: the host
never reaches into a component's internals, and a component never needs the
host to function (a standalone `npm` install of a component works without it).

What falls on each side (short form; the full ruling lives in
[`desktop/AGENTS.md`](../desktop/AGENTS.md)):

| The host owns | The component owns |
|---|---|
| Platform packages and installers | The service itself and its API |
| Host self-update (own channel, own version number) | Its runtime facts (`/health`, self-reported port, facts file) |
| Bundled Node runtime (pinned, shipped inside the package) | `start` / `version` self-reporting |
| Component distribution: download → verify → atomic install | Passwordless-ticket verification (200 mints a session / 403 rejects / 409 no account yet) |
| Multi-component supervision, version GC, rollback, concurrency lock | Its configuration directory (redirected via `DEVANYWHERE_HOME`) |
| Process lifecycle: spawn, probe, crash restart, exit cascade | Everything internal: dependencies, build, implementation |
| Environment injection (a closed set) | |
| Host-owned UI (launcher/status page, settings panel) | The workbench UI itself |

Disputes of the form "which side owns this capability?" are settled by that
table first: a missing component capability is argued and built in the
component's repository — it is never smuggled into the host.

## Inside the desktop host

`desktop/` is two programs in one package:

- `src-tauri/` — the **Rust shell** (Tauri 2): main window and tray, launch at
  login, a one-time elevation helper for system-level install, the updater UI,
  and an append-only host log file (a GUI launch has no terminal to print to,
  so the file is the record).
- `manager/` — the **Node component manager**: manifest → download → sha256
  verification → **in-process** tar/zip extraction → atomic install →
  supervision (health probes, crash restart, exit cascade, failure rollback),
  with per-version directories, garbage collection (keeps 3), and a
  concurrency lock.
- A pinned **Node runtime** ships inside the package; the host never uses the
  user's own node/npm/git.
- `ui/` — the host's **own** UI assets only. The workbench UI belongs to its
  component and is never copied here.

## Invariants (violations are bugs, not style)

Enforced by tests and CI where testable; the reasoning behind each lives in
[`desktop/AGENTS.md`](../desktop/AGENTS.md):

1. The host never shells out to external tools to unpack archives — extraction
   is in-process (a GUI process cannot rely on a PATH).
2. The host never uses the user's own node/npm/git.
3. The host never assumes a port: inject a value → contract value → offset →
   read back the component's self-reported fact. The read-back is the only
   authority.
4. Components never touch system state and always run unprivileged; privileged
   operations live only in the host's single system-level helper.
5. The environment injected into a component is a **closed set**, and every
   name in it has a real reader on the component side today. The exact table
   is pinned by a deep-equality test and documented in
   [`desktop/docs/env-contract.md`](../desktop/docs/env-contract.md).
6. Host self-update and component updates are two channels with two manifests
   and two version numbers; a failure in one never blocks the other.
7. A passwordless ticket is a session, not an injection: stored once per
   component instance, navigated exactly once, and only to an origin that is
   byte-identical to the one the component self-reports.
8. The GUI install's namespace and the CLI install's namespace (`~/.p2p-net`)
   never fight over the same directories. When both exist on one machine, the
   host **detects and adopts** the already-running engine instead of
   supervising a second copy.

## The runtime profile

`desktop/manager/runtime-profile.json` is the host's "which programs do I
install and supervise" list. The host behaves like a small operating system:
each component entry owns its manifest channel, entry point, port policy and
installed versions, and `default: true` marks the one that keeps the paths the
host used before components had names (its component home holds the user's
login database). Adding a managed component is a profile edit, not a manager
rewrite.

## Ports and coexistence, in one table

| What | Value | Policy |
|---|---|---|
| Workbench component | preferred port `19527` | negotiated to a free port at start; the self-reported port is authoritative |
| Engine component | `19727` / `19728` | pinned by contract with the CLI install; never offset |
| GUI install state | `DevAnyWhere Desktop` under the OS app-data dir | component homes relocated inside it (`component-home/`) |
| CLI install state | `~/.p2p-net` | separate namespace; coexisting installs adopt each other, not fight |

## How updates flow

- **Two distribution channels, on purpose.** Open-source desktop builds
  publish on this repository's GitHub Releases with update feeds pointing
  there; a managed update channel exists for paid operations. The open code
  hardcodes neither channel
  ([BOUNDARY.md §3](../BOUNDARY.md#3-two-distribution-channels-on-purpose)).
- **Signing material is build-time injected.** Updater endpoints, the update
  signing public key, and any signing identity never appear in the repository:
  the in-repo `tauri.conf.json` carries placeholders only, and
  `desktop/check-config.mjs` fails if that changes
  ([BOUNDARY.md §4](../BOUNDARY.md#4-signing-separation)). What this means in
  practice when you install is covered in
  [oss-install-and-update.md](oss-install-and-update.md).

## Where to read next

- [self-hosting.md](self-hosting.md) — run your own instance (start here to self-host)
- [oss-install-and-update.md](oss-install-and-update.md) — get the OSS desktop builds, verify and update them
- [troubleshooting.md](troubleshooting.md) — symptom → check → fix paths
- [`desktop/AGENTS.md`](../desktop/AGENTS.md) — the desktop host's full build discipline
- [`desktop/docs/env-contract.md`](../desktop/docs/env-contract.md) — the exact host → component environment contract
- [`cli/README.md`](../cli/README.md) — the install CLI's command face and environment contract

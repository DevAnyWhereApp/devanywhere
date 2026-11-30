# Changelog

All notable changes to this repository's two distributable lines are recorded
here: the **desktop host** (versioned by `desktop/src-tauri/tauri.conf.json`
and `desktop/manager/package.json`) and the **install CLI** (versioned by
`cli/package.json`).

> **Fresh export.** This repository's git history starts at its open-sourcing
> commit; earlier history is intentionally absent, so this file records the
> capability surface visible in the public repository per line, not the
> project's pre-open-sourcing release history. See
> [BOUNDARY.md §6](BOUNDARY.md#6-history-note).

## [Unreleased]

### Desktop host — 2.1.x (current: 2.1.0)

The desktop host is the background-resident Tauri 2 shell plus Node component
manager that installs, verifies, launches, supervises and upgrades the
workbench and engine components. Capability surface visible in this
repository:

- **Component lifecycle**: manifest → download → sha256 verification →
  in-process tar/zip extraction (never external commands) → atomic install →
  supervision with health probes, crash restart, exit cascade and failure
  rollback; per-version directories with garbage collection (keeps 3) and a
  concurrency lock.
- **Multi-component supervision**: `runtime-profile.json` lists every managed
  component (workbench, engine) with its own entry point, manifest channel,
  port policy and state root.
- **Ports are discovered, never assumed**: injected value → contract value →
  offset → read back the component's self-reported facts; the read-back is the
  only authority. Engine ports (`19727`/`19728`) are pinned; the workbench
  negotiates a free port from its preferred port (`19527`).
- **Closed host → component environment contract**, machine-enforced by a
  deep-equality test (`desktop/manager/test/lifecycle.test.js`) and documented
  as a table in `desktop/docs/env-contract.md`.
- **Passwordless auto-login**: one ticket per component instance (mode 0600 in
  the data directory), injected on start, navigation only on an accepted
  check, and a navigation origin byte-identical to the component's
  self-reported URL.
- **Host self-update is a separate channel from component updates**: two
  channels, two manifests, two version numbers; host updates verify a minisign
  signature against a `latest.json` manifest.
- **Update sources are environment-injected, never baked in**:
  `DVA_LATEST_MANIFEST_URL`, `DVA_COMPONENT_MANIFEST_URL_<NAME>` and
  `DVA_COS_FALLBACK_RULES` (download fallback rules) arrive from the build or
  deployment environment; a missing value is a loud named error, never a
  silent default.
- **Updater endpoints, public key and signing identity are build-time
  injections**: the repository copy of `tauri.conf.json` carries placeholders
  only, asserted by `desktop/check-config.mjs`.
- **Coexistence with CLI installs**: an already-running CLI-installed engine is
  detected and adopted read-only instead of double-supervised; a standalone
  workbench's state migrates into the component home by copy-if-empty, never
  move, idempotently, and survives uninstall.
- **Desktop platform integration**: tray + dock + menu-bar activation,
  launch-at-login (macOS SMAppService, Linux XDG autostart, Windows registry
  run entry), a one-time elevation helper for system-level install, an
  append-only host log readable from the settings window, and Windows NSIS
  install hooks that keep the install directory and uninstall registry keys
  isolated from legacy same-name installs.
- **Test discipline**: manager tests run against real processes with a
  loopback TLS fixture generated in memory at test time (`selfsigned`
  devDependency) — no static private keys anywhere in the tree.

### Install CLI — 0.3.x (current: 0.3.12)

The install CLI (`@devanywhere/cli`, command `devanywhere`) boots a working
install on a home/office machine from one command: fetch the install manifest
→ install the engine and workbench packages with sha256 verification →
register the resident service → print the phone entry. Capability surface
visible in this repository:

- **Commands**: `install / login / start / service / doctor / status /
  self-test / uninstall [--purge]`; interactive and long-running engine
  commands are passed through to the engine untouched.
- **All-user-land bootstrap** (no sudo, no administrator) on macOS / Linux /
  Windows: platform probe → pinned Node runtime downloaded and sha256-verified
  → CLI installed → self-contained launch wrappers written → login.
- **Package names single-sourced** (`cli/lib/pkg-names.js`): default npm scope
  `@devanywhere/*`, overridable via `DEVANYWHERE_ENGINE_PKG` /
  `DEVANYWHERE_UI_PKG`, honored consistently across install, resolve,
  uninstall and wrapper surfaces.
- **Manifest channel parameterized**: `DVA_MANIFEST_URL` is the required main
  channel (missing = loud named error), the official site channel is the
  fallback, and download fallback rules (`DVA_COS_FALLBACK_RULES`) share the
  desktop manager's shape and semantics.
- **npm-publish-ready package**: scoped name `@devanywhere/cli`, MIT, Node ≥ 18,
  `files` whitelist (`bin`, `lib`, `assets`, `vendor`), and wrappers/uninstall
  paths derived from the same single package name.
- **Windows engine passthrough** launches the pinned runtime's `node.exe`
  against the engine entry by absolute path — no shell shim, no PATH
  dependence, safe with non-ASCII user names.

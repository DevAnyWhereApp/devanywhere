# Installing and updating the open-source desktop builds

This page covers the **OSS channel**: the desktop-host builds published by
this repository, how to verify them, and how their update feed works. For the
install CLI (`devanywhere`), see [`cli/README.md`](../cli/README.md). The
project website ([devanywhere.cn](https://devanywhere.cn)) may route downloads
through region-optimized mirrors operated by the project; the open-source
builds themselves always live in this repository's GitHub Releases.

## Where the builds live

Open-source desktop builds for macOS / Windows / Linux are published on the
[GitHub Releases](https://github.com/DevAnyWhereApp/devanywhere/releases) page
of this repository and produced by GitHub-hosted CI. Each release carries the
platform installers plus a `SHA256SUMS` file covering them.

## Verify your download

Compare your downloaded installer against the release's `SHA256SUMS` before
running it.

macOS / Linux:

```bash
shasum -a 256 --ignore-missing -c SHA256SUMS   # from the download directory
```

Windows (PowerShell):

```powershell
Get-FileHash .\<installer>.exe -Algorithm SHA256
# then compare the hash against the SHA256SUMS entry
```

## About the "unsigned / unknown publisher" warning

Open-source builds are **not** code-signed with a commercial identity — that
is a property of this channel, not an accident
([BOUNDARY.md §4](../BOUNDARY.md#4-signing-separation)). If your OS warns
about an unsigned or unknown-publisher binary, verify the file against
`SHA256SUMS` and decide on that basis:

- **macOS**: the first launch may be blocked — allow it once under
  System Settings → Privacy & Security.
- **Windows**: SmartScreen may show "More info → Run anyway".

## How updates work

The desktop host embeds the updater of its UI framework. What the updater
talks to is decided at **build time, by injection**:

- The updater **endpoints**, the update-signing **public key**, and (where the
  platform uses one) the code **signing identity** are injected when the
  release pipeline builds the app.
- The copy of `tauri.conf.json` in this repository carries placeholders only —
  an empty endpoint list, an empty public key, no signing identity. A default
  local build therefore produces a shell **with no updater values at all**:
  that is the designed shape, not a misconfiguration.
- `desktop/check-config.mjs` continuously asserts that placeholder form, so no
  operational value can creep into the repository.

For **OSS builds**, the injected update feed points at this repository's
GitHub Releases: the host checks for a new version, verifies the update
signature, swaps the package and restarts. **Component updates** — the
workbench and engine components the host supervises — are a separate
mechanism with their own manifest and version numbers, so a stalled host
update never blocks component updates, and the other way around.

## The managed channel, in one sentence

A paid, managed update channel exists for environments where reaching GitHub
directly is unreliable; it is an operations surface, not a feature gate, and
the open code hardcodes neither channel — both are build-time injections
([BOUNDARY.md §3](../BOUNDARY.md#3-two-distribution-channels-on-purpose)).

## The install CLI

The CLI ships on the public npm registry:

```bash
npm i -g @devanywhere/cli
devanywhere install   # engine + workbench + pairing, one command
```

- **Update the CLI** the usual npm way (reinstall latest). **Update the
  engine and workbench** it installed by re-running `devanywhere install` —
  every package it lays down is verified against the sha256 sums in the
  install manifest.
- Which channels the CLI pulls from is injected via environment variables
  (manifest URL, package names, download fallbacks) — the exact table is in
  [`cli/README.md`](../cli/README.md). The repository itself never carries
  production addresses: a missing value is a loud named error, never a silent
  default.

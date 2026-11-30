# Contributing

Thanks for your interest in contributing to DevAnyWhere!

## Repository layout

| Path | What lives there |
|---|---|
| `desktop/src-tauri/` | Tauri host shell (Rust): windows, tray, autostart, updater UI, manager bridge |
| `desktop/manager/` | Node component manager: download → verify → install → launch → supervise → upgrade lifecycle |
| `cli/` | Install CLI (`devanywhere`): engine/workbench bootstrap, pairing, service management |
| `docs/` | Product documentation |
| `export-manifest.md` | Audited export ledger of the open-sourcing |

## Development setup

Prerequisites: Node ≥ 20, Rust stable (`rustup`), and the Tauri 2 CLI
(`cargo install tauri-cli --version '^2'`) if you build the desktop bundle.

```bash
# Component manager tests
npm --prefix desktop/manager test

# Install CLI tests
npm --prefix cli test

# Host shell type/build check
cd desktop/src-tauri && cargo check
```

Run these before opening a PR. CI runs the same checks on GitHub-hosted
runners — see `.github/workflows/`.

## Conventions

- **Commits**: Conventional Commits (`feat(manager): …`, `fix(cli): …`,
  `docs: …`). The squash merge takes the PR title as the permanent commit
  message.
- **Branches**: short-lived topic branches; delete them on merge. `main` stays
  releasable.
- **PR template**: `.github/pull_request_template.md` asks for a boundary check
  (host vs component) and evidence for any runtime claim — "done" requires
  evidence independent of the action that produced it.
- **Host/component cut**: the host's only interface to a component is
  *download → verify → install*. If the host seems to need something only a
  component can provide, the answer is almost always "the component should
  declare it" — file the discussion in the component's repository (see
  `.github/ISSUE_TEMPLATE/component-capability.md` for the template).
- **No operational secrets in the repository**: no credentials, no bucket
  names, no production endpoints, no machine names, no signing material.
  Endpoints and keys are environment/build-time injections. CI enforces this.

## License grant (inbound = outbound)

By submitting a contribution you agree it is licensed under the project's
license, MIT — the same license that covers the repository. There is no CLA and
no additional agreement.

The repositories under the DevAnyWhereApp organization carry a permanent
license commitment: licenses never change and already-open code is never pulled
back. See [BOUNDARY.md](BOUNDARY.md).

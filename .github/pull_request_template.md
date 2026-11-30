<!--
Title must be conventional: the squash merge takes it as the commit message on
main, permanently. Allowed types: build ci chore docs feat feature fix perf
refactor revert style test
-->

## What and why

<!-- The change, and the problem it solves. If the "why" needs a design record, link it. -->

## Boundary check

<!--
The host/component cut is the point of this repository (desktop/AGENTS.md §三). Answer both.
-->

- [ ] This change belongs on the **host** side. If it touches a component
      capability, the component change is a **separate PR in its own repository**
      (desktop/AGENTS.md §三) — this PR does not vendor it.
- [ ] If this adds or moves a responsibility, the cut table in `desktop/AGENTS.md` §三 was
      updated in this PR.

## Invariants

<!-- desktop/AGENTS.md §四「不变量」. Tick only what applies; leave the rest. -->

- [ ] No new shell-out to `tar` / `npm` / `node` / `git` at runtime (unpacking is in-process)
- [ ] No new assumption about a port (ports are discovered, not decided)
- [ ] No new hardcoded `~/.devanywhere` path (v3 relocates via `DEVANYWHERE_HOME`)
- [ ] Nothing new runs as root / requires elevation outside the one-time system helper

## Evidence

<!--
"Done" requires evidence independent of the action that produced it
(desktop/AGENTS.md §七 归因与实验纪律). A command's own output is not a witness.

Artifact  → a marker check inside the produced package
Online    → a cache-busted fetch of the public URL
Link      → a retest on a real machine

Paste the command and its output, or write "no runtime claim" if this PR makes none.
-->

```
```

## Cross-repository impact

- [ ] None — this PR stands alone
- [ ] Depends on a component capability — issue: <!-- devanywhere-ui#NN -->

## Checklist

- [ ] `node desktop/check-config.mjs` passes locally (plus `npm --prefix desktop/manager test` / `npm --prefix cli test` / `cargo check` for the surfaces you touched)
- [ ] CI is green (the checks workflow runs these gates on GitHub-hosted runners)
- [ ] Docs updated if a fact changed (commands, paths, thresholds, versions)

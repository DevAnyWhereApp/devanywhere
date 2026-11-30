---
name: Component capability request
about: The host needs something only the component can provide
title: 'feat(component): '
labels: ''
---

<!--
The host's only interface to a component is download → verify → install
(desktop/AGENTS.md §三). When the host appears to need something more, the answer is
almost never "the host should implement it" — it is "the component should declare
it". Use this template to establish which side owns the capability before anyone
writes code.

File this in the COMPONENT repository, not here.
-->

## What the host needs

<!-- The capability, described from the host's side. -->

## Why the host cannot do it instead

<!--
The interesting half. Implementing a component's job in the host is how the two
become entangled and start forcing each other's release cadence — the exact
outcome this architecture exists to prevent. Say concretely what breaks if the
host tries to own this.
-->

## Evidence

<!--
Measured, not assumed. What was actually run, and what did it print?
"Users won't like it" is not evidence; "this endpoint returns 403 without the
token, 200 with it" is.
-->

```
```

## Ownership proposal

| Side | Proposed responsibility |
|---|---|
| Component | <!-- declares the fact / exposes the endpoint / owns the lifecycle --> |
| Host | <!-- supplies the environment / executes the mechanism --> |

## Layers considered

<!--
Several solutions usually exist at different depths. Cheapest viable first.
-->

- [ ] **Do nothing** — the host can already derive this from what exists
- [ ] **Declare a fact** — component exposes machine-readable state, host acts on it
- [ ] **Add a capability** — component gains new behaviour
- [ ] **Change the contract** — the boundary itself moves (say why nothing less works)

## Impact

- Blocks: <!-- which host milestone, if any -->
- Backward compatibility: <!-- what happens to existing installs -->

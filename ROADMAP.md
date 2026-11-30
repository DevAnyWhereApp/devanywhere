# Roadmap

Direction, not promises — order and scope move with real feedback. This page
carries product direction only, no internal operations facts. What is open,
what is closed, and which promises never move are fixed in
[BOUNDARY.md](BOUNDARY.md).

## Near term

- **Self-hosting experience.** Shave steps off the first-run path: clearer
  bootstrap feedback, smoother pairing, guided checks after `init`/`start`.
- **OSS update channel.** Smooth the GitHub-Releases update path end to end —
  reliable feeds, honest failure states, verified downloads as the default.
- **Documentation completion.** Deepen the product-doc set (architecture
  detail, per-component guides) and add Chinese translations of the `docs/`
  pages.
- **Desktop platform coverage.** Keep install, launch-at-login and update
  behavior honest across macOS, Windows and Linux.

## Later

- **Community feedback channels.** Issue templates, discussions, and a public
  place for self-hosters to compare setups.
- **Component ecosystem.** The runtime profile is already a contract; document
  it well enough that adding a third managed component is unremarkable.

## Non-goals

- **No managed operations in the open repositories.** Billing, managed relays
  and managed update infrastructure are the control plane and stay a service
  boundary ([BOUNDARY.md §1](BOUNDARY.md#1-the-cut-data-plane-vs-control-plane)).
- **No pulling back the open layer.** Already-open code is never re-licensed or
  retired in favor of a closed successor, and licenses never change
  ([BOUNDARY.md §2](BOUNDARY.md#2-the-four-public-commitments)).
- **No open-core upsell inside the data plane.** There is no feature that
  exists to be "unlocked" by paying for the hosted service.

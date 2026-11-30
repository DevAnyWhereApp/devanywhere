// autoLogin.js — the passwordless ticket: who mints it, where it lives, and the
// one question that decides whether the host may hand the browser a session.
//
// The chain has four links and this file owns two of them:
//
//   1. the host starts the component with the ticket in its environment
//      (`lifecycle.js` → `DVA_AUTO_LOGIN_TOKEN`),
//   2. the component compares every request against that value
//      (`auth.service.ts` `loginWithTicket`), and
//   3. the *browser* has to visit `GET /api/auth/auto?ticket=…`, which is what
//      writes the session into `localStorage` — the link that was missing
//      (the real-incident lesson behind the four-link chain — see desktop/docs/env-contract.md),
//   4. the host navigates there exactly once (Rust side, from the fact this file
//      produces).
//
// Two properties decide the design, and both were read off the component rather
// than assumed:
//
//   * **The ticket's lifetime is the component instance's lifetime.** The
//     component reads `process.env.DVA_AUTO_LOGIN_TOKEN` once, at startup, and
//     compares against that value for the rest of its life. A host that minted a
//     new ticket on every launch would therefore ask the running component to
//     accept a ticket it has never seen: 403, every launch, with nothing on
//     screen to explain it. So the ticket is minted once and kept next to the
//     component's own facts, where its lifetime is exactly the lifetime it
//     describes.
//
//   * **Matching a ticket is not the same as being able to log in.** The
//     component answers 403 when the ticket does not match, and 409 when it
//     matches but there is no account yet (`AUTH_AUTO_LOGIN_NO_USER`). Both are
//     the component deciding, and the host must not flatten them: 409 is the
//     normal first-run answer, and the browser must be sent to the workbench (the
//     setup screen), not to an endpoint that would render a JSON error.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/** How long one answer to "do you accept this ticket?" may take. */
const ASK_TIMEOUT_MS = 4000;

/** 32 bytes of OS entropy, hex — URL-safe by construction. */
const TICKET_BYTES = 32;

/**
 * Reads the ticket the *running* component was started with, or mints one.
 *
 * The order is deliberate and each step has a reason:
 *
 *   1. `DVA_AUTO_LOGIN_TOKEN` in this process's environment — an explicit
 *      override for tests, acceptance runs and other launchers. It wins because
 *      the caller that set it knows something this file does not, and it is not
 *      written to disk (a value that came from outside must not become the
 *      stored one).
 *   2. the stored ticket — the value the running component may already hold.
 *   3. mint and store.
 *
 * An empty or whitespace-only override is *not* a ticket: the component treats
 * the empty string as "no auto-login", so passing it through would silently
 * disable the feature that asked for it (`lifecycle.js` refuses to inject it for
 * the same reason).
 */
export function resolveTicket(paths, override = process.env.DVA_AUTO_LOGIN_TOKEN) {
  const provided = typeof override === 'string' ? override.trim() : '';
  if (provided) return { ticket: provided, source: 'env' };

  const stored = readStoredTicket(paths);
  if (stored) return { ticket: stored, source: 'stored' };

  const ticket = randomBytes(TICKET_BYTES).toString('hex');
  storeTicket(paths, ticket);
  return { ticket, source: 'minted' };
}

/** The stored ticket, or null when there is none (or the file is unreadable). */
export function readStoredTicket(paths) {
  try {
    const ticket = fs.readFileSync(paths.autoLoginTicketFile, 'utf8').trim();
    return ticket || null;
  } catch {
    return null;
  }
}

/**
 * Write the ticket where the next launch of this host will find it.
 *
 * Mode 0600 and an atomic rename: the ticket is a credential, and a half-written
 * one would be a credential the component does not accept — the failure this file
 * exists to prevent. The rename also means two hosts racing on the same data
 * directory end up with one of the two values, never a mixture.
 */
export function storeTicket(paths, ticket) {
  const file = paths.autoLoginTicketFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${ticket}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

/**
 * The URL that hands the browser its session, or null when there is nothing to
 * hand it.
 *
 * Built from the address the *component* reported — never from a host literal —
 * because `localStorage` is per-origin and the browser compares the whole
 * scheme+host+port: measured on this machine, `http://localhost:19527` and
 * `http://127.0.0.1:19527` keep two entirely separate stores. Writing the ticket
 * to one and reading the workbench from the other produces a workbench that
 * looks logged out with no error anywhere, which is why the origin is derived
 * here and asserted again on the Rust side.
 */
export function autoLoginUrl(base, ticket) {
  const trimmedTicket = typeof ticket === 'string' ? ticket.trim() : '';
  if (!base || !trimmedTicket) return null;
  const url = new URL('/api/auth/auto', base);
  url.searchParams.set('ticket', trimmedTicket);
  return url.toString();
}

/**
 * Ask the component whether it will accept this ticket.
 *
 * Never throws: absence is an answer here, and the caller has to act on it. The
 * verdict is the component's own answer, mapped to what the host can do about it:
 *
 *   ready       200 — the ticket matched and a session was minted. The browser
 *                    may be sent to `autoLoginUrl(...)`.
 *   no-user     409 — the ticket matched but no account exists yet. Normal on a
 *                    first run; the workbench (setup) is the right destination.
 *   rejected    403 — the component is running with a different ticket. The only
 *                    repairable case: it is the one that says "this component
 *                    was started before this ticket existed".
 *   unsupported 404 — the component has no `/api/auth/auto` at all (an older
 *                    release). Restarting it would change nothing.
 *   unreachable — no answer, or an answer that is none of the above.
 */
export async function askAcceptance(base, ticket, { timeoutMs = ASK_TIMEOUT_MS } = {}) {
  const url = autoLoginUrl(base, ticket);
  if (!url) return { verdict: 'unreachable', status: null, detail: 'no ticket to offer' };

  const status = await new Promise((resolve) => {
    const request = http.get(url, { timeout: timeoutMs }, (response) => {
      // The body is an HTML page that carries a token; nothing here needs it, and
      // reading it would only hold the socket open.
      response.resume();
      resolve(response.statusCode ?? null);
    });
    request.on('timeout', () => {
      request.destroy();
      resolve(null);
    });
    request.on('error', () => resolve(null));
  });

  if (status === 200) return { verdict: 'ready', status, detail: '自动登录已就绪' };
  if (status === 409) return { verdict: 'no-user', status, detail: '尚无账号，先显示工作台的注册界面' };
  if (status === 403) return { verdict: 'rejected', status, detail: '组件不认识这个票据' };
  if (status === 404) return { verdict: 'unsupported', status, detail: '该组件版本没有免密端点' };
  return { verdict: 'unreachable', status, detail: status ? `组件回答 HTTP ${status}` : '组件没有回答' };
}

/**
 * Make the *running* component agree with this ticket, or say why it cannot.
 *
 * The two imported helpers are parameters for the same reason `applyUpdate()`
 * takes its collaborators: the decision ("restart or not") is the part that can
 * silently be wrong, and it is testable without a live component.
 *
 * Only `rejected` restarts anything. A component that does not answer, or has no
 * endpoint, is a component a restart cannot improve — and stopping a server the
 * user may be using, to fix nothing, is worse than reporting the truth.
 */
export async function alignRunning({ running, ticket, ask, stop, onLog }) {
  const verdict = await ask(running.url, ticket);
  if (verdict.verdict !== 'rejected') return { replaced: false, verdict };

  onLog?.(
    `[manager] the running component does not accept this auto-login ticket (HTTP ${verdict.status}); ` +
      'restarting it with the ticket this host holds',
  );
  await stop();
  return { replaced: true, verdict };
}

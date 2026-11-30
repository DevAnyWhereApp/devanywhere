// Auto-login tests: who holds the ticket, and the one question that decides
// whether the host may hand the browser a session.
//
// The chain this file covers has four links (see `src/autoLogin.js`), and the
// shape being pinned is the one the missing link shipped with: the ticket was
// minted nowhere, so the component was started with no value to compare against,
// and nothing ever visited `/api/auth/auto` — the real-incident lesson (see desktop/docs/env-contract.md). Every claim below
// is therefore about a *decision*, because that is the part that can silently be
// wrong — the navigation itself is one call the Rust side carries out.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { alignRunning, askAcceptance, autoLoginUrl, readStoredTicket, resolveTicket, storeTicket } from '../src/autoLogin.js';
import { resolvePaths } from '../src/paths.js';

function tempPaths(prefix = 'dva-auto-login-') {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return resolvePaths({ DEVANYWHERE_DATA_DIR: dataDir });
}

/** A stub that answers `/api/auth/auto` the way the component does. */
function startAutoEndpoint({ status = 200, seen = [] } = {}) {
  const server = http.createServer((request, response) => {
    if (request.url.startsWith('/api/auth/auto')) {
      seen.push(request.url);
      response.writeHead(status, { 'content-type': status === 200 ? 'text/html' : 'application/json' });
      response.end(status === 200 ? '<script>localStorage.setItem("auth-token","t")</script>' : '{"error":"Forbidden"}');
      return;
    }
    response.writeHead(404);
    response.end('{}');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}`, seen });
    });
  });
}

const close = (server) => new Promise((resolve) => server.close(resolve));

// --- the ticket's storage -----------------------------------------------------

test('a ticket is minted once and kept, so the next launch hands the component the same value', () => {
  const paths = tempPaths();

  const first = resolveTicket(paths, undefined);
  assert.equal(first.source, 'minted');
  assert.match(first.ticket, /^[0-9a-f]{64}$/, 'a credential comes from the OS entropy pool, not from Math.random');

  const second = resolveTicket(paths, undefined);
  assert.equal(second.source, 'stored');
  assert.equal(
    second.ticket,
    first.ticket,
    'a fresh ticket on every host launch would be a ticket the running component has never seen — 403 for every user, forever',
  );

  assert.equal(readStoredTicket(paths), first.ticket);
});

test('the stored ticket is a credential: private file, atomic write', () => {
  const paths = tempPaths();
  storeTicket(paths, 'abc123');

  const mode = fs.statSync(paths.autoLoginTicketFile).mode & 0o777;
  assert.equal(mode, 0o600, 'the ticket only opens a loopback endpoint, but it is still a credential');
  assert.equal(fs.readFileSync(paths.autoLoginTicketFile, 'utf8'), 'abc123\n');
  assert.equal(
    fs.readdirSync(path.dirname(paths.autoLoginTicketFile)).filter((name) => name.includes('.tmp-')).length,
    0,
    'the temporary file is renamed into place, never left behind',
  );
});

test('an environment ticket overrides the stored one and is not written to disk', () => {
  const paths = tempPaths();
  storeTicket(paths, 'stored-ticket');

  const resolved = resolveTicket(paths, 'from-the-launcher');

  assert.equal(resolved.ticket, 'from-the-launcher');
  assert.equal(resolved.source, 'env');
  assert.equal(
    readStoredTicket(paths),
    'stored-ticket',
    'a value that came from outside must not become the one this host stores and injects',
  );
});

test('a blank environment ticket is not a ticket', () => {
  // `lifecycle.js` refuses to inject an empty value for the same reason: the
  // component compares against it, and an empty string is a value it could match.
  for (const blank of ['', '   ', '\n']) {
    const paths = tempPaths();
    const resolved = resolveTicket(paths, blank);
    assert.equal(resolved.source, 'minted', `${JSON.stringify(blank)} must not be passed through as a ticket`);
    assert.match(resolved.ticket, /^[0-9a-f]{64}$/);
    fs.rmSync(paths.dataDir, { recursive: true, force: true });
  }
});

// --- the URL ------------------------------------------------------------------

test('the navigation URL is built on the address the component reported, byte for byte', () => {
  // `localhost`, not `127.0.0.1`: the component builds its own URL through
  // `getConnectableHost()` (`shared/networkHosts.js`) and those two hosts are
  // different browser origins with separate `localStorage`.
  const url = autoLoginUrl('http://localhost:19527', 'abc123');

  assert.equal(url, 'http://localhost:19527/api/auth/auto?ticket=abc123');
  assert.ok(url.startsWith('http://localhost:19527/'), 'the origin is the reported one, verbatim');
});

test('a reported address that already ends in a slash does not produce a double slash', () => {
  assert.equal(autoLoginUrl('http://localhost:19527/', 'abc'), 'http://localhost:19527/api/auth/auto?ticket=abc');
});

test('a ticket cannot escape its query parameter', () => {
  const url = autoLoginUrl('http://localhost:19527', 'a&b=c#d');

  assert.equal(url, 'http://localhost:19527/api/auth/auto?ticket=a%26b%3Dc%23d');
  assert.equal(new URL(url).searchParams.get('ticket'), 'a&b=c#d', 'the component sees the ticket it was given');
});

test('no ticket means no ticket URL, rather than an empty query parameter', () => {
  // The defect shape: `?ticket=` is a request to log in with nothing, and the
  // component compares the empty string like any other value.
  assert.equal(autoLoginUrl('http://localhost:19527', ''), null);
  assert.equal(autoLoginUrl('http://localhost:19527', '   '), null);
  assert.equal(autoLoginUrl('http://localhost:19527', null), null);
  assert.equal(autoLoginUrl('', 'abc'), null, 'no address, no navigation');
});

// --- the question the host asks before it navigates ---------------------------

test('the component\'s own answer decides whether the browser may be sent there', async () => {
  const cases = [
    [200, 'ready'],
    [403, 'rejected'],
    [409, 'no-user'],
    [404, 'unsupported'],
    [500, 'unreachable'],
  ];

  for (const [status, verdict] of cases) {
    const stub = await startAutoEndpoint({ status });
    try {
      const answer = await askAcceptance(stub.url, 'abc123');
      assert.equal(answer.verdict, verdict, `HTTP ${status} means ${verdict}`);
      assert.equal(answer.status, status);
      assert.ok(answer.detail, 'every verdict carries a sentence the host can show');
      assert.equal(stub.seen.length, 1, 'exactly one request: the endpoint writes state, it is not a poll');
      assert.equal(stub.seen[0], '/api/auth/auto?ticket=abc123');
    } finally {
      await close(stub.server);
    }
  }
});

test('an unreachable component is an answer, not an exception', async () => {
  const paths = tempPaths();
  // Nothing is listening: a port that was just released is the common case on a
  // component that died between `start` and this question.
  const answer = await askAcceptance('http://127.0.0.1:1', 'abc');

  assert.equal(answer.verdict, 'unreachable');
  assert.equal(answer.status, null);
  fs.rmSync(paths.dataDir, { recursive: true, force: true });
});

test('no ticket means no question is even asked', async () => {
  const stub = await startAutoEndpoint();
  try {
    const answer = await askAcceptance(stub.url, '');
    assert.equal(answer.verdict, 'unreachable');
    assert.deepEqual(stub.seen, [], 'nothing to offer, so nothing is sent');
  } finally {
    await close(stub.server);
  }
});

// --- repair -------------------------------------------------------------------

test('a component that rejects the ticket is restarted with the one this host holds', async () => {
  const restarts = [];

  const result = await alignRunning({
    running: { url: 'http://localhost:19527' },
    ticket: 'abc',
    ask: async () => ({ verdict: 'rejected', status: 403, detail: '组件不认识这个票据' }),
    stop: async () => restarts.push('stop'),
    onLog: () => {},
  });

  assert.equal(result.replaced, true);
  assert.deepEqual(restarts, ['stop'], 'the caller starts the replacement; this only decides that one is needed');
});

test('a component that accepts the ticket is left running', async () => {
  for (const verdict of ['ready', 'no-user']) {
    let stopped = false;
    const result = await alignRunning({
      running: { url: 'http://localhost:19527' },
      ticket: 'abc',
      ask: async () => ({ verdict, status: verdict === 'ready' ? 200 : 409, detail: 'x' }),
      stop: async () => {
        stopped = true;
      },
    });

    assert.equal(result.replaced, false, `${verdict} needs no restart`);
    assert.equal(stopped, false, 'stopping a server the user may be using, to fix nothing, is worse than reporting the truth');
  }
});

test('an unreachable component is not restarted just to prove it is unreachable', async () => {
  let stopped = false;
  const result = await alignRunning({
    running: { url: 'http://localhost:19527' },
    ticket: 'abc',
    ask: async () => ({ verdict: 'unreachable', status: null, detail: '组件没有回答' }),
    stop: async () => {
      stopped = true;
    },
  });

  assert.equal(result.replaced, false);
  assert.equal(stopped, false);
});

// --- the whole chain, against a live component ---------------------------------
//
// Everything above is a unit of the decision. This is the chain itself, which is
// the shape that shipped broken: the host starts a component with a ticket, the
// component compares that ticket, and the *browser* has to visit the endpoint for
// a session to exist. The stub below implements the component's side exactly as
// `auth.service.ts` does — startup-time value, `timingSafeEqual`, 403 on mismatch,
// 409 when nobody has registered yet, HTML + token on success — so the assertion
// is "a browser that visits the URL this manager produces gets a session", not
// "this function returned a string".
import { startComponent, stopComponent } from '../src/lifecycle.js';

/** A component whose `/api/auth/auto` behaves like the real one's. */
function componentEntryWithAuth(version) {
  return [
    "'use strict';",
    'const http = require("node:http");',
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const crypto = require("node:crypto");',
    `const version = ${JSON.stringify(version)};`,
    'const installMode = (process.env.DEVANYWHERE_INSTALL_MODE || "").trim() || "npm";',
    'const expected = process.env.DVA_AUTO_LOGIN_TOKEN || "";',
    'const port = Number(process.env.SERVER_PORT);',
    'const host = process.env.HOST || "127.0.0.1";',
    'let user = null;',
    'const sameTicket = (given) => {',
    '  const a = Buffer.from(String(given));',
    '  const b = Buffer.from(expected);',
    '  return expected !== "" && a.length === b.length && crypto.timingSafeEqual(a, b);',
    '};',
    'http.createServer((req, res) => {',
    '  const url = new URL(req.url, "http://" + host + ":" + port);',
    '  if (url.pathname === "/health") {',
    '    res.writeHead(200, { "content-type": "application/json" });',
    '    res.end(JSON.stringify({ status: "ok", version, installMode }));',
    '    return;',
    '  }',
    '  if (url.pathname === "/api/auth/auto") {',
    '    if (!sameTicket(url.searchParams.get("ticket") || "")) {',
    '      res.writeHead(403, { "content-type": "application/json" });',
    '      res.end(JSON.stringify({ error: "Forbidden", code: "AUTH_AUTO_LOGIN_FORBIDDEN" }));',
    '      return;',
    '    }',
    '    if (!user) {',
    '      res.writeHead(409, { "content-type": "application/json" });',
    '      res.end(JSON.stringify({ error: "no_user", code: "AUTH_AUTO_LOGIN_NO_USER" }));',
    '      return;',
    '    }',
    '    const token = "jwt-for-" + user;',
    '    res.writeHead(200, { "content-type": "text/html" });',
    '    res.end(\'<script>localStorage.setItem("auth-token",\' + JSON.stringify(token) + \');location.replace("/")</script>\');',
    '    return;',
    '  }',
    '  if (url.pathname === "/api/auth/register") {',
    '    user = "first-user";',
    '    res.writeHead(200, { "content-type": "application/json" });',
    '    res.end(JSON.stringify({ success: true, user: { id: 1, username: user } }));',
    '    return;',
    '  }',
    '  if (url.pathname === "/api/auth/user") {',
    '    const bearer = (req.headers.authorization || "").replace(/^Bearer /, "");',
    '    if (!user || bearer !== "jwt-for-" + user) {',
    '      res.writeHead(401, { "content-type": "application/json" });',
    '      res.end(JSON.stringify({ error: "Access denied.", code: "AUTH_TOKEN_INVALID" }));',
    '      return;',
    '    }',
    '    res.writeHead(200, { "content-type": "application/json" });',
    '    res.end(JSON.stringify({ user: { id: 1, username: user } }));',
    '    return;',
    '  }',
    '  res.writeHead(404, { "content-type": "application/json" });',
    '  res.end(JSON.stringify({ error: "not-found" }));',
    '}).listen(port, host);',
    'try {',
    '  const home = process.env.DEVANYWHERE_HOME;',
    '  if (home) {',
    '    fs.mkdirSync(home, { recursive: true });',
    '    fs.writeFileSync(path.join(home, "local-server.json"), JSON.stringify({',
    '      url: "http://" + host + ":" + port, port, pid: process.pid, version, installMode,',
    '    }));',
    '  }',
    '} catch {}',
    '',
  ].join('\n');
}

/** One loopback request; returns the status and body. */
function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: options.method ?? 'GET', headers: options.headers }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
      });
      response.on('end', () => resolve({ status: response.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * A port the OS says is free, handed to `startComponent` as the preferred one.
 *
 * Not `0`: the manager negotiates by *offering* a port and then probing it, so
 * "let the OS choose" is not a shape it has — a zero would be probed at
 * `http://127.0.0.1:0` until the readiness window expired.
 */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.once('listening', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.listen(0, '127.0.0.1');
  });
}

async function startComponentWithTicket(paths, ticket) {
  return startComponent({
    paths,
    version: '3.0.1',
    entryRelative: 'dist-server/server/index.js',
    preferredPort: await freePort(),
    ticket,
  });
}

/** Install the auth-aware stub the way the manager does. */
function installAuthComponent(paths, version = '3.0.1') {
  const entry = 'dist-server/server/index.js';
  const dir = path.join(paths.componentsDir, version);
  fs.mkdirSync(path.join(dir, path.dirname(entry)), { recursive: true });
  fs.writeFileSync(path.join(dir, entry), componentEntryWithAuth(version));
  fs.writeFileSync(path.join(dir, '.installed.json'), JSON.stringify({ version, entry }));
  return dir;
}

test('a browser that visits the URL this manager builds gets a session — the missing link, end to end', async () => {
  const paths = tempPaths('dva-auto-chain-');
  installAuthComponent(paths);

  const { ticket } = resolveTicket(paths, undefined);
  const started = await startComponentWithTicket(paths, ticket);

  try {
    // 1. The ticket the host minted is the one the component holds. This is the
    //    assertion the issue is about: without `lifecycle.js` injecting it there
    //    is no value to compare, and the endpoint answers 403 to everything.
    const url = autoLoginUrl(started.url, ticket);
    assert.ok(url, 'the ticket produces a navigation URL');

    // 2. Before anyone has registered, the honest answer is "the ticket is right,
    //    there is no account" — 409, not 403. That distinction is what lets the
    //    host open the setup screen instead of hiding a broken ticket.
    const beforeSetup = await request(url);
    assert.equal(beforeSetup.status, 409, 'the ticket is accepted; there is simply no user yet');

    // 3. A wrong ticket is refused by the real comparison.
    const wrong = await request(autoLoginUrl(started.url, 'not-the-ticket'));
    assert.equal(wrong.status, 403);

    // 4. A browser visits it for real, after the user exists, and receives the
    //    session — which is exactly what `window.navigate()` does in the host.
    await request(new URL('/api/auth/register', started.url), { method: 'POST' });
    const visit = await request(url);
    assert.equal(visit.status, 200, 'the visit that the host performs writes the token');
    const token = (/localStorage\.setItem\("auth-token",(".*?")\)/.exec(visit.body) || [])[1];
    assert.ok(token, `the response carries a token to store: ${visit.body.slice(0, 120)}`);

    // 5. And the session is real — the same token the browser would now send.
    const me = await request(new URL('/api/auth/user', started.url), {
      headers: { authorization: `Bearer ${JSON.parse(token)}` },
    });
    assert.equal(me.status, 200, 'the token the browser stored authenticates');
  } finally {
    await stopComponent(paths);
    fs.rmSync(paths.dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('a component started without a ticket refuses every ticket, which is why the host must mint one', async () => {
  const paths = tempPaths('dva-auto-noticket-');
  installAuthComponent(paths);

  // `undefined` is what the old wiring passed when nothing had minted a ticket.
  const started = await startComponentWithTicket(paths, undefined);

  try {
    const answer = await request(autoLoginUrl(started.url, 'anything'));
    assert.equal(answer.status, 403, 'no injected ticket means nothing to match — the state issue #35 was found in');
  } finally {
    await stopComponent(paths);
    fs.rmSync(paths.dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
});


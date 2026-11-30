// Dual-channel download tests: the fallback channel is operator-configured —
// a rule table (`{hostSuffix, targetPrefix}`) injected via opts or the
// DVA_COS_FALLBACK_RULES environment variable. The public form ships an EMPTY
// table: no private proxy URL lives in this repository, and with no rules
// `cosFallbackUrl` returns null for every URL (single-channel downloads).
//
// The property under test: rules derive the fallback for matching hosts (and
// only those), an unset env means no fallback, and a malformed table fails
// loudly naming the variable — a silently dropped fallback would hide exactly
// the cross-border failure this channel exists to fix.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { cosFallbackUrl, download } from '../src/install.js';

const FAKE_RULES = [{ hostSuffix: 'downloads.example.com', targetPrefix: 'https://mirror.example.com/mirror' }];

function withEnv(name, value, fn) {
  const saved = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  return Promise.resolve().then(fn).finally(() => {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  });
}

test('injected rules (opts) derive the fallback for a matching host suffix', () => {
  assert.equal(
    cosFallbackUrl('https://downloads.example.com/desktop/components/workbench/3.0.0/mac-arm64.tar.gz', FAKE_RULES),
    'https://mirror.example.com/mirror/desktop/components/workbench/3.0.0/mac-arm64.tar.gz',
    'fallback = targetPrefix + the original path (the proxy serves the same object)',
  );
});

test('an unmatched host falls through even when rules are injected', () => {
  assert.equal(cosFallbackUrl('https://example.com/x.tar.gz', FAKE_RULES), null);
  assert.equal(cosFallbackUrl('http://127.0.0.1:9000/x.tar.gz', FAKE_RULES), null);
});

test('an empty rule table means no fallback for anything (the public default)', () => {
  assert.equal(cosFallbackUrl('https://downloads.example.com/x.tar.gz', []), null);
});

test('DVA_COS_FALLBACK_RULES env injects the table; unset env means no fallback', async () => {
  const url = 'https://downloads.example.com/desktop/components/manifest-beta.json';
  await withEnv('DVA_COS_FALLBACK_RULES', undefined, () => {
    assert.equal(cosFallbackUrl(url), null, 'no env → no fallback: the public form ships no private channel');
  });
  await withEnv('DVA_COS_FALLBACK_RULES', JSON.stringify(FAKE_RULES), () => {
    assert.equal(cosFallbackUrl(url), 'https://mirror.example.com/mirror/desktop/components/manifest-beta.json');
  });
});

test('a malformed DVA_COS_FALLBACK_RULES fails loudly naming the variable and the fix', async () => {
  await withEnv('DVA_COS_FALLBACK_RULES', '{"hostSuffix": "not-an-array"}', () => {
    assert.throws(
      () => cosFallbackUrl('https://downloads.example.com/x.tar.gz'),
      (error) => error.code === 'FALLBACK_RULES_MALFORMED'
        && error.message.includes('DVA_COS_FALLBACK_RULES')
        && error.message.includes('hostSuffix'),
    );
  });
});

/** Serve full bytes on loopback. */
function serveOk(buffer) {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-length': buffer.length });
    response.end(buffer);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/x.tar.gz` }));
  });
}

/** A source that dies mid-transfer — the ECONNRESET shape of a throttled bulk link. */
function serveDeadMidway() {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-length': 1_000_000 });
    response.write('partial');
    setTimeout(() => response.socket?.destroy(), 20);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/x.tar.gz` }));
  });
}

/** A source that refuses the connection outright. */
function serveDeadRefused() {
  const server = http.createServer(() => {});
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${server.address().port}/x.tar.gz`;
      server.close(() => resolve({ server, url })); // port closed → ECONNREFUSED
    });
  });
}

test('downloads from the fallback source when the primary dies mid-transfer', async () => {
  const payload = Buffer.from('the real component bytes');
  const primary = await serveDeadMidway();
  const fallback = await serveOk(payload);
  const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dva-dl-')), 'component.tar.gz');

  try {
    const result = await download(primary.url, dest, { fallbackUrl: fallback.url });
    assert.equal(result.bytes, payload.length);
    assert.equal(
      createHash('sha256').update(fs.readFileSync(dest)).digest('hex'),
      createHash('sha256').update(payload).digest('hex'),
    );
  } finally {
    primary.server.close();
    fallback.server.close();
    fs.rmSync(path.dirname(dest), { recursive: true, force: true });
  }
});

test('fails loudly when the primary and the fallback both fail', async () => {
  const primary = await serveDeadRefused();
  const fallback = await serveDeadRefused();
  const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dva-dl-')), 'component.tar.gz');

  await assert.rejects(
    () => download(primary.url, dest, { fallbackUrl: fallback.url }),
    (error) => error.code === 'DOWNLOAD_FAILED',
  );
  primary.server.close();
  fallback.server.close();
  fs.rmSync(path.dirname(dest), { recursive: true, force: true });
});

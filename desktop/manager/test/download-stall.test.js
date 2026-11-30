// Stall watchdog tests: the cross-border bulk link does not always fail loudly —
// it freezes mid-body (no FIN, no RST), and a socket idle-timeout does not fire
// on such a half-dead stream, so the download waits forever and the fallback
// channel never gets its turn (2026-11-02, a mac test machine: 957 KB frozen at 0 B/s).
//
// The property under test: a silently stalled transfer is torn down within the
// stall window and the download fails fast (or falls back / retries) instead of
// hanging the resident host.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { download } from '../src/install.js';

const PAYLOAD = Buffer.alloc(200_000, 7);

function tmpDest() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dva-stall-')), 'component.tar.gz');
}

/** Serves `head` bytes, then keeps the socket open forever — the silent stall. */
function serveStall(head = 1024) {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-length': PAYLOAD.length });
    response.write(PAYLOAD.subarray(0, head));
    // deliberately never end() — the socket stays open, the body never completes
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/x.tar.gz` }));
  });
}

function serveOk() {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-length': PAYLOAD.length });
    response.end(PAYLOAD);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/x.tar.gz` }));
  });
}

test('tears down a silently stalled transfer within the stall window', { timeout: 5000 }, async () => {
  const stall = await serveStall();
  const dest = tmpDest();

  await assert.rejects(
    () => download(stall.url, dest, { stallTimeoutMs: 400, attempts: 1 }),
    (error) => error.code === 'DOWNLOAD_STALLED',
  );
  stall.server.close();
  fs.rmSync(path.dirname(dest), { recursive: true, force: true });
});

test('falls back when the primary stalls silently', { timeout: 5000 }, async () => {
  const primary = await serveStall();
  const fallback = await serveOk();
  const dest = tmpDest();

  const result = await download(primary.url, dest, { fallbackUrl: fallback.url, stallTimeoutMs: 400, attempts: 1 });
  assert.equal(result.bytes, PAYLOAD.length);
  assert.equal(
    createHash('sha256').update(fs.readFileSync(dest)).digest('hex'),
    createHash('sha256').update(PAYLOAD).digest('hex'),
  );
  primary.server.close();
  fallback.server.close();
  fs.rmSync(path.dirname(dest), { recursive: true, force: true });
});

test('retries the round and succeeds on a later attempt', { timeout: 5000 }, async () => {
  let hits = 0;
  const server = http.createServer((request, response) => {
    hits += 1;
    if (hits === 1) {
      response.writeHead(200, { 'content-length': PAYLOAD.length });
      response.write(PAYLOAD.subarray(0, 512));
      return; // silent stall on the first hit
    }
    response.writeHead(200, { 'content-length': PAYLOAD.length });
    response.end(PAYLOAD);
  });
  const url = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}/x.tar.gz`));
  });
  const dest = tmpDest();

  const result = await download(url, dest, { stallTimeoutMs: 300, attempts: 2 });
  assert.equal(result.bytes, PAYLOAD.length);
  assert.ok(hits >= 2, `expected a retry, saw ${hits} hit(s)`);
  server.close();
  fs.rmSync(path.dirname(dest), { recursive: true, force: true });
});

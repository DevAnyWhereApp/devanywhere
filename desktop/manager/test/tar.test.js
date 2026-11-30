// Extraction tests. The interesting cases are the hostile ones: an archive is
// attacker-controlled input the moment a mirror is compromised, and the reader's
// guards are the only thing between that input and a user's filesystem.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { extractTarGz } from '../src/tar.js';
import { buildOversizedDeclaration, buildTarGz } from './helpers/tar-builder.js';

function scratch() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dva-tar-'));
}

function writeArchive(dir, buffer, name = 'test.tar.gz') {
  const file = path.join(dir, name);
  fs.writeFileSync(file, buffer);
  return file;
}

test('extracts a regular file with its contents and mode', async () => {
  const dir = scratch();
  const archive = writeArchive(dir, buildTarGz([{ name: 'hello.txt', body: 'hi there', mode: 0o755 }]));
  const dest = path.join(dir, 'out');

  await extractTarGz(archive, dest);

  assert.equal(fs.readFileSync(path.join(dest, 'hello.txt'), 'utf8'), 'hi there');
  if (process.platform !== 'win32') {
    // Windows files have no POSIX mode bits: every file reads 0o666 regardless of
    // what the archive said (measured: 438 !== 493 on the win-x64 runner). The
    // archive's exec bit matters on the platforms where it can mean something.
    assert.equal(fs.statSync(path.join(dest, 'hello.txt')).mode & 0o777, 0o755);
  }
});

test('extracts nested directories', async () => {
  const dir = scratch();
  const archive = writeArchive(
    dir,
    buildTarGz([
      { name: 'a/b/c/deep.txt', body: 'deep' },
      { name: 'a/b/', type: '5' },
    ]),
  );
  const dest = path.join(dir, 'out');

  await extractTarGz(archive, dest);

  assert.equal(fs.readFileSync(path.join(dest, 'a/b/c/deep.txt'), 'utf8'), 'deep');
});

test('skips AppleDouble companions instead of doubling the install', async () => {
  const dir = scratch();
  const archive = writeArchive(
    dir,
    buildTarGz([
      { name: 'real.txt', body: 'real' },
      { name: '._real.txt', body: 'xattr junk' },
      { name: '__MACOSX/real.txt', body: 'more junk' },
    ]),
  );
  const dest = path.join(dir, 'out');

  const result = await extractTarGz(archive, dest);

  assert.equal(result.entries, 1, 'only the real file counts');
  assert.ok(!fs.existsSync(path.join(dest, '._real.txt')));
  assert.ok(!fs.existsSync(path.join(dest, '__MACOSX')));
});

test('REFUSES an entry that escapes the destination', async () => {
  const dir = scratch();
  const archive = writeArchive(dir, buildTarGz([{ name: '../escaped.txt', body: 'pwned' }]));
  const dest = path.join(dir, 'out');

  await assert.rejects(
    () => extractTarGz(archive, dest),
    (error) => error.code === 'ARCHIVE_PATH_ESCAPE',
  );
  assert.ok(!fs.existsSync(path.join(dir, 'escaped.txt')), 'nothing written outside dest');
});

test('REFUSES an absolute path in an entry name', async () => {
  const dir = scratch();
  const archive = writeArchive(dir, buildTarGz([{ name: '/tmp/dva-absolute-escape.txt', body: 'pwned' }]));
  const dest = path.join(dir, 'out');

  await assert.rejects(
    () => extractTarGz(archive, dest),
    (error) => error.code === 'ARCHIVE_PATH_ESCAPE',
  );
  assert.ok(!fs.existsSync('/tmp/dva-absolute-escape.txt'));
});

test('REFUSES a symlink that points outside the destination', async () => {
  const dir = scratch();
  const archive = writeArchive(
    dir,
    buildTarGz([{ name: 'escape-link', type: '2', linkname: '../../../../etc/passwd' }]),  );
  const dest = path.join(dir, 'out');

  await assert.rejects(
    () => extractTarGz(archive, dest),
    (error) => error.code === 'ARCHIVE_LINK_ESCAPE',
  );
});

test('allows a symlink that stays inside the destination', async () => {
  const dir = scratch();
  const archive = writeArchive(
    dir,
    buildTarGz([
      { name: 'target.txt', body: 'target' },
      { name: 'link.txt', type: '2', linkname: 'target.txt' },
    ]),
  );
  const dest = path.join(dir, 'out');

  await extractTarGz(archive, dest);

  const linked = path.join(dest, 'link.txt');
  assert.equal(fs.readFileSync(linked, 'utf8'), 'target', 'symlink resolves, or was copied on Windows');
});

test('allows the npm .bin layout, whose link target climbs with ..', async () => {
  // This shape is why the link check resolves relative to the link's own
  // directory: `../semver/bin/semver.js` from inside `.bin/` lands back inside the
  // tree and is entirely legitimate. Treating it as an escape rejected a real
  // published component — found by running the manager against the live manifest,
  // not by unit test, which is why this case is pinned here.
  const dir = scratch();
  const archive = writeArchive(
    dir,
    buildTarGz([
      // The nesting matters: `..` from `.bin/` must land on the *sibling* package.
      { name: 'node_modules/node-abi/node_modules/semver/bin/semver.js', body: 'console.log(1)', mode: 0o755 },
      { name: 'node_modules/node-abi/node_modules/.bin/semver', type: '2', linkname: '../semver/bin/semver.js' },
    ]),
  );
  const dest = path.join(dir, 'out');

  await extractTarGz(archive, dest);

  const link = path.join(dest, 'node_modules/node-abi/node_modules/.bin/semver');
  const target = path.join(dest, 'node_modules/node-abi/node_modules/semver/bin/semver.js');
  assert.ok(fs.existsSync(target), 'the link target must exist for the link to be meaningful');
  assert.ok(
    fs.existsSync(link),
    'a legitimate deep relative link must not be mistaken for an escape',
  );
});

test('REFUSES a link whose .. climbs past the destination even in a deep tree', async () => {
  const dir = scratch();
  const archive = writeArchive(
    dir,
    buildTarGz([
      { name: 'a/b/c/evil', type: '2', linkname: '../../../../../../../../etc/passwd' },
    ]),
  );
  const dest = path.join(dir, 'out');

  await assert.rejects(
    () => extractTarGz(archive, dest),
    (error) => error.code === 'ARCHIVE_LINK_ESCAPE',
  );
});

test('REFUSES an archive that declares an absurd size', async () => {
  const dir = scratch();
  const archive = writeArchive(dir, buildOversizedDeclaration());
  const dest = path.join(dir, 'out');

  await assert.rejects(
    () => extractTarGz(archive, dest),
    (error) => ['ARCHIVE_TOO_LARGE', 'ARCHIVE_TRUNCATED'].includes(error.code),
    'a declared size is a claim, not a fact — it must not be trusted',
  );
});

test('reports the entry count and byte total it actually wrote', async () => {
  const dir = scratch();
  const archive = writeArchive(dir, buildTarGz([{ name: 'a.txt', body: 'aaaa' }, { name: 'b.txt', body: 'bb' }]));
  const dest = path.join(dir, 'out');

  const result = await extractTarGz(archive, dest);

  assert.equal(result.entries, 2);
  assert.equal(result.bytes, 6, 'reported bytes come from what was written, not from headers');
});

test('recreates the destination rather than merging into it', async () => {
  const dir = scratch();
  const dest = path.join(dir, 'out');
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, 'stale.txt'), 'leftover from a previous install');

  const archive = writeArchive(dir, buildTarGz([{ name: 'fresh.txt', body: 'new' }]));
  await extractTarGz(archive, dest);

  assert.ok(!fs.existsSync(path.join(dest, 'stale.txt')), 'a stale file would shadow the new version');
  assert.ok(fs.existsSync(path.join(dest, 'fresh.txt')));
});

test('requirePackageJson turns a missing manifest into a named failure', async () => {
  const dir = scratch();
  const archive = writeArchive(dir, buildTarGz([{ name: 'index.js', body: 'x' }]));
  const dest = path.join(dir, 'out');

  await assert.rejects(
    () => extractTarGz(archive, dest, { requirePackageJson: true }),
    (error) => error.code === 'ARCHIVE_NOT_A_PACKAGE',
  );
});

test('a truncated archive fails with a named error, not a partial install', async () => {
  const dir = scratch();
  const full = buildTarGz([{ name: 'big.txt', body: 'x'.repeat(4096) }]);
  const truncated = full.subarray(0, Math.floor(full.length * 0.6));
  const archive = writeArchive(dir, truncated, 'truncated.tar.gz');
  const dest = path.join(dir, 'out');

  await assert.rejects(
    () => extractTarGz(archive, dest),
    (error) => ['ARCHIVE_EXTRACT_FAILED', 'ARCHIVE_TRUNCATED'].includes(error.code),
  );
});

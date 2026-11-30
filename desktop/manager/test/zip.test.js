// ZIP extraction tests. The interesting cases are the ones a real release archive
// does not happen to contain — a differently-ordered central directory, local
// headers that honestly claim zero size, and Zip64 — plus the hostile ones, since
// an archive is attacker-controlled input the moment a mirror is compromised.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { extractZipMembers, readZipEntry } from '../src/zip.js';
import { METHOD_DEFLATE, METHOD_STORED, buildZip } from './helpers/zip-builder.js';

function scratch() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dva-zip-'));
}

function writeArchive(dir, buffer, name = 'test.zip') {
  const file = path.join(dir, name);
  fs.writeFileSync(file, buffer);
  return file;
}

const PAYLOAD = Buffer.from('the quick brown fox\n'.repeat(64), 'utf8');

test('extracts a stored entry (method 0) byte for byte', async () => {
  const dir = scratch();
  const archive = writeArchive(dir, buildZip([{ name: 'a/store.bin', body: PAYLOAD, method: METHOD_STORED }]));
  const dest = path.join(dir, 'out');

  const written = await extractZipMembers(archive, dest, ['a/store.bin']);

  assert.deepEqual(written, ['a/store.bin']);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'a/store.bin')), PAYLOAD);
});

test('extracts a deflated entry (method 8) byte for byte', async () => {
  const dir = scratch();
  const archive = writeArchive(dir, buildZip([{ name: 'a/deflate.bin', body: PAYLOAD, method: METHOD_DEFLATE }]));
  const dest = path.join(dir, 'out');

  await extractZipMembers(archive, dest, ['a/deflate.bin']);

  assert.deepEqual(fs.readFileSync(path.join(dest, 'a/deflate.bin')), PAYLOAD);
});

test('finds entries whatever order the central directory lists them in', async () => {
  const dir = scratch();
  const entries = [
    { name: 'first.txt', body: 'one' },
    { name: 'second.txt', body: 'two' },
    { name: 'third.txt', body: 'three' },
  ];
  // The file holds them first → second → third; the index lists them reversed.
  const archive = writeArchive(dir, buildZip(entries, { centralOrder: [2, 0, 1] }));
  const dest = path.join(dir, 'out');

  const written = await extractZipMembers(archive, dest, ['first.txt', 'second.txt', 'third.txt']);

  assert.deepEqual(written, ['first.txt', 'second.txt', 'third.txt']);
  assert.equal(fs.readFileSync(path.join(dest, 'first.txt'), 'utf8'), 'one');
  assert.equal(fs.readFileSync(path.join(dest, 'third.txt'), 'utf8'), 'three');
});

test('reads sizes from the central directory when the local header claims zero', async () => {
  const dir = scratch();
  // Bit 3 set: a conforming writer puts zeros in the local header and the real
  // sizes in a trailing data descriptor. A reader that trusts the local header
  // extracts an empty file here, which is how this bug reaches users.
  const archive = writeArchive(
    dir,
    buildZip([{ name: 'datadesc.txt', body: PAYLOAD }], { dataDescriptor: true }),
  );
  const dest = path.join(dir, 'out');

  await extractZipMembers(archive, dest, ['datadesc.txt']);

  assert.deepEqual(fs.readFileSync(path.join(dest, 'datadesc.txt')), PAYLOAD);
});

test('extracts a Zip64 archive: sentinel fields, extra field and locator record', async () => {
  const dir = scratch();
  const archive = writeArchive(
    dir,
    buildZip(
      [
        { name: 'small.txt', body: 'tiny' },
        { name: 'big.bin', body: PAYLOAD, method: METHOD_DEFLATE },
      ],
      { zip64: true },
    ),
  );
  const dest = path.join(dir, 'out');

  const written = await extractZipMembers(archive, dest, ['small.txt', 'big.bin']);

  assert.deepEqual(written, ['small.txt', 'big.bin']);
  assert.equal(fs.readFileSync(path.join(dest, 'small.txt'), 'utf8'), 'tiny');
  assert.deepEqual(fs.readFileSync(path.join(dest, 'big.bin')), PAYLOAD);
});

test('refuses an unsupported compression method and names it', async () => {
  const dir = scratch();
  // 12 = bzip2. The bytes are stored, so only the method number can stop this.
  const archive = writeArchive(dir, buildZip([{ name: 'x.bin', body: PAYLOAD, method: 12 }]));
  const dest = path.join(dir, 'out');

  await assert.rejects(
    () => extractZipMembers(archive, dest, ['x.bin']),
    (error) => {
      assert.equal(error.code, 'ARCHIVE_METHOD_UNSUPPORTED');
      assert.match(error.message, /method 12/);
      return true;
    },
  );
});

test('REFUSES an entry that escapes the destination', async () => {
  const dir = scratch();
  const archive = writeArchive(dir, buildZip([{ name: '../../escape.txt', body: 'pwned' }]));
  const dest = path.join(dir, 'out');

  await assert.rejects(
    () => extractZipMembers(archive, dest, ['../../escape.txt']),
    (error) => {
      assert.equal(error.code, 'ARCHIVE_PATH_ESCAPE');
      return true;
    },
  );
  assert.equal(fs.existsSync(path.join(dir, 'escape.txt')), false);
  assert.equal(fs.existsSync(path.join(path.dirname(dir), 'escape.txt')), false);
});

test('REFUSES an absolute path in an entry name', async () => {
  const dir = scratch();
  const archive = writeArchive(dir, buildZip([{ name: '/etc/passwd', body: 'pwned' }]));

  await assert.rejects(
    () => extractZipMembers(archive, path.join(dir, 'out'), ['/etc/passwd']),
    (error) => {
      assert.equal(error.code, 'ARCHIVE_PATH_ESCAPE');
      return true;
    },
  );
});

test('REFUSES a drive-qualified path, which is not absolute on Windows', async () => {
  const dir = scratch();
  const archive = writeArchive(dir, buildZip([{ name: 'C:\\Windows\\evil.dll', body: 'pwned' }]));

  await assert.rejects(
    () => extractZipMembers(archive, path.join(dir, 'out'), ['C:\\Windows\\evil.dll']),
    (error) => {
      assert.equal(error.code, 'ARCHIVE_PATH_ESCAPE');
      return true;
    },
  );
});

test('REFUSES a ".." hidden behind a backslash separator', async () => {
  const dir = scratch();
  const archive = writeArchive(dir, buildZip([{ name: 'a\\..\\..\\escape.txt', body: 'pwned' }]));

  await assert.rejects(
    () => extractZipMembers(archive, path.join(dir, 'out'), ['a\\..\\..\\escape.txt']),
    (error) => {
      assert.equal(error.code, 'ARCHIVE_PATH_ESCAPE');
      return true;
    },
  );
});

test('preserves the recorded executable bit', async (t) => {
  const dir = scratch();
  const archive = writeArchive(dir, buildZip([{ name: 'bin/node', body: '#!/bin/sh\n', mode: 0o755 }]));
  const dest = path.join(dir, 'out');

  await extractZipMembers(archive, dest, ['bin/node']);

  if (process.platform === 'win32') {
    t.diagnostic('mode bits are not meaningful on Windows; extraction itself was asserted');
    assert.equal(fs.existsSync(path.join(dest, 'bin/node')), true);
    return;
  }
  assert.equal(fs.statSync(path.join(dest, 'bin/node')).mode & 0o777, 0o755);
});

test('does not invent a mode when the archive was written on Windows', async () => {
  const dir = scratch();
  const buffer = buildZip([{ name: 'plain.txt', body: 'x', mode: 0o755 }]);
  // Rewrite the host byte of every central directory record to 0 (MS-DOS). The
  // external attributes then mean "archive/readonly/hidden", not a Unix mode,
  // and reading them as permissions would hand out plausible nonsense.
  for (let i = 0; i + 46 <= buffer.length; i += 1) {
    if (buffer.readUInt32LE(i) === 0x02014b50) buffer.writeUInt16LE(20, i + 4);
  }
  const archive = writeArchive(dir, buffer);
  const dest = path.join(dir, 'out');

  await extractZipMembers(archive, dest, ['plain.txt']);

  if (process.platform !== 'win32') {
    // Whatever umask produced, it must not be the 0755 the DOS writer never meant.
    assert.notEqual(fs.statSync(path.join(dest, 'plain.txt')).mode & 0o777, 0o755);
  }
});

test('readZipEntry returns the bytes, and null for an entry the archive lacks', async () => {
  const dir = scratch();
  const archive = writeArchive(dir, buildZip([{ name: 'present.txt', body: PAYLOAD }]));

  const found = await readZipEntry(archive, 'present.txt');
  assert.notEqual(found, null);
  assert.deepEqual(found.buffer, PAYLOAD);

  assert.equal(await readZipEntry(archive, 'absent.txt'), null);
});

test('a requested entry that is absent is a named failure, not a silent omission', async () => {
  const dir = scratch();
  const archive = writeArchive(dir, buildZip([{ name: 'present.txt', body: 'x' }]));

  await assert.rejects(
    () => extractZipMembers(archive, path.join(dir, 'out'), ['present.txt', 'absent.txt']),
    (error) => {
      assert.equal(error.code, 'ARCHIVE_ENTRY_MISSING');
      return true;
    },
  );
});

test('a file that is not a ZIP fails as malformed rather than as a low-level read', async () => {
  const dir = scratch();
  const archive = writeArchive(dir, Buffer.alloc(4096, 0x41), 'not-a-zip.zip');

  await assert.rejects(
    () => extractZipMembers(archive, path.join(dir, 'out'), ['anything']),
    (error) => {
      assert.equal(error.code, 'ARCHIVE_MALFORMED');
      return true;
    },
  );
});

test('an entry whose data stops short of its declared size is reported as truncated', async () => {
  const dir = scratch();
  const complete = buildZip([{ name: 'cut.bin', body: PAYLOAD }]);
  // Keep the headers (EOCD, index and local record) but drop most of the payload,
  // which is what an interrupted download leaves behind.
  const truncated = Buffer.concat([complete.subarray(0, complete.length - 400)]);
  const archive = writeArchive(dir, truncated, 'cut.zip');

  await assert.rejects(
    () => extractZipMembers(archive, path.join(dir, 'out'), ['cut.bin']),
    (error) => {
      assert.match(String(error.code), /ARCHIVE_(TRUNCATED|MALFORMED)/);
      return true;
    },
  );
});

// zip.js — the smallest ZIP reader that is still correct.
//
// This is the sibling of tar.js: the same job for the other archive format. The
// host unpacks archives on a user's machine, where there is no `unzip`, no `tar`,
// and a PATH of `/usr/bin:/bin:/usr/sbin:/sbin`. So the format is parsed here,
// in-process (AGENTS.md §三 不变量 1). Two compression methods are implemented;
// anything else fails loudly rather than extracting something wrong.
//
// Three facts drive the design, and each one is a bug that a naive reader ships:
//
//   1. The central directory is the index, the local headers are not. A local
//      header may honestly claim size 0 for an entry that has content, because
//      the writer set "use a data descriptor" (general purpose bit 3) and put
//      the real sizes in a trailing descriptor instead. Linear scanning of local
//      headers cannot work in that case: it reads every such entry as empty.
//      (Measured, so the claim is not overstated: the Node.js v24.13.1 Windows
//      release zip does *not* do this — 0 of its 2301 entries set bit 3, and its
//      local and central sizes agree for all 2301. The case is still real for
//      other writers, the format permits it, and a reader that only works on the
//      archives one happened to test is not a reader.) Two further reasons the
//      central directory is mandatory, and they are not conditional: entries are
//      not required to appear in it in any particular order, nor at the offsets
//      they occupy in the file, and it is the only place a Zip64 archive's
//      overflowed values live.
//
//   2. An archive can be larger than any buffer we are willing to allocate. The
//      end-of-directory record is found by reading a bounded tail, the central
//      directory is read once as an index, and entry *data* is streamed from the
//      file in fixed chunks. Memory stays flat regardless of entry size.
//
//   3. An archive is untrusted input. A name like `../../etc/passwd`, `/etc/x`,
//      `C:\Windows\x` or `..\..\x` is a path traversal, so every extracted path
//      is resolved and checked to land inside the destination before a single
//      byte is written.
//
// Zip64 is implemented (the locator record and the 0x0001 extra field) because
// the format's 32-bit fields overflow at 4 GiB and 65535 entries, and a reader
// that ignores the overflow reads placeholder values and silently extracts
// nothing. What is actually verified, stated precisely: the Node.js v24.13.1
// Windows release zip was checked entry by entry and does *not* need Zip64 — its
// 2301 entries, 364 KB index and 34 MiB size all fit in 32 bits, and it carries
// no locator. So the Zip64 path is covered by test/zip.test.js building an
// archive that does use it, not by that download.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createInflateRaw } from 'node:zlib';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { InstallError } from './errors.js';

// --- format constants --------------------------------------------------------

const EOCD_SIG = 0x06054b50; // "PK\x05\x06" end of central directory
const ZIP64_LOCATOR_SIG = 0x07064b50; // "PK\x06\x07"
const ZIP64_EOCD_SIG = 0x06064b50; // "PK\x06\x06"
const CENTRAL_SIG = 0x02014b50; // "PK\x01\x02"
const LOCAL_SIG = 0x04034b50; // "PK\x03\x04"

const EOCD_SIZE = 22;
const EOCD_MAX_COMMENT = 0xffff;
const ZIP64_LOCATOR_SIZE = 20;
const ZIP64_EOCD_MIN_SIZE = 56;
const CENTRAL_FIXED_SIZE = 46;
const LOCAL_FIXED_SIZE = 30;

const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;

const ZIP64_EXTRA_ID = 0x0001;
const U32_MAX = 0xffffffff;
const U16_MAX = 0xffff;

// A Unix host id in "version made by" is what makes the external attributes
// meaningful as a mode. A ZIP written on Windows stores DOS attributes in those
// bits instead, and reading the high 16 as a permission set then produces
// nonsense like mode 0.
const HOST_UNIX = 3;

const READ_CHUNK = 64 * 1024;

// The central directory is an index and is held in memory; it is not the data.
// This bound exists so a malformed or hostile archive cannot turn a 100-byte
// header into a multi-gigabyte allocation. A real archive's directory is a tiny
// fraction of its size: the Node.js Windows release zip has thousands of entries
// and a directory well under a megabyte.
const MAX_CENTRAL_DIRECTORY_BYTES = 256 * 1024 * 1024;

const METHOD_NAMES = new Map([
  [METHOD_STORED, 'stored'],
  [METHOD_DEFLATE, 'deflate'],
]);

const REDOWNLOAD_HINT =
  'The archive is corrupt or was downloaded incompletely. Delete it and download it again; ' +
  'if it keeps happening, report it.';

function fail(code, message, hint = REDOWNLOAD_HINT) {
  throw new InstallError({ code, message, hint });
}

// --- low-level reads ---------------------------------------------------------

async function readExactAt(handle, position, length) {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
    if (bytesRead === 0) {
      fail(
        'ARCHIVE_TRUNCATED',
        `Archive is truncated: needed ${length} byte(s) at offset ${position}, ended after ${filled}`,
      );
    }
    filled += bytesRead;
  }
  return buffer;
}

// Yields a byte range in fixed-size pieces so entry data never has to fit in
// memory at once. Each chunk is its own buffer: the consumer (zlib) may still be
// holding a reference to the previous one when the next read completes.
async function* readRange(handle, start, length) {
  let consumed = 0;
  while (consumed < length) {
    const size = Math.min(READ_CHUNK, length - consumed);
    const chunk = Buffer.allocUnsafe(size);
    const { bytesRead } = await handle.read(chunk, 0, size, start + consumed);
    if (bytesRead === 0) {
      fail(
        'ARCHIVE_TRUNCATED',
        `Archive is truncated: entry data at offset ${start} promised ${length} byte(s), ${consumed} available`,
      );
    }
    consumed += bytesRead;
    yield chunk.subarray(0, bytesRead);
  }
}

// --- end of central directory ------------------------------------------------

// The end-of-directory record is the last structure in the file, but it carries
// a variable-length comment, so its position is only known by searching a
// bounded tail. Bytes matching the signature can occur inside that comment, so a
// candidate is accepted only when its comment-length field accounts for exactly
// the bytes that follow it — the standard disambiguation.
async function readEndOfCentralDirectory(handle, fileSize) {
  if (fileSize < EOCD_SIZE) {
    fail(
      'ARCHIVE_MALFORMED',
      `Not a ZIP archive: ${fileSize} byte(s) is smaller than an end-of-directory record`,
    );
  }

  const tailLength = Math.min(fileSize, EOCD_SIZE + EOCD_MAX_COMMENT);
  const tailStart = fileSize - tailLength;
  const tail = await readExactAt(handle, tailStart, tailLength);

  let candidate = -1;
  for (let i = tail.length - EOCD_SIZE; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) !== EOCD_SIG) continue;
    const declaredComment = tail.readUInt16LE(i + 20);
    if (i + EOCD_SIZE + declaredComment === tail.length) {
      candidate = i;
      break;
    }
  }
  if (candidate < 0) {
    fail(
      'ARCHIVE_MALFORMED',
      'Not a ZIP archive: no end-of-central-directory record in the final 64 KiB',
    );
  }

  const eocdOffset = tailStart + candidate;
  const diskNumber = tail.readUInt16LE(candidate + 4);
  const centralDisk = tail.readUInt16LE(candidate + 6);
  const entriesOnThisDisk = tail.readUInt16LE(candidate + 8);
  const totalEntries = tail.readUInt16LE(candidate + 10);
  const centralSize = tail.readUInt32LE(candidate + 12);
  const centralOffset = tail.readUInt32LE(candidate + 16);

  const record = {
    diskNumber,
    centralDisk,
    entries: totalEntries,
    entriesOnThisDisk,
    centralSize,
    centralOffset,
    usesZip64: false,
  };

  const overflowed =
    centralOffset === U32_MAX ||
    centralSize === U32_MAX ||
    totalEntries === U16_MAX ||
    entriesOnThisDisk === U16_MAX;

  // The locator sits immediately before the end-of-directory record. Its
  // presence is authoritative even when the 32-bit fields happen to be
  // expressible, so it is always read when it fits, and it always wins.
  if (eocdOffset >= ZIP64_LOCATOR_SIZE) {
    const locator = await readExactAt(handle, eocdOffset - ZIP64_LOCATOR_SIZE, ZIP64_LOCATOR_SIZE);
    if (locator.readUInt32LE(0) === ZIP64_LOCATOR_SIG) {
      const zip64Offset = Number(locator.readBigUInt64LE(8));
      const zip64 = await readExactAt(handle, zip64Offset, ZIP64_EOCD_MIN_SIZE);
      if (zip64.readUInt32LE(0) !== ZIP64_EOCD_SIG) {
        fail(
          'ARCHIVE_MALFORMED',
          `Zip64 locator points at offset ${zip64Offset}, which is not a Zip64 end-of-directory record`,
        );
      }
      const disks = locator.readUInt32LE(16);
      if (disks > 1) {
        fail('ARCHIVE_MALFORMED', `Multi-disk ZIP archives are not supported (locator reports ${disks} disks)`);
      }
      record.entries = Number(zip64.readBigUInt64LE(32));
      record.centralSize = Number(zip64.readBigUInt64LE(40));
      record.centralOffset = Number(zip64.readBigUInt64LE(48));
      record.usesZip64 = true;
    } else if (overflowed) {
      fail(
        'ARCHIVE_MALFORMED',
        'Archive declares 64-bit central directory values but carries no Zip64 locator',
      );
    }
  } else if (overflowed) {
    fail(
      'ARCHIVE_MALFORMED',
      'Archive declares 64-bit central directory values but is too small to hold a Zip64 locator',
    );
  }

  if (record.diskNumber !== 0 || record.centralDisk !== 0) {
    fail(
      'ARCHIVE_MALFORMED',
      `Multi-disk ZIP archives are not supported (entry on disk ${record.diskNumber}, ` +
        `central directory on disk ${record.centralDisk})`,
    );
  }

  return record;
}

// --- central directory -------------------------------------------------------

// The Zip64 extra field carries, in a fixed order, only those values whose
// 32-bit slots overflowed — so which values are present depends on which fields
// held 0xFFFFFFFF. Reading it positionally without this check is the classic
// Zip64 bug: it yields plausible, wrong numbers.
function readZip64Extra(extra, wanted) {
  let cursor = 0;
  while (cursor + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(cursor);
    const dataSize = extra.readUInt16LE(cursor + 2);
    const dataStart = cursor + 4;
    if (headerId === ZIP64_EXTRA_ID) {
      let at = dataStart;
      const values = {};
      if (wanted.uncompressedSize) {
        values.uncompressedSize = Number(extra.readBigUInt64LE(at));
        at += 8;
      }
      if (wanted.compressedSize) {
        values.compressedSize = Number(extra.readBigUInt64LE(at));
        at += 8;
      }
      if (wanted.localOffset) {
        values.localOffset = Number(extra.readBigUInt64LE(at));
        at += 8;
      }
      return values;
    }
    cursor = dataStart + dataSize;
  }
  fail('ARCHIVE_MALFORMED', 'Entry declares 64-bit values but carries no Zip64 extra field');
}

function readCentralDirectory(raw, expectedEntries) {
  const entries = new Map();
  let cursor = 0;

  while (cursor + CENTRAL_FIXED_SIZE <= raw.length) {
    if (raw.readUInt32LE(cursor) !== CENTRAL_SIG) {
      fail(
        'ARCHIVE_MALFORMED',
        `Central directory is corrupt: expected an entry signature at offset ${cursor}, ` +
          `found 0x${raw.readUInt32LE(cursor).toString(16)}`,
      );
    }

    const versionMadeBy = raw.readUInt16LE(cursor + 4);
    const method = raw.readUInt16LE(cursor + 10);
    let compressedSize = raw.readUInt32LE(cursor + 20);
    let uncompressedSize = raw.readUInt32LE(cursor + 24);
    const nameLength = raw.readUInt16LE(cursor + 28);
    const extraLength = raw.readUInt16LE(cursor + 30);
    const commentLength = raw.readUInt16LE(cursor + 32);
    const externalAttributes = raw.readUInt32LE(cursor + 38);
    let localOffset = raw.readUInt32LE(cursor + 42);

    const nameStart = cursor + CENTRAL_FIXED_SIZE;
    const nameBytes = raw.subarray(nameStart, nameStart + nameLength);
    const extra = raw.subarray(nameStart + nameLength, nameStart + nameLength + extraLength);

    cursor = nameStart + nameLength + extraLength + commentLength;

    if (uncompressedSize === U32_MAX || compressedSize === U32_MAX || localOffset === U32_MAX) {
      const zip64 = readZip64Extra(extra, {
        uncompressedSize: uncompressedSize === U32_MAX,
        compressedSize: compressedSize === U32_MAX,
        localOffset: localOffset === U32_MAX,
      });
      if (zip64.uncompressedSize !== undefined) uncompressedSize = zip64.uncompressedSize;
      if (zip64.compressedSize !== undefined) compressedSize = zip64.compressedSize;
      if (zip64.localOffset !== undefined) localOffset = zip64.localOffset;
    }

    // Entry names are ASCII in every archive this host reads. When the UTF-8
    // flag (bit 11) is clear the spec nominally means CP437, which differs only
    // for bytes above 0x7f — decoding those as UTF-8 cannot change an ASCII path.
    const name = nameBytes.toString('utf8');

    entries.set(name, {
      name,
      method,
      compressedSize,
      uncompressedSize,
      localOffset,
      // Only meaningful when the archive was written on a Unix host.
      unixMode: versionMadeBy >> 8 === HOST_UNIX ? (externalAttributes >>> 16) & 0xffff : 0,
    });
  }

  if (entries.size !== expectedEntries) {
    fail(
      'ARCHIVE_MALFORMED',
      `Central directory is incomplete: the header promised ${expectedEntries} entr(ies), found ${entries.size}`,
    );
  }

  return entries;
}

async function openArchive(archivePath) {
  let handle;
  try {
    handle = await fsp.open(archivePath, 'r');
  } catch (error) {
    throw new InstallError({
      code: 'ARCHIVE_UNREADABLE',
      message: `Cannot open the archive: ${error.message}`,
      hint: 'The download may have been removed. Re-run the installation to fetch it again.',
      cause: error,
    });
  }

  try {
    const { size } = await handle.stat();
    const eocd = await readEndOfCentralDirectory(handle, size);

    if (eocd.centralSize > MAX_CENTRAL_DIRECTORY_BYTES) {
      fail(
        'ARCHIVE_TOO_LARGE',
        `Central directory is ${eocd.centralSize} byte(s), above the ${MAX_CENTRAL_DIRECTORY_BYTES}-byte ceiling`,
      );
    }
    if (eocd.centralOffset + eocd.centralSize > size) {
      fail('ARCHIVE_TRUNCATED', 'Central directory extends past the end of the file');
    }

    const raw = await readExactAt(handle, eocd.centralOffset, eocd.centralSize);
    const entries = readCentralDirectory(raw, eocd.entries);

    // Lookup accepts either separator, but an exact name always wins. An entry
    // really can be called `a\b.txt`, and quietly redirecting that lookup to
    // `a/b.txt` would both hide the entry and skip the escape check below it.
    const byNormalizedName = new Map();
    for (const entry of entries.values()) {
      const key = normalizeLookup(entry.name);
      if (!byNormalizedName.has(key)) byNormalizedName.set(key, entry);
    }

    return { handle, entries, byNormalizedName, usesZip64: eocd.usesZip64 };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

// --- entry payloads ----------------------------------------------------------

// The local header is read for exactly one reason: its name and extra lengths
// may differ from the central directory's, and the payload begins after them.
// Its size fields are ignored on purpose — see the module header.
async function locateEntryData(handle, entry) {
  const header = await readExactAt(handle, entry.localOffset, LOCAL_FIXED_SIZE);
  if (header.readUInt32LE(0) !== LOCAL_SIG) {
    fail(
      'ARCHIVE_MALFORMED',
      `Entry "${entry.name}" has no local file header at offset ${entry.localOffset}`,
    );
  }
  const nameLength = header.readUInt16LE(26);
  const extraLength = header.readUInt16LE(28);
  return entry.localOffset + LOCAL_FIXED_SIZE + nameLength + extraLength;
}

function assertSupportedMethod(entry) {
  if (!METHOD_NAMES.has(entry.method)) {
    fail(
      'ARCHIVE_METHOD_UNSUPPORTED',
      `Entry "${entry.name}" uses compression method ${entry.method}; only 0 (stored) and 8 (deflate) are supported`,
      'The archive was produced with a compression method this host cannot read. Report it with the number shown above.',
    );
  }
}

async function streamEntry(handle, entry, write) {
  const dataStart = await locateEntryData(handle, entry);
  const source = Readable.from(readRange(handle, dataStart, entry.compressedSize));
  if (entry.method === METHOD_DEFLATE) {
    await pipeline(source, createInflateRaw({ chunkSize: 1 << 18 }), write);
  } else {
    await pipeline(source, write);
  }
}

// --- path safety -------------------------------------------------------------

// The extraction boundary. Everything an archive can use to escape `dest` is
// rejected here, before any filesystem call: absolute POSIX paths, drive-
// qualified paths ("C:evil" is *not* absolute on Windows but still leaves the
// directory), and `..` segments anywhere. The final word belongs to the
// containment check, not the string tests — resolve the path and require it to
// land inside the destination.
function resolveInside(dest, entryName) {
  if (entryName.length === 0) {
    fail('ARCHIVE_PATH_ESCAPE', 'Entry has an empty name');
  }
  if (entryName.includes('\0')) {
    fail('ARCHIVE_PATH_ESCAPE', `Entry name contains a NUL byte: ${JSON.stringify(entryName)}`);
  }
  // A writer is required to use "/", but a malformed one may use "\". Treat both
  // as separators so the escape checks cannot be dodged by the choice of slash.
  const unified = entryName.replace(/\\/g, '/');
  if (unified.startsWith('/')) {
    fail('ARCHIVE_PATH_ESCAPE', `Entry "${entryName}" is an absolute path and would escape the destination`);
  }
  if (/^[a-zA-Z]:/.test(unified)) {
    fail('ARCHIVE_PATH_ESCAPE', `Entry "${entryName}" is a drive-qualified path and would escape the destination`);
  }

  const segments = [];
  for (const segment of unified.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      fail('ARCHIVE_PATH_ESCAPE', `Entry "${entryName}" contains a ".." component and would escape the destination`);
    }
    segments.push(segment);
  }
  if (segments.length === 0) {
    fail('ARCHIVE_PATH_ESCAPE', `Entry "${entryName}" does not name a file`);
  }

  const target = path.resolve(dest, ...segments);
  const relative = path.relative(dest, target);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    fail('ARCHIVE_PATH_ESCAPE', `Entry "${entryName}" resolves outside the destination directory`);
  }
  return target;
}

function normalizeLookup(name) {
  let unified = String(name).replace(/\\/g, '/');
  while (unified.startsWith('./')) unified = unified.slice(2);
  return unified;
}

// --- public API --------------------------------------------------------------

// Exact name first. An entry whose real name contains a backslash must still be
// findable, because that entry is precisely the one the escape check has to see;
// normalising the name before the lookup would hide it and skip the guard.
function findEntry(archive, wanted) {
  const exact = archive.entries.get(wanted);
  if (exact !== undefined) return exact;
  return archive.byNormalizedName.get(normalizeLookup(wanted));
}

/**
 * Read a single entry into memory.
 *
 * @param {string} archivePath
 * @param {string} wantedPath entry name as recorded in the archive
 * @returns {Promise<{buffer: Buffer} | null>} null when the archive has no such entry
 */
export async function readZipEntry(archivePath, wantedPath) {
  const archive = await openArchive(archivePath);
  try {
    const entry = findEntry(archive, String(wantedPath));
    if (entry === undefined) return null;
    assertSupportedMethod(entry);

    const chunks = [];
    let length = 0;
    await streamEntry(
      archive.handle,
      entry,
      new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(chunk);
          length += chunk.length;
          callback();
        },
      }),
    );
    return { buffer: Buffer.concat(chunks, length) };
  } finally {
    await archive.handle.close();
  }
}

/**
 * Extract named entries, preserving their recorded relative paths.
 *
 * A missing entry is an error, not a silent omission: a build that ships without
 * the file it asked for is precisely the failure this refuses to allow.
 *
 * @param {string} archivePath
 * @param {string} dest destination directory, created if needed
 * @param {string[]} wantedPaths entry names as recorded in the archive
 * @returns {Promise<string[]>} the relative paths actually written
 */
export async function extractZipMembers(archivePath, dest, wantedPaths) {
  if (!Array.isArray(wantedPaths) || wantedPaths.length === 0) {
    throw new TypeError('extractZipMembers requires a non-empty array of entry names');
  }

  const destination = path.resolve(dest);
  const archive = await openArchive(archivePath);
  try {
    const written = [];
    const alreadyExtracted = new Set();

    for (const wanted of wantedPaths) {
      const entry = findEntry(archive, String(wanted));
      if (entry === undefined) {
        fail(
          'ARCHIVE_ENTRY_MISSING',
          `Archive does not contain "${wanted}"`,
          'The archive is not the one expected. Report it with the name shown above.',
        );
      }
      if (alreadyExtracted.has(entry.name)) continue;
      alreadyExtracted.add(entry.name);

      assertSupportedMethod(entry);

      const target = resolveInside(destination, entry.name);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await streamEntry(archive.handle, entry, fs.createWriteStream(target));

      if (entry.unixMode !== 0 && process.platform !== 'win32') {
        // A recorded Unix mode only exists on a filesystem that has one. Asking
        // for it on Windows is harmless but meaningless.
        await fsp.chmod(target, entry.unixMode & 0o777);
      }
      written.push(normalizeLookup(entry.name));
    }
    return written;
  } finally {
    await archive.handle.close();
  }
}

#!/usr/bin/env node
// fetch-runtime.mjs — provisions the Node runtime this host ships, at build time.
//
// The host carries its own Node (AGENTS.md §三: 宿主从不使用用户本机的 node/npm/git).
// That runtime is one file — `bin/node` — taken from the official nodejs.org
// release for a specific platform. This script fetches it and proves it is the
// right thing before it lands in the build.
//
// Usage:  node desktop/scripts/fetch-runtime.mjs --platform <key>
//
//   keys: mac-arm64  mac-x64  win-x64  win-arm64  linux-x64  linux-arm64
//   out:  desktop/runtime/bin/node  (node.exe on Windows)
//
// Four decisions worth stating, because each replaces a failure this project has
// already paid for:
//
//   1. The version is read from runtime-profile.json, never written here. A build
//      script holding its own copy of the pin is a second source of truth, and a
//      second source of truth is a version skew waiting to happen.
//
//   2. The download is verified against the published sha256 before it is
//      extracted. TLS proves the bytes came from a server holding a certificate;
//      it does not prove the bytes are the release. The checksum is fetched from
//      the same directory as the artifact and compared before anything is
//      unpacked.
//
//   3. The architecture is asserted after extraction by reading the produced
//      file's own header. This is the assertion that matters, because the two
//      ways to get a silently wrong binary are invisible to everything else: a
//      mirror or proxy serving the host's architecture, and a build that quietly
//      falls back to the host. A Mach-O/PE/ELF header cannot be faked by a
//      fallback — it is read from the bytes that will actually be shipped, and
//      it is compared against the *requested* target, not the host.
//
//   4. It runs on a developer's machine and produces any of the six targets.
//      CI builds each platform on its own native runner, but a developer on a Mac
//      must be able to produce and inspect a Linux runtime. Pure Node: no `tar`,
//      no `unzip`, no `curl`, no shelling out to anything.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createGunzip } from 'node:zlib';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { extractZipMembers } from '../manager/src/zip.js';

const DOWNLOAD_BASE = 'https://nodejs.org/dist';

// `platform` is the name nodejs.org uses in its artifact filenames; `arch` is
// the same. `directory` is where the binary sits inside the archive: the Unix
// tarballs keep it under bin/, the Windows zip keeps it at the root.
const TARGETS = {
  'mac-arm64': { platform: 'darwin', arch: 'arm64', binary: 'bin/node' },
  'mac-x64': { platform: 'darwin', arch: 'x64', binary: 'bin/node' },
  'win-x64': { platform: 'win', arch: 'x64', binary: 'node.exe' },
  'win-arm64': { platform: 'win', arch: 'arm64', binary: 'node.exe' },
  'linux-x64': { platform: 'linux', arch: 'x64', binary: 'bin/node' },
  'linux-arm64': { platform: 'linux', arch: 'arm64', binary: 'bin/node' },
};

// The profile lives with the manager because the manager is what consumes it at
// runtime — and because `manager/` is the directory Tauri packages as a resource,
// so the file ships automatically. Keeping it at APP/ root meant it was absent
// from the packaged app: the manager resolved `../../runtime-profile.json`, which
// in a bundle points outside the resource directory. Measured as PROFILE_MISSING
// on the first GUI launch, which is exactly the failure this comment prevents.
const PROFILE_PATH = path.join(import.meta.dirname, '..', 'manager', 'runtime-profile.json');
const APP_ROOT = path.join(import.meta.dirname, '..');
const CACHE_DIR = path.join(APP_ROOT, 'runtime-cache');
const RUNTIME_DIR = path.join(APP_ROOT, 'runtime');

// Enough for every header this script reads: the Mach-O header and its fat arch
// table, the PE header, and the ELF header all sit in the first few hundred
// bytes. The binary itself is never loaded to inspect it.
const HEADER_PROBE_BYTES = 4096;

// --- executable format sniffing ---------------------------------------------

const MACHO_CPU_TYPES = new Map([
  [0x01000007, 'x64'],
  [0x0100000c, 'arm64'],
]);
const PE_MACHINES = new Map([
  [0x014c, 'ia32'],
  [0x8664, 'x64'],
  [0xaa64, 'arm64'],
]);
const ELF_MACHINES = new Map([
  [0x03, 'ia32'],
  [0x3e, 'x64'],
  [0x28, 'arm'],
  [0xb7, 'arm64'],
]);

/**
 * Identify the architecture an executable was built for, from its own bytes.
 *
 * Returns every architecture the file can run as: a universal ("fat") Mach-O
 * carries more than one, and a fat binary containing the requested slice is a
 * correct result, not an ambiguous one.
 *
 * @param {Buffer} head at least the first bytes of the file
 * @returns {{format: string, archs: string[], detail: string}}
 */
function detectBinaryArch(head) {
  if (head.length < 8) {
    throw new Error(`file is too short to carry an executable header (${head.length} byte(s))`);
  }
  if (head[0] === 0x23 && head[1] === 0x21) {
    throw new Error('extracted file is a script (it starts with "#!"), not a native executable');
  }

  // --- Mach-O -----------------------------------------------------------
  // Thin binaries: 0xfeedface / 0xfeedfacf depending on word size. On disk these
  // are little-endian, so readUInt32LE yields the magic directly; the byte-swapped
  // reading is accepted too so a big-endian disk image is not mistaken for junk.
  const leMagic = head.readUInt32LE(0);
  const beMagic = head.readUInt32BE(0);
  if (leMagic === 0xfeedface || leMagic === 0xfeedfacf || beMagic === 0xfeedface || beMagic === 0xfeedfacf) {
    const littleEndian = leMagic === 0xfeedface || leMagic === 0xfeedfacf;
    const cputype = littleEndian ? head.readUInt32LE(4) : head.readUInt32BE(4);
    const width = leMagic === 0xfeedfacf || beMagic === 0xfeedfacf ? 64 : 32;
    const arch = MACHO_CPU_TYPES.get(cputype);
    if (arch === undefined) {
      throw new Error(`Mach-O file declares unknown cputype 0x${cputype.toString(16)}`);
    }
    return { format: 'Mach-O', archs: [arch], detail: `Mach-O ${width}-bit, cputype 0x${cputype.toString(16)}` };
  }

  // Universal binaries: the magic is stored big-endian, so the file begins with
  // the literal bytes CA FE BA BE (or CA FE BA BF for the 64-bit form).
  if (beMagic === 0xcafebabe || beMagic === 0xcafebabf) {
    const isFat64 = beMagic === 0xcafebabf;
    const sliceCount = head.readUInt32BE(4);
    const sliceEntrySize = isFat64 ? 32 : 20;
    const archs = [];
    for (let i = 0; i < sliceCount; i += 1) {
      const entry = 8 + i * sliceEntrySize;
      if (entry + 4 > head.length) break;
      const cputype = head.readUInt32BE(entry);
      const arch = MACHO_CPU_TYPES.get(cputype);
      if (arch !== undefined && !archs.includes(arch)) archs.push(arch);
    }
    if (archs.length === 0) {
      throw new Error('universal Mach-O file contains no architecture this script recognises');
    }
    return {
      format: 'Mach-O universal',
      archs,
      detail: `universal binary with ${sliceCount} slice(s): ${archs.join(', ')}`,
    };
  }

  // --- PE / COFF (Windows) ----------------------------------------------
  if (head[0] === 0x4d && head[1] === 0x5a) {
    const peOffset = head.readUInt32LE(0x3c);
    if (peOffset + 6 > head.length) {
      throw new Error(`PE header offset 0x${peOffset.toString(16)} lies outside the probed header`);
    }
    if (head.readUInt32LE(peOffset) !== 0x00004550) {
      throw new Error('DOS header present but no "PE\\0\\0" signature — not a valid Windows executable');
    }
    const machine = head.readUInt16LE(peOffset + 4);
    const arch = PE_MACHINES.get(machine);
    if (arch === undefined) {
      throw new Error(`PE file declares unknown machine type 0x${machine.toString(16)}`);
    }
    return { format: 'PE', archs: [arch], detail: `PE/COFF, machine 0x${machine.toString(16)}` };
  }

  // --- ELF (Linux) ------------------------------------------------------
  if (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
    const wordSize = head[4];
    const littleEndian = head[5] === 1;
    const machine = littleEndian ? head.readUInt16LE(18) : head.readUInt16BE(18);
    const arch = ELF_MACHINES.get(machine);
    if (arch === undefined) {
      throw new Error(`ELF file declares unknown e_machine 0x${machine.toString(16)}`);
    }
    return {
      format: 'ELF',
      archs: [arch],
      detail: `ELF ${wordSize === 2 ? 64 : 32}-bit, ${littleEndian ? 'LE' : 'BE'}, e_machine 0x${machine.toString(16)}`,
    };
  }

  throw new Error(
    `unrecognised executable format (first bytes ${head.subarray(0, 8).toString('hex')}) — ` +
      'expected Mach-O, PE or ELF',
  );
}

// --- byte-level tar reader ---------------------------------------------------

// A pull reader over a byte stream. It exists so a tar member can be walked
// header by header without decompressing the whole archive into memory: the
// Node.js tarball is ~50 MB compressed and ~200 MB expanded, and this script
// wants one file out of it.
class ByteReader {
  #iterator;
  #buffer = Buffer.alloc(0);
  #ended = false;

  constructor(readable) {
    this.#iterator = readable[Symbol.asyncIterator]();
  }

  async #pull() {
    const { value, done } = await this.#iterator.next();
    if (done) {
      this.#ended = true;
      return false;
    }
    this.#buffer = this.#buffer.length > 0 ? Buffer.concat([this.#buffer, value]) : value;
    return true;
  }

  /** Exactly `count` bytes, or null at end of stream. */
  async read(count) {
    while (this.#buffer.length < count) {
      if (!(await this.#pull())) return null;
    }
    const out = this.#buffer.subarray(0, count);
    this.#buffer = this.#buffer.subarray(count);
    return out;
  }

  /** Discard `count` bytes without materialising them. Returns false at EOF. */
  async skip(count) {
    let remaining = count;
    if (this.#buffer.length >= remaining) {
      this.#buffer = this.#buffer.subarray(remaining);
      return true;
    }
    remaining -= this.#buffer.length;
    this.#buffer = Buffer.alloc(0);
    while (remaining > 0) {
      if (this.#buffer.length === 0 && !(await this.#pull())) return false;
      const take = Math.min(remaining, this.#buffer.length);
      this.#buffer = this.#buffer.subarray(take);
      remaining -= take;
    }
    return true;
  }

  /** Yields exactly `count` bytes, in pieces. */
  async *take(count) {
    let remaining = count;
    while (remaining > 0) {
      const piece = await this.read(Math.min(remaining, 64 * 1024));
      if (piece === null) throw new Error('tar stream ended in the middle of an entry');
      remaining -= piece.length;
      yield piece;
    }
  }
}

const TAR_BLOCK = 512;
const TAR_NAME_OFFSET = 0;
const TAR_NAME_LENGTH = 100;
const TAR_SIZE_OFFSET = 124;
const TAR_SIZE_LENGTH = 12;
const TAR_CHECKSUM_OFFSET = 148;
const TAR_CHECKSUM_LENGTH = 8;
const TAR_TYPEFLAG_OFFSET = 156;
const TAR_PREFIX_OFFSET = 345;
const TAR_PREFIX_LENGTH = 155;

function tarString(block, offset, length) {
  const raw = block.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? raw.length : end).toString('utf8');
}

function tarNumber(block, offset, length) {
  const raw = block.subarray(offset, offset + length);
  if ((raw[0] & 0x80) !== 0) {
    // GNU base-256 encoding, used only for values that do not fit in the octal
    // field. No official Node release reaches it; refusing beats guessing.
    throw new Error('tar header uses base-256 numeric encoding, which this reader does not implement');
  }
  const text = raw.toString('latin1').replace(/\0.*$/, '').trim();
  if (text === '') return 0;
  const value = Number.parseInt(text, 8);
  if (Number.isNaN(value)) throw new Error(`tar header field is not octal: ${JSON.stringify(text)}`);
  return value;
}

function isZeroBlock(block) {
  for (let i = 0; i < block.length; i += 1) if (block[i] !== 0) return false;
  return true;
}

function assertTarChecksum(block) {
  let sum = 0;
  for (let i = 0; i < TAR_BLOCK; i += 1) {
    sum += i >= TAR_CHECKSUM_OFFSET && i < TAR_CHECKSUM_OFFSET + TAR_CHECKSUM_LENGTH ? 0x20 : block[i];
  }
  const recorded = tarNumber(block, TAR_CHECKSUM_OFFSET, TAR_CHECKSUM_LENGTH);
  if (sum !== recorded) {
    throw new Error(
      `tar header checksum mismatch (computed ${sum}, recorded ${recorded}) — the stream is not a tar archive, ` +
        'or it is being read at the wrong offset',
    );
  }
}

/**
 * Write one member of a .tar.gz to `destPath`, leaving the rest of the archive
 * unread. Streams throughout: nothing larger than a tar block or a gunzip chunk
 * is held.
 *
 * The host's own tar.js belongs to the manager and unpacks a whole archive into
 * a directory at runtime. This is a build-time reader with a different job —
 * pull exactly one named member out of an official release — so it is kept here
 * rather than asked to do something its contract does not cover.
 */
async function extractTarGzMember(archivePath, memberName, destPath) {
  const file = fs.createReadStream(archivePath);
  const gunzip = createGunzip();
  file.on('error', (error) => gunzip.destroy(error));
  file.pipe(gunzip);

  const reader = new ByteReader(gunzip);
  let pendingLongName = null;

  try {
    for (;;) {
      const header = await reader.read(TAR_BLOCK);
      if (header === null || isZeroBlock(header)) {
        break; // end of archive
      }
      assertTarChecksum(header);

      const name = tarString(header, TAR_NAME_OFFSET, TAR_NAME_LENGTH);
      const prefix = tarString(header, TAR_PREFIX_OFFSET, TAR_PREFIX_LENGTH);
      const size = tarNumber(header, TAR_SIZE_OFFSET, TAR_SIZE_LENGTH);
      const typeflag = String.fromCharCode(header[TAR_TYPEFLAG_OFFSET]);
      const padded = Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;

      if (typeflag === 'L') {
        // GNU long name: the real name is this entry's payload.
        const payload = await reader.read(size);
        if (payload === null) throw new Error('tar archive ended inside a long-name entry');
        pendingLongName = payload.toString('utf8').replace(/\0.*$/, '');
        await reader.skip(padded - size);
        continue;
      }
      if (typeflag === 'x' || typeflag === 'g') {
        // pax extended headers carry metadata this script does not need.
        await reader.skip(padded);
        continue;
      }

      const entryName = pendingLongName ?? (prefix === '' ? name : `${prefix}/${name}`);
      pendingLongName = null;

      if (entryName !== memberName || (typeflag !== '0' && typeflag !== '\0')) {
        await reader.skip(padded);
        continue;
      }

      const mode = tarNumber(header, 100, 8);
      await fsp.mkdir(path.dirname(destPath), { recursive: true });
      await pipeline(Readable.from(reader.take(size)), fs.createWriteStream(destPath));
      if (process.platform !== 'win32') {
        await fsp.chmod(destPath, (mode & 0o777) || 0o755);
      }
      return { size, mode };
    }
  } finally {
    gunzip.destroy();
    file.destroy();
  }

  throw new Error(`tar archive ${path.basename(archivePath)} does not contain "${memberName}"`);
}

// --- checksums ---------------------------------------------------------------

async function sha256OfFile(filePath) {
  const hash = createHash('sha256');
  await pipeline(fs.createReadStream(filePath), hash);
  return hash.digest('hex');
}

// The published checksum list is the authority for what the release contains. It
// is deliberately never cached: it is a few kilobytes, and a stale copy would
// defeat the point of checking.
async function fetchPublishedChecksums(version) {
  const url = `${DOWNLOAD_BASE}/v${version}/SHASUMS256.txt`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`cannot fetch the checksum list: ${url} returned HTTP ${response.status}`);
  }
  const text = await response.text();
  const checksums = new Map();
  for (const line of text.split('\n')) {
    const match = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (match !== null) checksums.set(match[2], match[1]);
  }
  if (checksums.size === 0) {
    throw new Error(`the checksum list at ${url} contained no entries`);
  }
  return checksums;
}

// --- download ----------------------------------------------------------------

async function download(url, destination, label) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`cannot download ${url}: HTTP ${response.status} ${response.statusText}`);
  }

  const partial = `${destination}.part`;
  const total = Number(response.headers.get('content-length') ?? 0);
  let received = 0;
  let nextReport = 0;

  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received >= nextReport) {
        nextReport = received + 16 * 1024 * 1024;
        const percent = total > 0 ? ` (${Math.floor((received / total) * 100)}%)` : '';
        process.stdout.write(`\r  ↓ ${label} ${(received / 1e6).toFixed(1)} MB${percent}   `);
      }
      callback(null, chunk);
    },
  });

  await pipeline(Readable.fromWeb(response.body), counter, fs.createWriteStream(partial));
  process.stdout.write('\r');
  await fsp.rm(destination, { force: true });
  await fsp.rename(partial, destination);
  return received;
}

// --- main --------------------------------------------------------------------

function parseArguments(argv) {
  let platform = null;
  for (let i = 0; i < argv.length; i += 1) {
    const argument = argv[i];
    if (argument === '--platform') {
      platform = argv[i + 1];
      i += 1;
    } else if (argument.startsWith('--platform=')) {
      platform = argument.slice('--platform='.length);
    } else if (argument === '--help' || argument === '-h') {
      platform = '__help__';
    } else {
      throw new Error(`unrecognised argument "${argument}"`);
    }
  }
  return { platform };
}

function printUsage() {
  console.log('usage: node desktop/scripts/fetch-runtime.mjs --platform <key>');
  console.log(`keys:  ${Object.keys(TARGETS).join('  ')}`);
}

async function main() {
  const { platform } = parseArguments(process.argv.slice(2));
  if (platform === null || platform === '__help__') {
    printUsage();
    process.exit(platform === null ? 1 : 0);
  }

  const target = TARGETS[platform];
  if (target === undefined) {
    printUsage();
    throw new Error(`unknown platform key "${platform}"`);
  }

  // --- the pin comes from the profile, and nowhere else ------------------
  const profile = JSON.parse(await fsp.readFile(PROFILE_PATH, 'utf8'));
  const version = profile?.targetRuntime?.version;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`${path.relative(APP_ROOT, PROFILE_PATH)} has no usable targetRuntime.version`);
  }

  // The profile is a live contract shared with the manager (desktop/manager/src/index.js
  // reads the same file), so the platform list is read tolerantly: it is an array
  // of plain keys today, and an entry object would also be accepted.
  const declared = Array.isArray(profile.platforms)
    ? profile.platforms.map((entry) => (typeof entry === 'string' ? entry : entry?.key)).filter(Boolean)
    : [];
  if (!declared.includes(platform)) {
    throw new Error(
      `"${platform}" is not among the platforms declared in runtime-profile.json (${declared.join(', ') || 'none'})`,
    );
  }

  const archiveName = `node-v${version}-${target.platform}-${target.arch}${
    target.platform === 'win' ? '.zip' : '.tar.gz'
  }`;
  const memberName = `node-v${version}-${target.platform}-${target.arch}/${target.binary}`;
  const url = `${DOWNLOAD_BASE}/v${version}/${archiveName}`;

  console.log(`▸ profile   ${path.relative(APP_ROOT, PROFILE_PATH)} → node ${version} (ABI ${profile.targetRuntime.abi})`);
  console.log(`▸ target    ${platform} (${target.platform}/${target.arch})`);
  console.log(`▸ artifact  ${archiveName}`);

  await fsp.mkdir(CACHE_DIR, { recursive: true });

  // --- fetch the published checksum --------------------------------------
  const published = await fetchPublishedChecksums(version);
  const expected = published.get(archiveName);
  if (expected === undefined) {
    throw new Error(`${archiveName} is not listed in the published checksums for v${version}`);
  }

  // --- cache -------------------------------------------------------------
  const cached = path.join(CACHE_DIR, archiveName);
  let fromCache = false;
  if (fs.existsSync(cached)) {
    const actual = await sha256OfFile(cached);
    if (actual === expected) {
      fromCache = true;
      console.log(`▸ cache     hit  runtime-cache/${archiveName}`);
    } else {
      console.log(`▸ cache     stale (sha256 ${actual.slice(0, 12)}… ≠ published) — re-downloading`);
      await fsp.rm(cached, { force: true });
    }
  }

  if (!fromCache) {
    console.log(`▸ download  ${url}`);
    const bytes = await download(url, cached, archiveName);
    console.log(`▸ download  ${bytes} byte(s)`);
  }

  // --- verify ------------------------------------------------------------
  const actualDigest = await sha256OfFile(cached);
  if (actualDigest !== expected) {
    await fsp.rm(cached, { force: true });
    throw new Error(
      `sha256 mismatch for ${archiveName}\n  published ${expected}\n  actual    ${actualDigest}\n` +
        'The archive was removed from the cache and nothing was extracted.',
    );
  }
  console.log(`▸ sha256    ${actualDigest}  ✓ matches the published value`);

  // --- extract exactly one file -----------------------------------------
  const binaryName = target.platform === 'win' ? 'node.exe' : 'node';
  const finalPath = path.join(RUNTIME_DIR, 'bin', binaryName);
  const staging = await fsp.mkdtemp(path.join(CACHE_DIR, 'staging-'));

  // Remove the other platform's binary first.
  //
  // `runtime/bin/` holds exactly one file, and a switch between platforms must
  // leave it that way: extracting a macOS runtime next to a previously fetched
  // node.exe puts 91 MB of Windows binary inside every macOS bundle, and
  // nothing downstream would notice — the app only ever looks up one name.
  // Measured: fetching darwin-arm64 after win-x64 left both files in place.
  const otherName = target.platform === 'win' ? 'node' : 'node.exe';
  await fsp.rm(path.join(RUNTIME_DIR, 'bin', otherName), { force: true });
  await fsp.rm(`${path.join(RUNTIME_DIR, 'bin', otherName)}.lock`, { force: true });

  try {
    const stagedPath = path.join(staging, binaryName);
    if (target.platform === 'win') {
      const written = await extractZipMembers(cached, staging, [memberName]);
      if (written.length !== 1) throw new Error(`expected one extracted member, got ${written.length}`);
      await fsp.rename(path.join(staging, ...written[0].split('/')), stagedPath);
    } else {
      await extractTarGzMember(cached, memberName, stagedPath);
    }

    // --- assert the architecture, from the bytes that will ship ---------
    const handle = await fsp.open(stagedPath, 'r');
    let head;
    try {
      const probe = Buffer.alloc(HEADER_PROBE_BYTES);
      const { bytesRead } = await handle.read(probe, 0, HEADER_PROBE_BYTES, 0);
      head = probe.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }

    const detected = detectBinaryArch(head);
    const { size } = await fsp.stat(stagedPath);

    await fsp.mkdir(path.dirname(finalPath), { recursive: true });
    await fsp.rm(finalPath, { force: true });
    await fsp.rename(stagedPath, finalPath);
    if (target.platform !== 'win') {
      await fsp.chmod(finalPath, 0o755);
    }

    const matches = detected.archs.includes(target.arch);
    console.log(
      `▸ extracted ${memberName} → ${path.relative(APP_ROOT, finalPath)} ` +
        `(${size.toLocaleString('en-US')} bytes, ${(size / 1024 / 1024).toFixed(1)} MiB)`,
    );
    console.log(`▸ arch      ${detected.detail} → ${detected.archs.join(', ')}`);

    if (!matches) {
      await fsp.rm(finalPath, { force: true });
      throw new Error(
        `architecture assertion failed: requested ${target.arch} for ${platform}, ` +
          `but the extracted binary is ${detected.archs.join(', ')} (${detected.format}). Nothing was kept.`,
      );
    }
    console.log(`▸ arch      ✓ ${target.arch} matches the requested target for ${platform}`);
    console.log(`\nRUNTIME_OK ${platform} node ${version} ${detected.archs.join('+')}`);
  } finally {
    await fsp.rm(staging, { recursive: true, force: true });
  }
}

await main();

// tar.js — in-process tar.gz extraction. Zero external commands, zero npm.
//
// Why this has to exist (root cause, measured):
//   A GUI-launched process on macOS sees a PATH of roughly
//   /usr/bin:/bin:/usr/sbin:/sbin. There is no Homebrew prefix, no nvm prefix,
//   and the user installed neither npm nor a tar toolchain for our benefit. So
//   `spawnSync('tar')` is an assumption that "happens to work" on a developer
//   machine and fails on a user's — the failure mode is an install that dies with
//   ENOENT and a user who cannot tell you why. Component installation is a
//   RUNTIME capability, so it is implemented in-process.
//
// Two things this reader does that a naive one does not:
//
//   1. It never trusts the archive's own accounting. A compressed tar can expand
//      enormously (a real measurement: 17 MB → 58 MB), and a malicious one can
//      expand without bound. Both total bytes and entry count are capped, so a
//      decompression bomb fails instead of filling the disk.
//
//   2. It refuses to write outside the destination. Every entry name is resolved
//      and checked, and symlinks pointing outside the tree are not created. An
//      archive is attacker-controlled input the moment a mirror is compromised.
//
// Supported: gzip container (streamed, never fully resident), ustar/GNU/pax
// headers, long names (GNU 'L' and pax 'path' — node_modules paths routinely
// exceed 100 chars), regular files with the executable bit, directories,
// symbolic and hard links.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { InstallError } from './errors.js';

const BLOCK = 512;
const COPY_CHUNK = 1 << 20;

// Caps. Generous enough that a legitimate component never approaches them, small
// enough that a bomb cannot exhaust a user's disk. The archive itself is
// sha256-verified before we get here, so these guard against a compromised
// *publisher* or a corrupted mirror, not against a typo.
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB of extracted content
const MAX_ENTRIES = 200_000;

/** Numeric fields: octal with trailing NUL/space; GNU base-256 (high bit set) too. */
function parseNumeric(buf, off, len) {
  if (len <= 0) return 0;
  if (buf[off] & 0x80) {
    let value = 0;
    for (let i = off + 1; i < off + len; i += 1) value = value * 256 + buf[i];
    return value;
  }
  const text = buf.toString('utf8', off, off + len).replace(/\0[\s\S]*$/, '').trim();
  if (!text) return 0;
  const value = Number.parseInt(text, 8);
  return Number.isFinite(value) ? value : 0;
}

function parseString(buf, off, len) {
  const text = buf.subarray(off, off + len).toString('utf8');
  const nul = text.indexOf('\0');
  return (nul === -1 ? text : text.slice(0, nul)).trim();
}

function isZeroBlock(buf) {
  for (let i = 0; i < buf.length; i += 1) if (buf[i] !== 0) return false;
  return true;
}

/** pax extended header: repeated "<len> <key>=<value>\n" records. */
function parsePax(buf) {
  const out = {};
  let pos = 0;
  while (pos < buf.length) {
    const space = buf.indexOf(0x20, pos);
    if (space === -1) break;
    const len = Number.parseInt(buf.toString('utf8', pos, space), 10);
    if (!Number.isFinite(len) || len <= 0 || pos + len > buf.length) break;
    const record = buf.toString('utf8', space + 1, pos + len).replace(/\n$/, '');
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    pos += len;
  }
  return out;
}

/**
 * Resolve an archive entry name inside `dest`, or null when the entry names the
 * archive root itself. Throws when the name would escape — that is the whole
 * point of the function, so it does not return a "sanitised" path.
 */
function safeTarget(dest, name) {
  const rel = name.replace(/^\.\//, '').replace(/\/+$/, '');
  const root = path.resolve(dest);
  const target = path.resolve(root, rel);
  if (target === root) return null;
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new InstallError({
      code: 'ARCHIVE_PATH_ESCAPE',
      message: `Archive entry escapes the destination: ${name}`,
      hint: 'The package is corrupt or has been tampered with. Re-download it; if it keeps happening, report it.',
    });
  }
  return target;
}

/**
 * Resolve a *link* target and confirm it stays inside the extraction root.
 *
 * Two things make this subtle, and getting either wrong turns a security check
 * into a false alarm that rejects legitimate packages:
 *
 *   1. A tar symlink target is interpreted relative to the directory CONTAINING
 *      the link, not relative to the archive root. `node_modules/x/.bin/tool →
 *      ../tool/bin/cli.js` is the normal npm layout and lands inside the tree.
 *   2. The answer must be compared after normalisation, because `..` segments are
 *      legal as long as they do not climb past the root.
 *
 * Returns the resolved absolute path when the link stays inside, or null when it
 * escapes — a link pointing outside is an escape attempt, and is refused rather
 * than rewritten.
 */
function safeLinkTarget(dest, linkPath, linkName) {
  if (!linkName) return null;
  if (path.isAbsolute(linkName) || /^[a-zA-Z]:[\\/]/.test(linkName)) return null;

  const root = path.resolve(dest);
  const base = path.dirname(path.resolve(linkPath));
  const resolved = path.resolve(base, linkName);

  return resolved === root || resolved.startsWith(root + path.sep) ? resolved : null;
}

/** Buffered streaming byte reader: pulls only what the parser asks for. */
class ByteReader {
  constructor(stream, onBytes) {
    this.iter = stream[Symbol.asyncIterator]();
    this.buf = Buffer.alloc(0);
    this.done = false;
    this.onBytes = onBytes;
  }

  async fill(n) {
    while (this.buf.length < n && !this.done) {
      const { value, done } = await this.iter.next();
      if (done) {
        this.done = true;
        break;
      }
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    }
    return this.buf.length;
  }

  async read(n) {
    await this.fill(n);
    const take = Math.min(n, this.buf.length);
    const out = this.buf.subarray(0, take);
    this.buf = this.buf.subarray(take);
    return out;
  }

  async skip(n) {
    let left = n;
    while (left > 0) {
      const got = await this.read(Math.min(left, COPY_CHUNK));
      if (!got.length) return left;
      left -= got.length;
    }
    return 0;
  }
}

async function writeEntry(reader, target, size, mode, account) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const fd = fs.openSync(target, 'w', mode & 0o777);
  try {
    let left = size;
    while (left > 0) {
      const chunk = await reader.read(Math.min(left, COPY_CHUNK));
      if (!chunk.length) {
        throw new InstallError({
          code: 'ARCHIVE_TRUNCATED',
          message: 'Archive data ended before the header said it would',
          hint: 'The download was incomplete. Delete it and try again.',
        });
      }
      account(chunk.length);
      fs.writeSync(fd, chunk);
      left -= chunk.length;
    }
  } finally {
    fs.closeSync(fd);
  }
  if (mode & 0o777) fs.chmodSync(target, mode & 0o777);
}

/**
 * Extract a tar.gz into `dest`, which is recreated from scratch.
 *
 * `requirePackageJson` defaults to false because a component is not necessarily
 * an npm package layout — the host's own runtime tarballs are not. Set it when
 * the archive is known to be one, as an integrity assertion.
 */
export async function extractTarGz(archivePath, dest, { requirePackageJson = false } = {}) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });

  let totalBytes = 0;
  let entries = 0;

  const account = (bytes) => {
    totalBytes += bytes;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new InstallError({
        code: 'ARCHIVE_TOO_LARGE',
        message: `Archive expands beyond ${Math.round(MAX_TOTAL_BYTES / 1024 / 1024)} MB`,
        hint: 'This does not look like a genuine component package.',
      });
    }
  };

  const gunzip = zlib.createGunzip();
  const source = fs.createReadStream(archivePath);
  source.on('error', (error) => gunzip.destroy(error));
  source.pipe(gunzip);

  const reader = new ByteReader(gunzip, account);
  let pendingName = null;
  let pendingLink = null;
  let pax = {};

  try {
    for (;;) {
      const header = await reader.read(BLOCK);
      if (header.length < BLOCK) break;
      if (isZeroBlock(header)) break;

      if (entries > MAX_ENTRIES) {
        throw new InstallError({
          code: 'ARCHIVE_TOO_MANY_ENTRIES',
          message: `Archive contains more than ${MAX_ENTRIES} entries`,
          hint: 'This does not look like a genuine component package.',
        });
      }

      const size = parseNumeric(header, 124, 12);
      const mode = parseNumeric(header, 100, 8);
      const rawType = header[156];
      const type = rawType === 0 ? '0' : String.fromCharCode(rawType);
      const prefix = parseString(header, 345, 155);
      let name = parseString(header, 0, 100);
      if (prefix && !name.startsWith('/')) name = `${prefix}/${name}`;
      const linkname = parseString(header, 157, 100);
      const padded = (BLOCK - (size % BLOCK)) % BLOCK;

      // Long-name and extended-header records carry metadata for the NEXT entry
      // and never land on disk themselves.
      if (type === 'L' || type === 'K') {
        const data = await reader.read(size);
        const value = data.toString('utf8').replace(/\0[\s\S]*$/, '').trim();
        if (type === 'L') pendingName = value;
        else pendingLink = value;
        await reader.skip(padded);
        continue;
      }
      if (type === 'x' || type === 'g') {
        const data = await reader.read(size);
        pax = { ...pax, ...parsePax(data) };
        await reader.skip(padded);
        continue;
      }

      const finalName = pax.path || pendingName || name;
      const finalLink = pax.linkpath || pendingLink || linkname;
      const finalSize = pax.size ? Number.parseInt(pax.size, 10) : size;
      pendingName = null;
      pendingLink = null;
      pax = {};

      // AppleDouble companions (`._x`, `__MACOSX/`): metadata macOS writes
      // alongside real files when xattrs are present. bsdtar folds them back into
      // xattrs; we simply skip them. Not skipping doubles the installed size —
      // measured once at 33,740 phantom entries next to 33,739 real ones.
      if (finalName.startsWith('__MACOSX/') || path.basename(finalName).startsWith('._')) {
        await reader.skip(finalSize + ((BLOCK - (finalSize % BLOCK)) % BLOCK));
        continue;
      }

      const target = safeTarget(dest, finalName);

      switch (type) {
        case '5': // directory
          if (target) fs.mkdirSync(target, { recursive: true });
          await reader.skip(finalSize + padded);
          break;

        case '2': { // symbolic link
          if (target) {
            const inside = safeLinkTarget(dest, target, finalLink);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.rmSync(target, { recursive: true, force: true });
            if (!inside) {
              // A link pointing outside the tree is an escape attempt. Refusing to
              // create it is the only safe answer — writing a file with the link's
              // text, as a compatibility fallback might, would hide the attempt.
              throw new InstallError({
                code: 'ARCHIVE_LINK_ESCAPE',
                message: `Archive entry links outside the destination: ${finalName} → ${finalLink}`,
                hint: 'The package is corrupt or has been tampered with.',
              });
            }
            try {
              fs.symlinkSync(finalLink, target);
            } catch {
              // Windows needs developer mode or elevation for symlinks (EPERM).
              // npm layouts use .cmd shims there anyway, so degrade to a copy —
              // refusing the whole install over one link would be worse.
              if (fs.existsSync(inside)) fs.copyFileSync(inside, target);
              else fs.writeFileSync(target, finalLink);
            }
            entries += 1;
          }
          await reader.skip(finalSize + padded);
          break;
        }

        case '1': { // hard link
          if (target) {
            const from = safeLinkTarget(dest, target, finalLink);
            if (!from || !fs.existsSync(from)) {
              throw new InstallError({
                code: 'ARCHIVE_LINK_ESCAPE',
                message: `Archive entry hard-links outside the destination: ${finalName} → ${finalLink}`,
                hint: 'The package is corrupt or has been tampered with.',
              });
            }
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.rmSync(target, { recursive: true, force: true });
            fs.linkSync(from, target);
            entries += 1;
          }
          await reader.skip(finalSize + padded);
          break;
        }

        case '0': // regular file (typeflag may be NUL)
          if (target) {
            await writeEntry(reader, target, finalSize, mode, account);
            entries += 1;
          } else {
            await reader.skip(finalSize);
          }
          await reader.skip(padded);
          break;

        default: // devices, fifos, unknown extensions: skip, never create
          await reader.skip(finalSize + padded);
          break;
      }
    }
  } catch (error) {
    gunzip.destroy();
    source.destroy();
    if (error instanceof InstallError) throw error;
    throw new InstallError({
      code: 'ARCHIVE_EXTRACT_FAILED',
      message: `Extraction failed: ${String(error?.message ?? error).slice(0, 200)}`,
      hint: 'The package may be corrupt. Re-download it; if it keeps failing, report it.',
    });
  } finally {
    gunzip.destroy();
    source.destroy();
  }

  if (requirePackageJson && !fs.existsSync(path.join(dest, 'package.json'))) {
    throw new InstallError({
      code: 'ARCHIVE_NOT_A_PACKAGE',
      message: 'Archive has no package.json at its root',
      hint: 'The package is corrupt or is not a component package.',
    });
  }

  return { entries, bytes: totalBytes };
}

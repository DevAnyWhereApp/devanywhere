// Tar builder for tests.
//
// Deliberately hand-rolled rather than shelling out to `tar`: the tests must run
// on a machine with no archive tool, for the same reason the manager must — and a
// test that depends on the tool it is testing the avoidance of proves nothing.
//
// It can emit the malformed archives on purpose too (escaping paths, absurd sizes,
// absolute links), which is exactly what the reader's guards are for.
import zlib from 'node:zlib';

const BLOCK = 512;

function octal(value, length) {
  return `${value.toString(8).padStart(length - 1, '0')}\0`;
}

function header({ name, size = 0, mode = 0o644, type = '0', linkname = '', prefix = '' }) {
  const buf = Buffer.alloc(BLOCK);
  buf.write(name.slice(0, 100), 0, 'utf8');
  buf.write(octal(mode, 8), 100, 'utf8');
  buf.write(octal(0, 8), 108, 'utf8'); // uid
  buf.write(octal(0, 8), 116, 'utf8'); // gid
  buf.write(octal(size, 12), 124, 'utf8');
  buf.write(octal(Math.floor(Date.now() / 1000), 12), 136, 'utf8');
  buf.write('        ', 148, 'utf8'); // checksum placeholder
  buf.write(type, 156, 'utf8');
  buf.write(linkname.slice(0, 100), 157, 'utf8');
  buf.write('ustar\0', 257, 'utf8');
  buf.write('00', 263, 'utf8');
  buf.write(prefix.slice(0, 155), 345, 'utf8');

  // Checksum: sum of all bytes with the checksum field treated as spaces.
  let sum = 0;
  for (const byte of buf) sum += byte;
  buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'utf8');
  return buf;
}

function pad(body) {
  const remainder = body.length % BLOCK;
  return remainder === 0 ? body : Buffer.concat([body, Buffer.alloc(BLOCK - remainder)]);
}

/** Build an uncompressed tar from a list of entries. */
export function buildTar(entries) {
  const parts = [];
  for (const entry of entries) {
    const body = entry.body ? Buffer.from(entry.body) : Buffer.alloc(0);
    parts.push(header({ ...entry, size: body.length }));
    if (body.length) parts.push(pad(body));
  }
  parts.push(Buffer.alloc(BLOCK * 2)); // end-of-archive marker
  return Buffer.concat(parts);
}

export function buildTarGz(entries) {
  return zlib.gzipSync(buildTar(entries), { level: 6 });
}

/**
 * A tar whose declared size is enormous.
 *
 * The reader must refuse this without trying to write it — the size field is
 * attacker-controlled, so a large number is a claim, not a fact.
 */
export function buildOversizedDeclaration() {
  const buf = header({ name: 'huge.bin', size: 0o77777777777 });
  return zlib.gzipSync(Buffer.concat([buf, Buffer.alloc(BLOCK * 2)]));
}

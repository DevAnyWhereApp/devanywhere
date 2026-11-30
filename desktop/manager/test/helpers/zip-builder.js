// Zip builder for tests.
//
// Hand-rolled for the same reason the tar builder is: a test that depends on the
// tool it is testing the avoidance of proves nothing, and the machine running the
// suite has no archive tool.
//
// It can emit the shapes the reader must survive and that a real release archive
// does not happen to contain: a central directory ordered differently from the
// file, local headers that honestly claim zero size (general purpose bit 3), and
// a full Zip64 archive with sentinel fields, extra fields and a locator record.
import zlib from 'node:zlib';

const STORED = 0;
const DEFLATE = 8;

export const METHOD_STORED = STORED;
export const METHOD_DEFLATE = DEFLATE;

function crcOf(buffer) {
  // zlib.crc32 landed in Node 22.2; the reader under test does not verify CRCs,
  // so an older runtime still gets a structurally valid archive.
  return typeof zlib.crc32 === 'function' ? zlib.crc32(buffer) >>> 0 : 0;
}

/**
 * @param {Array<{name: string, body?: string|Buffer, method?: number, mode?: number}>} entries
 * @param {{zip64?: boolean, dataDescriptor?: boolean, centralOrder?: number[], comment?: string}} [options]
 *   centralOrder lists indices into `entries`, letting the central directory be
 *   written in an order the file itself does not use.
 */
export function buildZip(entries, options = {}) {
  const { zip64 = false, dataDescriptor = false, centralOrder = null, comment = '' } = options;

  const prepared = entries.map((entry) => {
    const body = Buffer.isBuffer(entry.body) ? entry.body : Buffer.from(entry.body ?? '', 'utf8');
    const method = entry.method ?? DEFLATE;
    return {
      name: Buffer.from(entry.name, 'utf8'),
      body,
      payload: method === DEFLATE ? zlib.deflateRawSync(body) : body,
      method,
      mode: entry.mode ?? 0o644,
      crc: crcOf(body),
      localOffset: 0,
    };
  });

  // --- local records ----------------------------------------------------
  const parts = [];
  let offset = 0;
  for (const entry of prepared) {
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(zip64 ? 45 : 20, 4);
    // Bit 3 tells the reader the sizes live in a trailing data descriptor, so a
    // conforming writer may put zeros here. That is the whole reason the central
    // directory has to be the index.
    header.writeUInt16LE(dataDescriptor ? 0x0008 : 0, 6);
    header.writeUInt16LE(entry.method, 8);
    header.writeUInt32LE(entry.crc, 14);
    header.writeUInt32LE(dataDescriptor ? 0 : entry.payload.length, 18);
    header.writeUInt32LE(dataDescriptor ? 0 : entry.body.length, 22);
    header.writeUInt16LE(entry.name.length, 26);

    entry.localOffset = offset;
    parts.push(header, entry.name, entry.payload);
    offset += header.length + entry.name.length + entry.payload.length;

    if (dataDescriptor) {
      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(entry.crc, 4);
      descriptor.writeUInt32LE(entry.payload.length, 8);
      descriptor.writeUInt32LE(entry.body.length, 12);
      parts.push(descriptor);
      offset += descriptor.length;
    }
  }
  const centralOffset = offset;

  // --- central directory -------------------------------------------------
  const order = centralOrder === null ? prepared : centralOrder.map((index) => prepared[index]);
  const centralParts = [];
  let centralSize = 0;
  for (const entry of order) {
    const extra = zip64 ? zip64ExtraField(entry) : Buffer.alloc(0);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE((3 << 8) | (zip64 ? 45 : 20), 4); // host 3 = Unix, so mode counts
    record.writeUInt16LE(zip64 ? 45 : 20, 6);
    record.writeUInt16LE(dataDescriptor ? 0x0008 : 0, 8);
    record.writeUInt16LE(entry.method, 10);
    record.writeUInt32LE(entry.crc, 16);
    record.writeUInt32LE(zip64 ? 0xffffffff : entry.payload.length, 20);
    record.writeUInt32LE(zip64 ? 0xffffffff : entry.body.length, 24);
    record.writeUInt16LE(entry.name.length, 28);
    record.writeUInt16LE(extra.length, 30);
    record.writeUInt16LE(0, 34);
    record.writeUInt32LE(((entry.mode & 0xffff) << 16) >>> 0, 38);
    record.writeUInt32LE(zip64 ? 0xffffffff : entry.localOffset, 42);

    centralParts.push(record, entry.name, extra);
    centralSize += record.length + entry.name.length + extra.length;
  }

  // --- Zip64 end of central directory + locator --------------------------
  const tailParts = [];
  if (zip64) {
    const zip64Record = Buffer.alloc(56);
    zip64Record.writeUInt32LE(0x06064b50, 0);
    zip64Record.writeBigUInt64LE(44n, 4); // size of the rest of this record
    zip64Record.writeUInt16LE(45, 12);
    zip64Record.writeUInt16LE(45, 14);
    zip64Record.writeBigUInt64LE(BigInt(order.length), 24);
    zip64Record.writeBigUInt64LE(BigInt(order.length), 32);
    zip64Record.writeBigUInt64LE(BigInt(centralSize), 40);
    zip64Record.writeBigUInt64LE(BigInt(centralOffset), 48);
    tailParts.push(zip64Record);

    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(centralOffset + centralSize), 8);
    locator.writeUInt32LE(1, 16);
    tailParts.push(locator);
  }

  const eocd = Buffer.alloc(22 + Buffer.byteLength(comment));
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(zip64 ? 0xffff : order.length, 8);
  eocd.writeUInt16LE(zip64 ? 0xffff : order.length, 10);
  eocd.writeUInt32LE(zip64 ? 0xffffffff : centralSize, 12);
  eocd.writeUInt32LE(zip64 ? 0xffffffff : centralOffset, 16);
  eocd.writeUInt16LE(Buffer.byteLength(comment), 20);
  eocd.write(comment, 22, 'utf8');
  tailParts.push(eocd);

  return Buffer.concat([...parts, ...centralParts, ...tailParts]);
}

// Only the fields whose 32-bit slots overflowed are present, in a fixed order:
// uncompressed size, compressed size, local header offset. A reader that assumes
// all three are always there reads plausible, wrong numbers.
function zip64ExtraField(entry) {
  const extra = Buffer.alloc(4 + 24);
  extra.writeUInt16LE(0x0001, 0);
  extra.writeUInt16LE(24, 2);
  extra.writeBigUInt64LE(BigInt(entry.body.length), 4);
  extra.writeBigUInt64LE(BigInt(entry.payload.length), 12);
  extra.writeBigUInt64LE(BigInt(entry.localOffset), 20);
  return extra;
}

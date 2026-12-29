// A minimal, dependency-free ZIP writer and a defensive ZIP reader (F-036).
//
// Writer: classic PKZIP (no ZIP64), each entry stored or raw-deflated with
// node:zlib, UTF-8 names, CRC-32 from zlib.crc32. The output opens in any
// unzip tool, so a campaign backup is never locked into Rollhaven.
//
// Reader: built for archives from strangers. It trusts the central directory
// only after bounds checks, and it never extracts to disk:
//   - EOCD/central directory/local headers must lie inside the buffer, with no
//     multi-disk, ZIP64, encryption or data-descriptor tricks;
//   - names must be relative, plain ([A-Za-z0-9._/-]), without "..", and unique;
//   - methods 0 (store) and 8 (deflate) only;
//   - entry count, per-entry size and total declared size are capped, and
//     inflation is bounded by `maxOutputLength` (a zip bomb stops at the cap);
//   - the inflated size and CRC-32 must match the directory.

import zlib from 'node:zlib';

export class ZipError extends Error {}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const FLAG_UTF8 = 0x0800;
const NAME_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

function dosTime(date) {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

export function validName(name) {
  return typeof name === 'string' && name.length <= 200 && NAME_RE.test(name) && !name.split('/').some((p) => p === '.' || p === '..');
}

/**
 * Build a ZIP archive. entries: [{ name, data: Buffer, store?: boolean }].
 * Already-compressed data (images, audio) should pass `store: true`.
 */
export function writeZip(entries, { now = new Date() } = {}) {
  if (entries.length >= 0xffff) throw new ZipError('Too many files for one archive');
  const { time, date } = dosTime(now);
  const chunks = [];
  const central = [];
  const seen = new Set();
  let offset = 0;
  for (const entry of entries) {
    if (!validName(entry.name) || seen.has(entry.name)) throw new ZipError(`Invalid archive entry name: ${entry.name}`);
    seen.add(entry.name);
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const name = Buffer.from(entry.name, 'utf8');
    const crc = zlib.crc32(data);
    let method = 0;
    let body = data;
    if (!entry.store && data.length > 64) {
      const deflated = zlib.deflateRawSync(data, { level: 6 });
      if (deflated.length < data.length) {
        method = 8;
        body = deflated;
      }
    }
    if (data.length >= 0xffffffff || offset >= 0xffffffff) throw new ZipError('Archive too large');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(SIG_LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(SIG_CENTRAL, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(FLAG_UTF8, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    // extra, comment, disk, internal attrs = 0; external attrs = 0
    cd.writeUInt32LE(offset, 42);

    chunks.push(local, name, body);
    central.push(cd, name);
    offset += local.length + name.length + body.length;
  }
  const cdSize = central.reduce((n, b) => n + b.length, 0);
  if (offset + cdSize >= 0xffffffff) throw new ZipError('Archive too large');
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...central, eocd]);
}

/**
 * Parse an untrusted ZIP. Returns { names: string[], has(name), size(name), read(name, maxBytes) }.
 * read() inflates lazily and verifies length + CRC.
 */
export function readZip(buf, { maxEntries = 5000, maxTotalBytes = 1024 * 1024 * 1024 } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new ZipError('Not a ZIP archive');
  // The EOCD sits at the end, followed by an optional comment (<= 65535 bytes).
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD && i + 22 + buf.readUInt16LE(i + 20) === buf.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('Not a ZIP archive');
  const disk = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const countHere = buf.readUInt16LE(eocd + 8);
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0 || countHere !== count) throw new ZipError('Multi-part archives are not supported');
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new ZipError('ZIP64 archives are not supported');
  if (count > maxEntries) throw new ZipError(`Too many files in the archive (max ${maxEntries})`);
  if (cdOffset + cdSize > eocd) throw new ZipError('Corrupt archive (directory out of range)');

  const entries = new Map();
  let total = 0;
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > cdOffset + cdSize || buf.readUInt32LE(p) !== SIG_CENTRAL) throw new ZipError('Corrupt archive (directory)');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const end = p + 46 + nlen + xlen + clen;
    if (end > cdOffset + cdSize) throw new ZipError('Corrupt archive (directory)');
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    p = end;
    if (name.endsWith('/') && usize === 0) continue; // directory entry
    if (!validName(name)) throw new ZipError('Archive contains an unsafe file name');
    if (entries.has(name)) throw new ZipError('Archive contains duplicate file names');
    if (flags & 0x0001) throw new ZipError('Encrypted archives are not supported');
    if (method !== 0 && method !== 8) throw new ZipError('Unsupported compression method');
    if (csize === 0xffffffff || usize === 0xffffffff || localOffset === 0xffffffff) throw new ZipError('ZIP64 archives are not supported');
    if (method === 0 && csize !== usize) throw new ZipError('Corrupt archive (stored size)');
    total += usize;
    if (total > maxTotalBytes) throw new ZipError('Archive is too large when unpacked');

    // Local header: only its variable lengths are used, to find the data.
    if (localOffset + 30 > cdOffset || buf.readUInt32LE(localOffset) !== SIG_LOCAL) throw new ZipError('Corrupt archive (local header)');
    const dataStart = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    if (dataStart + csize > cdOffset) throw new ZipError('Corrupt archive (data out of range)');
    entries.set(name, { method, crc, csize, usize, dataStart });
  }

  return {
    names: [...entries.keys()],
    has: (name) => entries.has(name),
    size: (name) => entries.get(name)?.usize ?? null,
    /** Inflate one entry (at most maxBytes). Throws ZipError on any mismatch. */
    read(name, maxBytes = Infinity) {
      const e = entries.get(name);
      if (!e) throw new ZipError(`Missing file in archive: ${name}`);
      if (e.usize > maxBytes) throw new ZipError(`File too large in archive: ${name}`);
      const raw = buf.subarray(e.dataStart, e.dataStart + e.csize);
      let data;
      if (e.method === 0) data = raw;
      else {
        try {
          data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, e.usize) });
        } catch {
          throw new ZipError(`Corrupt or oversized file in archive: ${name}`);
        }
      }
      if (data.length !== e.usize || zlib.crc32(data) !== e.crc) throw new ZipError(`Corrupt file in archive: ${name}`);
      return data;
    },
  };
}

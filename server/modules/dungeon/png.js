// Minimal PNG encoder (RGBA pixels in, 8-bit RGB PNG out) on node:zlib.
// Rows use the "Up" filter, which suits the renderer's smooth gradients and
// tile textures, and deflate level 4 keeps a 7.6 MP map near 0.6 s (~7 MB).

import zlib from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** Encode RGBA (Uint8Array / Uint8ClampedArray, alpha ignored) as an RGB PNG. */
export function encodePng({ width: w, height: h, data }, { level = 4 } = {}) {
  const stride = w * 3;
  const raw = Buffer.alloc((stride + 1) * h);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const src = y * w * 4;
    for (let x = 0, s = src, d = 0; x < w; x++, s += 4, d += 3) {
      cur[d] = data[s];
      cur[d + 1] = data[s + 1];
      cur[d + 2] = data[s + 2];
    }
    const dst = y * (stride + 1);
    raw[dst] = 2; // Up
    for (let i = 0; i < stride; i++) raw[dst + 1 + i] = (cur[i] - prev[i]) & 0xff;
    [prev, cur] = [cur, prev];
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

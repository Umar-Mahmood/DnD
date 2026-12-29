// Audio file type detection from magic bytes. The client's file name and MIME
// type are never trusted (same rule as core/uploads.js for images).

const ascii = (b, start, end) => b.toString('latin1', start, end);

/** True if `b[i..]` looks like an MPEG audio frame header (layer I-III, valid bitrate/sample rate). */
function mpegFrameAt(b, i) {
  if (i + 4 > b.length) return false;
  if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) return false;
  const version = (b[i + 1] >> 3) & 3; // 01 reserved
  const layer = (b[i + 1] >> 1) & 3; // 00 reserved
  const bitrate = b[i + 2] >> 4; // 1111 bad
  const rate = (b[i + 2] >> 2) & 3; // 11 reserved
  return version !== 1 && layer !== 0 && bitrate !== 15 && rate !== 3;
}

function isMp3(b) {
  if (b.length >= 10 && ascii(b, 0, 3) === 'ID3' && b[3] < 0x05) {
    // ID3v2: 4-byte syncsafe size, optional footer; the first frame follows (maybe after padding).
    if ((b[6] | b[7] | b[8] | b[9]) & 0x80) return false;
    const size = (b[6] << 21) | (b[7] << 14) | (b[8] << 7) | b[9];
    let i = 10 + size + (b[5] & 0x10 ? 10 : 0);
    if (i >= b.length) return false;
    const limit = Math.min(b.length - 4, i + 4096);
    while (i < limit && b[i] === 0) i++;
    return mpegFrameAt(b, i);
  }
  // Raw MPEG stream without a tag: a valid layer III frame header at offset 0.
  return mpegFrameAt(b, 0) && ((b[1] >> 1) & 3) === 1;
}

const M4A_BRANDS = new Set(['M4A ', 'M4B ', 'M4P ', 'mp42', 'mp41', 'isom', 'iso2', 'iso5', 'iso6', 'dash', 'MSNV', 'F4A ']);

const KINDS = [
  { ext: 'ogg', mime: 'audio/ogg', test: (b) => b.length > 32 && ascii(b, 0, 4) === 'OggS' && b[4] === 0 },
  { ext: 'wav', mime: 'audio/wav', test: (b) => b.length > 12 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WAVE' },
  { ext: 'm4a', mime: 'audio/mp4', test: (b) => b.length > 12 && ascii(b, 4, 8) === 'ftyp' && M4A_BRANDS.has(ascii(b, 8, 12)) },
  { ext: 'mp3', mime: 'audio/mpeg', test: isMp3 },
];

export const AUDIO_MIME = Object.fromEntries(KINDS.map((k) => [k.ext, k.mime]));

/** Returns { ext, mime } for MP3 / Ogg / WAV / M4A, else null. */
export function sniffAudio(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 16) return null;
  const kind = KINDS.find((k) => k.test(buffer));
  return kind ? { ext: kind.ext, mime: kind.mime } : null;
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { UserError } from './errors.js';

// We never trust the client-supplied filename or MIME type: the file type is
// determined from its magic bytes, and the stored name is random.
const SIGNATURES = [
  { ext: 'png', mime: 'image/png', test: (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { ext: 'jpg', mime: 'image/jpeg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: 'webp', mime: 'image/webp', test: (b) => b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' },
];

export function sniffImage(buffer) {
  return SIGNATURES.find((s) => s.test(buffer)) ?? null;
}

const URL_RE = /^\/uploads\/([A-Za-z0-9_-]{8,64}\.(png|jpg|webp))$/;

/**
 * Anything that looks like a stored file name (random base64url + extension),
 * found inside arbitrary text: `/uploads/<name>`, handout and audio file
 * names, ... Used to find which files a room's data mentions. A false match
 * only ever keeps a file, never deletes one.
 */
export const FILE_TOKEN_RE = /[A-Za-z0-9_-]{8,64}\.(?:png|jpe?g|webp|gif|mp3|ogg|oga|wav|m4a|webm|opus|flac)(?![A-Za-z0-9])/g;

/** Basename of an upload URL (`/uploads/x.png` -> `x.png`), or null. */
export function uploadName(url) {
  const m = typeof url === 'string' && URL_RE.exec(url);
  return m ? m[1] : null;
}

/**
 * Upload helper available to modules as `ctx.uploads`.
 *
 *   app.post('/api/rooms/:code/thing', rooms.httpAuth(), uploads.single({ maxBytes }), async (req, res) => {
 *     const { url } = await uploads.saveImage(req.file);
 *   });
 */
export function createUploads({ dir }) {
  fs.mkdirSync(dir, { recursive: true });

  return {
    dir,

    /** Multer middleware accepting one file in `field`, kept in memory. */
    single({ field = 'file', maxBytes = 10 * 1024 * 1024 } = {}) {
      const mw = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxBytes, files: 1, fields: 10 } }).single(field);
      return (req, res, next) =>
        mw(req, res, (err) => {
          if (!err) return next();
          if (err.code === 'LIMIT_FILE_SIZE') return next(new UserError(`File too large (max ${Math.round(maxBytes / 1024 / 1024)} MB)`, 413));
          if (err instanceof multer.MulterError) return next(new UserError(`Upload failed: ${err.message}`));
          next(err);
        });
    },

    /** Validate an in-memory image file and write it to disk. Returns { url, mime, bytes }. */
    async saveImage(file) {
      if (!file?.buffer?.length) throw new UserError('No file uploaded');
      const kind = sniffImage(file.buffer);
      if (!kind) throw new UserError('Only PNG, JPEG and WebP images are allowed', 415);
      const name = `${crypto.randomBytes(12).toString('base64url')}.${kind.ext}`;
      await fs.promises.writeFile(path.join(dir, name), file.buffer, { flag: 'wx' });
      return { url: `/uploads/${name}`, mime: kind.mime, bytes: file.buffer.length };
    },

    /** Delete a previously saved upload by its URL. Unknown URLs are ignored. */
    async remove(url) {
      const m = typeof url === 'string' && URL_RE.exec(url);
      if (!m) return;
      await fs.promises.unlink(path.join(dir, m[1])).catch(() => {});
    },
  };
}

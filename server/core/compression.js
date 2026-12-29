import zlib from 'node:zlib';

// Response compression without dependencies: Brotli (preferred) or gzip for
// text-like responses (HTML, CSS, JS, JSON, SVG, ...). Images, audio and zips
// pass through untouched. Socket.io traffic never reaches Express, so it is
// unaffected. Brotli runs at quality 5: most of the gain at a fraction of the
// CPU of the default (11), which matters for streamed dynamic responses.

const COMPRESSIBLE = /^(?:text\/|application\/(?:json|javascript|ecmascript|xml|manifest\+json|ld\+json|x-javascript)|image\/svg\+xml)/i;

/** 'br' | 'gzip' | null from an Accept-Encoding header (q=0 means refused). */
export function negotiate(header) {
  if (!header) return null;
  const q = {};
  for (const part of String(header).toLowerCase().split(',')) {
    const [name, ...params] = part.trim().split(';');
    const qp = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    q[name] = qp ? Number.parseFloat(qp.slice(2)) || 0 : 1;
  }
  const accepts = (enc) => (q[enc] ?? q['*'] ?? 0) > 0;
  if (accepts('br')) return 'br';
  if (accepts('gzip')) return 'gzip';
  return null;
}

export function compression({ threshold = 1024, brotliQuality = 5, gzipLevel = 6 } = {}) {
  return (req, res, next) => {
    res.vary('Accept-Encoding');
    const encoding = req.method === 'HEAD' ? null : negotiate(req.headers['accept-encoding']);
    if (!encoding) return next();

    const write = res.write;
    const end = res.end;
    const writeHead = res.writeHead;
    let stream = null;
    let decided = false;

    function decide() {
      decided = true;
      const status = res.statusCode;
      if (status < 200 || status === 204 || status === 206 || status === 304) return;
      if (res.getHeader('Content-Encoding')) return;
      if (!COMPRESSIBLE.test(String(res.getHeader('Content-Type') ?? ''))) return;
      if (/no-transform/i.test(String(res.getHeader('Cache-Control') ?? ''))) return;
      const length = Number(res.getHeader('Content-Length'));
      if (Number.isFinite(length) && length < threshold) return;

      stream =
        encoding === 'br'
          ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: brotliQuality } })
          : zlib.createGzip({ level: gzipLevel });
      res.setHeader('Content-Encoding', encoding);
      res.removeHeader('Content-Length');
      res.removeHeader('Accept-Ranges'); // ranges refer to the uncompressed bytes

      stream.on('data', (chunk) => {
        if (write.call(res, chunk) === false) {
          stream.pause();
          res.once('drain', () => stream.resume());
        }
      });
      stream.on('end', () => end.call(res));
      stream.on('error', (err) => {
        req.log?.error?.('[compression]', err);
        res.destroy(err);
      });
      stream.on('drain', () => res.emit('drain'));
    }

    res.writeHead = function (status, ...rest) {
      // Headers may be passed here instead of via setHeader: apply them first.
      const headers = rest.find((a) => a && typeof a === 'object' && !Array.isArray(a));
      if (headers) for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      res.statusCode = status;
      if (!decided) decide();
      const reason = typeof rest[0] === 'string' ? rest[0] : undefined;
      return reason ? writeHead.call(res, status, reason) : writeHead.call(res, status);
    };

    res.write = function (chunk, enc, cb) {
      if (!res.headersSent) res.writeHead(res.statusCode);
      if (!stream) return write.call(res, chunk, enc, cb);
      return stream.write(typeof chunk === 'string' ? Buffer.from(chunk, typeof enc === 'string' ? enc : 'utf8') : chunk, cb);
    };

    res.end = function (chunk, enc, cb) {
      if (typeof chunk === 'function') [cb, chunk, enc] = [chunk, undefined, undefined];
      else if (typeof enc === 'function') [cb, enc] = [enc, undefined];
      if (!res.headersSent) {
        // Known body size: let small responses skip compression.
        if (chunk !== undefined && chunk !== null && !res.getHeader('Content-Length')) {
          res.setHeader('Content-Length', Buffer.byteLength(chunk, typeof enc === 'string' ? enc : undefined));
        }
        res.writeHead(res.statusCode);
      }
      if (!stream) return end.call(res, chunk, enc, cb);
      if (cb) res.once('finish', cb);
      if (chunk !== undefined && chunk !== null) stream.end(typeof chunk === 'string' ? Buffer.from(chunk, typeof enc === 'string' ? enc : 'utf8') : chunk);
      else stream.end();
      return res;
    };

    next();
  };
}

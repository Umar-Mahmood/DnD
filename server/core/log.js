import util from 'node:util';

// Basic structured logger with the console-like API every module already uses
// (log/info/warn/error/debug). Two formats:
//   'json'  one JSON object per line: { t, level, module, msg, ...fields, err }
//           (default when NODE_ENV=production or LOG_FORMAT=json)
//   'text'  "2026-12-29T10:00:00.000Z WARN  [module] message {fields}"
// A leading "[name]" tag in the message becomes the `module` field. A plain
// object argument is merged into the fields; an Error becomes `err`
// (message + stack). LOG_LEVEL = debug | info | warn | error (default info).

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger({
  format = process.env.LOG_FORMAT || (process.env.NODE_ENV === 'production' ? 'json' : 'text'),
  level = process.env.LOG_LEVEL || 'info',
  out = process.stdout,
  err = process.stderr,
  base = {},
} = {}) {
  const min = LEVELS[level] ?? LEVELS.info;

  function write(lvl, args) {
    if (LEVELS[lvl] < min) return;
    const fields = { ...base };
    const parts = [];
    let error = null;
    for (const a of args) {
      if (a instanceof Error) error = a;
      else if (a && typeof a === 'object' && !Array.isArray(a) && Object.getPrototypeOf(a) === Object.prototype) Object.assign(fields, a);
      else parts.push(typeof a === 'string' ? a : util.inspect(a, { depth: 3, breakLength: Infinity }));
    }
    let msg = parts.join(' ');
    const tag = /^\[([\w:.-]{1,40})\]\s*/.exec(msg);
    if (tag && !fields.module) {
      fields.module = tag[1];
      msg = msg.slice(tag[0].length);
    }
    const stream = LEVELS[lvl] >= LEVELS.warn ? err : out;
    if (format === 'json') {
      const rec = { t: new Date().toISOString(), level: lvl, ...fields, msg };
      if (error) rec.err = { message: error.message, name: error.name, code: error.code, stack: error.stack };
      let line;
      try {
        line = JSON.stringify(rec);
      } catch {
        line = JSON.stringify({ t: rec.t, level: lvl, module: fields.module, msg });
      }
      stream.write(`${line}\n`);
    } else {
      const { module: mod, ...rest } = fields;
      const extra = Object.keys(rest).length ? ` ${util.inspect(rest, { depth: 3, breakLength: Infinity })}` : '';
      const stack = error ? `\n${error.stack ?? error.message}` : '';
      stream.write(`${new Date().toISOString()} ${lvl.toUpperCase().padEnd(5)} ${mod ? `[${mod}] ` : ''}${msg}${extra}${stack}\n`);
    }
  }

  const logger = {
    debug: (...a) => write('debug', a),
    info: (...a) => write('info', a),
    log: (...a) => write('info', a),
    warn: (...a) => write('warn', a),
    error: (...a) => write('error', a),
    /** A logger that adds `fields` to every record. */
    child: (fields) => createLogger({ format, level, out, err, base: { ...base, ...fields } }),
  };
  return logger;
}

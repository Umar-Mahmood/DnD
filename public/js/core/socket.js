/**
 * Thin wrapper around the socket.io client (loaded globally from
 * /socket.io/socket.io.js).
 *
 *   await socket.request('token:add', { name })  // resolves with the ack, rejects Error(ack.error)
 *   socket.send('token:move', { id, x, y })      // fire-and-forget
 *   const off = socket.on('token:moved', fn)
 */
export function createSocket() {
  if (typeof window.io !== 'function') throw new Error('socket.io client failed to load');
  const raw = window.io({ transports: ['websocket', 'polling'], reconnectionDelayMax: 4000 });

  return {
    raw,
    get connected() {
      return raw.connected;
    },
    request(event, data = {}, { timeout = 10000 } = {}) {
      return new Promise((resolve, reject) => {
        raw.timeout(timeout).emit(event, data, (err, res) => {
          if (err) return reject(new Error('Server did not respond'));
          if (!res?.ok) return reject(Object.assign(new Error(res?.error || 'Request failed'), res?.code ? { code: res.code } : {}));
          resolve(res);
        });
      });
    },
    send(event, data = {}) {
      raw.emit(event, data);
    },
    on(event, fn) {
      raw.on(event, fn);
      return () => raw.off(event, fn);
    },
  };
}

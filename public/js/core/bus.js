/**
 * Minimal event bus for client modules.
 *   const off = bus.on('map:changed', fn); off();
 */
export function createBus() {
  const listeners = new Map();
  return {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    once(event, fn) {
      const off = this.on(event, (...args) => {
        off();
        fn(...args);
      });
      return off;
    },
    emit(event, ...args) {
      for (const fn of [...(listeners.get(event) ?? [])]) {
        try {
          fn(...args);
        } catch (err) {
          console.error(`[bus] listener for "${event}" failed`, err);
        }
      }
    },
  };
}

// localStorage-backed identity: display name, per-room secret keys, recent rooms.
const PREFIX = 'rollhaven:';

function read(key, fallback) {
  try {
    const v = localStorage.getItem(PREFIX + key);
    return v === null ? fallback : JSON.parse(v);
  } catch {
    return fallback;
  }
}
function write(key, value) {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    /* storage full or disabled: identity simply won't persist */
  }
}

export const store = {
  getName: () => read('name', ''),
  setName: (name) => write('name', name),
  getKey: (code) => read(`key:${code}`, null),
  setKey: (code, key) => write(`key:${code}`, key),
  recentRooms: () => read('recent', []),
  rememberRoom(room, role) {
    const list = read('recent', []).filter((r) => r.code !== room.code);
    list.unshift({ code: room.code, name: room.name, role, ts: Date.now() });
    write('recent', list.slice(0, 8));
  },
  forgetRoom(code) {
    write('recent', read('recent', []).filter((r) => r.code !== code));
  },
};

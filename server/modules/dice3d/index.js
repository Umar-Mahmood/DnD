// 3D dice (F-014): the only server state is each player's dice colour theme,
// so everyone sees Borin's dice in Borin's colours. Rolls themselves are not
// touched here: the client animates the roll messages chat already delivers
// (filtered per viewer), and the result is always the server's crypto roll.
//
// Client -> server
//   dice3d:theme  { theme }               pick your dice theme (a theme id)
// Server -> client
//   dice3d:themes { [playerId]: themeId } on sync
//   dice3d:theme  { playerId, theme }     when someone changes theirs

const NS = 'dice3d';
/** Theme ids are defined by the client; the server only checks their shape. */
const THEME_RE = /^[a-z][a-z0-9-]{1,23}$/;

export function register({ rooms, UserError }) {
  const themesOf = (code) => rooms.getState(code, NS, null)?.themes ?? {};

  rooms.onSync(({ socket, room }) => {
    const all = themesOf(room.code);
    const out = {};
    // Only players of this room (state may hold departed players: harmless, but skip them).
    for (const id of room.players.keys()) if (all[id]) out[id] = all[id];
    socket.emit('dice3d:themes', out);
  });

  rooms.on('dice3d:theme', { rate: 2 }, ({ room, player, data }) => {
    const theme = typeof data.theme === 'string' ? data.theme : '';
    if (!THEME_RE.test(theme)) throw new UserError('Unknown dice theme');
    if (themesOf(room.code)[player.id] === theme) return { theme };
    rooms.mutate(room.code, NS, { themes: {} }, (state) => {
      state.themes ??= {};
      state.themes[player.id] = theme;
    });
    rooms.emit(room.code, 'dice3d:theme', { playerId: player.id, theme });
    return { theme };
  });
}

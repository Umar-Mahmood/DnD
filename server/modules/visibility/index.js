// Shared "may this player see that spot of the map?" check (QA O11).
//
// Fog of war is the same for every player; token vision (lighting, F-045) is
// per player. Modules that hide GM content by position (measure templates,
// drawings, pings and lasers, journal pins) ask here, so fog and vision are
// applied the same way everywhere:
//
//   services.visibility.pointVisibleTo(code, mapId, player, where, { memory })
//     where: { x, y } | [x, y] | [[x, y], ...] (visible if ANY point is) |
//            { x, y, w, h } rect (its centre, corners and edge midpoints)
//     A point is visible when fog has revealed it AND vision sees it (scenes
//     with vision on). `memory: true` (static content: drawings, pins) also
//     accepts cells the player has explored. GMs see everything.
//   services.visibility.hides(code, mapId)  is fog or vision on for the map?
//
// Domain event 'visibility:changed' { roomCode, mapId, playerIds|null } fires
// after fog changes ('fog:changed') and vision changes ('lighting:changed').
// It can fire for every step of a token drag, so listeners re-check in
// batches (debounced) and send per-player differences.

export const order = 151; // after fog (110) and lighting (150); both are looked up lazily anyway

export function register({ rooms, events, services }) {
  const RECT_STEPS = [0, 0.5, 1];

  function pointsOf(where) {
    if (Array.isArray(where)) return typeof where[0] === 'number' ? [where] : where;
    if (where && 'w' in where && 'h' in where) {
      const out = [];
      for (const fx of RECT_STEPS) for (const fy of RECT_STEPS) out.push([where.x + where.w * fx, where.y + where.h * fy]);
      return out;
    }
    return where ? [[where.x, where.y]] : [];
  }

  function pointVisibleTo(code, mapId, player, where, { memory = false } = {}) {
    if (!player || rooms.isGM(player)) return true;
    if (!mapId) return true;
    const fog = services.fog?.isRevealed;
    const sight = services.lighting?.pointInSight;
    const vision = !!sight && services.lighting.enabled?.(code, mapId) !== false;
    for (const [x, y] of pointsOf(where)) {
      if (fog && !fog(code, mapId, x, y)) continue;
      if (vision && !sight(code, mapId, player, x, y, { memory })) continue;
      return true;
    }
    return false;
  }

  function hides(code, mapId) {
    if (!mapId) return false;
    if (services.lighting?.enabled?.(code, mapId)) return true;
    if (!services.fog) return false;
    const fog = rooms.getState(code, 'fog', null);
    const rec = fog?.maps?.[mapId];
    return rec ? !!rec.enabled : fog?.defaultEnabled !== false;
  }

  events.on('fog:changed', ({ roomCode, mapId }) => events.emit('visibility:changed', { roomCode, mapId: mapId ?? null, playerIds: null }));
  events.on('lighting:changed', ({ roomCode, mapId, playerIds }) => events.emit('visibility:changed', { roomCode, mapId, playerIds: playerIds ?? null }));

  services.visibility = { pointVisibleTo, hides };
}

// Pure logic for the 3D dice animation (F-014): polyhedron geometry, face
// numbering, "which face is up" orientation maths, a small seeded physics
// simulation and the visibility gate that decides what a viewer may animate.
//
// No DOM here: the renderer (dice3d.js) and the tests (test/dice3d.test.js)
// both import this file.
//
// Coordinate frame: X right, Y up (screen up), Z towards the viewer (out of
// the table). A die "shows" a value when that face's normal points along +Z
// (for a d4: when that vertex points along +Z).
//
// The animation NEVER decides a result. Dice are simulated freely and the
// whole trajectory is then re-oriented by one constant rotation so that the
// last frame is exactly the server's result (see simulateThrow).

/** Die sizes we can draw. d100 is drawn as two d10s (tens + units). */
export const SUPPORTED_SIDES = Object.freeze([4, 6, 8, 10, 12, 20, 100]);
/** A roll with more dice than this is not animated (chat shows it at once). */
export const MAX_ANIMATED_DICE = 20;

// ------------------------------------------------------------------ vectors

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const norm = (a) => {
  const l = len(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
export const vec = { sub, add, scale, dot, cross, len, norm };

// -------------------------------------------------------------- quaternions
// [w, x, y, z]; q rotates v as q v q*.

export function qAxisAngle(axis, angle) {
  const [x, y, z] = norm(axis);
  const s = Math.sin(angle / 2);
  return [Math.cos(angle / 2), x * s, y * s, z * s];
}

export function qMul(a, b) {
  return [
    a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
    a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
    a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
  ];
}

export const qConj = (q) => [q[0], -q[1], -q[2], -q[3]];

export function qNormalize(q) {
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
}

/** Rotate vector v by unit quaternion q. */
export function qRotate(q, v) {
  const [w, x, y, z] = q;
  // t = 2 * (q.xyz × v); v' = v + w t + q.xyz × t
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)];
}

/** Quaternion from a row-major 3x3 rotation matrix. */
function qFromMatrix(m) {
  const [m00, m01, m02, m10, m11, m12, m20, m21, m22] = m;
  const tr = m00 + m11 + m22;
  let q;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    q = [0.25 * s, (m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s];
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    q = [(m21 - m12) / s, 0.25 * s, (m01 + m10) / s, (m02 + m20) / s];
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    q = [(m02 - m20) / s, (m01 + m10) / s, 0.25 * s, (m12 + m21) / s];
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    q = [(m10 - m01) / s, (m02 + m20) / s, (m12 + m21) / s, 0.25 * s];
  }
  return qNormalize(q);
}

/** Normalised linear interpolation along the shorter arc (fine for 1/60 s steps). */
export function qNlerp(a, b, t) {
  const s = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3] < 0 ? -1 : 1;
  return qNormalize([a[0] + (s * b[0] - a[0]) * t, a[1] + (s * b[1] - a[1]) * t, a[2] + (s * b[2] - a[2]) * t, a[3] + (s * b[3] - a[3]) * t]);
}

// ----------------------------------------------------------------- geometry

const PHI = (1 + Math.sqrt(5)) / 2;
const EPS = 1e-6;

function rawVertices(kind) {
  const out = [];
  const pm = [1, -1];
  switch (kind) {
    case 4:
      return [
        [1, 1, 1],
        [1, -1, -1],
        [-1, 1, -1],
        [-1, -1, 1],
      ];
    case 6:
      for (const x of pm) for (const y of pm) for (const z of pm) out.push([x, y, z]);
      return out;
    case 8:
      return [
        [1, 0, 0],
        [-1, 0, 0],
        [0, 1, 0],
        [0, -1, 0],
        [0, 0, 1],
        [0, 0, -1],
      ];
    case 10: {
      // Pentagonal trapezohedron: two apexes and a zig-zag ring. The ring
      // height makes every kite planar: apex = h (1 + cos36°) / (1 − cos36°).
      const c36 = Math.cos(Math.PI / 5);
      const h = (1 - c36) / (1 + c36);
      out.push([0, 0, 1], [0, 0, -1]);
      for (let k = 0; k < 10; k++) {
        const a = (k * Math.PI) / 5;
        out.push([Math.cos(a), Math.sin(a), k % 2 ? -h : h]);
      }
      return out;
    }
    case 12: {
      const i = 1 / PHI;
      for (const x of pm) for (const y of pm) for (const z of pm) out.push([x, y, z]);
      for (const a of pm) for (const b of pm) out.push([0, a * i, b * PHI], [a * i, b * PHI, 0], [a * PHI, 0, b * i]);
      return out;
    }
    case 20:
      for (const a of pm) for (const b of pm) out.push([0, a, b * PHI], [a, b * PHI, 0], [a * PHI, 0, b]);
      return out;
    default:
      throw new Error(`No geometry for d${kind}`);
  }
}

/** Faces of the convex hull of `verts` (brute force; ≤ 20 vertices, run once). */
function hullFaces(verts) {
  const faces = [];
  const n = verts.length;
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++)
      for (let k = j + 1; k < n; k++) {
        let normal = cross(sub(verts[j], verts[i]), sub(verts[k], verts[i]));
        if (len(normal) < EPS) continue;
        normal = norm(normal);
        let d = dot(normal, verts[i]);
        let above = 0;
        let below = 0;
        for (const v of verts) {
          const s = dot(normal, v) - d;
          if (s > 1e-6) above++;
          else if (s < -1e-6) below++;
        }
        if (above && below) continue;
        if (above) {
          normal = scale(normal, -1);
          d = -d;
        }
        if (faces.some((f) => dot(f.normal, normal) > 1 - 1e-6)) continue;
        const idx = [];
        verts.forEach((v, m) => {
          if (Math.abs(dot(normal, v) - d) < 1e-6) idx.push(m);
        });
        faces.push({ normal, idx });
      }
  // Order each face's corners counter-clockwise as seen from outside.
  for (const f of faces) {
    const c = scale(f.idx.reduce((s, m) => add(s, verts[m]), [0, 0, 0]), 1 / f.idx.length);
    const a = norm(sub(verts[f.idx[0]], c));
    const b = cross(f.normal, a);
    f.idx.sort((p, q) => {
      const vp = sub(verts[p], c);
      const vq = sub(verts[q], c);
      return Math.atan2(dot(b, vp), dot(a, vp)) - Math.atan2(dot(b, vq), dot(a, vq));
    });
    f.centroid = c;
  }
  // Deterministic order: top to bottom, then by azimuth.
  faces.sort((f, g) => g.normal[2] - f.normal[2] || Math.atan2(f.normal[1], f.normal[0]) - Math.atan2(g.normal[1], g.normal[0]));
  return faces;
}

/** In-plane "text up" direction for a face (unit, perpendicular to its normal). */
function textUp(face, verts) {
  const c = face.centroid;
  const dists = face.idx.map((m) => len(sub(verts[m], c)));
  const max = Math.max(...dists);
  const regular = dists.every((d) => Math.abs(d - max) < 1e-6);
  if (regular && face.idx.length === 4) {
    // Squares: point at an edge so the number sits square on the face.
    return norm(sub(scale(add(verts[face.idx[0]], verts[face.idx[1]]), 0.5), c));
  }
  // Triangles, pentagons: a corner. Kites (d10): the far (apex) corner.
  return norm(sub(verts[face.idx[dists.indexOf(max)]], c));
}

/** Smallest distance from the face centre to an edge: sizes the numbers. */
function inradius(face, verts) {
  let best = Infinity;
  const c = face.centroid;
  for (let k = 0; k < face.idx.length; k++) {
    const p = verts[face.idx[k]];
    const q = verts[face.idx[(k + 1) % face.idx.length]];
    const e = norm(sub(q, p));
    const v = sub(c, p);
    best = Math.min(best, len(sub(v, scale(e, dot(v, e)))));
  }
  return best;
}

/** Label shown for a value on a die kind. */
export function faceLabel(kind, value) {
  if (kind === 'd10') return value === 10 ? '0' : String(value);
  if (kind === 'd100t') return value === 10 ? '00' : `${value}0`;
  return String(value);
}

const geometryCache = new Map();

/**
 * Geometry of a die kind: 'd4' 'd6' 'd8' 'd10' 'd12' 'd20' or 'd100t' (the
 * tens die of a d100, a d10 labelled 00–90). Vertices are scaled to a
 * circumradius of 1.
 *
 * { kind, sides, verts, faces: [{ idx, normal, centroid, up, value, label, inradius }],
 *   vertexValues (d4 only: the value each vertex shows when it points up) }
 */
export function geometry(kind) {
  if (geometryCache.has(kind)) return geometryCache.get(kind);
  const sides = kind === 'd100t' ? 10 : Number(kind.slice(1));
  let verts = rawVertices(sides);
  const r = Math.max(...verts.map(len));
  verts = verts.map((v) => scale(v, 1 / r));
  const faces = hullFaces(verts);
  for (const f of faces) {
    f.up = textUp(f, verts);
    f.inradius = inradius(f, verts);
  }

  let vertexValues = null;
  if (sides === 4) {
    // A d4 is read at its top corner: every corner carries one value, printed
    // near that corner on each of the three faces that meet there.
    vertexValues = verts.map((_, m) => m + 1);
  } else {
    // Opposite faces add up to sides + 1, as on real dice.
    let low = 1;
    for (const f of faces) {
      if (f.value) continue;
      const opp = faces.find((g) => !g.value && g !== f && dot(g.normal, f.normal) < -1 + 1e-6);
      f.value = low;
      if (opp) opp.value = sides + 1 - low;
      low++;
    }
    for (const f of faces) f.label = faceLabel(kind, f.value);
  }
  const geo = Object.freeze({ kind, sides, verts, faces, vertexValues });
  geometryCache.set(kind, geo);
  return geo;
}

/** The local direction that must point up (+Z) for `value` to show. */
export function upVectorFor(geo, value) {
  if (geo.vertexValues) {
    const m = geo.vertexValues.indexOf(value);
    if (m < 0) throw new RangeError(`${geo.kind} has no value ${value}`);
    const n = norm(geo.verts[m]);
    // Reference "up on screen" for the d4: towards the next corner.
    const other = geo.verts[(m + 1) % geo.verts.length];
    const ref = norm(sub(other, scale(n, dot(other, n))));
    return { n, ref };
  }
  const face = geo.faces.find((f) => f.value === value);
  if (!face) throw new RangeError(`${geo.kind} has no value ${value}`);
  return { n: face.normal, ref: face.up };
}

/**
 * Orientation (unit quaternion) at which `value` shows: its face normal (or
 * d4 corner) points to +Z and its text reads upright, turned by `yaw` radians.
 */
export function orientationFor(geo, value, yaw = 0) {
  const { n, ref } = upVectorFor(geo, value);
  const a = ref;
  const b = cross(n, a);
  const a2 = [-Math.sin(yaw), Math.cos(yaw), 0];
  const n2 = [0, 0, 1];
  const b2 = cross(n2, a2);
  // R = W · Lᵀ with L = [a b n] and W = [a2 b2 n2] (columns).
  const m = [];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) m.push(a2[i] * a[j] + b2[i] * b[j] + n2[i] * n[j]);
  return qFromMatrix(m);
}

/** The value a die shows at orientation q (the face or corner nearest +Z). */
export function topValue(geo, q) {
  if (geo.vertexValues) {
    let best = -Infinity;
    let value = null;
    geo.verts.forEach((v, m) => {
      const z = qRotate(q, v)[2];
      if (z > best) {
        best = z;
        value = geo.vertexValues[m];
      }
    });
    return value;
  }
  let best = -Infinity;
  let value = null;
  for (const f of geo.faces) {
    const z = qRotate(q, f.normal)[2];
    if (z > best) {
      best = z;
      value = f.value;
    }
  }
  return value;
}

/** d100 value (1–100) as the two d10s showing it: tens die '00'–'90' + units die '0'–'9'. */
export function splitPercentile(value) {
  const v = Math.trunc(value);
  if (!(v >= 1 && v <= 100)) throw new RangeError('d100 value must be 1-100');
  const tens = Math.floor((v % 100) / 10); // 100 → 00 + 0
  const units = v % 10;
  return { tens: tens === 0 ? 10 : tens, units: units === 0 ? 10 : units };
}

/** Inverse of splitPercentile, from the die values (10 meaning '00' / '0'). */
export function joinPercentile(tensValue, unitsValue) {
  const t = tensValue % 10;
  const u = unitsValue % 10;
  const v = t * 10 + u;
  return v === 0 ? 100 : v;
}

// --------------------------------------------------------------------- rng

/** Small seeded PRNG (mulberry32): same seed, same throw, on every client. */
export function rng(seed) {
  let a = seed >>> 0 || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashSeed(...parts) {
  let h = 2166136261;
  for (const ch of parts.join('|')) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// ---------------------------------------------------------- visibility gate

/** Dice groups of an expression such as "2d20kh1+1d4" (for sealed blind rolls). */
export function diceFromExpression(expression, cap = MAX_ANIMATED_DICE) {
  const out = [];
  const re = /(\d*)d(\d+|%)/gi;
  let m;
  while ((m = re.exec(String(expression ?? ''))) && out.length <= cap) {
    const count = Math.min(m[1] ? Number(m[1]) : 1, cap + 1);
    const sides = m[2] === '%' ? 100 : Number(m[2]);
    for (let i = 0; i < count && out.length <= cap; i++) out.push(sides);
  }
  return out;
}

function diceFor(sides, value, extra) {
  if (sides === 100) {
    const { tens, units } = value == null ? { tens: null, units: null } : splitPercentile(value);
    return [
      { kind: 'd100t', sides: 100, value: tens, ...extra },
      { kind: 'd10', sides: 100, value: units, ...extra, pair: true },
    ];
  }
  return [{ kind: `d${sides}`, sides, value, ...extra }];
}

/**
 * What may `viewer` animate for a chat roll message, as the server delivered
 * it to them? The server already filters what each client receives; this is
 * the client-side gate on top of it, and it fails closed:
 *
 *   mode 'full'    real dice landing on the real values
 *   mode 'sealed'  the viewer's own blind roll: dice tumble but carry no
 *                  numbers and no total (the message has none to give)
 *   mode 'none'    nothing to animate (not a roll, hidden, settings, too many dice)
 *
 * Returns { mode, reason?, dice: [{ kind, sides, value, kept, exploded, crit? }], total, crit }.
 */
export function planRoll(msg, { meId = null, showOthers = true, maxDice = MAX_ANIMATED_DICE } = {}) {
  const none = (reason) => ({ mode: 'none', reason, dice: [], total: null, crit: null });
  if (!msg || msg.kind !== 'roll') return none('not-a-roll');
  const mine = !!msg.author && msg.author.id === meId;
  if (!mine && !showOthers) return none('others-off');

  const roll = msg.roll;
  if (msg.hidden || !roll || !Array.isArray(roll.terms)) {
    // Only the author of a blind roll gets a redacted copy; anything else
    // without terms is not ours to show.
    if (!mine || !msg.hidden) return none('hidden');
    const sides = diceFromExpression(roll?.expression, maxDice);
    if (sides.length > maxDice) return none('too-many');
    const dice = sides.filter((s) => SUPPORTED_SIDES.includes(s)).flatMap((s) => diceFor(s, null, { kept: true, exploded: false }));
    if (!dice.length) return none('unsupported');
    if (dice.length > maxDice) return none('too-many');
    return { mode: 'sealed', dice, total: null, crit: null };
  }

  const dice = [];
  let count = 0;
  for (const term of roll.terms) {
    if (term?.kind !== 'dice' || !Array.isArray(term.rolls)) continue;
    const sides = Number(term.sides);
    for (const r of term.rolls) {
      count++;
      if (!SUPPORTED_SIDES.includes(sides)) continue;
      const value = Number(r?.value);
      if (!Number.isInteger(value) || value < 1 || value > sides) continue; // malformed: skip, never guess
      dice.push(...diceFor(sides, value, { kept: r.kept !== false, exploded: !!r.exploded }));
    }
  }
  if (count > maxDice || dice.length > maxDice) return none('too-many');
  if (!dice.length) return none('unsupported');

  const crit = roll.crit === 'success' || roll.crit === 'fail' ? roll.crit : null;
  if (crit) {
    const d20 = dice.find((d) => d.sides === 20 && d.kept);
    if (d20) d20.crit = crit;
  }
  return { mode: 'full', dice, total: Number.isFinite(roll.total) ? roll.total : null, crit };
}

// ----------------------------------------------------------------- physics

/**
 * Simulate a throw and bake a trajectory per die that ends exactly on its
 * target value. Pure and deterministic for a given seed.
 *
 *   dice     [{ kind, value | null }]   value null = any face (sealed dice)
 *   width, height   table area in px (world units)
 *   radius   die radius in px
 *   seed     integer
 *   target   optional { x, y } landing centre (world coords, Y up)
 *
 * Returns { fps, steps, duration, dice: [{ kind, value, frames: Float32Array(steps*7) }] }
 * with frames laid out as x, y, z, qw, qx, qy, qz per step.
 */
export function simulateThrow({ dice, width, height, radius, seed = 1, target = null, maxSeconds = 4.5 }) {
  const rand = rng(seed);
  const R = radius;
  const fps = 60;
  const dt = 1 / fps;
  const g = R * 95;
  const W = Math.max(width, R * 4);
  const H = Math.max(height, R * 4);
  const center = target ?? { x: W / 2 + (rand() - 0.5) * W * 0.2, y: H / 2 + (rand() - 0.5) * H * 0.2 };

  // Thrown in from one side of the table, as if from the roller's hand.
  const side = Math.floor(rand() * 3); // 0 left, 1 right, 2 bottom
  const bodies = dice.map((d, i) => {
    const spread = (i - (dice.length - 1) / 2) * R * 1.3;
    let x;
    let y;
    if (side === 0) [x, y] = [R * 1.2, center.y + spread * 0.8 + (rand() - 0.5) * R];
    else if (side === 1) [x, y] = [W - R * 1.2, center.y + spread * 0.8 + (rand() - 0.5) * R];
    else [x, y] = [center.x + spread + (rand() - 0.5) * R, R * 1.2];
    x = Math.min(W - R, Math.max(R, x));
    y = Math.min(H - R, Math.max(R, y));
    const tx = center.x + (rand() - 0.5) * R * 3 + spread * 0.4;
    const ty = center.y + (rand() - 0.5) * R * 3;
    const k = 1.55 + rand() * 0.35;
    const axis = norm([rand() - 0.5, rand() - 0.5, rand() - 0.5]);
    const spin = 14 + rand() * 12;
    return {
      p: [x, y, R * (2.5 + rand() * 1.5)],
      v: [(tx - x) * k, (ty - y) * k, R * (3 + rand() * 4)],
      w: scale(axis, spin),
      q: qNormalize([rand() - 0.5, rand() - 0.5, rand() - 0.5, rand() - 0.5]),
      grounded: false,
      stopped: false,
    };
  });

  const maxSteps = Math.round(maxSeconds * fps);
  const traj = bodies.map(() => []);
  let steps = 0;
  for (; steps < maxSteps; steps++) {
    for (let i = 0; i < bodies.length; i++) {
      const b = bodies[i];
      traj[i].push(b.p[0], b.p[1], b.p[2], b.q[0], b.q[1], b.q[2], b.q[3]);
    }
    if (bodies.every((b) => b.stopped)) {
      steps++;
      break;
    }
    for (const b of bodies) {
      if (b.stopped) continue;
      // vertical
      if (!b.grounded) {
        b.v[2] -= g * dt;
        b.p[2] += b.v[2] * dt;
        if (b.p[2] <= R) {
          b.p[2] = R;
          if (Math.abs(b.v[2]) < R * 4) {
            b.v[2] = 0;
            b.grounded = true;
          } else {
            b.v[2] = -b.v[2] * 0.42;
            // A bounce knocks the die about a little.
            b.w = add(b.w, [(rand() - 0.5) * 8, (rand() - 0.5) * 8, (rand() - 0.5) * 4]);
            b.v[0] *= 0.86;
            b.v[1] *= 0.86;
          }
        }
      }
      // horizontal friction: rolling resistance on the table, a little air drag
      const speed = Math.hypot(b.v[0], b.v[1]);
      if (b.grounded) {
        const decel = Math.min(speed, (R * 5 + speed * 1.9) * dt);
        if (speed > 0) {
          b.v[0] -= (b.v[0] / speed) * decel;
          b.v[1] -= (b.v[1] / speed) * decel;
        }
      } else {
        b.v[0] *= Math.exp(-0.15 * dt);
        b.v[1] *= Math.exp(-0.15 * dt);
      }
      b.p[0] += b.v[0] * dt;
      b.p[1] += b.v[1] * dt;
      // table edges
      if (b.p[0] < R) [b.p[0], b.v[0]] = [R, Math.abs(b.v[0]) * 0.55];
      if (b.p[0] > W - R) [b.p[0], b.v[0]] = [W - R, -Math.abs(b.v[0]) * 0.55];
      if (b.p[1] < R) [b.p[1], b.v[1]] = [R, Math.abs(b.v[1]) * 0.55];
      if (b.p[1] > H - R) [b.p[1], b.v[1]] = [H - R, -Math.abs(b.v[1]) * 0.55];
      // spin: on the table a die rolls with its motion (ω = Z × v / R)
      if (b.grounded) {
        const roll = scale(cross([0, 0, 1], [b.v[0], b.v[1], 0]), 1 / R);
        const blend = 1 - Math.exp(-10 * dt);
        b.w = add(scale(b.w, 1 - blend), scale(roll, blend));
      } else {
        b.w = scale(b.w, Math.exp(-0.4 * dt));
      }
      const wl = len(b.w);
      if (wl > 1e-6) b.q = qNormalize(qMul(qAxisAngle(b.w, wl * dt), b.q));
      if (b.grounded && Math.hypot(b.v[0], b.v[1]) < R * 0.12) {
        b.v = [0, 0, 0];
        b.w = [0, 0, 0];
        b.stopped = true;
      }
    }
    // Dice knock into each other (equal masses, flat on the table).
    for (let i = 0; i < bodies.length; i++)
      for (let j = i + 1; j < bodies.length; j++) {
        const a = bodies[i];
        const c = bodies[j];
        const dx = c.p[0] - a.p[0];
        const dy = c.p[1] - a.p[1];
        const d = Math.hypot(dx, dy);
        const min = R * 1.75;
        if (d >= min || d < 1e-6) continue;
        const nx = dx / d;
        const ny = dy / d;
        const push = (min - d) / 2;
        a.p[0] -= nx * push;
        a.p[1] -= ny * push;
        c.p[0] += nx * push;
        c.p[1] += ny * push;
        const rel = (c.v[0] - a.v[0]) * nx + (c.v[1] - a.v[1]) * ny;
        if (rel < 0) {
          const imp = -rel * 0.75;
          a.v[0] -= nx * imp;
          a.v[1] -= ny * imp;
          c.v[0] += nx * imp;
          c.v[1] += ny * imp;
          if (a.stopped) a.stopped = false;
          if (c.stopped) c.stopped = false;
        }
      }
    // A push from a neighbour never moves a die off the table.
    for (const b of bodies) {
      b.p[0] = Math.min(W - R, Math.max(R, b.p[0]));
      b.p[1] = Math.min(H - R, Math.max(R, b.p[1]));
    }
  }

  // Re-orient each trajectory by one constant (body-frame) rotation so the
  // last frame shows the target value: Q'(t) = Q(t) · C, C = Q(T)⁻¹ · Q_target.
  // The world-space spin is unchanged, so the motion stays physical.
  const out = dice.map((d, i) => {
    const geo = geometry(d.kind);
    const raw = traj[i];
    const n = raw.length / 7;
    const last = (n - 1) * 7;
    const qEnd = [raw[last + 3], raw[last + 4], raw[last + 5], raw[last + 6]];
    const value = d.value ?? (geo.vertexValues ? geo.vertexValues : geo.faces.map((f) => f.value))[Math.floor(rand() * geo.sides)];
    const qTarget = orientationFor(geo, value, (rand() - 0.5) * 0.9);
    const C = qMul(qConj(qEnd), qTarget);
    const frames = new Float32Array(steps * 7);
    for (let s = 0; s < steps; s++) {
      const o = Math.min(s, n - 1) * 7;
      const q = qNormalize(qMul([raw[o + 3], raw[o + 4], raw[o + 5], raw[o + 6]], C));
      frames.set([raw[o], raw[o + 1], s === steps - 1 ? R : raw[o + 2], q[0], q[1], q[2], q[3]], s * 7);
    }
    // Exact final pose (no float drift from the composition above).
    frames.set(qTarget, (steps - 1) * 7 + 3);
    return { kind: d.kind, value, frames };
  });

  return { fps, steps, duration: (steps - 1) / fps, dice: out };
}

/** Pose of die `d` at time t (seconds), interpolated between frames. */
export function poseAt(sim, d, t) {
  const f = Math.max(0, Math.min(sim.steps - 1, t * sim.fps));
  const i = Math.floor(f);
  const j = Math.min(sim.steps - 1, i + 1);
  const u = f - i;
  const A = d.frames;
  const a = i * 7;
  const b = j * 7;
  return {
    p: [A[a] + (A[b] - A[a]) * u, A[a + 1] + (A[b + 1] - A[a + 1]) * u, A[a + 2] + (A[b + 2] - A[a + 2]) * u],
    q: u === 0 ? [A[a + 3], A[a + 4], A[a + 5], A[a + 6]] : qNlerp([A[a + 3], A[a + 4], A[a + 5], A[a + 6]], [A[b + 3], A[b + 4], A[b + 5], A[b + 6]], u),
  };
}

// Pure geometry for the ruler and AoE templates (F-005).
//
// No DOM or canvas here, so node:test can import this file directly
// (test/measure.test.js). It is a helper of measure.js; it is NOT listed in
// index.json.
//
// Units: world coordinates are map pixels. Distances shown to players are in
// feet: `feetPerSquare` feet per grid cell of `grid.size` pixels.

// Grid modes (F-035): hex grids count hex steps and highlight hexes, gridless
// scenes measure straight lines (grid.size = px per square) and highlight
// nothing. The square code paths are unchanged.
import { isHex, isGridless, pixelToHex, hexToPixel, hexStepsBetween, hexesWhere, nearestHexVertex, nearestHexPoint } from './hex-geometry.js';

export const SHAPES = ['cone', 'line', 'sphere', 'cube', 'cylinder'];

/** Diagonal rules: 5e PHB (every diagonal 5 ft), DMG variant (5/10/5...), straight-line distance. */
export const DIAGONAL_RULES = ['5', '5105', 'euclid'];

export const DEFAULT_SETTINGS = Object.freeze({ feetPerSquare: 5, diagonal: '5' });

export const SHAPE_INFO = Object.freeze({
  cone: { label: 'Cone', sizeLabel: 'Length', defaultSize: 15, icon: '◭' },
  line: { label: 'Line', sizeLabel: 'Length', defaultSize: 30, icon: '▬' },
  sphere: { label: 'Sphere', sizeLabel: 'Radius', defaultSize: 20, icon: '◯' },
  cube: { label: 'Cube', sizeLabel: 'Side', defaultSize: 10, icon: '▢' },
  cylinder: { label: 'Cylinder', sizeLabel: 'Radius', defaultSize: 10, icon: '⌭' },
});

const EPS = 1e-6;

/** Grid cell containing a world point. */
export function cellOf(x, y, grid) {
  return { col: Math.floor((x - grid.offsetX) / grid.size), row: Math.floor((y - grid.offsetY) / grid.size) };
}

export function cellCenter(col, row, grid) {
  return { x: grid.offsetX + (col + 0.5) * grid.size, y: grid.offsetY + (row + 0.5) * grid.size };
}

export function snapToCellCenter(x, y, grid) {
  if (isGridless(grid)) return { x, y };
  if (isHex(grid)) {
    const h = pixelToHex(grid, x, y);
    return hexToPixel(grid, h.q, h.r);
  }
  const c = cellOf(x, y, grid);
  return cellCenter(c.col, c.row, grid);
}

/** Nearest grid intersection. */
export function snapToCorner(x, y, grid) {
  if (isGridless(grid)) return { x, y };
  if (isHex(grid)) return nearestHexVertex(grid, x, y);
  return {
    x: Math.round((x - grid.offsetX) / grid.size) * grid.size + grid.offsetX,
    y: Math.round((y - grid.offsetY) / grid.size) * grid.size + grid.offsetY,
  };
}

/** Nearest grid intersection or cell centre (a half-cell lattice). */
export function snapToHalf(x, y, grid) {
  if (isGridless(grid)) return { x, y };
  if (isHex(grid)) return nearestHexPoint(grid, x, y);
  const h = grid.size / 2;
  return {
    x: Math.round((x - grid.offsetX) / h) * h + grid.offsetX,
    y: Math.round((y - grid.offsetY) / h) * h + grid.offsetY,
  };
}

/** Normalise an angle in degrees into [0, 360). */
export function normAngle(deg) {
  const a = deg % 360;
  return a < 0 ? a + 360 : a;
}

/** Round a distance in feet for display ("12.5", "30"). */
export function formatFeet(ft) {
  const r = Math.round(ft * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

/**
 * Length of a ruler path through `points` (world coordinates).
 *
 * Grid rules measure cell to cell: each point is reduced to the cell it lies
 * in. With the 5/10/5 rule the diagonal count carries over between waypoints,
 * as it does on the table ("every second diagonal costs double").
 *
 * Returns { total, segments: [feet per leg], cumulative: [feet at each point] }.
 */
export function measurePath(points, { grid, feetPerSquare = 5, diagonal = '5' }) {
  const segments = [];
  const cumulative = [0];
  let total = 0;
  let diagonals = 0;
  const useGrid = diagonal !== 'euclid' && grid?.size > 0 && !isGridless(grid);
  const hex = useGrid && isHex(grid);
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    let ft;
    if (hex) {
      ft = hexStepsBetween(grid, a, b) * feetPerSquare; // every hex step is one cell, no diagonals
    } else if (useGrid) {
      const ca = cellOf(a.x, a.y, grid);
      const cb = cellOf(b.x, b.y, grid);
      const dx = Math.abs(cb.col - ca.col);
      const dy = Math.abs(cb.row - ca.row);
      const diag = Math.min(dx, dy);
      const straight = Math.max(dx, dy);
      if (diagonal === '5105') {
        const extra = Math.floor((diagonals + diag) / 2) - Math.floor(diagonals / 2);
        diagonals += diag;
        ft = (straight + extra) * feetPerSquare;
      } else {
        ft = straight * feetPerSquare;
      }
    } else {
      const size = grid?.size > 0 ? grid.size : 70;
      ft = (Math.hypot(b.x - a.x, b.y - a.y) / size) * feetPerSquare;
    }
    segments.push(ft);
    total += ft;
    cumulative.push(total);
  }
  return { total, segments, cumulative };
}

/** Pixels per foot for a grid/scale. */
export function pxPerFoot(grid, feetPerSquare) {
  return (grid?.size > 0 ? grid.size : 70) / (feetPerSquare > 0 ? feetPerSquare : 5);
}

/**
 * Distance (px) from a template's origin to its handle along its axis:
 * cone/line length, sphere/cylinder radius, half a cube side.
 */
export function templateReach(t, ppf) {
  const s = t.size * ppf;
  return t.shape === 'cube' ? s / 2 : s;
}

/** Inverse of templateReach: template size in feet from a handle distance (px). */
export function sizeFromReach(shape, reachPx, ppf) {
  const ft = reachPx / ppf;
  return shape === 'cube' ? ft * 2 : ft;
}

/** Handle position (world) of a template. */
export function templateHandle(t, ppf) {
  const r = templateReach(t, ppf);
  const a = (t.angle * Math.PI) / 180;
  return { x: t.x + Math.cos(a) * r, y: t.y + Math.sin(a) * r };
}

/**
 * Is world point (px, py) inside template t? `ppf` = pixels per foot.
 * Boundaries count as inside (a tiny epsilon absorbs float noise), except
 * the origin of cones and lines.
 *
 *   cone      5e cone: a flat-ended triangle whose width at distance d is d
 *   line      rectangle `size` long and `width` ft wide from the origin
 *   sphere    circle of radius `size` (cylinder: same footprint)
 *   cube      square of side `size` centred on the origin, rotated by angle
 */
export function containsPoint(t, px, py, ppf) {
  const a = (t.angle * Math.PI) / 180;
  const dx = px - t.x;
  const dy = py - t.y;
  const u = dx * Math.cos(a) + dy * Math.sin(a); // along the axis
  const v = -dx * Math.sin(a) + dy * Math.cos(a); // across it
  const s = t.size * ppf;
  const eps = EPS * Math.max(1, s);
  switch (t.shape) {
    // 5e: a cone's or line's point of origin is not part of its area, so the
    // caster's own square (u = 0) is excluded.
    case 'cone':
      return u > eps && u <= s + eps && Math.abs(v) <= u / 2 + eps;
    case 'line': {
      const w = ((t.width ?? 5) * ppf) / 2;
      return u > eps && u <= s + eps && Math.abs(v) <= w + eps;
    }
    case 'sphere':
    case 'cylinder':
      return u * u + v * v <= s * s + eps;
    case 'cube':
      return Math.abs(u) <= s / 2 + eps && Math.abs(v) <= s / 2 + eps;
    default:
      return false;
  }
}

/** World-space bounding box of a template. */
export function templateBounds(t, ppf) {
  const s = t.size * ppf;
  let r;
  if (t.shape === 'cube') r = (s / 2) * Math.SQRT2;
  else if (t.shape === 'line') r = Math.hypot(s, ((t.width ?? 5) * ppf) / 2);
  else if (t.shape === 'cone') r = Math.hypot(s, s / 2);
  else r = s;
  return { x: t.x - r, y: t.y - r, w: r * 2, h: r * 2 };
}

/**
 * Grid cells affected by a template: a cell counts when its centre lies
 * inside the template (the usual VTT reading of "at least half the square").
 * Returns [{ col, row }] (hex grids: [{ q, r }]; gridless: []); stops after
 * `limit` cells.
 */
export function affectedCells(t, grid, feetPerSquare, limit = 40000) {
  if (!grid?.size || isGridless(grid)) return [];
  const ppf = pxPerFoot(grid, feetPerSquare);
  const b = templateBounds(t, ppf);
  // Hex grids: hexes whose centre is inside, as [{ q, r }]. Ring hexes sit exactly on
  // whole-hex radii (a 10 ft sphere reaches 2 hexes), so allow 1% of a cell of slack
  // against stored origins that are rounded to 0.1 px.
  if (isHex(grid)) {
    const loose = { ...t, size: t.size + 0.01 * (feetPerSquare > 0 ? feetPerSquare : 5) };
    return hexesWhere(grid, t.x, t.y, b.w / 2 + grid.size, (x, y) => containsPoint(loose, x, y, ppf), limit);
  }
  const c0 = cellOf(b.x, b.y, grid);
  const c1 = cellOf(b.x + b.w, b.y + b.h, grid);
  const out = [];
  for (let row = c0.row; row <= c1.row; row++) {
    for (let col = c0.col; col <= c1.col; col++) {
      const c = cellCenter(col, row, grid);
      if (containsPoint(t, c.x, c.y, ppf)) {
        out.push({ col, row });
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
}

/**
 * Outline of a template for drawing: { kind: 'circle', x, y, r } or
 * { kind: 'poly', points: [{x,y}...] }.
 */
export function templateOutline(t, ppf) {
  const s = t.size * ppf;
  if (t.shape === 'sphere' || t.shape === 'cylinder') return { kind: 'circle', x: t.x, y: t.y, r: s };
  const a = (t.angle * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const at = (u, v) => ({ x: t.x + u * cos - v * sin, y: t.y + u * sin + v * cos });
  let local;
  if (t.shape === 'cone') local = [[0, 0], [s, -s / 2], [s, s / 2]];
  else if (t.shape === 'line') {
    const w = ((t.width ?? 5) * ppf) / 2;
    local = [[0, -w], [s, -w], [s, w], [0, w]];
  } else {
    const h = s / 2;
    local = [[-h, -h], [h, -h], [h, h], [-h, h]];
  }
  return { kind: 'poly', points: local.map(([u, v]) => at(u, v)) };
}

/** Where a new template's origin snaps to on the grid, by shape. */
export function snapOrigin(shape, x, y, grid, sizeFt, feetPerSquare) {
  if (isGridless(grid)) return { x, y };
  // Hex: lines and cubes start on a hex centre, cones/spheres on a centre or a corner.
  if (isHex(grid)) return shape === 'line' || shape === 'cube' ? snapToCellCenter(x, y, grid) : snapToHalf(x, y, grid);
  if (shape === 'line') return snapToCellCenter(x, y, grid);
  if (shape === 'cube') {
    // Keep the cube's edges on grid lines: odd cell counts centre on a cell, even on a corner.
    const cells = Math.round(sizeFt / feetPerSquare);
    return cells % 2 === 1 ? snapToCellCenter(x, y, grid) : snapToCorner(x, y, grid);
  }
  return snapToHalf(x, y, grid);
}

/** Human summary such as "Cone · 15 ft" or "Line · 60×5 ft". */
export function describeTemplate(t) {
  const info = SHAPE_INFO[t.shape];
  if (!info) return '';
  if (t.shape === 'line') return `${info.label} · ${formatFeet(t.size)}×${formatFeet(t.width ?? 5)} ft`;
  if (t.shape === 'cylinder') return `${info.label} · r ${formatFeet(t.size)} ft, h ${formatFeet(t.height ?? 20)} ft`;
  if (t.shape === 'sphere') return `${info.label} · r ${formatFeet(t.size)} ft`;
  return `${info.label} · ${formatFeet(t.size)} ft`;
}

// Input validation helpers shared by all server modules.
// Every value that arrives from a client (socket payload, HTTP body, query)
// must pass through one of these before it is stored or broadcast.

import { UserError } from './errors.js';

// C0/C1 control characters, zero-width chars and bidi overrides.
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁦-⁩﻿]/g;

/**
 * Normalise a free-text string: strip control characters, collapse
 * whitespace (unless multiline), trim and enforce a max length.
 * Throws UserError if the result is empty and `allowEmpty` is false.
 */
export function cleanString(value, { max = 200, allowEmpty = false, multiline = false, field = 'value' } = {}) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new UserError(`${field} must be text`);
  }
  let s = String(value);
  if (multiline) {
    s = s.replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ');
    s = s.split('\n').map((l) => l.replace(CONTROL_RE, '')).join('\n');
    s = s.replace(/\n{3,}/g, '\n\n');
  } else {
    s = s.replace(CONTROL_RE, '').replace(/\s+/g, ' ');
  }
  s = s.trim();
  if (s.length > max) s = s.slice(0, max).trim();
  if (!s && !allowEmpty) throw new UserError(`${field} is required`);
  return s;
}

/** Display names for players, tokens, rooms. */
export function cleanName(value, field = 'name', max = 32) {
  return cleanString(value, { max, field });
}

/** Parse a finite number and clamp it into [min, max]. */
export function clampNumber(value, min, max, { field = 'number', fallback } = {}) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) {
    if (fallback !== undefined) return fallback;
    throw new UserError(`${field} must be a number`);
  }
  return Math.min(max, Math.max(min, n));
}

export function clampInt(value, min, max, opts) {
  return Math.round(clampNumber(value, min, max, opts));
}

export function bool(value) {
  return value === true || value === 'true' || value === 1 || value === '1';
}

const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
export function cleanColor(value, fallback = '#c9a227') {
  return typeof value === 'string' && COLOR_RE.test(value) ? value.toLowerCase() : fallback;
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export function cleanId(value, field = 'id') {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw new UserError(`Invalid ${field}`);
  return value;
}

const ROOM_CODE_RE = /^[A-Z0-9]{4,12}$/;
export function cleanRoomCode(value) {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!ROOM_CODE_RE.test(code)) throw new UserError('Invalid room code');
  return code;
}

// Uploaded files are always served from /uploads/<random>.<ext>; anything
// else (javascript:, external hosts, path traversal) is rejected.
const UPLOAD_URL_RE = /^\/uploads\/[A-Za-z0-9_-]{8,64}\.(png|jpg|webp)$/;
export function cleanUploadUrl(value, { allowEmpty = true } = {}) {
  if ((value === undefined || value === null || value === '') && allowEmpty) return null;
  if (typeof value !== 'string' || !UPLOAD_URL_RE.test(value)) throw new UserError('Invalid image');
  return value;
}

/** Ensure a socket payload is a plain object. */
export function asObject(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new UserError('Invalid payload');
  return value;
}

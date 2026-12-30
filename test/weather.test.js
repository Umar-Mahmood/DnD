// F-054 Weather & atmosphere: validation, presets, deterministic lightning,
// per-scene persistence and delivery, GM-only control, ambience pairing,
// scene duplicate/remove and backup round trip.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connect } from 'socket.io-client';
import { startServer } from '../server/core/server.js';
import {
  cleanWeather, isActive, strikesBetween, strikeRate, flashAlpha, particleCount, adaptQuality, effectiveMode,
  hash01, PRESETS, EFFECTS, LIMITS, STRIKE_SLOT_MS,
} from '../public/js/modules/weather-logic.js';
import { SYNTH_TRACKS } from '../public/js/modules/audio-logic.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
let srv;
let dataDir;
const clients = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-weather-'));
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
});
after(async () => {
  for (const c of clients) c.disconnect();
  await srv.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function client() {
  const socket = connect(srv.url, { transports: ['websocket'], forceNew: true, reconnection: false });
  clients.push(socket);
  socket.seen = [];
  socket.onAny((event, data) => socket.seen.push({ event, data }));
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}
const request = (socket, event, data = {}) => socket.timeout(3000).emitWithAck(event, data);
async function ok(socket, event, data) {
  const res = await request(socket, event, data);
  assert.equal(res.ok, true, `${event}: ${res.error}`);
  return res;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lastOf = (socket, event) => [...socket.seen].reverse().find((e) => e.event === event)?.data;

async function uploadScene(code, key, name, activate = 'false') {
  const form = new FormData();
  form.append('name', name);
  form.append('activate', activate);
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'map.png');
  const res = await fetch(`${srv.url}/api/rooms/${code}/maps`, { method: 'POST', headers: { 'X-Player-Key': key }, body: form });
  assert.equal(res.status, 201);
  return (await res.json()).map;
}

async function table() {
  const res = await fetch(`${srv.url}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomName: 'Stormy', playerName: 'DM' }) });
  const { room, key: gmKey } = await res.json();
  const gm = await client();
  await ok(gm, 'room:join', { code: room.code, name: 'DM', key: gmKey });
  await ok(gm, 'room:sync');
  const main = await uploadScene(room.code, gmKey, 'Moor', 'true');
  const p1 = await client();
  const j1 = await ok(p1, 'room:join', { code: room.code, name: 'Alice' });
  await ok(p1, 'room:sync');
  await sleep(30);
  return { code: room.code, gm, gmKey, p1, p1Id: j1.me.id, main };
}

// ------------------------------------------------------------------- pure

test('weather module loads', async () => {
  const health = await (await fetch(`${srv.url}/api/health`)).json();
  assert.ok(health.modules.includes('weather'));
  assert.deepEqual(health.failed, []);
});

test('cleanWeather validates, clamps and merges', () => {
  const w = cleanWeather({ effects: [{ type: 'rain', intensity: 7 }, { type: 'fog', intensity: -1 }, 'rain'], wind: -90, windSpeed: 4, tint: 'night', tintStrength: '0.5', lightning: true });
  assert.deepEqual(w.effects, [{ type: 'rain', intensity: 1 }, { type: 'fog', intensity: 0.05 }], 'clamped, duplicates dropped');
  assert.equal(w.wind, 270);
  assert.equal(w.windSpeed, 1);
  assert.equal(w.tintStrength, 0.5);
  assert.equal(w.lightning, true);
  assert.equal(w.thunder, true, 'thunder defaults on');
  assert.throws(() => cleanWeather({ effects: [{ type: 'lava' }] }), /Unknown weather effect/);
  assert.throws(() => cleanWeather({ tint: 'plaid' }), /colour grade/);
  assert.throws(() => cleanWeather({ preset: '__proto__' }), /preset/);
  assert.throws(() => cleanWeather({ effects: 'rain' }), /list/);
  assert.throws(() => cleanWeather({ effects: EFFECTS.slice(0, LIMITS.effects + 1) }), /At most 3/);
  // Merge: unspecified fields keep the base; a preset resets everything first.
  const base = cleanWeather({ preset: 'storm' });
  assert.equal(base.preset, 'storm');
  const tweaked = cleanWeather({ windSpeed: 0.1 }, { base });
  assert.deepEqual(tweaked.effects, base.effects);
  assert.equal(tweaked.windSpeed, 0.1);
  assert.equal(tweaked.preset, 'storm', 'a slider keeps the preset label');
  assert.equal(cleanWeather({ effects: [] }, { base }).preset, null, 'changing effects drops it');
  assert.equal(isActive(cleanWeather({ preset: 'clear' })), false);
  assert.equal(isActive(cleanWeather({ preset: 'night' })), true, 'a tint alone is active');
});

test('every preset is valid and pairs only with real synth ambience loops', () => {
  const loops = new Set(SYNTH_TRACKS.filter((t) => t.category === 'ambience').map((t) => t.id));
  for (const [id, p] of Object.entries(PRESETS)) {
    const w = cleanWeather({ preset: id });
    assert.equal(w.preset, id);
    for (const a of p.ambience) assert.ok(loops.has(a.trackId), `${id}: ${a.trackId}`);
  }
  assert.equal(cleanWeather({ preset: 'storm' }).lightning, true);
});

test('lightning is a pure function of seed and time, at most one strike per slot, flashes decay', () => {
  const w = { ...cleanWeather({ preset: 'storm' }), seed: 12345 };
  const a = strikesBetween(w, 1_000_000, 1_100_000);
  const b = strikesBetween({ ...w }, 1_000_000, 1_100_000);
  assert.deepEqual(a, b, 'two clients agree');
  assert.ok(a.length > 5 && a.length <= 100_000 / STRIKE_SLOT_MS, `${a.length} strikes`);
  for (let i = 1; i < a.length; i++) assert.ok(a[i].at - a[i - 1].at > 400, 'never more than 3 flashes per second');
  for (const s of a) {
    assert.ok(s.thunderAt > s.at && s.thunderAt - s.at < 3000);
    assert.ok(s.power >= 0.35 && s.power <= 0.8);
  }
  // Splitting the window gives the same strikes (frame-by-frame checks agree with a big query).
  const split = [...strikesBetween(w, 1_000_000, 1_050_000), ...strikesBetween(w, 1_050_000, 1_100_000)];
  assert.deepEqual(split.map((s) => s.at), a.map((s) => s.at));
  assert.notDeepEqual(strikesBetween({ ...w, seed: 999 }, 1_000_000, 1_100_000).map((s) => s.at), a.map((s) => s.at));
  assert.deepEqual(strikesBetween({ ...w, lightning: false }, 0, 1e6), []);
  assert.equal(strikeRate({ ...w, lightning: false }), 0);
  assert.equal(flashAlpha(-1), 0);
  assert.equal(flashAlpha(10, 0.6), 0.6);
  assert.ok(flashAlpha(100, 0.6) < flashAlpha(180, 0.6));
  assert.equal(flashAlpha(700, 0.6), 0);
  const h = hash01(1, 2, 3);
  assert.ok(h >= 0 && h < 1);
});

test('render budgets scale with screen, intensity and quality; adaptive quality and modes', () => {
  const full = particleCount('rain', 1, 1920, 1080, 1);
  assert.ok(particleCount('rain', 0.5, 1920, 1080, 1) < full);
  assert.ok(particleCount('rain', 1, 1920, 1080, 0.35) < full * 0.4);
  assert.ok(particleCount('rain', 1, 390, 844, 1) < full / 3, 'phones draw fewer');
  assert.equal(particleCount('caustics', 1, 1920, 1080), 0, 'caustics are a texture');
  assert.ok(adaptQuality(1, 3, 1) < 1, 'slow frames lower quality');
  assert.ok(adaptQuality(0.5, 0.1, 1) > 0.5, 'fast frames recover');
  assert.equal(adaptQuality(0.9, 0.1, 0.6), 0.6, 'never above the device tier');
  assert.ok(adaptQuality(0.2, 9, 1) >= 0.2, 'floor');
  assert.equal(effectiveMode('auto', true), 'static');
  assert.equal(effectiveMode('auto', false), 'full');
  assert.equal(effectiveMode('off', false), 'off');
  assert.equal(effectiveMode('reduced', false), 'static');
});

// ------------------------------------------------------------------ server

test('GM sets weather per scene; players on that scene get it, others do not; GM-only', async () => {
  const { code, gm, gmKey, p1, main } = await table();
  const prep = await uploadScene(code, gmKey, 'Crypt');

  const denied = await request(p1, 'weather:set', { preset: 'storm' });
  assert.equal(denied.ok, false);
  assert.equal((await request(p1, 'weather:clear', {})).ok, false);

  // Uploading the prep scene put the GM on it (private preview), so name the main scene.
  const res = await ok(gm, 'weather:set', { mapId: main.id, preset: 'rain' });
  assert.equal(res.mapId, main.id);
  assert.equal(res.weather.effects[0].type, 'rain');
  await sleep(50);
  const got = lastOf(p1, 'weather:state');
  assert.equal(got.mapId, main.id);
  assert.equal(got.weather.preset, 'rain');
  assert.equal(typeof got.now, 'number');

  // Prepping another scene's weather never reaches the players.
  p1.seen.length = 0;
  await ok(gm, 'weather:set', { mapId: prep.id, preset: 'eerie' });
  await sleep(50);
  assert.ok(!JSON.stringify(p1.seen).includes('eerie'), 'prepped weather is not spoiled');

  // Sliders merge: wind changes keep the effects and the lightning seed.
  const seed = (await ok(p1, 'weather:get')).weather.seed;
  await ok(gm, 'weather:set', { mapId: main.id, wind: 45, windSpeed: 0.9 });
  const after1 = (await ok(p1, 'weather:get')).weather;
  assert.equal(after1.wind, 45);
  assert.equal(after1.effects[0].type, 'rain');
  assert.equal(after1.seed, seed);

  // Validation errors.
  assert.match((await request(gm, 'weather:set', { effects: [{ type: 'meteor' }] })).error, /Unknown weather effect/);
  assert.match((await request(gm, 'weather:set', { mapId: 'nope', preset: 'rain' })).error, /Scene not found/);
  assert.match((await request(gm, 'weather:set', { mapId: '../x', preset: 'rain' })).error, /Invalid/);

  // Moving the player to the prepped scene re-syncs the weather of that scene.
  p1.seen.length = 0;
  await ok(gm, 'scene:move', { id: prep.id });
  await sleep(80);
  assert.equal(lastOf(p1, 'weather:state').weather.preset, 'eerie');

  // Clear.
  await ok(gm, 'weather:clear', { mapId: prep.id });
  await sleep(50);
  assert.equal(lastOf(p1, 'weather:state').weather, null);
});

test('weather persists across a restart, follows duplicates and is deleted with its scene', async () => {
  const { code, gm, gmKey, main } = await table();
  await ok(gm, 'weather:set', { preset: 'blizzard' });
  const dup = (await ok(gm, 'scene:duplicate', { id: main.id, name: 'Moor (night)' })).scene;
  await sleep(30);
  const st = srv.rooms.getState(code, 'weather');
  assert.equal(st.scenes[dup.id].preset, 'blizzard', 'copied on duplicate');
  assert.notEqual(st.scenes[dup.id].seed, st.scenes[main.id].seed, 'own lightning seed');
  await ok(gm, 'map:remove', { id: dup.id });
  await sleep(30);
  assert.equal(srv.rooms.getState(code, 'weather').scenes[dup.id], undefined, 'deleted with its scene');

  // Restart: the stored state comes back.
  await srv.close();
  srv = await startServer({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
  const gm2 = await client();
  await ok(gm2, 'room:join', { code, name: 'DM', key: gmKey });
  await ok(gm2, 'room:sync');
  await sleep(50);
  assert.equal(lastOf(gm2, 'weather:state').weather.preset, 'blizzard');
});

test('a preset with ambience pairing sets (and later replaces) the scene mix', async () => {
  const { gm, p1, main } = await table();
  const r1 = await ok(gm, 'weather:set', { preset: 'storm', ambience: true });
  assert.equal(r1.ambience, 'set');
  let audio = (await ok(p1, 'audio:get')).state;
  assert.equal(audio.mix.scene, main.id, 'the scene got its own ambience');
  assert.deepEqual(audio.mix.layers.map((l) => l.track.id).sort(), ['synth:rain', 'synth:wind']);

  // A GM-added layer stays when the preset changes; ours are replaced.
  await ok(gm, 'audio:layer:add', { trackId: 'synth:tavern' });
  const r2 = await ok(gm, 'weather:set', { preset: 'snow', ambience: true });
  assert.equal(r2.ambience, 'cleared');
  audio = (await ok(p1, 'audio:get')).state;
  assert.deepEqual(audio.mix.layers.map((l) => l.track.id), ['synth:tavern']);

  await ok(gm, 'weather:set', { preset: 'underwater', ambience: true });
  audio = (await ok(p1, 'audio:get')).state;
  assert.deepEqual(audio.mix.layers.map((l) => l.track.id).sort(), ['synth:ocean', 'synth:tavern']);
});

test('spectators may read the weather but not change it', async () => {
  const { code, gm } = await table();
  await ok(gm, 'weather:set', { preset: 'autumn' });
  const { invite } = await ok(gm, 'spectator:invite:create', { label: 'OBS' });
  const token = invite.token ?? new URL(invite.url, srv.url).hash.replace('#watch=', '');
  const s = await client();
  await ok(s, 'spectator:join', { token });
  void code;
  assert.equal((await ok(s, 'weather:get')).weather.preset, 'autumn');
  assert.equal((await request(s, 'weather:set', { preset: 'rain' })).ok, false);
});

test('backup round trip keeps per-scene weather on the restored scenes', async () => {
  const { code, gm, gmKey, main } = await table();
  await ok(gm, 'weather:set', { preset: 'sandstorm', tintStrength: 0.33 });
  const exp = await fetch(`${srv.url}/api/rooms/${code}/backup`, { headers: { 'X-Player-Key': gmKey } });
  assert.equal(exp.status, 200);
  const form = new FormData();
  form.append('file', new Blob([Buffer.from(await exp.arrayBuffer())], { type: 'application/zip' }), 'b.zip');
  const imp = await fetch(`${srv.url}/api/rooms/${code}/backup/import`, { method: 'POST', headers: { 'X-Player-Key': gmKey }, body: form });
  const body = await imp.json();
  assert.equal(imp.status, 201, JSON.stringify(body));
  assert.ok(body.report.modules.weather?.ok, JSON.stringify(body.report.modules.weather));
  const st = srv.rooms.getState(body.room.code, 'weather');
  const scenes = Object.entries(st.scenes);
  assert.equal(scenes.length, 1);
  assert.notEqual(scenes[0][0], main.id, 'fresh scene id');
  assert.equal(scenes[0][1].preset, 'sandstorm');
  assert.equal(scenes[0][1].tintStrength, 0.33);
  assert.deepEqual(scenes[0][1].ambience, []);
});

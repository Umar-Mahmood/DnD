// Built-in backup contributors for campaign content: character sheets, sheet
// links, handouts (+ private images), journal entries and pins, the sound
// library (+ private audio files), homebrew monsters, saved encounters and
// deployments, and (optionally) chat history.
//
// Where the owning module offers a trusted service or a socket handler that
// validates input (services.sheets.create, compendium:homebrew:save,
// encounter:save) the import goes through it, so archive data passes the same
// checks as user input. The others are written with the module's own limits
// and cleaning rules mirrored below. Keep the constants in step with the modules.

import path from 'node:path';
import { sniffImage } from '../../../core/uploads.js';
import { LIMITS as JOURNAL_LIMITS, normalizeFolder, normalizeTags } from '../../../../public/js/modules/journal-format.js';
import { STYLES as HANDOUT_STYLES, LIMITS as HANDOUT_LIMITS } from '../../../../public/js/modules/handouts-format.js';
import { CATEGORIES, REPEAT_MODES, LIMITS as AUDIO_LIMITS, isSynthId } from '../../../../public/js/modules/audio-logic.js';
import { newId, obj, list, entries, each, timestamp, isId, rowsOf } from './util.js';

const MAX_SHEETS = 200; // sheets
const MAX_HANDOUTS = 100; // handouts
const HANDOUT_IMAGE_BYTES = 10 * 1024 * 1024; // handouts
const HANDOUT_FILE_RE = /^[A-Za-z0-9_-]{16,64}\.(png|jpg|webp)$/; // handouts
const MAX_ENTRIES = 1000; // journal
const MAX_PINS = 300 * 50; // journal: per map x maps
const JOURNAL_VIS = new Set(['private', 'all', 'players']);
const AUDIO_FILE_RE = /^[A-Za-z0-9_-]{20,64}\.(mp3|ogg|wav|m4a)$/; // audio
const MAX_HOMEBREW = 200; // compendium
const MAX_ENCOUNTERS = 100; // encounter
const MAX_DEPLOYMENTS = 20; // encounter
const MAX_CHAT = 1000; // messages kept in a backup
const CHAT_KINDS = new Set(['text', 'roll', 'emote', 'system']);
const CHAT_VIS = new Set(['public', 'whisper', 'gm', 'blind', 'self']);
const COORD = 100000;

/** Ids of the (non-GM) players an archive list refers to, remapped; GMs and unknowns dropped. */
function remapPlayers(ids, gm, raw, { exclude = null, max = 100 } = {}) {
  const out = [];
  for (const old of Array.isArray(raw) ? raw.slice(0, max) : []) {
    const id = ids.player(old);
    if (id && id !== gm.id && id !== exclude && !out.includes(id)) out.push(id);
  }
  return out;
}

export function registerContentContributors(register) {
  // ---------------------------------------------------------------- sheets
  register('sheets', {
    version: 1,
    order: 40,
    export({ code, db, services }) {
      const sheets = services.sheets?.list
        ? services.sheets.list(code).map((s) => ({ id: s.id, ownerId: s.ownerId, private: s.private, data: s.data, createdAt: s.createdAt }))
        : [];
      if (!services.sheets?.list) {
        try {
          for (const r of db.prepare('SELECT id, owner_id, private, data, created_at FROM sheets WHERE room_code = ? ORDER BY created_at').all(code)) {
            sheets.push({ id: r.id, ownerId: r.owner_id, private: !!r.private, data: JSON.parse(r.data), createdAt: Number(r.created_at) });
          }
        } catch {
          /* sheets not installed */
        }
      }
      return sheets.length ? { sheets } : null;
    },
    async import({ code, services, invoke, warn }, data, ids) {
      await each(list(obj(data)?.sheets, MAX_SHEETS, warn, 'sheets'), warn, 'sheet', async (s) => {
        if (!obj(s) || !isId(s.id) || !obj(s.data)) throw new Error('invalid');
        const ownerId = ids.player(s.ownerId);
        const opts = { data: s.data, ownerId, private: s.private === true };
        // Trusted create normalises the data exactly like a JSON import (sheets-rules normalizeSheet),
        // which also migrates older sheets to the Sheets v3 schema (pact slots, resources, featureList).
        // The sheet document is stored whole, so v3 fields need no contributor change.
        const sheet = services.sheets?.create ? services.sheets.create(code, opts) : (await invoke('sheets:create', opts)).sheet;
        ids.set('sheet', s.id, sheet.id);
      });
    },
  });

  // ------------------------------------------------------------- sheetlink
  register('sheetlink', {
    version: 1,
    order: 50,
    export: ({ code, rooms }) => rooms.getState(code, 'sheetlink', null),
    import({ code, rooms }, data, ids) {
      const d = obj(data) ?? {};
      const links = {};
      for (const [oldToken, l] of entries(d.links, 1000)) {
        const tokenId = ids.get('token', oldToken);
        const sheetId = ids.get('sheet', obj(l)?.sheetId);
        if (tokenId && sheetId) links[tokenId] = { sheetId, at: timestamp(l.at) };
      }
      const auto = {};
      for (const [oldSheet, on] of entries(d.auto, 1000)) {
        const sheetId = ids.get('sheet', oldSheet);
        if (sheetId && on === true) auto[sheetId] = true;
      }
      rooms.setState(code, 'sheetlink', obj(d.auto) ? { links, auto } : { links });
    },
  });

  // -------------------------------------------------------------- handouts
  register('handouts', {
    version: 1,
    order: 50,
    async export({ code, db, config, fileRef }) {
      const handouts = [];
      for (const h of rowsOf(db, 'handouts', code, 'data', 'created_at')) {
        const file = h.image?.file;
        const image = file && HANDOUT_FILE_RE.test(file) ? { file: await fileRef(path.join(config.dataDir, 'handouts', file)), w: h.image.w ?? null, h: h.image.h ?? null } : null;
        handouts.push({ id: h.id, title: h.title, body: h.body, style: h.style, image, share: h.share, createdAt: h.createdAt, updatedAt: h.updatedAt });
      }
      return handouts.length ? { handouts } : null;
    },
    async import({ code, db, gm, config, validate, privateFile, warn }, data, ids) {
      const insert = db.prepare('INSERT INTO handouts (id, room_code, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
      const dir = path.join(config.dataDir, 'handouts');
      await each(list(obj(data)?.handouts, MAX_HANDOUTS, warn, 'handouts'), warn, 'handout', async (raw) => {
        if (!obj(raw) || !isId(raw.id)) throw new Error('invalid');
        const now = Date.now();
        const share = obj(raw.share) ?? {};
        const players = remapPlayers(ids, gm, share.players);
        const h = {
          id: newId('h_', 9),
          roomCode: code,
          title: validate.cleanString(raw.title, { max: HANDOUT_LIMITS.title, allowEmpty: true }) || 'Handout',
          body: validate.cleanString(typeof raw.body === 'string' ? raw.body : '', { max: HANDOUT_LIMITS.body, multiline: true, allowEmpty: true }),
          style: HANDOUT_STYLES.includes(raw.style) ? raw.style : 'parchment',
          image: null,
          share: { all: share.all === true, allAt: share.all === true ? now : null, players, grants: Object.fromEntries(players.map((p) => [p, now])) },
          rev: 1,
          createdAt: timestamp(raw.createdAt),
          updatedAt: timestamp(raw.updatedAt),
        };
        const img = obj(raw.image);
        if (img?.file) {
          const saved = await privateFile(img.file, { dir, sniff: sniffImage, maxBytes: HANDOUT_IMAGE_BYTES });
          if (saved) {
            const dim = (v) => validate.clampInt(v, 0, 20000, { fallback: 0 }) || null;
            h.image = { file: saved.file, rev: 1, w: dim(img.w), h: dim(img.h), bytes: saved.bytes };
          }
        }
        insert.run(h.id, code, JSON.stringify(h), h.createdAt, h.updatedAt);
        ids.set('handout', raw.id, h.id);
      });
    },
  });

  // --------------------------------------------------------------- journal
  register('journal', {
    version: 1,
    order: 80, // after maps, tokens, sheets and handouts: bodies link to them
    export({ code, db, rooms }) {
      const entriesOut = rowsOf(db, 'journal_entries', code, 'data', 'created_at');
      const pins = rooms.getState(code, 'journal', null)?.pins ?? [];
      return entriesOut.length || pins.length ? { entries: entriesOut, pins } : null;
    },
    async import({ code, db, rooms, gm, validate, warn }, data, ids) {
      const d = obj(data) ?? {};
      const raws = list(d.entries, MAX_ENTRIES, warn, 'journal entries').filter((e) => obj(e) && isId(e.id));
      // Ids first, so links between entries resolve whatever the order.
      for (const e of raws) if (!ids.has('entry', e.id)) ids.set('entry', e.id, newId('j_', 9));
      const insert = db.prepare('INSERT INTO journal_entries (id, room_code, owner_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
      const done = new Set();
      await each(raws, warn, 'journal entry', (raw) => {
        const id = ids.get('entry', raw.id);
        if (done.has(id)) return;
        const ownerId = ids.player(raw.ownerId) ?? gm.id;
        const vis = JOURNAL_VIS.has(raw.vis) ? raw.vis : 'private';
        const body = typeof raw.body === 'string' ? raw.body.slice(0, JOURNAL_LIMITS.body * 2) : '';
        const e = {
          id,
          ownerId,
          gmOwned: ownerId === gm.id,
          title: validate.cleanString(raw.title, { max: JOURNAL_LIMITS.title, allowEmpty: true }) || 'Untitled',
          body: ids.links(validate.cleanString(body, { max: JOURNAL_LIMITS.body, multiline: true, allowEmpty: true })),
          folder: normalizeFolder(typeof raw.folder === 'string' ? raw.folder : ''),
          tags: normalizeTags(Array.isArray(raw.tags) ? raw.tags : []),
          vis,
          players: vis === 'players' ? remapPlayers(ids, gm, raw.players, { exclude: ownerId }) : [],
          collab: raw.collab === true,
          recap: null,
          revs: { title: 1, body: 1, folder: 1, tags: 1 },
          rev: 1,
          createdAt: timestamp(raw.createdAt),
          updatedAt: timestamp(raw.updatedAt),
          updatedBy: validate.cleanString(raw.updatedBy, { max: 32, allowEmpty: true }) || gm.name,
        };
        const recap = obj(raw.recap);
        if (recap) {
          const date = typeof recap.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(recap.date) ? recap.date : new Date(e.createdAt).toISOString().slice(0, 10);
          e.recap = { date, n: validate.clampInt(recap.n, 1, 9999, { fallback: 1 }) };
        }
        insert.run(e.id, code, e.ownerId, JSON.stringify(e), e.createdAt, e.updatedAt);
        done.add(id);
      });
      const pins = [];
      await each(list(d.pins, MAX_PINS, warn, 'pins'), warn, 'pin', (p) => {
        if (!obj(p)) throw new Error('invalid');
        const entryId = ids.get('entry', p.entryId);
        const mapId = ids.get('map', p.mapId);
        if (!entryId || !mapId || !done.has(entryId)) return;
        const pin = {
          id: newId('jp_', 9),
          mapId,
          entryId,
          x: Math.round(validate.clampNumber(p.x, -COORD, COORD, { fallback: 0 }) * 10) / 10,
          y: Math.round(validate.clampNumber(p.y, -COORD, COORD, { fallback: 0 }) * 10) / 10,
          ownerId: ids.player(p.ownerId) ?? gm.id,
          createdAt: timestamp(p.createdAt),
        };
        ids.set('pin', p.id, pin.id);
        pins.push(pin);
      });
      rooms.setState(code, 'journal', { pins });
    },
  });

  // ----------------------------------------------------------------- audio
  register('audio', {
    version: 1,
    order: 50,
    async export({ code, rooms, config, fileRef }) {
      const s = rooms.getState(code, 'audio', null);
      if (!s) return null;
      const tracks = [];
      for (const t of s.tracks ?? []) {
        if (!AUDIO_FILE_RE.test(t.file ?? '')) continue;
        const file = await fileRef(path.join(config.dataDir, 'audio', t.file));
        if (file) tracks.push({ id: t.id, name: t.name, category: t.category, duration: t.duration, createdAt: t.createdAt, file });
      }
      // Playback (music) and stream tokens are session state: not saved.
      return { tracks, playlists: s.playlists ?? [], deck: s.deck ?? null, mixes: s.mixes ?? {} };
    },
    async import({ code, rooms, config, validate, privateFile, warn }, data, ids) {
      const d = obj(data) ?? {};
      const { sniffAudio } = await import('../../audio/sniff.js');
      const dir = path.join(config.dataDir, 'audio');
      const tracks = [];
      let used = 0;
      await each(list(d.tracks, AUDIO_LIMITS.tracks, warn, 'tracks'), warn, 'track', async (t) => {
        if (!obj(t) || !isId(t.id)) throw new Error('invalid');
        const saved = await privateFile(t.file, { dir, sniff: sniffAudio, maxBytes: Math.min(AUDIO_LIMITS.fileBytes, AUDIO_LIMITS.roomBytes - used) });
        if (!saved) return;
        used += saved.bytes;
        const track = {
          id: newId('a_', 9),
          name: validate.cleanString(t.name, { max: 80, allowEmpty: true }) || 'Untitled track',
          category: CATEGORIES.includes(t.category) ? t.category : 'music',
          file: saved.file,
          ext: saved.ext,
          mime: saved.mime,
          bytes: saved.bytes,
          duration: Math.round(validate.clampNumber(t.duration, 0, AUDIO_LIMITS.maxDuration, { fallback: 0 }) * 1000) / 1000,
          revealed: false, // players may fetch it once it is played again
          createdAt: timestamp(t.createdAt),
        };
        ids.set('track', t.id, track.id);
        tracks.push(track);
      });
      const trackRef = (id) => (isSynthId(id) && /^synth:[a-z0-9-]{1,40}$/.test(id) ? id : ids.get('track', id));
      const playlists = [];
      for (const p of list(d.playlists, AUDIO_LIMITS.playlists, warn, 'playlists')) {
        if (!obj(p)) continue;
        const pl = {
          id: newId('pl_', 9),
          name: validate.cleanString(p.name, { max: 60, allowEmpty: true }) || 'Playlist',
          trackIds: (Array.isArray(p.trackIds) ? p.trackIds.slice(0, AUDIO_LIMITS.playlistTracks) : []).map(trackRef).filter(Boolean),
        };
        ids.set('playlist', p.id, pl.id);
        playlists.push(pl);
      }
      const deckIn = obj(d.deck) ?? {};
      const deck = {
        repeat: REPEAT_MODES.includes(deckIn.repeat) ? deckIn.repeat : 'all',
        shuffle: deckIn.shuffle === true,
        volume: validate.clampNumber(deckIn.volume, 0, 1, { fallback: 0.8 }),
        crossfade: validate.clampNumber(deckIn.crossfade, 0, AUDIO_LIMITS.maxCrossfade, { fallback: 3 }),
      };
      const mixes = { '*': [] };
      const now = Date.now();
      for (const [key, layers] of entries(d.mixes, AUDIO_LIMITS.mixes + 1)) {
        const mixKey = key === '*' ? '*' : ids.get('map', key);
        if (!mixKey) continue;
        mixes[mixKey] = list(layers, AUDIO_LIMITS.layers, warn, 'ambience layers')
          .filter((l) => obj(l) && trackRef(l.trackId))
          .map((l) => {
            const paused = l.paused === true;
            return {
              id: newId('l_', 9),
              trackId: trackRef(l.trackId),
              volume: validate.clampNumber(l.volume, 0, 1, { fallback: 0.7 }),
              paused,
              startedAt: now,
              pausedAt: paused ? validate.clampNumber(l.pausedAt, 0, AUDIO_LIMITS.maxDuration, { fallback: 0 }) : null,
            };
          });
      }
      rooms.setState(code, 'audio', { tracks, playlists, deck, music: null, mixes, tokens: null });
    },
  });

  // ------------------------------------------------------------ compendium
  register('compendium', {
    version: 1,
    order: 60,
    export({ code, db }) {
      const monsters = rowsOf(db, 'compendium_homebrew', code, 'data', 'updated_at');
      return monsters.length ? { monsters } : null;
    },
    async import({ invoke, warn }, data, ids) {
      await each(list(obj(data)?.monsters, MAX_HOMEBREW, warn, 'homebrew monsters'), warn, 'homebrew monster', async (m) => {
        if (!obj(m) || !isId(m.id)) throw new Error('invalid');
        const { id: oldId, homebrew: _h, source: _s, ...rest } = m;
        // The compendium's own handler validates the stat block (cleanHomebrew) and assigns a new hb_ id.
        const { monster } = await invoke('compendium:homebrew:save', { monster: rest });
        ids.set('monster', oldId, monster.id);
      });
    },
  });

  // ------------------------------------------------------------- encounter
  const monsterRef = (ids, id) => (typeof id === 'string' && id.startsWith('hb_') ? ids.get('monster', id) : isId(id) ? id : undefined);

  register('encounter', {
    version: 1,
    order: 75, // after compendium (homebrew ids), tokens and initiative
    export({ code, db, rooms }) {
      const encounters = rowsOf(db, 'encounters', code, 'data', 'updated_at');
      const state = rooms.getState(code, 'encounter', null);
      return encounters.length || state ? { encounters, state } : null;
    },
    async import({ code, rooms, validate, invoke, warn }, data, ids) {
      const d = obj(data) ?? {};
      await each(list(d.encounters, MAX_ENCOUNTERS, warn, 'encounters'), warn, 'encounter', async (e) => {
        if (!obj(e) || !isId(e.id)) throw new Error('invalid');
        const groups = (Array.isArray(e.groups) ? e.groups : [])
          .filter(obj)
          .map((g) => ({ monsterId: monsterRef(ids, g.monsterId), count: g.count }))
          .filter((g) => g.monsterId);
        if (!groups.length) return warn(`encounter "${String(e.name ?? '').slice(0, 40)}" had no known monsters and was skipped`);
        const { encounter } = await invoke('encounter:save', { encounter: { name: e.name, notes: e.notes, environment: e.environment, groups } });
        ids.set('encounter', e.id, encounter.id);
      });

      const st = obj(d.state) ?? {};
      let custom = null;
      if (Array.isArray(st.party?.custom)) {
        custom = st.party.custom
          .slice(0, 12)
          .filter(obj)
          .map((m) => ({ name: validate.cleanString(m.name, { max: 40, allowEmpty: true }) || 'Adventurer', level: validate.clampInt(m.level, 1, 20, { fallback: 1 }) }));
      }
      const deployments = [];
      for (const dep of list(st.deployments, MAX_DEPLOYMENTS, warn, 'deployments')) {
        if (!obj(dep)) continue;
        const tokens = (Array.isArray(dep.tokens) ? dep.tokens.slice(0, 60) : [])
          .filter(obj)
          .map((t) => ({
            tokenId: ids.get('token', t.tokenId),
            monsterId: monsterRef(ids, t.monsterId) ?? null,
            name: validate.cleanString(t.name, { max: 40, allowEmpty: true }) || 'Monster',
            xp: validate.clampInt(t.xp, 0, 1e6, { fallback: 0 }),
            dex: validate.clampInt(t.dex, -10, 20, { fallback: 0 }),
          }))
          .filter((t) => t.tokenId);
        if (!tokens.length) continue;
        const out = {
          id: newId('d_'),
          encounterId: ids.get('encounter', dep.encounterId) ?? null,
          name: validate.cleanString(dep.name, { max: 60, allowEmpty: true }) || 'Encounter',
          createdAt: timestamp(dep.createdAt),
          mapId: ids.get('map', dep.mapId) ?? null,
          tokens,
          revealed: dep.revealed === true,
          awarded: dep.awarded === true,
        };
        ids.set('deployment', dep.id, out.id);
        deployments.push(out);
      }
      rooms.setState(code, 'encounter', { party: { custom }, deployments });
    },
  });

  // ------------------------------------------------------------------ chat
  register('chat', {
    version: 1,
    order: 95,
    export({ code, db, options }) {
      if (!options.chat) return null;
      let rows = [];
      try {
        rows = db.prepare('SELECT * FROM chat_messages WHERE room_code = ? ORDER BY id DESC LIMIT ?').all(code, MAX_CHAT).reverse();
      } catch {
        return null;
      }
      const messages = rows.map((r) => {
        let extra = {};
        try {
          extra = r.data ? JSON.parse(r.data) : {};
        } catch {
          extra = {};
        }
        return {
          ts: Number(r.ts),
          kind: r.kind,
          author: r.author_id ? { id: r.author_id, name: r.author_name, role: r.author_role } : null,
          text: r.text,
          ...extra,
        };
      });
      return messages.length ? { messages } : null;
    },
    import({ code, db, gm, validate, warn }, data, ids) {
      const insert = db.prepare('INSERT INTO chat_messages (room_code, ts, kind, author_id, author_name, author_role, text, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      const person = (p) => {
        if (!obj(p)) return null;
        const id = ids.player(p.id);
        if (!id) return null;
        return { id, name: validate.cleanString(p.name, { max: 40, allowEmpty: true }) || 'Someone', role: id === gm.id ? 'gm' : 'player' };
      };
      const rows = [];
      let failed = 0;
      for (const m of list(obj(data)?.messages, MAX_CHAT, warn, 'chat messages')) {
        try {
          if (obj(m) && m.kind === 'card') continue; // F-031 combat cards are interactive session records: not restored
          if (!obj(m) || !CHAT_KINDS.has(m.kind)) throw new Error('invalid');
          const author = person(m.author);
          const vis = m.vis && CHAT_VIS.has(m.vis) && m.vis !== 'public' ? m.vis : null;
          if (vis && !author) continue; // a private message whose author is gone: nobody may see it
          const extra = {};
          if (m.roll !== undefined) {
            const json = JSON.stringify(m.roll);
            if (!obj(m.roll) || json.length > 20000) throw new Error('bad roll');
            extra.roll = JSON.parse(json);
          }
          if (vis) extra.vis = vis;
          if (vis === 'whisper') {
            const to = (Array.isArray(m.to) ? m.to.slice(0, 20) : []).map(person).filter(Boolean);
            if (!to.length) continue;
            extra.to = to;
          }
          if (m.revealed !== undefined) {
            const rev = obj(m.revealed);
            if (rev) {
              extra.revealed = { by: validate.cleanString(rev.by, { max: 40, allowEmpty: true }), from: CHAT_VIS.has(rev.from) ? rev.from : 'gm', ts: timestamp(rev.ts) };
            }
          }
          rows.push([code, timestamp(m.ts), m.kind, author?.id ?? null, author?.name ?? null, author?.role ?? null,
            validate.cleanString(typeof m.text === 'string' ? m.text : '', { max: 1000, multiline: true, allowEmpty: true }),
            Object.keys(extra).length ? JSON.stringify(extra) : null]);
        } catch {
          failed++;
        }
      }
      if (failed) warn(`skipped ${failed} damaged chat message(s)`);
      db.exec('BEGIN');
      try {
        for (const r of rows) insert.run(...r);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  });
}

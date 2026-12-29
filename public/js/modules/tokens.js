// Tokens: draw, select, drag (with grid snapping) and manage tokens.
// Server events: tokens:state, token:added, token:moved, token:updated, token:removed,
// tokens:diff { added, removed } (batched visibility change; fanned out to the per-token events).

import { createCoalescer, circleInRect, expandRect } from '../core/perf-logic.js';

const SIZES = [
  { value: 0.5, label: 'Tiny (½)' },
  { value: 1, label: 'Small / Medium (1)' },
  { value: 2, label: 'Large (2×2)' },
  { value: 3, label: 'Huge (3×3)' },
  { value: 4, label: 'Gargantuan (4×4)' },
];
const COLORS = ['#8b1e1e', '#1e4f8b', '#2f6b46', '#6b2f8b', '#b8860b', '#3b3b3b', '#c0601a', '#1a7f84'];
const MOVE_INTERVAL_MS = 50;

export function init(ctx) {
  const { el, ui, socket, bus, board, api } = ctx;
  ui.stylesheet('/css/modules/tokens.css');

  const tokens = new Map(); // id -> token (+ _vx/_vy display position)
  ctx.state.tokens = tokens; // read-only view for overlay modules (e.g. tokenstatus)
  // The token a click at world (x, y) would grab, or null; lets overlays above
  // the token layer (journal pins) give way to tokens.
  ctx.state.tokenAt = (x, y) => tokenAt(x, y);
  let selectedId = null;
  let dragging = null; // id being dragged locally

  const grid = () => ctx.state.map?.grid ?? { size: 70, snap: true, offsetX: 0, offsetY: 0 };
  const activeMapId = () => ctx.state.map?.active?.id ?? null;
  const visible = () => [...tokens.values()].filter((t) => t.mapId === activeMapId());
  const canControl = (t) => ctx.isGM() || t.ownerId === ctx.me?.id;
  const radius = (t) => (t.size * grid().size) / 2;
  /** Topmost grabbable token under world point (x, y). Locked layers are click-through (select them from the list). */
  function tokenAt(x, y) {
    return (
      visible()
        .filter((t) => !locked(t))
        .sort((a, b2) => rank(b2) - rank(a) || a.size - b2.size)
        .find((t) => Math.hypot(x - t._vx, y - t._vy) <= radius(t)) ?? null
    );
  }
  // Optional hooks set by overlay modules (layers, F-007): draw order, opacity, click-through.
  const view = () => ctx.state.tokenView ?? {};
  const rank = (t) => view().rank?.(t) ?? 0;
  const alpha = (t) => view().alpha?.(t) ?? 1;
  const locked = (t) => view().locked?.(t) ?? false;
  const playerName = (id) => ctx.players.find((p) => p.id === id)?.name ?? '—';

  function snap(t, x, y) {
    const g = grid();
    if (!g.snap) return { x, y };
    const r = radius(t);
    const step = t.size < 1 ? g.size * t.size : g.size;
    const sx = Math.round((x - r - g.offsetX) / step) * step + g.offsetX + r;
    const sy = Math.round((y - r - g.offsetY) / step) * step + g.offsetY + r;
    return { x: sx, y: sy };
  }

  function upsert(t) {
    const prev = tokens.get(t.id);
    tokens.set(t.id, { ...t, _vx: prev?._vx ?? t.x, _vy: prev?._vy ?? t.y });
  }

  // --------------------------------------------------------------- canvas
  // Drag moves go out at most every MOVE_INTERVAL_MS per token, newest
  // position wins, and the last one is never dropped (F-040).
  const mover = createCoalescer({ interval: MOVE_INTERVAL_MS, now: () => performance.now(), send: (_id, p) => socket.send('token:move', p) });

  // Cached in the board's 'tokens' band with the token overlays (F-040): it is
  // re-drawn when a token changes (requestRender('tokens')), not while panning.
  board.addLayer({
    id: 'tokens',
    z: 20,
    cache: 'tokens',
    draw(g, b) {
      let animating = false;
      // Name labels hang below the token: pad the cull rect by a few screen pixels.
      const area = expandRect(b.visibleRect(), 40 / b.view.scale);
      const list = visible().sort((a, b2) => rank(a) - rank(b2) || (a.id === selectedId) - (b2.id === selectedId) || b2.size - a.size);
      for (const t of list) {
        // Smoothly interpolate remote moves.
        if (t.id !== dragging) {
          t._vx += (t.x - t._vx) * 0.35;
          t._vy += (t.y - t._vy) * 0.35;
          if (Math.abs(t.x - t._vx) > 0.5 || Math.abs(t.y - t._vy) > 0.5) animating = true;
          else [t._vx, t._vy] = [t.x, t.y];
        }
        if (!circleInRect(t._vx, t._vy, radius(t) * 1.2, area)) continue; // off screen
        const a = alpha(t);
        if (a < 1) {
          g.save();
          g.globalAlpha = a;
          drawToken(g, b, t);
          g.restore();
          if (view().animating?.(t)) animating = true;
        } else drawToken(g, b, t);
      }
      if (animating) b.requestRender('tokens');
    },
    pointerDown(e) {
      const hit = tokenAt(e.x, e.y);
      if (!hit) return null;
      select(hit.id);
      if (!canControl(hit)) return {}; // selected, but no drag (and no pan)

      const dx = hit.x - e.x;
      const dy = hit.y - e.y;
      const origin = { x: hit.x, y: hit.y };
      dragging = hit.id;
      board.setCursor('grabbing');
      return {
        move(ev) {
          hit.x = hit._vx = ev.x + dx;
          hit.y = hit._vy = ev.y + dy;
          mover.push(hit.id, { id: hit.id, x: hit.x, y: hit.y });
          board.requestRender('tokens');
        },
        end(ev) {
          dragging = null;
          board.setCursor('');
          mover.drop(hit.id); // the acknowledged final move below supersedes it
          const p = ev.event?.altKey ? { x: hit.x, y: hit.y } : snap(hit, hit.x, hit.y);
          hit.x = p.x;
          hit.y = p.y;
          socket.request('token:move', { id: hit.id, x: hit.x, y: hit.y }).catch((err) => ui.toast(err.message, { type: 'error' }));
          board.requestRender('tokens');
        },
        // A second finger (pinch) or a long-press menu took over: put the token back.
        cancel() {
          dragging = null;
          board.setCursor('');
          mover.drop(hit.id);
          const moved = hit.x !== origin.x || hit.y !== origin.y;
          hit.x = hit._vx = origin.x;
          hit.y = hit._vy = origin.y;
          if (moved) socket.request('token:move', { id: hit.id, x: origin.x, y: origin.y }).catch(() => {});
          board.requestRender('tokens');
        },
      };
    },
  });

  // Token sprites (F-040): the disk (shadow, portrait, rim) and the name label
  // are rendered once per look and on-screen size into small canvases and
  // then copied, instead of re-running shadow blurs and text for hundreds of
  // tokens on every redraw (board.sprite cache). Tokens bigger than
  // SPRITE_MAX px draw directly.
  const SPRITE_MAX = 384;
  const sprite = (key, w, h, paint) => board.sprite(key, w, h, paint);
  const labelWidths = new Map(); // `${font}|${name}` -> width in px
  function labelWidth(g, font, name) {
    const key = `${font}|${name}`;
    let w = labelWidths.get(key);
    if (w === undefined) {
      g.font = font;
      w = g.measureText(name).width;
      if (labelWidths.size > 2000) labelWidths.clear();
      labelWidths.set(key, w);
    }
    return w;
  }

  function drawToken(g, b, t) {
    const r = radius(t);
    const x = t._vx;
    const y = t._vy;
    const selected = t.id === selectedId;
    const mine = t.ownerId === ctx.me?.id;
    const m = g.getTransform();
    const dev = Math.hypot(m.a, m.b) || 1; // device px per world unit
    const img = board.image(t.image);
    // Disk: shadow blur 10 + offset 3 device px, plus the selection ring.
    const pad = 16 + (4 + 2) * (dev / b.view.scale);
    const side = 2 * r * 0.95 * dev + 2 * pad;
    if (side > SPRITE_MAX || !board.sprite || b.zooming) paintDisk(g, b, t, x, y, r, selected, mine, img);
    else {
      const key = `tokens:d|${t.color}|${img ? t.image : ''}|${t.name}|${selected ? 's' : mine ? 'm' : 'o'}|${Math.round(r * dev * 4)}|${Math.round(dev / b.view.scale * 4)}`;
      const c = sprite(key, side, side, (sg) => {
        sg.setTransform(dev, 0, 0, dev, side / 2, side / 2);
        paintDisk(sg, b, t, 0, 0, r, selected, mine, img);
      });
      g.drawImage(c, x - c.width / 2 / dev, y - c.height / 2 / dev, c.width / dev, c.height / dev);
    }
    // Label: constant screen size, so its sprite survives zooming.
    const px = dev / b.view.scale; // device px per screen px
    const fsDev = 12 * px;
    const font = `600 ${fsDev}px system-ui, sans-serif`;
    const lw = labelWidth(g, font, t.name) + 10 * px;
    const lh = fsDev * 1.45;
    const ly = y + r * 0.92 + 3 / b.view.scale;
    if (!board.sprite || b.zooming) {
      paintLabel(g, b, t, x, ly);
      return;
    }
    const lc = sprite(`tokens:l|${t.name}|${Math.round(px * 100)}`, lw + 2, lh + 2, (sg) => {
      sg.translate(1, 1);
      sg.fillStyle = 'rgba(15,12,10,0.78)';
      roundRect(sg, 0, 0, lw, lh, 4 * px);
      sg.fill();
      sg.font = font;
      sg.textAlign = 'center';
      sg.textBaseline = 'top';
      sg.fillStyle = '#ece1c8';
      sg.fillText(t.name, lw / 2, fsDev * 0.22);
    });
    g.drawImage(lc, x - (lw / 2 + 1) / dev, ly - 1 / dev, lc.width / dev, lc.height / dev);
  }

  /** Uncached label (boards without sprites). */
  function paintLabel(g, b, t, x, ly) {
    const fs = 12 / b.view.scale;
    g.font = `600 ${fs}px system-ui, sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'top';
    const w = g.measureText(t.name).width + 10 / b.view.scale;
    g.fillStyle = 'rgba(15,12,10,0.78)';
    roundRect(g, x - w / 2, ly, w, fs * 1.45, 4 / b.view.scale);
    g.fill();
    g.fillStyle = '#ece1c8';
    g.fillText(t.name, x, ly + fs * 0.22);
  }

  function paintDisk(g, b, t, x, y, r, selected, mine, img) {
    g.save();
    g.shadowColor = 'rgba(0,0,0,0.55)';
    g.shadowBlur = 10;
    g.shadowOffsetY = 3;
    g.beginPath();
    g.arc(x, y, r * 0.92, 0, Math.PI * 2);
    g.fillStyle = t.color;
    g.fill();
    g.restore();

    if (img) {
      g.save();
      g.beginPath();
      g.arc(x, y, r * 0.86, 0, Math.PI * 2);
      g.clip();
      const s = Math.max((r * 1.72) / img.naturalWidth, (r * 1.72) / img.naturalHeight);
      g.drawImage(img, x - (img.naturalWidth * s) / 2, y - (img.naturalHeight * s) / 2, img.naturalWidth * s, img.naturalHeight * s);
      g.restore();
    } else {
      // Initials
      g.fillStyle = 'rgba(255,255,255,0.92)';
      g.font = `700 ${Math.max(6, r * 0.8)}px Georgia, serif`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(initials(t.name), x, y + r * 0.04);
    }

    // Rim
    g.beginPath();
    g.arc(x, y, r * 0.9, 0, Math.PI * 2);
    g.lineWidth = Math.max(r * 0.08, 1.5 / b.view.scale);
    g.strokeStyle = selected ? '#f3d77a' : mine ? '#d4a937' : 'rgba(20,14,8,0.9)';
    g.stroke();
    if (selected) {
      g.beginPath();
      g.arc(x, y, r * 0.9 + 4 / b.view.scale, 0, Math.PI * 2);
      g.lineWidth = 2 / b.view.scale;
      g.strokeStyle = 'rgba(243,215,122,0.55)';
      g.stroke();
    }
  }

  function roundRect(g, x, y, w, h, r) {
    g.beginPath();
    g.moveTo(x + r, y);
    g.arcTo(x + w, y, x + w, y + h, r);
    g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r);
    g.arcTo(x, y, x + w, y, r);
    g.closePath();
  }

  function initials(name) {
    const parts = name.trim().split(/\s+/);
    return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? parts.at(-1)[0] : '')).toUpperCase();
  }

  function select(id) {
    selectedId = id;
    board.requestRender('tokens');
    // Only move the highlight: rebuilding hundreds of rows on every click thrashes layout (F-040).
    for (const li of list.querySelectorAll('.token-row')) li.classList.toggle('active', li.dataset.id === id);
    bus.emit('token:selected', id ? tokens.get(id) : null);
  }

  bus.on('board:click', () => selectedId && select(null));

  async function removeToken(t) {
    if (!canControl(t)) return;
    if (!confirm(`Remove token "${t.name}"?`)) return;
    try {
      await socket.request('token:remove', { id: t.id });
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
    }
  }

  window.addEventListener('keydown', (ev) => {
    if (!ctx.keys.isBoardShortcutAllowed(ev)) return;
    if ((ev.key === 'Delete' || ev.key === 'Backspace') && selectedId) {
      const t = tokens.get(selectedId);
      if (t) {
        ev.preventDefault();
        removeToken(t);
      }
    } else if (ev.key === 'Escape' && selectedId) {
      select(null);
    }
  });

  // ---------------------------------------------------------------- sync
  // A fog reveal or scene change can deliver hundreds of token events in a row:
  // rebuild the side-panel list once per frame, not once per event.
  let listQueued = false;
  function scheduleList() {
    if (listQueued) return;
    listQueued = true;
    requestAnimationFrame(() => {
      listQueued = false;
      renderList();
    });
  }

  socket.on('tokens:state', ({ tokens: list }) => {
    tokens.clear();
    for (const t of list) upsert(t);
    if (selectedId && !tokens.has(selectedId)) selectedId = null;
    board.requestRender();
    scheduleList();
  });
  socket.on('token:added', (t) => {
    upsert(t);
    board.requestRender();
    scheduleList();
  });
  socket.on('token:updated', (t) => {
    upsert(t);
    board.requestRender();
    scheduleList();
  });
  socket.on('token:moved', ({ id, x, y }) => {
    const t = tokens.get(id);
    if (!t || id === dragging) return;
    t.x = x;
    t.y = y;
    board.requestRender('tokens');
  });
  socket.on('token:removed', ({ id }) => {
    tokens.delete(id);
    if (selectedId === id) selectedId = null;
    board.requestRender();
    scheduleList();
  });
  // A batched visibility change (fog reveal, scene switch): one packet, fanned
  // out to every module's token:removed / token:added listeners in order.
  socket.on('tokens:diff', ({ added = [], removed = [] } = {}) => {
    const fire = (event, payload) => {
      for (const fn of socket.raw.listeners(event)) fn(payload);
    };
    for (const id of removed) fire('token:removed', { id });
    for (const t of added) fire('token:added', t);
  });
  bus.on('map:changed', () => {
    board.requestRender();
    scheduleList();
  });
  bus.on('room:presence', () => scheduleList());

  // ------------------------------------------------------------------- UI
  ui.tab('tokens', { label: 'Tokens', order: 20, icon: '◉' });
  const addBody = ui.section('tokens', { id: 'add', order: 10, title: 'New token' });

  const nameInput = el('input', { maxlength: 32, placeholder: ctx.isGM() ? 'Goblin Boss' : 'My character', required: true });
  const colorInput = el('input', { type: 'color', value: COLORS[Math.floor(Math.random() * COLORS.length)] });
  const sizeSelect = el('select', {}, SIZES.map((s) => el('option', { value: String(s.value), text: s.label, selected: s.value === 1 })));
  const imageInput = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp' });
  const ownerSelect = ctx.isGM() ? el('select', {}) : null;
  const addBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'submit', text: 'Place on map' });

  function renderOwnerOptions() {
    if (!ownerSelect) return;
    const current = ownerSelect.value;
    ui.clear(ownerSelect);
    ownerSelect.append(el('option', { value: '', text: 'GM only' }));
    for (const p of ctx.players.filter((x) => x.role !== 'gm')) ownerSelect.append(el('option', { value: p.id, text: p.name }));
    ownerSelect.value = [...ownerSelect.options].some((o) => o.value === current) ? current : '';
  }

  addBody.append(
    el(
      'form',
      {
        class: 'token-form',
        onsubmit: async (ev) => {
          ev.preventDefault();
          const name = nameInput.value.trim();
          if (!name) return nameInput.focus();
          addBtn.disabled = true;
          try {
            let image = null;
            const file = imageInput.files?.[0];
            if (file) {
              if (file.size > 5 * 1024 * 1024) throw new Error('Token image is too large (max 5 MB)');
              const form = new FormData();
              form.append('file', file);
              ({ url: image } = await api.post(`/api/rooms/${ctx.room.code}/token-images`, { form }));
            }
            const size = Number(sizeSelect.value);
            const rect = board.visibleRect();
            const probe = { size };
            const pos = snap(probe, rect.x + rect.w / 2, rect.y + rect.h / 2);
            const payload = { name, color: colorInput.value, size, image, x: pos.x, y: pos.y };
            if (ownerSelect) payload.ownerId = ownerSelect.value || null;
            Object.assign(payload, ctx.state.tokenDefaults?.() ?? {}); // e.g. the GM's active layer
            const res = await socket.request('token:add', payload);
            select(res.token.id);
            nameInput.value = '';
            imageInput.value = '';
          } catch (err) {
            ui.toast(err.message, { type: 'error' });
          } finally {
            addBtn.disabled = false;
          }
        },
      },
      ui.field('Name', nameInput),
      el('div', { class: 'inline' }, ui.field('Size', sizeSelect), ui.field('Color', colorInput)),
      ui.field('Portrait (optional)', imageInput),
      ownerSelect ? ui.field('Controlled by', ownerSelect) : null,
      addBtn
    )
  );

  const listBody = ui.section('tokens', { id: 'list', order: 20, title: 'On this map' });
  const list = el('ul', { class: 'list token-list' });
  listBody.append(
    list,
    el('p', { class: 'hint token-help', text: 'Drag tokens on the map. Hold Alt while dropping to skip grid snapping. Del removes the selected token.' })
  );

  function renderList() {
    renderOwnerOptions();
    ui.clear(list);
    const items = visible().sort((a, b) => a.name.localeCompare(b.name));
    if (!items.length) {
      list.append(el('li', { class: 'empty-note', text: 'No tokens on this map yet.' }));
      return;
    }
    for (const t of items) {
      const controllable = canControl(t);
      list.append(
        el(
          'li',
          {
            class: `row token-row${t.id === selectedId ? ' active' : ''}`,
            'data-id': t.id,
            onclick: (ev) => {
              if (ev.target.closest('button, select')) return;
              select(t.id);
              board.centerOn(t.x, t.y);
            },
          },
          t.image ? el('img', { class: 'token-swatch', src: t.image, alt: '' }) : el('span', { class: 'token-swatch', style: { background: t.color } }),
          el('span', { class: 'row-main' }, el('span', { class: 'token-name', text: t.name }), el('small', { class: 'token-owner', text: t.ownerId ? playerName(t.ownerId) : 'GM' })),
          ctx.isGM() ? ownerPicker(t) : null,
          controllable
            ? el(
                'span',
                { class: 'row-actions' },
                el('button', {
                  class: 'btn btn-ghost btn-sm btn-icon',
                  type: 'button',
                  title: 'Rename',
                  'aria-label': `Rename ${t.name}`,
                  text: '✎',
                  onclick: async () => {
                    const name = prompt('Token name', t.name);
                    if (!name || !name.trim()) return;
                    try {
                      await socket.request('token:update', { id: t.id, name: name.trim() });
                    } catch (err) {
                      ui.toast(err.message, { type: 'error' });
                    }
                  },
                }),
                el('button', { class: 'btn btn-danger btn-sm btn-icon', type: 'button', title: 'Remove', 'aria-label': `Remove ${t.name}`, text: '✕', onclick: () => removeToken(t) })
              )
            : null
        )
      );
    }
  }

  function ownerPicker(t) {
    const sel = el(
      'select',
      {
        class: 'owner-select',
        title: 'Controlled by',
        'aria-label': `Who controls ${t.name}`,
        onchange: async () => {
          try {
            await socket.request('token:update', { id: t.id, ownerId: sel.value || null });
          } catch (err) {
            ui.toast(err.message, { type: 'error' });
          }
        },
      },
      el('option', { value: '', text: 'GM' }),
      ctx.players.filter((p) => p.role !== 'gm').map((p) => el('option', { value: p.id, text: p.name }))
    );
    sel.value = ctx.players.some((p) => p.id === t.ownerId && p.role !== 'gm') ? t.ownerId : '';
    return sel;
  }

  renderList();
}

// Scenes (F-009): the GM's scene manager. A scene is a map with its own grid,
// tokens, fog and templates (all stored per map by their modules).
//
// GM: Scenes tab with the scene list (thumbnails, rename, duplicate, reorder by
// drag or arrows, delete), "New scene" upload (private by default), preview a
// scene without moving the players, and move everyone or chosen players. A
// board banner shows while previewing.
// Everyone: a short title card when the scene you are in changes.
//
// Server events used: map:library (GM), map:state (via bus 'map:changed'),
// scene:view, scene:move, scene:duplicate, scene:reorder, map:rename, map:remove.

const ACCEPT = 'image/png,image/jpeg,image/webp';
const MAX_BYTES = 20 * 1024 * 1024;
const THUMB_W = 320;
const THUMB_H = 200;

export function init(ctx) {
  const { el, ui, socket, bus, board, api } = ctx;
  ui.stylesheet('/css/modules/scenes.css');
  const boardEl = board.canvas.parentElement;

  // ------------------------------------------------------ title card (all)
  const titleCard = el('div', { class: 'scene-titlecard', 'aria-live': 'polite' });
  boardEl.append(titleCard);
  let shownId; // undefined until the first map:state arrives (no card on load)
  let titleTimer = null;
  bus.on('map:changed', (state) => {
    const id = state.active?.id ?? null;
    if (shownId !== undefined && id !== shownId && state.active) {
      ui.clear(titleCard);
      titleCard.append(
        el('span', { class: 'scene-titlecard-kicker', text: state.preview ? 'Previewing' : 'Scene' }),
        el('span', { class: 'scene-titlecard-name', text: state.active.name })
      );
      titleCard.classList.remove('show');
      void titleCard.offsetWidth; // restart the animation
      titleCard.classList.add('show');
      clearTimeout(titleTimer);
      titleTimer = setTimeout(() => titleCard.classList.remove('show'), 2600);
    }
    shownId = id;
  });

  if (!ctx.isGM()) return;

  // -------------------------------------------------------------- GM state
  let library = { maps: [], activeId: null, views: {}, viewId: null };
  const byId = (id) => library.maps.find((m) => m.id === id) ?? null;
  const players = () => (ctx.players ?? []).filter((p) => p.role !== 'gm');
  const sceneOf = (pid) => library.views[pid] ?? library.activeId;
  const playersIn = (id) => players().filter((p) => sceneOf(p.id) === id);

  const request = async (event, data, ok) => {
    try {
      const res = await socket.request(event, data);
      if (ok) ui.toast(typeof ok === 'function' ? ok(res) : ok, { type: 'success' });
      return res;
    } catch (err) {
      ui.toast(err.message, { type: 'error' });
      return null;
    }
  };

  const preview = (id) => request('scene:view', { id });
  const moveAll = (id) => request('scene:move', { id }, id ? `Players moved to ${byId(id)?.name ?? 'the scene'}` : 'The table is cleared');

  // ----------------------------------------------------------- board banner
  const bannerName = el('strong', { class: 'scene-banner-name' });
  const bannerSub = el('span', { class: 'scene-banner-sub' });
  const banner = el(
    'div',
    { class: 'scene-banner', hidden: true, role: 'status' },
    el('span', { class: 'scene-banner-tag', text: 'Preview' }),
    el('span', { class: 'scene-banner-text' }, bannerName, bannerSub),
    el('button', { class: 'btn btn-primary btn-sm', type: 'button', text: 'Move players here', onclick: () => moveAll(library.viewId) }),
    el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Back to players', title: 'Return to the scene the players are in', onclick: () => preview(null) })
  );
  boardEl.append(banner);

  function renderBanner() {
    const viewing = byId(library.viewId);
    const on = !!viewing && library.viewId !== library.activeId;
    banner.hidden = !on;
    if (!on) return;
    bannerName.textContent = viewing.name;
    const main = byId(library.activeId);
    const here = playersIn(viewing.id).length;
    bannerSub.textContent =
      (main ? `Players are in ${main.name}` : 'The players see an empty table') + (here ? ` · ${here} moved here` : '');
  }

  // ------------------------------------------------------------------- tab
  ui.tab('scenes', { label: 'Scenes', order: 25, icon: '❖' });

  // --- table status
  const status = ui.section('scenes', { id: 'status', order: 10, title: 'At the table' });
  const statusMain = el('div', { class: 'scene-status-main' });
  const statusSplit = el('ul', { class: 'scene-status-split' });
  const clearBtn = el('button', {
    class: 'btn btn-ghost btn-sm',
    type: 'button',
    text: 'Clear the table',
    title: 'Players see an empty table until you move them to a scene',
    onclick: () => moveAll(null),
  });
  status.append(statusMain, statusSplit, el('div', { class: 'scene-status-actions' }, clearBtn));

  function renderStatus() {
    const main = byId(library.activeId);
    ui.clear(statusMain);
    statusMain.append(
      el('span', { class: 'muted', text: 'Players are in ' }),
      el('strong', { text: main ? main.name : 'an empty table' })
    );
    ui.clear(statusSplit);
    for (const p of players()) {
      const id = library.views[p.id];
      if (!id || !byId(id)) continue;
      statusSplit.append(
        el(
          'li',
          {},
          el('span', { class: `presence-dot${p.online ? ' on' : ''}` }),
          el('span', { class: 'scene-split-name', text: p.name }),
          el('span', { class: 'muted', text: ' is in ' }),
          el('span', { class: 'scene-split-scene', text: byId(id).name }),
          el('button', {
            class: 'btn btn-ghost btn-sm scene-split-back',
            type: 'button',
            text: 'Rejoin party',
            title: `Move ${p.name} back to the main scene`,
            disabled: !library.activeId,
            onclick: () => request('scene:move', { id: library.activeId, playerIds: [p.id] }),
          })
        )
      );
    }
    clearBtn.disabled = !library.activeId;
  }

  // --- new scene
  const create = ui.section('scenes', { id: 'new', order: 20, title: 'New scene' });
  const fileInput = el('input', { type: 'file', accept: ACCEPT, required: true });
  const nameInput = el('input', { maxlength: 60, placeholder: 'Scene name (optional)' });
  const showNow = el('input', { type: 'checkbox' });
  const createBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'submit', text: 'Create scene' });
  create.append(
    el(
      'form',
      {
        class: 'scene-new',
        onsubmit: async (ev) => {
          ev.preventDefault();
          const file = fileInput.files?.[0];
          if (!file) return ui.toast('Choose a map image first', { type: 'error' });
          if (file.size > MAX_BYTES) return ui.toast('Map image is too large (max 20 MB)', { type: 'error' });
          const form = new FormData();
          form.append('name', nameInput.value.trim());
          form.append('activate', showNow.checked ? 'true' : 'false');
          form.append('file', file);
          createBtn.disabled = true;
          createBtn.textContent = 'Uploading…';
          try {
            await api.post(`/api/rooms/${ctx.room.code}/maps`, { form });
            fileInput.value = '';
            nameInput.value = '';
            ui.toast(showNow.checked ? 'Scene created and shown to the players' : 'Scene created. Only you can see it for now.', { type: 'success' });
          } catch (err) {
            ui.toast(err.message, { type: 'error' });
          } finally {
            createBtn.disabled = false;
            createBtn.textContent = 'Create scene';
          }
        },
      },
      ui.field('Map image (PNG, JPEG, WebP · max 20 MB)', fileInput),
      ui.field('Name', nameInput),
      el('label', { class: 'check' }, showNow, 'Show to the players right away'),
      createBtn
    )
  );

  // --- scene list
  const listBody = ui.section('scenes', { id: 'list', order: 30, title: 'Scenes', grow: true });
  const list = el('ol', { class: 'scene-list', 'aria-label': 'Scenes' });
  listBody.append(list);

  const openPicker = new Set(); // scene ids with the "move players" picker open
  let renaming = null; // scene id being renamed
  let armedDelete = null; // scene id whose delete button awaits confirmation
  let armedTimer = null;
  let dragId = null;

  function reorder(ids) {
    // Optimistic: the server re-sends the library either way.
    library = { ...library, maps: ids.map(byId) };
    renderList();
    request('scene:reorder', { ids });
  }
  function moveBy(id, delta) {
    const ids = library.maps.map((m) => m.id);
    const i = ids.indexOf(id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    reorder(ids);
  }

  function iconBtn(text, label, onclick, extra = '') {
    return el('button', { class: `btn btn-ghost btn-sm btn-icon ${extra}`, type: 'button', title: label, 'aria-label': label, text, onclick });
  }

  function renameField(scene) {
    const input = el('input', { class: 'scene-rename', maxlength: 60, value: scene.name, 'aria-label': 'Scene name' });
    let done = false;
    const finish = (save) => {
      if (done) return;
      done = true;
      renaming = null;
      const name = input.value.trim();
      if (save && name && name !== scene.name) request('map:rename', { id: scene.id, name });
      renderList();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') finish(true);
      else if (e.key === 'Escape') finish(false);
      e.stopPropagation(); // no board shortcuts while typing
    });
    input.addEventListener('blur', () => finish(true));
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
    return input;
  }

  function picker(scene) {
    const all = players();
    if (!all.length) return el('div', { class: 'scene-picker' }, el('p', { class: 'empty-note', text: 'No players have joined yet.' }));
    const boxes = all.map((p) => {
      const box = el('input', { type: 'checkbox', checked: sceneOf(p.id) !== scene.id, value: p.id });
      const where = byId(sceneOf(p.id));
      return el(
        'label',
        { class: 'check scene-picker-row' },
        box,
        el('span', { class: `presence-dot${p.online ? ' on' : ''}` }),
        el('span', { class: 'scene-picker-name', text: p.name }),
        el('span', { class: 'scene-picker-where', text: where ? (where.id === scene.id ? 'here' : where.name) : 'empty table' })
      );
    });
    return el(
      'div',
      { class: 'scene-picker' },
      el('div', { class: 'scene-picker-title', text: 'Move these players here' }),
      boxes,
      el(
        'div',
        { class: 'scene-picker-actions' },
        el('button', {
          class: 'btn btn-secondary btn-sm',
          type: 'button',
          text: 'Move selected',
          onclick: async () => {
            const ids = boxes.map((b) => b.querySelector('input')).filter((b) => b.checked).map((b) => b.value);
            if (!ids.length) return ui.toast('Tick at least one player', { type: 'error' });
            const res = await request('scene:move', { id: scene.id, playerIds: ids }, `Moved ${ids.length} player${ids.length > 1 ? 's' : ''} to ${scene.name}`);
            if (res) {
              openPicker.delete(scene.id);
              renderList();
            }
          },
        }),
        el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Cancel', onclick: () => (openPicker.delete(scene.id), renderList()) })
      )
    );
  }

  function card(scene, index) {
    const isLive = scene.id === library.activeId;
    const isViewing = scene.id === library.viewId;
    const here = playersIn(scene.id);
    const split = here.filter((p) => library.views[p.id] === scene.id);

    const badges = el('div', { class: 'scene-badges' });
    if (isLive) badges.append(el('span', { class: 'scene-badge live', text: 'Players' }));
    else if (split.length) badges.append(el('span', { class: 'scene-badge split', text: `${split.length} player${split.length > 1 ? 's' : ''}` }));
    if (isViewing) badges.append(el('span', { class: 'scene-badge viewing', text: 'You' }));

    const thumbSrc = scene.thumb || scene.url;
    const thumb = el(
      'button',
      {
        class: 'scene-thumb',
        type: 'button',
        title: isViewing ? 'You are looking at this scene' : `Preview ${scene.name}`,
        'aria-label': `Preview ${scene.name}`,
        onclick: () => !isViewing && preview(scene.id),
      },
      el('img', { src: thumbSrc, alt: '', loading: 'lazy', decoding: 'async', draggable: false }),
      badges
    );

    const meta = isLive
      ? `${here.length} player${here.length === 1 ? '' : 's'} here`
      : split.length
        ? `${split.map((p) => p.name).join(', ')}`
        : 'Hidden from players';

    const del = el('button', {
      class: `btn btn-sm btn-icon ${armedDelete === scene.id ? 'btn-danger armed' : 'btn-ghost'}`,
      type: 'button',
      title: armedDelete === scene.id ? 'Click again to delete' : 'Delete scene',
      'aria-label': armedDelete === scene.id ? `Confirm deleting ${scene.name}` : `Delete ${scene.name}`,
      text: armedDelete === scene.id ? 'Delete?' : '✕',
      onclick: () => {
        clearTimeout(armedTimer);
        if (armedDelete === scene.id) {
          armedDelete = null;
          request('map:remove', { id: scene.id }, `Deleted ${scene.name}`);
          return;
        }
        armedDelete = scene.id;
        armedTimer = setTimeout(() => ((armedDelete = null), renderList()), 3500);
        renderList();
      },
    });

    const li = el(
      'li',
      {
        class: `scene-card${isLive ? ' is-live' : ''}${isViewing ? ' is-viewing' : ''}`,
        draggable: renaming !== scene.id,
        dataset: { id: scene.id },
        ondragstart: (e) => {
          dragId = scene.id;
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', scene.id);
          li.classList.add('dragging');
        },
        ondragend: () => {
          dragId = null;
          li.classList.remove('dragging');
          for (const n of list.querySelectorAll('.drop-before, .drop-after')) n.classList.remove('drop-before', 'drop-after');
        },
        ondragover: (e) => {
          if (!dragId || dragId === scene.id) return;
          e.preventDefault();
          const after = e.offsetY > li.offsetHeight / 2;
          li.classList.toggle('drop-after', after);
          li.classList.toggle('drop-before', !after);
        },
        ondragleave: () => li.classList.remove('drop-before', 'drop-after'),
        ondrop: (e) => {
          e.preventDefault();
          const after = li.classList.contains('drop-after');
          li.classList.remove('drop-before', 'drop-after');
          if (!dragId || dragId === scene.id) return;
          const ids = library.maps.map((m) => m.id).filter((id) => id !== dragId);
          ids.splice(ids.indexOf(scene.id) + (after ? 1 : 0), 0, dragId);
          reorder(ids);
        },
      },
      thumb,
      el(
        'div',
        { class: 'scene-body' },
        renaming === scene.id
          ? renameField(scene)
          : el('div', { class: 'scene-name', text: scene.name, title: `${scene.name} (double-click to rename)`, ondblclick: () => ((renaming = scene.id), renderList()) }),
        el('div', { class: `scene-meta${isLive || split.length ? ' has-players' : ''}`, text: meta }),
        el(
          'div',
          { class: 'scene-actions' },
          isViewing
            ? el('span', { class: 'scene-viewing-note', text: 'Viewing' })
            : el('button', { class: 'btn btn-sm', type: 'button', text: 'Preview', title: 'Look at this scene without moving the players', onclick: () => preview(scene.id) }),
          isLive && !Object.keys(library.views).length
            ? null
            : el('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Move all here', title: 'Move every player to this scene', onclick: () => moveAll(scene.id) }),
          iconBtn('⇄', 'Move some players here', () => {
            if (openPicker.has(scene.id)) openPicker.delete(scene.id);
            else openPicker.add(scene.id);
            renderList();
          }, openPicker.has(scene.id) ? 'on' : '')
        ),
        el(
          'div',
          { class: 'scene-tools' },
          iconBtn('✎', `Rename ${scene.name}`, () => ((renaming = scene.id), renderList())),
          iconBtn('⧉', `Duplicate ${scene.name}`, () =>
            request('scene:duplicate', { id: scene.id }, (res) =>
              res.skippedTokens ? `Duplicated (${res.skippedTokens} tokens skipped: token limit reached)` : `Duplicated as ${res.scene.name}`
            )
          ),
          iconBtn('↑', 'Move up in the list', () => moveBy(scene.id, -1), index === 0 ? 'invisible' : ''),
          iconBtn('↓', 'Move down in the list', () => moveBy(scene.id, 1), index === library.maps.length - 1 ? 'invisible' : ''),
          del
        )
      ),
      openPicker.has(scene.id) ? picker(scene) : null
    );
    return li;
  }

  function renderList() {
    // Keep the rename box alive while the server pushes unrelated updates.
    if (renaming && list.contains(document.activeElement) && document.activeElement.classList.contains('scene-rename')) return;
    ui.clear(list);
    if (!library.maps.length) {
      list.append(el('li', { class: 'empty-note', text: 'No scenes yet. Upload a map above to create your first scene.' }));
    }
    library.maps.forEach((scene, i) => list.append(card(scene, i)));
    ui.tab('scenes', { label: library.maps.length ? `Scenes (${library.maps.length})` : 'Scenes' });
  }

  function renderAll() {
    for (const id of [...openPicker]) if (!byId(id)) openPicker.delete(id);
    renderStatus();
    renderList();
    renderBanner();
  }

  socket.on('map:library', (lib) => {
    library = { maps: [], activeId: null, views: {}, viewId: null, ...lib };
    renderAll();
    maybeThumbnail();
  });
  bus.on('room:presence', renderAll);

  // ------------------------------------------------------------ thumbnails
  // The GM's browser renders a small cover-cropped thumbnail the first time it
  // shows a scene and stores it on the server (so the list loads fast).
  const thumbTried = new Set();
  async function maybeThumbnail() {
    const scene = byId(ctx.state.map?.active?.id);
    if (!scene || scene.thumb || thumbTried.has(scene.id)) return;
    const img = board.image(scene.url);
    if (!img || !img.naturalWidth) return; // board:image fires when it has loaded
    thumbTried.add(scene.id);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = THUMB_W;
      canvas.height = THUMB_H;
      const g = canvas.getContext('2d');
      const scale = Math.max(THUMB_W / img.naturalWidth, THUMB_H / img.naturalHeight);
      const w = img.naturalWidth * scale;
      const h = img.naturalHeight * scale;
      g.imageSmoothingQuality = 'high';
      g.drawImage(img, (THUMB_W - w) / 2, (THUMB_H - h) / 2, w, h);
      let blob = await new Promise((r) => canvas.toBlob(r, 'image/webp', 0.82));
      if (!blob || blob.type !== 'image/webp') blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
      if (!blob) return;
      const form = new FormData();
      form.append('file', blob, blob.type === 'image/webp' ? 'thumb.webp' : 'thumb.jpg');
      await api.post(`/api/rooms/${ctx.room.code}/scenes/${encodeURIComponent(scene.id)}/thumb`, { form });
    } catch (err) {
      console.warn('[scenes] thumbnail failed', err);
    }
  }
  bus.on('board:image', (url) => {
    if (url === ctx.state.map?.active?.url) maybeThumbnail();
  });
  bus.on('map:changed', () => {
    renderBanner();
    maybeThumbnail();
  });

  renderAll();
}

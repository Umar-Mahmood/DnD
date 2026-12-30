// Landing page (F-047): show the next session on "Your recent tables" and
// "My tables". Rows carry data-room (and data-player for account seats); the
// server answers only for seats this browser holds a key for, or seats the
// signed-in account owns.
import { store } from '../core/store.js';
import { el } from '../core/dom.js';
import { countdown } from './schedule-logic.js';

const fmt = (ms) => new Date(ms).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

export function mountLanding() {
  if (!document.querySelector('link[href="/css/modules/schedule.css"]')) {
    document.head.append(el('link', { rel: 'stylesheet', href: '/css/modules/schedule.css' }));
  }
  let cache = { key: '', at: 0, next: {} };
  let timer = null;

  function rows() {
    return [...document.querySelectorAll('li[data-room]')];
  }

  async function lookup(list) {
    const seats = [];
    const accountSeats = [];
    const seen = new Set();
    for (const li of list) {
      const code = li.dataset.room;
      const key = store.getKey(code);
      if (key && !seen.has(`k:${code}`)) {
        seen.add(`k:${code}`);
        seats.push({ code, key });
      } else if (li.dataset.player && !seen.has(`a:${code}`)) {
        seen.add(`a:${code}`);
        accountSeats.push({ code, playerId: li.dataset.player });
      }
    }
    const k = JSON.stringify([seats.map((s) => s.code), accountSeats.map((s) => s.code)]);
    if (k === cache.key && Date.now() - cache.at < 60_000) return cache.next;
    if (!seats.length && !accountSeats.length) return {};
    const res = await fetch('/api/schedule/next', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ seats: seats.slice(0, 30), accountSeats: accountSeats.slice(0, 30) }),
    });
    if (!res.ok) return {};
    const next = (await res.json()).next ?? {};
    cache = { key: k, at: Date.now(), next };
    return next;
  }

  async function decorate() {
    const list = rows();
    if (!list.length) return;
    let next;
    try {
      next = await lookup(list);
    } catch {
      return;
    }
    const now = Date.now();
    for (const li of list) {
      const info = next[li.dataset.room];
      const meta = li.querySelector('.recent-meta');
      if (!meta) continue;
      meta.querySelector('.tag-next')?.remove();
      if (!info) continue;
      let tag;
      if (info.poll) tag = el('span', { class: 'tag tag-next', text: 'Vote on next session' });
      else if (info.end > now) {
        const live = now >= info.start;
        tag = el('span', {
          class: `tag tag-next${!live && info.start - now < 86400_000 ? ' soon' : ''}`,
          title: `${info.title}: ${fmt(info.start)}`,
          text: live ? 'Session in progress' : `Next: ${fmt(info.start)} (${countdown(info.start, now)})`,
        });
      }
      if (tag) meta.prepend(tag);
    }
  }

  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(decorate, 250);
  };
  // The lists are re-rendered by landing.js and accounts.js; follow them.
  const obs = new MutationObserver((muts) => {
    if (muts.some((m) => [...m.addedNodes].some((n) => n.nodeType === 1 && (n.matches?.('li[data-room]') || n.querySelector?.('li[data-room]'))))) schedule();
  });
  obs.observe(document.body, { childList: true, subtree: true });
  schedule();
  setInterval(decorate, 60_000);
}

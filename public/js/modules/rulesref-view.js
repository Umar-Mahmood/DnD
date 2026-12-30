// Shared DOM helpers for the rules reference (F-028) and the GM screen (F-071):
// loading the SRD rules data once, and rendering rules blocks safely (text
// nodes only, never innerHTML). Not a module of its own (not in index.json).

import { buildIndex, rulesIndexEntries, CATEGORIES } from './rulesref-logic.js';

export const SRD_NOTE = 'Rules text: SRD 5.1 by Wizards of the Coast LLC, CC BY 4.0.';
export const DATA_URL = '/js/modules/rulesref-srd.json';

let loading = null;
/** The rules data + its search index, fetched once per page. */
export function loadRules() {
  loading ??= fetch(DATA_URL, { credentials: 'same-origin' })
    .then((res) => {
      if (!res.ok) throw new Error(`Rules data: HTTP ${res.status}`);
      return res.json();
    })
    .then((data) => {
      const byId = new Map(data.sections.map((s) => [s.id, s]));
      return { data, sections: data.sections, byId, index: buildIndex(rulesIndexEntries(data.sections)), categories: CATEGORIES };
    })
    .catch((err) => {
      loading = null; // allow a retry
      throw err;
    });
  return loading;
}

/** Rules blocks as DOM nodes. `opts.compact` drops sub-headings' margins (cards). */
export function renderBlocks(el, blocks, { tableClass = 'rr-table' } = {}) {
  const out = [];
  let list = null;
  for (const b of blocks ?? []) {
    if (b.t !== 'li') list = null;
    if (b.t === 'h') out.push(el('h5', { class: 'rr-h', text: b.text }));
    else if (b.t === 'li') {
      if (!list) {
        list = el('ul', { class: 'rr-list' });
        out.push(list);
      }
      list.append(el('li', { text: b.text }));
    } else if (b.t === 'table') {
      out.push(
        el('div', { class: 'rr-table-wrap' },
          el('table', { class: tableClass },
            el('caption', { text: b.caption }),
            el('thead', {}, el('tr', {}, b.columns.map((c) => el('th', { scope: 'col', text: c })))),
            el('tbody', {}, b.rows.map((r) => el('tr', {}, r.map((c, i) => (i === 0 ? el('th', { scope: 'row', text: c }) : el('td', { text: c })))))))));
    } else if (b.lead && b.text.startsWith(b.lead)) {
      out.push(el('p', { class: 'rr-p' }, el('strong', { text: b.lead }), b.text.slice(b.lead.length)));
    } else out.push(el('p', { class: 'rr-p', text: b.text }));
  }
  return out;
}

/** The first table block with this id in a section, or null. */
export const tableOf = (section, id) => section?.blocks?.find((b) => b.t === 'table' && b.id === id) ?? null;

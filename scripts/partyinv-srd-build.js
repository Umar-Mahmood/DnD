// Regenerates server/modules/partyinv/srd-items.json (F-049 party inventory).
//
// Usage: node scripts/partyinv-srd-build.js <srcDir> <srd-raw.txt> <generators-srd.js abs path> <out.json>
//   srcDir holds the 5e-bits SRD 5.1 transcription (equip.json = 5e-SRD-Equipment.json,
//   items.json = 5e-SRD-Magic-Items.json from
//   https://raw.githubusercontent.com/5e-bits/5e-database/main/src/2014/en/), and
//   srd-raw.txt is `pdftotext -raw SRD_CC_v5.1.pdf` of the official
//   https://media.wizards.com/2023/downloads/dnd/SRD_CC_v5.1.pdf.
//
// Only items whose names F-048 already verified against the PDF are kept.
// Equipment: weight, price and stat line from 5e-bits; description paragraphs
// only when found in the PDF text. Magic items: the rules text is cut straight
// from the PDF's "Magic Items A-Z" section (not the transcription).
//
// This work includes material taken from the System Reference Document 5.1
// ("SRD 5.1") by Wizards of the Coast LLC, licensed under CC BY 4.0
// (https://creativecommons.org/licenses/by/4.0/legalcode).
import fs from 'node:fs';
const [srcDir, pdfTxt, genSrd, out] = process.argv.slice(2);
const equip = JSON.parse(fs.readFileSync(srcDir + '/equip.json', 'utf8'));
const items = JSON.parse(fs.readFileSync(srcDir + '/items.json', 'utf8'));
const { EQUIPMENT, MAGIC_ITEMS } = await import(genSrd);
const norm = (s) => s.toLowerCase().replace(/[’‘']/g, "'").replace(/[“”]/g, '"').replace(/[­‐‑]/g, '-').replace(/[–—]/g, '-').replace(/-\s+/g, '-').replace(/[^a-z0-9'"%+\-/., ]/g, ' ').replace(/\s+/g, ' ').trim();
const pdf = norm(fs.readFileSync(pdfTxt, 'utf8'));
const pdfNoHy = pdf.replace(/-/g, '');
function inPdf(p) {
  const n = norm(p);
  if (!n) return true;
  if (pdf.includes(n) || pdfNoHy.includes(n.replace(/-/g, ''))) return true;
  // Column breaks / page footers split paragraphs: accept when nearly all 6-word shingles appear.
  const w = n.replace(/-/g, '').split(' ');
  if (w.length < 6) return false;
  let hit = 0, tot = 0;
  for (let i = 0; i + 6 <= w.length; i += 3) { tot++; if (pdfNoHy.includes(w.slice(i, i + 6).join(' '))) hit++; }
  return hit / tot >= 0.9;
}
const eqNames = new Map(EQUIPMENT.map((r) => [r[0], r]));
const mgNames = new Map(MAGIC_ITEMS.map((r) => [r[0], r]));
const UNIT = { cp: 0.01, sp: 0.1, ep: 0.5, gp: 1, pp: 10 };
const stats = { eq: 0, mg: 0, paras: 0, dropped: 0, droppedNames: [] };
const outItems = [];
const short = (s) => s.replace(/\s+/g, ' ').trim();
for (const i of equip) {
  if (!eqNames.has(i.name)) continue;
  const lines = [];
  if (i.damage) {
    const props = (i.properties || []).map((p) => p.name);
    let l = `${i.damage.damage_dice} ${i.damage.damage_type?.name?.toLowerCase() ?? ''}`.trim();
    if (i.two_handed_damage) l += `; versatile (${i.two_handed_damage.damage_dice})`;
    if (i.range?.long) l += `; range ${i.range.normal}/${i.range.long}`;
    const p = props.filter((x) => x !== 'Versatile');
    if (p.length) l += `; ${p.join(', ').toLowerCase()}`;
    lines.push(`${i.category_range ?? 'Weapon'}: ${l}.`);
  }
  if (i.armor_class) {
    const ac = i.armor_category === 'Shield' ? `+${i.armor_class.base} AC` : `AC ${i.armor_class.base}${i.armor_class.dex_bonus ? (i.armor_class.max_bonus ? ` + Dex modifier (max ${i.armor_class.max_bonus})` : ' + Dex modifier') : ''}`;
    let l = `${i.armor_category} armor: ${ac}`;
    if (i.str_minimum) l += `; Str ${i.str_minimum}`;
    if (i.stealth_disadvantage) l += '; disadvantage on Stealth';
    lines.push(l + '.');
  }
  for (const p of i.desc || []) { stats.paras++; if (inPdf(p)) lines.push(short(p)); else { stats.dropped++; stats.droppedNames.push(i.name); } }
  stats.eq++;
  outItems.push({ k: i.index, n: i.name, c: i.equipment_category?.name ?? 'Equipment', w: Number(i.weight) || 0, v: Math.round((i.cost?.quantity ?? 0) * (UNIT[i.cost?.unit] ?? 0) * 100) / 100, t: lines.join('\n').slice(0, 1800) });
}
// Magic items: rules text straight from the PDF's "Magic Items A-Z" section.
const raw = fs.readFileSync(pdfTxt, 'utf8').split('\n');
const start = raw.findIndex((l) => l.trim() === 'Magic Items A-Z');
const end = raw.findIndex((l, i) => i > start && l.trim() === 'Sentient Magic Items');
const sections = []; // { title, lines: [raw] }
for (let i = start + 1; i < end; i++) {
  const l = raw[i].replace(/\r/g, '');
  const tabless = !/[\t\u00a0]/.test(l);
  if (tabless && /^[A-Z]/.test(l.trim()) && !/[.:]$/.test(l.trim())) {
    const prev = sections[sections.length - 1];
    if (prev && prev.lines.length === 0) prev.title += ' ' + l.trim(); // wrapped heading
    else sections.push({ title: l.trim(), lines: [] });
  } else if (sections.length) sections[sections.length - 1].lines.push(raw[i]);
}
function sectionText(sec) {
  const paras = [];
  for (const [li, l] of sec.lines.entries()) {
    const startsPara = li === 1;
    const startsPara2 = /^[\t\r\u00a0 ]+\S/.test(l) && /^\t/.test(l);
    const t = l.replace(/[\u00ad\u2010\u2011]+/g, '-').replace(/-{2,}/g, '-').replace(/[\t\r\u00a0]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!t || /^System Reference Document 5\.1 \d+$/.test(t)) continue;
    if (startsPara || startsPara2 || !paras.length) paras.push(t);
    else {
      const p = paras[paras.length - 1];
      paras[paras.length - 1] = /[A-Za-z]-$/.test(p) ? p + t : p + ' ' + t;
    }
  }
  return paras.join('\n');
}
const words = (s) => new Set(s.toLowerCase().replace(/[^a-z0-9+ ]/g, ' ').split(/\s+/).filter((w) => w && !['of', 'the', 'and', 'or'].includes(w)));
const byTitle = new Map(sections.map((x) => [x.title.toLowerCase(), x]));
const unmatched = [];
for (const [name, rarity, cat] of MAGIC_ITEMS) {
  let sec = byTitle.get(name.toLowerCase());
  if (!sec) {
    const nw = words(name);
    let best = null;
    for (const x of sections) {
      const tw = words(x.title);
      if (tw.size && [...tw].every((w) => nw.has(w)) && (!best || tw.size > words(best.title).size)) best = x;
    }
    if (!best) {
      const base = name.split(/,| \(/)[0].toLowerCase();
      best = sections.find((x) => x.title.toLowerCase().startsWith(base + ',')) ?? null;
    }
    sec = best;
  }
  if (!sec) { unmatched.push(name); continue; }
  stats.mg++;
  const src = items.find((i) => i.name === name);
  outItems.push({ k: src?.index ?? name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''), n: name, c: cat || 'Magic item', r: rarity, w: 0, v: 0, ...(sec.title !== name ? { s: sec.title } : {}), t: sectionText(sec).slice(0, 6000) });
}
console.error('unmatched', unmatched);
const keys = new Set();
for (const it of outItems) { if (keys.has(it.k)) throw new Error('dup ' + it.k); keys.add(it.k); }
console.error(JSON.stringify({ ...stats, droppedNames: [...new Set(stats.droppedNames)].slice(0, 60) }));
fs.writeFileSync(out, JSON.stringify({ schemaVersion: 1, source: 'SRD 5.1 (CC-BY-4.0)', items: outItems }));
console.error('bytes', fs.statSync(out).size, 'items', outItems.length);

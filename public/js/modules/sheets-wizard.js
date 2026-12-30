// Sheets v3 dialogs: the character builder wizard, the level-up flow and the
// rest dialog (F-033). Owned by the sheets module (imported by sheets.js, not
// in index.json). Rules are the pure sheets-build.js, run here for previews;
// the server re-validates and applies everything (sheets:build / levelup / rest).

import { ABILITIES, ABILITY_KEYS, SKILLS, abilityMod, fmtMod, profBonus, hitDicePools, SRD_ATTRIBUTION } from './sheets-rules.js';
import {
  STANDARD_ARRAY,
  POINT_BUY,
  pointBuyCost,
  SPECIES_EXTRA,
  DRACONIC_ANCESTRY,
  LANGUAGES,
  CUSTOM_BACKGROUND,
  classByKey,
  speciesByKey,
  backgroundByKey,
  spellcastingFor,
  classSpells,
  asiLevels,
  suggestChoices,
  buildCharacter,
  levelUpPlan,
  levelUpOps,
  multiclassBlock,
  shortRestOps,
  longRestOps,
  averageHp,
  BuildError,
} from './sheets-build.js';
import { floatWindow, paragraphs } from './sheets-ui.js';

/** Element.append, but flattening arrays and skipping null / false (native append prints them). */
const put = (node, ...kids) => {
  for (const k of kids.flat(Infinity)) if (k !== null && k !== undefined && k !== false) node.append(k);
  return node;
};

const ABL_NAME = Object.fromEntries(ABILITIES.map((a) => [a.key, a.label ?? a.name ?? a.key]));
const SKILL_NAME = Object.fromEntries(SKILLS.map((s) => [s.key, s.label]));
const ORD = ['Cantrips', '1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th', '9th'];
const CLASS_BLURB = {
  barbarian: 'Rage-fuelled warrior; tough, hits hard.',
  bard: 'Inspiring performer; magic, skills and support.',
  cleric: 'Divine caster; healing, armour, Channel Divinity.',
  druid: 'Nature caster; Wild Shape and versatile spells.',
  fighter: 'Master of arms; armour, Second Wind, Action Surge.',
  monk: 'Unarmoured martial artist powered by ki.',
  paladin: 'Holy knight; heavy armour, smites, healing hands.',
  ranger: 'Wilderness hunter; bows, tracking, nature magic.',
  rogue: 'Sneak Attack, expertise and cunning.',
  sorcerer: 'Innate magic; sorcery points, few but flexible spells.',
  warlock: 'Pact magic from a patron; invocations, Eldritch Blast.',
  wizard: 'Scholar of arcane magic; the biggest spell list.',
};

export function createWizards(ctx, { sheets, onCreated }) {
  const { el, ui, socket } = ctx;
  let srdP = null;
  const srd = () => {
    srdP ??= socket.request('sheets:srd', {}).then((r) => r.srd);
    srdP.catch(() => (srdP = null));
    return srdP;
  };
  const spellList = async () => (ctx.state.spells ? ctx.state.spells.list() : []);
  const fail = (err) => ui.toast(err.message, { type: 'error' });

  // Shared small controls.
  const chipToggle = (label, on, onChange, { disabled = false, title = '' } = {}) => {
    const b = el('button', { type: 'button', class: `wz-chip${on ? ' on' : ''}`, 'aria-pressed': String(on), disabled, title, text: label });
    b.addEventListener('click', () => onChange(!on));
    return b;
  };
  const select = (options, value, onChange, label) => {
    const s = el('select', { class: 'sh-in', 'aria-label': label }, options.map((o) => el('option', { value: o.value, text: o.label, disabled: !!o.disabled })));
    s.value = value ?? '';
    s.addEventListener('change', () => onChange(s.value));
    return s;
  };

  // ================================================================ builder
  async function openBuilder({ ownerId } = {}) {
    let data;
    let spells;
    try {
      [data, spells] = await Promise.all([srd(), spellList()]);
    } catch (err) {
      return fail(err);
    }
    const w = floatWindow(ctx, { title: 'New character', cls: 'wz', width: 920, label: 'Character builder' });
    const steps = [
      { id: 'species', label: 'Species' },
      { id: 'class', label: 'Class' },
      { id: 'background', label: 'Background' },
      { id: 'abilities', label: 'Abilities' },
      { id: 'skills', label: 'Skills' },
      { id: 'equipment', label: 'Equipment' },
      { id: 'spells', label: 'Spells', when: () => !!caster() },
      { id: 'review', label: 'Review' },
    ];
    let step = 0;
    let rolled = null;
    let touchedScores = false;
    let ch = { name: '', level: 1, species: '', classKey: '', speciesChoices: {}, skills: [], background: data.backgrounds[0]?.key ?? 'custom', backgroundSkills: [], abilityMethod: 'standard', baseScores: {}, asi: [], hp: 'average', equipment: { mode: 'gear', picks: [], bgPicks: [] }, spells: { cantrips: [], known: [] }, color: '#8b1e1e', alignment: '' };
    let placeToken = !!ctx.state.sheetLinks?.place && !!ctx.state.map?.active;

    const species = () => speciesByKey(data, ch.species);
    const cls = () => classByKey(data, ch.classKey);
    const finalScores = () => {
      const sp = species();
      const out = {};
      for (const k of ABILITY_KEYS) {
        out[k] = (ch.baseScores[k] ?? 10) + (sp?.abilityBonuses[k] ?? 0) + (sp?.abilityChoice && ch.speciesChoices.abilities?.includes(k) ? sp.abilityChoice.bonus : 0);
      }
      for (const a of ch.asi) for (const [k, v] of Object.entries(a.abilities ?? {})) out[k] += v;
      return out;
    };
    const caster = () => (cls() ? spellcastingFor(data, cls().key, ch.level, finalScores()) : null);

    /** Re-seed the choices that depend on class / species / level from the suggestions. */
    function reseed({ keepScores = touchedScores } = {}) {
      if (!ch.classKey || !ch.species) return;
      const s = suggestChoices(data, spells, { classKey: ch.classKey, species: ch.species, level: ch.level });
      const keep = { name: ch.name, color: ch.color, alignment: ch.alignment, hp: ch.hp, background: ch.background, backgroundSkills: ch.backgroundSkills };
      const scores = keepScores ? { abilityMethod: ch.abilityMethod, baseScores: ch.baseScores } : {};
      ch = { ...s, ...keep, ...scores, speciesChoices: { ...s.speciesChoices, ...pickKeep(ch.speciesChoices, s.speciesChoices) } };
      if (ch.background === 'custom') ch.skills = ch.skills.filter((k) => !ch.backgroundSkills.includes(k));
    }
    // Species choices survive a class change when they are still valid.
    const pickKeep = (old, fresh) => {
      const out = {};
      for (const k of ['ancestry', 'tool', 'cantrip']) if (old?.[k] && fresh[k] !== undefined) out[k] = old[k];
      if (old?.languages?.length === fresh.languages?.length && old.languages.length) out.languages = old.languages;
      return out;
    };

    const rail = el('ol', { class: 'wz-steps' });
    const pane = el('div', { class: 'wz-pane' });
    const err = el('p', { class: 'wz-error', role: 'alert', hidden: true });
    const back = el('button', { type: 'button', class: 'btn btn-ghost', text: 'Back' });
    const next = el('button', { type: 'button', class: 'btn btn-primary', text: 'Next' });
    put(w.body, rail, el('div', { class: 'wz-main' }, pane, err), el('p', { class: 'sh-srd', text: SRD_ATTRIBUTION }));
    w.foot.hidden = false;
    put(w.foot, back, next);
    const visible = () => steps.filter((s) => !s.when || s.when());

    function stepError(id) {
      if (id === 'species') {
        if (!species()) return 'Pick a species';
        const sp = species();
        const ex = SPECIES_EXTRA[sp.key] ?? {};
        if (sp.abilityChoice && (ch.speciesChoices.abilities?.length ?? 0) !== sp.abilityChoice.count) return `Choose ${sp.abilityChoice.count} abilities to raise`;
        if (ex.ancestry && !ch.speciesChoices.ancestry) return 'Choose your draconic ancestry';
        if (ex.toolChoice && !ch.speciesChoices.tool) return 'Choose a tool proficiency';
        if (ex.cantripFrom && !ch.speciesChoices.cantrip) return 'Choose your wizard cantrip';
        if (ex.skillChoice && (ch.speciesChoices.skills?.length ?? 0) !== ex.skillChoice) return `Choose ${ex.skillChoice} skills`;
      }
      if (id === 'class' && !cls()) return 'Pick a class';
      if (id === 'background' && ch.background === 'custom' && ch.backgroundSkills.length !== 2) return 'Choose two skills for your background';
      if (id === 'background') {
        const want = (species()?.languageChoice ?? 0) + (ch.background === 'custom' ? 0 : backgroundByKey(data, ch.background)?.languageChoice ?? 0);
        if ((ch.speciesChoices.languages?.length ?? 0) !== want) return `Choose ${want} extra language${want === 1 ? '' : 's'}`;
      }
      if (id === 'abilities') {
        if (!ABILITY_KEYS.every((k) => Number.isInteger(ch.baseScores[k]))) return 'Assign all six scores';
        if (ch.abilityMethod === 'pointbuy' && pointBuyCost(ch.baseScores) > POINT_BUY.budget) return 'Over the point-buy budget';
        if (ch.abilityMethod === 'roll' && !rolled) return 'Roll your scores first';
        const need = asiLevels(data, cls().key).filter((l) => l <= ch.level);
        for (const L of need) {
          const a = ch.asi.find((x) => x.level === L);
          if (!a) return `Choose your level ${L} improvement`;
          if (a.kind === 'asi' && Object.values(a.abilities ?? {}).reduce((n, v) => n + v, 0) !== 2) return `Level ${L}: spend both points`;
        }
      }
      if (id === 'skills' && ch.skills.length !== cls().skillChoices.count) return `Choose ${cls().skillChoices.count} class skills`;
      if (id === 'spells') {
        const sp = caster();
        const want = sp.style === 'known' ? sp.known : sp.style === 'spellbook' ? sp.spellbook : sp.prepared;
        if (ch.spells.cantrips.length !== sp.cantrips) return `Choose ${sp.cantrips} cantrips`;
        if (ch.spells.known.length !== want) return `Choose ${want} spells`;
      }
      return null;
    }

    function paint() {
      const vis = visible();
      step = Math.min(step, vis.length - 1);
      put(ui.clear(rail), 
        vis.map((s, i) => {
          const b = el('button', { type: 'button', class: `wz-step${i === step ? ' active' : ''}${i < step ? ' done' : ''}`, text: `${i + 1}. ${s.label}`, 'aria-current': i === step ? 'step' : null });
          b.addEventListener('click', () => {
            // Jump back freely; forward only through valid steps.
            for (let j = step; j < i; j++) {
              const e = stepError(vis[j].id);
              if (e) return showErr(e);
            }
            step = i;
            paint();
          });
          return el('li', {}, b);
        })
      );
      err.hidden = true;
      put(ui.clear(pane), render[vis[step].id]());
      back.disabled = step === 0;
      next.textContent = vis[step].id === 'review' ? 'Create character' : 'Next';
      pane.scrollTop = 0;
    }
    const showErr = (m) => {
      err.textContent = m;
      err.hidden = false;
    };
    back.addEventListener('click', () => {
      step = Math.max(0, step - 1);
      paint();
    });
    next.addEventListener('click', async () => {
      const vis = visible();
      const e = stepError(vis[step].id);
      if (e) return showErr(e);
      if (vis[step].id !== 'review') {
        step += 1;
        return paint();
      }
      next.disabled = true;
      try {
        const { sheet } = await socket.request('sheets:build', { choices: ch, ...(ownerId !== undefined && ctx.isGM() ? { ownerId } : {}) });
        w.close();
        await onCreated(sheet, { placeToken });
      } catch (e2) {
        showErr(e2.message);
      } finally {
        next.disabled = false;
      }
    });

    const card = (on, title, sub, body, onClick, extra = {}) => {
      const b = el('button', { type: 'button', class: `wz-card${on ? ' on' : ''}`, 'aria-pressed': String(on), ...extra }, el('strong', { text: title }), sub ? el('span', { class: 'wz-card-sub', text: sub }) : null, body ?? null);
      b.addEventListener('click', onClick);
      return b;
    };
    const h = (t, hint) => [el('h3', { class: 'wz-h', text: t }), hint ? el('p', { class: 'hint', text: hint }) : null];

    const render = {
      species() {
        const sp = species();
        const ex = sp ? SPECIES_EXTRA[sp.key] ?? {} : {};
        const bonuses = (s) => Object.entries(s.abilityBonuses).map(([k, v]) => `${k.toUpperCase()} +${v}`).concat(s.abilityChoice ? [`+${s.abilityChoice.bonus} to ${s.abilityChoice.count} others`] : []).join(', ');
        const grid = el(
          'div',
          { class: 'wz-grid' },
          data.species.map((s) =>
            card(ch.species === s.key, s.name, `${bonuses(s)} · ${s.speed} ft`, el('span', { class: 'wz-card-body', text: s.traits.map((t) => t.name).join(', ') }), () => {
              ch.species = s.key;
              ch.speciesChoices = {};
              if (ch.classKey) reseed();
              paint();
            })
          )
        );
        const opts = el('div', { class: 'wz-options' });
        if (sp) {
          if (sp.abilityChoice) {
            const picks = ch.speciesChoices.abilities ?? [];
            put(opts, 
              el('h4', { class: 'sh-box-title', text: `Raise ${sp.abilityChoice.count} abilities by ${sp.abilityChoice.bonus}` }),
              el(
                'div',
                { class: 'wz-chips' },
                sp.abilityChoice.from.map((k) =>
                  chipToggle(k.toUpperCase(), picks.includes(k), (on) => {
                    const next2 = on ? [...picks, k].slice(-sp.abilityChoice.count) : picks.filter((x) => x !== k);
                    ch.speciesChoices = { ...ch.speciesChoices, abilities: next2 };
                    paint();
                  })
                )
              )
            );
          }
          if (ex.skillChoice) {
            const picks = ch.speciesChoices.skills ?? [];
            put(opts, 
              el('h4', { class: 'sh-box-title', text: `Skill Versatility: ${ex.skillChoice} skills` }),
              el('div', { class: 'wz-chips' }, SKILLS.map((s) => chipToggle(s.label, picks.includes(s.key), (on) => {
                ch.speciesChoices = { ...ch.speciesChoices, skills: on ? [...picks, s.key].slice(-ex.skillChoice) : picks.filter((x) => x !== s.key) };
                ch.skills = ch.skills.filter((k) => !ch.speciesChoices.skills.includes(k));
                paint();
              })))
            );
          }
          if (ex.ancestry) {
            put(opts, 
              el('h4', { class: 'sh-box-title', text: 'Draconic ancestry' }),
              el('div', { class: 'wz-chips' }, DRACONIC_ANCESTRY.map((a) => chipToggle(`${a.label} (${a.type})`, ch.speciesChoices.ancestry === a.key, () => {
                ch.speciesChoices = { ...ch.speciesChoices, ancestry: a.key };
                paint();
              }, { title: `${a.shape}, ${a.save.toUpperCase()} save` })))
            );
          }
          if (ex.toolChoice) {
            put(opts, el('h4', { class: 'sh-box-title', text: 'Tool proficiency' }), el('div', { class: 'wz-chips' }, ex.toolChoice.map((t) => chipToggle(t, ch.speciesChoices.tool === t, () => {
              ch.speciesChoices = { ...ch.speciesChoices, tool: t };
              paint();
            }))));
          }
          if (ex.cantripFrom) {
            const list = classSpells(spells, ex.cantripFrom, 0);
            put(opts, el('h4', { class: 'sh-box-title', text: 'Cantrip (wizard list)' }), select([{ value: '', label: 'Choose a cantrip…' }, ...list.map((s) => ({ value: s.id, label: s.name }))], ch.speciesChoices.cantrip, (v) => {
              ch.speciesChoices = { ...ch.speciesChoices, cantrip: v };
              ch.spells.cantrips = ch.spells.cantrips.filter((x) => x !== v);
            }, 'Species cantrip'));
          }
          const langCount = sp.languageChoice + ((ch.background === 'custom' ? 0 : backgroundByKey(data, ch.background)?.languageChoice) ?? 0);
          if (langCount) {
            const picks = ch.speciesChoices.languages ?? [];
            put(opts, 
              el('h4', { class: 'sh-box-title', text: `Languages: ${sp.languages.join(', ')} + ${langCount} of your choice` }),
              el('div', { class: 'wz-chips' }, LANGUAGES.filter((l) => !sp.languages.includes(l)).map((l) => chipToggle(l, picks.includes(l), (on) => {
                ch.speciesChoices = { ...ch.speciesChoices, languages: on ? [...picks, l].slice(-langCount) : picks.filter((x) => x !== l) };
                paint();
              })))
            );
          }
          put(opts, el('details', { class: 'wz-traits' }, el('summary', { text: `${sp.name} traits` }), sp.traits.map((t) => el('div', {}, el('strong', { text: t.name }), paragraphs(el, t.text)))));
        }
        return el('div', {}, h('Choose a species', 'SRD 5.1 species and subraces. Traits are added to your sheet.'), grid, opts);
      },
      class() {
        const c = cls();
        const grid = el(
          'div',
          { class: 'wz-grid' },
          data.classes.map((k) =>
            card(ch.classKey === k.key, k.name, `d${k.hitDie} · saves ${k.saves.map((s) => s.toUpperCase()).join('/')}`, el('span', { class: 'wz-card-body', text: CLASS_BLURB[k.key] ?? '' }), () => {
              ch.classKey = k.key;
              if (ch.species) reseed();
              paint();
            })
          )
        );
        const levelSel = select(Array.from({ length: 20 }, (_, i) => ({ value: String(i + 1), label: `Level ${i + 1}` })), String(ch.level), (v) => {
          ch.level = Number(v);
          if (ch.species && ch.classKey) reseed();
          paint();
        }, 'Starting level');
        const info = c
          ? el(
              'div',
              { class: 'wz-options' },
              el('p', {}, `Proficiencies: ${c.proficiencies.join(', ')}`),
              c.subclass ? el('p', {}, `Subclass at level ${c.subclass.level}: `, el('strong', { text: c.subclass.name }), ch.level >= c.subclass.level ? ' (included)' : '') : null,
              el('details', { class: 'wz-traits' }, el('summary', { text: `Features to level ${ch.level}` }), el('ul', {}, Array.from({ length: ch.level }, (_, i) => (c.features[i + 1] ?? []).map((f) => el('li', { text: `${i + 1}: ${f.name}` }))))),
              ch.species ? null : el('p', { class: 'hint', text: 'Pick a species first for tailored suggestions.' })
            )
          : null;
        return el('div', {}, h('Choose a class', 'SRD 5.1 classes with one SRD subclass each.'), el('label', { class: 'wz-startlevel' }, el('span', { text: 'Starting level' }), levelSel), grid, info);
      },
      background() {
        const opts = [...data.backgrounds, CUSTOM_BACKGROUND];
        const grid = el(
          'div',
          { class: 'wz-grid' },
          opts.map((b) =>
            card(ch.background === b.key, b.name, b.key === 'custom' ? 'Two skills of your choice' : `${b.skills.map((k) => SKILL_NAME[k]).join(', ')}${b.languageChoice ? ` · ${b.languageChoice} languages` : ''}`, b.feature ? el('span', { class: 'wz-card-body', text: b.feature.name }) : null, () => {
              ch.background = b.key;
              ch.speciesChoices = { ...ch.speciesChoices, languages: [] };
              if (b.key !== 'custom') ch.skills = ch.skills.filter((k) => !b.skills.includes(k));
              paint();
            })
          )
        );
        const extra = el('div', { class: 'wz-options' });
        if (ch.background === 'custom') {
          put(extra, 
            el('label', { class: 'wz-field' }, el('span', { text: 'Background name' }), (() => {
              const i = el('input', { class: 'sh-in', maxlength: 40, value: ch.backgroundName ?? '', placeholder: 'e.g. Sailor' });
              i.addEventListener('input', () => (ch.backgroundName = i.value));
              return i;
            })()),
            el('h4', { class: 'sh-box-title', text: 'Two skills' }),
            el('div', { class: 'wz-chips' }, SKILLS.map((s) => chipToggle(s.label, ch.backgroundSkills.includes(s.key), (on) => {
              ch.backgroundSkills = on ? [...ch.backgroundSkills, s.key].slice(-2) : ch.backgroundSkills.filter((x) => x !== s.key);
              ch.skills = ch.skills.filter((k) => !ch.backgroundSkills.includes(k));
              paint();
            })))
          );
        } else {
          const b = backgroundByKey(data, ch.background);
          if (b?.languageChoice) {
            const sp = species();
            const langCount = (sp?.languageChoice ?? 0) + b.languageChoice;
            const picks = ch.speciesChoices.languages ?? [];
            put(extra, 
              el('h4', { class: 'sh-box-title', text: `Languages: choose ${langCount}` }),
              el('div', { class: 'wz-chips' }, LANGUAGES.filter((l) => !(sp?.languages ?? []).includes(l)).map((l) => chipToggle(l, picks.includes(l), (on) => {
                ch.speciesChoices = { ...ch.speciesChoices, languages: on ? [...picks, l].slice(-langCount) : picks.filter((x) => x !== l) };
                paint();
              })))
            );
          }
          if (b?.feature) put(extra, el('details', { class: 'wz-traits' }, el('summary', { text: `Feature: ${b.feature.name}` }), paragraphs(el, b.feature.text)));
        }
        return el('div', {}, h('Choose a background', 'Acolyte is the SRD 5.1 background; a custom one gives two skills.'), grid, extra);
      },
      abilities() {
        const c = cls();
        const methods = [
          { id: 'standard', label: 'Standard array' },
          { id: 'pointbuy', label: `Point buy (${POINT_BUY.budget})` },
          { id: 'roll', label: 'Roll 4d6 (drop lowest)' },
        ];
        const tabs = el('div', { class: 'wz-chips', role: 'radiogroup' }, methods.map((m) => chipToggle(m.label, ch.abilityMethod === m.id, () => {
          ch.abilityMethod = m.id;
          touchedScores = true;
          if (m.id === 'pointbuy') ch.baseScores = Object.fromEntries(ABILITY_KEYS.map((k) => [k, 8]));
          if (m.id === 'standard') reseed({ keepScores: false });
          if (m.id === 'standard') ch.abilityMethod = 'standard';
          if (m.id === 'roll') ch.baseScores = {};
          paint();
        })));
        const pool = ch.abilityMethod === 'standard' ? STANDARD_ARRAY : ch.abilityMethod === 'roll' ? rolled ?? [] : null;
        const fin = finalScores();
        const rows = ABILITY_KEYS.map((k) => {
          let control;
          if (pool) {
            // Each pool value once: other abilities' picks are disabled.
            const usedIdx = new Set();
            for (const o of ABILITY_KEYS) if (o !== k && ch.baseScores[o] !== undefined) {
              const i = pool.findIndex((v, idx) => v === ch.baseScores[o] && !usedIdx.has(idx));
              if (i >= 0) usedIdx.add(i);
            }
            control = select([{ value: '', label: '—' }, ...pool.map((v, i) => ({ value: `${i}`, label: String(v), disabled: usedIdx.has(i) }))], (() => {
              const i = pool.findIndex((v, idx) => v === ch.baseScores[k] && !usedIdx.has(idx));
              return i >= 0 ? String(i) : '';
            })(), (v) => {
              touchedScores = true;
              if (v === '') delete ch.baseScores[k];
              else ch.baseScores[k] = pool[Number(v)];
              paint();
            }, `${ABL_NAME[k]} score`);
          } else {
            const val = ch.baseScores[k] ?? 8;
            const dec = el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: '−', 'aria-label': `Lower ${ABL_NAME[k]}`, disabled: val <= POINT_BUY.min });
            const inc = el('button', { type: 'button', class: 'btn btn-sm btn-ghost', text: '+', 'aria-label': `Raise ${ABL_NAME[k]}`, disabled: val >= POINT_BUY.max || pointBuyCost({ ...ch.baseScores, [k]: val + 1 }) > POINT_BUY.budget });
            dec.addEventListener('click', () => ((ch.baseScores[k] = val - 1), paint()));
            inc.addEventListener('click', () => ((ch.baseScores[k] = val + 1), paint()));
            control = el('span', { class: 'wz-pb' }, dec, el('strong', { text: String(val) }), inc);
          }
          const bonus = fin[k] - (ch.baseScores[k] ?? 10);
          return el(
            'div',
            { class: 'wz-abl' },
            el('span', { class: 'wz-abl-name', text: ABL_NAME[k] }),
            control,
            el('span', { class: 'wz-abl-bonus', text: ch.baseScores[k] !== undefined && bonus ? `+${bonus}` : '' }),
            el('strong', { class: 'wz-abl-final', text: ch.baseScores[k] !== undefined ? `${fin[k]} (${fmtMod(abilityMod(fin[k]))})` : '—' })
          );
        });
        const extra = el('div', { class: 'wz-options' });
        if (ch.abilityMethod === 'pointbuy') put(extra, el('p', { class: 'wz-budget', text: `Points spent: ${pointBuyCost({ ...Object.fromEntries(ABILITY_KEYS.map((k) => [k, 8])), ...ch.baseScores })} / ${POINT_BUY.budget}` }));
        if (ch.abilityMethod === 'roll') {
          const b = el('button', { type: 'button', class: 'btn btn-secondary', text: rolled ? 'Roll again' : 'Roll ability scores' });
          b.addEventListener('click', async () => {
            try {
              const r = await socket.request('sheets:rollAbilities', {});
              rolled = r.scores;
              ch.baseScores = {};
              paint();
            } catch (e) {
              fail(e);
            }
          });
          put(extra, b, el('p', { class: 'hint', text: rolled ? `Rolled: ${rolled.join(', ')} (posted to chat). Assign each once.` : 'The server rolls 4d6 six times, drops the lowest die of each, and posts the result to chat.' }));
        }
        // ASIs for higher starting levels.
        const asiAt = c ? asiLevels(data, c.key).filter((l) => l <= ch.level) : [];
        if (asiAt.length) {
          put(extra, el('h4', { class: 'sh-box-title', text: 'Ability score improvements' }));
          for (const L of asiAt) {
            const cur = ch.asi.find((a) => a.level === L) ?? { level: L, kind: 'asi', abilities: {} };
            const setCur = (v) => {
              ch.asi = [...ch.asi.filter((a) => a.level !== L), v].sort((a, b) => a.level - b.level);
              paint();
            };
            const spent = Object.values(cur.abilities ?? {}).reduce((n, v) => n + v, 0);
            put(extra, 
              el(
                'div',
                { class: 'wz-asi' },
                el('span', { class: 'wz-asi-l', text: `Level ${L}` }),
                ...ABILITY_KEYS.map((k) => {
                  const v = cur.abilities?.[k] ?? 0;
                  return chipToggle(`${k.toUpperCase()}${v ? ` +${v}` : ''}`, v > 0, () => {
                    const a = { ...(cur.abilities ?? {}) };
                    if (v >= 2 || (spent >= 2 && v === 0)) delete a[k];
                    else if (spent < 2) a[k] = v + 1;
                    else delete a[k];
                    setCur({ level: L, kind: 'asi', abilities: a });
                  });
                }),
                ...data.feats.map((f) =>
                  chipToggle(`Feat: ${f.name}`, cur.kind === 'feat', () => setCur(cur.kind === 'feat' ? { level: L, kind: 'asi', abilities: {} } : { level: L, kind: 'feat', feat: f.key }), { title: f.text[0] })
                )
              )
            );
          }
        }
        return el('div', {}, h('Ability scores', `Suggested for a ${c?.name ?? 'character'}: ${c ? 'highest scores in the class’s key abilities' : ''}.`), tabs, el('div', { class: 'wz-abls' }, rows), extra);
      },
      skills() {
        const c = cls();
        const bg = ch.background === 'custom' ? ch.backgroundSkills : backgroundByKey(data, ch.background)?.skills ?? [];
        const fixed = new Set([...bg, ...(SPECIES_EXTRA[ch.species]?.skills ?? []), ...(ch.speciesChoices.skills ?? [])]);
        return el(
          'div',
          {},
          h(`Choose ${c.skillChoices.count} ${c.name} skills`, fixed.size ? `Already proficient: ${[...fixed].map((k) => SKILL_NAME[k]).join(', ')}.` : ''),
          el('div', { class: 'wz-chips' }, c.skillChoices.from.map((k) => chipToggle(SKILL_NAME[k], ch.skills.includes(k), (on) => {
            ch.skills = on ? [...ch.skills, k].slice(-c.skillChoices.count) : ch.skills.filter((x) => x !== k);
            paint();
          }, { disabled: fixed.has(k) }))),
          el('p', { class: 'wz-budget', text: `${ch.skills.length} / ${c.skillChoices.count} chosen` })
        );
      },
      equipment() {
        const c = cls();
        const mode = el('div', { class: 'wz-chips' },
          chipToggle('Starting equipment', ch.equipment.mode === 'gear', () => ((ch.equipment = { ...ch.equipment, mode: 'gear' }), paint())),
          chipToggle(`Gold instead (${c.gold52} gp)`, ch.equipment.mode === 'gold', () => ((ch.equipment = { ...ch.equipment, mode: 'gold' }), paint()), { title: 'SRD 5.2 starting gold alternative' }));
        const box = el('div', { class: 'wz-options' });
        const describe = (opt) => opt.map((e) => (e.name ? `${e.qty > 1 ? `${e.qty} ` : ''}${e.name}` : e.label || 'a choice')).join(', ');
        const pickers = (choices, picksKey) =>
          choices.map((choice, i) => {
            const pick = ch.equipment[picksKey][i] ?? { option: 0, items: {} };
            const setPick = (p) => {
              const arr = [...ch.equipment[picksKey]];
              arr[i] = p;
              ch.equipment = { ...ch.equipment, [picksKey]: arr };
              paint();
            };
            const opts = el('div', { class: 'wz-chips' }, choice.options.map((opt, j) => chipToggle(`(${String.fromCharCode(97 + j)}) ${describe(opt)}`, pick.option === j, () => setPick({ option: j, items: {} }))));
            const subs = (choice.options[pick.option] ?? []).map((entry, j) => {
              if (entry.name) return null;
              const pool = entry.pick ? data.categories[entry.pick]?.items ?? [] : (entry.oneOf ?? []).flat().filter((x) => x.name);
              const chosen = pick.items?.[j] ?? pool.slice(0, entry.count).map((x) => x.name);
              return el('div', { class: 'wz-subpick' }, Array.from({ length: entry.count }, (_, n) => select(pool.map((x) => ({ value: x.name, label: x.name })), chosen[n] ?? pool[0]?.name, (v) => {
                const items = { ...(pick.items ?? {}) };
                const arr = [...chosen];
                arr[n] = v;
                items[j] = arr;
                setPick({ ...pick, items });
              }, entry.label || 'Item')));
            });
            return el('div', { class: 'wz-equip' }, el('p', { class: 'wz-equip-label', text: choice.label }), opts, subs);
          });
        if (ch.equipment.mode === 'gear') {
          put(box, el('p', {}, 'You also get: ', (c.equipment.fixed ?? []).map((e) => e.name).join(', ') || 'nothing else'), ...pickers(c.equipment.choices, 'picks'));
        } else put(box, el('p', { class: 'hint', text: `You start with ${c.gold52} gp to buy gear (SRD 5.2 alternative; SRD 5.1 has no starting-gold table).` }));
        const bg = backgroundByKey(data, ch.background);
        if (bg) put(box, el('h4', { class: 'sh-box-title', text: `${bg.name} equipment` }), el('p', {}, (bg.equipment.fixed ?? []).map((e) => e.name).join(', '), bg.equipment.gold ? `, ${bg.equipment.gold} gp` : ''), ...pickers(bg.equipment.choices, 'bgPicks'));
        return el('div', {}, h('Equipment'), mode, box);
      },
      spells() {
        const c = cls();
        const sp = caster();
        const want = sp.style === 'known' ? sp.known : sp.style === 'spellbook' ? sp.spellbook : sp.prepared;
        const filter = el('input', { type: 'search', class: 'sh-in', placeholder: 'Filter spells…', 'aria-label': 'Filter spells' });
        const box = el('div', {});
        const avoid = new Set([ch.speciesChoices.cantrip, ...(SPECIES_EXTRA[ch.species]?.cantrips ?? [])]);
        const draw = () => {
          const needle = filter.value.trim().toLowerCase();
          const cantrips = classSpells(spells, c.name, 0).filter((s) => !avoid.has(s.id));
          const leveled = classSpells(spells, c.name, sp.maxLevel).filter((s) => s.level > 0);
          const group = (title, list, key, max) =>
            el(
              'section',
              { class: 'wz-spellgroup' },
              el('h4', { class: 'sh-box-title', text: `${title}: ${ch.spells[key].length} / ${max}` }),
              el('div', { class: 'wz-chips' }, list.filter((s) => !needle || s.name.toLowerCase().includes(needle)).map((s) => {
                const on = ch.spells[key].includes(s.id);
                return chipToggle(`${s.level ? `${s.level} · ` : ''}${s.name}`, on, (v) => {
                  if (v && ch.spells[key].length >= max) return showErr(`You can choose ${max}; remove one first`);
                  ch.spells = { ...ch.spells, [key]: v ? [...ch.spells[key], s.id] : ch.spells[key].filter((x) => x !== s.id) };
                  draw();
                  err.hidden = true;
                }, { title: `${s.school} · ${s.castingTime} · ${s.range}${s.concentration ? ' · concentration' : ''}${s.ritual ? ' · ritual' : ''}` });
              }))
            );
          put(ui.clear(box), 
            sp.cantrips ? group('Cantrips', cantrips, 'cantrips', sp.cantrips) : null,
            group(sp.style === 'known' ? 'Spells known' : sp.style === 'spellbook' ? 'Spellbook' : 'Prepared spells', leveled, 'known', want)
          );
        };
        draw();
        filter.addEventListener('input', draw);
        const note = sp.style === 'prepared' ? `You prepare ${want} spells (${ABL_NAME[sp.ability]} modifier + level); change them after each long rest.` : sp.style === 'spellbook' ? `Your spellbook holds ${want} spells; you prepare ${sp.prepared} of them.` : `You know ${want} spells.`;
        return el('div', {}, h(`${c.name} spells (up to ${ORD[sp.maxLevel]} level)`, note), filter, box);
      },
      review() {
        let preview = null;
        let problem = null;
        try {
          preview = buildCharacter(data, spells, ch, { rolledScores: rolled, roll: (e) => ({ total: averageHp(e.replace(/^1/, '')) - 1, text: '' }) }).data;
        } catch (e) {
          problem = e instanceof BuildError ? e.message : String(e.message);
        }
        const name = el('input', { class: 'sh-in wz-name', maxlength: 60, placeholder: 'Character name', value: ch.name, 'aria-label': 'Character name' });
        name.addEventListener('input', () => (ch.name = name.value));
        const color = el('input', { type: 'color', class: 'sh-color', value: ch.color, 'aria-label': 'Colour' });
        color.addEventListener('change', () => (ch.color = color.value));
        const align = el('input', { class: 'sh-in', maxlength: 30, placeholder: 'Alignment', value: ch.alignment, 'aria-label': 'Alignment' });
        align.addEventListener('input', () => (ch.alignment = align.value));
        const hpMode = el('div', { class: 'wz-chips' }, chipToggle('Average HP', ch.hp === 'average', () => ((ch.hp = 'average'), paint())), chipToggle('Roll HP (server)', ch.hp === 'roll', () => ((ch.hp = 'roll'), paint()), { disabled: ch.level === 1, title: 'Levels after 1st: roll the hit die' }));
        const token = el('input', { type: 'checkbox', class: 'sh-check', checked: placeToken });
        token.addEventListener('change', () => (placeToken = token.checked));
        const facts = preview
          ? el(
              'dl',
              { class: 'wz-facts' },
              [
                ['Class', `${preview.cls} ${preview.level}${preview.subclass ? ` (${preview.subclass})` : ''}`],
                ['Species', preview.species],
                ['Background', preview.background],
                ['HP', ch.hp === 'roll' && ch.level > 1 ? `${preview.hpMax}+ (rolled on create)` : String(preview.hpMax)],
                ['AC', String(preview.ac)],
                ['Speed', `${preview.speed} ft`],
                ['Abilities', ABILITY_KEYS.map((k) => `${k.toUpperCase()} ${preview.abilities[k]}`).join(' · ')],
                ['Skills', SKILLS.filter((s) => preview.skills[s.key]).map((s) => s.label).join(', ')],
                ['Attacks', preview.attacks.map((a) => a.name).join(', ') || '—'],
                ['Spells', preview.spells.map((s) => s.name).join(', ') || '—'],
                ['Resources', preview.resources.map((r) => `${r.name} ${r.max}`).join(', ') || '—'],
                ['Gear', `${preview.inventory.length} items, ${preview.currency.gp} gp`],
                ['Features', preview.featureList.map((f) => f.name).join(', ')],
              ].map(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })])
            )
          : null;
        return el(
          'div',
          {},
          h('Review'),
          el('div', { class: 'wz-namebar' }, color, name, align),
          el('h4', { class: 'sh-box-title', text: 'Hit points' }),
          hpMode,
          ctx.state.sheetLinks?.place && ctx.state.map?.active ? el('label', { class: 'sh-checkline' }, token, el('span', { text: 'Place a linked token on the map' })) : null,
          problem ? el('p', { class: 'wz-error', text: problem }) : facts
        );
      },
    };
    paint();
  }

  // ================================================================ level up
  async function openLevelUp(sheetId) {
    let data;
    let spells;
    let doc;
    try {
      [data, spells, doc] = await Promise.all([srd(), spellList(), sheets.get(sheetId)]);
      await sheets.flush?.(sheetId);
    } catch (err) {
      return fail(err);
    }
    const d = doc.data;
    if (d.level >= 20) return ui.toast('Level 20 is the highest level');
    const w = floatWindow(ctx, { title: `Level up: ${d.name}`, cls: 'wz wz-level', width: 760, label: 'Level up' });
    const current = d.classes.length >= 2 ? d.classes.map((c) => c.name) : d.cls ? [d.cls] : [];
    const curKey = classByKey(data, current[0])?.key ?? '';
    const choice = { classKey: curKey || data.classes[0].key, hp: 'average', asi: { kind: 'asi', abilities: {} }, spells: { cantrips: [], known: [] }, skills: [] };
    const pane = el('div', { class: 'wz-pane' });
    const err = el('p', { class: 'wz-error', role: 'alert', hidden: true });
    const go = el('button', { type: 'button', class: 'btn btn-primary', text: `Reach level ${d.level + 1}` });
    put(w.body, pane, err);
    w.foot.hidden = false;
    put(w.foot, el('button', { type: 'button', class: 'btn btn-ghost', text: 'Cancel', onclick: () => w.close() }), go);

    function paint() {
      let plan;
      try {
        plan = levelUpPlan(data, d, choice.classKey);
      } catch (e) {
        plan = null;
        err.textContent = e.message;
      }
      const known = new Set(current.map((n) => classByKey(data, n)?.key));
      const classOpts = data.classes.map((c) => {
        const block = known.has(c.key) ? null : current.length ? multiclassBlock(data, d.abilities, d.classes.length >= 2 ? d.classes : [{ name: d.cls, level: d.level }], c.key) : null;
        return { value: c.key, label: `${c.name}${known.has(c.key) ? '' : current.length ? ' (multiclass)' : ''}${block ? ` — ${block}` : ''}`, disabled: !!block };
      });
      const classSel = select(classOpts, choice.classKey, (v) => {
        choice.classKey = v;
        choice.spells = { cantrips: [], known: [] };
        choice.skills = [];
        paint();
      }, 'Class to level');
      ui.clear(pane);
      put(pane, el('label', { class: 'wz-field' }, el('span', { text: 'Class' }), classSel));
      if (!plan) return;
      const con = abilityMod(d.abilities.con);
      put(pane, 
        el('h4', { class: 'sh-box-title', text: `${plan.className} ${plan.newClassLevel} · proficiency bonus ${fmtMod(plan.pb)}` }),
        el('div', { class: 'wz-chips' },
          chipToggle(`Average: ${plan.hpAverage} HP`, choice.hp === 'average', () => ((choice.hp = 'average'), paint())),
          chipToggle(`Roll 1${plan.hitDie} ${fmtMod(con)}`, choice.hp === 'roll', () => ((choice.hp = 'roll'), paint()))
        )
      );
      if (plan.subclass) put(pane, el('p', { class: 'wz-note' }, 'Subclass: ', el('strong', { text: plan.subclass })));
      if (plan.features.length) put(pane, el('div', { class: 'wz-feats' }, plan.features.map((f) => el('details', { class: 'wz-traits' }, el('summary', { text: f.name }), paragraphs(el, f.text.split('\n\n'))))));
      if (plan.asi) {
        const spent = Object.values(choice.asi.abilities ?? {}).reduce((n, v) => n + v, 0);
        put(pane, 
          el('h4', { class: 'sh-box-title', text: 'Ability score improvement or feat' }),
          el('div', { class: 'wz-chips' },
            ABILITY_KEYS.map((k) => {
              const v = choice.asi.abilities?.[k] ?? 0;
              return chipToggle(`${k.toUpperCase()} ${d.abilities[k]}${v ? ` → ${d.abilities[k] + v}` : ''}`, v > 0, () => {
                const a = { ...(choice.asi.abilities ?? {}) };
                if (v >= 2 || (spent >= 2 && v === 0)) delete a[k];
                else if (spent < 2 && d.abilities[k] + v < 20) a[k] = v + 1;
                else delete a[k];
                choice.asi = { kind: 'asi', abilities: a };
                paint();
              }, { disabled: d.abilities[k] >= 20 && !v });
            }),
            data.feats.map((f) => chipToggle(`Feat: ${f.name}`, choice.asi.kind === 'feat', () => ((choice.asi = choice.asi.kind === 'feat' ? { kind: 'asi', abilities: {} } : { kind: 'feat', feat: f.key }), paint()), { title: f.text.join(' ') }))
          )
        );
      }
      if (plan.multiclassSkills) {
        put(pane, el('h4', { class: 'sh-box-title', text: `Multiclass skill${plan.multiclassSkills.count > 1 ? 's' : ''}: ${choice.skills.length} / ${plan.multiclassSkills.count}` }),
          el('div', { class: 'wz-chips' }, plan.multiclassSkills.from.map((k) => chipToggle(SKILL_NAME[k], choice.skills.includes(k), (on) => ((choice.skills = on ? [...choice.skills, k].slice(-plan.multiclassSkills.count) : choice.skills.filter((x) => x !== k)), paint()), { disabled: !!d.skills[k] }))));
      }
      if (plan.multiclassProficiencies.length) put(pane, el('p', { class: 'hint', text: `Gains: ${plan.multiclassProficiencies.join(', ')}` }));
      const sp = plan.spellcasting.after;
      const have = new Set(d.spells.map((s) => s.srd).filter(Boolean));
      const pickGroup = (title, list, key, max) =>
        el('section', { class: 'wz-spellgroup' }, el('h4', { class: 'sh-box-title', text: `${title}: ${choice.spells[key].length} / ${max}` }),
          el('div', { class: 'wz-chips' }, list.filter((s) => !have.has(s.id)).map((s) => chipToggle(`${s.level ? `${s.level} · ` : ''}${s.name}`, choice.spells[key].includes(s.id), (on) => {
            if (on && choice.spells[key].length >= max) return;
            choice.spells = { ...choice.spells, [key]: on ? [...choice.spells[key], s.id] : choice.spells[key].filter((x) => x !== s.id) };
            paint();
          }))));
      if (plan.newCantrips) put(pane, pickGroup('New cantrips', classSpells(spells, plan.className, 0), 'cantrips', plan.newCantrips));
      if (plan.newKnown) put(pane, pickGroup(sp.style === 'spellbook' ? 'Add to your spellbook' : 'New spells', classSpells(spells, plan.className, sp.maxLevel).filter((s) => s.level > 0), 'known', plan.newKnown));
      if (sp?.style === 'prepared') put(pane, el('p', { class: 'hint', text: `You can prepare ${sp.prepared} ${plan.className.toLowerCase()} spells; add them from the spell browser.` }));
      const slotLine = Object.entries(plan.slots).filter(([, n]) => n > 0).map(([l, n]) => `${ORD[l]}: ${n}`).join(' · ');
      if (slotLine || plan.pact.max) put(pane, el('p', { class: 'wz-note', text: `Spell slots: ${slotLine || '—'}${plan.pact.max ? ` · Pact Magic ${plan.pact.max} × ${ORD[plan.pact.level]}` : ''}` }));
      // Dry run (HP rolls are the server's): show the rules' complaint, if any.
      try {
        levelUpOps(data, spells, d, choice, { roll: () => ({ total: 1, text: '' }) });
        err.hidden = true;
        go.disabled = false;
      } catch (e) {
        err.textContent = e.message;
        err.hidden = false;
        go.disabled = false; // still clickable: the server gives the same message
      }
    }
    go.addEventListener('click', async () => {
      go.disabled = true;
      try {
        const { summary } = await socket.request('sheets:levelup', { id: sheetId, choice });
        ui.toast(`Level ${d.level}: ${summary.lines.slice(0, 3).join(' · ')}`, { type: 'success', ms: 6000 });
        w.close();
      } catch (e) {
        err.textContent = e.message;
        err.hidden = false;
        go.disabled = false;
      }
    });
    paint();
  }

  // ================================================================== rests
  async function openRest(sheetId, kind) {
    let doc;
    try {
      doc = await sheets.get(sheetId);
      await sheets.flush?.(sheetId);
    } catch (err) {
      return fail(err);
    }
    const d = doc.data;
    const w = floatWindow(ctx, { title: `${kind === 'short' ? 'Short' : 'Long'} rest: ${d.name}`, cls: 'wz wz-rest', width: 440, height: 480, label: `${kind} rest` });
    const spend = {};
    const go = el('button', { type: 'button', class: 'btn btn-primary', text: kind === 'short' ? 'Take a short rest' : 'Take a long rest' });
    const con = abilityMod(d.abilities.con);
    if (kind === 'short') {
      const pools = hitDicePools(d);
      put(w.body, el('p', { class: 'hint', text: `HP ${d.hp} / ${d.hpMax}. Each hit die heals its roll ${fmtMod(con)} (CON).` }));
      for (const p of pools) {
        const left = p.total - p.used;
        const n = el('input', { type: 'number', class: 'sh-in sh-tiny', min: 0, max: left, value: '0', 'aria-label': `${p.die} to spend` });
        n.addEventListener('input', () => (spend[p.die] = Math.max(0, Math.min(left, Number(n.value) || 0))));
        put(w.body, el('label', { class: 'wz-field' }, el('span', { text: `Spend ${p.die} (${left} of ${p.total} left)` }), n));
      }
      const back = [...d.resources.filter((r) => r.recharge === 'short' && r.used).map((r) => r.name), d.pact.used ? 'Pact Magic slots' : ''].filter(Boolean);
      put(w.body, el('p', { text: back.length ? `Recovers: ${back.join(', ')}` : 'No short-rest features to recover.' }));
    } else {
      const { summary } = longRestOps(d);
      put(w.body, 
        el('ul', { class: 'spc-bits' },
          el('li', { text: `HP back to ${d.hpMax}${summary.healed ? ` (+${summary.healed})` : ''}` }),
          el('li', { text: `Hit dice regained: ${summary.hitDice}` }),
          summary.restored.length ? el('li', { text: `Recovers: ${summary.restored.join(', ')}` }) : null,
          summary.exhaustion !== null ? el('li', { text: `Exhaustion ${d.exhaustion} → ${summary.exhaustion}` }) : null
        ),
        el('p', { class: 'hint', text: 'A long rest is at least 8 hours, once per 24 hours (SRD).' })
      );
      // Preview check: shortRestOps is pure; keep the import used for both kinds.
      void shortRestOps;
    }
    w.foot.hidden = false;
    put(w.foot, el('button', { type: 'button', class: 'btn btn-ghost', text: 'Cancel', onclick: () => w.close() }), go);
    go.addEventListener('click', async () => {
      go.disabled = true;
      try {
        const { summary } = await socket.request('sheets:rest', { id: sheetId, kind, spend });
        ui.toast(summary.text, { type: 'success', ms: 6000 });
        w.close();
      } catch (e) {
        fail(e);
        go.disabled = false;
      }
    });
    go.focus();
  }

  async function partyRest(kind) {
    try {
      const { count } = await socket.request('sheets:partyRest', { kind });
      ui.toast(`Party ${kind} rest: ${count} character${count === 1 ? '' : 's'}`, { type: 'success' });
    } catch (e) {
      fail(e);
    }
  }

  return { openBuilder, openLevelUp, openRest, partyRest, srd, profBonus };
}

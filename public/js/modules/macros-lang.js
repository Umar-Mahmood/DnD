// Macro language (F-022): a small, safe, declarative language interpreted on
// the server. No eval, no Function(), no user regexes: a hand-written line
// parser, a template scanner and a Pratt expression parser, all linear in the
// input, with hard limits on size, nesting, steps, actions and output.
// Shared by the server (runs macros), the client (syntax check, prompt list)
// and F-069 triggers (through services.macros.run).
//
// One statement per line:
//   /r 1d20+@str_mod # Attack        any chat command (/r /gmroll /broll /sroll /w /me /init ...)
//   /attack Longsword                combat attack from the linked token at my targets
//   /save DEX 15 2d6 fire half       saving-throw card for my targets
//   /check stealth [adv|dis]         sheet check (skill or ability), /st dex = saving throw
//   /cast Fire Bolt [level 2]        cast a spell from the sheet (at my targets when I have some)
//   /macro Other macro               run another macro (depth <= 3, shares the budgets)
//   @sheet.attacks["Longsword"]      attack with a sheet attack (combat when I have targets)
//   @sheet.spells["Cure Wounds"]     cast a sheet spell
//   let bonus = @prof + 2            a variable ($bonus in text, bonus in expressions)
//   if roll >= 15 then /r 2d6 else /me misses
//   if nat == 20                     block form: if / else if / else / end
//   Plain text                       posted to chat as you
//   // comment
// In any line: @var @{var} @sheet.path @target.ac  [[1d6+2]] inline roll  ?{Prompt|default}
// ?{Prompt|a|b|c} (choice)  $name (variable)  \@ \[ \? \$ \\ (literal).
// Expressions: numbers, "text", + - * / %, == != < <= > >=, and or not, min() max() abs(),
// roll nat crit hit (the last roll command, sheet roll or attack in this run; inline rolls
// do not change them), let variables.

import { ABILITY_KEYS, SKILLS } from './sheets-rules.js';

export const LIMITS = Object.freeze({
  sourceChars: 4000,
  lines: 80,
  lineChars: 500,
  blockDepth: 8,
  exprDepth: 24,
  exprTokens: 200,
  pathSegments: 4,
  steps: 2000,
  actions: 8,
  inlineRolls: 20,
  prompts: 10,
  promptLabel: 40,
  promptOptions: 20,
  answerChars: 100,
  outputChars: 4000,
  commandChars: 1000,
  vars: 30,
  varChars: 200,
  macroDepth: 3,
  nameChars: 40,
});

export class MacroError extends Error {
  constructor(message, line = null) {
    super(line ? `Line ${line}: ${message}` : message);
    this.name = 'MacroError';
    this.line = line;
  }
}

// ------------------------------------------------------------------ variables

const SKILL_KEYS = SKILLS.map((s) => s.key);
const SKILL_ALIASES = { animal_handling: 'animal', sleight_of_hand: 'sleight' };
/** Flat sheet variables (`@str_mod`) and what they read. */
export const SHEET_VARS = (() => {
  const v = {};
  for (const k of ABILITY_KEYS) {
    v[k] = `score:${k}`;
    v[`${k}_mod`] = `mod:${k}`;
    v[`${k}_save`] = `save:${k}`;
  }
  for (const k of SKILL_KEYS) v[k] = `skill:${k}`;
  for (const [alias, k] of Object.entries(SKILL_ALIASES)) v[alias] = `skill:${k}`;
  Object.assign(v, {
    prof: 'prof', pb: 'prof', level: 'level', ac: 'ac', hp: 'hp', hp_max: 'hpMax', hp_temp: 'hpTemp',
    init: 'init', speed: 'speed', spell_dc: 'spellDC', spell_atk: 'spellAttack', spell_attack: 'spellAttack',
    spell_mod: 'spellMod', name: 'name', passive_perception: 'passive', hit_dice: 'hitDice',
  });
  return Object.freeze(v);
})();
const ROOTS = new Set(['sheet', 'target', 'token', 'me']);
const TARGET_FIELDS = new Set(['ac', 'name']);
const SHEET_LISTS = new Set(['attacks', 'spells']);
const LIST_FIELDS = { attacks: new Set(['tohit', 'damage', 'name']), spells: new Set(['level', 'roll', 'name']) };
export const RUN_VARS = Object.freeze(['roll', 'nat', 'crit', 'hit']);
const KEYWORDS = new Set(['if', 'then', 'else', 'end', 'let', 'and', 'or', 'not', 'true', 'false', ...RUN_VARS]);
const FUNCS = new Set(['min', 'max', 'abs']);

const isIdStart = (c) => !!c && ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_');
const isIdChar = (c) => isIdStart(c) || (!!c && c >= '0' && c <= '9');
const isDigit = (c) => !!c && c >= '0' && c <= '9';
const isSpace = (c) => c === ' ' || c === '\t';

function readIdent(s, i) {
  let j = i;
  while (j < s.length && isIdChar(s[j]) && j - i < LIMITS.nameChars) j++;
  if (isIdChar(s[j])) throw new MacroError('Name too long');
  return s.slice(i, j);
}

/** Validate a variable path (array of segments) at parse time. */
function checkPath(path) {
  const [root, a, b, c] = path;
  const name = `@${path.join('.')}`;
  if (path.length > LIMITS.pathSegments) throw new MacroError(`${name}: too many parts`);
  if (!ROOTS.has(root)) {
    if (path.length === 1 && Object.hasOwn(SHEET_VARS, root.toLowerCase())) return path.map((x, k) => (k === 0 ? x.toLowerCase() : x));
    throw new MacroError(`Unknown variable @${root} (write \\@ for a plain @)`);
  }
  if (root === 'me' && path.length > 1) throw new MacroError(`${name}: @me has no parts`);
  if (root === 'token' && (path.length !== 2 || a !== 'name')) throw new MacroError(`${name}: only @token.name`);
  if (root === 'target' && (path.length !== 2 || !TARGET_FIELDS.has(String(a).toLowerCase()))) throw new MacroError(`${name}: use @target.ac or @target.name`);
  if (root === 'sheet') {
    if (path.length < 2) throw new MacroError('@sheet needs a part, e.g. @sheet.level');
    if (SHEET_LISTS.has(a)) {
      if (path.length < 3) throw new MacroError(`@sheet.${a} needs a name: @sheet.${a}["Name"]`);
      if (c !== undefined && !LIST_FIELDS[a].has(String(c).toLowerCase())) throw new MacroError(`${name}: unknown field ${c}`);
    } else if (['mods', 'saves', 'skills', 'abilities'].includes(a)) {
      if (path.length !== 3) throw new MacroError(`${name}: e.g. @sheet.${a}.${a === 'skills' ? 'stealth' : 'dex'}`);
      const ok = a === 'skills' ? SKILL_KEYS.includes(b) || Object.hasOwn(SKILL_ALIASES, b) : ABILITY_KEYS.includes(b);
      if (!ok) throw new MacroError(`${name}: unknown ${a === 'skills' ? 'skill' : 'ability'} ${b}`);
    } else if (path.length !== 2 || !Object.hasOwn(SHEET_VARS, String(a).toLowerCase())) throw new MacroError(`Unknown sheet value ${name}`);
  }
  return path;
}

/** Scan `@path` starting at s[i] (the char after '@'). Returns { path, end }. */
function scanPath(s, i) {
  const path = [readIdent(s, i)];
  let k = i + path[0].length;
  for (;;) {
    if (s[k] === '.' && isIdStart(s[k + 1])) {
      const seg = readIdent(s, k + 1);
      path.push(seg);
      k += 1 + seg.length;
    } else if (s[k] === '[' && s[k + 1] === '"') {
      const close = s.indexOf('"]', k + 2);
      if (close < 0 || close - k - 2 > 60) throw new MacroError('Unclosed ["name"] (names are at most 60 characters)');
      path.push(s.slice(k + 2, close));
      k = close + 2;
    } else break;
    if (path.length > LIMITS.pathSegments) throw new MacroError(`@${path.slice(0, 3).join('.')}…: too many parts`);
  }
  return { path: checkPath(path), end: k };
}

function parsePathText(text) {
  const t = text.trim();
  if (!isIdStart(t[0])) throw new MacroError(`Bad variable @{${t.slice(0, 20)}}`);
  const { path, end } = scanPath(t, 0);
  if (end !== t.length) throw new MacroError(`Bad variable @{${t.slice(0, 20)}}`);
  return path;
}

// ------------------------------------------------------------------ templates
// A template is an array of parts: 'literal' | { v: path } | { lv: name } | { roll: template } | { p: index }

function addPrompt(prog, body) {
  const bits = body.split('|');
  const label = bits[0].trim();
  if (!label || label.length > LIMITS.promptLabel) throw new MacroError(`Prompt labels are 1–${LIMITS.promptLabel} characters`);
  const options = bits.slice(1).map((o) => o.trim());
  if (options.length > LIMITS.promptOptions) throw new MacroError(`A prompt has at most ${LIMITS.promptOptions} choices`);
  if (options.some((o) => o.length > LIMITS.answerChars)) throw new MacroError(`Prompt answers are at most ${LIMITS.answerChars} characters`);
  const at = prog.prompts.findIndex((p) => p.label.toLowerCase() === label.toLowerCase());
  if (at >= 0) return at; // same label = same question, asked once
  if (prog.prompts.length >= LIMITS.prompts) throw new MacroError(`At most ${LIMITS.prompts} prompts per macro`);
  prog.prompts.push({ label, default: options[0] ?? '', options: options.length > 1 ? options : null });
  return prog.prompts.length - 1;
}

function parseTemplate(s, prog, inRoll = false) {
  const parts = [];
  let buf = '';
  const flush = () => {
    if (buf) parts.push(buf);
    buf = '';
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    const next = s[i + 1];
    if (c === '\\' && next !== undefined && '@[?$\\'.includes(next)) {
      buf += next;
      i += 2;
    } else if (c === '@' && next === '{') {
      const close = s.indexOf('}', i + 2);
      if (close < 0 || close - i > 90) throw new MacroError('Unclosed @{…}');
      flush();
      parts.push({ v: parsePathText(s.slice(i + 2, close)) });
      i = close + 1;
    } else if (c === '@' && isIdStart(next) && !isIdChar(s[i - 1])) {
      flush();
      const { path, end } = scanPath(s, i + 1);
      parts.push({ v: path });
      i = end;
    } else if (c === '[' && next === '[') {
      if (inRoll) throw new MacroError('Inline rolls cannot be nested');
      const close = s.indexOf(']]', i + 2);
      if (close < 0) throw new MacroError('Unclosed [[ inline roll ]]');
      if (++prog.inline > LIMITS.inlineRolls) throw new MacroError(`At most ${LIMITS.inlineRolls} inline rolls per macro`);
      flush();
      const inner = parseTemplate(s.slice(i + 2, close), prog, true);
      if (!inner.length) throw new MacroError('Empty [[ ]] inline roll');
      parts.push({ roll: inner });
      i = close + 2;
    } else if (c === '?' && next === '{') {
      const close = s.indexOf('}', i + 2);
      if (close < 0) throw new MacroError('Unclosed ?{prompt}');
      flush();
      parts.push({ p: addPrompt(prog, s.slice(i + 2, close)) });
      i = close + 1;
    } else if (c === '$' && isIdStart(next) && !isIdChar(s[i - 1])) {
      flush();
      const name = readIdent(s, i + 1);
      parts.push({ lv: name.toLowerCase() });
      i += 1 + name.length;
    } else {
      buf += c;
      i++;
    }
  }
  flush();
  return parts;
}

// ------------------------------------------------------------------ expressions

const OPS2 = new Set(['>=', '<=', '==', '!=', '&&', '||']);
const OPS1 = new Set(['>', '<', '+', '-', '*', '/', '%', '(', ')', '!', '=', ',']);

/**
 * Tokenize an expression. Stops (without error) at the word `stopAt`
 * (e.g. 'then') and returns its offset in `stop`.
 */
function tokenize(s, prog, stopAt = null) {
  const out = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (out.length > LIMITS.exprTokens) throw new MacroError('Expression too long');
    if (isSpace(c)) {
      i++;
    } else if (isDigit(c)) {
      let j = i;
      while (isDigit(s[j])) j++;
      if (j - i > 9) throw new MacroError('Number too large');
      out.push({ t: 'num', v: Number(s.slice(i, j)) });
      i = j;
    } else if (isIdStart(c)) {
      const word = readIdent(s, i);
      const w = word.toLowerCase();
      if (stopAt && w === stopAt) return { tokens: out, stop: i };
      if (w === 'and') out.push({ t: 'op', v: '&&' });
      else if (w === 'or') out.push({ t: 'op', v: '||' });
      else if (w === 'not') out.push({ t: 'op', v: '!' });
      else if (w === 'true' || w === 'false') out.push({ t: 'num', v: w === 'true' ? 1 : 0 });
      else out.push({ t: 'id', v: w });
      i += word.length;
    } else if (c === '@') {
      if (s[i + 1] === '{') {
        const close = s.indexOf('}', i + 2);
        if (close < 0 || close - i > 90) throw new MacroError('Unclosed @{…}');
        out.push({ t: 'path', path: parsePathText(s.slice(i + 2, close)) });
        i = close + 1;
      } else if (isIdStart(s[i + 1])) {
        const { path, end } = scanPath(s, i + 1);
        out.push({ t: 'path', path });
        i = end;
      } else throw new MacroError('Stray @ in expression');
    } else if (c === '$' && isIdStart(s[i + 1])) {
      const name = readIdent(s, i + 1);
      out.push({ t: 'id', v: name.toLowerCase() });
      i += 1 + name.length;
    } else if (c === '[' && s[i + 1] === '[') {
      const close = s.indexOf(']]', i + 2);
      if (close < 0) throw new MacroError('Unclosed [[ inline roll ]]');
      if (++prog.inline > LIMITS.inlineRolls) throw new MacroError(`At most ${LIMITS.inlineRolls} inline rolls per macro`);
      const inner = parseTemplate(s.slice(i + 2, close), prog, true);
      if (!inner.length) throw new MacroError('Empty [[ ]] inline roll');
      out.push({ t: 'roll', tpl: inner });
      i = close + 2;
    } else if (c === '?' && s[i + 1] === '{') {
      const close = s.indexOf('}', i + 2);
      if (close < 0) throw new MacroError('Unclosed ?{prompt}');
      out.push({ t: 'p', idx: addPrompt(prog, s.slice(i + 2, close)) });
      i = close + 1;
    } else if (c === '"') {
      const close = s.indexOf('"', i + 1);
      if (close < 0 || close - i > LIMITS.varChars) throw new MacroError('Unclosed "text"');
      out.push({ t: 'str', v: s.slice(i + 1, close) });
      i = close + 1;
    } else if (OPS2.has(s.slice(i, i + 2))) {
      out.push({ t: 'op', v: s.slice(i, i + 2) });
      i += 2;
    } else if (OPS1.has(c)) {
      out.push({ t: 'op', v: c === '=' ? '==' : c });
      i++;
    } else throw new MacroError(`Unexpected "${c}" in expression`);
  }
  return { tokens: out, stop: -1 };
}

function parseExpr(tokens) {
  let pos = 0;
  let depth = 0;
  const peek = () => tokens[pos];
  const isOp = (v) => peek()?.t === 'op' && peek().v === v;
  const enter = () => {
    if (++depth > LIMITS.exprDepth) throw new MacroError('Expression nested too deeply');
  };
  function binary(next, ops) {
    return () => {
      let a = next();
      while (peek()?.t === 'op' && ops.includes(peek().v)) {
        const op = tokens[pos++].v;
        a = { op, a, b: next() };
      }
      return a;
    };
  }
  function unary() {
    if (isOp('-') || isOp('!')) {
      const op = tokens[pos++].v;
      enter();
      const a = unary();
      depth--;
      return { un: op, a };
    }
    return primary();
  }
  function primary() {
    const tk = tokens[pos++];
    if (!tk) throw new MacroError('Expression ends too early');
    if (tk.t === 'num') return { n: tk.v };
    if (tk.t === 'str') return { s: tk.v };
    if (tk.t === 'path') return { v: tk.path };
    if (tk.t === 'roll') return { roll: tk.tpl };
    if (tk.t === 'p') return { p: tk.idx };
    if (tk.t === 'id') {
      if (FUNCS.has(tk.v) && isOp('(')) {
        pos++;
        enter();
        const args = [orExpr()];
        while (isOp(',')) {
          pos++;
          if (args.length >= 8) throw new MacroError('Too many arguments');
          args.push(orExpr());
        }
        if (!isOp(')')) throw new MacroError(`Missing ) after ${tk.v}(`);
        pos++;
        depth--;
        return { fn: tk.v, args };
      }
      if (KEYWORDS.has(tk.v) && !RUN_VARS.includes(tk.v)) throw new MacroError(`Unexpected "${tk.v}"`);
      return { id: tk.v };
    }
    if (tk.t === 'op' && tk.v === '(') {
      enter();
      const e = orExpr();
      if (!isOp(')')) throw new MacroError('Missing )');
      pos++;
      depth--;
      return e;
    }
    throw new MacroError(`Unexpected "${tk.v}" in expression`);
  }
  const mul = binary(unary, ['*', '/', '%']);
  const add = binary(mul, ['+', '-']);
  function cmp() {
    const a = add();
    if (peek()?.t === 'op' && ['==', '!=', '<', '<=', '>', '>='].includes(peek().v)) {
      const op = tokens[pos++].v;
      return { op, a, b: add() };
    }
    return a;
  }
  function notExpr() {
    if (isOp('!')) {
      pos++;
      enter();
      const a = notExpr();
      depth--;
      return { un: '!', a };
    }
    return cmp();
  }
  const andExpr = binary(notExpr, ['&&']);
  const orExpr = binary(andExpr, ['||']);
  if (!tokens.length) throw new MacroError('Missing expression');
  const e = orExpr();
  if (pos < tokens.length) throw new MacroError(`Unexpected "${tokens[pos].v ?? tokens[pos].t}" in expression`);
  return e;
}

// ------------------------------------------------------------------ statements

/** Offset of the first top-level ` else ` word in s (outside [[ ]], ?{ }, @{ } and "…"), or -1. */
function findElse(s) {
  let i = 0;
  while (i < s.length) {
    const two = s.slice(i, i + 2);
    if (two === '[[' || two === '?{' || two === '@{') {
      const close = s.indexOf(two === '[[' ? ']]' : '}', i + 2);
      if (close < 0) return -1;
      i = close + 1;
      continue;
    }
    if (s[i] === '\\') {
      i += 2;
      continue;
    }
    if ((i === 0 || isSpace(s[i - 1])) && s.slice(i, i + 4).toLowerCase() === 'else' && (i + 4 === s.length || isSpace(s[i + 4]))) return i;
    i++;
  }
  return -1;
}

const CMD_RE = /^\/([a-z][a-z0-9_-]{0,23})(?:\s+|$)/i;

function parseStatement(text, prog, line, depth) {
  if (depth > LIMITS.blockDepth) throw new MacroError('Too deeply nested', line);
  const s = text.trim();
  const low = s.toLowerCase();
  if (/^if\s/i.test(s)) {
    const { tokens, stop } = tokenize(s.slice(3), prog, 'then');
    if (stop < 0) throw new MacroError('Single-line if needs "then" (or put the body on the next lines and close with "end")', line);
    const cond = parseExpr(tokens);
    const rest = s.slice(3 + stop + 4).trim();
    if (!rest) throw new MacroError('Nothing after "then"', line);
    const at = findElse(rest);
    const thenText = at >= 0 ? rest.slice(0, at).trim() : rest;
    const elseText = at >= 0 ? rest.slice(at + 4).trim() : '';
    if (/^if\s/i.test(thenText)) throw new MacroError('Use the block form (if … end) to nest an if inside "then"', line);
    if (!thenText || (at >= 0 && !elseText)) throw new MacroError('Empty branch in if', line);
    return {
      t: 'if',
      line,
      cond,
      then: [parseStatement(thenText, prog, line, depth + 1)],
      else: elseText ? [parseStatement(elseText, prog, line, depth + 1)] : [],
    };
  }
  if (/^let\s/i.test(s)) {
    const m = /^let\s+\$?([A-Za-z_][A-Za-z0-9_]{0,39})\s*=\s*(.*)$/s.exec(s.slice(0, LIMITS.lineChars));
    if (!m) throw new MacroError('Usage: let name = expression', line);
    const name = m[1].toLowerCase();
    if (KEYWORDS.has(name) || FUNCS.has(name)) throw new MacroError(`"${name}" is a reserved word`, line);
    if (!prog.lets.has(name) && prog.lets.size >= LIMITS.vars) throw new MacroError(`At most ${LIMITS.vars} variables`, line);
    prog.lets.add(name);
    return { t: 'let', line, name, expr: parseExpr(tokenize(m[2], prog).tokens) };
  }
  if (low === 'else' || low === 'end' || /^else\s+if\s/i.test(s)) throw new MacroError(`"${s.split(/\s/)[0]}" without a matching if`, line);
  if (s.startsWith('/')) {
    const m = CMD_RE.exec(s);
    if (!m) throw new MacroError('Commands look like /name …', line);
    return { t: 'cmd', line, cmd: m[1].toLowerCase(), args: parseTemplate(s.slice(m[0].length), prog) };
  }
  if (/^@sheet\.(attacks|spells)\[/.test(s)) {
    const { path, end } = scanPath(s, 1);
    if (end === s.length && path.length === 3) return { t: 'sheet', line, list: path[1], key: path[2] };
  }
  return { t: 'say', line, text: parseTemplate(s, prog) };
}

/**
 * Parse macro source into a program:
 *   { body: [statement], prompts: [{ label, default, options|null }] }
 * Throws MacroError (with .line) on any syntax error or limit.
 */
export function parseMacro(source) {
  if (typeof source !== 'string') throw new MacroError('Macro source must be text');
  if (source.length > LIMITS.sourceChars) throw new MacroError(`Macros are at most ${LIMITS.sourceChars} characters`);
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  if (lines.length > LIMITS.lines) throw new MacroError(`Macros are at most ${LIMITS.lines} lines`);
  const prog = { prompts: [], inline: 0, lets: new Set() };
  let i = 0;
  // Looking ahead for "then" must not count prompts or inline rolls twice.
  const scratch = () => ({ prompts: [], inline: 0, lets: new Set() });

  const wrap = (line, fn) => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof MacroError && !err.line) throw new MacroError(err.message, line);
      throw err;
    }
  };

  /** Statements until one of `terms` (else / else if / end) or the end of the source. */
  function block(depth, terms) {
    const out = [];
    while (i < lines.length) {
      const line = i + 1;
      const raw = lines[i];
      if (raw.length > LIMITS.lineChars) throw new MacroError(`Lines are at most ${LIMITS.lineChars} characters`, line);
      const s = raw.trim();
      const low = s.toLowerCase();
      if (!s || s.startsWith('//')) {
        i++;
        continue;
      }
      if (terms && (low === 'end' || low === 'else' || /^else\s+if\s/i.test(s))) return { out, term: low === 'end' ? 'end' : low === 'else' ? 'else' : 'elseif', line };
      i++;
      if (/^if\s/i.test(s) && wrap(line, () => tokenize(s.slice(3), scratch(), 'then').stop) < 0) {
        out.push(wrap(line, () => ifChain(s.slice(3), line, depth + 1)));
      } else out.push(wrap(line, () => parseStatement(s, prog, line, depth)));
    }
    if (terms) throw new MacroError('Missing "end" for an if block', lines.length);
    return { out, term: null };
  }

  function ifChain(condText, line, depth) {
    if (depth > LIMITS.blockDepth) throw new MacroError('Too deeply nested', line);
    const cond = parseExpr(tokenize(condText, prog).tokens);
    const node = { t: 'if', line, cond, then: [], else: [] };
    const a = block(depth, true);
    node.then = a.out;
    i++; // consume the terminator
    if (a.term === 'else') {
      const b = block(depth, true);
      if (b.term !== 'end') throw new MacroError(`Expected "end", found "${b.term}"`, b.line);
      i++;
      node.else = b.out;
    } else if (a.term === 'elseif') {
      const s = lines[i - 1].trim();
      const rest = s.replace(/^else\s+if\s+/i, '');
      node.else = [wrap(a.line, () => ifChain(rest, a.line, depth + 1))];
    }
    return node;
  }

  const { out } = block(0, null);
  return { body: out, prompts: prog.prompts };
}

/** Prompts of a source ([] when it does not parse). For the client's prompt dialog. */
export function promptsOf(source) {
  try {
    return parseMacro(source).prompts;
  } catch {
    return [];
  }
}

/** Syntax check: null when fine, else { message, line }. */
export function checkMacro(source) {
  try {
    parseMacro(source);
    return null;
  } catch (err) {
    if (err instanceof MacroError) return { message: err.message, line: err.line };
    throw err;
  }
}

// ------------------------------------------------------------------ interpreter

/** Dice text after substitution: "1d20+-1" -> "1d20-1", "--2" -> "+2". */
export function tidyDice(expr) {
  let s = String(expr);
  for (let k = 0; k < 4; k++) s = s.replace(/\+\s*-/g, '-').replace(/-\s*\+/g, '-').replace(/-\s*-/g, '+').replace(/\+\s*\+/g, '+');
  return s;
}

const MAX_NUM = 1e9;
const clampNum = (n) => (Number.isFinite(n) ? Math.max(-MAX_NUM, Math.min(MAX_NUM, Math.trunc(n))) : null);
const toNum = (v, what) => {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  const t = String(v).trim();
  if (/^[+-]?\d{1,9}$/.test(t)) return Number(t);
  throw new MacroError(`${what} is not a number ("${t.slice(0, 20)}")`);
};
const truthy = (v) => v !== null && v !== undefined && v !== false && v !== 0 && v !== '';

/**
 * Run a parsed program. `host` connects the language to the table (the server):
 *   value(path)                -> number | string | null   (null = not known to this player)
 *   roll(expr)                 -> { total, nat, crit, text } | null (hidden)
 *   command(name, text, info)  -> Promise<{ roll?, hit? } | void>   one chat / sheet / combat action
 *   sheet(list, key)           -> Promise<{ roll?, hit? } | void>   @sheet.attacks["X"] / @sheet.spells["X"]
 *   macro(name)                -> source text of another macro (throws if missing)
 *   answer(index, prompt)      -> string
 * Returns { steps, actions: [{ line, kind, text }], vars }. Throws MacroError.
 */
export async function runProgram(program, host, opts = {}) {
  const rt = opts.runtime ?? {
    steps: 0,
    actions: [],
    output: 0,
    inline: 0,
    vars: new Map(),
    last: { roll: null, nat: null, crit: null, hit: null },
    limits: { ...LIMITS, ...(opts.limits ?? {}) },
  };
  const depth = opts.depth ?? 0;
  const prompts = program.prompts;
  const answers = opts.answers ?? ((idx) => host.answer(idx, prompts[idx]));
  let line = null;

  const step = (n = 1) => {
    rt.steps += n;
    if (rt.steps > rt.limits.steps) throw new MacroError(`The macro took too many steps (limit ${rt.limits.steps})`, line);
  };
  const setRoll = (r) => {
    if (!r || typeof r !== 'object') return;
    if ('roll' in r) {
      rt.last.roll = r.roll?.total ?? null;
      rt.last.nat = r.roll?.nat ?? null;
      rt.last.crit = r.roll ? (r.roll.crit ? 1 : 0) : null;
    }
    if ('hit' in r) rt.last.hit = r.hit === true ? 1 : r.hit === false ? 0 : null;
  };
  const nameOf = (path) => `@${path.join('.')}`;

  async function inlineRoll(tpl) {
    if (++rt.inline > rt.limits.inlineRolls) throw new MacroError('Too many inline rolls', line);
    const expr = tidyDice(await template(tpl, { strict: true }));
    const r = await host.roll(expr);
    return r ? r.total : null;
  }

  async function value(part, strict) {
    let v;
    if (part.v) {
      v = await host.value(part.v);
      if ((v === null || v === undefined) && strict) throw new MacroError(`${nameOf(part.v)} has no value you can use here`, line);
    } else if (part.lv) {
      if (RUN_VARS.includes(part.lv)) v = rt.last[part.lv];
      else if (rt.vars.has(part.lv)) v = rt.vars.get(part.lv);
      else throw new MacroError(`Unknown variable $${part.lv}`, line);
      if ((v === null || v === undefined) && strict) throw new MacroError(`$${part.lv} has no value yet`, line);
    } else if (part.roll) v = await inlineRoll(part.roll);
    else if (part.p !== undefined) v = String(answers(part.p) ?? '').replace(/[\r\n]+/g, ' ').slice(0, rt.limits.answerChars);
    return v;
  }

  async function template(tpl, { strict = false } = {}) {
    let out = '';
    for (const part of tpl) {
      step();
      if (typeof part === 'string') out += part;
      else {
        const v = await value(part, strict);
        out += v === null || v === undefined ? '?' : String(v);
      }
      if (out.length > rt.limits.commandChars) throw new MacroError(`A line of output is at most ${rt.limits.commandChars} characters`, line);
    }
    return out;
  }

  async function expr(node) {
    step();
    if ('n' in node) return node.n;
    if ('s' in node) return node.s;
    if (node.v) return (await host.value(node.v)) ?? null;
    if (node.roll) return inlineRoll(node.roll);
    if (node.p !== undefined) return value(node, false);
    if (node.id) {
      if (RUN_VARS.includes(node.id)) return rt.last[node.id];
      if (rt.vars.has(node.id)) return rt.vars.get(node.id);
      throw new MacroError(`Unknown variable ${node.id}`, line);
    }
    if (node.fn) {
      const args = [];
      for (const a of node.args) args.push(toNum(await expr(a), node.fn));
      if (args.some((a) => a === null)) return null;
      if (node.fn === 'abs') return Math.abs(args[0]);
      return node.fn === 'min' ? Math.min(...args) : Math.max(...args);
    }
    if (node.un) {
      const a = await expr(node.a);
      if (node.un === '!') return !truthy(a);
      const n = toNum(a, 'Value');
      return n === null ? null : -n;
    }
    const { op } = node;
    if (op === '&&') return truthy(await expr(node.a)) && truthy(await expr(node.b));
    if (op === '||') return truthy(await expr(node.a)) || truthy(await expr(node.b));
    const a = await expr(node.a);
    const b = await expr(node.b);
    if (op === '==' || op === '!=') {
      if (a === null || b === null || a === undefined || b === undefined) return false; // unknown never compares
      const eq = typeof a === 'string' || typeof b === 'string' ? String(a).trim().toLowerCase() === String(b).trim().toLowerCase() : toNum(a) === toNum(b);
      return op === '==' ? eq : !eq;
    }
    const x = toNum(a, 'Value');
    const y = toNum(b, 'Value');
    if (x === null || y === null) return op === '<' || op === '<=' || op === '>' || op === '>=' ? false : null;
    switch (op) {
      case '<': return x < y;
      case '<=': return x <= y;
      case '>': return x > y;
      case '>=': return x >= y;
      case '+': return clampNum(x + y);
      case '-': return clampNum(x - y);
      case '*': return clampNum(x * y);
      case '/':
        if (y === 0) throw new MacroError('Division by zero', line);
        return clampNum(x / y);
      case '%':
        if (y === 0) throw new MacroError('Division by zero', line);
        return clampNum(x % y);
      default:
        throw new MacroError(`Unknown operator ${op}`, line);
    }
  }

  const action = (kind, text) => {
    if (rt.actions.length >= rt.limits.actions) throw new MacroError(`A macro can do at most ${rt.limits.actions} things (rolls, messages, attacks)`, line);
    rt.output += text.length;
    if (rt.output > rt.limits.outputChars) throw new MacroError('The macro wrote too much text', line);
    rt.actions.push({ line, kind, text: text.slice(0, 200) });
  };

  async function exec(list) {
    for (const st of list) {
      step();
      line = st.line;
      switch (st.t) {
        case 'if':
          await exec(truthy(await expr(st.cond)) ? st.then : st.else);
          break;
        case 'let': {
          let v = await expr(st.expr);
          if (typeof v === 'boolean') v = v ? 1 : 0;
          if (typeof v === 'string') v = v.slice(0, rt.limits.varChars);
          if (!rt.vars.has(st.name) && rt.vars.size >= rt.limits.vars) throw new MacroError('Too many variables', line);
          rt.vars.set(st.name, v);
          break;
        }
        case 'say': {
          const text = (await template(st.text)).trim();
          if (!text) break;
          action('say', text);
          setRoll(await host.command('say', text, { line }));
          break;
        }
        case 'cmd': {
          if (st.cmd === 'macro') {
            const name = (await template(st.args)).trim();
            if (depth + 1 > rt.limits.macroDepth) throw new MacroError(`Macros can call each other at most ${rt.limits.macroDepth} deep`, line);
            const src = await host.macro(name);
            let sub;
            try {
              sub = parseMacro(src);
            } catch (err) {
              if (err instanceof MacroError) throw new MacroError(`in macro "${name.slice(0, 40)}": ${err.message}`, line);
              throw err;
            }
            // A called macro's prompts take their defaults (only the outer macro asks).
            await runProgram(sub, host, { runtime: rt, depth: depth + 1, answers: (idx) => sub.prompts[idx]?.default ?? '' });
            line = st.line;
            break;
          }
          const roll = ROLL_CMDS.has(st.cmd);
          const text = (await template(st.args, { strict: roll })).trim();
          action(st.cmd, `/${st.cmd} ${text}`);
          setRoll(await host.command(st.cmd, roll ? tidyRollArgs(text) : text, { line }));
          break;
        }
        case 'sheet':
          action('sheet', `@sheet.${st.list}["${st.key}"]`);
          setRoll(await host.sheet(st.list, st.key, { line }));
          break;
        default:
          throw new MacroError('Unknown statement', line);
      }
    }
  }

  await exec(program.body);
  return { steps: rt.steps, actions: rt.actions, vars: Object.fromEntries(rt.vars) };
}

/** Chat roll commands: their dice part is tidied after substitution and must not contain unknown values. */
export const ROLL_CMDS = new Set(['r', 'roll', 'gr', 'gmr', 'gmroll', 'br', 'broll', 'blindroll', 'sr', 'sroll', 'selfroll']);
const tidyRollArgs = (text) => {
  const hash = text.indexOf('#');
  return hash < 0 ? tidyDice(text) : `${tidyDice(text.slice(0, hash)).trim()} ${text.slice(hash)}`;
};

// F-015 Mobile & touch: pure logic shared by the browser module.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  sheetSnaps,
  pickSnap,
  nextSnap,
  SNAP_ORDER,
  perfTier,
  perfSettings,
  lowerTier,
  frameVerdict,
  createPressTracker,
  keyboardOpen,
  rollToastText,
} from '../public/js/modules/mobile-logic.js';

test('sheet snaps: ordered, clamped and leave a strip of map', () => {
  const s = sheetSnaps(700, { peekH: 96 });
  assert.deepEqual(s, { peek: 96, half: 350, full: 644 });
  assert.ok(s.peek <= s.half && s.half <= s.full);
  // Tiny layouts never produce inverted or negative snaps.
  const t = sheetSnaps(80, { peekH: 96 });
  assert.ok(t.peek <= t.half && t.half <= t.full && t.peek >= 0);
  assert.deepEqual(sheetSnaps(undefined), { peek: 0, half: 0, full: 0 });
});

test('pickSnap: nearest snap without a flick', () => {
  const s = { peek: 96, half: 350, full: 644 };
  assert.equal(pickSnap(120, 0, s), 'peek');
  assert.equal(pickSnap(300, 0.1, s), 'half');
  assert.equal(pickSnap(600, -0.1, s), 'full');
});

test('pickSnap: a flick moves one snap in its direction, or further if the finger passed it', () => {
  const s = { peek: 96, half: 350, full: 644 };
  assert.equal(pickSnap(380, 0.8, s, { from: 'half' }), 'full');
  assert.equal(pickSnap(330, -0.8, s, { from: 'half' }), 'peek');
  assert.equal(pickSnap(130, 0.9, s, { from: 'peek' }), 'half');
  // Dragged from peek past half before flicking up: lands on full.
  assert.equal(pickSnap(420, 0.9, s, { from: 'peek' }), 'full');
  // Flicking beyond the ends stays at the ends.
  assert.equal(pickSnap(640, 1.5, s, { from: 'full' }), 'full');
  assert.equal(pickSnap(90, -1.5, s, { from: 'peek' }), 'peek');
  assert.equal(pickSnap(100, 0, {}), null);
});

test('nextSnap cycles and never hides the sheet', () => {
  assert.equal(nextSnap('peek'), 'half');
  assert.equal(nextSnap('half'), 'full');
  assert.equal(nextSnap('full'), 'peek');
  assert.equal(nextSnap('bogus'), 'peek');
  assert.deepEqual(SNAP_ORDER, ['peek', 'half', 'full']);
});

test('perfTier: weak or data-saving devices are low, touch devices mid, unknown desktops high', () => {
  assert.equal(perfTier({ cores: 4, memory: 8 }), 'low');
  assert.equal(perfTier({ cores: 8, memory: 2 }), 'low');
  assert.equal(perfTier({ cores: 16, memory: 16, saveData: true }), 'low');
  assert.equal(perfTier({ cores: 8, memory: 8, coarse: true }), 'mid');
  assert.equal(perfTier({ cores: 8, memory: 8 }), 'high');
  assert.equal(perfTier({}), 'high'); // browsers that hide the numbers are not downgraded
  assert.equal(perfTier({ cores: 0, memory: undefined }), 'high');
});

test('perfSettings: lower tiers render fewer pixels', () => {
  const [hi, mid, lo] = ['high', 'mid', 'low'].map(perfSettings);
  assert.ok(hi.boardDpr > mid.boardDpr && mid.boardDpr > lo.boardDpr);
  assert.ok(hi.diceDpr > mid.diceDpr && mid.diceDpr > lo.diceDpr);
  assert.ok(lo.maskScale < hi.maskScale);
  assert.equal(perfSettings('nonsense').tier, 'high');
  assert.equal(lowerTier('high'), 'mid');
  assert.equal(lowerTier('mid'), 'low');
  assert.equal(lowerTier('low'), 'low');
});

test('frameVerdict: needs enough samples, judges the median', () => {
  assert.equal(frameVerdict(Array(10).fill(80)), null);
  assert.equal(frameVerdict(Array(60).fill(16)), 'ok');
  assert.equal(frameVerdict(Array(60).fill(55)), 'slow');
  // A few hitches do not count as slow.
  assert.equal(frameVerdict([...Array(50).fill(16), ...Array(10).fill(300)]), 'ok');
  // Garbage values are ignored.
  assert.equal(frameVerdict([...Array(60).fill(NaN), ...Array(60).fill(17)]), 'ok');
});

test('press tracker: long-press fires once, only while still', () => {
  const p = createPressTracker({ longMs: 500, slop: 10 });
  p.down(1, 100, 100, 0);
  assert.equal(p.active, true);
  assert.equal(p.due(300), null);
  assert.equal(p.move(1, 104, 103), null); // inside the slop
  assert.equal(p.due(510), 'longpress');
  assert.equal(p.due(900), null); // once
  assert.equal(p.up(1, 104, 103, 950), null); // a long-press is not a tap
  // Moving out of the slop cancels it.
  p.down(2, 0, 0, 1000);
  assert.equal(p.move(2, 30, 0), 'cancel');
  assert.equal(p.due(1600), null);
  assert.equal(p.up(2, 30, 0, 1700), null);
});

test('press tracker: a second finger cancels the press (pinch)', () => {
  const p = createPressTracker({ longMs: 500 });
  p.down(1, 0, 0, 0);
  p.down(2, 50, 50, 20);
  assert.equal(p.due(600), null);
  assert.equal(p.up(2, 50, 50, 700), null);
  assert.equal(p.up(1, 0, 0, 710), null);
  // Next press works normally again.
  p.down(3, 0, 0, 1000);
  assert.equal(p.due(1600), 'longpress');
});

test('press tracker: taps and double-taps', () => {
  const p = createPressTracker({ tapMs: 300, doubleMs: 350, doubleSlop: 30 });
  p.down(1, 10, 10, 0);
  assert.equal(p.up(1, 10, 10, 80), 'tap');
  p.down(2, 15, 12, 200);
  assert.equal(p.up(2, 15, 12, 260), 'doubletap');
  // A third tap starts a new sequence.
  p.down(3, 15, 12, 400);
  assert.equal(p.up(3, 15, 12, 450), 'tap');
  // Too far apart in space or time: two single taps.
  p.down(4, 200, 200, 600);
  assert.equal(p.up(4, 200, 200, 650), 'tap');
  p.down(5, 200, 200, 1200);
  assert.equal(p.up(5, 200, 200, 1250), 'tap');
  // A slow press is not a tap.
  p.down(6, 0, 0, 2000);
  assert.equal(p.up(6, 0, 0, 2400), null);
});

test('keyboardOpen: big visual-viewport shrink, but not pinch-zoom', () => {
  assert.equal(keyboardOpen({ layoutH: 800, visualH: 420 }), true);
  assert.equal(keyboardOpen({ layoutH: 800, visualH: 760 }), false);
  assert.equal(keyboardOpen({ layoutH: 800, visualH: 300, scale: 2 }), false);
  assert.equal(keyboardOpen({}), false);
});

test('rollToastText: own visible rolls only', () => {
  assert.equal(rollToastText({ kind: 'roll', text: 'Longsword', roll: { total: 17, expression: '1d20+5' } }), '🎲 Longsword: 17');
  assert.equal(rollToastText({ kind: 'roll', text: '', roll: { total: 4, expression: '1d6' } }), '🎲 1d6: 4');
  assert.equal(rollToastText({ kind: 'roll', hidden: true, roll: { total: 9 } }), null);
  assert.equal(rollToastText({ kind: 'roll', roll: { total: undefined } }), null);
  assert.equal(rollToastText({ kind: 'text', text: 'hi' }), null);
  assert.equal(rollToastText(null), null);
});

test('client module is registered and its stylesheet exists', () => {
  const list = JSON.parse(fs.readFileSync(new URL('../public/js/modules/index.json', import.meta.url), 'utf8'));
  assert.ok(list.includes('mobile'));
  assert.ok(fs.existsSync(new URL('../public/css/modules/mobile.css', import.meta.url)));
  const html = fs.readFileSync(new URL('../public/table.html', import.meta.url), 'utf8');
  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /interactive-widget=resizes-content/);
});

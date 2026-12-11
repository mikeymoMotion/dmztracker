'use strict';
// End-to-end checks of the screenshot reader against real game captures.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const sharp = require('sharp');
const scanner = require('../src/shared/scanner');
const stash = require('../src/shared/stash');
const ocr = require('../src/main/ocr');
const data = require('../src/shared/gamedata.json');
const digits = require('../src/shared/digits.json').digits;
const library = require('../src/shared/icons.json').icons;

const ocrLine = async (img, rect, scale = 2) => {
  const c = scanner.cropForOcr(img, rect);
  return ocr.recognizeLine(await sharp(c.data, { raw: { width: c.width, height: c.height, channels: 4 } }).resize({ width: c.width * scale }).png().toBuffer());
};
const scan = async (file, lib = library) => {
  const { data: d, info } = await sharp(path.join(__dirname, 'fixtures', file)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return scanner.analyze({ data: d, width: info.width, height: info.height }, { items: data.items, library: lib, digits, ocrLine });
};
const listOf = (r) => Object.fromEntries(r.list.map((l) => [l.id, l.count]));
test.after(() => ocr.shutdown());

test('printer list: names and owned totals', async () => {
  assert.deepStrictEqual(listOf(await scan('5.webp', [])), { 'energy-drink': 0, bandage: 0, 'pain-killers': 0, 'sedative-inhaler': 0, 'smelling-salts': 2, medkit: 12, 'self-revive-kit': 2 });
  assert.deepStrictEqual(listOf(await scan('20.webp', [])), { 'weak-night-vision-goggles': 0, 'gas-mask': 11, 'disposable-parachute': 0, 'night-vision-goggles': 1 });
  const r = await scan('15.webp', []);
  assert.strictEqual(listOf(r)['ammo-box'], 4);
  assert.ok(r.learned.some((l) => l.id === 'recon-drone'), 'list rows teach icons');
});

test('a label the game cut short still matches', async () => {
  assert.strictEqual(listOf(await scan('9.webp', []))['large-scavenger-backpack'], 1);
});

test('stash grid: every tile found, icons named, stacks counted', async () => {
  const r = await scan('3.webp');
  assert.strictEqual(r.grid.rows.length, 10);
  assert.ok(r.grid.rows.every((row) => row.cells.length === 6));
  const t = stash.totals(stash.merge(stash.newSession(), { rows: r.grid.rows, header: null }).session);
  const got = Object.fromEntries(t.items.map((e) => [e.id, e.sure ? e.count : '?']));
  const want = { 'gas-mask': 6, 'nylon-laminate': 4, 'tuned-components': 6, 'comms-module': 3, 'stabilized-reagents': 3, 'power-regulators': 2, 'nitro-compounds': 5,
    'high-tenacity-fibres': 6, 'printed-circuit-board': 4, 'nylon-cloth': 9, 'structural-alloy': 21, cpu: 34, 'control-units': 14, 'rigid-synthetics': 2, biomaterials: 6,
    'reactive-metals': 3, detonators: 9, 'cipher-code-ledger': 2, 'nuclear-program-files': 3, 'encrypted-archive': 5, 'infantry-invasion-plans': 3, 'degraded-execution-footage': 2 };
  for (const [id, n] of Object.entries(want)) assert.strictEqual(got[id], n, id);
  // "10" drawn over a bright bottle cap must be flagged, never silently read as 0
  assert.strictEqual(got['binding-catalyst'], '?');
});

test('no icon is guessed: an empty library names nothing', async () => {
  const r = await scan('3.webp', []);
  assert.ok(r.grid.rows.every((row) => row.cells.every((c) => c.id === null)));
  assert.ok(r.unknown.length > 20);
});

test('scrolling: overlapping windows stitch into one stash, each stack once', async () => {
  const r = await scan('3.webp');
  const rows = r.grid.rows;
  let s = stash.newSession(), m;
  m = stash.merge(s, { rows: rows.slice(0, 6), header: { items: [60, 130] } }, 1000); assert.strictEqual(m.how, 'start');
  m = stash.merge(m.session, { rows: rows.slice(3, 8), header: null }, 2000); assert.strictEqual(m.how, 'merged');
  m = stash.merge(m.session, { rows: rows.slice(3, 8), header: null }, 3000);   // same window again
  m = stash.merge(m.session, { rows: rows.slice(6, 10), header: null }, 4000);
  assert.strictEqual(m.session.rows.length, 10);
  const t = stash.totals(m.session);
  assert.strictEqual(t.tiles, 60);
  assert.strictEqual(t.complete, true);
  assert.strictEqual(t.items.find((e) => e.id === 'cpu').count, 34);
  // scrolling back up changes nothing
  m = stash.merge(m.session, { rows: rows.slice(1, 5), header: null }, 5000);
  assert.strictEqual(stash.totals(m.session).tiles, 60);
});

test('stash header', async () => {
  const { parseStashHeader, matchName } = require('../src/shared/parse');
  assert.deepStrictEqual(parseStashHeader('11/30 WEAPONS | 128/130 ITEMS'), { weapons: [11, 30], items: [128, 130] });
  assert.strictEqual(matchName('4-PLATE ARMOR VEST', data.items), null);
  assert.strictEqual(matchName('UAV', data.items), 'uav');
  assert.strictEqual(matchName('TURNED COMPONENTS', data.items), 'tuned-components');
});

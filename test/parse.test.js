'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseScan, parseQty, parseCash } = require('../src/shared/parse');
const data = require('../src/shared/gamedata.json');

// Lay words out left-to-right on a row so they get plausible boxes.
const row = (text, y = 0, x = 0) => {
  let cx = x;
  return { words: text.split(' ').map((t) => { const w = { text: t, x0: cx, y0: y, x1: cx + t.length * 10, y1: y + 20 }; cx = w.x1 + 8; return w; }) };
};
const get = (r, id) => r.items.find((i) => i.id === id);

test('quantity and cash tokens', () => {
  assert.deepStrictEqual(parseQty('x12'), { have: 12 });
  assert.deepStrictEqual(parseQty('12/20'), { have: 12, need: 20 });
  assert.deepStrictEqual(parseQty('lO/2O'), { have: 10, need: 20 });
  assert.strictEqual(parseQty('$500'), null);
  assert.strictEqual(parseQty('Rod'), null);
  assert.strictEqual(parseCash('$1,250,000'), 1250000);
  assert.strictEqual(parseCash('$250K'), 250000);
  assert.strictEqual(parseCash('$1.5M'), 1500000);
});

test('names with counts on the same line, including OCR typos', () => {
  const r = parseScan([row('Stock Rod x12'), row('Reactlve Metals 7'), row('3 CPU'), row('High-Tenacity Fibers 4/10')], data.items);
  assert.strictEqual(get(r, 'stock-rod').count, 12);
  assert.strictEqual(get(r, 'reactive-metals').count, 7);
  assert.strictEqual(get(r, 'cpu').count, 3);
  assert.strictEqual(get(r, 'high-tenacity-fibres').count, 4);
  assert.strictEqual(get(r, 'high-tenacity-fibres').need, 10);
});

test('two items on one line keep their own numbers', () => {
  const r = parseScan([row('Gold Bar 2 Gold Skull 5')], data.items);
  assert.strictEqual(get(r, 'gold-bar').count, 2);
  assert.strictEqual(get(r, 'gold-skull').count, 5);
});

test('count on the line below the name (tile layout)', () => {
  const r = parseScan([row('Nylon Cloth', 0, 0), row('Nylon Laminate', 0, 400), row('14', 26, 40), row('3', 26, 460)], data.items);
  assert.strictEqual(get(r, 'nylon-cloth').count, 14);
  assert.strictEqual(get(r, 'nylon-laminate').count, 3);
});

test('stash stacks add up, owned/required rows do not', () => {
  const a = parseScan([row('Biomaterials x20'), row('Biomaterials x5')], data.items);
  assert.strictEqual(get(a, 'biomaterials').count, 25);
  const b = parseScan([row('Power Regulators 6/5'), row('Power Regulators 6/10')], data.items);
  assert.strictEqual(get(b, 'power-regulators').count, 6);
});

test('name without a number is reported with null count; unrelated text ignored', () => {
  const r = parseScan([row('Comms Module'), row('PRESS F TO PRINT 99', 300)], data.items);
  assert.strictEqual(get(r, 'comms-module').count, null);
  assert.strictEqual(r.items.length, 1);
});

test('cash and level', () => {
  const r = parseScan([row('DMZ LEVEL 23'), row('Cash $84,500')], data.items);
  assert.strictEqual(r.level, 23);
  assert.strictEqual(r.cash, 84500);
  const two = parseScan([row('$84,500'), row('Cost $50,000')], data.items);
  assert.strictEqual(two.cash, null);
  assert.deepStrictEqual(two.cashCandidates, [84500, 50000]);
});

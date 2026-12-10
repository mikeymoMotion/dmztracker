'use strict';
const test = require('node:test');
const assert = require('node:assert');
const data = require('../src/shared/gamedata.json');

test('game data is internally consistent', () => {
  const ids = new Set(data.items.map((i) => i.id));
  assert.strictEqual(ids.size, data.items.length);
  for (const t of data.tracks) for (const tier of t.tiers) for (const c of tier.costs) assert.ok(ids.has(c.item), c.item);
});

test('summary, needs and tier status', async () => {
  const { summary, bankCap, applyScan, undoScan } = await import('../src/renderer/calc.js');
  const empty = { inventory: {}, completed: {}, cash: 0 };
  const s0 = summary(data, empty);
  assert.strictEqual(s0.totalTiers, 34);
  assert.strictEqual(s0.doneTiers, 0);
  assert.strictEqual(s0.ready.length, 0);
  assert.strictEqual(bankCap(data, empty), 100000);
  // Power Regulators: gunsmith I 5, stash items II 5, dog tag II 5 + III 5, MIA III 10
  assert.strictEqual(s0.needs.find((n) => n.id === 'power-regulators').need, 30);

  const st = { inventory: { 'rigid-synthetics': 25, 'electronic-sensors': 10 }, completed: { bank: 2 }, cash: 20000 };
  const s1 = summary(data, st);
  assert.strictEqual(bankCap(data, st), 500000);
  assert.deepStrictEqual(s1.ready.map((r) => r.track.id), ['stash-items']);
  assert.strictEqual(s1.needs.find((n) => n.id === 'infantry-invasion-plans').missing, 5);

  const applied = applyScan(st, { picks: [{ id: 'cpu', count: 9 }, { id: 'rigid-synthetics', count: 25 }], cash: 500 });
  assert.strictEqual(applied.inventory.cpu, 9);
  assert.strictEqual(applied.history[0].changes.length, 1);
  const added = applyScan(applied, { picks: [{ id: 'cpu', count: 3 }], mode: 'add' });
  assert.strictEqual(added.inventory.cpu, 12);
  const undone = undoScan(applied, 0);
  assert.strictEqual(undone.inventory.cpu, 0);
  assert.strictEqual(undone.cash, 20000);
});

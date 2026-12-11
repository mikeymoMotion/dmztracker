'use strict';
// Rebuilds src/shared/icons.json, the bundled icon library, from list
// screenshots in test/fixtures (each list row pairs an icon with its name).
// Usage: node tools/build-icons.js
const fs = require('fs'), path = require('path');
const sharp = require('sharp');
const root = path.join(__dirname, '..');
const scanner = require(root + '/src/shared/scanner'), vision = require(root + '/src/shared/vision'), ocr = require(root + '/src/main/ocr');
const data = require(root + '/src/shared/gamedata.json'), digits = require(root + '/src/shared/digits.json').digits;

const ocrLine = async (img, rect, scale = 2) => {
  const c = scanner.cropForOcr(img, rect);
  return ocr.recognizeLine(await sharp(c.data, { raw: { width: c.width, height: c.height, channels: 4 } }).resize({ width: c.width * scale }).png().toBuffer());
};

// Stash tiles named by hand (row,col in the grid) for items that never show
// up in an unlocked list row: valuables, locked gear, some ingredients.
const R = (row, cols, id) => Object.fromEntries(cols.map((c) => [`${row},${c}`, id]));
const LABELS = {
  '2.webp': {
    ...R(1, [3], 'radiation-blockers'), ...R(1, [4, 5], '3-plate-armor-vest'),
    ...R(2, [0, 1, 2], '2-plate-ballistic-gel-vest'), ...R(2, [3, 4, 5], '2-plate-armor-vest'), ...R(3, [0, 1, 2, 3, 4, 5], '2-plate-armor-vest'),
    ...R(4, [0, 1], '2-plate-armor-vest'), ...R(4, [2, 3], 'medium-secure-backpack'), ...R(4, [5], 'medium-weapon-backpack'), ...R(5, [0, 1], 'medium-weapon-backpack'),
    ...R(7, [0, 1], 'fulton-drop-marker'), ...R(8, [5], 'crossfire'), ...R(9, [0], 'artillery-beacon'), ...R(9, [5], 'durable-gas-mask'),
  },
  '3.webp': {
    ...R(0, [0, 1, 2, 3, 4, 5], 'gas-mask'), ...R(1, [1], 'dmoz-breacher-charge'),
    ...R(3, [4], 'experimental-compounds'), ...R(3, [5], 'ballistic-fabric'),
    ...R(4, [0], 'nylon-laminate'), ...R(4, [1], 'turned-components'), ...R(4, [2, 3], 'alloyed-plating'), ...R(4, [4], 'comms-module'), ...R(4, [5], 'stabilized-reagents'),
    ...R(5, [0], 'power-regulators'), ...R(5, [1], 'nitro-compounds'), ...R(5, [2, 3], 'binding-catalyst'), ...R(5, [4], 'high-tenacity-fibres'), ...R(5, [5], 'printed-circuit-board'),
    ...R(6, [0], 'nylon-cloth'), ...R(6, [1, 2, 3], 'structural-alloy'), ...R(6, [4, 5], 'cpu'),
    ...R(7, [0, 1], 'cpu'), ...R(7, [2], 'stock-rod'), ...R(7, [3, 4], 'control-units'), ...R(7, [5], 'rigid-synthetics'),
    ...R(8, [0], 'biomaterials'), ...R(8, [1], 'reactive-metals'), ...R(8, [2], 'detonators'), ...R(8, [5], 'cipher-code-ledger'),
    ...R(9, [0], 'w-m-d-manifest'), ...R(9, [1], 'foreign-intelligence-targets'), ...R(9, [2], 'degraded-execution-footage'), ...R(9, [3], 'nuclear-program-files'), ...R(9, [4], 'encrypted-archive'), ...R(9, [5], 'infantry-invasion-plans'),
  },
};
const idAlias = { 'turned-components': 'tuned-components' };   // ids predate the name fix

(async () => {
  const dir = root + '/test/fixtures/';
  const icons = [];
  for (const f of fs.readdirSync(dir).filter((n) => /\.(png|webp|jpe?g)$/.test(n)).sort((a, b) => parseInt(a) - parseInt(b))) {
    const { data: d, info } = await sharp(dir + f).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const r = await scanner.analyze({ data: d, width: info.width, height: info.height }, { items: data.items, library: [], digits, ocrLine });
    const img = { data: d, width: info.width, height: info.height };
    const add = [...r.learned];
    if (LABELS[f]) vision.layout(vision.detectTiles(img)).forEach((row, ri) => row.tiles.forEach((t, ci) => {
      const id = LABELS[f][`${ri},${ci}`];
      if (!id || t.inferred || t.hovered) return;
      const real = idAlias[id] || id;
      if (!data.items.some((i) => i.id === real)) throw new Error('unknown item id ' + real);
      add.push({ id: real, rarity: t.rarity, fp: vision.fingerprint(img, t) });
    }));
    for (const l of add) {
      if (icons.some((e) => e.id === l.id && e.rarity === l.rarity && vision.similarity(e.fp, l.fp) > 0.95)) continue;
      icons.push(l);
      console.log(f, l.id, l.rarity);
    }
  }
  fs.writeFileSync(root + '/src/shared/icons.json', JSON.stringify({ note: 'Icon fingerprints learned from in-game list screenshots. Rebuild with tools/build-icons.js.', icons }));
  console.log(icons.length, 'icons');
  await ocr.shutdown();
})();

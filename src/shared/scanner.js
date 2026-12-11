'use strict';
// Reads one screenshot of the game: the Stash icon grid and/or a printer or
// vendor list. Pure logic; the caller supplies `ocrLine(img, rect)` which
// returns the text inside a rectangle.
const vision = require('./vision');
const { matchName, parseStashHeader } = require('./parse');

/**
 * @param img {data,width,height,bgr?}
 * @param ctx {items, library:[{id,rarity,fp}], digits, ocrLine}
 */
async function analyze(img, ctx) {
  const tiles = vision.detectTiles(img);
  if (!tiles.length) return { tiles: 0, list: [], grid: null, header: null, learned: [], unknown: [] };
  const S = tiles[0].size;

  // Grid tiles have a neighbour one column over; list tiles stand alone with a label.
  for (const t of tiles) {
    t.grid = tiles.some((o) => o !== t && Math.abs(o.y - t.y) < S * 0.3 && Math.abs(Math.abs(o.x - t.x) - S * 1.12) < S * 0.12);
    t.fp = vision.fingerprint(img, t);
    const c = vision.readCount(img, t, ctx.digits);
    t.count = c.count; t.sure = c.sure; t.shown = c.shown;
  }

  // ---- lists: label text names the icon, the tile shows the total owned ----
  const list = [], learned = [];
  for (const t of tiles.filter((x) => !x.grid)) {
    const rect = clamp(img, { x: t.x + S * 1.12, y: t.y + S * 0.22, w: S * 3.4, h: S * 0.56 });
    let text = rect ? (await ctx.ocrLine(img, rect, 2)).trim() : '';
    let id = matchName(text, ctx.items);
    if (!id && rect) {                                   // second try at a different scale
      const again = (await ctx.ocrLine(img, rect, 3)).trim();
      id = matchName(again, ctx.items);
      if (id) text = again;
    }
    const byName = !!id;
    // Label unreadable: fall back to the icon if it is already known.
    if (!id && !t.locked) id = vision.identify(t.fp, t.rarity, ctx.library)?.id || null;
    if (!id) continue;
    // In a list a tile with no digits is not "one item", it is an unreadable count.
    list.push({ id, text, count: t.shown ? t.count : null, sure: t.shown && t.sure, rarity: t.rarity });
    if (byName && !t.inferred && !t.locked) learned.push({ id, rarity: t.rarity, fp: t.fp });
  }

  // ---- grid: identify icons against the library (plus anything just learned) ----
  const gridTiles = tiles.filter((x) => x.grid);
  let grid = null, header = null;
  const unknown = [];
  if (gridTiles.length) {
    const library = [...learned, ...ctx.library];
    const xs = [...new Set(gridTiles.map((t) => t.x))].sort((a, b) => a - b).reduce((acc, x) => { if (!acc.length || x - acc[acc.length - 1] > S * 0.5) acc.push(x); return acc; }, []);
    const rows = vision.layout(gridTiles)
      .filter((r) => !r.tiles.every((t) => t.inferred))            // a half-visible row at the panel edge
      .map((r) => ({
        y: r.y,
        cells: r.tiles.map((t) => {
          const soft = t.inferred || t.hovered;
          let hit = vision.identify(t.fp, soft ? null : t.rarity, library);
          if (!hit && soft) {
            // The tile under the cursor is drawn about 20% larger around the same centre.
            const big = { ...t, x: Math.round(t.x - S * 0.1), y: Math.round(t.y - S * 0.1), size: Math.round(S * 1.2), bar: Math.round(t.bar * 1.2) };
            if (big.x >= 0 && big.y >= 0 && big.x + big.size <= img.width && big.y + big.size <= img.height) {
              hit = vision.identify(vision.fingerprint(img, big), null, library, 0.9);
              if (hit) { const c = vision.readCount(img, big, ctx.digits); t.count = c.count; t.sure = c.sure; }
            }
          }
          const cell = { col: xs.findIndex((x) => Math.abs(x - t.x) < S * 0.5), id: hit ? hit.id : null, count: t.count, sure: t.sure, rarity: t.rarity };
          if (!hit && t.rarity !== 'common') {
            const u = unknown.find((q) => (soft || q.rarity === t.rarity) && vision.similarity(q.fp, t.fp) > 0.93);
            if (u) { u.n++; u.count += t.count || 0; cell.unknown = u.key; }
            else { cell.unknown = unknown.length; unknown.push({ key: unknown.length, fp: t.fp, rarity: t.rarity, n: 1, count: t.count || 0, box: { x: t.x, y: t.y, size: S } }); }
          }
          return cell;
        }),
      }));
    grid = { rows, cols: xs.length };
    const top = Math.min(...gridTiles.map((t) => t.y)), left = Math.min(...gridTiles.map((t) => t.x));
    const band = clamp(img, { x: left - S * 0.2, y: top - S * 1.05, w: S * 1.12 * xs.length + S * 0.4, h: S * 0.6 });
    if (band) header = parseStashHeader(await ctx.ocrLine(img, band));
  }
  return { tiles: tiles.length, size: S, list, grid, header, learned, unknown };
}

function clamp(img, r) {
  const x = Math.max(0, Math.round(r.x)), y = Math.max(0, Math.round(r.y));
  const w = Math.min(img.width - x, Math.round(r.w)), h = Math.min(img.height - y, Math.round(r.h));
  return w > 20 && h > 8 ? { x, y, w, h } : null;
}

/** Copy a rectangle out of an image as greyscale RGBA, inverted to dark-on-light, for OCR. */
function cropForOcr(img, rect) {
  const out = Buffer.alloc(rect.w * rect.h * 4);
  for (let y = 0; y < rect.h; y++) for (let x = 0; x < rect.w; x++) {
    const i = ((rect.y + y) * img.width + rect.x + x) * 4, o = (y * rect.w + x) * 4;
    const g = 255 - Math.round(img.data[i] * 0.33 + img.data[i + 1] * 0.34 + img.data[i + 2] * 0.33);
    out[o] = out[o + 1] = out[o + 2] = g; out[o + 3] = 255;
  }
  return { data: out, width: rect.w, height: rect.h };
}

module.exports = { analyze, cropForOcr };

'use strict';
// Finds DMZ item tiles in a screenshot and fingerprints their icons.
// Works on raw pixels ({data, width, height, channels:4, bgr?}) so it runs the
// same in Electron (nativeImage bitmaps) and in tests (decoded fixtures).
//
// A tile, in the Stash grid and in the printer/vendor lists alike, is a square
// with a solid rarity-coloured bar across its top, the stack count top-right
// and a category glyph bottom-left.

const FP = 16; // fingerprint grid size

function px(img, x, y) {
  const i = (y * img.width + x) * 4;
  return img.bgr ? [img.data[i + 2], img.data[i + 1], img.data[i]] : [img.data[i], img.data[i + 1], img.data[i + 2]];
}

function rarityOf([r, g, b]) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  if (max - min < 26) return 'common';
  if (r >= g && g >= b) return r - g > 75 ? 'ultra' : 'legendary';       // red vs orange
  if (r > b && r > g) return 'ultra';
  if (g >= r && g >= b) return 'uncommon';
  return r > g ? 'epic' : 'rare';                                       // purple vs blue
}

/** Solid horizontal runs on one row: [{x0, x1, rgb}] */
function rowRuns(img, y, minLen) {
  const runs = [];
  let start = -1, sum = [0, 0, 0], n = 0;
  const flush = (end) => {
    if (start >= 0 && end - start >= minLen) runs.push({ x0: start, x1: end - 1, rgb: sum.map((v) => v / n) });
    start = -1; sum = [0, 0, 0]; n = 0;
  };
  for (let x = 0; x < img.width; x++) {
    const c = px(img, x, y);
    const bright = Math.max(c[0], c[1], c[2]) >= 78;
    if (!bright) { flush(x); continue; }
    if (start >= 0) {
      const m = [sum[0] / n, sum[1] / n, sum[2] / n];
      if (Math.abs(c[0] - m[0]) > 34 || Math.abs(c[1] - m[1]) > 34 || Math.abs(c[2] - m[2]) > 34) flush(x);
    }
    if (start < 0) start = x;
    sum[0] += c[0]; sum[1] += c[1]; sum[2] += c[2]; n++;
  }
  flush(img.width);
  return runs;
}

/** @returns [{x, y, size, rarity}] square tiles, top-left origin at the bar's top edge. */
function detectTiles(img, debug) {
  const minLen = Math.max(44, Math.round(img.width * 0.026));
  const open = [];   // bars still growing downward
  const bars = [];
  for (let y = 0; y < img.height; y++) {
    const runs = rowRuns(img, y, minLen);
    for (const b of open) b.hit = false;
    for (const r of runs) {
      const b = open.find((o) => Math.abs(o.x0 - r.x0) <= 3 && Math.abs(o.x1 - r.x1) <= 3);
      if (b) { b.y1 = y; b.hit = true; b.rgbSum = b.rgbSum.map((v, i) => v + r.rgb[i]); b.rows++; }
      else open.push({ x0: r.x0, x1: r.x1, y0: y, y1: y, hit: true, rgbSum: [...r.rgb], rows: 1 });
    }
    for (let i = open.length - 1; i >= 0; i--) if (!open[i].hit) bars.push(open.splice(i, 1)[0]);
  }
  bars.push(...open);

  const tiles = [];
  for (const b of bars) {
    const w = b.x1 - b.x0 + 1, hgt = b.y1 - b.y0 + 1;
    if (hgt < 4 || hgt > Math.max(26, w * 0.14) || w > img.width * 0.5) continue;
    if (b.y0 + w > img.height + 2) continue;                       // cut off at the bottom
    const rgb = b.rgbSum.map((v) => v / b.rows);
    // The body under the bar must be dark (rules out buttons, panels, text blocks).
    const probe = px(img, Math.round(b.x0 + w * 0.5), Math.min(img.height - 1, Math.round(b.y1 + w * 0.06)));
    const side = px(img, Math.round(b.x0 + w * 0.08), Math.min(img.height - 1, Math.round(b.y0 + w * 0.5)));
    if (Math.max(...probe) > 150 && Math.max(...side) > 150) continue;
    // Bottom border: a lighter line one tile-height below the bar. Tiles are
    // square, so that distance is the true size even when a padlock hides the
    // left end of the bar (locked list rows). Weapon tiles are wide and short.
    const bottom = findBottom(img, b, w);
    if (bottom == null) { if (debug) debug.push({ ...b, why: 'no-bottom' }); continue; }
    if (bottom < w * 0.9) { if (debug) debug.push({ ...b, why: 'wide' }); continue; }
    const locked = bottom > w * 1.12;
    tiles.push({ x: b.x1 + 1 - bottom, y: b.y0, size: bottom, bar: hgt, rarity: rarityOf(rgb), locked });
  }
  // Real tiles all share one size; text and UI chrome that slipped through do not.
  const votes = (t) => tiles.filter((o) => Math.abs(o.size - t.size) <= 3).length;
  const ranked = [...tiles].sort((a, b) => votes(b) - votes(a) || b.size - a.size);
  const S = ranked.length && (votes(ranked[0]) > 1 || ranked[0].size >= 90) ? ranked[0].size : 0;
  const kept = tiles.filter((t) => Math.abs(t.size - S) <= Math.max(3, S * 0.03));
  const uniq = kept.filter((t, i) => !kept.slice(0, i).some((o) => Math.abs(o.x - t.x) < t.size * 0.5 && Math.abs(o.y - t.y) < t.size * 0.5));
  const out = fillLattice(img, uniq, S);
  out.sort((p, q) => p.y - q.y || p.x - q.x);
  return out;
}

const cluster = (vals, tol) => {
  const groups = [];
  for (const v of [...vals].sort((a, b) => a - b)) {
    const g = groups[groups.length - 1];
    if (g && v - g.sum / g.n <= tol) { g.sum += v; g.n++; } else groups.push({ sum: v, n: 1 });
  }
  return groups.filter((g) => g.n >= 2).map((g) => Math.round(g.sum / g.n));
};

// In the Stash grid the hovered tile glows and swells, which hides its own bar
// and smears its neighbours'. The grid is regular, so rebuild it: keep tiles
// that sit on the lattice and test every empty lattice cell for a rarity bar.
function fillLattice(img, tiles, S) {
  const xs = cluster(tiles.map((t) => t.x), 5), ys = cluster(tiles.map((t) => t.y), 5);
  if (xs.length < 3 || ys.length < 2) return tiles;
  const bar = Math.round(tiles.reduce((a, t) => a + t.bar, 0) / tiles.length);
  const out = [];
  for (const y of ys) for (const x of xs) {
    const hit = tiles.find((t) => Math.abs(t.x - x) <= 6 && Math.abs(t.y - y) <= 6);
    if (hit) { out.push(hit); continue; }
    // Look for a coloured strip across most of the cell's top edge, a little above or below.
    let found = null;
    for (let dy = -14; dy <= 6 && !found; dy++) {
      const yy = y + dy + Math.floor(bar / 2);
      if (yy < 0 || yy >= img.height) continue;
      let n = 0, sum = [0, 0, 0], total = 0;
      for (let xx = x + 4; xx < x + S - 4 && xx < img.width; xx += 2) {
        const c = px(img, xx, yy); total++;
        if (Math.max(c[0], c[1], c[2]) >= 78 && Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]) >= 26) { n++; sum[0] += c[0]; sum[1] += c[1]; sum[2] += c[2]; }
      }
      if (n >= total * 0.6) found = { rarity: rarityOf(sum.map((v) => v / n)), hovered: dy < -3 };
    }
    if (found) out.push({ x, y, size: S, bar, rarity: found.rarity, inferred: true, hovered: found.hovered });
  }
  return out;
}

function findBottom(img, b, w) {
  const xs = [0.35, 0.5, 0.65, 0.8, 0.92].map((f) => Math.round(b.x0 + w * f));
  const lum = (y) => xs.map((x) => { const c = px(img, x, y); return Math.min(c[0], c[1], c[2]); }).sort((p, q) => p - q);
  let best = null;
  for (let dy = Math.round(w * 0.35); dy <= Math.round(w * 1.45) && b.y0 + dy + 3 < img.height; dy++) {
    const y = b.y0 + dy;
    // The border is light across every sample column; the rows around it are not.
    const edge = lum(y)[0] - Math.max(lum(y - 3)[2], lum(y + 3)[2]);
    if (edge > 22) { best = { dy, edge }; break; }
  }
  return best ? best.dy + 1 : null;
}

/** Greyscale FP x FP fingerprint of the icon, ignoring count, pin and glyph corners. */
function fingerprint(img, t) {
  const fp = new Float32Array(FP * FP);
  const mask = new Uint8Array(FP * FP);
  const top = t.y + t.bar + 2, h = t.size - t.bar - 4, w = t.size - 4, left = t.x + 2;
  let sum = 0, n = 0;
  for (let gy = 0; gy < FP; gy++) for (let gx = 0; gx < FP; gx++) {
    const fx = (gx + 0.5) / FP, fy = (gy + 0.5) / FP;
    const skip = (fx > 0.6 && fy < 0.36) || (fx < 0.34 && fy > 0.66) || (fx < 0.24 && fy < 0.2);
    if (skip) continue;
    // average a small block for stability
    let v = 0, c = 0;
    const x0 = Math.floor(left + (gx / FP) * w), x1 = Math.floor(left + ((gx + 1) / FP) * w);
    const y0 = Math.floor(top + (gy / FP) * h), y1 = Math.floor(top + ((gy + 1) / FP) * h);
    for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) {
      if (x < 0 || y < 0 || x >= img.width || y >= img.height) continue;
      const p = px(img, x, y); v += p[0] * 0.299 + p[1] * 0.587 + p[2] * 0.114; c++;
    }
    const i = gy * FP + gx;
    fp[i] = c ? v / c : 0; mask[i] = 1; sum += fp[i]; n++;
  }
  const mean = sum / n;
  let norm = 0;
  for (let i = 0; i < fp.length; i++) if (mask[i]) { fp[i] -= mean; norm += fp[i] * fp[i]; } else fp[i] = 0;
  norm = Math.sqrt(norm) || 1;
  // Quantise to bytes so libraries stay small in JSON.
  return Array.from(fp, (v) => Math.max(-127, Math.min(127, Math.round((v / norm) * 127 * 4))));
}

/** Similarity in [-1, 1]. */
function similarity(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na * nb) || 1);
}

/** Best library entry for a tile, or null. library: [{id, rarity, fp}] */
// Measured on real screenshots: the same icon scores 0.94-1.00, different icons
// of the same rarity at most 0.91.
function identify(fp, rarity, library, threshold = rarity ? 0.93 : 0.95) {
  let best = null;
  for (const e of library) {
    if (e.rarity && rarity && e.rarity !== rarity) continue;
    const s = similarity(fp, e.fp);
    if (!best || s > best.score) best = { id: e.id, score: s };
  }
  return best && best.score >= threshold ? best : null;
}

/** Pixel box of the stack-count digits (top-right, under the bar). */
function countBox(t) {
  return { x: Math.round(t.x + t.size * 0.5), y: t.y + t.bar + 1, w: Math.round(t.size * 0.49), h: Math.round(t.size * 0.34) };
}

/**
 * Isolate the count digits of a tile. Digits are near-white, low saturation
 * and much taller than the halftone dots behind them.
 * @returns [{bits: Uint8Array(GW*GH), x, w, h}] glyphs left to right (empty = no count shown)
 */
const GW = 10, GH = 14;
function countGlyphs(img, t) {
  const b = countBox(t);
  const W = Math.min(b.w, img.width - b.x), H = Math.min(b.h, img.height - b.y);
  if (W < 8 || H < 8) return [];
  const on = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const c = px(img, b.x + x, b.y + y);
    const mn = Math.min(c[0], c[1], c[2]), mx = Math.max(c[0], c[1], c[2]);
    on[y * W + x] = mn >= 135 && mx - mn <= 40 ? 1 : 0;
  }
  // Digits always sit in the same band of the tile. Work only inside it, and
  // split digits by empty columns in the band's upper part, so a bright icon
  // touching the foot of a digit cannot swallow it.
  const dh = t.size * 0.19;
  // The band's height is fixed but its offset differs between the Stash grid
  // and the lists, so find the digits' top line: the first row with ink in the
  // right-hand part of the box.
  const rowOn = (y) => { let n = 0; for (let x = Math.round(W * 0.35); x < W; x++) n += on[y * W + x]; return n; };
  let r0 = -1;
  for (let y = 0; y < Math.min(H - 2, t.size * 0.2); y++) if (rowOn(y) >= 2 && rowOn(y + 1) >= 2) { r0 = y; break; }
  if (r0 < 0) return [];
  const r1 = Math.min(H - 1, Math.round(r0 + dh + 1));
  const upper = Math.round(r0 + dh * 0.7);
  const colOn = (x, ya, yb) => { let n = 0; for (let y = ya; y <= yb; y++) n += on[y * W + x]; return n; };
  const runs = [];
  let start = -1;
  for (let x = 0; x <= W; x++) {
    const filled = x < W && colOn(x, r0, upper) > 0;
    if (filled && start < 0) start = x;
    if (!filled && start >= 0) { runs.push([start, x - 1]); start = -1; }
  }
  const glyphs = [], dropped = [];
  for (const [x0, x1] of runs) {
    const w = x1 - x0 + 1;
    if (x0 === 0 || w < 2 || w > dh * 0.95) {
      // only ink on the digits' top line can be a swallowed digit; icon parts start lower
      let top = 0; for (let x = x0; x <= x1; x++) top += on[r0 * W + x] + on[(r0 + 1) * W + x];
      if (top) dropped.push(x1);
      continue;
    }
    let y0 = -1, y1 = -1;
    for (let y = r0; y <= r1; y++) { let any = 0; for (let x = x0; x <= x1; x++) any |= on[y * W + x]; if (any) { if (y0 < 0) y0 = y; y1 = y; } }
    const h = y1 - y0 + 1;
    if (h < dh * 0.75 || y0 > r0 + 3) continue;            // digits share one top line
    const bits = new Uint8Array(GW * GH);
    // "1" is narrow: sample it centred in a normal-width cell so it stays a thin stroke
    const cellW = Math.max(w, h * 0.55), off = (cellW - w) / 2;
    for (let gy = 0; gy < GH; gy++) for (let gx = 0; gx < GW; gx++) {
      const sx = Math.floor(((gx + 0.5) / GW) * cellW - off), sy = Math.floor(((gy + 0.5) / GH) * h);
      if (sx < 0 || sx >= w) continue;
      bits[gy * GW + gx] = on[(y0 + sy) * W + x0 + sx];
    }
    glyphs.push({ bits, x: x0, w, h });
  }
  // A bright icon part right beside the first digit may have swallowed a
  // leading digit ("10" over a white bottle cap reads as "0"): flag it.
  if (glyphs.length && dropped.some((x1) => x1 < glyphs[0].x && glyphs[0].x - x1 < dh * 0.6)) glyphs.suspect = true;
  return glyphs;
}

/** Classify a glyph against digit templates {digit: [bitstrings]}. */
function classifyDigit(bits, templates) {
  let best = { digit: null, score: 0 };
  for (const [digit, list] of Object.entries(templates)) for (const tpl of list) {
    let same = 0;
    for (let i = 0; i < bits.length; i++) if ((tpl.charCodeAt(i) === 49) === !!bits[i]) same++;
    const score = same / bits.length;
    if (score > best.score) best = { digit, score };
  }
  return best;
}

/** Read a tile's count: {count, sure}. No digits shown = a single item. */
function readCount(img, t, templates) {
  const glyphs = countGlyphs(img, t);
  if (!glyphs.length) return { count: 1, shown: false, sure: true, glyphs };
  let text = '', sure = !glyphs.suspect;
  for (const g of glyphs) {
    const r = classifyDigit(g.bits, templates);
    if (r.digit == null || r.score < 0.86) sure = false;
    text += r.digit ?? '?';
  }
  return { count: sure ? Number(text) : null, shown: true, sure, text, glyphs };
}

/** Group tiles into grid rows / columns: adds row and col indexes. */
function layout(tiles) {
  const rows = [];
  for (const t of [...tiles].sort((a, b) => a.y - b.y)) {
    const r = rows.find((q) => Math.abs(q.y - t.y) < t.size * 0.4);
    if (r) r.tiles.push(t); else rows.push({ y: t.y, tiles: [t] });
  }
  rows.forEach((r) => r.tiles.sort((a, b) => a.x - b.x));
  return rows;
}

module.exports = { detectTiles, fingerprint, similarity, identify, countBox, countGlyphs, classifyDigit, readCount, layout, rarityOf, FP };

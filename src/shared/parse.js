'use strict';
// Turns OCR output (words with bounding boxes, grouped in lines) into
// detected item counts, cash and DMZ level. Pure logic, no Electron or OCR
// dependency, so it can be unit-tested with hand-built input.

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

function levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

// OCR often confuses these when a token should be numeric.
const DIGIT_FIX = { o: '0', O: '0', l: '1', I: '1', '|': '1', S: '5', s: '5', B: '8', Z: '2', z: '2' };
const fixDigits = (s) => s.replace(/[oOlI|SsBZz]/g, (c) => DIGIT_FIX[c]);

/** Parse a quantity token. Returns {have, need?} or null. */
function parseQty(raw) {
  let t = String(raw).trim().replace(/^[([{]+|[)\]}.,;:]+$/g, '');
  if (!t || /\$/.test(t)) return null;
  // "12/20" owned / required
  let m = t.match(/^([0-9oOlI|SsBZz]{1,4})\/([0-9oOlI|SsBZz]{1,4})$/);
  if (m) {
    const have = Number(fixDigits(m[1])), need = Number(fixDigits(m[2]));
    if (Number.isFinite(have) && Number.isFinite(need)) return { have, need };
  }
  // "x12", "×12", "12x"
  m = t.match(/^[xX×*]\s?([0-9oOlI|SsBZz]{1,4})$/) || t.match(/^([0-9]{1,4})[xX×]$/);
  if (m) return { have: Number(fixDigits(m[1])) };
  if (/^[0-9]{1,4}$/.test(t)) return { have: Number(t) };
  return null;
}

/** "$1,250,000", "$250K", "$1.5M" -> dollars, or null. */
function parseCash(raw) {
  const m = String(raw).replace(/\s/g, '').match(/^\$([0-9][0-9.,]*)([KMB])?$/i);
  if (!m) return null;
  let v;
  if (m[2]) v = parseFloat(m[1].replace(/,/g, '')) * { K: 1e3, M: 1e6, B: 1e9 }[m[2].toUpperCase()];
  else v = Number(m[1].replace(/[.,]/g, ''));
  return Number.isFinite(v) ? Math.round(v) : null;
}

function buildMatchers(items) {
  const out = [];
  for (const it of items) {
    const seen = new Set();
    for (const name of [it.name, ...(it.aliases || [])]) {
      const key = norm(name);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({ id: it.id, key, tokens: name.trim().split(/[\s-]+/).length });
    }
  }
  return out;
}

const stripPlural = (s) => (s.length > 4 && s.endsWith('s') ? s.slice(0, -1) : s);

/** Find non-overlapping item-name matches in a line of words. */
function matchLine(words, matchers) {
  const keys = words.map((w) => norm(w.text));
  const cands = [];
  for (let i = 0; i < words.length; i++) {
    let joined = '';
    for (let k = 1; k <= 5 && i + k <= words.length; k++) {
      joined += keys[i + k - 1];
      if (joined.length < 3) continue;
      for (const m of matchers) {
        if (Math.abs(joined.length - m.key.length) > 3) continue;
        const a = stripPlural(joined), b = stripPlural(m.key);
        const tol = b.length <= 4 ? 0 : b.length <= 8 ? 1 : Math.floor(b.length * 0.18);
        const d = levenshtein(a, b);
        if (d <= tol) cands.push({ id: m.id, start: i, end: i + k, dist: d, len: b.length });
      }
    }
  }
  // Prefer exact, then longer names; drop overlaps.
  cands.sort((p, q) => p.dist - q.dist || q.len - p.len);
  const used = new Array(words.length).fill(false);
  const picked = [];
  for (const c of cands) {
    let free = true;
    for (let i = c.start; i < c.end; i++) if (used[i]) free = false;
    if (!free) continue;
    for (let i = c.start; i < c.end; i++) used[i] = true;
    picked.push(c);
  }
  picked.sort((p, q) => p.start - q.start);
  return { picked, used };
}

const union = (ws) => ({
  x0: Math.min(...ws.map((w) => w.x0)), y0: Math.min(...ws.map((w) => w.y0)),
  x1: Math.max(...ws.map((w) => w.x1)), y1: Math.max(...ws.map((w) => w.y1)),
});

/**
 * @param lines [{ words: [{text, x0, y0, x1, y1}] }]
 * @param items game data items
 * @returns {{items: Array, cash: number|null, cashCandidates: number[], level: number|null, text: string}}
 */
function parseScan(lines, items) {
  const matchers = buildMatchers(items);
  const hits = [];        // {id, qty, box, lineIdx}
  const looseNums = [];   // numbers not on a line with an item name
  const cashCandidates = [];
  let level = null;

  lines.forEach((line, li) => {
    const words = (line.words || []).filter((w) => w.text && w.text.trim());
    if (!words.length) return;
    const text = words.map((w) => w.text).join(' ');

    const lv = text.match(/\b(?:LEVEL|LVL|LV|RANK)\.?\s*([0-9]{1,3})\b/i);
    if (lv && level == null) level = Number(lv[1]);
    for (const w of words) {
      const c = parseCash(w.text);
      if (c != null) cashCandidates.push(c);
    }

    const { picked, used } = matchLine(words, matchers);
    if (!picked.length) {
      words.forEach((w) => {
        const q = parseQty(w.text);
        if (q) looseNums.push({ q, box: w, lineIdx: li });
      });
      return;
    }
    picked.forEach((p, pi) => {
      const prevEnd = pi ? picked[pi - 1].end : 0;
      const nextStart = pi + 1 < picked.length ? picked[pi + 1].start : words.length;
      let q = null;
      // Number after the name (up to the next name) wins; "a/b" form beats a bare number.
      const after = [];
      for (let i = p.end; i < nextStart; i++) if (!used[i]) { const r = parseQty(words[i].text); if (r) after.push({ r, i }); }
      const before = [];
      for (let i = p.start - 1; i >= prevEnd; i--) if (!used[i]) { const r = parseQty(words[i].text); if (r) before.push({ r, i }); }
      const pick = after.find((c) => c.r.need != null) || before.find((c) => c.r.need != null) || after[0] || before[0];
      if (pick) { q = pick.r; used[pick.i] = true; }
      hits.push({ id: p.id, qty: q, box: union(words.slice(p.start, p.end)), lineIdx: li });
    });
  });

  // Names with no number on their own line: look just below / above (grid tiles, cards).
  const taken = new Set();
  for (const h of hits) {
    if (h.qty) continue;
    const hgt = Math.max(8, h.box.y1 - h.box.y0);
    const cx = (h.box.x0 + h.box.x1) / 2;
    const pad = Math.max(hgt * 2, (h.box.x1 - h.box.x0) * 0.5);
    let best = null;
    looseNums.forEach((n, ni) => {
      if (taken.has(ni)) return;
      const ncx = (n.box.x0 + n.box.x1) / 2, ncy = (n.box.y0 + n.box.y1) / 2;
      if (ncx < h.box.x0 - pad || ncx > h.box.x1 + pad) return;
      const dy = ncy - (h.box.y0 + h.box.y1) / 2;
      if (Math.abs(dy) > hgt * 3.5) return;
      const score = Math.abs(dy) + Math.abs(ncx - cx) * 0.5 + (dy < 0 ? hgt : 0);
      if (!best || score < best.score) best = { score, ni };
    });
    if (best) { taken.add(best.ni); h.qty = looseNums[best.ni].q; }
  }

  // Merge repeats: stash stacks (bare counts) add up; "owned/required" rows
  // repeat the same owned number, so take the max.
  const byId = new Map();
  for (const h of hits) {
    let e = byId.get(h.id);
    if (!e) byId.set(h.id, (e = { id: h.id, count: null, need: null, occurrences: 0, ratio: false }));
    e.occurrences++;
    if (!h.qty) continue;
    if (h.qty.need != null) {
      e.count = e.ratio ? Math.max(e.count, h.qty.have) : h.qty.have;
      e.ratio = true;
      e.need = Math.max(e.need || 0, h.qty.need);
    } else if (!e.ratio) {
      e.count = (e.count || 0) + h.qty.have;
    }
  }

  return {
    items: [...byId.values()].map(({ ratio, ...r }) => r),
    cash: cashCandidates.length === 1 ? cashCandidates[0] : null,
    cashCandidates,
    level,
    text: lines.map((l) => (l.words || []).map((w) => w.text).join(' ')).join('\n'),
  };
}

/**
 * Match one line of text (a list row's label) to an item. Handles OCR typos
 * and names the game cut short ("LARGE SCAVENGER BACKPAC").
 * @returns item id or null
 */
function matchName(text, items) {
  const key = norm(text);
  if (key.length < 2) return null;
  let best = null, prefixHits = [];
  for (const it of items) for (const name of [it.name, ...(it.aliases || [])]) {
    const k = norm(name);
    if (k === key) return it.id;
    const tol = k.length <= 4 ? 0 : k.length <= 8 ? 1 : Math.floor(k.length * 0.15);
    const d = levenshtein(stripPlural(key), stripPlural(k));
    // "2-PLATE" and "3-PLATE" are different items: digits must agree exactly.
    if (key.replace(/\D/g, '') !== k.replace(/\D/g, '')) continue;
    if (d <= tol && (!best || d < best.d)) best = { id: it.id, d };
    if (key.length >= 8 && k.length > key.length && (k.startsWith(key) || levenshtein(k.slice(0, key.length), key) <= 1)) prefixHits.push(it.id);
  }
  if (best) return best.id;
  prefixHits = [...new Set(prefixHits)];
  return prefixHits.length === 1 ? prefixHits[0] : null;
}

/** "11/30 WEAPONS | 128/130 ITEMS" -> {weapons:[11,30], items:[128,130]} */
function parseStashHeader(text) {
  const out = {};
  const t = String(text).replace(/[oO](?=\d)|(?<=\d)[oO]/g, '0');
  const w = t.match(/(\d{1,3})\s*\/\s*(\d{1,3})\s*WEAPONS/i), i = t.match(/(\d{1,4})\s*\/\s*(\d{1,4})\s*ITEMS/i);
  if (w) out.weapons = [Number(w[1]), Number(w[2])];
  if (i) out.items = [Number(i[1]), Number(i[2])];
  return w || i ? out : null;
}

module.exports = { parseScan, parseQty, parseCash, levenshtein, matchName, parseStashHeader };

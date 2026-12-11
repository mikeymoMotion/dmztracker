'use strict';
// The Stash is taller than the screen. Each scan sees a window of grid rows;
// this stitches successive windows into one list of rows by lining up the
// rows they share, so every stack is counted exactly once.

const newSession = () => ({ rows: [], header: null, ts: 0 });

/** Do two readings of a row describe the same row? */
function sameRow(a, b) {
  if (a.cells.length !== b.cells.length) return false;
  let strict = 0;
  for (const ca of a.cells) {
    const cb = b.cells.find((c) => c.col === ca.col);
    if (!cb) return false;
    if (ca.rarity !== cb.rarity && ca.id && cb.id) return false;
    if (ca.id && cb.id) {
      if (ca.id !== cb.id) return false;
      if (ca.sure && cb.sure && ca.count !== cb.count) return false;
      strict++;
    } else if (ca.sure && cb.sure && ca.count !== cb.count) return false;
  }
  return strict >= Math.min(2, a.cells.length) || a.cells.every((c) => !c.id);
}

const better = (a, b) => (a.id && a.sure ? a : b.id && b.sure ? b : a.id ? a : b);
const mergeRow = (a, b) => ({ cells: a.cells.map((ca) => better(ca, b.cells.find((c) => c.col === ca.col) || ca)) });

/**
 * Merge a scan's rows into the session. Returns {session, how}:
 * 'start' | 'merged' | 'restart' (no rows in common, so a fresh read began).
 */
function merge(session, scan, now = Date.now()) {
  const R = scan.rows.map((r) => ({ cells: r.cells }));
  const stale = now - session.ts > 120000;
  const header = scan.header?.items ? scan.header : (stale ? null : session.header);
  if (!session.rows.length || stale) return { session: { rows: R, header, ts: now }, how: 'start' };
  const A = session.rows;
  let best = null;
  for (let off = -(R.length - 1); off < A.length; off++) {       // R[i] lines up with A[off + i]
    let overlap = 0, ok = true;
    for (let i = 0; i < R.length && ok; i++) {
      const j = off + i;
      if (j < 0 || j >= A.length) continue;
      if (sameRow(A[j], R[i])) overlap++; else ok = false;
    }
    if (ok && overlap > 0 && (!best || overlap > best.overlap)) best = { off, overlap };
  }
  if (!best) return { session: { rows: R, header, ts: now }, how: 'restart' };
  const rows = [];
  const lo = Math.min(0, best.off), hi = Math.max(A.length, best.off + R.length);
  for (let j = lo; j < hi; j++) {
    const a = A[j], r = R[j - best.off];
    rows.push(a && r ? mergeRow(a, r) : a || r);
  }
  return { session: { rows, header, ts: now }, how: 'merged' };
}

/** Totals over everything stitched so far. */
function totals(session) {
  const byId = new Map();
  let tiles = 0, unknown = 0;
  for (const row of session.rows) for (const c of row.cells) {
    tiles++;
    if (!c.id) { if (c.rarity !== 'common') unknown++; continue; }
    const e = byId.get(c.id) || { id: c.id, count: 0, sure: true, stacks: 0 };
    e.stacks++;
    if (c.sure && c.count != null) e.count += c.count; else e.sure = false;
    byId.set(c.id, e);
  }
  const expected = session.header?.items?.[0] ?? null;
  return { items: [...byId.values()], tiles, unknown, expected, complete: expected != null && tiles === expected };
}

module.exports = { newSession, merge, totals, sameRow };

// Progress maths for the dashboard. Pure functions over game data + state.

export const fmtCash = (n) => {
  if (n == null) return '—';
  if (n >= 1e9) return '$' + +(n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return '$' + +(n / 1e6).toFixed(2) + 'M';
  if (n >= 1e4) return '$' + +(n / 1e3).toFixed(1) + 'K';
  return '$' + n.toLocaleString('en-US');
};

const done = (state, track) => Math.min(state.completed?.[track.id] || 0, track.tiers.length);
const have = (state, id) => state.inventory?.[id] || 0;

/** Cash cap from the Bank track's tier effects ("Cap $250K"). */
export function bankCap(data, state) {
  const bank = data.tracks.find((t) => t.id === 'bank');
  if (!bank) return null;
  const n = done(state, bank);
  if (!n) return 100000;
  const m = bank.tiers[n - 1].effect.match(/\$([\d.]+)([KMB])/);
  return m ? parseFloat(m[1]) * { K: 1e3, M: 1e6, B: 1e9 }[m[2]] : null;
}

/** Per-tier status for every track. */
export function trackStatus(data, state) {
  return data.tracks.map((track) => {
    const n = done(state, track);
    const tiers = track.tiers.map((tier, i) => {
      const costs = tier.costs.map((c) => ({ ...c, have: have(state, c.item), short: Math.max(0, c.qty - have(state, c.item)) }));
      const cashShort = Math.max(0, (tier.cash || 0) - (state.cash || 0));
      const affordable = costs.every((c) => !c.short) && !cashShort;
      const status = i < n ? 'done' : i === n ? (affordable ? 'ready' : 'next') : 'locked';
      return { ...tier, index: i, costs, cashShort, affordable, status };
    });
    return { ...track, done: n, tiers };
  });
}

/** Totals still needed across all unfinished tiers, per item. */
export function itemNeeds(data, state) {
  const map = new Map(data.items.map((it) => [it.id, { ...it, have: have(state, it.id), need: 0, nextNeed: 0, usedIn: [] }]));
  for (const track of data.tracks) {
    const n = done(state, track);
    track.tiers.forEach((tier, i) => {
      if (i < n) return;
      for (const c of tier.costs) {
        const e = map.get(c.item);
        if (!e) continue;
        e.need += c.qty;
        if (i === n) e.nextNeed += c.qty;
        e.usedIn.push({ track: track.name, label: tier.label, qty: c.qty, next: i === n });
      }
    });
  }
  return [...map.values()].map((e) => ({
    ...e,
    missing: Math.max(0, e.need - e.have),
    missingNext: Math.max(0, e.nextNeed - e.have),
    surplus: Math.max(0, e.have - e.need),
  }));
}

export function summary(data, state) {
  const tracks = trackStatus(data, state);
  const needs = itemNeeds(data, state);
  const totalTiers = tracks.reduce((a, t) => a + t.tiers.length, 0);
  const doneTiers = tracks.reduce((a, t) => a + t.done, 0);
  const need = needs.reduce((a, e) => a + e.need, 0);
  const covered = needs.reduce((a, e) => a + Math.min(e.have, e.need), 0);
  const cashNeed = tracks.reduce((a, t) => a + t.tiers.filter((x) => x.status !== 'done').reduce((b, x) => b + (x.cash || 0), 0), 0);
  return {
    tracks, needs, totalTiers, doneTiers,
    tierPct: totalTiers ? doneTiers / totalTiers : 0,
    materialPct: need ? covered / need : 1,
    cashNeed,
    ready: tracks.flatMap((t) => t.tiers.filter((x) => x.status === 'ready').map((x) => ({ track: t, tier: x }))),
    safeToSell: needs.filter((e) => e.surplus > 0 && e.kind !== 'gear'),
  };
}

/** Level-gated unlocks split into reached / upcoming for a DMZ level. */
export function levelUnlocks(data, level) {
  const rows = [];
  for (const u of data.levelUnlocks || []) u.levels.forEach((lv, i) => rows.push({
    level: lv, reward: u.levels.length > 1 ? `${u.reward} (${i + 1}/${u.levels.length})` : u.reward, reached: (level || 0) >= lv,
  }));
  return rows.sort((a, b) => a.level - b.level);
}

/**
 * Apply a reviewed scan to state. `picks` = [{id, count}] the user accepted.
 * mode 'set' replaces counts, 'add' adds (for a second stash page).
 * Returns the new state with an undo entry in history.
 */
export function applyScan(state, { picks, cash, level, mode = 'set', source = 'scan', zeroIds = [], stash = null }) {
  const next = structuredClone(state);
  next.inventory ||= {};
  const changes = [];
  for (const p of picks) {
    if (p.count == null || Number.isNaN(p.count)) continue;
    const before = next.inventory[p.id] || 0;
    const how = p.mode || mode;                      // 'max': a partial Stash read can only raise a count
    const after = Math.max(0, how === 'add' ? before + p.count : how === 'max' ? Math.max(before, p.count) : p.count);
    if (after !== before) { changes.push({ id: p.id, before, after }); next.inventory[p.id] = after; }
  }
  // After a complete Stash read, anything not seen is gone.
  for (const id of zeroIds) if (next.inventory[id]) { changes.push({ id, before: next.inventory[id], after: 0 }); next.inventory[id] = 0; }
  if (stash) next.stash = stash;
  const prev = { cash: state.cash ?? null, dmzLevel: state.dmzLevel ?? null };
  if (cash != null) next.cash = cash;
  if (level != null) next.dmzLevel = level;
  next.lastSync = Date.now();
  next.history = [{ ts: next.lastSync, source, mode, changes, prev, cash: cash ?? null, level: level ?? null }, ...(state.history || [])].slice(0, 50);
  return next;
}

export function undoScan(state, index) {
  const entry = state.history?.[index];
  if (!entry) return state;
  const next = structuredClone(state);
  for (const c of entry.changes) next.inventory[c.id] = c.before;
  if (entry.cash != null) next.cash = entry.prev.cash;
  if (entry.level != null) next.dmzLevel = entry.prev.dmzLevel;
  next.history.splice(index, 1);
  return next;
}

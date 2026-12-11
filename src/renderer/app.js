import { summary, bankCap, levelUnlocks, applyScan, undoScan, fmtCash } from './calc.js';

const api = window.api;
let data, state, hotkeyOk = true, displays = [], watch = null;
let view = 'dashboard';
let pending = null;            // scan result awaiting review
let unknownIcons = [];         // icons the last scan could not name
let stashRead = null;          // progress of the current Stash read
let busy = false;
const filters = { q: '', kind: 'fob', only: 'all' };

// ---------- tiny DOM helper ----------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') Object.assign(el.style, v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : String(kid));
  return el;
}
const itemById = (id) => data.items.find((i) => i.id === id);
const ago = (ts) => {
  if (!ts) return 'never';
  const m = Math.round((Date.now() - ts) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : new Date(ts).toLocaleDateString();
};
let toastTimer;
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 5000);
}

async function commit(next, { rerender = true } = {}) {
  state = next;
  const r = await api.saveState(state);
  if (r && 'hotkeyOk' in r) hotkeyOk = r.hotkeyOk;
  if (rerender) render();
}
const patch = (p) => commit({ ...state, ...p });

// ---------- actions ----------
function setTier(trackId, count) { patch({ completed: { ...state.completed, [trackId]: count } }); }

// "Build" spends the materials and cash, like printing the upgrade in game.
function buildTier(track, tier) {
  const inventory = { ...state.inventory };
  for (const c of tier.costs) inventory[c.item] = Math.max(0, (inventory[c.item] || 0) - c.qty);
  patch({ inventory, cash: state.cash == null ? null : Math.max(0, state.cash - (tier.cash || 0)), completed: { ...state.completed, [track.id]: tier.index + 1 } });
  toast(`${track.name} ${tier.label} built. Materials deducted.`);
}
function setCount(id, n) { patch({ inventory: { ...state.inventory, [id]: Math.max(0, Math.floor(Number(n) || 0)) } }); }

async function clipboardImage() {
  try {
    for (const item of await navigator.clipboard.read()) {
      const type = item.types.find((t) => t.startsWith('image/'));
      if (type) return await item.getType(type);
    }
  } catch { /* empty or unreadable clipboard */ }
  return null;
}

/** kind: 'capture' | 'file' (picker) | 'clipboard' | 'blob' (arg = File/Blob) */
async function runScan(kind, arg) {
  if (busy) return;
  let r;
  if (kind === 'capture') r = await api.scanCapture();
  else if (kind === 'file') r = await api.scanFile();
  else {
    const blob = kind === 'clipboard' ? await clipboardImage() : arg;
    if (!blob) { toast('No image on the clipboard. Take a screenshot first (Win+Shift+S), then paste.'); return; }
    r = await api.scanBytes(new Uint8Array(await blob.arrayBuffer()), blob.name || 'Clipboard');
  }
  if (r?.canceled) return;
  receiveScan({ ...r, trigger: 'manual' });
}

function receiveScan(r) {
  if (r.error) { toast(r.error); if (r.trigger === 'hotkey') api.notify('DMZ FOB Tracker', r.error); return; }
  const extra = {};
  if (r.kind === 'tiles') {
    // Tile scans arrive as finished picks; give them the shape the text scans have.
    r.items = r.picks.map((p) => ({ id: p.id, count: p.count, need: null, occurrences: p.stacks, mode: p.mode, from: p.from }));
    unknownIcons = r.unknown; stashRead = r.stash;
    extra.zeroIds = r.stash?.zeroIds || []; extra.stash = r.stash?.header || null;
  }
  const counted = r.items.filter((i) => i.count != null);
  const background = r.trigger !== 'manual';
  if (background && state.settings.autoApply && (counted.length || r.kind === 'tiles')) {
    const before = state;
    const next = applyScan(state, { picks: counted, cash: r.cash, level: r.level, source: r.trigger, ...extra });
    const n = next.history[0].changes.length;
    if (r.trigger === 'watch' && !n && next.cash === before.cash) { if (view === 'sync') render(); return; } // nothing new on screen
    commit(next);
    api.notify('DMZ FOB Tracker', `Read ${counted.length} items, ${n} changed.`);
    return;
  }
  if (!r.items.length && r.cash == null && r.level == null && !(r.unknown || []).length) {
    const msg = 'No DMZ items found in that image. Open your Stash or a FOB upgrade screen and scan again.';
    toast(msg); if (r.trigger === 'hotkey') api.notify('DMZ FOB Tracker', msg);
    pending = { ...r, picks: [] }; view = 'sync'; render();
    return;
  }
  pending = {
    ...r, mode: 'set',
    picks: r.items.map((i) => ({ id: i.id, count: i.count, use: i.count != null, need: i.need, occurrences: i.occurrences, mode: i.mode, from: i.from })),
    extra,
    useCash: r.cash != null, cashValue: r.cash ?? r.cashCandidates[0] ?? null,
    useLevel: r.level != null,
  };
  view = 'sync';
  render();
  if (background) api.notify('DMZ FOB Tracker', `Found ${r.items.length} items. Review them in the tracker.`);
}

function applyPending() {
  const p = pending;
  const next = applyScan(state, {
    picks: p.picks.filter((x) => x.use && x.count != null),
    cash: p.useCash ? p.cashValue : null, level: p.useLevel ? p.level : null, mode: p.mode, source: p.source, ...(p.extra || {}),
  });
  pending = null;
  const n = next.history[0].changes.length;
  commit(next);
  toast(n ? `${n} item count${n === 1 ? '' : 's'} updated.` : 'Counts already matched. Nothing changed.');
}

// ---------- views ----------
function statTile(label, value, sub) { return h('div', { class: 'panel stat' }, h('h2', {}, label), h('div', { class: 'value' }, value), sub); }
const bar = (pct, cls = '') => h('div', { class: 'bar ' + cls }, h('i', { style: { width: Math.round(pct * 100) + '%' } }));
function costChips(tier) {
  return h('div', { class: 'chips' },
    tier.cash ? h('span', { class: 'chip ' + (state.cash == null ? '' : tier.cashShort ? 'short' : 'ok') }, 'Cash ', h('b', {}, fmtCash(tier.cash))) : null,
    tier.costs.map((c) => { const it = itemById(c.item); return h('span', { class: `chip ${it.rarity} ${c.short ? 'short' : 'ok'}`, title: `${it.rarity} ${it.kind}` }, it.name, ' ', h('b', {}, `${Math.min(c.have, 9999)}/${c.qty}`)); }));
}

function dashboard(s) {
  const cap = bankCap(data, state);
  const farm = s.needs.filter((n) => n.missingNext > 0).sort((a, b) => b.missingNext - a.missingNext);
  const unlocks = levelUnlocks(data, state.dmzLevel);
  const upcoming = unlocks.filter((u) => !u.reached).slice(0, 5);
  const overCap = state.cash != null && cap && state.cash >= cap;
  return [
    h('div', { class: 'head' }, h('h1', {}, 'Dashboard'), h('span', { class: 'muted' }, 'Last sync: ', ago(state.lastSync))),
    h('div', { class: 'grid cols-4' },
      statTile('DMZ level', h('input', { id: 'dmz-level', type: 'number', min: 1, max: 999, value: state.dmzLevel ?? '', placeholder: '—', 'aria-label': 'DMZ level', onchange: (e) => patch({ dmzLevel: e.target.value === '' ? null : Number(e.target.value) }) }),
        h('span', { class: 'muted small' }, upcoming[0] ? `Next unlock at ${upcoming[0].level}` : 'All level unlocks reached')),
      statTile('Cash', h('input', { id: 'cash', type: 'number', min: 0, step: 1000, value: state.cash ?? '', placeholder: '—', 'aria-label': 'Cash', onchange: (e) => patch({ cash: e.target.value === '' ? null : Number(e.target.value) }) }),
        h('span', { class: 'small ' + (overCap ? 'warn' : 'muted') }, `Bank cap ${fmtCash(cap)}${overCap ? ' reached' : ''} · ${fmtCash(s.cashNeed)} still to spend`)),
      state.stash?.items ? statTile('Stash', h('span', { class: 'num' }, `${state.stash.items[0]} / ${state.stash.items[1]}`), h('span', { class: 'small ' + (state.stash.items[1] - state.stash.items[0] <= 5 ? 'warn' : 'muted') }, `item slots used` + (state.stash.weapons ? ` · weapons ${state.stash.weapons[0]} / ${state.stash.weapons[1]}` : ''))) : null,
      statTile('FOB upgrades', h('span', { class: 'num' }, `${s.doneTiers} / ${s.totalTiers}`), bar(s.tierPct)),
      statTile('Materials in hand', h('span', { class: 'num' }, Math.round(s.materialPct * 100) + '%'), [bar(s.materialPct, 'good'), h('span', { class: 'muted small' }, 'of everything the remaining upgrades cost')])),
    h('div', { class: 'grid cols-2' },
      h('div', { class: 'panel' }, h('h2', {}, `Ready to build (${s.ready.length})`),
        s.ready.length ? h('div', { class: 'list' }, s.ready.map(({ track, tier }) => h('div', { class: 'item' },
          h('div', { class: 'grow' }, h('h3', {}, `${track.name} ${tier.label}`), h('div', { class: 'muted small' }, tier.effect), costChips(tier)),
          h('button', { class: 'btn primary', onclick: () => buildTier(track, tier) }, 'Mark built'))))
          : h('div', { class: 'muted' }, 'Nothing is fully covered yet. The list on the right shows what to bring home.')),
      h('div', { class: 'panel' }, h('h2', {}, 'Bring home next'),
        farm.length ? h('div', { class: 'list' }, farm.slice(0, 10).map((n) => h('div', { class: 'item' },
          h('span', { class: 'dot ' + n.rarity }), h('div', { class: 'grow' }, n.name, h('div', { class: 'muted small' }, n.usedIn.filter((u) => u.next).map((u) => `${u.track} ${u.label}`).join(', '))),
          h('span', { class: 'num bad' }, `${n.missingNext} short`), h('span', { class: 'num muted small' }, `have ${n.have}`))))
          : h('div', { class: 'muted' }, 'You hold everything the next tier of every track needs.'))),
    h('div', { class: 'panel' }, h('h2', {}, 'Tracks'),
      h('div', { class: 'list' }, s.tracks.map((t) => h('div', { class: 'item' },
        h('div', { style: { width: '170px' } }, h('h3', {}, t.name), h('span', { class: 'muted small' }, t.requires)),
        h('div', { class: 'grow' }, pips(t)),
        h('span', { class: 'num muted' }, `${t.done}/${t.tiers.length}`))))),
    h('div', { class: 'grid cols-2' },
      h('div', { class: 'panel' }, h('h2', {}, 'Safe to sell'),
        s.safeToSell.length ? h('div', { class: 'chips' }, s.safeToSell.map((n) => h('span', { class: 'chip ' + n.rarity }, n.name, ' ', h('b', {}, '+' + n.surplus))))
          : h('div', { class: 'muted' }, 'No surplus. Everything you hold is still needed for an upgrade.')),
      h('div', { class: 'panel' }, h('h2', {}, 'Level unlocks'),
        state.dmzLevel == null ? h('div', { class: 'muted' }, 'Enter your DMZ level above to see what is coming.') : null,
        h('div', { class: 'list' }, (state.dmzLevel == null ? unlocks.slice(0, 5) : upcoming).map((u) => h('div', { class: 'item' }, h('span', { class: 'pill' }, 'Lvl ' + u.level), h('span', { class: 'grow' }, u.reward)))))),
  ];
}

function pips(t) {
  return h('div', { class: 'pips' }, t.tiers.map((tier) => h('button', {
    class: 'pip ' + (tier.status === 'done' ? 'done' : tier.status === 'ready' ? 'ready' : ''),
    title: `${t.name} ${tier.label}: ${tier.effect}. Click to mark ${tier.status === 'done' ? 'not built' : 'built up to here'}.`,
    'aria-pressed': String(tier.status === 'done'),
    onclick: () => setTier(t.id, tier.status === 'done' ? tier.index : tier.index + 1),
  }, tier.label)));
}

function upgrades(s) {
  const label = { done: 'Built', ready: 'Ready', next: 'Next', locked: 'Later' };
  return [
    h('div', { class: 'head' }, h('h1', {}, 'FOB upgrades'), h('span', { class: 'muted' }, `${s.doneTiers} of ${s.totalTiers} built`)),
    h('div', { class: 'grid cols-2' }, s.tracks.map((t) => h('div', { class: 'panel' },
      h('div', { class: 'row', style: { justifyContent: 'space-between' } }, h('h3', {}, t.name), h('span', { class: 'muted small' }, t.requires)),
      bar(t.done / t.tiers.length),
      h('div', {}, t.tiers.map((tier) => h('div', { class: 'tier ' + tier.status },
        h('span', { class: 'label' }, tier.label),
        h('div', {}, tier.effect, costChips(tier)),
        h('div', { class: 'row' }, h('span', { class: 'pill ' + tier.status }, label[tier.status]),
          tier.status === 'ready' ? h('button', { class: 'btn tiny primary', onclick: () => buildTier(t, tier) }, 'Mark built') : null,
          h('input', { type: 'checkbox', checked: tier.status === 'done', 'aria-label': `${t.name} ${tier.label} built`, title: 'Built in game (does not spend materials)', onchange: (e) => setTier(t.id, e.target.checked ? tier.index + 1 : tier.index) }))))))))
  ];
}

function inventory(s) {
  const order = data.rarities;
  let rows = [...s.needs].sort((a, b) => (a.kind < b.kind ? 1 : a.kind > b.kind ? -1 : 0) || order.indexOf(a.rarity) - order.indexOf(b.rarity) || a.name.localeCompare(b.name));
  const q = filters.q.trim().toLowerCase();
  if (q) rows = rows.filter((r) => r.name.toLowerCase().includes(q));
  if (filters.kind === 'fob') rows = rows.filter((r) => r.kind !== 'gear' || r.need > 0);
  else if (filters.kind !== 'all') rows = rows.filter((r) => r.kind === filters.kind);
  if (filters.only === 'missing') rows = rows.filter((r) => r.missing > 0);
  if (filters.only === 'surplus') rows = rows.filter((r) => r.surplus > 0);
  if (filters.only === 'held') rows = rows.filter((r) => r.have > 0);
  const sel = (id, key, opts) => h('select', { id, onchange: (e) => { filters[key] = e.target.value; render(); } }, opts.map(([v, l]) => h('option', { value: v, selected: filters[key] === v }, l)));
  return [
    h('div', { class: 'head' }, h('h1', {}, 'Inventory'),
      h('div', { class: 'row' },
        h('input', { id: 'inv-search', type: 'search', placeholder: 'Search items', value: filters.q, 'aria-label': 'Search items', oninput: (e) => { filters.q = e.target.value; render(); } }),
        sel('inv-kind', 'kind', [['fob', 'FOB materials'], ['ingredient', 'Ingredients'], ['valuable', 'Valuables'], ['gear', 'Gear and consumables'], ['all', 'Everything']]),
        sel('inv-only', 'only', [['all', 'Everything'], ['missing', 'Still missing'], ['held', 'In stash'], ['surplus', 'Surplus']]))),
    h('div', { class: 'panel table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Item'), h('th', {}, 'Type'), h('th', { class: 'r' }, 'Have'), h('th', { class: 'r' }, 'Still needed'), h('th', { class: 'r' }, 'Missing'), h('th', {}, 'Used in'))),
      h('tbody', {}, rows.map((r) => h('tr', {},
        h('td', {}, h('span', { class: 'row', style: { flexWrap: 'nowrap' } }, h('span', { class: 'dot ' + r.rarity, title: r.rarity }), r.name)),
        h('td', { class: 'muted' }, r.category || r.kind),
        h('td', { class: 'r' }, h('span', { class: 'stepper' },
          h('button', { class: 'btn tiny', 'aria-label': `One fewer ${r.name}`, onclick: () => setCount(r.id, r.have - 1) }, '−'),
          h('input', { id: 'have-' + r.id, type: 'number', min: 0, value: r.have, 'aria-label': `${r.name} count`, onchange: (e) => setCount(r.id, e.target.value) }),
          h('button', { class: 'btn tiny', 'aria-label': `One more ${r.name}`, onclick: () => setCount(r.id, r.have + 1) }, '+'))),
        h('td', { class: 'r num' }, r.need || h('span', { class: 'muted' }, '0')),
        h('td', { class: 'r num' }, r.missing ? h('span', { class: 'bad' }, r.missing) : r.surplus ? h('span', { class: 'good' }, '+' + r.surplus) : h('span', { class: 'good' }, r.need ? 'covered' : '—')),
        h('td', { class: 'muted small' }, r.usedIn.map((u) => `${u.track} ${u.label} ×${u.qty}`).join(' · ') || (r.kind === 'gear' ? '' : 'No remaining upgrade')))),
        rows.length ? null : h('tr', {}, h('td', { colSpan: 6, class: 'muted' }, 'No items match these filters.'))))),
  ];
}

function review() {
  const p = pending;
  const any = p.picks.length || p.cashCandidates?.length || p.level != null;
  return h('div', { class: 'panel' },
    h('div', { class: 'row', style: { justifyContent: 'space-between' } }, h('h2', {}, `Review scan: ${p.source}`), h('button', { class: 'btn', onclick: () => { pending = null; render(); } }, 'Discard')),
    h('div', { class: 'grid cols-2' },
      h('div', {}, h('img', { class: 'preview', src: p.preview, alt: 'Scanned screenshot' }),
        h('details', {}, h('summary', { class: 'muted small' }, 'Text the scanner read'), h('pre', {}, p.text || '(nothing)'))),
      !any ? h('div', { class: 'note' }, (p.unknown || []).length ? 'Item tiles were found but none of their icons are known yet. Name them under “Icons to name” below.' : 'No item tiles or item names were found in this image. Open your Stash or a list at the 3D Printer and scan again.') :
      h('div', { class: 'list' },
        p.picks.length ? h('div', { class: 'table-wrap' }, h('table', {},
          h('thead', {}, h('tr', {}, h('th', {}, ''), h('th', {}, 'Item'), h('th', { class: 'r' }, 'Now'), h('th', { class: 'r' }, 'Scanned'))),
          h('tbody', {}, p.picks.map((x, i) => { const it = itemById(x.id); const cur = state.inventory[x.id] || 0; return h('tr', {},
            h('td', {}, h('input', { id: 'pick-' + i, type: 'checkbox', checked: x.use, 'aria-label': `Apply ${it.name}`, onchange: (e) => { x.use = e.target.checked; } })),
            h('td', {}, h('span', { class: 'dot ' + it.rarity }), ' ', it.name, x.count == null ? h('div', { class: 'warn small' }, 'Count not readable. Type it in.') : x.from === 'list' ? h('div', { class: 'muted small' }, 'Total shown in the list') : x.occurrences > 1 && x.need == null ? h('div', { class: 'muted small' }, `${x.occurrences} stacks added together`) : null),
            h('td', { class: 'r num muted' }, cur),
            h('td', { class: 'r' }, h('input', { id: 'pickn-' + i, type: 'number', min: 0, value: x.count ?? '', 'aria-label': `${it.name} scanned count`, onchange: (e) => { x.count = e.target.value === '' ? null : Number(e.target.value); x.use = x.count != null; render(); } }))); })))) : null,
        p.cashCandidates?.length ? h('label', { class: 'check item' }, h('input', { id: 'use-cash', type: 'checkbox', checked: p.useCash, onchange: (e) => { p.useCash = e.target.checked; } }), 'Set cash to',
          p.cashCandidates.length > 1 ? h('select', { id: 'cash-pick', onchange: (e) => { p.cashValue = Number(e.target.value); } }, p.cashCandidates.map((c) => h('option', { value: c, selected: c === p.cashValue }, '$' + c.toLocaleString('en-US')))) : h('b', { class: 'num' }, '$' + p.cashValue.toLocaleString('en-US')),
          p.cashCandidates.length > 1 ? h('span', { class: 'muted small' }, 'Several amounts on screen. Pick your wallet.') : null) : null,
        p.level != null ? h('label', { class: 'check item' }, h('input', { id: 'use-level', type: 'checkbox', checked: p.useLevel, onchange: (e) => { p.useLevel = e.target.checked; } }), 'Set DMZ level to ', h('b', {}, p.level)) : null,
        p.kind === 'tiles' ? h('div', { class: 'row item' }, h('button', { id: 'apply-scan', class: 'btn primary', onclick: applyPending }, 'Apply to inventory')) :
        h('div', { class: 'row item' },
          h('select', { id: 'scan-mode', 'aria-label': 'How to apply', onchange: (e) => { p.mode = e.target.value; } },
            h('option', { value: 'set', selected: p.mode === 'set' }, 'Replace counts with scanned values'),
            h('option', { value: 'add', selected: p.mode === 'add' }, 'Add to current counts (next stash page)')),
          h('button', { id: 'apply-scan', class: 'btn primary', onclick: applyPending }, 'Apply to inventory')))));
}

function sync() {
  const st = state.settings;
  const set = (p) => commit({ ...state, settings: { ...st, ...p } });
  const drop = h('div', { class: 'drop', ondragover: (e) => { e.preventDefault(); drop.classList.add('over'); }, ondragleave: () => drop.classList.remove('over'),
    ondrop: (e) => { e.preventDefault(); drop.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) runScan('blob', f); } },
    'Drop a screenshot here, or press Ctrl+V to paste one');
  return [
    h('div', { class: 'head' }, h('h1', {}, 'Sync'), h('span', { class: 'muted' }, 'Last sync: ', ago(state.lastSync))),
    pending ? review() : null,
    watchPanel(),
    teachPanel(),
    h('div', { class: 'grid cols-2' },
      h('div', { class: 'panel' }, h('h2', {}, 'Read from the game'),
        h('p', { class: 'muted', style: { margin: 0, maxWidth: '65ch' } }, 'Open a list at the 3D Printer (each row shows the total you own) or scroll slowly through your Stash. The tracker reads the item tiles off the screen by itself; the hotkey forces a read. It never touches game memory or files.'),
        h('div', { class: 'row' },
          h('button', { class: 'btn primary', disabled: busy, onclick: () => runScan('capture') }, 'Capture game now'),
          h('button', { class: 'btn', disabled: busy, onclick: () => runScan('clipboard') }, 'Paste screenshot'),
          h('button', { class: 'btn', disabled: busy, onclick: () => runScan('file') }, 'Open screenshot file')),
        drop,
        h('div', { class: 'note small' }, 'Fullscreen is read through the whole monitor. If Windows returns a black frame for exclusive fullscreen, switch the game to Fullscreen Borderless.')),
      h('div', { class: 'panel' }, h('h2', {}, 'Automation'),
        h('label', { class: 'field' }, 'Scan hotkey (works while the game has focus)',
          h('input', { id: 'set-hotkey', type: 'text', value: st.hotkey, onchange: (e) => set({ hotkey: e.target.value.trim() }) })),
        hotkeyOk ? null : h('div', { class: 'bad small' }, 'That hotkey could not be registered. Another app may own it. Try a different combination, e.g. Control+Alt+F10.'),
        h('label', { class: 'check' }, h('input', { id: 'set-watch', type: 'checkbox', checked: st.autoWatch, onchange: (e) => set({ autoWatch: e.target.checked }) }), 'Auto-scan: look at the game screen every',
          h('input', { id: 'set-watch-sec', type: 'number', min: 2, max: 120, value: st.autoWatchSeconds, onchange: (e) => set({ autoWatchSeconds: Math.max(2, Number(e.target.value) || 4) }) }), 'seconds'),
        h('label', { class: 'check' }, h('input', { id: 'set-autoapply', type: 'checkbox', checked: st.autoApply, onchange: (e) => set({ autoApply: e.target.checked }) }), 'Apply scans straight to inventory without review (each can be undone below)'),
        h('div', { class: 'muted small' }, 'Auto-scan captures the game monitor on every tick, whatever window has focus, and reads a capture when the screen has changed. Captures of this tracker are ignored.'),
        displays.length > 1 ? h('label', { class: 'field' }, 'Monitor the game runs on',
          h('select', { id: 'set-display', onchange: (e) => set({ display: e.target.value }) }, h('option', { value: 'primary', selected: st.display === 'primary' }, 'Primary monitor'), displays.map((d) => h('option', { value: d.id, selected: st.display === d.id }, d.label)))) : null,
        h('label', { class: 'field' }, 'Game window title (only used by the Capture game now button)',
          h('input', { id: 'set-window', type: 'text', value: st.windowMatch, onchange: (e) => set({ windowMatch: e.target.value }) })))),
    h('div', { class: 'grid cols-2' },
      h('div', { class: 'panel' }, h('h2', {}, 'Scan history'),
        state.history?.length ? h('div', { class: 'list' }, state.history.slice(0, 12).map((e, i) => h('div', { class: 'item' },
          h('div', { class: 'grow' }, `${e.changes.length} change${e.changes.length === 1 ? '' : 's'} from ${e.source}`,
            h('div', { class: 'muted small' }, new Date(e.ts).toLocaleString(), e.changes.length ? ' · ' + e.changes.slice(0, 4).map((c) => `${itemById(c.id)?.name ?? c.id} ${c.before}→${c.after}`).join(', ') + (e.changes.length > 4 ? '…' : '') : '')),
          h('button', { class: 'btn tiny', onclick: () => commit(undoScan(state, i)) }, 'Undo'))))
          : h('div', { class: 'muted' }, 'No scans applied yet.')),
      h('div', { class: 'panel' }, h('h2', {}, 'Backup and data'),
        h('div', { class: 'row' },
          h('button', { class: 'btn', onclick: async () => { if (await api.exportState()) toast('Backup saved.'); } }, 'Export backup'),
          h('button', { class: 'btn', onclick: async () => { try { const s = await api.importState(); if (s) { state = s; render(); toast('Backup restored.'); } } catch (e) { toast('Import failed: ' + e.message); } } }, 'Import backup'),
          h('button', { class: 'btn', onclick: () => api.openDataFolder() }, 'Edit upgrade costs')),
        h('div', { class: 'muted small', style: { maxWidth: '65ch' } }, data.custom ? 'Using your edited gamedata.json. ' : '', 'Upgrade costs are community-sourced and can change with patches. “Edit upgrade costs” opens a gamedata.json you can correct; restart the app to load it.'))),
  ];
}

function watchText() {
  const w = watch;
  if (!state.settings.autoWatch) return ['muted', 'Auto-scan is off.'];
  if (!w) return ['muted', 'Auto-scan is on. First capture in a moment.'];
  const at = new Date(w.ts).toLocaleTimeString();
  const n = `capture #${w.captures} at ${at}`;
  return ({
    black: ['bad', `Capture at ${at} came back black. Set the game to Fullscreen Borderless in its display settings.`],
    captured: ['good', `Auto-scan running: ${n}.` + (w.items != null ? ` Last read found ${w.items} item${w.items === 1 ? '' : 's'}.` : '')],
    read: [w.counted ? 'good' : 'warn', `Auto-scan running: ${n}. Read ${w.items} item${w.items === 1 ? '' : 's'}` + (w.unknownIcons ? `, ${w.unknownIcons} icon${w.unknownIcons === 1 ? '' : 's'} to name.` : '.')],
    'no-tiles': ['muted', `Auto-scan running: ${n}. No item tiles on screen right now.`],
    self: ['muted', `Auto-scan running: ${n}. It is looking at this tracker window; switch to the game.`],
    error: ['bad', `Auto-scan error at ${at}: ${w.error}`],
  })[w.outcome] || ['muted', n];
}
function watchPanel() {
  const [cls, text] = watchText();
  return h('div', { class: 'panel' }, h('h2', {}, 'Auto-scan: latest capture'),
    h('div', { id: 'watch-line', class: cls }, text),
    stashLine(),
    h('img', { id: 'watch-img', class: 'preview', alt: 'Latest automatic capture of the game screen', src: watch?.preview || '', hidden: !watch?.preview }),
    h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: async () => { const r = await api.lastWatch(); if (!r) { toast('Nothing has been read yet.'); return; } pending = { ...r, mode: 'set', picks: r.items.map((i) => ({ id: i.id, count: i.count, use: i.count != null, need: i.need, occurrences: i.occurrences })), useCash: r.cash != null, cashValue: r.cash ?? r.cashCandidates[0] ?? null, useLevel: r.level != null }; render(); document.getElementById('view').scrollTop = 0; } }, 'Show what it read'),
      h('button', { class: 'btn', onclick: () => api.openLog() }, 'Open auto-scan log')));
}
// Called on every tick: patch the status in place so typing is never interrupted.
function updateWatchDom() {
  const [cls, text] = watchText();
  const rail = document.getElementById('watch-rail');
  rail.className = 'small ' + cls; rail.textContent = text;
  const line = document.getElementById('watch-line');
  if (line) { line.className = cls; line.textContent = text; }
  const img = document.getElementById('watch-img');
  if (img && watch?.preview) { img.src = watch.preview; img.hidden = false; }
}

function stashLine() {
  const s = stashRead;
  if (!s) return null;
  const total = s.expected != null ? ` of ${s.expected}` : '';
  const msg = s.complete
    ? (s.unknown ? `Whole Stash read (${s.tiles} stacks). ${s.unknown} stack${s.unknown === 1 ? ' has' : 's have'} an icon that needs naming, so nothing was zeroed.` : `Whole Stash read: ${s.tiles} stacks. Counts are exact.`)
    : `Stash read so far: ${s.tiles}${total} stacks. Scroll slowly through the rest; until every stack is seen, counts are only raised, never lowered.`;
  return h('div', { class: 'row small' }, h('span', { id: 'stash-line', class: s.complete && !s.unknown ? 'good' : 'warn' }, msg),
    h('button', { class: 'btn tiny', onclick: async () => { await api.resetStashRead(); stashRead = null; render(); } }, 'Start over'));
}
function teachPanel() {
  if (!unknownIcons.length) return null;
  const order = data.rarities;
  return h('div', { class: 'panel' }, h('h2', {}, `Icons to name (${unknownIcons.length})`),
    h('div', { class: 'muted small', style: { maxWidth: '75ch' } }, 'The scanner found these tiles but does not know the item yet. Pick the item once and it is recognised from then on. Icons are also learned automatically whenever they appear in a 3D Printer or vendor list, where the name is written next to them.'),
    h('div', { class: 'list' }, unknownIcons.map((u, i) => {
      const same = data.items.filter((it) => it.rarity === u.rarity), rest = data.items.filter((it) => it.rarity !== u.rarity);
      const opt = (it) => h('option', { value: it.id }, `${it.name} (${it.category})`);
      const sel = h('select', { id: 'teach-' + i, 'aria-label': 'Item for this icon' }, h('option', { value: '' }, 'Choose item…'),
        h('optgroup', { label: `Same colour (${u.rarity})` }, same.sort((a, b) => a.name.localeCompare(b.name)).map(opt)),
        h('optgroup', { label: 'Everything else' }, rest.sort((a, b) => order.indexOf(a.rarity) - order.indexOf(b.rarity) || a.name.localeCompare(b.name)).map(opt)));
      return h('div', { class: 'item' }, h('img', { class: 'icon-crop ' + u.rarity, src: u.crop, alt: 'Unrecognised icon' }),
        h('span', { class: 'muted small', style: { width: '120px' } }, `${u.n} stack${u.n === 1 ? '' : 's'}, ${u.count} total`), h('span', { class: 'grow' }, sel),
        h('button', { class: 'btn', onclick: async () => {
          if (!sel.value) { toast('Choose which item this icon is first.'); return; }
          await api.teachIcon({ fp: u.fp, rarity: u.rarity, id: sel.value });
          unknownIcons = unknownIcons.filter((q) => q !== u); stashRead = null; render();
          toast(`Learned ${itemById(sel.value).name}. It is counted from the next scan.`);
        } }, 'Save'));
    })));
}

// ---------- shell ----------
const NAV = [['dashboard', 'Dashboard'], ['upgrades', 'FOB upgrades'], ['inventory', 'Inventory'], ['sync', 'Sync']];
function render() {
  const s = summary(data, state);
  const active = document.activeElement;
  const keep = active?.id && document.getElementById('view').contains(active) ? { id: active.id, pos: active.type === 'search' ? active.selectionStart : null } : null;
  const scroll = document.getElementById('view').scrollTop;
  document.getElementById('nav').replaceChildren(...NAV.map(([id, label]) => h('button', { 'aria-current': view === id ? 'page' : null, onclick: () => { view = id; render(); document.getElementById('view').scrollTop = 0; } },
    label, id === 'upgrades' && s.ready.length ? h('span', { class: 'badge', title: 'Ready to build' }, s.ready.length) : id === 'sync' && pending ? h('span', { class: 'badge' }, '1') : null)));
  document.getElementById('view').replaceChildren(...({ dashboard, upgrades, inventory, sync })[view](s).filter(Boolean));
  document.getElementById('view').scrollTop = scroll;
  if (keep) { const el = document.getElementById(keep.id); if (el) { el.focus(); if (keep.pos != null) el.setSelectionRange(keep.pos, keep.pos); } }
  const btn = document.getElementById('scan-btn');
  btn.disabled = busy; btn.textContent = busy ? 'Reading screen…' : 'Scan game now';
  updateWatchDom();
  document.getElementById('scan-state').textContent = `Hotkey: ${state.settings.hotkey || 'none'}${hotkeyOk ? '' : ' (not registered)'}${state.settings.autoWatch ? ' · auto-scan on' : ''}`;
}

document.getElementById('scan-btn').addEventListener('click', () => runScan('capture'));
window.addEventListener('paste', (e) => { const it = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/')); if (it) { e.preventDefault(); runScan('blob', it.getAsFile()); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

api.onScanResult(receiveScan);
api.onWatchStatus((w) => { watch = w; updateWatchDom(); });
api.onScanStatus((s) => { busy = s.busy; render(); });
const init = await api.init();
({ data, state } = init);
hotkeyOk = init.hotkeyOk;
displays = init.displays || [];
render();

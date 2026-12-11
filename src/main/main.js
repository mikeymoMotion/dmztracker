'use strict';
const { app, BrowserWindow, ipcMain, globalShortcut, desktopCapturer, screen, dialog, nativeImage, Notification, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const ocr = require('./ocr');
const { parseScan } = require('../shared/parse');
const scanner = require('../shared/scanner');
const vision = require('../shared/vision');
const stash = require('../shared/stash');
const DIGITS = require('../shared/digits.json').digits;
const BUNDLED_ICONS = require('../shared/icons.json').icons;

const DEFAULT_SETTINGS = {
  hotkey: 'Control+Shift+F9',
  windowMatch: 'call of duty|modern warfare',
  autoWatch: true,
  autoWatchSeconds: 4,
  autoApply: true,
  display: 'primary',
  settingsVersion: 2,
};
const DEFAULT_STATE = { inventory: {}, completed: {}, cash: null, dmzLevel: null, lastSync: null, history: [], settings: DEFAULT_SETTINGS };

let win = null;
let state = null;
let watchTimer = null;
let lastScannedSig = null;
let watchBusy = false;
let watchCaptures = 0;
let lastWatch = null;       // last auto-watch look, for the Sync page diagnostics
let scanning = false;
let userIcons = null;       // icons learned on this PC (list rows) or taught by hand
let stashSession = stash.newSession();

const statePath = () => path.join(app.getPath('userData'), 'state.json');
const iconsPath = () => path.join(app.getPath('userData'), 'icons.json');
function loadIcons() {
  if (!userIcons) { try { userIcons = JSON.parse(fs.readFileSync(iconsPath(), 'utf8')).icons || []; } catch { userIcons = []; } }
  return userIcons;
}
/** Remember an icon. Returns true if it was new. */
function learnIcon({ id, rarity, fp }) {
  const all = [...loadIcons(), ...BUNDLED_ICONS];
  if (all.some((e) => e.id === id && vision.similarity(e.fp, fp) > 0.95)) return false;
  userIcons.push({ id, rarity, fp });
  fs.writeFileSync(iconsPath(), JSON.stringify({ icons: userIcons }));
  return true;
}
const userDataPath = () => path.join(app.getPath('userData'), 'gamedata.json');

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
    const settings = { ...DEFAULT_SETTINGS, ...(s.settings || {}) };
    // v2 made hands-free scanning the default; move earlier installs onto it once.
    if ((s.settings?.settingsVersion || 1) < 2) Object.assign(settings, { autoWatch: true, autoApply: true, autoWatchSeconds: 4, settingsVersion: 2 });
    return { ...DEFAULT_STATE, ...s, settings };
  } catch { return structuredClone(DEFAULT_STATE); }
}
function saveState() {
  const tmp = statePath() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1));
  fs.renameSync(tmp, statePath());
}
// A gamedata.json in the user data folder overrides the bundled one, so costs
// can be corrected after a game patch without rebuilding the app.
function loadGameData() {
  let data;
  try { data = { ...JSON.parse(fs.readFileSync(userDataPath(), 'utf8')), custom: true }; }
  catch { data = structuredClone(require('../shared/gamedata.json')); }
  // Gear rarity is not in the data file; take it from the colour bar of a known icon.
  for (const it of data.items) if (!it.rarity) it.rarity = [...BUNDLED_ICONS, ...loadIcons()].find((e) => e.id === it.id)?.rarity || 'common';
  return data;
}

// ---------- capture ----------
function targetDisplay() {
  const all = screen.getAllDisplays();
  return all.find((d) => String(d.id) === String(state.settings.display)) || screen.getPrimaryDisplay();
}
const pixelSize = (d) => ({ width: Math.round(d.size.width * d.scaleFactor), height: Math.round(d.size.height * d.scaleFactor) });

function isBlack(image) {
  if (!image || image.isEmpty()) return true;
  const b = image.resize({ width: 64, height: 36, quality: 'good' }).toBitmap();
  let sum = 0;
  for (let i = 0; i < b.length; i += 4) sum += b[i] + b[i + 1] + b[i + 2];
  return sum / (b.length / 4 * 3) < 4;
}

/** Title of the running game window, or null. Cheap: no thumbnails. */
async function findGame() {
  // Empty title filter = scan the monitor whether or not the game is detected.
  if (!String(state.settings.windowMatch || '').trim()) return { game: 'any window', names: [] };
  let re;
  try { re = new RegExp(state.settings.windowMatch, 'i'); } catch { re = /call of duty/i; }
  const windows = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } });
  const names = windows.map((w) => w.name).filter((n) => n && n !== 'DMZ FOB Tracker');
  return { game: names.find((n) => re.test(n)) || null, names };
}

// The whole monitor is captured through the desktop compositor, which is the
// path that still works when the game runs fullscreen. A window thumbnail of a
// fullscreen game usually comes back black.
async function captureScreen() {
  const d = targetDisplay();
  const screens = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: pixelSize(d) });
  const src = screens.find((s) => String(s.display_id) === String(d.id)) || screens[0];
  return src && !isBlack(src.thumbnail) ? { image: src.thumbnail, source: 'Game screen' } : null;
}
async function captureWindow() {
  let re;
  try { re = new RegExp(state.settings.windowMatch, 'i'); } catch { re = /call of duty/i; }
  const windows = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: pixelSize(targetDisplay()) });
  const game = windows.find((s) => re.test(s.name) && !isBlack(s.thumbnail));
  return game ? { image: game.thumbnail, source: game.name } : null;
}
/** preferWindow: used by the in-app button, where the screen would show the tracker itself. */
async function captureGame({ preferWindow = false } = {}) {
  const order = preferWindow ? [captureWindow, captureScreen] : [captureScreen, captureWindow];
  for (const fn of order) { const got = await fn().catch(() => null); if (got) return got; }
  return null;
}

// Light-on-dark game text reads better upscaled, greyscale and inverted.
function preprocess(image) {
  let img = image;
  const { width } = img.getSize();
  if (width < 2400) img = img.resize({ width: Math.min(3840, width * 2), quality: 'best' });
  const { width: w, height: h } = img.getSize();
  const buf = img.toBitmap();
  let sum = 0;
  for (let i = 0; i < buf.length; i += 4) {
    const g = (buf[i] * 0.114 + buf[i + 1] * 0.587 + buf[i + 2] * 0.299) | 0;
    buf[i] = buf[i + 1] = buf[i + 2] = g;
    sum += g;
  }
  if (sum / (buf.length / 4) < 128) for (let i = 0; i < buf.length; i += 4) buf[i] = buf[i + 1] = buf[i + 2] = 255 - buf[i];
  return { png: nativeImage.createFromBitmap(buf, { width: w, height: h }).toPNG(), scale: w / image.getSize().width };
}

function frameSignature(image) {
  const b = image.resize({ width: 32, height: 18, quality: 'good' }).toBitmap();
  const sig = new Uint8Array(b.length / 4);
  for (let i = 0; i < b.length; i += 4) sig[i / 4] = (b[i] + b[i + 1] + b[i + 2]) / 3;
  return sig;
}
// Same screen if under 4% of cells moved noticeably (tolerates animated menu backgrounds).
function sameFrame(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 24) diff++;
  return diff <= a.length * 0.04;
}

const jpegUrl = (image, width, q = 70) => 'data:image/jpeg;base64,' + image.resize({ width: Math.min(width, image.getSize().width) }).toJPEG(q).toString('base64');

async function ocrLine(img, rect, scale = 2) {
  const c = scanner.cropForOcr(img, rect);
  const png = nativeImage.createFromBitmap(c.data, { width: c.width, height: c.height }).resize({ width: c.width * scale, quality: 'best' }).toPNG();
  return ocr.recognizeLine(png);
}

/**
 * Read one capture. The Stash grid and the printer/vendor lists are read from
 * their item tiles; only if a manual scan shows no tiles at all does it fall
 * back to plain text reading.
 */
async function scanImage(image, source, { textFallback = true } = {}) {
  const { width, height } = image.getSize();
  const img = { data: image.toBitmap(), width, height, bgr: true };
  const data = loadGameData();
  const r = await scanner.analyze(img, { items: data.items, library: [...loadIcons(), ...BUNDLED_ICONS], digits: DIGITS, ocrLine });
  const base = { source, ts: Date.now(), preview: jpegUrl(image, 960) };
  if (!r.tiles) {
    if (!textFallback) return { ...base, kind: 'none', picks: [], unknown: [] };
    const { png } = preprocess(image);
    return { ...parseScan(await ocr.recognize(png), data.items), ...base, kind: 'text' };
  }
  let learnedNew = 0;
  for (const l of r.learned) if (learnIcon(l)) learnedNew++;

  const picks = new Map();          // id -> {id, count, sure, mode, from}
  let info = null;
  if (r.grid) {
    const m = stash.merge(stashSession, { rows: r.grid.rows, header: r.header });
    stashSession = m.session;
    const t = stash.totals(stashSession);
    info = { tiles: t.tiles, expected: t.expected, complete: t.complete, unknown: t.unknown, how: m.how, header: stashSession.header };
    // A fully read Stash is the truth; a partial one can only raise counts.
    for (const e of t.items) picks.set(e.id, { id: e.id, count: e.sure ? e.count : null, sure: e.sure, mode: t.complete ? 'set' : 'max', from: 'stash', stacks: e.stacks });
    if (t.complete && !t.unknown) info.zeroIds = data.items.map((i) => i.id).filter((id) => !picks.has(id));
  }
  // A list row shows the exact total owned, so it wins over a partial Stash read.
  for (const l of r.list) if (l.count != null || !picks.has(l.id)) picks.set(l.id, { id: l.id, count: l.count, sure: l.sure, mode: 'set', from: 'list' });

  const unknown = r.unknown.map((u) => ({
    fp: u.fp, rarity: u.rarity, n: u.n, count: u.count,
    crop: 'data:image/png;base64,' + image.crop({ x: u.box.x, y: u.box.y, width: Math.min(u.box.size, width - u.box.x), height: Math.min(u.box.size, height - u.box.y) }).toPNG().toString('base64'),
  }));
  return { ...base, kind: 'tiles', picks: [...picks.values()], unknown, stash: info, listRows: r.list.length, learnedNew, items: [], cash: null, cashCandidates: [], level: null, text: '' };
}

async function runScan(kind, getImage, opts) {
  if (scanning) return { error: 'A scan is already running.' };
  scanning = true;
  win?.webContents.send('scan-status', { busy: true, kind });
  try {
    const got = await getImage();
    if (!got) return { error: 'The screen came back black. Windows is blocking capture of this fullscreen mode; switch the game to Fullscreen Borderless in its display settings.' };
    return await scanImage(got.image, got.source, opts);
  } catch (e) {
    return { error: String(e?.message || e) };
  } finally {
    scanning = false;
    win?.webContents.send('scan-status', { busy: false, kind });
  }
}

async function hotkeyScan() {
  const r = await runScan('hotkey', () => captureGame());
  win?.webContents.send('scan-result', { ...r, trigger: 'hotkey' });
}

const logPath = () => path.join(app.getPath('userData'), 'autoscan.log');
function logWatch(line) {
  try {
    if (fs.existsSync(logPath()) && fs.statSync(logPath()).size > 200000) fs.writeFileSync(logPath(), '');
    fs.appendFileSync(logPath(), `${new Date().toISOString()} ${line}\n`);
  } catch { /* logging must never stop the scan loop */ }
}

function reportWatch(info) {
  lastWatch = { ...lastWatch, error: null, ...info, ts: Date.now(), captures: watchCaptures };
  const { result, ...light } = lastWatch;
  win?.webContents.send('watch-status', { ...light, hasCapture: !!result });
  logWatch(`${info.outcome} game=${JSON.stringify(lastWatch.game || null)}` + (info.items != null ? ` items=${info.items} counted=${info.counted}` : '') + (info.error ? ` error=${info.error}` : ''));
}

// Auto-scan: every tick captures the game's monitor, no matter which window
// has focus or what the game window is called, and shows that capture in the
// tracker. A capture that differs from the last one read goes through OCR.
async function watchTick() {
  if (watchBusy || !win) return;
  watchBusy = true;
  try {
    const { game } = await findGame().catch(() => ({ game: null }));
    const got = await captureGame();
    if (!got) return reportWatch({ outcome: 'black', game });
    watchCaptures++;
    const preview = 'data:image/jpeg;base64,' + got.image.resize({ width: 640 }).toJPEG(60).toString('base64');
    const sig = frameSignature(got.image);
    if (scanning || sameFrame(sig, lastScannedSig)) return reportWatch({ outcome: 'captured', game, preview });
    lastScannedSig = sig;
    const r = await runScan('watch', async () => got, { textFallback: false });
    if (r.error) return reportWatch({ outcome: 'error', game, preview, error: r.error });
    // Never feed the tracker's own window back into the inventory.
    const self = win.isFocused() && !win.isMinimized() && screen.getDisplayMatching(win.getBounds()).id === targetDisplay().id;
    const counted = r.picks.filter((p) => p.count != null).length;
    reportWatch({ outcome: self ? 'self' : r.kind === 'none' ? 'no-tiles' : 'read', game, preview, items: r.picks.length, counted, unknownIcons: r.unknown.length, stash: r.stash, result: r });
    if (!self && (counted || r.unknown.length)) win?.webContents.send('scan-result', { ...r, trigger: 'watch' });
  } catch (e) {
    reportWatch({ outcome: 'error', error: String(e?.message || e) });
  } finally {
    watchBusy = false;
  }
}

function applySettings() {
  globalShortcut.unregisterAll();
  let hotkeyOk = true;
  if (state.settings.hotkey) {
    try { hotkeyOk = globalShortcut.register(state.settings.hotkey, hotkeyScan); } catch { hotkeyOk = false; }
  }
  clearInterval(watchTimer);
  watchTimer = null;
  logWatch(`settings autoWatch=${state.settings.autoWatch} every=${state.settings.autoWatchSeconds}s display=${state.settings.display}`);
  if (state.settings.autoWatch) { setTimeout(watchTick, 1500); watchTimer = setInterval(watchTick, Math.max(2, Number(state.settings.autoWatchSeconds) || 4) * 1000); }
  return { hotkeyOk };
}

// ---------- IPC ----------
ipcMain.handle('init', () => ({
  data: loadGameData(), state, version: app.getVersion(), ...applySettings(),
  displays: screen.getAllDisplays().map((d, i) => ({ id: String(d.id), label: `Monitor ${i + 1} (${pixelSize(d).width}×${pixelSize(d).height})${d.id === screen.getPrimaryDisplay().id ? ', primary' : ''}` })),
}));
ipcMain.handle('open-log', () => { logWatch('log opened'); shell.showItemInFolder(logPath()); });
ipcMain.handle('teach-icon', (_e, { fp, rarity, id }) => {
  const added = learnIcon({ id, rarity, fp });
  lastScannedSig = null;                      // read the current screen again with the new knowledge
  stashSession = stash.newSession();
  return added;
});
ipcMain.handle('reset-stash-read', () => { stashSession = stash.newSession(); lastScannedSig = null; });
ipcMain.handle('last-watch', () => lastWatch?.result || null);
ipcMain.handle('save-state', (_e, next) => {
  const settingsChanged = JSON.stringify(next.settings) !== JSON.stringify(state.settings);
  state = { ...DEFAULT_STATE, ...next, settings: { ...DEFAULT_SETTINGS, ...(next.settings || {}) } };
  saveState();
  return settingsChanged ? applySettings() : {};
});
ipcMain.handle('scan-capture', () => runScan('capture', () => captureGame({ preferWindow: true })));
ipcMain.handle('scan-bytes', (_e, { bytes, source }) => runScan('image', async () => {
  const image = nativeImage.createFromBuffer(Buffer.from(bytes));
  if (image.isEmpty()) throw new Error('That is not a readable image.');
  return { image, source };
}));
ipcMain.handle('scan-file', async (_e, givenPath) => {
  let file = givenPath;
  if (!file) {
    const r = await dialog.showOpenDialog(win, { title: 'Choose a screenshot', properties: ['openFile'], filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'bmp', 'webp'] }] });
    if (r.canceled || !r.filePaths[0]) return { canceled: true };
    file = r.filePaths[0];
  }
  return runScan('file', async () => {
    const image = nativeImage.createFromPath(file);
    if (image.isEmpty()) throw new Error('That file is not a readable image.');
    return { image, source: path.basename(file) };
  });
});
ipcMain.handle('notify', (_e, { title, body }) => { if (Notification.isSupported()) new Notification({ title, body, silent: true }).show(); });
ipcMain.handle('export-state', async () => {
  const r = await dialog.showSaveDialog(win, { defaultPath: 'dmz-fob-tracker-backup.json', filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (r.canceled || !r.filePath) return false;
  fs.writeFileSync(r.filePath, JSON.stringify(state, null, 1));
  return true;
});
ipcMain.handle('import-state', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (r.canceled || !r.filePaths[0]) return null;
  const s = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'));
  if (typeof s !== 'object' || !s || typeof s.inventory !== 'object') throw new Error('Not a DMZ FOB Tracker backup.');
  state = { ...DEFAULT_STATE, ...s, settings: { ...DEFAULT_SETTINGS, ...(s.settings || {}) } };
  saveState();
  applySettings();
  return state;
});
ipcMain.handle('open-data-folder', () => {
  if (!fs.existsSync(userDataPath())) fs.writeFileSync(userDataPath(), JSON.stringify(require('../shared/gamedata.json'), null, 1));
  shell.showItemInFolder(userDataPath());
});

// ---------- window ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 940, minHeight: 600,
    backgroundColor: '#0e1113', title: 'DMZ FOB Tracker', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.loadFile(path.join(__dirname, '../renderer/index.html'));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.on('closed', () => { win = null; });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(() => {
    state = loadState();
    createWindow();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => { globalShortcut.unregisterAll(); clearInterval(watchTimer); ocr.shutdown(); });
}

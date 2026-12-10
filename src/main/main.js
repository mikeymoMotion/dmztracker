'use strict';
const { app, BrowserWindow, ipcMain, globalShortcut, desktopCapturer, screen, dialog, nativeImage, Notification, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const ocr = require('./ocr');
const { parseScan } = require('../shared/parse');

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
let lastFrameSig = '';
let lastScannedSig = '';
let lastWatch = null;       // last auto-watch look, for the Sync page diagnostics
let scanning = false;

const statePath = () => path.join(app.getPath('userData'), 'state.json');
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
  try { return { ...JSON.parse(fs.readFileSync(userDataPath(), 'utf8')), custom: true }; }
  catch { return require('../shared/gamedata.json'); }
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

async function scanImage(image, source) {
  const { png } = preprocess(image);
  const lines = await ocr.recognize(png);
  const result = parseScan(lines, loadGameData().items);
  const preview = image.resize({ width: Math.min(960, image.getSize().width) }).toJPEG(70);
  return { ...result, source, ts: Date.now(), preview: 'data:image/jpeg;base64,' + preview.toString('base64') };
}

async function runScan(kind, getImage) {
  if (scanning) return { error: 'A scan is already running.' };
  scanning = true;
  win?.webContents.send('scan-status', { busy: true, kind });
  try {
    const got = await getImage();
    if (!got) return { error: 'The screen came back black. Windows is blocking capture of this fullscreen mode; switch the game to Fullscreen Borderless in its display settings.' };
    return await scanImage(got.image, got.source);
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

function reportWatch(info) {
  lastWatch = { ...(info.result ? {} : { result: lastWatch?.result }), ...info, ts: Date.now() };
  const { result, ...light } = lastWatch;
  win?.webContents.send('watch-status', { ...light, hasCapture: !!result });
}

// Auto-watch: look at the game's monitor every few seconds. Gameplay keeps
// moving, menus hold still, so only a frame that has settled gets read.
async function watchTick() {
  if (scanning || !win) return;
  try {
    const { game, names } = await findGame();
    if (!game) return reportWatch({ outcome: 'no-game', names: names.slice(0, 12) });
    if (win.isFocused()) return reportWatch({ outcome: 'tracker-focused', game });
    const got = await captureGame();
    if (!got) return reportWatch({ outcome: 'black', game });
    const sig = frameSignature(got.image);
    const settled = sameFrame(sig, lastFrameSig);
    lastFrameSig = sig;
    if (!settled) return reportWatch({ outcome: 'moving', game });
    if (sameFrame(sig, lastScannedSig)) return;            // already read this screen
    lastScannedSig = sig;
    const r = await runScan('watch', async () => got);
    if (r.error) return reportWatch({ outcome: 'error', game, error: r.error });
    const counted = r.items.filter((i) => i.count != null).length;
    reportWatch({ outcome: 'read', game, items: r.items.length, counted, result: r });
    // Only inventory-looking screens are worth applying.
    if (counted >= 3) win?.webContents.send('scan-result', { ...r, trigger: 'watch' });
  } catch (e) {
    reportWatch({ outcome: 'error', error: String(e?.message || e) });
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
  if (state.settings.autoWatch) watchTimer = setInterval(watchTick, Math.max(2, Number(state.settings.autoWatchSeconds) || 4) * 1000);
  return { hotkeyOk };
}

// ---------- IPC ----------
ipcMain.handle('init', () => ({
  data: loadGameData(), state, version: app.getVersion(), ...applySettings(),
  displays: screen.getAllDisplays().map((d, i) => ({ id: String(d.id), label: `Monitor ${i + 1} (${pixelSize(d).width}×${pixelSize(d).height})${d.id === screen.getPrimaryDisplay().id ? ', primary' : ''}` })),
}));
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

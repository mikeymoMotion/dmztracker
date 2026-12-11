'use strict';
// Offline OCR: Tesseract.js with the English model bundled from npm, so the
// app never downloads anything at runtime.
const path = require('path');
const os = require('os');
const fs = require('fs');

let workerPromise = null;
let chain = Promise.resolve();

function getWorker() {
  if (!workerPromise) {
    const { createWorker } = require('tesseract.js');
    const langPath = path.join(path.dirname(require.resolve('@tesseract.js-data/eng/package.json')), '4.0.0');
    const cachePath = path.join(os.tmpdir(), 'dmz-fob-tracker-ocr');
    fs.mkdirSync(cachePath, { recursive: true });
    workerPromise = createWorker('eng', 1, { langPath, cachePath, gzip: true }).then(async (w) => {
      // 11 = sparse text: game UIs are scattered labels, not paragraphs.
      await w.setParameters({ tessedit_pageseg_mode: '11', user_defined_dpi: '150' });
      return w;
    });
    workerPromise.catch(() => { workerPromise = null; });
  }
  return workerPromise;
}

/** @param png Buffer of a PNG/JPEG image. @returns lines [{words:[{text,x0,y0,x1,y1,conf}]}] */
function recognize(png) {
  const run = async () => {
    const worker = await getWorker();
    const { data } = await worker.recognize(png, {}, { blocks: true, text: false });
    const lines = [];
    for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) {
      const words = (l.words || [])
        .filter((w) => w.confidence >= 25)
        .map((w) => ({ text: w.text, conf: w.confidence, x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1 }));
      if (words.length) lines.push({ words });
    }
    return regroup(lines);
  };
  const p = chain.then(run, run);
  chain = p.catch(() => {});
  return p;
}

// Sparse mode splits one visual row into several "lines"; stitch words that
// share a baseline back together so "Stock Rod" and its "x12" meet again.
function regroup(lines) {
  const words = lines.flatMap((l) => l.words).sort((a, b) => a.y0 - b.y0);
  const rows = [];
  for (const w of words) {
    const cy = (w.y0 + w.y1) / 2, h = w.y1 - w.y0;
    const row = rows.find((r) => Math.abs(r.cy - cy) < Math.max(r.h, h) * 0.5);
    if (row) { row.words.push(w); row.cy = (row.cy * (row.words.length - 1) + cy) / row.words.length; row.h = Math.max(row.h, h); }
    else rows.push({ cy, h, words: [w] });
  }
  const out = [];
  for (const r of rows) {
    r.words.sort((a, b) => a.x0 - b.x0);
    out.push({ words: r.words });
  }
  return out;
}

// Second worker tuned for one line of text (a list row's label or the Stash header).
let linePromise = null;
function recognizeLine(png) {
  if (!linePromise) {
    const { createWorker } = require('tesseract.js');
    const langPath = path.join(path.dirname(require.resolve('@tesseract.js-data/eng/package.json')), '4.0.0');
    const cachePath = path.join(os.tmpdir(), 'dmz-fob-tracker-ocr');
    fs.mkdirSync(cachePath, { recursive: true });
    linePromise = createWorker('eng', 1, { langPath, cachePath, gzip: true }).then(async (w) => {
      await w.setParameters({ tessedit_pageseg_mode: '7', user_defined_dpi: '150' });
      return w;
    });
    linePromise.catch(() => { linePromise = null; });
  }
  const run = async () => (await (await linePromise).recognize(png)).data.text || '';
  const p = chain.then(run, run);
  chain = p.catch(() => {});
  return p;
}

async function shutdown() {
  if (linePromise) { try { (await linePromise).terminate(); } catch { /* already gone */ } linePromise = null; }
  if (!workerPromise) return;
  try { (await workerPromise).terminate(); } catch { /* already gone */ }
  workerPromise = null;
}

module.exports = { recognize, recognizeLine, shutdown };

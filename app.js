import * as pdfjs from './vendor/pdf.min.mjs';
const PDFLib = window.PDFLib, fontkit = window.fontkit;
import * as core from './core.mjs';
import { isAudio, transcribeFiles, initTranscribeUI, showModelStatus, restoreTranscripts } from './transcribe.js';

pdfjs.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.mjs';

const $ = id => document.getElementById(id);
const PDF_OPTS = { standardFontDataUrl: './vendor/standard_fonts/', disableFontFace: true, useSystemFonts: false };

// ---------- local storage (IndexedDB, never leaves the device) ----------
const DB = 'coi-app', STORE = 'kv';
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function kvGet(k) { const db = await idb(); return new Promise(r => { const q = db.transaction(STORE).objectStore(STORE).get(k); q.onsuccess = () => r(q.result); q.onerror = () => r(undefined); }); }
async function kvSet(k, v) { const db = await idb(); return new Promise((r, j) => { const t = db.transaction(STORE, 'readwrite'); t.objectStore(STORE).put(v, k); t.oncomplete = r; t.onerror = () => j(t.error); }); }
async function kvClear() { const db = await idb(); return new Promise(r => { const t = db.transaction(STORE, 'readwrite'); t.objectStore(STORE).clear(); t.oncomplete = r; }); }

// ---------- signature: turn white background transparent ----------
async function toTransparentPng(blob) {
  const bmp = await createImageBitmap(blob);
  const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
  const g = c.getContext('2d'); g.drawImage(bmp, 0, 0);
  const d = g.getImageData(0, 0, c.width, c.height), p = d.data;
  for (let i = 0; i < p.length; i += 4) {
    const m = Math.min(p[i], p[i + 1], p[i + 2]);
    if (m > 200) p[i + 3] = 0;
    else if (m > 140) { p[i + 3] = Math.round(255 * (200 - m) / 60); p[i] = p[i + 1] = p[i + 2] = 0; }
    else { p[i] = Math.min(p[i], 40); p[i + 1] = Math.min(p[i + 1], 40); p[i + 2] = Math.min(p[i + 2], 40); }
  }
  g.putImageData(d, 0, 0);
  const out = await new Promise(r => c.toBlob(r, 'image/png'));
  return new Uint8Array(await out.arrayBuffer());
}

// ---------- state ----------
let settings = { name: '', id: '', sig: null, sigScale: 100, txHigh: false, txCloud: false, elKey: '' };
let current = null; // { bytes, pages, formPage, old }
let outBytes = null, outName = '';
let fontBytes = null, measureFont = null;

async function loadSettings() {
  settings.name = (await kvGet('name')) || '';
  settings.id = (await kvGet('id')) || '';
  settings.sig = (await kvGet('sig')) || null;
  settings.sigScale = (await kvGet('sigScale')) || 100;
  settings.txHigh = !!(await kvGet('txHigh'));
  settings.txCloud = !!(await kvGet('txCloud'));
  settings.elKey = (await kvGet('elKey')) || '';
}
function settingsReady() { return settings.name && settings.id && settings.sig; }

function showSettings(show) {
  $('viewSettings').hidden = !show; $('viewMain').hidden = show;
  if (show) {
    $('setName').value = settings.name; $('setId').value = settings.id; $('setSigScale').value = settings.sigScale; $('setTxHigh').checked = settings.txHigh; $('setTxCloud').checked = settings.txCloud; $('setElKey').value = settings.elKey; $('cloudBox').hidden = !settings.txCloud;
    showSigPreview(settings.sig);
    showAppVersion();
  }
}
function showSigPreview(bytes) {
  const img = $('sigPreview');
  if (!bytes) { img.hidden = true; return; }
  img.src = URL.createObjectURL(new Blob([bytes], { type: 'image/png' })); img.hidden = false;
}

let pendingSig = null;
$('setSig').addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  pendingSig = await toTransparentPng(f); showSigPreview(pendingSig);
});
$('btnSave').addEventListener('click', async () => {
  settings.name = $('setName').value.trim(); settings.id = $('setId').value.trim();
  settings.sigScale = Number($('setSigScale').value);
  settings.txHigh = $('setTxHigh').checked; await kvSet('txHigh', settings.txHigh);
  settings.elKey = $('setElKey').value.trim(); settings.txCloud = $('setTxCloud').checked && !!settings.elKey;
  await kvSet('txCloud', settings.txCloud); await kvSet('elKey', settings.elKey);
  if (pendingSig) settings.sig = pendingSig;
  await kvSet('name', settings.name); await kvSet('id', settings.id); await kvSet('sigScale', settings.sigScale);
  if (settings.sig) await kvSet('sig', settings.sig);
  pendingSig = null;
  if (!settingsReady()) { alertStatus('חסרים פרטים: שם, ת"ז ותמונת חתימה.'); }
  showSettings(!settingsReady());
  if (current) await render();
});
$('btnWipe').addEventListener('click', async () => {
  await kvClear(); settings = { name: '', id: '', sig: null, sigScale: 100, txHigh: false, txCloud: false, elKey: '' };
  $('setTxCloud').checked = false; $('setElKey').value = ''; $('cloudBox').hidden = true;
  $('setName').value = ''; $('setId').value = ''; showSigPreview(null);
});
$('setTxCloud').addEventListener('change', e => { $('cloudBox').hidden = !e.target.checked; });
$('btnSettings').addEventListener('click', () => showSettings($('viewSettings').hidden));

// ---------- app version (shown in Settings) ----------
// The version is the service worker's cache name (coi-vNN), so it changes with every release.
const verNum = v => (v || '').replace(/^coi-v/, '');
let pageVersion = null; // the version this open page was loaded with
function askWorker(sw) {
  return new Promise(resolve => {
    const ch = new MessageChannel();
    ch.port1.onmessage = e => resolve(e.data);
    sw.postMessage('version', [ch.port2]);
    setTimeout(() => resolve(null), 2000);
  });
}
async function installedVersion() {
  const sw = navigator.serviceWorker?.controller;
  const v = sw && await askWorker(sw);
  if (v) return v;
  // older worker (no version reply) or none yet: read it from the offline cache's name
  const ks = (await caches.keys()).filter(k => /^coi-v\d+$/.test(k)).sort((a, b) => verNum(b) - verNum(a));
  return ks[0] || null;
}
async function latestVersion() {
  try {
    const t = await (await fetch('sw.js?v=' + Date.now(), { cache: 'no-store' })).text();
    return t.match(/const VERSION = '([^']+)'/)?.[1] || null;
  } catch { return null; } // offline
}
async function showAppVersion() {
  const b = $('appVersion'), t = $('appVersionText'), btn = $('btnAppUpdate');
  if (btn.disabled) return; // update in progress
  b.classList.remove('ok', 'new'); btn.hidden = true;
  const mine = pageVersion || (pageVersion = await installedVersion());
  t.textContent = `גרסה ${verNum(mine) || 'לא ידועה'}. בודק אם יש חדשה…`;
  const latest = await latestVersion();
  const now = await installedVersion();
  if (!latest) { t.textContent = `גרסה ${verNum(mine) || 'לא ידועה'}. אין אינטרנט, לא ניתן לבדוק עדכון.`; return; }
  if (mine === latest) { b.classList.add('ok'); t.textContent = `גרסה ${verNum(mine)}. האפליקציה מעודכנת.`; return; }
  b.classList.add('new'); btn.hidden = false;
  t.textContent = now === latest
    ? `גרסה ${verNum(mine)}. גרסה ${verNum(latest)} כבר הורדה, צריך לפתוח מחדש.`
    : `גרסה ${verNum(mine)}. יש גרסה חדשה: ${verNum(latest)}.`;
}
$('btnAppUpdate').addEventListener('click', async () => {
  const btn = $('btnAppUpdate'); btn.disabled = true;
  $('appVersionText').textContent = 'מעדכן…';
  const fail = () => { btn.disabled = false; $('appVersionText').textContent = 'העדכון נכשל. נסו שוב כשיש אינטרנט.'; };
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true });
    await reg.update();
    const sw = reg.installing || reg.waiting;
    if (!sw) { location.reload(); return; } // new version already active: just reload
    sw.addEventListener('statechange', () => { if (sw.state === 'redundant') fail(); });
  } catch { fail(); }
});

function alertStatus(msg) { $('status').textContent = msg; }

// ---------- processing ----------
async function handleFile(file) {
  if (!settingsReady()) { showSettings(true); return; }
  $('result').hidden = true; alertStatus('מעבד את הקובץ…');
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { pages } = await core.readPages(pdfjs, bytes, PDF_OPTS);
    const formPage = core.findFormPage(pages);
    if (!formPage) {
      alertStatus('לא מצאתי בקובץ את דף ההצהרה על ניגוד עניינים. ייתכן שהקובץ סרוק כתמונה ולא כטקסט.');
      return;
    }
    const old = core.isOldForm(formPage);
    current = { bytes, pages, formPage, old };
    $('caseNo').value = core.findCaseNumber(pages, formPage);
    await render();
    let msg = `נמצא בעמוד ${formPage.index + 1}.`;
    if (!$('caseNo').value) msg += ' לא מצאתי מספר תיק, נא להקליד.';
    alertStatus(msg + ' בדקו את התצוגה ושתפו.');
  } catch (err) {
    console.error(err); alertStatus('שגיאה בעיבוד הקובץ: ' + err.message);
  }
}

async function render() {
  if (!current) return;
  if (!fontBytes) fontBytes = new Uint8Array(await (await fetch('fonts/hebrew.ttf')).arrayBuffer());
  if (!measureFont) measureFont = fontkit.create(fontBytes);
  const t = core.computeTargets(current.formPage, { name: settings.name, id: settings.id, judge: '' },
    s => measureFont.layout(s).advanceWidth);
  const sigW = t.sig ? Math.max(95, t.sig.size * 9) * settings.sigScale / 100 : 0;
  outBytes = await core.buildOutput({ PDFLib, fontkit }, current.bytes, current.formPage.index, t, fontBytes, settings.sig, sigW);
  const caseNo = $('caseNo').value.trim().replace(/[\\/:*?"<>|]/g, '-');
  outName = `טופס ניגוד עניינים${caseNo ? ' ' + caseNo : ''}.pdf`;
  $('fileName').textContent = outName;
  $('result').hidden = false;
  await drawPreview(outBytes);
}

async function drawPreview(bytes) {
  const doc = await pdfjs.getDocument({ data: bytes.slice(0), isEvalSupported: false, ...PDF_OPTS }).promise;
  const page = await doc.getPage(1);
  const canvas = $('preview');
  const scale = (canvas.parentElement.clientWidth * devicePixelRatio) / page.getViewport({ scale: 1 }).width;
  const vp = page.getViewport({ scale });
  canvas.width = vp.width; canvas.height = vp.height;
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
}

let timer;
for (const id of ['caseNo']) $(id).addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(render, 500); });

$('filePick').addEventListener('change', e => { const f = e.target.files[0]; if (f) handleFile(f); e.target.value = ''; });

$('btnShare').addEventListener('click', async () => {
  const file = new File([outBytes], outName, { type: 'application/pdf' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: outName.replace(/\.pdf$/, '') }); } catch (e) { /* cancelled */ }
  } else download();
});
$('btnDownload').addEventListener('click', download);
function download() {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([outBytes], { type: 'application/pdf' }));
  a.download = outName; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

// ---------- share target: files handed over by the service worker ----------
// Returns true if voice messages were shared (so the settings screen shouldn't take over).
async function takeSharedFiles() {
  if (new URLSearchParams(location.search).has('shared')) history.replaceState(null, '', './');
  // also picks up recordings left over from an earlier share that was interrupted
  const cache = await caches.open('coi-shared');
  const keys = (await cache.keys()).filter(r => /\/shared-\d/.test(r.url)).sort((a, b) => a.url.localeCompare(b.url));
  const files = [];
  for (const req of keys) {
    const res = await cache.match(req);
    if (!res) continue;
    const name = decodeURIComponent(res.headers.get('x-name') || 'shared');
    files.push({ req, file: new File([await res.blob()], name, { type: res.headers.get('content-type') || '' }) });
  }
  for (const k of await cache.keys()) if (!/\/shared-\d/.test(k.url)) await cache.delete(k); // old-format leftovers
  const pdf = files.find(({ file: f }) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
  if (pdf) await cache.delete(pdf.req); // don't keep the document around
  const audio = files.filter(x => x !== pdf && isAudio(x.file));
  for (const x of files) if (x !== pdf && !audio.includes(x)) await cache.delete(x.req);
  // a recording is removed from the queue only once its transcript is saved
  if (audio.length) { showSettings(false); transcribeFiles(audio.map(x => x.file), { onDone: i => cache.delete(audio[i].req) }); }
  if (pdf) await handleFile(pdf.file);
  return audio.length > 0;
}

// ---------- start ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
installedVersion().then(v => { pageVersion ??= v; });
showModelStatus();
initTranscribeUI({ quality: () => (settings.txHigh ? 'high' : 'normal'), cloudKey: () => (settings.txCloud && settings.elKey) || null });
await loadSettings();
showSettings(!settingsReady());
await restoreTranscripts();
await takeSharedFiles();

import * as pdfjs from './vendor/pdf.min.mjs';
const PDFLib = window.PDFLib, fontkit = window.fontkit;
import * as core from './core.mjs';
import { isAudio, transcribeFiles, initTranscribeUI, showModelStatus, restoreTranscripts } from './transcribe.js';
import * as pay from './pay.mjs';
import * as hist from './history.js';
import * as casesView from './casesView.js';
import { parseCase } from './cases.mjs';
import * as notice from './notice.mjs';
import * as NP from './noticePdf.mjs';
import { assertNoLeftovers } from './redact.mjs';
import { demandEditor, sentenceOf } from './demandEditor.js';
import { enableZoom } from './zoom.js';
import * as nav from './nav.js';

pdfjs.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.mjs';

const $ = id => document.getElementById(id);
const PDF_OPTS = { standardFontDataUrl: './vendor/standard_fonts/', disableFontFace: true, useSystemFonts: false };

// The app runs on phones and computers alike, so texts say "device".
const SAVE_LABEL = 'שמירה למכשיר';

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
const EMPTY = () => ({ name: '', id: '', sig: null, sigScale: 100, tpl: null, tplName: '', noticeTpl: null, noticeTplName: '', noticeColor: null, fee: 8000, vat: 18, txHigh: false, customShares: [] });
let settings = EMPTY();
let current = null;   // { bytes, pages, formPage }
let formOut = null;   // { name, bytes }
let noticeOut = null; // { name, bytes, edit } - Word file
let demandsOut = [];  // [{ name, bytes, sentence }]
let tplCache = null;  // { bytes, spots }
let fontBytes = null, measureFont = null, serif = null;

async function loadSettings() {
  const e = EMPTY();
  for (const k of Object.keys(e)) { const v = await kvGet(k); settings[k] = v ?? e[k]; }
}
function settingsReady() { return settings.name && settings.id && settings.sig; }

function showSettings(show) {
  $('viewSettings').hidden = !show; $('viewMain').hidden = show; $('viewHistory').hidden = true;
  if (show) {
    $('setName').value = settings.name; $('setId').value = settings.id; $('setSigScale').value = settings.sigScale; $('setTxHigh').checked = settings.txHigh;
    $('setFee').value = settings.fee; $('setVat').value = settings.vat;
    $('tplInfo').textContent = settings.tpl ? `תבנית שמורה: ${settings.tplName}` : 'לא נשמרה תבנית';
    $('noticeInfo').textContent = settings.noticeTpl ? `תבנית שמורה: ${settings.noticeTplName}` : 'לא נשמרה תבנית';
    showSigPreview(settings.sig);
    if (!settingsReady()) $('grpForm').open = true;
    showAppVersion();
  }
}
function showSigPreview(bytes) {
  const img = $('sigPreview');
  if (!bytes) { img.hidden = true; return; }
  img.src = URL.createObjectURL(new Blob([bytes], { type: 'image/png' })); img.hidden = false;
}

let pendingSig = null, pendingTpl = null, pendingNotice = null;
$('setNotice').addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  const bytes = new Uint8Array(await f.arrayBuffer());
  try {
    if (isPdf(bytes)) {
      const { pages } = await core.readPages(pdfjs, bytes, PDF_OPTS, true);
      const spots = NP.findNoticeSpots(pages);
      if (!spots.ok) { $('noticeInfo').textContent = 'לא זיהיתי בקובץ הזה את "לכבוד" ואת שורת "הנדון".'; return; }
      pendingNotice = { bytes, name: f.name, color: await headingColor(bytes, spots) };
    } else {
      if (!notice.readNoticeTemplate(bytes).ok) { $('noticeInfo').textContent = 'לא זיהיתי בקובץ הזה את "לכבוד" ואת שורת "הנדון".'; return; }
      pendingNotice = { bytes, name: f.name, color: null };
    }
    $('noticeInfo').textContent = `תבנית חדשה: ${f.name} (תישמר בלחיצה על שמירה)`;
  } catch (err) { console.error(err); $('noticeInfo').textContent = 'לא הצלחתי לקרוא את הקובץ. צריך PDF של ההודעה.'; }
});
const isPdf = b => b && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46; // %PDF
// The heading's colour as printed in the template: render that page and take the coloured pixels under the heading.
async function headingColor(bytes, spots) {
  try {
    const h = spots.heading[0], doc = await pdfjs.getDocument({ data: bytes.slice(0), isEvalSupported: false, ...PDF_OPTS }).promise;
    const page = await doc.getPage(h.page + 1), vp = page.getViewport({ scale: 2 });
    const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const xs = spots.heading.flatMap(x => x.line.toks.flatMap(t => [t.x, t.x + t.w])), ys = spots.heading.map(x => x.line.y);
    const size = h.line.toks[0].size;
    const [x0, y0] = vp.convertToViewportPoint(Math.min(...xs), Math.max(...ys) + size), [x1, y1] = vp.convertToViewportPoint(Math.max(...xs), Math.min(...ys) - size * 0.2);
    const img = ctx.getImageData(Math.floor(x0), Math.floor(y0), Math.ceil(x1 - x0), Math.ceil(y1 - y0)).data;
    let r = 0, g = 0, b = 0, n = 0;
    for (let i = 0; i < img.length; i += 4) {
      const R = img[i], G = img[i + 1], B = img[i + 2], mx = Math.max(R, G, B), mn = Math.min(R, G, B);
      if (mx - mn > 60 && mx < 250) { r += R; g += G; b += B; n++; } // saturated ink only
    }
    if (n < 30) return null;
    // the darkest-looking average of the coloured ink, a little deepened for anti-aliasing
    return [r / n / 255, g / n / 255, b / n / 255].map(v => Math.max(0, Math.min(1, v * 0.97)));
  } catch (e) { console.error(e); return null; }
}
$('setSig').addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  pendingSig = await toTransparentPng(f); showSigPreview(pendingSig);
});
$('setTpl').addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  const bytes = new Uint8Array(await f.arrayBuffer());
  try {
    const { pages } = await core.readPages(pdfjs, bytes, PDF_OPTS, true);
    const spots = pay.findTemplateSpots(pages);
    if (!spots.heading || !spots.payLine) { $('tplInfo').textContent = 'לא זיהיתי בקובץ הזה את שורת מספר התיק ואת שורת התשלום.'; return; }
    pendingTpl = { bytes, name: f.name }; $('tplInfo').textContent = `תבנית חדשה: ${f.name} (תישמר בלחיצה על שמירה)`;
  } catch (err) { $('tplInfo').textContent = 'לא הצלחתי לקרוא את הקובץ.'; }
});
$('btnSave').addEventListener('click', async () => {
  settings.name = $('setName').value.trim(); settings.id = $('setId').value.trim();
  settings.sigScale = Number($('setSigScale').value);
  settings.txHigh = $('setTxHigh').checked;
  settings.fee = Number($('setFee').value) || 8000; settings.vat = Number($('setVat').value) || 18;
  if (pendingSig) settings.sig = pendingSig;
  if (pendingTpl) { settings.tpl = pendingTpl.bytes; settings.tplName = pendingTpl.name; tplCache = null; }
  if (pendingNotice) { settings.noticeTpl = pendingNotice.bytes; settings.noticeTplName = pendingNotice.name; settings.noticeColor = pendingNotice.color; noticeSpots = null; }
  for (const k of Object.keys(EMPTY())) await kvSet(k, settings[k]);
  pendingSig = null; pendingTpl = null; pendingNotice = null;
  if (!settingsReady()) alertStatus('חסרים פרטים: שם, ת"ז ותמונת חתימה.');
  if (settingsReady() && history.state?.v === 'settings') nav.back(); else showSettings(!settingsReady());
  if (current) await render();
});
$('btnWipe').addEventListener('click', async () => {
  if (!confirm('האם אתה בטוח?\n\nכל הנתונים יימחקו מהמכשיר: השם, תעודת הזהות, החתימה, קבצי הדוגמה וההגדרות. אי אפשר לשחזר אותם.')) return;
  await kvClear(); settings = EMPTY(); tplCache = null;
  showSettings(true);
});
$('btnSettings').addEventListener('click', () => $('viewSettings').hidden ? nav.go({ v: 'settings' }) : nav.back());
// Home shows both actions; while working on a PDF the transcription parts are hidden, and vice versa.
function setMode(m) { document.body.classList.remove('mode-pdf', 'mode-audio'); if (m) document.body.classList.add('mode-' + m); }
$('audioPick').addEventListener('change', () => { setMode('audio'); if (history.state?.v !== 'audio') nav.mark({ v: 'audio' }); });

function goHome() {
  if (!settingsReady()) { showSettings(true); return; }
  $('viewSettings').hidden = true; $('viewHistory').hidden = true; $('viewMain').hidden = false;
  setMode(null); $('result').hidden = true; alertStatus(''); current = null;
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
$('homeTitle').addEventListener('click', () => { casesView.flushCase(); nav.go({ v: 'home' }); });
$('homeCases').addEventListener('click', () => nav.go({ v: 'cases' }));
$('btnHistory').addEventListener('click', () => $('viewHistory').hidden ? nav.go({ v: 'cases' }) : nav.go({ v: 'home' }));

// one function shows any screen; the phone's back button and the in-app buttons all go through it
function showCasesView() { $('viewHistory').hidden = false; $('viewSettings').hidden = true; $('viewMain').hidden = true; }
async function showScreen(st) {
  await casesView.flushCase();
  switch (st.v) {
    case 'settings': showSettings(true); break;
    case 'cases': showCasesView(); await casesView.showList(); break;
    case 'case': showCasesView(); await casesView.openCase(st.caseNo); break;
    case 'file': showCasesView(); $('histListWrap').hidden = true; $('caseView').hidden = true; await hist.openEditor(st.id); break;
    case 'result': if (current) { $('viewSettings').hidden = true; $('viewHistory').hidden = true; $('viewMain').hidden = false; setMode('pdf'); } else goHome(); break;
    case 'audio': $('viewSettings').hidden = true; $('viewHistory').hidden = true; $('viewMain').hidden = false; setMode('audio'); break;
    default: goHome();
  }
}
nav.initNav(showScreen);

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
const safe = s => s.trim().replace(/[\\/:*?"<>|]/g, '-');

// ---------- processing ----------
async function handleFile(file) {
  if (!settingsReady()) { showSettings(true); return; }
  setMode('pdf'); $('result').hidden = true; alertStatus('מעבד את הקובץ…');
  if (history.state?.v !== 'result') nav.mark({ v: 'result' });
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { doc, pages, scanned } = await core.readPages(pdfjs, bytes, PDF_OPTS);
    const formPage = core.findFormPage(pages);
    current = { bytes, doc, pages, formPage };
    const caseNo = core.findCaseNumber(pages, formPage);
    $('caseNo').value = caseNo;
    current.caseType = pay.findCaseType(pages, caseNo);
    $('caseType').value = current.caseType;
    current.parties = pay.parseParties(pages);
    current.parsed = parseCase(pages, caseNo, scanned);
    current.notice = null; // fields of the expert's notice, filled on first render
    try {
      await casesView.upsertFromPdf(current.parsed, current.parties);
      await casesView.saveAppointment(caseNo, bytes);
    } catch (e) { console.error(e); }
    current.session = { form: null, notice: null, demand: {} }; // history ids for this file
    // the same appointment processed again replaces that case's files instead of adding copies
    for (const it of (await hist.allItems()).filter(x => caseNo && x.caseNo === caseNo).sort((x, y) => x.date - y.date)) {
      if (it.cat === 'form' || it.cat === 'notice') current.session[it.cat] = it.id;
      if (it.cat === 'demand' && it.edit?.party) current.session.demand[it.edit.party] = it.id;
    }
    current.demandState = {}; current.demandMode = null;
    const split = pay.detectFeeSplit(pages);
    $('splitMode').value = split.mode;
    $('splitClause').textContent = split.clause
      ? `לפי כתב המינוי: "${split.clause}"` : 'לא מצאתי בכתב המינוי סעיף על חלוקת שכר הטרחה.';
    $('caseNoLabel').textContent = caseNo ? 'מספר תיק שזוהה:' : 'מספר תיק:';
    await render();
    const msg = [];
    msg.push(formPage ? `טופס ניגוד עניינים נמצא בעמוד ${formPage.index + 1}.` : 'לא מצאתי בקובץ דף הצהרה על ניגוד עניינים.');
    if (!caseNo) msg.push('לא מצאתי מספר תיק, נא להקליד.');
    const missing = [[current.caseType, 'סוג התיק'], [current.parsed.court, 'בית המשפט'], [current.parsed.judge || current.parsed.judgeOptions.length, 'שם השופט/ת'], [split.mode, 'חלוקת שכר הטרחה']]
      .filter(([v]) => !v).map(([, l]) => l);
    if (current.parsed.judgeOptions.length) msg.push('שם השופט/ת לא ודאי ונשאר ריק, יש הצעה לאישור.');
    if (missing.length) msg.push(`לא נמצאו במינוי ונשארו ריקים: ${missing.join(', ')}.`);
    if (scanned) msg.push('הקובץ סרוק, ולכן ייתכנו טעויות בקריאת שמות ומספרים.');
    alertStatus(msg.join(' ') + ' בדקו ושתפו.');
  } catch (err) {
    console.error(err); alertStatus('שגיאה בעיבוד הקובץ: ' + err.message);
  }
}

async function loadFonts() {
  if (!fontBytes) fontBytes = new Uint8Array(await (await fetch('fonts/hebrew.ttf')).arrayBuffer());
  if (!measureFont) measureFont = fontkit.create(fontBytes);
  if (!serif) serif = {
    regular: new Uint8Array(await (await fetch('fonts/serif-Regular.ttf')).arrayBuffer()),
    bold: new Uint8Array(await (await fetch('fonts/serif-Bold.ttf')).arrayBuffer()),
    sans: new Uint8Array(await (await fetch('fonts/sans-Regular.ttf')).arrayBuffer()),
    sansBold: new Uint8Array(await (await fetch('fonts/sans-Bold.ttf')).arrayBuffer()),
  };
}

// Fill the conflict form on its page(s) of `bytes` (pages list from readPages).
async function fillForm(bytes, pages, formPage, who) {
  const fps = core.findFormPages(pages, formPage);
  const ts = fps.map(pg => core.computeTargets(pg, { name: who.name, id: who.id, judge: '' }, s => measureFont.layout(s).advanceWidth));
  const sz = (ts.find(t => t.sig) || {}).sig?.size || 10;
  const sigW = Math.max(95, sz * 9) * settings.sigScale / 100;
  const out = await core.buildOutput({ PDFLib, fontkit }, bytes, fps.map(p => p.index), ts, fontBytes, settings.sig, sigW);
  return { out, idxs: fps.map(p => p.index), gaps: core.formGaps(fps, ts) };
}

// Read the finished PDF back and refuse it if anything of the template's own case is still inside.
async function checked(bytes, now, old = {}) {
  const { pages } = await core.readPages(pdfjs, bytes, PDF_OPTS);
  assertNoLeftovers(pages.flatMap(p => p.lines.flatMap(l => [pay.smartText(l), core.visualLTR(l)])), now, old);
  return bytes;
}
const makeDemand = async (spots, d) => checked(await pay.buildDemandOne({ PDFLib, fontkit }, settings.tpl, spots, d, serif), d);

async function ensureTemplate() {
  if (!tplCache) {
    const { pages } = await core.readPages(pdfjs, settings.tpl, PDF_OPTS, true);
    tplCache = { spots: pay.findTemplateSpots(pages) };
  }
  return tplCache.spots;
}

async function render() {
  if (!current) return;
  await loadFonts();
  const caseNo = safe($('caseNo').value);
  const mode = $('splitMode').value;
  if (mode) casesView.setPayers(caseNo, pay.MODES[mode].payers).catch(console.error);
  $('splitWarn').hidden = !!mode;
  $('result').hidden = false; // visible before drawing, so previews get their real width
  // conflict-of-interest form
  formOut = null;
  if (current.formPage) {
    const who = { name: settings.name, id: settings.id };
    const { out, idxs, gaps } = await fillForm(current.bytes, current.pages, current.formPage, who);
    current.formGaps = gaps;
    if (!current.formBase) current.formBase = await core.extractPages({ PDFLib }, current.bytes, idxs);
    formOut = { name: `טופס ניגוד עניינים${caseNo ? ' ' + caseNo : ''}.pdf`, bytes: out, edit: { base: current.formBase, ...who } };
  }
  $('formSection').hidden = !formOut;
  $('formWarn').hidden = !(formOut && current.formGaps?.length);
  if (formOut) $('formWarn').textContent = `שימו לב, הטופס לא מולא במלואו: ${(current.formGaps || []).join(', ')}. יש להשלים לפני שליחה.`;
  await renderNotice(caseNo);
  if (formOut) { enableZoom($('preview')); await drawPreview(formOut.bytes, $('preview')); }
  // payment demands
  demandsOut = [];
  $('demandList').innerHTML = '';
  if (!settings.tpl) {
    $('demandNote').textContent = 'כדי להפיק דרישות תשלום, יש להעלות בהגדרות קובץ דוגמה של דרישת תשלום (פעם אחת).';
  } else if (!caseNo) {
    $('demandNote').textContent = 'נא להקליד מספר תיק כדי להפיק דרישות תשלום.';
  } else if (!mode) {
    $('demandNote').textContent = '';
  } else {
    const spots = await ensureTemplate();
    const prefix = pay.headingPrefix(current.caseType, spots);
    if (current.demandMode !== mode) { current.demandState = {}; current.demandMode = mode; }
    const total = settings.fee * (1 + settings.vat / 100);
    $('demandNote').textContent = '';
    for (const party of pay.MODES[mode].payers) {
      const st = current.demandState[party] ||= {
        party,
        who: party === 'third' ? (current.parties.third.join(', ') || pay.PARTIES.third) : pay.PARTIES[party],
        share: pay.MODES[mode].word,
        amount: String(pay.amountFor(mode, settings.fee, settings.vat)),
      };
      const d = { party, prefix, sentence: sentenceOf(st), name: pay.demandFileName(party, caseNo) };
      try { d.bytes = await makeDemand(spots, { caseNo, prefix, sentence: d.sentence }); }
      catch (e) { console.error(e); $('demandNote').textContent = e.message; break; }
      demandsOut.push(d);
      // card: bold party, editable fields, live preview, share
      const row = document.createElement('div'); row.className = 'demand';
      const fields = document.createElement('div');
      const c = document.createElement('canvas');
      // same actions, same look as the form: share (primary) + save to phone, above the preview
      const acts = document.createElement('div'); acts.className = 'actions';
      const b = document.createElement('button'); b.type = 'button'; b.className = 'primary'; b.textContent = 'שיתוף';
      b.addEventListener('click', () => shareFiles([d]));
      const dl = document.createElement('button'); dl.type = 'button'; dl.textContent = SAVE_LABEL;
      dl.addEventListener('click', () => download(d));
      acts.append(b, dl);
      row.className = 'demand card';
      row.append(fields, acts, c); $('demandList').append(row);
      enableZoom(c);
      let t;
      demandEditor({
        container: fields, state: st, total,
        custom: () => settings.customShares || [],
        addCustom: async w => { settings.customShares = [...new Set([...(settings.customShares || []), w])]; await kvSet('customShares', settings.customShares); },
        onChange: ns => {
          Object.assign(st, ns);
          clearTimeout(t);
          t = setTimeout(async () => {
            d.sentence = sentenceOf(st);
            d.bytes = await makeDemand(spots, { caseNo, prefix, sentence: d.sentence });
            await drawPreview(d.bytes, c, 2);
            await saveSession(caseNo);
          }, 250);
        },
      });
      await drawPreview(d.bytes, c, 2);
    }
  }
  $('btnShareAll').hidden = !(formOut || noticeOut || demandsOut.length);
  $('result').hidden = false;
  await saveSession(caseNo);
}

// Keep this file's outputs in history; re-renders update the same entries.
async function saveSession(caseNo) {
  const ses = current.session, now = Date.now();
  if (formOut) {
    ses.form ??= hist.newId();
    await hist.saveItem({ id: ses.form, cat: 'form', caseNo, name: formOut.name, date: now, bytes: formOut.bytes, edit: formOut.edit });
  }
  if (noticeOut) {
    ses.notice ??= hist.newId();
    await hist.saveItem({ id: ses.notice, cat: 'notice', caseNo, name: noticeOut.name, date: now, bytes: noticeOut.bytes, edit: noticeOut.edit, page: noticeSpots && isPdf(settings.noticeTpl) ? noticeSpots.heading[0].page + 1 : 0 });
  }
  const keep = new Set();
  for (const d of demandsOut) {
    ses.demand[d.party] ??= hist.newId(); keep.add(d.party);
    await hist.saveItem({ id: ses.demand[d.party], cat: 'demand', caseNo, name: d.name, date: now, bytes: d.bytes,
      edit: { party: d.party, prefix: d.prefix, sentence: d.sentence, ...(current.demandState?.[d.party] || {}) } });
  }
  if ($('splitMode').value) for (const [party, id] of Object.entries(ses.demand)) if (!keep.has(party)) { await hist.deleteItem(id); delete ses.demand[party]; }
}

// Re-make a history file after manual edits.
async function regenerate(item, e) {
  await loadFonts();
  const caseNo = safe(e.caseNo || '');
  if (item.cat === 'form') {
    const { pages } = await core.readPages(pdfjs, item.edit.base, PDF_OPTS);
    const fp = core.findFormPage(pages);
    if (!fp) throw new Error('לא נמצא דף הטופס בקובץ השמור');
    const who = { name: e.name, id: e.id };
    const { out } = await fillForm(item.edit.base, pages, fp, who);
    return { bytes: out, caseNo, name: `טופס ניגוד עניינים${caseNo ? ' ' + caseNo : ''}.pdf`, edit: { ...item.edit, ...who } };
  }
  if (item.cat === 'notice') {
    if (!settings.noticeTpl) throw new Error('חסרה תבנית ההודעה בהגדרות');
    const f = { ...item.edit, ...e, caseNo: item.caseNo };
    return { bytes: await makeNotice(f), caseNo: item.caseNo, name: noticeName(item.caseNo), edit: f, page: isPdf(settings.noticeTpl) ? noticeSpots.heading[0].page + 1 : 0 };
  }
  if (!settings.tpl) throw new Error('חסרה תבנית דרישת תשלום בהגדרות');
  const spots = await ensureTemplate();
  const st = { ...item.edit, ...e };
  const sentence = sentenceOf(st), prefix = item.edit.prefix;
  const bytes = await makeDemand(spots, { caseNo: item.caseNo, prefix, sentence });
  return { bytes, caseNo: item.caseNo, name: item.name, edit: { ...st, sentence } };
}

// pageNo 0 = all pages (up to 3) stacked on one canvas, so a form that runs onto a second page shows whole
async function drawPreview(bytes, canvas, pageNo = 0) {
  const doc = await pdfjs.getDocument({ data: bytes.slice(0), isEvalSupported: false, ...PDF_OPTS }).promise;
  const nums = pageNo ? [Math.min(pageNo, doc.numPages)] : Array.from({ length: Math.min(doc.numPages, 3) }, (_, i) => i + 1);
  const pages = await Promise.all(nums.map(n => doc.getPage(n)));
  const cssW = canvas.parentElement.clientWidth || canvas.closest('section')?.clientWidth || document.body.clientWidth - 32;
  const scale = (cssW * devicePixelRatio * 1.5) / pages[0].getViewport({ scale: 1 }).width; // extra detail for pinch-zoom
  const vps = pages.map(p => p.getViewport({ scale }));
  const gap = pages.length > 1 ? Math.round(12 * devicePixelRatio) : 0;
  canvas.width = Math.max(...vps.map(v => v.width));
  canvas.height = vps.reduce((h, v) => h + v.height, 0) + gap * (pages.length - 1);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#d6dbe3'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  let y = 0;
  for (let i = 0; i < pages.length; i++) {
    const off = document.createElement('canvas'); off.width = vps[i].width; off.height = vps[i].height;
    await pages[i].render({ canvasContext: off.getContext('2d'), viewport: vps[i] }).promise;
    ctx.drawImage(off, 0, y); y += vps[i].height + gap;
  }
}

let timer;
$('caseNo').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(render, 500); });
$('caseType').addEventListener('input', () => {
  if (!current) return;
  current.caseType = $('caseType').value.trim().replace('״', '"');
  if (current.notice) current.notice.prefix = pay.casePrefix(current.caseType, current.noticeTplPrefix);
  clearTimeout(timer); timer = setTimeout(render, 500);
});
$('splitMode').addEventListener('change', render);
for (const id of ['btnDownload', 'btnNoticeDownload']) $(id).textContent = SAVE_LABEL;
// ---------- drag and drop from the computer: a PDF goes to the form, recordings to transcription ----------
{
  const isAudio = f => f.type.startsWith('audio/') || /\.(opus|ogg|oga|m4a|mp3|wav|aac|amr|weba)$/i.test(f.name);
  const isPdf = f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
  const dropAllowed = () => !$('viewMain').hidden || (!$('viewHistory').hidden && !$('histListWrap').hidden);
  const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
  let depth = 0;
  const overlay = on => { $('dropOverlay').hidden = !on; };
  window.addEventListener('dragenter', e => { if (!hasFiles(e) || !dropAllowed()) return; e.preventDefault(); depth++; overlay(true); });
  window.addEventListener('dragover', e => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = dropAllowed() ? 'copy' : 'none'; });
  window.addEventListener('dragleave', e => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) overlay(false); });
  window.addEventListener('drop', e => {
    if (!hasFiles(e)) return;
    e.preventDefault(); depth = 0; overlay(false);
    if (!dropAllowed()) return;
    const files = [...e.dataTransfer.files];
    const pdf = files.find(isPdf), audio = files.filter(isAudio);
    if (!pdf && !audio.length) { alertStatus('אפשר לגרור רק קובץ PDF או הקלטות.'); return; }
    if ($('viewMain').hidden) { $('viewHistory').hidden = true; $('viewSettings').hidden = true; $('viewMain').hidden = false; }
    const feed = (input, list) => { const dt = new DataTransfer(); list.forEach(f => dt.items.add(f)); input.files = dt.files; input.dispatchEvent(new Event('change')); };
    if (pdf) feed($('filePick'), [pdf]);
    else feed($('audioPick'), audio);
  });
}
$('filePick').addEventListener('change', e => { const f = e.target.files[0]; if (f) handleFile(f); e.target.value = ''; });

const mimeOf = name => /\.docx$/i.test(name) ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : 'application/pdf';

// Expert's notice (Word): fields from the appointment letter, editable, with a text preview of the lines that change.
let noticeTimer = null;
let noticeSpots = null;
async function ensureNoticeSpots() {
  if (!noticeSpots) { const { pages } = await core.readPages(pdfjs, settings.noticeTpl, PDF_OPTS, true); noticeSpots = NP.withMargins(NP.findNoticeSpots(pages), pages); }
  return noticeSpots;
}
const noticeName = caseNo => notice.noticeFileName(caseNo, isPdf(settings.noticeTpl) ? 'pdf' : 'docx', settings.name);
async function makeNotice(f) {
  if (!isPdf(settings.noticeTpl)) return notice.buildNotice(settings.noticeTpl, f);
  await loadFonts();
  const spots = await ensureNoticeSpots();
  return checked(await NP.buildNoticePdf({ PDFLib, fontkit }, settings.noticeTpl, spots, f, serif, settings.noticeColor || NP.NOTICE_BLUE), f, spots.tpl);
}
async function renderNotice(caseNo) {
  noticeOut = null;
  const sec = $('noticeSection');
  if (!settings.noticeTpl) {
    sec.hidden = false; $('noticeBody').hidden = true;
    $('noticeNote').textContent = 'כדי להפיק את ההודעה מטעם המומחית, יש להעלות בהגדרות קובץ PDF של ההודעה (פעם אחת).';
    return;
  }
  if (!caseNo) { sec.hidden = true; return; }
  sec.hidden = false; $('noticeBody').hidden = false; $('noticeNote').textContent = '';
  const pdf = isPdf(settings.noticeTpl);
  const tpl = pdf ? (await ensureNoticeSpots()).tpl : notice.readNoticeTemplate(settings.noticeTpl);
  current.noticeTplPrefix = tpl.prefix;
  const f = current.notice ||= notice.noticeFields({ ...current.parsed, caseNo }, current.caseType, tpl);
  f.caseNo = caseNo;
  $('noticePreview').hidden = pdf;
  const canvas = $('noticeCanvas'); enableZoom(canvas).hidden = !pdf;
  const build = async () => {
    noticeOut = null;
    try {
      noticeOut = { name: noticeName(caseNo), bytes: await makeNotice(f), edit: { ...f } };
    } catch (e) { console.error(e); $('noticeNote').textContent = e.message; $('noticeBody').hidden = true; return; }
    if (pdf) await drawPreview(noticeOut.bytes, canvas, noticeSpots.heading[0].page + 1); else showNoticePreview($('noticePreview'), f);
  };
  const box = $('noticeFields'); box.innerHTML = '';
  for (const [k, label] of [['court', 'בית משפט'], ['judge', 'שופט/ת (כפי שיופיע בכותרת)'], ['judgeShort', "בגוף המכתב: \"לידיעת כב' ...\""]]) {
    const i = Object.assign(document.createElement('input'), { value: f[k] || '', autocomplete: 'off', placeholder: 'לא נמצא במינוי, נא להשלים' });
    i.addEventListener('input', () => {
      f[k] = i.value.trim();
      if (k === 'judge') { f.judgeShort = notice.judgeTitle(f.judge); box.querySelectorAll('input')[2].value = f.judgeShort; }
      clearTimeout(noticeTimer); noticeTimer = setTimeout(async () => { await build(); await saveSession(caseNo); }, 300);
    });
    const l = document.createElement('label'); l.append(label, i); box.append(l);
    if (k === 'judge' && !f.judge && current.parsed.judgeOptions?.length) box.append(judgeSuggestions(i));
  }
  await build();
}
// The judge's name is not certain: the field stays empty, and each reading is offered next to a picture of
// the line in the letter. Nothing is filled until one is tapped.
function judgeSuggestions(input) {
  const wrap = Object.assign(document.createElement('div'), { className: 'suggest' });
  wrap.append(Object.assign(document.createElement('p'), { className: 'warn', textContent: 'שם השופט/ת לא ודאי. השוו לצילום מהמינוי ולחצו כדי לאשר, או הקלידו את השם:' }));
  for (const { name, at } of current.parsed.judgeOptions) {
    const c = document.createElement('canvas');
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: name });
    b.addEventListener('click', () => {
      input.value = name; input.dispatchEvent(new Event('input')); wrap.remove();
      casesView.upsertFromPdf({ ...current.parsed, judge: name }).catch(console.error);
    });
    wrap.append(c, b);
    drawLine(at, c).catch(e => { console.error(e); c.remove(); });
  }
  input.addEventListener('input', () => { if (input.value.trim()) wrap.remove(); });
  return wrap;
}
async function drawLine(at, canvas) {
  const page = await current.doc.getPage(at.page + 1), scale = 3;
  const vp = page.getViewport({ scale }), pad = at.size * 1.2;
  const [x0, y0] = vp.convertToViewportPoint(at.x0 - pad, at.y + at.size + pad * 0.6);
  const [x1, y1] = vp.convertToViewportPoint(at.x1 + pad, at.y - pad * 0.6);
  canvas.width = x1 - x0; canvas.height = y1 - y0;
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: page.getViewport({ scale, offsetX: -x0, offsetY: -y0 }) }).promise;
}
function showNoticePreview(el, f) {
  el.innerHTML = '';
  for (const [t, cls] of notice.noticePreview(f)) { const p = document.createElement('p'); p.textContent = t; if (cls) p.className = 'np-' + cls; el.append(p); }
}

// Notices saved before the fixed naming may carry the template's file name; always share them under the case name.
const outName = o => (o.cat === 'notice'
  ? notice.noticeFileName(o.caseNo || o.name.match(/\d{3,6}-\d{2}-\d{2}/)?.[0] || '', /\.pdf$/i.test(o.name) ? 'pdf' : 'docx', settings.name)
  : o.name);
// Bring notices already saved in the cases to the current name (runs after the settings are loaded).
const fixSavedNoticeNames = () => hist.allItems().then(async items => {
  for (const it of items) if (it.cat === 'notice' && outName(it) !== it.name) await hist.saveItem({ ...it, name: outName(it) });
}).catch(console.error);
// Letters saved before the template's text was really removed may still hide another case's details: re-make them first.
async function freshen(o) {
  if (!['notice', 'demand'].includes(o.cat) || !/\.pdf$/i.test(o.name)) return o;
  try { await checked(o.bytes, { caseNo: o.caseNo }); return o; } catch { /* re-make below */ }
  const upd = { ...o, ...(await regenerate(o, {})) };
  await hist.saveItem(upd);
  return upd;
}
async function shareFiles(list) {
  try { list = await Promise.all(list.map(freshen)); }
  catch (e) { console.error(e); alert(e.message); return; }
  list = list.map(o => ({ ...o, name: outName(o) }));
  for (const o of list) { // sharing moves the case forward in the case list
    const m = o.name.match(/^(טופס ניגוד עניינים|דרישת תשלום|הודעה).*?(\d{3,6}-\d{2}-\d{2})\.(pdf|docx)$/);
    if (m) casesView.onShared(m[2], m[1].startsWith('דרישת') ? 'demand' : 'form').catch(console.error);
  }
  const files = list.map(o => new File([o.bytes], o.name, { type: mimeOf(o.name) }));
  if (navigator.canShare && navigator.canShare({ files })) {
    try { await navigator.share({ files }); } catch (e) { /* cancelled */ }
  } else list.forEach(download);
}
function download(o) {
  o = { ...o, name: outName(o) };
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([o.bytes], { type: mimeOf(o.name) }));
  a.download = o.name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
$('btnShare').addEventListener('click', () => formOut && shareFiles([formOut]));
$('btnDownload').addEventListener('click', () => formOut && download(formOut));
$('btnShareAll').addEventListener('click', () => shareFiles([formOut, noticeOut, ...demandsOut].filter(Boolean)));
$('btnNoticeShare').addEventListener('click', () => noticeOut && shareFiles([noticeOut]));
$('btnNoticeDownload').addEventListener('click', () => noticeOut && download(noticeOut));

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
  if (audio.length) { showSettings(false); setMode('audio'); transcribeFiles(audio.map(x => x.file), { onDone: i => cache.delete(audio[i].req) }); }
  if (pdf) await handleFile(pdf.file);
  return audio.length > 0;
}

casesView.initCases({
  parsePdf: async (bytes, caseNo) => {
    const { pages, scanned } = await core.readPages(pdfjs, bytes, PDF_OPTS);
    const no = caseNo || core.findCaseNumber(pages, core.findFormPage(pages));
    return { parsed: parseCase(pages, no, scanned), parties: pay.parseParties(pages) };
  },
});
$('btnCaseBack').addEventListener('click', () => nav.back());
hist.initHistory({
  regenerate, share: shareFiles, preview: drawPreview, zoom: enableZoom, back: () => nav.back(),
  noticePreview: showNoticePreview, judgeTitle: notice.judgeTitle,
  demandOpts: () => ({
    total: settings.fee * (1 + settings.vat / 100),
    custom: () => settings.customShares || [],
    addCustom: async w => { settings.customShares = [...new Set([...(settings.customShares || []), w])]; await kvSet('customShares', settings.customShares); },
  }),
});

// ---------- start ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
installedVersion().then(v => { pageVersion ??= v; });
showModelStatus();
initTranscribeUI({ quality: () => (settings.txHigh ? 'high' : 'normal') });
await loadSettings();
fixSavedNoticeNames();
showSettings(!settingsReady());
await restoreTranscripts();
await takeSharedFiles();

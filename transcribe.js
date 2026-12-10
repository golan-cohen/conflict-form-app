// Voice-message transcription UI. Audio is decoded and transcribed on the phone only.
import { MODEL } from './model.js';
const $ = id => document.getElementById(id);

// ---------- model status: "up to date" badge and update button ----------
// model-status.json (updated by the monthly check, after Nicole approves) names the latest browser-ready
// Hebrew model and the date of the last check. The model in use is remembered on the device.
const activeModel = () => localStorage.getItem('txModel') || MODEL;
let latestStatus = null, updating = null;

export async function showModelStatus() {
  let st = null;
  try { st = await (await fetch('model-status.json', { cache: 'no-cache' })).json(); } catch { /* offline and never fetched */ }
  if (!st?.latest) return null;
  latestStatus = st;
  const d = new Date(st.checked + 'T00:00:00');
  const when = isNaN(d) ? '' : d.toLocaleDateString('he-IL');
  const stale = !isNaN(d) && (Date.now() - d) / 86400000 > 45;
  const b = $('modelBadge'), t = $('modelBadgeText');
  b.classList.remove('ok', 'new');
  $('btnModelUpdate').hidden = true;
  if (updating) { b.classList.add('new'); }
  else if (updateAvailable()) {
    b.classList.add('new');
    t.textContent = `יש עדכון למודל התמלול: ${st.latest.split('/').pop()}. ההורדה גדולה, עדיף ב-Wi-Fi.`;
    $('btnModelUpdate').hidden = false;
  } else if (stale) t.textContent = `מודל התמלול לא נבדק מאז ${when}.`;
  else { b.classList.add('ok'); t.textContent = `מודל התמלול מעודכן (נבדק ב-${when}).`; }
  b.hidden = false;
  return st;
}
function updateAvailable() { return !!latestStatus?.latest && latestStatus.latest !== activeModel(); }

// Download and load the new model; switch to it only once it works. The old model's files are then removed.
function updateModel() {
  if (updating) return updating;
  const target = latestStatus.latest;
  $('btnModelUpdate').hidden = true;
  $('modelBadgeText').textContent = 'מוריד את העדכון למודל התמלול…';
  updating = new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject, onPartial: () => {} });
    getWorker().postMessage({ type: 'prepare', id, model: target, quality: getQuality() });
  }).then(() => {
    localStorage.setItem('txModel', target);
    updating = null; showModelStatus();
  }, err => {
    updating = null; showModelStatus();
    $('modelBadgeText').textContent = 'העדכון נכשל, ממשיכים עם המודל הנוכחי. ' + err.message;
    throw err;
  });
  return updating;
}

// When recordings arrive while an update is available: ask whether to update first.
function askUpdateFirst() {
  return new Promise(resolve => {
    const box = $('txChoice'); box.hidden = false;
    box.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const done = v => { box.hidden = true; $('btnUpdateFirst').onclick = $('btnUseCurrent').onclick = null; resolve(v); };
    $('btnUpdateFirst').onclick = () => done(true);
    $('btnUseCurrent').onclick = () => done(false);
  });
}

// ---------- saved transcripts: kept on the phone until "ניקוי", so separate shares add up ----------
const TXDB = 'coi-transcripts';
function txdb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(TXDB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('items', { keyPath: 'id', autoIncrement: true });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function txSave(rec) { const db = await txdb(); return new Promise((r, j) => { const t = db.transaction('items', 'readwrite'); t.objectStore('items').add(rec); t.oncomplete = r; t.onerror = () => j(t.error); }); }
async function txAll() { const db = await txdb(); return new Promise(r => { const q = db.transaction('items').objectStore('items').getAll(); q.onsuccess = () => r(q.result || []); q.onerror = () => r([]); }); }
async function txClear() { const db = await txdb(); return new Promise(r => { const t = db.transaction('items', 'readwrite'); t.objectStore('items').clear(); t.oncomplete = r; }); }

export async function restoreTranscripts() {
  let recs = [];
  try { recs = await txAll(); } catch { return; }
  if (!recs.length) return;
  $('tx').hidden = false;
  for (const rec of recs) {
    const ui = addItem({ name: rec.name });
    ui.text.textContent = rec.text;
    ui.state.textContent = `${fmtDur(rec.dur)} דק'`;
    ui.btn.disabled = !rec.text;
    if (rec.text) { ui.words = timeWords(rec.chunks, rec.text, rec.dur); markConfidence(ui.words, rec.conf); renderWords(ui); attachPlayer(ui, rec.audio); }
  }
  $('btnCopyAll').hidden = recs.length < 2; $('btnPlayAll').hidden = false;
  status(`${recs.length === 1 ? 'תמלול שמור אחד' : recs.length + ' תמלולים שמורים'}. אפשר לשתף עוד הקלטות והן יתווספו לרשימה.`);
}

const AUDIO_EXT = /\.(opus|ogg|oga|m4a|mp3|aac|wav|amr|webm|3gp|flac)$/i;

export function isAudio(file) {
  return (file.type || '').startsWith('audio/') || AUDIO_EXT.test(file.name || '') ||
    /ogg|opus/.test(file.type || '');
}

let worker = null;
const pending = new Map(); // id -> { resolve, reject, onPartial }
let queue = Promise.resolve();
let nextId = 1;

let lastLoadMs = 0;
const ENGINE_HE = { gpu16: 'מעבד גרפי', gpu: 'מעבד גרפי', cpu: 'מעבד רגיל', cloud: 'ענן (ElevenLabs)' };
// ---------- background: keep working when the app is left, and notify when done ----------
const canNotify = () => 'Notification' in window && 'serviceWorker' in navigator;
function showNotifyOffer() {
  const box = $('txNotify');
  if (!canNotify() || Notification.permission === 'granted') { box.hidden = true; return; }
  box.hidden = false;
  if (Notification.permission === 'denied') {
    box.querySelector('p').textContent = 'ההתראות לאפליקציה חסומות. אפשר להפעיל אותן בהגדרות הטלפון (אפליקציות, ניגוד עניינים, התראות).';
    $('btnTxNotify').hidden = true;
  }
}
async function notifyDone(items) {
  if (!canNotify() || Notification.permission !== 'granted' || !document.hidden) return;
  const texts = items.map(it => it.ui.text.textContent.trim()).filter(Boolean);
  const title = items.length > 1 ? `${items.length} תמלולים מוכנים` : 'התמלול מוכן';
  const body = texts.length ? texts[0].slice(0, 120) + (texts[0].length > 120 ? '…' : '') : 'לא זוהה דיבור.';
  try {
    const reg = await navigator.serviceWorker.ready;
    await reg.showNotification(title, { body, tag: 'coi-tx', renotify: true, icon: 'icon-192.png', badge: 'icon-192.png', lang: 'he', dir: 'rtl' });
  } catch (err) { console.warn(err); }
}
// Holding a lock while transcribing tells the browser the page is busy, so it is less likely to freeze it in the background.
const holdLock = fn => (navigator.locks ? navigator.locks.request('coi-transcribe', fn) : fn());

function status(msg) { $('txStatus').textContent = msg; if (updating) $('modelBadgeText').textContent = msg; }
const mb = n => (n / 1048576).toFixed(0);

function getWorker() {
  if (worker) return worker;
  worker = new Worker('whisper-worker.js', { type: 'module' });
  worker.onmessage = e => {
    const m = e.data, p = pending.get(m.id);
    if (m.type === 'loading') status(m.cached ? 'טוען את מודל התמלול מהטלפון (בלי הורדה)…' : 'טוען את מודל התמלול…');
    else if (m.type === 'download') {
      const pct = m.total ? Math.min(100, Math.round(100 * m.loaded / m.total)) : 0;
      if (m.cached) status(`טוען את מודל התמלול מהטלפון (בלי הורדה): ${pct}%`);
      else status(m.total ? `מוריד את מודל התמלול (פעם ראשונה בלבד): ${mb(m.loaded)} מתוך ${mb(m.total)} MB` : `מוריד את מודל התמלול: ${mb(m.loaded)} MB`);
    } else if (m.type === 'ready') { lastLoadMs = m.loadMs || 0; status(`${m.quality === 'high' ? 'מודל דיוק גבוה מוכן' : 'המודל מוכן'} (${ENGINE_HE[m.engine] || ''}, טעינה ${Math.round(m.loadMs / 1000)} שנ').`); }
    else if (m.type === 'partial' && p) p.onPartial(m.text);
    else if (m.type === 'prepared' && p) { pending.delete(m.id); p.resolve(); }
    else if (m.type === 'result' && p) { pending.delete(m.id); p.resolve({ text: m.text, chunks: m.chunks || [], conf: m.words || [], engine: m.engine }); }
    else if (m.type === 'error' && p) { pending.delete(m.id); p.reject(new Error(m.message)); }
  };
  worker.onerror = e => {
    for (const p of pending.values()) p.reject(new Error(e.message || 'worker error'));
    pending.clear(); worker = null;
  };
  return worker;
}

// Decode any audio format the browser knows (WhatsApp sends Ogg/Opus) to 16 kHz mono samples.
async function decode(file) {
  const buf = await file.arrayBuffer();
  const ctx = new OfflineAudioContext(1, 1, 16000);
  const audio = await ctx.decodeAudioData(buf);
  if (audio.numberOfChannels === 1) return audio.getChannelData(0);
  const out = new Float32Array(audio.length);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const d = audio.getChannelData(c);
    for (let i = 0; i < d.length; i++) out[i] += d[i] / audio.numberOfChannels;
  }
  return out;
}

function runOne(samples, onPartial) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject, onPartial });
    getWorker().postMessage({ type: 'transcribe', id, audio: samples, quality: getQuality(), model: activeModel() }, [samples.buffer]);
  });
}

// ---------- cloud transcription (ElevenLabs Scribe), only when turned on in Settings with the user's own key ----------
// The recording is sent to ElevenLabs; if that fails (no internet, monthly quota used up, bad key) the phone takes over.
async function runCloud(file, key) {
  let last = null;
  for (const model of ['scribe_v3', 'scribe_v2']) {
    const fd = new FormData();
    fd.append('model_id', model);
    fd.append('file', file, file.name || 'audio.ogg');
    fd.append('language_code', 'heb');
    fd.append('tag_audio_events', 'false');
    fd.append('timestamps_granularity', 'word');
    const r = await fetch('https://api.elevenlabs.io/v1/speech-to-text', { method: 'POST', headers: { 'xi-api-key': key }, body: fd });
    if (r.ok) {
      const j = await r.json();
      const ws = (j.words || []).filter(w => w.type === 'word' && w.text?.trim());
      return {
        text: (j.text || '').trim(),
        chunks: ws.map(w => ({ text: w.text.trim(), start: w.start ?? null, end: w.end ?? null })),
        conf: ws.filter(w => typeof w.logprob === 'number').map(w => ({ w: w.text.trim(), p: Math.exp(w.logprob) })),
        engine: 'cloud',
      };
    }
    let msg = ''; try { const e = await r.json(); msg = e.detail?.message || e.detail?.status || JSON.stringify(e.detail || e); } catch { /* ignore */ }
    last = new Error(r.status === 401 ? `מפתח לא תקין או שהמכסה החודשית נגמרה (${msg})` : `${r.status} ${msg}`);
    if (r.status !== 400 && r.status !== 422) break; // only an unknown model is worth retrying with the older one
  }
  throw last;
}

function fmtDur(s) { s = Math.round(s); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }

function addItem(file) {
  const li = document.createElement('li');
  li.innerHTML = '<div class="txhead"><span class="txname"></span><button type="button" class="copy" disabled>העתקה</button></div><p class="txstate note"></p><audio controls controlslist="noplaybackrate nodownload" preload="metadata" hidden></audio><div class="txtext" dir="rtl"></div>';
  li.querySelector('.txname').textContent = file.name || 'הודעה קולית';
  $('txList').appendChild(li);
  const text = li.querySelector('.txtext'), state = li.querySelector('.txstate'), btn = li.querySelector('.copy');
  const audio = li.querySelector('audio');
  btn.addEventListener('click', () => copy(text.textContent, btn));
  return { li, text, state, btn, audio, words: [] };
}

// ---------- karaoke: play the recording and highlight the word being spoken ----------
// Whisper gives a start/end time per phrase; inside a phrase, time is split between words by their length.
function timeWords(chunks, text, dur) {
  let segs = chunks.filter(c => c.text && c.text.trim()).map(c => ({ ...c }));
  // timestamps that are missing, out of order or past the end are not trusted: spread the words over the whole clip
  const bad = segs.some((c, i) => c.start != null && (c.start > dur + 1 || (i && segs[i - 1].start != null && c.start < segs[i - 1].start)));
  if (!segs.length || bad) segs = [{ text: segs.length ? segs.map(c => c.text).join(' ') : text, start: 0, end: dur }];
  segs.forEach((c, i) => {
    if (c.start == null) c.start = i ? (segs[i - 1].end ?? 0) : 0;
    if (c.end == null || c.end <= c.start) c.end = segs[i + 1]?.start ?? dur;
    c.end = Math.min(Math.max(c.end, c.start + 0.1), Math.max(dur, c.start + 0.1));
  });
  const words = [];
  for (const seg of segs) {
    const ws = seg.text.trim().split(/\s+/);
    const wt = ws.map(w => w.replace(/[^\p{L}\p{N}]/gu, '').length + 2);
    const total = wt.reduce((a, b) => a + b, 0);
    let t = seg.start;
    ws.forEach((w, i) => { const len = (seg.end - seg.start) * wt[i] / total; words.push({ w, start: t, end: t + len }); t += len; });
  }
  return words;
}

function renderWords(ui) {
  ui.text.textContent = '';
  ui.words.forEach((wd, i) => {
    if (i) ui.text.appendChild(document.createTextNode(' '));
    const sp = document.createElement('span'); sp.className = wd.p != null && wd.p < LOW ? 'w low' : 'w'; sp.textContent = wd.w; wd.el = sp;
    if (wd.p != null) sp.title = `ביטחון ${Math.round(wd.p * 100)}%`;
    sp.addEventListener('click', () => { stopOthers(ui); ui.audio.currentTime = Math.max(0, wd.start - 1); ui.next = null; ui.audio.play().catch(() => {}); });
    ui.text.appendChild(sp);
  });
}

const players = new Set();
let rate = Number(localStorage.getItem('txRate')) || 1; // faster only: 1x to 2x
function setRate(r) {
  rate = r; localStorage.setItem('txRate', String(r));
  for (const p of players) p.audio.playbackRate = r;
  document.querySelectorAll('.speed button').forEach(b => b.classList.toggle('on', Number(b.dataset.rate) === r));
}
function stopOthers(ui) { for (const p of players) if (p !== ui && !p.audio.paused) p.audio.pause(); }

function attachPlayer(ui, file) {
  ui.audio.src = URL.createObjectURL(file);
  ui.audio.playbackRate = rate; ui.audio.defaultPlaybackRate = rate;
  ui.audio.hidden = false;
  players.add(ui);
  let raf = 0, cur = -1;
  const paint = () => {
    const t = ui.audio.currentTime, ws = ui.words;
    let k = -1;
    for (let i = 0; i < ws.length; i++) { if (ws[i].start <= t) k = i; else break; }
    if (ui.audio.ended) k = ws.length;
    if (k !== cur) {
      ws.forEach((wd, i) => { wd.el.classList.toggle('past', i < k); wd.el.classList.toggle('cur', i === k); });
      cur = k;
      const el = ws[k]?.el;
      if (el) { const r = el.getBoundingClientRect(); if (r.top < 60 || r.bottom > innerHeight - 40) el.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
    }
  };
  const loop = () => { paint(); if (!ui.audio.paused) raf = requestAnimationFrame(loop); };
  ui.audio.addEventListener('play', () => { if (ui.audio.playbackRate !== rate) ui.audio.playbackRate = rate; stopOthers(ui); ui.li.classList.add('playing'); cancelAnimationFrame(raf); loop(); });
  ui.audio.addEventListener('pause', () => { cancelAnimationFrame(raf); paint(); ui.li.classList.remove('playing'); });
  ui.audio.addEventListener('seeked', paint);
  ui.audio.addEventListener('ended', () => {
    ui.li.classList.remove('playing');
    ui.words.forEach(wd => { wd.el.classList.remove('cur'); wd.el.classList.add('past'); });
    if (ui.next) { ui.next.audio.currentTime = 0; ui.next.audio.play().catch(() => {}); }
  });
}

// Mark words the model was unsure about. conf comes from the decoder, in the same order as the text.
const LOW = 0.6;
const norm = w => w.replace(/[^\p{L}\p{N}]/gu, '');
function markConfidence(words, conf) {
  let j = 0;
  for (const wd of words) {
    const n = norm(wd.w); if (!n) continue;
    for (let k = j; k < Math.min(conf.length, j + 40); k++) {
      if (norm(conf[k].w) === n) { wd.p = conf[k].p; j = k + 1; break; }
    }
  }
}

// Play a batch of messages one after another.
function playInOrder(uis) {
  uis = uis.filter(u => u.words.length && u.audio.src);
  uis.forEach((u, i) => { u.next = uis[i + 1] || null; });
  if (!uis.length) return;
  uis.forEach(u => { u.words.forEach(wd => wd.el.classList.remove('past', 'cur')); });
  uis[0].audio.currentTime = 0;
  uis[0].audio.play().catch(() => status('לחצי על "ניגון לפי הסדר" כדי לשמוע עם הדגשה.'));
  uis[0].li.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
let lastBatch = [];
let gen = 0; // bumped by "ניקוי": work started before it must not save or show anything

async function copy(t, btn) {
  try { await navigator.clipboard.writeText(t); } catch { return; }
  const old = btn.textContent; btn.textContent = 'הועתק ✓'; setTimeout(() => { btn.textContent = old; }, 1500);
}

export function transcribeFiles(files, opts = {}) {
  $('tx').hidden = false;
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  const items = files.map(f => ({ file: f, ui: addItem(f) }));
  for (const it of items) it.ui.state.textContent = 'ממתין…';
  $('tx').scrollIntoView({ behavior: 'smooth', block: 'start' });
  showNotifyOffer();
  const g = gen;
  queue = queue.then(() => holdLock(async () => {
    if (g !== gen) return;
    // check for a model update on every transcription
    await Promise.race([showModelStatus(), new Promise(r => setTimeout(r, 3000))]);
    if (updateAvailable() && !updating && !getCloudKey()) {
      status('יש עדכון למודל התמלול.');
      if (await askUpdateFirst()) { try { await updateModel(); } catch { /* keep the current model */ } }
    }
    if (updating) { try { await updating; } catch { /* keep the current model */ } }
    for (const [i, { file, ui }] of items.entries()) {
      if (g !== gen) return; // cleared meanwhile
      try {
        ui.state.textContent = 'מפענח את הקובץ…';
        const samples = await decode(file);
        const dur = samples.length / 16000;
        const t0 = Date.now(); lastLoadMs = 0;
        ui.state.textContent = `מתמלל (${fmtDur(dur)} דק')…`;
        const tick = setInterval(() => { ui.state.textContent = `מתמלל (${fmtDur(dur)} דק')… ${Math.round((Date.now() - t0) / 1000)} שנ'`; }, 1000);
        let res = null;
        try {
          const key = getCloudKey();
          if (key) {
            try { res = await runCloud(file, key); }
            catch (err) { console.warn(err); status(`התמלול בענן נכשל: ${err.message}. מתמלל בטלפון.`); }
          }
          if (!res) res = await runOne(samples, t => { ui.text.textContent = t.replace(/<\|[\d.]+\|>/g, ''); });
        } finally { clearInterval(tick); }
        const text = res.text;
        ui.text.textContent = text || '';
        if (text) { ui.words = timeWords(res.chunks, text, dur); markConfidence(ui.words, res.conf); renderWords(ui); attachPlayer(ui, file); }
        const work = Math.round((Date.now() - t0 - lastLoadMs) / 1000), load = Math.round(lastLoadMs / 1000);
        ui.state.textContent = (text ? `${fmtDur(dur)} דק'` : 'לא זוהה דיבור.') + ` · תמלול ${work} שנ'` + (load ? ` + טעינת מודל ${load} שנ'` : '') + ` · ${ENGINE_HE[res.engine] || ''}`;
        ui.btn.disabled = !text;
        if (g !== gen) return;
        try { await txSave({ name: file.name, text: text || '', chunks: res.chunks, conf: res.conf, dur, audio: file, t: Date.now() }); } catch (err) { console.warn(err); }
      } catch (err) {
        console.error(err);
        ui.state.textContent = 'שגיאה: ' + err.message;
      }
      try { await opts.onDone?.(i); } catch { /* ignore */ }
      if (items.length > 1) status(`הסתיימו ${i + 1} מתוך ${items.length}.`);
    }
    status('התמלול הסתיים.');
    $('btnCopyAll').hidden = $('txList').children.length < 2;
    lastBatch = items.map(it => it.ui);
    $('btnPlayAll').hidden = false;
    await notifyDone(items);
    if (!document.hidden) playInOrder(lastBatch);
    else document.addEventListener('visibilitychange', () => { if (g === gen) playInOrder(lastBatch); }, { once: true }); // play when the app is opened again
  }));
}

let getQuality = () => 'normal';
let getCloudKey = () => null;
export function initTranscribeUI(opts = {}) {
  if (opts.quality) getQuality = opts.quality;
  if (opts.cloudKey) getCloudKey = opts.cloudKey;
  document.querySelectorAll('.speed button').forEach(b => b.addEventListener('click', () => setRate(Number(b.dataset.rate))));
  setRate(rate);
  $('audioPick').addEventListener('change', e => {
    const fs = [...e.target.files]; e.target.value = '';
    if (fs.length) transcribeFiles(fs);
  });
  $('btnCopyAll').addEventListener('click', e => {
    const all = [...$('txList').querySelectorAll('.txtext')].map(d => d.textContent.trim()).filter(Boolean).join('\n\n');
    copy(all, e.currentTarget);
  });
  // wait for any transcription in progress, so the model isn't swapped in the middle of one
  $('btnModelUpdate').addEventListener('click', () => { $('btnModelUpdate').hidden = true; queue = queue.then(() => updateModel().catch(() => {})); });
  $('btnTxNotify').addEventListener('click', async () => {
    try { await Notification.requestPermission(); } catch { /* ignore */ }
    showNotifyOffer();
  });
  $('btnPlayAll').addEventListener('click', () => playInOrder(lastBatch.length ? lastBatch : [...players]));
  $('btnClearTx').addEventListener('click', async () => {
    gen++;
    for (const p of players) { p.audio.pause(); URL.revokeObjectURL(p.audio.src); }
    players.clear(); lastBatch = [];
    // delete saved transcripts and any shared recordings still waiting in the queue
    try { await txClear(); } catch (err) { console.warn(err); }
    try { const c = await caches.open('coi-shared'); for (const k of await c.keys()) await c.delete(k); } catch (err) { console.warn(err); }
    $('txList').innerHTML = ''; $('tx').hidden = true; $('btnPlayAll').hidden = true; status('');
  });
}

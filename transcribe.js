// Voice-message transcription UI. Audio is decoded and transcribed on the phone only.
const $ = id => document.getElementById(id);
const AUDIO_EXT = /\.(opus|ogg|oga|m4a|mp3|aac|wav|amr|webm|3gp|flac)$/i;

export function isAudio(file) {
  return (file.type || '').startsWith('audio/') || AUDIO_EXT.test(file.name || '') ||
    /ogg|opus/.test(file.type || '');
}

let worker = null;
const pending = new Map(); // id -> { resolve, reject, onPartial }
let queue = Promise.resolve();
let nextId = 1;

function status(msg) { $('txStatus').textContent = msg; }
const mb = n => (n / 1048576).toFixed(0);

function getWorker() {
  if (worker) return worker;
  worker = new Worker('whisper-worker.js', { type: 'module' });
  worker.onmessage = e => {
    const m = e.data, p = pending.get(m.id);
    if (m.type === 'loading') status('טוען את מודל התמלול…');
    else if (m.type === 'download') {
      status(m.total ? `מוריד את מודל התמלול (פעם ראשונה בלבד): ${mb(m.loaded)} מתוך ${mb(m.total)} MB` : `מוריד את מודל התמלול: ${mb(m.loaded)} MB`);
    } else if (m.type === 'ready') status(m.device === 'webgpu' ? 'המודל מוכן (מעבד גרפי).' : 'המודל מוכן.');
    else if (m.type === 'partial' && p) p.onPartial(m.text);
    else if (m.type === 'result' && p) { pending.delete(m.id); p.resolve(m.text); }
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
    getWorker().postMessage({ type: 'transcribe', id, audio: samples }, [samples.buffer]);
  });
}

function fmtDur(s) { s = Math.round(s); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }

function addItem(file) {
  const li = document.createElement('li');
  li.innerHTML = '<div class="txhead"><span class="txname"></span><button type="button" class="copy" disabled>העתקה</button></div><p class="txstate note"></p><div class="txtext" dir="rtl"></div>';
  li.querySelector('.txname').textContent = file.name || 'הודעה קולית';
  $('txList').appendChild(li);
  const text = li.querySelector('.txtext'), state = li.querySelector('.txstate'), btn = li.querySelector('.copy');
  btn.addEventListener('click', () => copy(text.textContent, btn));
  return { li, text, state, btn };
}

async function copy(t, btn) {
  try { await navigator.clipboard.writeText(t); } catch { return; }
  const old = btn.textContent; btn.textContent = 'הועתק ✓'; setTimeout(() => { btn.textContent = old; }, 1500);
}

export function transcribeFiles(files) {
  $('tx').hidden = false;
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  const items = files.map(f => ({ file: f, ui: addItem(f) }));
  for (const it of items) it.ui.state.textContent = 'ממתין…';
  $('tx').scrollIntoView({ behavior: 'smooth', block: 'start' });
  queue = queue.then(async () => {
    for (const [i, { file, ui }] of items.entries()) {
      try {
        ui.state.textContent = 'מפענח את הקובץ…';
        const samples = await decode(file);
        const dur = samples.length / 16000;
        const t0 = Date.now();
        ui.state.textContent = `מתמלל (${fmtDur(dur)} דק')…`;
        const tick = setInterval(() => { ui.state.textContent = `מתמלל (${fmtDur(dur)} דק')… ${Math.round((Date.now() - t0) / 1000)} שנ'`; }, 1000);
        let text;
        try { text = await runOne(samples, t => { ui.text.textContent = t; }); }
        finally { clearInterval(tick); }
        ui.text.textContent = text || '';
        ui.state.textContent = text ? `${fmtDur(dur)} דק'` : 'לא זוהה דיבור.';
        ui.btn.disabled = !text;
      } catch (err) {
        console.error(err);
        ui.state.textContent = 'שגיאה: ' + err.message;
      }
      if (items.length > 1) status(`הסתיימו ${i + 1} מתוך ${items.length}.`);
    }
    status('התמלול הסתיים.');
    $('btnCopyAll').hidden = $('txList').children.length < 2;
  });
}

export function initTranscribeUI() {
  $('audioPick').addEventListener('change', e => {
    const fs = [...e.target.files]; e.target.value = '';
    if (fs.length) transcribeFiles(fs);
  });
  $('btnCopyAll').addEventListener('click', e => {
    const all = [...$('txList').querySelectorAll('.txtext')].map(d => d.textContent.trim()).filter(Boolean).join('\n\n');
    copy(all, e.currentTarget);
  });
  $('btnClearTx').addEventListener('click', () => { $('txList').innerHTML = ''; $('tx').hidden = true; status(''); });
}

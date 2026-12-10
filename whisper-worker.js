// Speech-to-text worker. Runs Whisper (Hebrew fine-tune by ivrit.ai) inside the browser.
// The only network traffic is the one-time download of the model files from huggingface.co.
// Audio is passed in as raw samples from the page and never leaves this worker.
import { pipeline, env, WhisperTextStreamer, LogitsProcessor, LogitsProcessorList } from './vendor/transformers/transformers.min.js';

import { MODEL } from './model.js';

env.allowLocalModels = false;
env.useBrowserCache = true; // model files are kept in Cache Storage ("transformers-cache") after the first download
env.backends.onnx.wasm.wasmPaths = new URL('./vendor/transformers/', self.location.href).href;
env.backends.onnx.wasm.proxy = false;
// CPU path: use most cores (needs cross-origin isolation, which the service worker provides)
if (self.crossOriginIsolated) env.backends.onnx.wasm.numThreads = Math.min(8, Math.max(1, (navigator.hardwareConcurrency || 4) - 1));

let asr = null, device = null, loading = null, quality = null, model = MODEL;

// Engines, fastest first: GPU with half precision, GPU, CPU.
async function pickEngine() {
  try {
    if (self.navigator?.gpu) {
      const a = await navigator.gpu.requestAdapter();
      if (a) return a.features.has('shader-f16') ? 'gpu16' : 'gpu';
    }
  } catch { /* no WebGPU */ }
  return 'cpu';
}
const DEVICE = { gpu16: 'webgpu', gpu: 'webgpu', cpu: 'wasm' };
const FALLBACK = { gpu16: 'gpu', gpu: 'cpu' };

// "model" is the encoder's session name in transformers.js v4; "encoder_model" is its file name. Give both.
const dt = (enc, dec) => ({ model: enc, encoder_model: enc, decoder_model_merged: dec });
const DTYPES = {
  normal: { gpu16: dt('q4f16', 'q4f16'), gpu: dt('q4', 'q4'), cpu: dt('q4', 'q4') },  // ~560 / ~760 MB
  high: { gpu16: dt('fp16', 'fp16'), gpu: dt('q8', 'q8'), cpu: dt('q8', 'q8') },     // ~1.6 / ~1.1 GB, fewer errors
};
const SUFFIX = { q4f16: '_q4f16', q4: '_q4', fp16: '_fp16', q8: '_quantized' };

async function isCached(d, m) {
  try {
    const want = [`encoder_model${SUFFIX[d.encoder_model]}.onnx`, `decoder_model_merged${SUFFIX[d.decoder_model_merged]}.onnx`];
    const have = new Set((await (await caches.open('transformers-cache')).keys())  .filter(r => r.url.includes(`/${m}/`)).map(r => r.url.split('/').pop()));
    return want.every(f => have.has(f));
  } catch { return false; }
}

// Keep only the files of the model and mode in use, so the phone doesn't store two copies.
async function dropOtherModelFiles(d, m) {
  try {
    const keep = [`encoder_model${SUFFIX[d.encoder_model]}.onnx`, `decoder_model_merged${SUFFIX[d.decoder_model_merged]}.onnx`];
    const c = await caches.open('transformers-cache');
    for (const r of await c.keys()) {
      const f = r.url.split('/').pop();
      if (!r.url.includes('/resolve/')) continue; // only model files from huggingface.co
      if (!r.url.includes(`/${m}/`) || (/\.onnx(_data)?$/.test(f) && !keep.includes(f))) await c.delete(r);
    }
  } catch (err) { console.warn(err); }
}

function progressReporter(cached) {
  const files = new Map();
  let last = 0;
  return p => {
    if (p.status === 'progress' && p.file) {
      files.set(p.file, { loaded: p.loaded || 0, total: p.total || 0 });
      const now = Date.now();
      if (now - last < 250) return;
      last = now;
      let loaded = 0, total = 0;
      for (const f of files.values()) { loaded += f.loaded; total += f.total; }
      postMessage({ type: 'download', loaded, total, cached });
    }
  };
}

let engine = null;
async function load(q, m, forceEngine) {
  quality = q; model = m;
  engine = forceEngine || await pickEngine();
  device = DEVICE[engine];
  const d = DTYPES[q][engine], t0 = Date.now();
  // Model files already saved on the device are read from there; transformers.js still reports
  // progress while reading them, so tell the page whether this is a real download.
  const cached = await isCached(d, m);
  postMessage({ type: 'loading', device, engine, cached });
  try {
    asr = await pipeline('automatic-speech-recognition', m, { device, dtype: d, progress_callback: progressReporter(cached) });
  } catch (err) {
    if (FALLBACK[engine]) { console.warn(`${engine} failed, trying ${FALLBACK[engine]}`, err); return load(q, m, FALLBACK[engine]); }
    throw err;
  }
  postMessage({ type: 'ready', device, engine, quality: q, model: m, loadMs: Date.now() - t0 });
  dropOtherModelFiles(d, m);
}

// ---------- word confidence ----------
// Records, for every generated text token, the probability the model gave it (among text tokens only).
class ConfidenceRecorder extends LogitsProcessor {
  constructor(textVocab) { super(); this.textVocab = textVocab; this.windows = []; this.prev = null; this.lastLen = 0; }
  _call(inputIds, logits) {
    const ids = inputIds[0], data = logits[0].data;
    if (ids.length <= this.lastLen) { this.windows.push([]); this.prev = null; } // a new 30 s window started
    if (!this.windows.length) this.windows.push([]);
    if (this.prev) { const tok = Number(ids[ids.length - 1]); if (tok < this.textVocab) this.windows.at(-1).push({ tok, p: this.prev[tok] ?? 0 }); }
    let max = -Infinity; for (let i = 0; i < this.textVocab; i++) if (data[i] > max) max = data[i];
    let sum = 0; const pr = new Float32Array(this.textVocab);
    for (let i = 0; i < this.textVocab; i++) { pr[i] = Math.exp(data[i] - max); sum += pr[i]; }
    for (let i = 0; i < this.textVocab; i++) pr[i] /= sum;
    this.prev = pr; this.lastLen = ids.length;
    return logits;
  }
}
// Whisper's generate() pushes its own processors into the list on every 30 s window; keep one of each kind.
class DedupList extends LogitsProcessorList {
  push(p) { const i = this.processors.findIndex(q => q.constructor === p.constructor); if (i >= 0) this.processors[i] = p; else super.push(p); }
}
// Turn recorded tokens into words with the lowest token probability inside each word.
function confidenceWords(windows) {
  const out = [];
  for (const toks of windows) {
    let committed = '', probs = [], pend = 1, ids = [];
    for (const { tok, p } of toks) {
      ids.push(tok); pend = Math.min(pend, p);
      const t = asr.tokenizer.decode(ids, { skip_special_tokens: true });
      if (t.endsWith('\uFFFD') || !t.startsWith(committed)) continue; // incomplete Hebrew character, wait for next token
      for (let i = committed.length; i < t.length; i++) probs.push(pend);
      committed = t; pend = 1;
    }
    const re = /\S+/g; let m;
    while ((m = re.exec(committed))) out.push({ w: m[0], p: Math.min(...probs.slice(m.index, m.index + m[0].length)) });
  }
  return out;
}

// Whisper sometimes loops on silence or noise ("שירה ושירה ושירה ..."). Keep one copy of any word or
// short phrase that loops (a word 6+ times, a phrase 4+ times in a row).
function collapseRepeats(text) {
  // the model emits invisible direction marks (U+202B etc.); they break copy/paste and word matching
  text = text.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
  let w = text.trim().split(/\s+/);
  for (let n = 1; n <= 4; n++) {
    const out = [];
    for (let i = 0; i < w.length;) {
      let reps = 1;
      const same = (a, b) => { for (let k = 0; k < n; k++) if (w[a + k] !== w[b + k]) return false; return true; };
      while (i + (reps + 1) * n <= w.length && same(i, i + reps * n)) reps++;
      if (reps >= (n === 1 ? 6 : 4)) { out.push(...w.slice(i, i + n)); i += reps * n; } else { out.push(w[i]); i++; }
    }
    w = out;
  }
  return w.join(' ');
}

async function transcribe(id, audio) {
  let partial = '';
  const opts = { language: 'hebrew', task: 'transcribe', chunk_length_s: 30, stride_length_s: 5, return_timestamps: true };
  try {
    opts.streamer = new WhisperTextStreamer(asr.tokenizer, {
      skip_prompt: true,
      callback_function: t => { partial += t.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ''); postMessage({ type: 'partial', id, text: partial }); },
    });
  } catch { /* streaming is optional */ }
  const eot = asr.tokenizer.model?.tokens_to_ids?.get?.('<|endoftext|>') ?? asr.tokenizer.convert_tokens_to_ids?.('<|endoftext|>') ?? 50257;
  const rec = new ConfidenceRecorder(eot);
  opts.logits_processor = new DedupList(); opts.logits_processor.push(rec);
  let out;
  try { out = await asr(audio, opts); }
  catch (err) {
    // transformers.js fails to merge timestamps when a 30 s window holds no words (e.g. long silence):
    // retry without timestamps; the karaoke then spreads the words over the clip
    if (!/token_ids/.test(String(err?.message))) throw err;
    console.warn('retrying without timestamps', err);
    rec.windows = []; rec.prev = null; rec.lastLen = 0;
    const { return_timestamps, streamer, ...rest } = opts;
    out = await asr(audio, rest);
  }
  let words = [];
  try { words = confidenceWords(rec.windows); } catch (err) { console.warn('confidence failed', err); }
  const o = Array.isArray(out) ? out[0] : out;
  const text = collapseRepeats(o.text || '');
  // segments with [start, end] seconds, used for karaoke-style highlighting during playback
  const chunks = (o.chunks || []).map(c => ({ text: collapseRepeats(c.text || ''), start: c.timestamp?.[0] ?? null, end: c.timestamp?.[1] ?? null }));
  postMessage({ type: 'result', id, text, chunks, words, engine });
}

self.onmessage = async e => {
  const m = e.data;
  try {
    if (m.type === 'transcribe' || m.type === 'prepare') {
      const q = m.quality === 'high' ? 'high' : 'normal', want = m.model || MODEL;
      if (loading) { try { await loading; } catch { /* retried below */ } }
      if (asr && (quality !== q || model !== want)) { await asr.dispose?.(); asr = null; loading = null; }
      if (!asr) { loading = load(q, want); await loading; }
      if (m.type === 'prepare') postMessage({ type: 'prepared', id: m.id });
      else await transcribe(m.id, m.audio);
    }
  } catch (err) {
    console.error(err);
    if (!asr) loading = null;
    postMessage({ type: 'error', id: m.id, message: String(err?.message || err) });
  }
};

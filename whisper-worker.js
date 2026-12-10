// Speech-to-text worker. Runs Whisper (Hebrew fine-tune by ivrit.ai) inside the browser.
// The only network traffic is the one-time download of the model files from huggingface.co.
// Audio is passed in as raw samples from the page and never leaves this worker.
import { pipeline, env, WhisperTextStreamer, LogitsProcessor, LogitsProcessorList } from './vendor/transformers/transformers.min.js';

const MODEL = 'ivrit-ai/whisper-large-v3-turbo-onnx';

env.allowLocalModels = false;
env.useBrowserCache = true; // model files are kept in Cache Storage ("transformers-cache") after the first download
env.backends.onnx.wasm.wasmPaths = new URL('./vendor/transformers/', self.location.href).href;
env.backends.onnx.wasm.proxy = false;

let asr = null, device = null, loading = null;

async function pickDevice() {
  try {
    if (self.navigator?.gpu) {
      const a = await navigator.gpu.requestAdapter();
      if (a && a.features.has('shader-f16')) return 'webgpu';
    }
  } catch { /* no WebGPU */ }
  return 'wasm';
}

// "model" is the encoder's session name in transformers.js v4; "encoder_model" is its file name. Give both.
const DTYPES = {
  webgpu: { model: 'q4f16', encoder_model: 'q4f16', decoder_model_merged: 'q4f16' },
  wasm: { model: 'q4', encoder_model: 'q4', decoder_model_merged: 'q4' },
};

function progressReporter() {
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
      postMessage({ type: 'download', loaded, total });
    }
  };
}

async function load(forceDevice) {
  device = forceDevice || await pickDevice();
  postMessage({ type: 'loading', device });
  try {
    asr = await pipeline('automatic-speech-recognition', MODEL, {
      device, dtype: DTYPES[device], progress_callback: progressReporter(),
    });
  } catch (err) {
    if (device === 'webgpu') { console.warn('WebGPU failed, falling back to WASM', err); return load('wasm'); }
    throw err;
  }
  postMessage({ type: 'ready', device });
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

async function transcribe(id, audio) {
  let partial = '';
  const opts = { language: 'hebrew', task: 'transcribe', chunk_length_s: 30, stride_length_s: 5, return_timestamps: true };
  try {
    opts.streamer = new WhisperTextStreamer(asr.tokenizer, {
      skip_prompt: true,
      callback_function: t => { partial += t; postMessage({ type: 'partial', id, text: partial }); },
    });
  } catch { /* streaming is optional */ }
  const eot = asr.tokenizer.model?.tokens_to_ids?.get?.('<|endoftext|>') ?? asr.tokenizer.convert_tokens_to_ids?.('<|endoftext|>') ?? 50257;
  const rec = new ConfidenceRecorder(eot);
  opts.logits_processor = new DedupList(); opts.logits_processor.push(rec);
  const out = await asr(audio, opts);
  let words = [];
  try { words = confidenceWords(rec.windows); } catch (err) { console.warn('confidence failed', err); }
  const o = Array.isArray(out) ? out[0] : out;
  const text = (o.text || '').trim();
  // segments with [start, end] seconds, used for karaoke-style highlighting during playback
  const chunks = (o.chunks || []).map(c => ({ text: c.text, start: c.timestamp?.[0] ?? null, end: c.timestamp?.[1] ?? null }));
  postMessage({ type: 'result', id, text, chunks, words });
}

self.onmessage = async e => {
  const m = e.data;
  try {
    if (m.type === 'transcribe') {
      if (!asr) { loading ||= load(); await loading; }
      await transcribe(m.id, m.audio);
    }
  } catch (err) {
    console.error(err);
    loading = asr ? loading : null;
    postMessage({ type: 'error', id: m.id, message: String(err?.message || err) });
  }
};

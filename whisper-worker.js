// Speech-to-text worker. Runs Whisper (Hebrew fine-tune by ivrit.ai) inside the browser.
// The only network traffic is the one-time download of the model files from huggingface.co.
// Audio is passed in as raw samples from the page and never leaves this worker.
import { pipeline, env, WhisperTextStreamer } from './vendor/transformers/transformers.min.js';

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

async function transcribe(id, audio) {
  let partial = '';
  const opts = { language: 'hebrew', task: 'transcribe', chunk_length_s: 30, stride_length_s: 5 };
  try {
    opts.streamer = new WhisperTextStreamer(asr.tokenizer, {
      skip_prompt: true,
      callback_function: t => { partial += t; postMessage({ type: 'partial', id, text: partial }); },
    });
  } catch { /* streaming is optional */ }
  const out = await asr(audio, opts);
  const text = (Array.isArray(out) ? out.map(o => o.text).join(' ') : out.text || '').trim();
  postMessage({ type: 'result', id, text });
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

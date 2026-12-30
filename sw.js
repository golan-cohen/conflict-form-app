// Offline cache + Android share target. Nothing here talks to any server except fetching the app's own files.
// (The transcription model is downloaded by whisper-worker.js straight from huggingface.co and cached by it.)
const VERSION = 'coi-v46'; // also shown in Settings as the app version
const ENGINE = 'coi-engine-tjs-4.3.2'; // rename when vendor/transformers changes
const KEEP = [VERSION, ENGINE, 'coi-shared', 'transformers-cache'];
const ASSETS = ['./', 'index.html', 'app.js', 'core.mjs', 'pay.mjs', 'history.js', 'cases.mjs', 'casesView.js', 'notice.mjs', 'noticePdf.mjs', 'redact.mjs', 'nav.js', 'vendor/fflate.mjs', 'demandEditor.js', 'zoom.js', 'tplfont.mjs', 'transcribe.js', 'whisper-worker.js', 'model.js', 'model-status.json', 'style.css', 'manifest.webmanifest',
  'icon-192.png', 'icon-512.png', 'fonts/hebrew.ttf', 'fonts/serif-Regular.ttf', 'fonts/serif-Bold.ttf', 'fonts/sans-Regular.ttf', 'fonts/sans-Bold.ttf',
  'vendor/pdf.min.mjs', 'vendor/pdf.worker.min.mjs', 'vendor/pdf-lib.min.js', 'vendor/fontkit.umd.min.js',
  'vendor/standard_fonts/FoxitDingbats.pfb', 'vendor/standard_fonts/FoxitFixed.pfb', 'vendor/standard_fonts/FoxitFixedBold.pfb', 'vendor/standard_fonts/FoxitFixedBoldItalic.pfb', 'vendor/standard_fonts/FoxitFixedItalic.pfb', 'vendor/standard_fonts/FoxitSerif.pfb', 'vendor/standard_fonts/FoxitSerifBold.pfb', 'vendor/standard_fonts/FoxitSerifBoldItalic.pfb', 'vendor/standard_fonts/FoxitSerifItalic.pfb', 'vendor/standard_fonts/FoxitSymbol.pfb', 'vendor/standard_fonts/LICENSE_FOXIT', 'vendor/standard_fonts/LICENSE_LIBERATION', 'vendor/standard_fonts/LiberationSans-Bold.ttf', 'vendor/standard_fonts/LiberationSans-BoldItalic.ttf', 'vendor/standard_fonts/LiberationSans-Italic.ttf', 'vendor/standard_fonts/LiberationSans-Regular.ttf'];
// Big transcription engine files: cached the first time they are used, not at install.
const LAZY = /\/vendor\/transformers\//;

self.addEventListener('install', e => {
  // cache: 'reload' skips the browser's HTTP cache, so a new version never stores stale files from the old one
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(ASSETS.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => !KEEP.includes(k)).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// The page asks which version is installed, to show it in Settings.
self.addEventListener('message', e => { if (e.data === 'version' && e.ports[0]) e.ports[0].postMessage(VERSION); });

// Tapping the "transcription ready" notification brings the app back (or opens it).
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (all.length) return all[0].focus();
    return self.clients.openWindow('./');
  })());
});

// Cross-origin isolation lets the speech engine use several CPU cores (GitHub Pages can't set these headers itself).
function isolate(res) {
  if (!res || res.status === 0 || res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) return res;
  const h = new Headers(res.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'credentialless');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

async function fromCacheOrNet(req) {
  const hit = await caches.match(req, { ignoreSearch: true });
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok && LAZY.test(new URL(req.url).pathname)) {
    const c = await caches.open(ENGINE); await c.put(req, res.clone());
  }
  return res;
}

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      const form = await e.request.formData();
      const files = form.getAll('file').filter(f => f && typeof f !== 'string');
      // Each share is added to a queue (WhatsApp shares one voice note at a time); the page removes an
      // entry once it has been handled, so nothing is lost if a new share arrives mid-transcription.
      const c = await caches.open('coi-shared');
      const stamp = String(Date.now()).padStart(15, '0');
      for (const [i, f] of files.entries()) {
        await c.put(`shared-${stamp}-${String(i).padStart(3, '0')}`, new Response(f, { headers: {
          'content-type': f.type || 'application/octet-stream', 'x-name': encodeURIComponent(f.name || `shared-${i}`) } }));
      }
      return Response.redirect('./?shared=1', 303);
    })());
    return;
  }
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.endsWith('/model-status.json')) { // network first, so the badge reflects the latest check
    e.respondWith(fetch(e.request).then(async r => { if (r.ok) await (await caches.open(VERSION)).put('model-status.json', r.clone()); return r; })
      .catch(() => caches.match('model-status.json', { ignoreSearch: true })).then(isolate));
    return;
  }
  e.respondWith(fromCacheOrNet(e.request).then(isolate));
});

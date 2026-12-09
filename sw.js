// Offline cache + Android share target. Nothing here talks to any server except fetching the app's own files.
const VERSION = 'coi-v3';
const ASSETS = ['./', 'index.html', 'app.js', 'core.mjs', 'style.css', 'manifest.webmanifest',
  'icon-192.png', 'icon-512.png', 'fonts/hebrew.ttf',
  'vendor/pdf.min.mjs', 'vendor/pdf.worker.min.mjs', 'vendor/pdf-lib.min.js', 'vendor/fontkit.umd.min.js',
  'vendor/standard_fonts/FoxitDingbats.pfb', 'vendor/standard_fonts/FoxitFixed.pfb', 'vendor/standard_fonts/FoxitFixedBold.pfb', 'vendor/standard_fonts/FoxitFixedBoldItalic.pfb', 'vendor/standard_fonts/FoxitFixedItalic.pfb', 'vendor/standard_fonts/FoxitSerif.pfb', 'vendor/standard_fonts/FoxitSerifBold.pfb', 'vendor/standard_fonts/FoxitSerifBoldItalic.pfb', 'vendor/standard_fonts/FoxitSerifItalic.pfb', 'vendor/standard_fonts/FoxitSymbol.pfb', 'vendor/standard_fonts/LICENSE_FOXIT', 'vendor/standard_fonts/LICENSE_LIBERATION', 'vendor/standard_fonts/LiberationSans-Bold.ttf', 'vendor/standard_fonts/LiberationSans-BoldItalic.ttf', 'vendor/standard_fonts/LiberationSans-Italic.ttf', 'vendor/standard_fonts/LiberationSans-Regular.ttf'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VERSION && k !== 'coi-shared').map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      const form = await e.request.formData();
      const file = form.getAll('file').find(f => f && f.type === 'application/pdf') || form.get('file');
      if (file) {
        const c = await caches.open('coi-shared');
        await c.put('shared-file', new Response(file, { headers: { 'content-type': 'application/pdf', 'x-name': encodeURIComponent(file.name || 'shared.pdf') } }));
      }
      return Response.redirect('./?shared=1', 303);
    })());
    return;
  }
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(r => r || fetch(e.request)));
});

/* recap 離線編輯器 service worker: the page's own files are kept in a cache; ./_blob/<id> is served from the phone's stored chunks. */
const VERSION = '1abb96de44';
const SHELL = ['./', './index.html', './offline.js', './mp4-muxer.js', './mediabunny.min.mjs', './manifest.webmanifest', './icon-192.png', './icon-512.png', './apple-touch-icon.png'];
const CACHE = 'rk-shell-' + VERSION;
const CH = 1048576;
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, {cache: 'reload'})))).then(() => self.clients.matchAll()).then(cs => cs.forEach(c => c.postMessage({type: 'cached'})))); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('rk-shell-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('message', e => { if(e.data === 'skip') self.skipWaiting(); });
let dbp = null;
function odb(){ if(dbp) return dbp; dbp = new Promise((res, rej) => { const r = indexedDB.open('rkOffline', 1); r.onupgradeneeded = () => { const d = r.result; if(!d.objectStoreNames.contains('docs')) d.createObjectStore('docs', {keyPath: 'path'}); if(!d.objectStoreNames.contains('files')) d.createObjectStore('files', {keyPath: 'id'}); if(!d.objectStoreNames.contains('chunks')) d.createObjectStore('chunks'); }; r.onsuccess = () => res(r.result); r.onerror = () => { dbp = null; rej(r.error); }; }); return dbp; }
const get = (store, key) => odb().then(d => new Promise((res, rej) => { const q = d.transaction(store).objectStore(store).get(key); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }));
async function blobResponse(req, id){ const m = await get('files', id); if(!m || m.deleted || !m.complete) return new Response('not found', {status: 404});
  const size = m.size; let a = 0, z = size - 1, partial = false; const rg = /bytes=(\d*)-(\d*)/.exec(req.headers.get('range') || '');
  if(rg){ partial = true; if(rg[1] === '' && rg[2] !== ''){ a = Math.max(0, size - +rg[2]); } else { a = +rg[1] || 0; if(rg[2] !== '') z = Math.min(size - 1, +rg[2]); } if(a > z || a >= size) return new Response('', {status: 416, headers: {'Content-Range': 'bytes */' + size}}); }
  const len = z - a + 1; let pos = a;
  const body = new ReadableStream({ async pull(ctrl){ if(pos > z){ ctrl.close(); return; } const ci = Math.floor(pos / CH); const ab = await get('chunks', id + ':' + ci); if(!ab){ ctrl.error(new Error('missing chunk')); return; } const s = pos - ci * CH, e = Math.min(ab.byteLength, z - ci * CH + 1); ctrl.enqueue(new Uint8Array(ab, s, e - s)); pos = ci * CH + e; } });
  const h = {'Content-Type': m.type || 'application/octet-stream', 'Content-Length': String(len), 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store'}; if(partial) h['Content-Range'] = 'bytes ' + a + '-' + z + '/' + size;
  return new Response(body, {status: partial ? 206 : 200, headers: h}); }
self.addEventListener('fetch', e => { const u = new URL(e.request.url); if(u.origin !== location.origin) return;
  const i = u.pathname.indexOf('/_blob/'); if(i >= 0){ e.respondWith(blobResponse(e.request, decodeURIComponent(u.pathname.slice(i + 7)))); return; }
  if(e.request.method !== 'GET') return;
  e.respondWith((async () => { const c = await caches.open(CACHE); const hit = await c.match(e.request, {ignoreSearch: true}) || (e.request.mode === 'navigate' ? await c.match('./index.html') : null);
    if(hit) return hit; const r = await fetch(e.request).catch(() => null); return r || new Response('offline', {status: 503}); })()); });

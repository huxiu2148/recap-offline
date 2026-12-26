/* recap 離線編輯器: everything this page saves stays on this phone.
   Settings and clip records live in IndexedDB "rkOffline" (docs), files as 1 MB raw chunks (Safari keeps raw bytes reliably,
   unlike stored Blobs). The service worker serves files at ./_blob/<id> from those chunks, with byte ranges, so videos stream offline.
   Every record carries updatedAt and pending:true until a future sync uploads it. */
(function(){
'use strict';
window.__RK_OFFLINE = true;
const CH = 1048576;
const assetUrl = id => './_blob/' + encodeURIComponent(id);
window.__kdAssetUrl = assetUrl;

let dbp = null;
function odb(){ if(dbp) return dbp; dbp = new Promise((res, rej) => { const r = indexedDB.open('rkOffline', 1);
  r.onupgradeneeded = () => { const d = r.result; if(!d.objectStoreNames.contains('docs')) d.createObjectStore('docs', {keyPath:'path'}); if(!d.objectStoreNames.contains('files')) d.createObjectStore('files', {keyPath:'id'}); if(!d.objectStoreNames.contains('chunks')) d.createObjectStore('chunks'); };
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); return dbp; }
function req(r){ return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
function done(tx){ return new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = tx.onabort = () => rej(tx.error); }); }
const clone = v => v === undefined ? null : JSON.parse(JSON.stringify(v));

const LocalDB = {
  doc(path){ return {
    async get(){ const d = await odb(); const r = await req(d.transaction('docs').objectStore('docs').get(path)); const ok = !!(r && !r.deleted); return {exists: ok, id: path.split('/').pop(), data: () => ok ? clone(r.data) : undefined}; },
    async set(v){ const d = await odb(); const tx = d.transaction('docs', 'readwrite'); tx.objectStore('docs').put({path, col: path.split('/')[0], data: clone(v), updatedAt: Date.now(), pending: true}); await done(tx); },
    async delete(){ const d = await odb(); const tx = d.transaction('docs', 'readwrite'); tx.objectStore('docs').put({path, col: path.split('/')[0], deleted: true, updatedAt: Date.now(), pending: true}); await done(tx); }
  }; },
  collection(c){ const q = {limit(){ return q; }, async get(){ const d = await odb(); const all = await req(d.transaction('docs').objectStore('docs').getAll());
    return {docs: all.filter(r => r.col === c && !r.deleted && r.path.split('/').length === 2).map(r => ({id: r.path.split('/')[1], exists: true, data: () => clone(r.data)}))}; }}; return q; }
};

async function putFile(id, blob, type, extra){ const d = await odb(); const n = Math.ceil(blob.size / CH);
  for(let i = 0; i < n; i++){ const ab = await blob.slice(i * CH, Math.min(blob.size, (i + 1) * CH)).arrayBuffer(); const tx = d.transaction('chunks', 'readwrite'); tx.objectStore('chunks').put(ab, id + ':' + i); await done(tx); }
  const tx = d.transaction('files', 'readwrite'); tx.objectStore('files').put(Object.assign({id, size: blob.size, type: type || blob.type || 'application/octet-stream', chunks: n, complete: true, updatedAt: Date.now(), pending: true}, extra || {})); await done(tx); return id; }
async function fileMeta(id){ const d = await odb(); return req(d.transaction('files').objectStore('files').get(id)); }
async function allFiles(){ const d = await odb(); return req(d.transaction('files').objectStore('files').getAll()); }
async function delFile(id){ const d = await odb(); const m = await fileMeta(id); const tx = d.transaction(['files', 'chunks'], 'readwrite'); if(m) for(let i = 0; i < m.chunks; i++) tx.objectStore('chunks').delete(id + ':' + i); tx.objectStore('files').put({id, deleted: true, updatedAt: Date.now(), pending: true}); await done(tx); }
const newId = () => 'L' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

const LocalAssets = {
  async upload(blob, opts){ const type = (opts && opts.type) || blob.type || 'application/octet-stream'; const id = newId(); await putFile(id, blob, type); return {id, url: assetUrl(id), sizeBytes: blob.size, contentType: type}; },
  async list(){ const all = (await allFiles()).filter(f => !f.deleted); return {assets: all.map(f => ({id: f.id, sizeBytes: f.size, contentType: f.type})), usage: {bytes: all.reduce((a, f) => a + (f.size || 0), 0)}}; },
  async delete(id){ await delFile(id); }
};
const Downloads = { async save({filename, data}){ const type = /\.mp4$/i.test(filename) ? 'video/mp4' : /\.webm$/i.test(filename) ? 'video/webm' : 'application/octet-stream';
  const file = new File([data], filename, {type});
  if(navigator.canShare && navigator.canShare({files: [file]})){ try{ await navigator.share({files: [file]}); return {status: 'saved'}; }catch(e){ if(e && e.name === 'AbortError') throw {code: 'declined', message: 'cancelled'}; } }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = filename; document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 60000); return {status: 'saved'}; } };
window.claude = {use: async k => k === 'db' ? LocalDB : k === 'assets' ? LocalAssets : k === 'downloads' ? Downloads : null};

/* ---------- service worker: keeps the page itself on the phone, and serves the stored files ---------- */
const SWS = {reg: null};
if('serviceWorker' in navigator){ navigator.serviceWorker.register('./sw.js').then(reg => { SWS.reg = reg; const watch = w => { if(!w) return; w.addEventListener('statechange', () => { if(w.state === 'installed' && navigator.serviceWorker.controller) showUpdate(); }); };
  if(reg.waiting && navigator.serviceWorker.controller) showUpdate(); watch(reg.installing); reg.addEventListener('updatefound', () => watch(reg.installing)); ready(); }).catch(e => { SWS.err = e && e.message || String(e); ready(); });
  let reloading = false; navigator.serviceWorker.addEventListener('controllerchange', () => { if(SWS.updating && !reloading){ reloading = true; location.reload(); } });
  navigator.serviceWorker.addEventListener('message', e => { if(e.data && e.data.type === 'cached') ready(); }); }
function showUpdate(){ const b = document.getElementById('offUpd'); if(!b) return setTimeout(showUpdate, 500); b.hidden = false; }

/* ---------- docId: same as the editor's ---------- */
function docId(k){ let h1 = 2166136261, h2 = 5381; for(let i = 0; i < k.length; i++){ const c = k.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619); h2 = (Math.imul(h2, 33) + c) | 0; } return 'k' + (h1 >>> 0).toString(36) + '-' + (h2 >>> 0).toString(36) + '-' + k.length; }
window.__rkDocId = docId;

/* ---------- reading the zip packs made on the claude.ai page (stored, not compressed) ---------- */
async function zipEntries(file){ const tailLen = Math.min(file.size, 65557); const tail = new DataView(await file.slice(file.size - tailLen).arrayBuffer()); let eo = -1;
  for(let i = tailLen - 22; i >= 0; i--) if(tail.getUint32(i, true) === 0x06054b50){ eo = i; break; } if(eo < 0) throw new Error('不是打包檔');
  const n = tail.getUint16(eo + 10, true), cs = tail.getUint32(eo + 12, true), co = tail.getUint32(eo + 16, true); const cd = new DataView(await file.slice(co, co + cs).arrayBuffer()); const dec = new TextDecoder(); const out = []; let p = 0;
  for(let k = 0; k < n; k++){ if(cd.getUint32(p, true) !== 0x02014b50) throw new Error('打包檔壞了'); const method = cd.getUint16(p + 10, true), size = cd.getUint32(p + 20, true), nl = cd.getUint16(p + 28, true), xl = cd.getUint16(p + 30, true), cl = cd.getUint16(p + 32, true), lo = cd.getUint32(p + 42, true);
    const name = dec.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nl)); p += 46 + nl + xl + cl; if(method !== 0) throw new Error('打包檔格式不對');
    const lh = new DataView(await file.slice(lo, lo + 30).arrayBuffer()); const start = lo + 30 + lh.getUint16(26, true) + lh.getUint16(28, true); out.push({name, size, blob: file.slice(start, start + size)}); }
  return out; }

const IMP = {busy: false};
async function importPacks(files, log, ask){ const parts = []; for(const f of files){ try{ const ents = await zipEntries(f); const pj = ents.find(e => e.name === 'part.json'); if(!pj){ log('「' + f.name + '」不是離線版的打包檔，跳過。'); continue; } const head = JSON.parse(await pj.blob.text()); parts.push({file: f, head, ents}); }catch(e){ log('「' + f.name + '」讀不了：' + (e.message || e)); } }
  if(!parts.length) throw new Error('沒有可以用的打包檔');
  const packs = {}; for(const p of parts){ (packs[p.head.pack] = packs[p.head.pack] || []).push(p); }
  const ids = Object.keys(packs).sort((a, b) => packs[b].some(p => p.head.part === 1) - packs[a].some(p => p.head.part === 1) || b.localeCompare(a)); const use = packs[ids[0]]; if(ids.length > 1) log('選到不同次打包的檔案，只用最新那次的。');
  const first = use.find(p => p.head.part === 1); const total = use[0].head.parts; const have = new Set(use.map(p => p.head.part)); const lack = []; for(let i = 1; i <= total; i++) if(!have.has(i)) lack.push(i);
  let head = first ? first.head : null; if(!head){ const d = await LocalDB.doc('offline/lastpack').get(); head = d.exists && d.data().pack === use[0].head.pack ? d.data().head : null; }
  if(!head) throw new Error('缺第 1 包（裡面有進度和設定），請把第 1 包也一起選進來。');
  if(first){ const lp = await LocalDB.doc('offline/lastpack').get(); const st = await LocalDB.doc('kd/state').get(); const had = (await LocalDB.collection('kdclips').get()).docs.length;
    if(st.exists && !(lp.exists && lp.data().pack === head.pack) && had > 0 && !ask('離線版現在有 ' + had + ' 個片段。要用這次打包的內容（' + ((head.counts || {}).clips || 0) + ' 個片段）整個取代嗎？')) throw new Error('沒有取代，離線版保持原樣'); }
  if(first && (head.shown || ((head.state || {}).order || []).length) && !(head.clips || []).length) throw new Error('這次的打包裡沒有片段，請在舊編輯器重新按「準備打包」');
  let nfile = 0; const todo = use.reduce((a, p) => a + p.ents.filter(e => e.name !== 'part.json').length, 0);
  const songMap = {}; // pack song id -> stored id
  for(const p of use){ for(const e of p.ents){ if(e.name === 'part.json') continue; nfile++; log('存到手機 ' + nfile + ' / ' + todo + '…', true);
      const [kind, id] = [e.name.slice(0, 1), e.name.slice(2)]; const info = (head.files || []).find(f => f.id === id) || {};
      if(kind === 'a'){ const m = await fileMeta(id); if(!(m && m.complete && m.size === e.size)) await putFile(id, e.blob, info.type || guessType(id, head)); }
      else if(kind === 's'){ const sid = 'S' + docId(info.key || id); const m = await fileMeta(sid); if(!(m && m.complete && m.size === e.size)) await putFile(sid, e.blob, info.type || 'audio/mp4'); songMap[id] = sid; } } }
  // records: written from part 1; the pack replaces what the offline version had before
  if(first){ log('寫入進度和設定…', true);
    const keep = {kdclips: new Set((head.clips || []).map(d => docId(d.key))), kdsongs: new Set([...(head.songs || []).map(d => docId(d.key)), ...(head.files || []).filter(f => f.kind === 'song').map(f => docId(f.key))]), kdmot: new Set((head.mot || []).filter(v => v && v.key).map(v => docId(v.key)))};
    for(const col of Object.keys(keep)){ for(const d of (await LocalDB.collection(col).get()).docs){ if(!keep[col].has(d.id)) await LocalDB.doc(col + '/' + d.id).delete(); } }
    for(const d of head.clips || []) await LocalDB.doc('kdclips/' + docId(d.key)).set(d);
    for(const d of head.songs || []) await LocalDB.doc('kdsongs/' + docId(d.key)).set(d);
    for(const f of (head.files || []).filter(f => f.kind === 'song')){ const sid = 'S' + docId(f.key); await LocalDB.doc('kdsongs/' + docId(f.key)).set({key: f.key, name: f.name, label: f.label, dur: f.dur, asset: sid, bytes: f.size}); }
    for(const [k, v] of Object.entries(head.ana || {})) await LocalDB.doc('kdana/' + docId(k)).set(v);
    for(const v of head.mot || []) if(v && v.key) await LocalDB.doc('kdmot/' + docId(v.key)).set(v);
    await LocalDB.doc('kd/state').set({v: 1, mem: head.state || {}});
    await LocalDB.doc('offline/lastpack').set({pack: head.pack, head: {pack: head.pack, files: head.files, counts: head.counts, parts: head.parts, made: head.made, missing: head.missing, lost: head.lost || []}, at: Date.now()}); }
  try{ await navigator.storage.persist(); }catch(e){}
  return {head, lack, total}; }
function guessType(id, head){ const c = (head.clips || []).find(d => d.asset === id); if(c) return c.type === 'photo' ? 'image/jpeg' : 'video/mp4'; const s = (head.songs || []).find(d => d.asset === id); return s ? 'audio/mp4' : 'application/octet-stream'; }

/* ---------- check: is everything on this phone, and does it match the pack? ---------- */
async function status(){ const out = {}; const files = (await allFiles()).filter(f => !f.deleted && f.complete); const have = new Map(files.map(f => [f.id, f]));
  const clips = (await LocalDB.collection('kdclips').get()).docs.map(d => d.data()); const songs = (await LocalDB.collection('kdsongs').get()).docs.map(d => d.data());
  out.clips = clips.length; out.clipsHere = clips.filter(c => have.has(c.asset)).length; out.songs = songs.length; out.songsHere = songs.filter(s => have.has(s.asset)).length;
  const st = await LocalDB.doc('kd/state').get(); const mem = st.exists ? (st.data().mem || {}) : {}; out.names = Object.keys(mem.notes || {}).length; out.custom = Object.values(mem.clipOpts || {}).filter(o => o && (o.beats || o.inp != null)).length; out.order = (mem.order || []).length;
  out.bytes = files.reduce((a, f) => a + (f.size || 0), 0);
  try{ out.persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : null; const e = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null; if(e){ out.quota = e.quota; out.usage = e.usage; } }catch(e){}
  try{ const keys = await caches.keys(); let n = 0; for(const k of keys){ const c = await caches.open(k); n += (await c.keys()).length; } out.shell = n; }catch(e){ out.shell = 0; }
  out.sw = !!(navigator.serviceWorker && navigator.serviceWorker.controller); out.swErr = SWS.err || '';
  const lp = await LocalDB.doc('offline/lastpack').get(); out.pack = lp.exists ? lp.data().head : null; return out; }
const mb = b => b >= 1073741824 ? (b / 1073741824).toFixed(1) + ' GB' : Math.max(1, Math.round(b / 1048576)) + ' MB';
async function ready(){ const box = document.getElementById('offStat'); if(!box) return; const s = await status(); const ok = (b, t) => (b ? '✓ ' : '✗ ') + t; const L = [];
  L.push(ok(s.sw && s.shell >= 4, s.sw && s.shell >= 4 ? '編輯器本身已存在手機，沒網路也能打開' : (s.swErr ? '編輯器還沒存到手機（' + s.swErr + '）' : '編輯器還沒存到手機，連著網路重開一次這頁')));
  L.push(ok(s.clips > 0 && s.clipsHere === s.clips, '片段 ' + s.clipsHere + ' / ' + s.clips + ' 在手機上'));
  L.push(ok(s.songs > 0 && s.songsHere === s.songs, '歌 ' + s.songsHere + ' / ' + s.songs + ' 首在手機上'));
  L.push(ok(s.persisted === true, s.persisted === true ? '已允許長期保存（系統不會自動清掉）' : '還沒允許長期保存：從主畫面的圖示打開比較不會被系統清掉'));
  if(s.quota) L.push('· 用了 ' + mb(s.bytes) + '，這台手機還能放約 ' + mb(Math.max(0, s.quota - (s.usage || 0))));
  if(s.pack && s.pack.counts){ const c = s.pack.counts; const cmp = (a, b, t) => (a >= b ? '✓ ' : '✗ ') + t + ' ' + a + ' / ' + b; L.push('跟打包的內容比對：'); L.push((c.clips > 0 && s.clipsHere >= c.clips ? '✓ ' : '✗ ') + '片段 ' + s.clipsHere + ' / ' + c.clips + (c.clips ? '' : '（這次的打包沒有片段，請重新打包）')); L.push(cmp(s.songsHere, c.songs, '歌')); L.push(cmp(s.names, c.names, '名字')); L.push(cmp(s.custom, c.custom, '自己設的長度或起點'));
    if(s.pack.lost && s.pack.lost.length) L.push('打包時有 ' + s.pack.lost.length + ' 個片段雲端沒有檔案，沒搬過來。');
    if(s.pack.missing && s.pack.missing.length) L.push('打包時那個畫面裡沒有「' + s.pack.missing.join('」「') + '」，在這裡重選一次音檔就好。'); }
  box.textContent = L.join('\n'); const allOk = s.sw && s.shell >= 4 && s.clips > 0 && s.clipsHere === s.clips && s.songsHere === s.songs;
  const bd = document.getElementById('offBadge'); if(bd){ bd.textContent = allOk ? '可以離線使用' : '還沒準備好離線'; bd.className = 'pill ' + (allOk ? 'ok' : 'warn'); } }
window.__rkOfflineStatus = status;

/* ---------- UI ---------- */
function ui(){ const h = document.querySelector('header'); if(!h) return; const sec = document.createElement('section'); sec.id = 'offBox';
  sec.innerHTML = '<h2 style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">離線版 <span id="offBadge" class="pill warn">檢查中…</span></h2>' +
    '<div class="row" id="offUpdRow"><button id="offUpd" type="button" class="primary" hidden>有新版本，立即更新</button></div>' +
    '<pre id="offStat" style="white-space:pre-wrap;font:inherit;font-size:14px;margin:6px 0"></pre>' +
    '<details id="offImp"><summary>從舊編輯器搬過來（選打包檔）</summary><p class="muted" style="margin:6px 0">在舊編輯器的「輸出」下面按「準備打包」，下載每一包，再在這裡一次選全部的包。可以重複選，已經在手機上的會跳過。</p>' +
    '<div class="row"><label class="filebtn primary">選打包檔<input id="offFile" type="file" accept=".zip,application/zip" multiple></label></div><div id="offLog" class="muted" style="white-space:pre-wrap"></div><div class="row"><button id="offGo" type="button" class="primary" hidden>開始使用</button></div></details>';
  h.after(sec);
  document.getElementById('offUpd').onclick = () => { const w = SWS.reg && SWS.reg.waiting; if(!w){ location.reload(); return; } SWS.updating = true; w.postMessage('skip'); };
  const log = (t, replace) => { const el = document.getElementById('offLog'); if(replace){ const lines = el.textContent.split('\n'); if(lines.length && /…$/.test(lines[lines.length - 1])) lines.pop(); lines.push(t); el.textContent = lines.join('\n'); } else el.textContent += (el.textContent ? '\n' : '') + t; };
  document.getElementById('offFile').onchange = async e => { const files = [...e.target.files]; e.target.value = ''; if(!files.length || IMP.busy) return; IMP.busy = true; document.getElementById('offLog').textContent = '';
    try{ const r = await importPacks(files, log, q => confirm(q)); const c = r.head.counts || {};
      if(r.lack.length){ log('已存好這幾包。還缺第 ' + r.lack.join('、') + ' 包，補選那幾包就好。'); document.getElementById('offGo').hidden = false; }
      else { log('完成：' + (c.clips || 0) + ' 個片段、' + (c.songs || 0) + ' 首歌都搬好了，馬上重新整理…'); IMP.busy = false; await ready(); setTimeout(() => location.reload(), 1500); return; } }catch(err){ log('沒有完成：' + (err.message || err)); }
    IMP.busy = false; ready(); };
  document.getElementById('offGo').onclick = () => location.reload();
  ready(); setInterval(ready, 15000); status().then(s => { if(!s.clips) document.getElementById('offImp').open = true; }); }
if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ui); else ui();
})();

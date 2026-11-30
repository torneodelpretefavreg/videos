/* Service worker di Moviola:
   1) guarda i video da Google Drive senza scaricarli (streaming a pezzi, indirizzi /__drive/…);
   2) modalità offline: l'app si apre anche senza rete.
      - pagina (index.html): prima la rete, così gli aggiornamenti arrivano subito; senza rete la copia salvata;
      - librerie (mp4-muxer, Firebase) e font: copia salvata, aggiornata in sottofondo;
      - progetti e file restano nel database del dispositivo (IndexedDB) come prima;
      - Google Drive, login e database Firebase non passano dalla copia salvata. */
const TOK_KEY = '/__moviola_tok';
const CACHE = 'moviola-offline-v1';
const LIBS = [
  'https://cdn.jsdelivr.net/npm/mp4-muxer@5.1.3/build/mp4-muxer.min.js',
  'https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js',
  'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth-compat.js',
  'https://www.gstatic.com/firebasejs/10.12.2/firebase-database-compat.js',
  'https://fonts.googleapis.com/css2?family=Anton&family=Barlow:wght@400;500;600;700&family=Barlow+Condensed:wght@600;700;800&display=swap',
];
const ESCLUSI = /firebaseio\.com|firebasedatabase\.app|identitytoolkit\.googleapis\.com|securetoken\.googleapis\.com|www\.googleapis\.com|firebaseinstallations\.googleapis\.com|accounts\.google\.com|drive\.google\.com|oauth2\.googleapis\.com/;
let tok = null;

self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    const page = new URL('./', self.registration.scope).href;
    await Promise.all([
      fetch(page, { cache:'no-store' }).then(r => r.ok && c.put(page, r)).catch(() => {}),
      ...LIBS.map(u => fetch(new Request(u, { mode:'no-cors' })).then(r => (r.ok || r.type === 'opaque') && c.put(u, r)).catch(() => {})),
    ]);
  })().catch(() => {}));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k.startsWith('moviola-offline-') && k !== CACHE).map(k => caches.delete(k))))
    .catch(() => {})
    .then(() => self.clients.claim()));
});

/* ---------- token di Google Drive (lo manda la pagina) ---------- */
async function getTok(){
  if (tok && tok.exp > Date.now()) return tok.tok;
  try {
    const c = await caches.open('moviola-sw'), r = await c.match(TOK_KEY);
    if (r){ tok = await r.json(); if (tok && tok.exp > Date.now()) return tok.tok; }
  } catch(e){}
  return null;
}
self.addEventListener('message', e => {
  const d = e.data || {};
  if (d.type === 'token'){
    tok = { tok:d.tok, exp:d.exp };
    e.waitUntil(caches.open('moviola-sw').then(c => c.put(TOK_KEY, new Response(JSON.stringify(tok)))).catch(() => {}));
  }
  if (d.type === 'ping' && e.source) e.source.postMessage({ type:'pong', v:1 });
});

self.addEventListener('fetch', e => {
  const req = e.request;
  const u = new URL(req.url);
  // 1) streaming da Google Drive
  const i = u.pathname.indexOf('/__drive/');
  if (i >= 0 && u.origin === self.location.origin){
    e.respondWith(proxy(req, decodeURIComponent(u.pathname.slice(i + 9)), +(u.searchParams.get('size') || 0), u.searchParams.get('mime') || 'video/mp4'));
    return;
  }
  // 2) modalità offline
  if (req.method !== 'GET' || req.headers.has('Range')) return;
  if (!/^https?:$/.test(u.protocol) || ESCLUSI.test(u.hostname)) return;
  const scope = new URL(self.registration.scope);
  const salva = key => r => { if (r && (r.ok || r.type === 'opaque')){ const cp = r.clone(); caches.open(CACHE).then(c => c.put(key, cp)).catch(() => {}); } return r; };
  // la pagina dell'app (anche con ?v=… usato per gli aggiornamenti)
  const isPagina = u.origin === scope.origin && (req.mode === 'navigate' || u.pathname === scope.pathname || u.pathname === scope.pathname + 'index.html');
  if (isPagina){
    const key = scope.href;
    e.respondWith(fetch(req).then(salva(key)).catch(() => caches.match(key).then(hit => hit || caches.match(req, { ignoreSearch:true }))
      .then(hit => hit || new Response("<h3 style='font-family:sans-serif;padding:24px'>Sei offline e Moviola non è ancora stata salvata su questo dispositivo: aprila una volta con la rete.</h3>", { headers:{ 'Content-Type':'text/html; charset=utf-8' } }))));
    return;
  }
  // librerie, font e altri file: copia salvata subito, aggiornata in sottofondo
  e.respondWith(caches.match(req, { ignoreSearch: u.origin === scope.origin }).then(hit => {
    const net = fetch(req).then(salva(req)).catch(() => hit || Response.error());
    return hit || net;
  }));
});

async function proxy(req, id, size, mime){
  const t = await getTok();
  if (!t) return new Response('drive-auth', { status:401 });
  const range = req.headers.get('Range');
  const h = { Authorization:'Bearer ' + t };
  if (range) h.Range = range;
  let r;
  try { r = await fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) + '?alt=media', { headers:h }); }
  catch(e){ return new Response('net', { status:502 }); }
  if (r.status === 401) return new Response('drive-auth', { status:401 });
  if (!r.ok) return new Response('err', { status:r.status });
  const len = +(r.headers.get('Content-Length') || 0);
  const out = new Headers({ 'Content-Type':mime, 'Accept-Ranges':'bytes', 'Cache-Control':'no-store' });
  if (len) out.set('Content-Length', String(len));
  if (r.status === 206){
    const m = /bytes=(\d+)-/.exec(range || ''), a = m ? +m[1] : 0;
    out.set('Content-Range', r.headers.get('Content-Range') || `bytes ${a}-${a + len - 1}/${size || '*'}`);
    return new Response(r.body, { status:206, headers:out });
  }
  return new Response(r.body, { status:200, headers:out });
}

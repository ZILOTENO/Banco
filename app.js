/* Banco : chasse aux bancs publics.
 * Carte Leaflet + tuiles OpenStreetMap, bancs chargés en direct depuis Overpass,
 * progression du joueur gardée sur le téléphone (localStorage + IndexedDB pour les photos).
 */
(() => {
'use strict';
const { t, badgeName } = window.I18N;
const rLabel = (k) => t('r.' + k);
const typeName = (k) => t('type.' + k);

// ---------------------------------------------------------------- Règles du jeu
const RARITIES = {
  classique:  { color: '#ffffff', xp: 1,   text: '#17201d' },
  galere:     { color: '#e53935', xp: 25,  text: '#ffffff' },
  panorama:   { color: '#1e88e5', xp: 30,  text: '#ffffff' },
  expedition: { color: '#f9a825', xp: 60,  text: '#17201d' },
  platinium:  { color: '#8e24aa', xp: 150, text: '#ffffff' },
  disparu:    { color: '#111111', xp: 0,   text: '#ffffff' },
};
const RARITY_ORDER = ['classique', 'galere', 'panorama', 'expedition', 'platinium', 'disparu'];
const XP = { missing: 5, add: 50, rate: 5, again: 1 }; // again : chaque nouveau passage, une fois par jour
const BADGE_XP = { bronze: 10, argent: 25, or: 75, legende: 300 };
const CHECKIN_RADIUS = 50; // mètres
const REMINDER_DAYS = 3;

const TYPES = ['bois', 'pierre', 'metal', 'beton', 'tronc', 'design', 'balancoire'];
const MATERIAL_TO_TYPE = {
  wood: 'bois', timber: 'bois', stone: 'pierre', granite: 'pierre', sandstone: 'pierre', marble: 'pierre',
  metal: 'metal', steel: 'metal', aluminium: 'metal', iron: 'metal', concrete: 'beton', log: 'tronc', tree_trunk: 'tronc',
};

function rarityOf(b) {
  if (b.missing) return 'disparu';
  if (b.view >= 4 && b.extreme) return 'platinium';
  if (b.access <= 2 && b.view >= 4) return 'expedition';
  if (b.view >= 4) return 'panorama';
  if (b.access <= 2) return 'galere';
  return 'classique';
}

// Niveau n atteint à 50·(n-1)² XP : 0, 50, 200, 450, 800…
const levelOf = (xp) => Math.floor(Math.sqrt(xp / 50)) + 1;
const xpForLevel = (n) => 50 * (n - 1) ** 2;

// ---------------------------------------------------------------- Sauvegarde locale
const KEY = 'banco.v1';
const blank = () => ({
  xp: 0,
  visits: {},   // id -> [timestamps]
  ratings: {},  // id -> 1..5
  edits: {},    // id -> {name,type,view,access,extreme,missing}
  added: [],    // bancs créés par le joueur
  reported: {}, // id -> true
  log: [],      // [{t, xp, what}]
  lastActive: 0,
  seenBadges: [],
  caught: {},   // id -> rareté au moment du premier check-in (collection)
  checks: [],   // [{id, t, lat, lon, temp, code, wind, elev}] : détail des check-ins pour les badges
  iso: {},      // id -> rayon (m) sans aucun autre banc, vérifié via Overpass
  isoTodo: [],  // [{id, lat, lon, self}] vérifications d'isolement à refaire
  photos: 0,
});
let S = blank();
try { S = Object.assign(blank(), JSON.parse(localStorage.getItem(KEY) || '{}')); } catch (e) { /* stockage indisponible */ }
function save() { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) { toast(t('save_fail')); } }

// Texte d'une action du journal, dans la langue courante (k = clé, p = paramètres).
function logText(l) {
  if (!l.k) return l.what || '';
  const p = l.p || {};
  return t(l.k, { r: p.r ? rLabel(p.r) : '', name: p.b ? badgeName(p.b) : '' });
}
// ---------------------------------------------------------------- Compte (Supabase)
// Seule la clé publique est dans l'app : toute la sécurité est côté base (voir supabase/schema.sql).
const CFG = window.BANCO_CONFIG || {};
const sb = CFG.supabaseUrl && CFG.supabaseAnonKey && window.supabase
  ? window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } })
  : null;
let session = null;
let account = null; // { pseudo, xp, badges[] } tel que renvoyé par le serveur
const online = () => !!(sb && session && account);
const ERRORS = ['too_far', 'already_today', 'gps_inaccurate', 'too_fast', 'rate_limited', 'bench_exists', 'sit_first', 'pseudo_taken', 'bad_pseudo', 'bench_missing'];
function errText(e) {
  const msg = String((e && (e.message || e.error_description)) || e || '');
  const code = ERRORS.find((c) => msg.includes(c));
  if (code) return t('e_' + code);
  if (msg.includes('benches_name_no_link')) return t('e_bad_name');
  if (/fetch|network|Load failed/i.test(msg)) return t('e_network');
  if (/token|otp|expired|invalid/i.test(msg)) return t('e_code');
  return t('e_generic');
}
async function rpc(name, args) {
  const { data, error } = await sb.rpc(name, args || {});
  if (error) throw error;
  return data;
}
async function loadAccount() {
  if (!sb || !session) { account = null; renderHud(); return; }
  try { account = await rpc('my_profile'); } catch (e) { account = null; }
  renderHud();
  if (account) checkBadges();
}
const curXp = () => (online() ? account.xp : S.xp);

function gain(xp, k, p) {
  if (!xp) return;
  const before = levelOf(curXp());
  if (online()) account.xp += xp; else S.xp += xp;
  const entry = { t: Date.now(), xp, k, p };
  S.log.unshift(entry);
  S.log = S.log.slice(0, 100);
  save();
  const after = levelOf(curXp());
  toast(after > before ? t('level_up', { xp, lvl: after }) : t('gain', { xp, what: logText(entry) }), true);
  renderHud();
  checkBadges();
}

// ---------------------------------------------------------------- Photos (IndexedDB)
const photoDb = new Promise((resolve) => {
  try {
    const req = indexedDB.open('banco-photos', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('photos', { keyPath: 'key' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  } catch (e) { resolve(null); }
});
async function addPhoto(benchId, blob) {
  const db = await photoDb; if (!db) throw new Error('no db');
  return new Promise((res, rej) => {
    const tx = db.transaction('photos', 'readwrite');
    tx.objectStore('photos').put({ key: `${benchId}|${Date.now()}`, benchId, blob });
    tx.oncomplete = res; tx.onerror = rej;
  });
}
async function getPhotos(benchId) {
  const db = await photoDb; if (!db) return [];
  return new Promise((res) => {
    const out = [];
    const range = IDBKeyRange.bound(`${benchId}|`, `${benchId}|￿`);
    const req = db.transaction('photos').objectStore('photos').openCursor(range);
    req.onsuccess = () => { const c = req.result; if (c) { out.push(c.value.blob); c.continue(); } else res(out); };
    req.onerror = () => res(out);
  });
}
function shrink(file, max = 1280) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      c.toBlob((b) => (b ? res(b) : rej()), 'image/jpeg', 0.8);
      URL.revokeObjectURL(img.src);
    };
    img.onerror = rej;
    img.src = URL.createObjectURL(file);
  });
}

// ---------------------------------------------------------------- Bancs OSM (Overpass)
// Serveurs Overpass publics : on tourne entre eux si l'un est saturé.
const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];
let serverIdx = 0;
const CELL = 0.05; // degrés, ~5 km : on charge la carte par cases
const osm = new Map(); // id -> banc brut OSM
const cellState = new Map(); // key -> 'loading' | 'done'
const CACHE_PREFIX = 'banco.cell.';
const CACHE_DAYS = 7;

function cellKey(lat, lon) { return `${Math.floor(lat / CELL)}_${Math.floor(lon / CELL)}`; }

function ingest(rows) {
  for (const [id, lat, lon, name, type] of rows) if (!osm.has(id)) osm.set(id, { id, lat, lon, name, type });
}

function parseOverpass(json) {
  return json.elements.map((el) => {
    const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
    if (lat == null || lon == null) return null;
    const t = el.tags || {};
    const mat = (t.material || '').toLowerCase().split(';')[0].trim();
    const type = t.swing === 'yes' ? 'balancoire' : (MATERIAL_TO_TYPE[mat] || null);
    const name = t.name || t.memorial || (t.inscription ? t.inscription.slice(0, 80) : null);
    return [`${el.type}/${el.id}`, +lat.toFixed(6), +lon.toFixed(6), name, type];
  }).filter(Boolean);
}

async function loadCell(key) {
  if (cellState.has(key)) return;
  cellState.set(key, 'loading');
  try {
    const cached = JSON.parse(localStorage.getItem(CACHE_PREFIX + key) || 'null');
    if (cached && Date.now() - cached.t < CACHE_DAYS * 864e5) { ingest(cached.rows); cellState.set(key, 'done'); return; }
  } catch (e) { /* cache illisible */ }
  const [i, j] = key.split('_').map(Number);
  const bbox = [i * CELL, j * CELL, (i + 1) * CELL, (j + 1) * CELL].map((n) => n.toFixed(4)).join(',');
  const q = `[out:json][timeout:60];nwr["amenity"="bench"](${bbox});out center tags;`;
  try {
    const rows = parseOverpass(await overpass(q, 40000));
    ingest(rows);
    try { localStorage.setItem(CACHE_PREFIX + key, JSON.stringify({ t: Date.now(), rows })); } catch (e) { /* plein */ }
    cellState.set(key, 'done');
  } catch (e) {
    cellState.delete(key); // échec : nouvel essai automatique plus tard
    throw e;
  }
}

async function overpass(q, timeoutMs = 25000) {
  for (let k = 0; k < OVERPASS.length * 2; k++) {
    const url = OVERPASS[serverIdx % OVERPASS.length];
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      const r = await fetch(url, { method: 'POST', signal: ctl.signal, body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      clearTimeout(timer);
      if (!r.ok) throw new Error(String(r.status));
      return await r.json();
    } catch (e) {
      serverIdx++;
      await new Promise((ok) => setTimeout(ok, k < OVERPASS.length ? 300 : 1500));
    }
  }
  throw new Error('overpass');
}

// Zones préchargées (data/<zone>.json, mis à jour chaque semaine par GitHub Actions) :
// beaucoup plus rapide et fiable que d'interroger Overpass depuis le téléphone.
// Villes préchargées : mêmes zones que scripts/fetch-benches.mjs. Ailleurs, Overpass en direct.
const ZONES = {
  sydney: [-34.12, 150.6, -33.57, 151.35],
  paris: [48.8, 2.22, 48.92, 2.47],
  'new-york': [40.49, -74.27, 40.92, -73.68],
  santiago: [-33.65, -70.85, -33.3, -70.45],
  bangkok: [13.55, 100.35, 13.95, 100.8],
  maurice: [-20.55, 57.3, -19.95, 57.82],
};
const zoneState = {};
async function loadZonesFor(b) {
  const jobs = Object.entries(ZONES)
    .filter(([z, [s, w, n, e]]) => !zoneState[z] && b.getSouth() < n && b.getNorth() > s && b.getWest() < e && b.getEast() > w)
    .map(([z]) => { zoneState[z] = true; return loadPrebuilt(z); });
  await Promise.all(jobs);
}
async function loadPrebuilt(zone) {
  try {
    const r = await fetch(`data/${zone}.json`);
    if (!r.ok) return;
    const { bbox: [s, w, n, e], rows } = await r.json();
    ingest(rows);
    for (let i = Math.ceil(s / CELL); (i + 1) * CELL <= n; i++)
      for (let j = Math.ceil(w / CELL); (j + 1) * CELL <= e; j++) cellState.set(`${i}_${j}`, 'done');
  } catch (e) { /* pas de fichier : on passera par Overpass */ }
}

// Banc complet = données OSM + ce que le joueur a ajouté ou corrigé.
// Bancs décrits ou ajoutés par les joueurs (serveur), par-dessus les données OSM.
const community = new Map();
async function loadCommunity(bounds) {
  if (!sb) return;
  const [s, w, n, e] = [bounds.getSouth(), bounds.getWest(), bounds.getNorth(), bounds.getEast()];
  if (n - s > 1 || e - w > 1) return;
  try {
    const rows = await rpc('benches_in_bbox', { s, w, n, e });
    for (const r of rows) community.set(r.id, { id: r.id, lat: r.lat, lon: r.lon, name: r.name, type: r.type, view: r.view, access: r.access, extreme: r.extreme, missing: r.missing, described: r.described });
  } catch (err) { /* hors ligne : on garde les données locales */ }
}
function bench(id) {
  const base = osm.get(id) || community.get(id) || S.added.find((b) => b.id === id);
  if (!base) return null;
  const c = community.get(id);
  const b = Object.assign({ view: 3, access: 3, extreme: false, missing: false }, base, c && c.described ? c : {}, c && c.missing ? { missing: true } : {}, S.edits[id] || {});
  if (S.reported[id]) b.missing = true;
  return b;
}
function allBenches() {
  const ids = new Set([...osm.keys(), ...community.keys(), ...S.added.map((b) => b.id)]);
  return [...ids].map(bench);
}

// Nom du lieu (rue, parc, quartier) via Nominatim, mis en cache. Une requête à la fois (règle d'usage).
const placeCache = (() => { try { return JSON.parse(localStorage.getItem('banco.places') || '{}'); } catch (e) { return {}; } })();
let placeQueue = Promise.resolve();
function placeName(b) {
  const key = `${b.lat.toFixed(4)},${b.lon.toFixed(4)}`;
  if (key in placeCache) return Promise.resolve(placeCache[key]);
  placeQueue = placeQueue.then(async () => {
    if (key in placeCache) return placeCache[key];
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=17&accept-language=fr&lat=${b.lat}&lon=${b.lon}`);
      const j = await r.json(), a = j.address || {};
      const spot = j.name || a.leisure || a.park || a.road || a.pedestrian || a.footway || a.path || '';
      const area = a.suburb || a.neighbourhood || a.village || a.town || a.city || '';
      placeCache[key] = [spot, area].filter(Boolean).join(', ') || null;
      try { localStorage.setItem('banco.places', JSON.stringify(placeCache)); } catch (e) { /* plein */ }
    } catch (e) { return null; }
    await new Promise((ok) => setTimeout(ok, 1000));
    return placeCache[key];
  });
  return placeQueue;
}

// ---------------------------------------------------------------- Utilitaires
function distance(a, b) {
  const R = 6371000, r = (d) => d * Math.PI / 180;
  const dLat = r(b.lat - a.lat), dLon = r(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const fmtDist = (m) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const benchTitle = (b) => b.name || (b.type ? t('tt.' + b.type) : t('mystery'));
const stars = (n) => '★'.repeat(n) + '☆'.repeat(5 - n);
const $ = (s) => document.querySelector(s);
const visited = (id) => (S.visits[id] || []).length > 0;
const today = () => new Date().toDateString();

let toastTimer;
function toast(msg, xp = false) {
  const t = $('#toast');
  t.textContent = msg; t.className = xp ? 'xp' : ''; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}
function status(msg) { const s = $('#status'); s.textContent = msg || ''; s.hidden = !msg; }

// ---------------------------------------------------------------- Carte
const SYDNEY = [-33.8688, 151.2093];
const map = L.map('map', { zoomControl: false, preferCanvas: true, attributionControl: true }).setView(S.lastPos || SYDNEY, S.lastPos ? 16 : 15);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
}).addTo(map);
const renderer = L.canvas({ padding: 0.3, tolerance: 8 });
const layer = L.layerGroup().addTo(map);
const MIN_ZOOM_BENCHES = 13;
const TAP_RADIUS = 28; // px : zone de toucher généreuse pour un doigt
let shown = [];

function redraw() {
  layer.clearLayers();
  shown = [];
  if (map.getZoom() < MIN_ZOOM_BENCHES) { status(t('zoom_in')); return; }
  const bounds = map.getBounds().pad(0.2);
  let n = 0;
  for (const b of allBenches()) {
    if (!bounds.contains([b.lat, b.lon])) continue;
    const r = RARITIES[rarityOf(b)];
    const isSel = selected === b.id;
    L.circleMarker([b.lat, b.lon], {
      renderer,
      radius: isSel ? 13 : visited(b.id) ? 9 : 8,
      color: isSel ? '#e0812e' : visited(b.id) ? '#16302b' : '#333333',
      weight: isSel ? 4 : visited(b.id) ? 3 : 1.5,
      fillColor: r.color,
      fillOpacity: 1,
      interactive: false,
    }).addTo(layer);
    shown.push(b);
    n++;
  }
  const loading = [...cellState.values()].includes('loading');
  status(loading ? t('loading') : n === 0 ? t('none_here') : '');
}

let retryDelay = 5000, retryTimer = null, loadingNow = false, loadAgain = false;
async function loadVisible() {
  // Un seul chargement à la fois ; un déplacement pendant ce temps relance après.
  if (loadingNow) { loadAgain = true; return; }
  loadingNow = true;
  try { await loadVisibleOnce(); } finally { loadingNow = false; }
  if (loadAgain) { loadAgain = false; loadVisible(); }
}
async function loadVisibleOnce() {
  if (map.getZoom() < MIN_ZOOM_BENCHES) { redraw(); return; }
  const b = map.getBounds();
  await Promise.all([loadZonesFor(b), loadCommunity(b.pad(0.2))]);
  const keys = new Set();
  for (let lat = b.getSouth(); lat < b.getNorth() + CELL; lat += CELL)
    for (let lon = b.getWest(); lon < b.getEast() + CELL; lon += CELL)
      keys.add(cellKey(Math.min(lat, b.getNorth()), Math.min(lon, b.getEast())));
  const c = map.getCenter();
  const centerKey = cellKey(c.lat, c.lng);
  const todo = [...keys].filter((k) => !cellState.has(k))
    .sort((a, b) => (b === centerKey) - (a === centerKey)).slice(0, 6);
  if (!todo.length) { redraw(); return; }
  status(t('loading'));
  // Une case à la fois : les serveurs Overpass limitent les requêtes simultanées.
  let failed = false;
  for (const k of todo) {
    try { await loadCell(k); } catch (e) { failed = true; }
    redraw();
  }
  clearTimeout(retryTimer);
  if (failed) {
    // Serveurs OSM saturés : nouvel essai automatique, de plus en plus espacé.
    status(t('osm_busy', { s: Math.round(retryDelay / 1000) }));
    retryTimer = setTimeout(loadVisible, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 120000);
  } else retryDelay = 5000;
  if (pendingReminder) { pendingReminder = false; showReminder(); }
}
map.on('moveend', loadVisible);
// Un toucher sur la carte ouvre le banc le plus proche du doigt, sinon ferme la fiche.
map.on('click', (e) => {
  const p = e.containerPoint;
  let best = null, bestD = TAP_RADIUS;
  for (const b of shown) {
    const q = map.latLngToContainerPoint([b.lat, b.lon]);
    const d = Math.hypot(q.x - p.x, q.y - p.y);
    if (d < bestD) { bestD = d; best = b; }
  }
  if (best) openBench(best.id); else closeSheet();
});

// ---------------------------------------------------------------- Position GPS
let me = null; // {lat, lon, acc}
let meMarker = null, meCircle = null, follow = false;
function startGps() {
  if (!('geolocation' in navigator)) { toast(t('no_gps')); return; }
  navigator.geolocation.watchPosition((p) => {
    const first = !me;
    me = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy };
    const ll = [me.lat, me.lon];
    if (!S.lastPos || distance({ lat: S.lastPos[0], lon: S.lastPos[1] }, me) > 200) { S.lastPos = [+me.lat.toFixed(4), +me.lon.toFixed(4)]; save(); }
    if (!meMarker) {
      meMarker = L.marker(ll, { icon: L.divIcon({ className: '', html: '<div class="me-dot"></div>', iconSize: [18, 18] }), interactive: false, keyboard: false }).addTo(map);
      meCircle = L.circle(ll, { radius: me.acc, color: '#1e88e5', weight: 1, fillOpacity: 0.08, interactive: false }).addTo(map);
    } else { meMarker.setLatLng(ll); meCircle.setLatLng(ll).setRadius(me.acc); }
    if (first || follow) map.setView(ll, first ? 17 : map.getZoom());
    $('#btn-locate').classList.add('active');
    if (selected) openBench(selected, true);
  }, (err) => {
    if (err.code === 1) toast(t('allow_loc'));
  }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
}

// ---------------------------------------------------------------- Fiche d'un banc
let selected = null;
const sheet = $('#sheet');
function showSheet(html) {
  sheet.innerHTML = '<div class="grab"></div>' + html;
  sheet.hidden = false;
  document.body.classList.add('sheet-open');
}
function closeSheet() {
  sheet.hidden = true;
  document.body.classList.remove('sheet-open');
  if (selected) { selected = null; redraw(); }
}

async function openBench(id, keepScroll = false) {
  const b = bench(id); if (!b) return;
  const prevScroll = sheet.scrollTop;
  if (selected !== id) { selected = id; redraw(); }
  const rk = rarityOf(b), r = RARITIES[rk];
  const d = me ? distance(me, b) : null;
  const near = d != null && d <= CHECKIN_RADIUS;
  const visits = S.visits[id] || [];
  const sitToday = visits.some((t) => new Date(t).toDateString() === today());
  const firstVisit = visits.length === 0;
  const rating = S.ratings[id] || 0;

  let action;
  if (b.missing) action = `<p class="muted">${t('missing_info')}</p>`;
  else if (sitToday) action = `<button class="btn btn-main" disabled>${t('sat_today')}</button>`;
  else if (near) action = `<button class="btn btn-main" data-act="checkin">${t('sit_here', { xp: firstVisit ? r.xp : XP.again })}</button>`;
  else action = `<button class="btn btn-main" disabled>${d == null ? t('need_loc') : t('get_closer', { d: fmtDist(d - CHECKIN_RADIUS) })}</button>`;

  const canRate = visits.length > 0;
  const described = !!S.edits[id] || id.startsWith('me/') || id.startsWith('u/') || !!(community.get(id) && community.get(id).described);
  const starsOr = (n) => (described ? stars(n) : t('to_rate'));
  const title = benchTitle(b);
  const intro = described ? '' : `<div class="hint">${t('hint')}</div>`;
  const subline = (place) => [
    place,
    d == null ? (place ? '' : t('dist_unknown')) : t('at_dist', { d: fmtDist(d) }),
    visits.length === 1 ? t('visits_one') : visits.length > 1 ? t('visits_many', { n: visits.length }) : '',
    id.startsWith('me/') || S.added.some((x) => x.id === id) ? t('added_by_you') : '',
  ].filter(Boolean).join(' · ');
  showSheet(`
    <div class="row">
      <span class="chip" style="background:${r.color};color:${r.text}">${rLabel(rk)}</span>
      <button class="close" data-act="close" aria-label="${t('close')}">✕</button>
    </div>
    <h2>${esc(title)}</h2>
    <p class="muted" id="addr">${subline(null)}</p>
    <div class="facts">
      <div class="fact"><b>${t('f_type')}</b><span>${b.type ? typeName(b.type) : t('unknown')}</span></div>
      <div class="fact"><b>${t('f_view')}</b><span>${starsOr(b.view)}</span></div>
      <div class="fact"><b>${t('f_access')}</b><span>${starsOr(b.access)}</span></div>
      <div class="fact"><b>${t('f_extreme')}</b><span>${described ? (b.extreme ? t('yes') : t('no')) : t('to_discover')}</span></div>
    </div>
    ${intro}
    ${action}
    ${canRate ? `<h3>${t('your_rating')}</h3><div class="stars" role="group" aria-label="${t('your_rating')}">${[1, 2, 3, 4, 5].map((n) => `<button data-rate="${n}" class="${n <= rating ? 'on' : ''}" aria-label="${n} ★">★</button>`).join('')}</div>${rating ? '' : `<p class="muted">${t('first_rating', { xp: XP.rate })}</p>`}` : `<p class="muted">${t('rate_after')}</p>`}
    <h3>${t('photos')}</h3>
    <div class="photos" id="photos"><span class="muted">${t('no_photo')}</span></div>
    <div class="btn-row">
      ${canRate ? `<label class="btn btn-soft" style="display:grid;place-items:center">${t('add_photo')}<input type="file" accept="image/*" capture="environment" id="photo-in" hidden></label>` : `<button class="btn btn-soft" disabled>${t('photo_after')}</button>`}
      ${canRate ? `<button class="btn btn-soft" data-act="edit">${t('describe')}</button>` : `<button class="btn btn-soft" disabled>${t('describe_after')}</button>`}
    </div>
    ${!b.missing ? `<button class="btn btn-soft" data-act="missing" ${near ? '' : 'disabled'}>${t('report')}${near ? ` · +${XP.missing} XP` : ` ${t('on_site')}`}</button>` : ''}
    <button class="btn btn-soft" data-act="go">${t('directions')}</button>
  `);
  if (keepScroll) sheet.scrollTop = prevScroll;

  placeName(b).then((name) => {
    const el = $('#addr'); if (!name || !el || selected !== id) return;
    el.textContent = subline(name);
  });
  getPhotos(id).then((blobs) => {
    const box = $('#photos'); if (!box || selected !== id || !blobs.length) return;
    box.innerHTML = '';
    for (const bl of blobs) { const img = new Image(); img.alt = t('bench_photo'); img.src = URL.createObjectURL(bl); box.appendChild(img); }
  });
  const inp = $('#photo-in');
  if (inp) inp.onchange = async () => {
    const f = inp.files && inp.files[0]; if (!f) return;
    try { await addPhoto(id, await shrink(f)); S.photos = (S.photos || 0) + 1; save(); toast(t('photo_added')); checkBadges(); openBench(id, true); }
    catch (e) { toast(t('photo_fail')); }
  };
}

sheet.addEventListener('click', (e) => {
  const t = e.target.closest('button'); if (!t) return;
  const act = t.dataset.act, id = selected;
  if (t.dataset.rate) return rate(id, +t.dataset.rate);
  if (act === 'close') return closeSheet();
  if (act === 'checkin') return checkIn(id);
  if (act === 'missing') return reportMissing(id);
  if (act === 'edit') return editBench(id);
  if (act === 'go') { const b = bench(id); window.open(`https://www.openstreetmap.org/directions?route=${me ? `${me.lat},${me.lon}` : ''};${b.lat},${b.lon}`, '_blank'); }
  if (act === 'back') return openBench(id);
});

let busy = false;
async function checkIn(id) {
  const b = bench(id);
  if (!me || distance(me, b) > CHECKIN_RADIUS) { toast(t('too_far')); return openBench(id); }
  if (busy) return;
  let serverXp = null;
  if (online() && !id.startsWith('me/')) {
    busy = true;
    try {
      const r = await rpc('check_in', { p_bench: id, p_lat: me.lat, p_lon: me.lon, p_acc: me.acc, p_bench_lat: b.lat, p_bench_lon: b.lon });
      serverXp = r.xp;
    } catch (e) { toast(errText(e)); return; } finally { busy = false; }
  }
  const first = !visited(id);
  (S.visits[id] = S.visits[id] || []).push(Date.now());
  if (first) S.caught[id] = rarityOf(b);
  S.lastActive = Date.now();
  save();
  const rec = { id, t: Date.now(), lat: b.lat, lon: b.lon };
  S.checks.push(rec); save();
  const xp = serverXp != null ? serverXp : first ? RARITIES[rarityOf(b)].xp : XP.again;
  if (first) gain(xp, 'w_checkin', { r: rarityOf(b) });
  else gain(xp, 'w_again');
  redraw();
  openBench(id);
  enrich(rec);
  if (first) queueIso({ id, lat: b.lat, lon: b.lon, self: !id.startsWith('me/') });
}

// Météo et altitude au moment du check-in (Open-Meteo, gratuit et sans clé).
async function enrich(rec) {
  try {
    const u = `https://api.open-meteo.com/v1/forecast?latitude=${rec.lat}&longitude=${rec.lon}&current=temperature_2m,weather_code,wind_speed_10m`;
    const j = await (await fetch(u)).json();
    Object.assign(rec, { temp: j.current.temperature_2m, code: j.current.weather_code, wind: j.current.wind_speed_10m, elev: j.elevation });
    save();
    toast(t('weather', { t: Math.round(rec.temp), e: Math.round(rec.elev) }));
    checkBadges();
  } catch (e) { /* hors ligne : pas de badge météo pour ce check-in */ }
}

// Isolement : combien d'autres bancs OSM dans un rayon donné, à vol d'oiseau.
const ISO_RADII = [1000, 5000, 50000, 500000];
function queueIso(job) { S.isoTodo.push(job); save(); runIso(); }
let isoBusy = false;
async function runIso() {
  if (isoBusy || !S.isoTodo.length) return;
  isoBusy = true;
  const job = S.isoTodo[0];
  try {
    for (const r of ISO_RADII) {
      const q = `[out:json][timeout:60];nwr["amenity"="bench"](around:${r},${job.lat},${job.lon});out count;`;
      const j = await overpass(q, 70000);
      const total = +(j.elements[0]?.tags?.total ?? 0);
      const others = total - (job.self ? 1 : 0);
      if (others > 0) break;
      S.iso[job.id] = r; save();
    }
    S.isoTodo.shift(); save();
    checkBadges();
  } catch (e) { /* serveur saturé : on réessaiera au prochain lancement */ }
  isoBusy = false;
  if (S.isoTodo.length) setTimeout(runIso, 30000);
}

async function rate(id, n) {
  if (!visited(id)) return;
  let xp = S.ratings[id] ? 0 : XP.rate;
  if (online() && !id.startsWith('me/')) {
    try { xp = (await rpc('rate_bench', { p_bench: id, p_stars: n })).xp; } catch (e) { return toast(errText(e)); }
  }
  S.ratings[id] = n; save();
  if (xp) gain(xp, 'w_rate'); else toast(t('rating_updated'));
  openBench(id, true);
}

async function reportMissing(id) {
  const b = bench(id);
  if (!me || distance(me, b) > CHECKIN_RADIUS) return toast(t('go_to_report'));
  let xp = XP.missing;
  if (online() && !id.startsWith('me/')) {
    try { xp = (await rpc('report_missing', { p_bench: id, p_lat: me.lat, p_lon: me.lon, p_acc: me.acc })).xp; } catch (e) { return toast(errText(e)); }
  }
  S.reported[id] = true; S.lastActive = Date.now(); save();
  gain(xp, 'w_report');
  redraw(); openBench(id);
}

function benchForm(b, submitLabel) {
  return `
    <form class="edit" id="bench-form">
      <label>${t('name')}<input type="text" name="name" maxlength="80" value="${esc(b.name || '')}" placeholder="${esc(t('name_ph'))}"></label>
      <label>${t('f_type')}<select name="type"><option value="">${t('unknown')}</option>${TYPES.map((k) => `<option value="${k}" ${b.type === k ? 'selected' : ''}>${typeName(k)}</option>`).join('')}</select></label>
      <label>${t('view_lbl')} : <output id="o-view">${b.view}</output>/5<input type="range" name="view" min="1" max="5" value="${b.view}"></label>
      <label>${t('access_lbl')} : <output id="o-access">${b.access}</output>/5<input type="range" name="access" min="1" max="5" value="${b.access}"></label>
      <label class="check"><input type="checkbox" name="extreme" ${b.extreme ? 'checked' : ''}>${t('extreme_lbl')}</label>
      <p class="muted" id="form-rarity"></p>
      <button class="btn btn-main" type="submit">${submitLabel}</button>
      <button class="btn btn-soft" type="button" data-act="${selected ? 'back' : 'close'}">${t('cancel')}</button>
    </form>`;
}
function wireForm(onSubmit) {
  const f = $('#bench-form');
  const read = () => ({
    name: f.name.value.trim() || null,
    type: f.type.value || null,
    view: +f.view.value, access: +f.access.value, extreme: f.extreme.checked,
  });
  const upd = () => {
    $('#o-view').textContent = f.view.value; $('#o-access').textContent = f.access.value;
    $('#form-rarity').textContent = t('rarity_lbl', { r: rLabel(rarityOf({ ...read(), missing: false })) });
  };
  f.addEventListener('input', upd); upd();
  f.addEventListener('submit', (e) => { e.preventDefault(); onSubmit(read()); });
}

function editBench(id) {
  const b = bench(id);
  showSheet(`<div class="row"><h2>${t('describe_title')}</h2><button class="close" data-act="back" aria-label="${t('back')}">✕</button></div>${benchForm(b, t('save_btn'))}`);
  wireForm(async (v) => {
    if (online() && !id.startsWith('me/')) {
      try { await rpc('describe_bench', { p_bench: id, p_name: v.name || '', p_type: v.type, p_view: v.view, p_access: v.access, p_extreme: v.extreme }); }
      catch (e) { return toast(errText(e)); }
      community.set(id, Object.assign({}, bench(id), v, { described: true }));
    }
    S.edits[id] = Object.assign({}, S.edits[id], v); save();
    toast(t('updated')); redraw(); openBench(id); checkBadges();
  });
}

function addBench() {
  if (!me) return toast(t('need_loc_add'));
  if (me.acc > 60) return toast(t('gps_bad', { m: Math.round(me.acc) }));
  const near = allBenches().find((b) => distance(me, b) < 8);
  if (near) { toast(t('already_here')); return openBench(near.id); }
  selected = null;
  showSheet(`<div class="row"><h2>${t('new_here')}</h2><button class="close" data-act="close" aria-label="${t('close')}">✕</button></div><p class="muted">${t('new_pos', { xp: XP.add })}</p>${benchForm({ view: 3, access: 3, extreme: false }, t('add_btn'))}`);
  wireForm(async (v) => {
    let newId = `me/${Date.now()}`, xp = XP.add;
    if (online()) {
      try {
        const r = await rpc('add_bench', { p_lat: me.lat, p_lon: me.lon, p_acc: me.acc, p_name: v.name || '', p_type: v.type, p_view: v.view, p_access: v.access, p_extreme: v.extreme });
        newId = r.id; xp = r.xp;
      } catch (e) { return toast(errText(e)); }
    }
    const b = Object.assign({ id: newId, lat: +me.lat.toFixed(6), lon: +me.lon.toFixed(6) }, v);
    S.added.push(b);
    (S.visits[b.id] = []).push(Date.now()); // l'ajouter, c'est s'y asseoir
    S.caught[b.id] = rarityOf(b);
    const rec = { id: b.id, t: Date.now(), lat: b.lat, lon: b.lon };
    S.checks.push(rec);
    S.lastActive = Date.now(); save();
    gain(xp, 'w_add');
    redraw(); openBench(b.id);
    enrich(rec);
    queueIso({ id: b.id, lat: b.lat, lon: b.lon, self: false });
  });
}

// ---------------------------------------------------------------- Classement
function scoreOf(b) {
  // Vue, note du joueur (ou la vue à défaut) et difficulté d'accès.
  const note = S.ratings[b.id] || b.view;
  return b.view * 2 + note * 2 + (5 - b.access) * 1.5 + (b.extreme ? 3 : 0);
}
function showTop() {
  selected = null; redraw();
  const bounds = map.getBounds();
  const list = allBenches().filter((b) => !b.missing && bounds.contains([b.lat, b.lon]))
    .sort((a, b) => scoreOf(b) - scoreOf(a)).slice(0, 20);
  showSheet(`
    <div class="row"><h2>${t('top_title')}</h2><button class="close" data-act="close" aria-label="${t('close')}">✕</button></div>
    <p class="muted">${t('top_sub')}</p>
    ${list.length ? `<ul class="list">${list.map((b, i) => { const r = RARITIES[rarityOf(b)]; return `<li><button data-open="${esc(b.id)}"><span class="rank">${i + 1}</span><span class="dot" style="background:${r.color}"></span><span>${esc(benchTitle(b))}${visited(b.id) ? ' ✓' : ''}<br><small class="muted">${rLabel(rarityOf(b))}${me ? ` · ${fmtDist(distance(me, b))}` : ''}</small></span><span class="score">${scoreOf(b).toFixed(0)}</span></button></li>`; }).join('')}</ul>` : `<p>${t('top_empty')}</p>`}
  `);
}
sheet.addEventListener('click', (e) => {
  const t = e.target.closest('[data-open]'); if (!t) return;
  const b = bench(t.dataset.open); if (!b) return;
  map.setView([b.lat, b.lon], Math.max(map.getZoom(), 17));
  openBench(b.id);
});

// ---------------------------------------------------------------- Profil, collection, badges
function stats() {
  const ids = Object.keys(S.visits).filter((id) => S.visits[id].length);
  const coll = Object.fromEntries(RARITY_ORDER.map((k) => [k, 0]));
  const types = {};
  for (const id of ids) {
    const b = bench(id);
    if (b) { coll[S.caught[id] || rarityOf(b)]++; if (b.type) types[b.type] = (types[b.type] || 0) + 1; }
  }
  const stamps = Object.values(S.visits).flat();
  const dayKey = (t) => new Date(t).toDateString();
  const perDay = {};
  for (const t of stamps) perDay[dayKey(t)] = (perDay[dayKey(t)] || 0) + 1;
  // Plus longue série de jours consécutifs avec au moins un check-in
  let streak = 0, run = 0, prev = null;
  for (const d of Object.keys(perDay).map((k) => new Date(k)).sort((x, y) => x - y)) {
    run = prev && Math.round((d - prev) / 864e5) === 1 ? run + 1 : 1;
    streak = Math.max(streak, run); prev = d;
  }
  const hours = stamps.map((t) => new Date(t).getHours());
  const md = stamps.map((t) => { const d = new Date(t); return `${d.getMonth() + 1}-${d.getDate()}`; });
  const C = S.checks.filter((c) => c.temp != null);
  // Plus grand écart entre deux bancs visités (échantillon limité pour rester rapide)
  const pts = S.checks.slice(-300);
  let spread = 0;
  for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++) spread = Math.max(spread, distance(pts[i], pts[j]));
  const isoMax = Math.max(0, ...Object.values(S.iso));
  const codes = new Set(C.map((c) => c.code));
  const has = (list) => list.some((c) => codes.has(c));
  return {
    benches: ids.length, coll, types, typeCount: Object.keys(types).length,
    checkins: stamps.length, days: Object.keys(perDay).length, streak, bestDay: Math.max(0, ...Object.values(perDay)),
    ratings: Object.keys(S.ratings).length, added: S.added.length, reported: Object.keys(S.reported).length,
    photos: S.photos || 0, edits: Object.keys(S.edits).length,
    early: hours.some((h) => h >= 4 && h < 6), night: hours.some((h) => h < 4), noon: hours.some((h) => h === 12),
    xmas: md.includes('12-25'), newyear: md.includes('1-1'), valentine: md.includes('2-14'), halloween: md.includes('10-31'),
    minT: Math.min(Infinity, ...C.map((c) => c.temp)), maxT: Math.max(-Infinity, ...C.map((c) => c.temp)),
    maxWind: Math.max(0, ...C.map((c) => c.wind || 0)),
    maxElev: Math.max(-Infinity, ...C.map((c) => c.elev ?? -Infinity)), minElev: Math.min(Infinity, ...C.map((c) => c.elev ?? Infinity)),
    rain: has([51, 53, 55, 61, 63, 65, 80, 81, 82]), snow: has([71, 73, 75, 77, 85, 86]), storm: has([95, 96, 99]), fog: has([45, 48]),
    spread, isoMax,
    north: S.checks.some((c) => c.lat > 0), south: S.checks.some((c) => c.lat < 0),
  };
}

// Formats selon la langue choisie.
const num = (n) => new Intl.NumberFormat(window.I18N.locale()).format(n);
const km = (m) => (m >= 1000 ? `${num(m / 1000)} km` : `${num(m)} m`);
const deg = (c) => `${c > 0 ? '+' : c < 0 ? '−' : ''}${num(Math.abs(c))} °C`;
const hour = (h) => `${String(h).padStart(2, '0')}:00`;
const day = (m, d) => new Date(2000, m - 1, d).toLocaleDateString(window.I18N.locale(), { day: 'numeric', month: 'long' });
const times = (label, n) => `${label} × ${num(n)}`;

// [id, palier, test, description] : le palier fixe l'XP gagnée. Les noms viennent de i18n.js (même ordre).
const B = (id, tier, test, desc) => [id, tier, test, desc];
const BADGES = [
  // Collection
  B('premier', 'bronze', (s) => s.benches >= 1, () => t('bd_first')),
  ...[['flaneur', 10, 'bronze'], ['pilier', 50, 'argent'], ['centurion', 100, 'argent'], ['collectionneur', 250, 'or'], ['maitre', 500, 'or'], ['legende-banc', 1000, 'legende']]
    .map(([id, n, tier]) => B(id, tier, (s) => s.benches >= n, () => t('bd_benches', { n: num(n) }))),
  // Raretés
  ...[['galere', 'galere', 1, 'bronze'], ['galere10', 'galere', 10, 'argent'], ['panorama', 'panorama', 1, 'bronze'], ['panorama10', 'panorama', 10, 'argent'],
    ['expedition', 'expedition', 1, 'argent'], ['expedition5', 'expedition', 5, 'or'], ['platinium', 'platinium', 1, 'or'], ['platinium3', 'platinium', 3, 'legende']]
    .map(([id, r, n, tier]) => B(id, tier, (s) => s.coll[r] >= n, () => times(rLabel(r), n))),
  // Types
  ...TYPES.map((k) => B(`type-${k}`, 'bronze', (s) => (s.types[k] || 0) >= 5, () => times(t('tt.' + k), 5))),
  B('materiaux', 'or', (s) => s.typeCount >= 7, () => t('bd_all_types')),
  // Cartographie
  ...[['cartographe', 'added', 1, 'bronze', 'act_add'], ['batisseur', 'added', 10, 'argent', 'act_add'], ['geometre', 'added', 50, 'or', 'act_add'],
    ['detective', 'reported', 1, 'bronze', 'act_report'], ['enqueteur', 'reported', 10, 'argent', 'act_report'],
    ['critique', 'ratings', 10, 'bronze', 'act_rate'], ['guide', 'ratings', 50, 'argent', 'act_rate'],
    ['photographe', 'photos', 1, 'bronze', 'act_photo'], ['reporter', 'photos', 25, 'argent', 'act_photo'], ['descripteur', 'edits', 10, 'bronze', 'act_describe']]
    .map(([id, field, n, tier, act]) => B(id, tier, (s) => s[field] >= n, () => times(t(act), n))),
  // Isolement, à vol d'oiseau
  ...[['iso1', 1000, 'bronze'], ['iso5', 5000, 'argent'], ['iso50', 50000, 'or'], ['iso500', 500000, 'legende']]
    .map(([id, m, tier]) => B(id, tier, (s) => s.isoMax >= m, () => t('bd_iso', { d: km(m) }))),
  // Météo au moment du check-in
  ...[['frais', 5, 'bronze'], ['gel', -5, 'argent'], ['grand-froid', -25, 'legende']]
    .map(([id, c, tier]) => B(id, tier, (s) => s.minT <= c, () => t('bd_tmin', { t: deg(c) }))),
  ...[['chaleur', 30, 'bronze'], ['canicule', 35, 'argent'], ['fournaise', 45, 'legende']]
    .map(([id, c, tier]) => B(id, tier, (s) => s.maxT >= c, () => t('bd_tmax', { t: deg(c) }))),
  B('pluie', 'bronze', (s) => s.rain, () => t('bd_rain')),
  B('neige', 'argent', (s) => s.snow, () => t('bd_snow')),
  B('orage', 'or', (s) => s.storm, () => t('bd_storm')),
  B('brouillard', 'argent', (s) => s.fog, () => t('bd_fog')),
  B('vent', 'argent', (s) => s.maxWind >= 50, () => t('bd_wind', { v: 50 })),
  // Altitude
  ...[['alt1000', 1000, 'argent'], ['alt2500', 2500, 'or'], ['alt4000', 4000, 'legende']]
    .map(([id, m, tier]) => B(id, tier, (s) => s.maxElev >= m, () => t('bd_alt', { m: `${num(m)} m` }))),
  B('sous-mer', 'or', (s) => s.minElev < 0, () => t('bd_below')),
  // Voyages
  B('voyageur', 'bronze', (s) => s.spread >= 100000, () => t('bd_spread', { d: km(100000) })),
  B('globe', 'argent', (s) => s.spread >= 1000000, () => t('bd_spread', { d: km(1000000) })),
  B('hemispheres', 'or', (s) => s.north && s.south, () => t('bd_hemi')),
  B('monde', 'legende', (s) => s.spread >= 10000000, () => t('bd_spread', { d: km(10000000) })),
  // Rythme
  B('marathon', 'argent', (s) => s.bestDay >= 10, () => t('bd_day', { n: 10 })),
  B('ultra', 'or', (s) => s.bestDay >= 30, () => t('bd_day', { n: 30 })),
  ...[['serie3', 3, 'bronze'], ['serie7', 7, 'argent'], ['serie30', 30, 'legende']]
    .map(([id, n, tier]) => B(id, tier, (s) => s.streak >= n, () => t('bd_streak', { n }))),
  B('habitue', 'argent', (s) => s.checkins >= 100, () => t('bd_total', { n: 100 })),
  // Moments
  B('matinal', 'bronze', (s) => s.early, () => t('bd_hours', { a: hour(4), b: hour(6) })),
  B('noctambule', 'bronze', (s) => s.night, () => t('bd_hours', { a: hour(0), b: hour(4) })),
  B('dejeuner', 'bronze', (s) => s.noon, () => t('bd_hours', { a: hour(12), b: hour(13) })),
  B('noel', 'argent', (s) => s.xmas, () => t('bd_date', { date: day(12, 25) })),
  B('nouvel-an', 'argent', (s) => s.newyear, () => t('bd_date', { date: day(1, 1) })),
  B('valentin', 'argent', (s) => s.valentine, () => t('bd_date', { date: day(2, 14) })),
  B('halloween', 'argent', (s) => s.halloween, () => t('bd_date', { date: day(10, 31) })),
];

// Paliers de niveau : les récompenses seront définies plus tard.
const LEVEL_REWARDS = [5, 10, 20, 30, 50, 75, 100];

let checkingBadges = false;
const hasBadge = (id) => S.seenBadges.includes(id) || (online() && account.badges.includes(id));
function checkBadges() {
  if (checkingBadges) return;
  checkingBadges = true;
  const s = stats();
  let delay = 2700;
  for (const [id, tier, test] of BADGES) {
    if (online()) {
      // Connecté : le serveur fixe l'XP du badge et refuse les doublons.
      if (!account.badges.includes(id) && test(s)) {
        account.badges.push(id);
        if (!S.seenBadges.includes(id)) { S.seenBadges.push(id); save(); }
        const wait = delay; delay += 2700;
        rpc('claim_badge', { p_badge: id })
          .then((r) => { if (r && r.xp) setTimeout(() => gain(r.xp, 'w_badge', { b: id }), wait); })
          .catch(() => { account.badges = account.badges.filter((x) => x !== id); });
      }
    } else if (!S.seenBadges.includes(id) && test(s)) {
      S.seenBadges.push(id); save();
      setTimeout(() => gain(BADGE_XP[tier], 'w_badge', { b: id }), delay);
      delay += 2700;
    }
  }
  checkingBadges = false;
}

// ---------------------------------------------------------------- Compte : connexion par code e-mail
let pendingEmail = '';
function accountHtml() {
  if (!sb) return '';
  if (!session) {
    return `<h3>${t('acc_title')}</h3><p class="muted">${t('acc_why')}</p>
      <div class="acc">${pendingEmail
        ? `<p class="muted">${t('code_sent', { email: esc(pendingEmail) })}</p>
           <input id="acc-code" inputmode="numeric" autocomplete="one-time-code" maxlength="10" placeholder="${t('code_ph')}">
           <button class="primary" data-acc="verify">${t('verify')}</button>`
        : `<input id="acc-email" type="email" autocomplete="email" maxlength="254" placeholder="${t('email_ph')}">
           <button class="primary" data-acc="send">${t('send_code')}</button>`}</div>
      <p class="muted">${t('privacy')}</p>`;
  }
  const email = (session.user && session.user.email) || '';
  return `<h3>${t('acc_title')}</h3>
    <p class="muted">${t('signed_as', { email: esc(email) })}${account ? ` · ${num(account.xp)} XP (${t('account_xp')})` : ''}</p>
    <div class="acc"><label>${t('pseudo')}<input id="acc-pseudo" maxlength="20" placeholder="${t('pseudo_ph')}" value="${esc((account && account.pseudo) || '')}"></label>
      <button data-acc="pseudo">${t('save_pseudo')}</button></div>
    <div class="acc"><button data-acc="ranking">${t('ranking')}</button><button data-acc="out">${t('sign_out')}</button></div>
    <p class="muted">${t('privacy')}</p>
    <div class="acc"><button class="danger" data-acc="delete">${t('delete_acc')}</button></div>
    <div id="acc-del" hidden><p class="muted">${t('delete_confirm')}</p><button class="danger" data-acc="delete-yes">${t('delete_yes')}</button></div>`;
}
let accBusy = false;
async function accountAction(act) {
  if (accBusy) return;
  accBusy = true;
  try {
    if (act === 'send') {
      const email = ($('#acc-email').value || '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('invalid email');
      const { error } = await sb.auth.signInWithOtp({ email, options: { shouldCreateUser: true, emailRedirectTo: location.origin + location.pathname } });
      if (error) throw error;
      pendingEmail = email; showProfile();
    } else if (act === 'verify') {
      const token = ($('#acc-code').value || '').replace(/\s/g, '');
      const { data, error } = await sb.auth.verifyOtp({ email: pendingEmail, token, type: 'email' });
      if (error) throw error;
      pendingEmail = ''; session = data.session; await loadAccount(); showProfile();
    } else if (act === 'pseudo') {
      const p = ($('#acc-pseudo').value || '').trim();
      await rpc('set_pseudo', { p_pseudo: p });
      account.pseudo = p; toast(t('pseudo_saved'));
    } else if (act === 'ranking') {
      accBusy = false; return showRanking();
    } else if (act === 'out') {
      await sb.auth.signOut(); session = null; account = null; renderHud(); showProfile();
    } else if (act === 'delete') {
      $('#acc-del').hidden = false;
    } else if (act === 'delete-yes') {
      await rpc('delete_my_account');
      await sb.auth.signOut().catch(() => {});
      session = null; account = null; renderHud(); toast(t('deleted')); showProfile();
    }
  } catch (e) {
    toast(act === 'send' && /invalid email/.test(String(e.message)) ? t('email_ph') : errText(e));
  } finally { accBusy = false; }
}
async function showRanking() {
  selected = null; redraw();
  let rows = [];
  try { rows = await rpc('leaderboard'); } catch (e) { toast(errText(e)); return; }
  const mine = account && account.pseudo;
  showSheet(`
    <div class="row"><h2>${t('ranking')}</h2><button class="close" data-act="close" aria-label="${t('close')}">✕</button></div>
    ${rows && rows.length ? `<ol class="ranking">${rows.map((r) => `<li class="${r.pseudo === mine ? 'me' : ''}"><b>${esc(r.pseudo)}</b><span>${num(r.xp)} XP · ${t('level', { n: levelOf(r.xp) })}</span></li>`).join('')}</ol>` : `<p class="muted">${t('no_ranking')}</p>`}
  `);
}

function showProfile() {
  selected = null; redraw();
  const s = stats(), xp = curXp(), lvl = levelOf(xp);
  const nextReward = LEVEL_REWARDS.find((n) => n > lvl);
  const got = BADGES.filter(([id]) => hasBadge(id)).length;
  const tiers = ['legende', 'or', 'argent', 'bronze'];
  const cur = window.I18N.lang;
  showSheet(`
    <div class="row"><h2>${t('level', { n: lvl })}</h2><button class="close" data-act="close" aria-label="${t('close')}">✕</button></div>
    <p class="muted">${t('xp_line', { xp: num(xp), need: num(xpForLevel(lvl + 1) - xp), next: lvl + 1 })}${nextReward ? t('reward_at', { n: nextReward }) : ''}</p>
    <div class="stats">
      <div class="stat"><b>${num(s.benches)}</b><span>${t('s_benches')}</span></div>
      <div class="stat"><b>${num(s.checkins)}</b><span>${t('s_checkins')}</span></div>
      <div class="stat"><b>${got}/${BADGES.length}</b><span>${t('s_badges')}</span></div>
    </div>
    ${accountHtml()}
    <label class="lang">${t('language')}<select id="lang">${window.I18N.LANGS.map(([code, label]) => `<option value="${code}" ${code === cur ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
    <h3>${t('collection')}</h3>
    <div class="collection">${RARITY_ORDER.filter((k) => k !== 'disparu').map((k) => { const r = RARITIES[k]; return `<div class="coll" style="background:${r.color};color:${r.text}"><b>${s.coll[k]}</b><span>${rLabel(k)}</span></div>`; }).join('')}</div>
    <h3>${t('milestones')}</h3>
    <div class="levels">${LEVEL_REWARDS.map((n) => `<div class="lvlstep ${lvl >= n ? 'got' : ''}"><b>${n}</b><span>${lvl >= n ? t('reached') : t('upcoming')}</span></div>`).join('')}</div>
    <p class="muted">${t('rewards_soon')}</p>
    ${tiers.map((tr) => `<h3>${t('badges_tier', { tier: t('tier_' + tr), xp: BADGE_XP[tr] })}</h3><div class="badges">${BADGES.filter((x) => x[1] === tr).map(([id, , , desc]) => `<div class="badge tier-${tr} ${hasBadge(id) ? 'got' : ''}"><b>${esc(badgeName(id))}</b><span>${esc(desc())}</span></div>`).join('')}</div>`).join('')}
    <h3>${t('scale')}</h3>
    <ul class="legend">${RARITY_ORDER.map((k) => `<li><span class="dot" style="background:${RARITIES[k].color}"></span>${rLabel(k)}<span>${k === 'disparu' ? t('report_xp', { xp: XP.missing }) : t('first_pass', { xp: RARITIES[k].xp })}</span></li>`).join('')}
      <li><span class="dot" style="background:#e0812e"></span>${t('again_line')}<span>${t('per_day', { xp: XP.again })}</span></li>
      <li><span class="dot" style="background:#e0812e"></span>${t('add_line')}<span>${XP.add} XP</span></li>
      <li><span class="dot" style="background:#e0812e"></span>${t('rate_line')}<span>${XP.rate} XP</span></li></ul>
    <h3>${t('last_actions')}</h3>
    ${S.log.length ? `<ul class="legend">${S.log.slice(0, 8).map((l) => `<li>${esc(logText(l))}<span>+${l.xp} XP · ${new Date(l.t).toLocaleDateString(window.I18N.locale())}</span></li>`).join('')}</ul>` : `<p class="muted">${t('nothing_yet')}</p>`}
    ${online() ? '' : `<p class="muted" style="margin-top:16px">${t('local_note')}</p>`}
  `);
  document.querySelectorAll('[data-acc]').forEach((el) => { el.onclick = () => accountAction(el.dataset.acc); });
  $('#lang').onchange = (e) => { window.I18N.setLang(e.target.value); renderHud(); showProfile(); };
}

function showLegend() {
  selected = null; redraw();
  showSheet(`
    <div class="row"><h2>${t('rarities')}</h2><button class="close" data-act="close" aria-label="${t('close')}">✕</button></div>
    <ul class="legend">${RARITY_ORDER.map((k) => `<li><span class="dot" style="background:${RARITIES[k].color}"></span>${rLabel(k)}<span>${t('l_' + k)}</span></li>`).join('')}</ul>
    <p class="muted" style="margin-top:12px">${t('legend_help', { m: CHECKIN_RADIUS })}</p>
  `);
}

// ---------------------------------------------------------------- Rappel après 3 jours
let pendingReminder = false;
function showReminder() {
  const days = Math.floor((Date.now() - S.lastActive) / 864e5);
  const pool = allBenches().filter((b) => !b.missing && !visited(b.id));
  if (!pool.length) return;
  const from = me || { lat: map.getCenter().lat, lon: map.getCenter().lng };
  const best = pool.filter((b) => distance(from, b) < 3000).sort((a, b) => scoreOf(b) - scoreOf(a))[0];
  if (!best) return;
  const box = $('#banner');
  box.innerHTML = `${t('reminder', { d: days, name: esc(benchTitle(best)), dist: me ? t('rem_at', { d: fmtDist(distance(me, best)) }) : '' })}<br><button data-go>${t('go')}</button><button data-x>${t('later')}</button>`;
  box.hidden = false;
  box.querySelector('[data-go]').onclick = () => { box.hidden = true; map.setView([best.lat, best.lon], 17); openBench(best.id); };
  box.querySelector('[data-x]').onclick = () => { box.hidden = true; };
}

// ---------------------------------------------------------------- Interface
function renderHud() {
  const xp = curXp(), lvl = levelOf(xp), lo = xpForLevel(lvl), hi = xpForLevel(lvl + 1);
  $('#hud-level').textContent = lvl;
  $('#hud-xp').textContent = t('hud_xp', { xp: num(xp), next: lvl + 1, at: num(hi) });
  $('#hud-xpfill').style.width = `${Math.round(((xp - lo) / (hi - lo)) * 100)}%`;
}
$('#hud-profile').onclick = showProfile;
$('#btn-legend').onclick = showLegend;
$('#btn-top').onclick = showTop;
$('#btn-add').onclick = addBench;
$('#btn-locate').onclick = () => {
  if (!me) { startGps(); toast(t('locating')); return; }
  follow = true; map.setView([me.lat, me.lon], Math.max(map.getZoom(), 17));
};
map.on('dragstart', () => { follow = false; });

window.I18N.applyDocument();
renderHud();
if (S.lastActive && Date.now() - S.lastActive > REMINDER_DAYS * 864e5) pendingReminder = true;
if (!S.lastActive) S.lastActive = Date.now(), save();
startGps();
status(t('loading'));
loadVisible();
setTimeout(runIso, 5000);
if (sb) {
  sb.auth.getSession().then(({ data }) => { session = data.session; loadAccount(); });
  sb.auth.onAuthStateChange((_ev, s2) => {
    const changed = (s2 && s2.user && s2.user.id) !== (session && session.user && session.user.id);
    session = s2;
    if (changed) setTimeout(loadAccount, 0);
  });
}
})();

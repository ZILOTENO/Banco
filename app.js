/* Banco : chasse aux bancs publics.
 * Carte Leaflet + tuiles OpenStreetMap, bancs chargés en direct depuis Overpass,
 * progression du joueur gardée sur le téléphone (localStorage + IndexedDB pour les photos).
 */
(() => {
'use strict';

// ---------------------------------------------------------------- Règles du jeu
const RARITIES = {
  classique:  { label: 'Classique',  color: '#ffffff', xp: 1,   text: '#17201d' },
  galere:     { label: 'Galère',     color: '#e53935', xp: 25,  text: '#ffffff' },
  panorama:   { label: 'Panorama',   color: '#1e88e5', xp: 30,  text: '#ffffff' },
  expedition: { label: 'Expédition', color: '#f9a825', xp: 60,  text: '#17201d' },
  platinium:  { label: 'Platinium',  color: '#8e24aa', xp: 150, text: '#ffffff' },
  disparu:    { label: 'Disparu',    color: '#111111', xp: 0,   text: '#ffffff' },
};
const RARITY_ORDER = ['classique', 'galere', 'panorama', 'expedition', 'platinium', 'disparu'];
const XP = { missing: 5, add: 50, rate: 5, again: 1 }; // again : chaque nouveau passage, une fois par jour
const BADGE_XP = { bronze: 10, argent: 25, or: 75, legende: 300 };
const CHECKIN_RADIUS = 50; // mètres
const REMINDER_DAYS = 3;

const TYPES = { bois: 'Bois', pierre: 'Pierre', metal: 'Métal', beton: 'Béton', tronc: 'Tronc', design: 'Design', balancoire: 'Balançoire' };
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
function save() { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) { toast('Impossible de sauvegarder sur ce téléphone'); } }

function gain(xp, what) {
  if (!xp) return;
  const before = levelOf(S.xp);
  S.xp += xp;
  S.log.unshift({ t: Date.now(), xp, what });
  S.log = S.log.slice(0, 100);
  save();
  const after = levelOf(S.xp);
  toast(after > before ? `+${xp} XP · Niveau ${after} !` : `+${xp} XP · ${what}`, true);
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
function bench(id) {
  const base = osm.get(id) || S.added.find((b) => b.id === id);
  if (!base) return null;
  const b = Object.assign({ view: 3, access: 3, extreme: false, missing: false }, base, S.edits[id] || {});
  if (S.reported[id]) b.missing = true;
  return b;
}
function allBenches() {
  const ids = new Set([...osm.keys(), ...S.added.map((b) => b.id)]);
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
  if (map.getZoom() < MIN_ZOOM_BENCHES) { status('Zoome pour voir les bancs'); return; }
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
  status(loading ? 'Chargement des bancs…' : n === 0 ? 'Aucun banc connu ici' : '');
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
  await loadZonesFor(b);
  const keys = new Set();
  for (let lat = b.getSouth(); lat < b.getNorth() + CELL; lat += CELL)
    for (let lon = b.getWest(); lon < b.getEast() + CELL; lon += CELL)
      keys.add(cellKey(Math.min(lat, b.getNorth()), Math.min(lon, b.getEast())));
  const c = map.getCenter();
  const centerKey = cellKey(c.lat, c.lng);
  const todo = [...keys].filter((k) => !cellState.has(k))
    .sort((a, b) => (b === centerKey) - (a === centerKey)).slice(0, 6);
  if (!todo.length) { redraw(); return; }
  status('Chargement des bancs…');
  // Une case à la fois : les serveurs Overpass limitent les requêtes simultanées.
  let failed = false;
  for (const k of todo) {
    try { await loadCell(k); } catch (e) { failed = true; }
    redraw();
  }
  clearTimeout(retryTimer);
  if (failed) {
    // Serveurs OSM saturés : nouvel essai automatique, de plus en plus espacé.
    status(`Serveur OSM saturé, nouvel essai dans ${Math.round(retryDelay / 1000)} s`);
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
  if (!('geolocation' in navigator)) { toast('Pas de GPS sur cet appareil'); return; }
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
    if (err.code === 1) toast('Autorise la localisation pour faire des check-ins');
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
  if (b.missing) action = '<p class="muted">Ce banc a été signalé disparu.</p>';
  else if (sitToday) action = '<button class="btn btn-main" disabled>Tu t\'es assis ici aujourd\'hui ✓</button>';
  else if (near) action = `<button class="btn btn-main" data-act="checkin">Je m'assois ici · +${firstVisit ? r.xp : XP.again} XP</button>`;
  else action = `<button class="btn btn-main" disabled>${d == null ? 'Active ta position pour t\'asseoir' : `Approche-toi : encore ${fmtDist(d - CHECKIN_RADIUS)}`}</button>`;

  const canRate = visits.length > 0;
  const described = !!S.edits[id] || id.startsWith('me/');
  const starsOr = (n) => (described ? stars(n) : 'À noter');
  const title = b.name || (b.type ? `Banc en ${TYPES[b.type].toLowerCase()}` : 'Banc mystère');
  const intro = described ? '' : `<div class="hint"><b>Banc jamais décrit.</b> Il vient d'OpenStreetMap, mais personne ne l'a encore raconté. Assieds-toi dessus, puis donne-lui un nom, une vue, un accès et une photo : sa vraie rareté apparaîtra.</div>`;
  showSheet(`
    <div class="row">
      <span class="chip" style="background:${r.color};color:${r.text}">${r.label}</span>
      <button class="close" data-act="close" aria-label="Fermer">✕</button>
    </div>
    <h2>${esc(title)}</h2>
    <p class="muted" id="addr">${d == null ? 'Distance inconnue' : `À ${fmtDist(d)}`}${visits.length ? ` · ${visits.length} visite${visits.length > 1 ? 's' : ''}` : ''}${b.osm === false || id.startsWith('me/') ? ' · ajouté par toi' : ''}</p>
    <div class="facts">
      <div class="fact"><b>Type</b><span>${b.type ? TYPES[b.type] : 'Inconnu'}</span></div>
      <div class="fact"><b>Vue</b><span>${starsOr(b.view)}</span></div>
      <div class="fact"><b>Accès</b><span>${starsOr(b.access)}</span></div>
      <div class="fact"><b>Randonnée / météo extrême</b><span>${described ? (b.extreme ? 'Oui' : 'Non') : 'À découvrir'}</span></div>
    </div>
    ${intro}
    ${action}
    ${canRate ? `<h3>Ta note</h3><div class="stars" role="group" aria-label="Ta note">${[1, 2, 3, 4, 5].map((n) => `<button data-rate="${n}" class="${n <= rating ? 'on' : ''}" aria-label="${n} étoile${n > 1 ? 's' : ''}">★</button>`).join('')}</div>${rating ? '' : `<p class="muted">+${XP.rate} XP pour ta première note</p>`}` : '<p class="muted">Tu pourras noter ce banc après t\'y être assis.</p>'}
    <h3>Photos</h3>
    <div class="photos" id="photos"><span class="muted">Aucune photo</span></div>
    <div class="btn-row">
      ${canRate ? '<label class="btn btn-soft" style="display:grid;place-items:center">Ajouter une photo<input type="file" accept="image/*" capture="environment" id="photo-in" hidden></label>' : '<button class="btn btn-soft" disabled>Photo après check-in</button>'}
      ${canRate ? '<button class="btn btn-soft" data-act="edit">Décrire ce banc</button>' : '<button class="btn btn-soft" disabled>Décrire après check-in</button>'}
    </div>
    ${!b.missing ? `<button class="btn btn-soft" data-act="missing" ${near ? '' : 'disabled'}>Signaler disparu${near ? ` · +${XP.missing} XP` : ' (sur place)'}</button>` : ''}
    <button class="btn btn-soft" data-act="go">Itinéraire</button>
  `);
  if (keepScroll) sheet.scrollTop = prevScroll;

  placeName(b).then((name) => {
    const el = $('#addr'); if (!name || !el || selected !== id) return;
    el.textContent = `${name}${d == null ? '' : ` · à ${fmtDist(d)}`}${visits.length ? ` · ${visits.length} visite${visits.length > 1 ? 's' : ''}` : ''}`;
  });
  getPhotos(id).then((blobs) => {
    const box = $('#photos'); if (!box || selected !== id || !blobs.length) return;
    box.innerHTML = '';
    for (const bl of blobs) { const img = new Image(); img.alt = 'Photo du banc'; img.src = URL.createObjectURL(bl); box.appendChild(img); }
  });
  const inp = $('#photo-in');
  if (inp) inp.onchange = async () => {
    const f = inp.files && inp.files[0]; if (!f) return;
    try { await addPhoto(id, await shrink(f)); S.photos = (S.photos || 0) + 1; save(); toast('Photo ajoutée'); checkBadges(); openBench(id, true); }
    catch (e) { toast('Impossible d\'enregistrer la photo'); }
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

function checkIn(id) {
  const b = bench(id);
  if (!me || distance(me, b) > CHECKIN_RADIUS) { toast('Trop loin du banc'); return openBench(id); }
  const first = !visited(id);
  (S.visits[id] = S.visits[id] || []).push(Date.now());
  if (first) S.caught[id] = rarityOf(b);
  S.lastActive = Date.now();
  save();
  const rec = { id, t: Date.now(), lat: b.lat, lon: b.lon };
  S.checks.push(rec); save();
  if (first) gain(RARITIES[rarityOf(b)].xp, `Check-in ${RARITIES[rarityOf(b)].label}`);
  else gain(XP.again, 'Nouveau passage');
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
    toast(`${Math.round(rec.temp)} °C · ${Math.round(rec.elev)} m d'altitude`);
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

function rate(id, n) {
  if (!visited(id)) return;
  const first = !S.ratings[id];
  S.ratings[id] = n; save();
  if (first) gain(XP.rate, 'Note'); else toast('Note mise à jour');
  openBench(id, true);
}

function reportMissing(id) {
  const b = bench(id);
  if (!me || distance(me, b) > CHECKIN_RADIUS) return toast('Va sur place pour signaler un banc disparu');
  S.reported[id] = true; S.lastActive = Date.now(); save();
  gain(XP.missing, 'Banc disparu signalé');
  redraw(); openBench(id);
}

function benchForm(b, submitLabel) {
  return `
    <form class="edit" id="bench-form">
      <label>Nom<input type="text" name="name" maxlength="80" value="${esc(b.name || '')}" placeholder="Ex. Banc du phare"></label>
      <label>Type<select name="type"><option value="">Inconnu</option>${Object.entries(TYPES).map(([k, v]) => `<option value="${k}" ${b.type === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <label>Vue : <output id="o-view">${b.view}</output>/5<input type="range" name="view" min="1" max="5" value="${b.view}"></label>
      <label>Facilité d'accès : <output id="o-access">${b.access}</output>/5<input type="range" name="access" min="1" max="5" value="${b.access}"></label>
      <label class="check"><input type="checkbox" name="extreme" ${b.extreme ? 'checked' : ''}>Randonnée ou météo extrême</label>
      <p class="muted" id="form-rarity"></p>
      <button class="btn btn-main" type="submit">${submitLabel}</button>
      <button class="btn btn-soft" type="button" data-act="${selected ? 'back' : 'close'}">Annuler</button>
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
    const r = RARITIES[rarityOf({ ...read(), missing: false })];
    $('#form-rarity').textContent = `Rareté : ${r.label}`;
  };
  f.addEventListener('input', upd); upd();
  f.addEventListener('submit', (e) => { e.preventDefault(); onSubmit(read()); });
}

function editBench(id) {
  const b = bench(id);
  showSheet(`<div class="row"><h2>Décrire ce banc</h2><button class="close" data-act="back" aria-label="Retour">✕</button></div>${benchForm(b, 'Enregistrer')}`);
  wireForm((v) => {
    S.edits[id] = Object.assign({}, S.edits[id], v); save();
    toast('Banc mis à jour'); redraw(); openBench(id); checkBadges();
  });
}

function addBench() {
  if (!me) return toast('Active ta position pour ajouter un banc');
  if (me.acc > 60) return toast(`GPS imprécis (${Math.round(me.acc)} m), attends un peu`);
  const near = allBenches().find((b) => distance(me, b) < 8);
  if (near) { toast('Il y a déjà un banc ici'); return openBench(near.id); }
  selected = null;
  showSheet(`<div class="row"><h2>Nouveau banc ici</h2><button class="close" data-act="close" aria-label="Fermer">✕</button></div><p class="muted">Position : ta position GPS actuelle. +${XP.add} XP</p>${benchForm({ view: 3, access: 3, extreme: false }, 'Ajouter ce banc')}`);
  wireForm((v) => {
    const b = Object.assign({ id: `me/${Date.now()}`, lat: +me.lat.toFixed(6), lon: +me.lon.toFixed(6) }, v);
    S.added.push(b);
    (S.visits[b.id] = []).push(Date.now()); // l'ajouter, c'est s'y asseoir
    S.caught[b.id] = rarityOf(b);
    const rec = { id: b.id, t: Date.now(), lat: b.lat, lon: b.lon };
    S.checks.push(rec);
    S.lastActive = Date.now(); save();
    gain(XP.add, 'Banc ajouté');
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
    <div class="row"><h2>Meilleurs bancs ici</h2><button class="close" data-act="close" aria-label="Fermer">✕</button></div>
    <p class="muted">Score selon la vue, ta note et la difficulté, sur la zone affichée.</p>
    ${list.length ? `<ul class="list">${list.map((b, i) => { const r = RARITIES[rarityOf(b)]; return `<li><button data-open="${esc(b.id)}"><span class="rank">${i + 1}</span><span class="dot" style="background:${r.color}"></span><span>${esc(b.name || (b.type ? `Banc en ${TYPES[b.type].toLowerCase()}` : 'Banc mystère'))}${visited(b.id) ? ' ✓' : ''}<br><small class="muted">${r.label}${me ? ` · ${fmtDist(distance(me, b))}` : ''}</small></span><span class="score">${scoreOf(b).toFixed(0)}</span></button></li>`; }).join('')}</ul>` : '<p>Aucun banc dans cette zone. Zoome sur un quartier.</p>'}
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

// [id, nom, description, palier, test] : le palier fixe l'XP gagnée (bronze 10, argent 25, or 75, légende 300).
const BADGES = [
  // Collection
  ['premier', 'Premier banc', 'Ton premier check-in', 'bronze', (s) => s.benches >= 1],
  ['flaneur', 'Flâneur', '10 bancs différents', 'bronze', (s) => s.benches >= 10],
  ['pilier', 'Pilier de banc', '50 bancs différents', 'argent', (s) => s.benches >= 50],
  ['centurion', 'Centurion', '100 bancs différents', 'argent', (s) => s.benches >= 100],
  ['collectionneur', 'Collectionneur', '250 bancs différents', 'or', (s) => s.benches >= 250],
  ['maitre', 'Maître des bancs', '500 bancs différents', 'or', (s) => s.benches >= 500],
  ['legende-banc', 'Légende du banc', '1 000 bancs différents', 'legende', (s) => s.benches >= 1000],
  // Raretés
  ['galere', 'Même pas mal', 'Un banc Galère', 'bronze', (s) => s.coll.galere >= 1],
  ['galere10', 'Masochiste', '10 bancs Galère', 'argent', (s) => s.coll.galere >= 10],
  ['panorama', 'Belle vue', 'Un banc Panorama', 'bronze', (s) => s.coll.panorama >= 1],
  ['panorama10', 'Contemplatif', '10 bancs Panorama', 'argent', (s) => s.coll.panorama >= 10],
  ['expedition', 'Explorateur', 'Un banc Expédition', 'argent', (s) => s.coll.expedition >= 1],
  ['expedition5', 'Aventurier', '5 bancs Expédition', 'or', (s) => s.coll.expedition >= 5],
  ['platinium', 'Sommet', 'Un banc Platinium', 'or', (s) => s.coll.platinium >= 1],
  ['platinium3', 'Alpiniste du banc', '3 bancs Platinium', 'legende', (s) => s.coll.platinium >= 3],
  // Types
  ...Object.entries(TYPES).map(([k, v]) => [`type-${k}`, `Fan de ${v.toLowerCase()}`, `5 bancs en ${v.toLowerCase()}`, 'bronze', (s) => (s.types[k] || 0) >= 5]),
  ['materiaux', 'Matériauthèque', 'Les 7 types de bancs', 'or', (s) => s.typeCount >= 7],
  // Cartographie
  ['cartographe', 'Cartographe', 'Ajouter un banc', 'bronze', (s) => s.added >= 1],
  ['batisseur', 'Bâtisseur', 'Ajouter 10 bancs', 'argent', (s) => s.added >= 10],
  ['geometre', 'Géomètre', 'Ajouter 50 bancs', 'or', (s) => s.added >= 50],
  ['detective', 'Détective', 'Signaler un banc disparu', 'bronze', (s) => s.reported >= 1],
  ['enqueteur', 'Enquêteur', 'Signaler 10 bancs disparus', 'argent', (s) => s.reported >= 10],
  ['critique', 'Critique', 'Noter 10 bancs', 'bronze', (s) => s.ratings >= 10],
  ['guide', 'Guide Michelin', 'Noter 50 bancs', 'argent', (s) => s.ratings >= 50],
  ['photographe', 'Photographe', 'Une photo de banc', 'bronze', (s) => s.photos >= 1],
  ['reporter', 'Reporter', '25 photos de bancs', 'argent', (s) => s.photos >= 25],
  ['descripteur', 'Œil de lynx', 'Décrire 10 bancs', 'bronze', (s) => s.edits >= 10],
  // Isolement, à vol d'oiseau
  ['iso1', 'Tranquille', 'Aucun autre banc à 1 km', 'bronze', (s) => s.isoMax >= 1000],
  ['iso5', 'Ermite', 'Aucun autre banc à 5 km', 'argent', (s) => s.isoMax >= 5000],
  ['iso50', 'Bout du monde', 'Aucun autre banc à 50 km', 'or', (s) => s.isoMax >= 50000],
  ['iso500', 'Seul au monde', 'Aucun autre banc à 500 km', 'legende', (s) => s.isoMax >= 500000],
  // Météo au moment du check-in
  ['frais', 'Fraîcheur', 'Check-in à 5 °C ou moins', 'bronze', (s) => s.minT <= 5],
  ['gel', 'Gelé', 'Check-in à −5 °C ou moins', 'argent', (s) => s.minT <= -5],
  ['grand-froid', 'Grand froid', 'Check-in à −25 °C ou moins', 'legende', (s) => s.minT <= -25],
  ['chaleur', 'Coup de chaud', 'Check-in à 30 °C ou plus', 'bronze', (s) => s.maxT >= 30],
  ['canicule', 'Canicule', 'Check-in à 35 °C ou plus', 'argent', (s) => s.maxT >= 35],
  ['fournaise', 'Fournaise', 'Check-in à 45 °C ou plus', 'legende', (s) => s.maxT >= 45],
  ['pluie', 'Sous la pluie', 'Check-in pendant qu\'il pleut', 'bronze', (s) => s.rain],
  ['neige', 'Bonhomme de neige', 'Check-in sous la neige', 'argent', (s) => s.snow],
  ['orage', 'Paratonnerre', 'Check-in pendant un orage', 'or', (s) => s.storm],
  ['brouillard', 'Dans la brume', 'Check-in dans le brouillard', 'argent', (s) => s.fog],
  ['vent', 'Décoiffé', 'Check-in avec un vent de 50 km/h', 'argent', (s) => s.maxWind >= 50],
  // Altitude
  ['alt1000', 'Montagnard', 'Un banc à 1 000 m d\'altitude', 'argent', (s) => s.maxElev >= 1000],
  ['alt2500', 'Haute montagne', 'Un banc à 2 500 m', 'or', (s) => s.maxElev >= 2500],
  ['alt4000', 'Toit du monde', 'Un banc à 4 000 m', 'legende', (s) => s.maxElev >= 4000],
  ['sous-mer', 'Sous le niveau de la mer', 'Un banc sous 0 m d\'altitude', 'or', (s) => s.minElev < 0],
  // Voyages
  ['voyageur', 'Voyageur', 'Deux bancs à 100 km l\'un de l\'autre', 'bronze', (s) => s.spread >= 100000],
  ['globe', 'Globe-trotter', 'Deux bancs à 1 000 km', 'argent', (s) => s.spread >= 1000000],
  ['hemispheres', 'Deux hémisphères', 'Un banc au nord et un au sud de l\'équateur', 'or', (s) => s.north && s.south],
  ['monde', 'Tour du monde', 'Deux bancs à 10 000 km', 'legende', (s) => s.spread >= 10000000],
  // Rythme
  ['marathon', 'Marathon', '10 check-ins dans la même journée', 'argent', (s) => s.bestDay >= 10],
  ['ultra', 'Ultra-trail', '30 check-ins dans la même journée', 'or', (s) => s.bestDay >= 30],
  ['serie3', 'Régulier', '3 jours d\'affilée', 'bronze', (s) => s.streak >= 3],
  ['serie7', 'Assidu', '7 jours d\'affilée', 'argent', (s) => s.streak >= 7],
  ['serie30', 'Inarrêtable', '30 jours d\'affilée', 'legende', (s) => s.streak >= 30],
  ['habitue', 'Habitué', '100 check-ins au total', 'argent', (s) => s.checkins >= 100],
  // Moments
  ['matinal', 'Lève-tôt', 'Check-in entre 4 h et 6 h', 'bronze', (s) => s.early],
  ['noctambule', 'Noctambule', 'Check-in entre minuit et 4 h', 'bronze', (s) => s.night],
  ['dejeuner', 'Pause déj', 'Check-in entre midi et 13 h', 'bronze', (s) => s.noon],
  ['noel', 'Banc de Noël', 'Check-in le 25 décembre', 'argent', (s) => s.xmas],
  ['nouvel-an', 'Bonne année', 'Check-in le 1er janvier', 'argent', (s) => s.newyear],
  ['valentin', 'Banc des amoureux', 'Check-in le 14 février', 'argent', (s) => s.valentine],
  ['halloween', 'Banc hanté', 'Check-in le 31 octobre', 'argent', (s) => s.halloween],
];
const TIER_LABEL = { bronze: 'Bronze', argent: 'Argent', or: 'Or', legende: 'Légende' };

// Paliers de niveau : les récompenses seront définies plus tard.
const LEVEL_REWARDS = [5, 10, 20, 30, 50, 75, 100];

let checkingBadges = false;
function checkBadges() {
  if (checkingBadges) return;
  checkingBadges = true;
  const s = stats();
  let delay = 2700;
  for (const [id, name, , tier, test] of BADGES) {
    if (!S.seenBadges.includes(id) && test(s)) {
      S.seenBadges.push(id); save();
      setTimeout(() => gain(BADGE_XP[tier], `Badge ${name}`), delay);
      delay += 2700;
    }
  }
  checkingBadges = false;
}

function showProfile() {
  selected = null; redraw();
  const s = stats(), lvl = levelOf(S.xp);
  const nextReward = LEVEL_REWARDS.find((n) => n > lvl);
  const got = BADGES.filter(([id]) => S.seenBadges.includes(id)).length;
  const tiers = ['legende', 'or', 'argent', 'bronze'];
  showSheet(`
    <div class="row"><h2>Niveau ${lvl}</h2><button class="close" data-act="close" aria-label="Fermer">✕</button></div>
    <p class="muted">${S.xp} XP · encore ${xpForLevel(lvl + 1) - S.xp} XP pour le niveau ${lvl + 1}${nextReward ? ` · récompense au niveau ${nextReward}` : ''}</p>
    <div class="stats">
      <div class="stat"><b>${s.benches}</b><span>bancs</span></div>
      <div class="stat"><b>${s.checkins}</b><span>check-ins</span></div>
      <div class="stat"><b>${got}/${BADGES.length}</b><span>badges</span></div>
    </div>
    <h3>Collection</h3>
    <div class="collection">${RARITY_ORDER.filter((k) => k !== 'disparu').map((k) => { const r = RARITIES[k]; return `<div class="coll" style="background:${r.color};color:${r.text}"><b>${s.coll[k]}</b><span>${r.label}</span></div>`; }).join('')}</div>
    <h3>Paliers</h3>
    <div class="levels">${LEVEL_REWARDS.map((n) => `<div class="lvlstep ${lvl >= n ? 'got' : ''}"><b>${n}</b><span>${lvl >= n ? 'Atteint' : 'À venir'}</span></div>`).join('')}</div>
    <p class="muted">Les récompenses des paliers arrivent bientôt.</p>
    ${tiers.map((t) => `<h3>Badges ${TIER_LABEL[t]} · ${BADGE_XP[t]} XP</h3><div class="badges">${BADGES.filter((x) => x[3] === t).map(([id, name, desc]) => `<div class="badge tier-${t} ${S.seenBadges.includes(id) ? 'got' : ''}"><b>${name}</b><span>${desc}</span></div>`).join('')}</div>`).join('')}
    <h3>Barème</h3>
    <ul class="legend">${RARITY_ORDER.map((k) => `<li><span class="dot" style="background:${RARITIES[k].color}"></span>${RARITIES[k].label}<span>${k === 'disparu' ? `signaler : ${XP.missing} XP` : `1er passage : ${RARITIES[k].xp} XP`}</span></li>`).join('')}
      <li><span class="dot" style="background:#e0812e"></span>Repasser sur un banc<span>${XP.again} XP par jour</span></li>
      <li><span class="dot" style="background:#e0812e"></span>Ajouter un banc<span>${XP.add} XP</span></li>
      <li><span class="dot" style="background:#e0812e"></span>Noter un banc<span>${XP.rate} XP</span></li></ul>
    <h3>Dernières actions</h3>
    ${S.log.length ? `<ul class="legend">${S.log.slice(0, 8).map((l) => `<li>${esc(l.what)}<span>+${l.xp} XP · ${new Date(l.t).toLocaleDateString('fr-FR')}</span></li>`).join('')}</ul>` : '<p class="muted">Rien pour l\'instant. Trouve un banc et assieds-toi !</p>'}
    <p class="muted" style="margin-top:16px">Ta progression est gardée sur ce téléphone. Les comptes arrivent à l'étape suivante.</p>
  `);
}

function showLegend() {
  selected = null; redraw();
  showSheet(`
    <div class="row"><h2>Raretés</h2><button class="close" data-act="close" aria-label="Fermer">✕</button></div>
    <ul class="legend">
      <li><span class="dot" style="background:#ffffff"></span>Classique<span>banc ordinaire</span></li>
      <li><span class="dot" style="background:#e53935"></span>Galère<span>accès ≤ 2</span></li>
      <li><span class="dot" style="background:#1e88e5"></span>Panorama<span>vue ≥ 4</span></li>
      <li><span class="dot" style="background:#f9a825"></span>Expédition<span>vue ≥ 4 et accès ≤ 2</span></li>
      <li><span class="dot" style="background:#8e24aa"></span>Platinium<span>vue ≥ 4 et randonnée/extrême</span></li>
      <li><span class="dot" style="background:#111111"></span>Disparu<span>signalé disparu</span></li>
    </ul>
    <p class="muted" style="margin-top:12px">Assieds-toi à moins de ${CHECKIN_RADIUS} m d'un banc pour faire un check-in. Ensuite, tu peux le noter, le décrire et le photographier. Un contour foncé = banc déjà visité.</p>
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
  box.innerHTML = `Ça fait ${days} jours sans banc ! Le meilleur banc pas encore visité près de toi : <b>${esc(best.name || RARITIES[rarityOf(best)].label)}</b>${me ? ` à ${fmtDist(distance(me, best))}` : ''}.<br><button data-go>Y aller</button><button data-x>Plus tard</button>`;
  box.hidden = false;
  box.querySelector('[data-go]').onclick = () => { box.hidden = true; map.setView([best.lat, best.lon], 17); openBench(best.id); };
  box.querySelector('[data-x]').onclick = () => { box.hidden = true; };
}

// ---------------------------------------------------------------- Interface
function renderHud() {
  const lvl = levelOf(S.xp), lo = xpForLevel(lvl), hi = xpForLevel(lvl + 1);
  $('#hud-level').textContent = lvl;
  $('#hud-xp').textContent = `${S.xp} XP · niveau ${lvl + 1} à ${hi}`;
  $('#hud-xpfill').style.width = `${Math.round(((S.xp - lo) / (hi - lo)) * 100)}%`;
}
$('#hud-profile').onclick = showProfile;
$('#btn-legend').onclick = showLegend;
$('#btn-top').onclick = showTop;
$('#btn-add').onclick = addBench;
$('#btn-locate').onclick = () => {
  if (!me) { startGps(); toast('Recherche de ta position…'); return; }
  follow = true; map.setView([me.lat, me.lon], Math.max(map.getZoom(), 17));
};
map.on('dragstart', () => { follow = false; });

renderHud();
if (S.lastActive && Date.now() - S.lastActive > REMINDER_DAYS * 864e5) pendingReminder = true;
if (!S.lastActive) S.lastActive = Date.now(), save();
startGps();
status('Chargement des bancs…');
loadVisible();
setTimeout(runIso, 5000);
})();

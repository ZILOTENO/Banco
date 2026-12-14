/* Banco : chasse aux bancs publics.
 * Carte Leaflet + tuiles OpenStreetMap, bancs chargés en direct depuis Overpass,
 * progression du joueur gardée sur le téléphone (localStorage + IndexedDB pour les photos).
 */
(() => {
'use strict';

// ---------------------------------------------------------------- Règles du jeu
const RARITIES = {
  classique:  { label: 'Classique',  color: '#ffffff', xp: 10,  text: '#17201d' },
  galere:     { label: 'Galère',     color: '#e53935', xp: 25,  text: '#ffffff' },
  panorama:   { label: 'Panorama',   color: '#1e88e5', xp: 30,  text: '#ffffff' },
  expedition: { label: 'Expédition', color: '#f9a825', xp: 60,  text: '#17201d' },
  platinium:  { label: 'Platinium',  color: '#8e24aa', xp: 150, text: '#ffffff' },
  disparu:    { label: 'Disparu',    color: '#111111', xp: 0,   text: '#ffffff' },
};
const RARITY_ORDER = ['classique', 'galere', 'panorama', 'expedition', 'platinium', 'disparu'];
const XP = { missing: 5, add: 50, rate: 5 };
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
  for (let k = 0; k < OVERPASS.length * 2; k++) {
    const url = OVERPASS[serverIdx % OVERPASS.length];
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 25000);
      const r = await fetch(url, { method: 'POST', signal: ctl.signal, body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      clearTimeout(timer);
      if (!r.ok) throw new Error(String(r.status));
      const rows = parseOverpass(await r.json());
      ingest(rows);
      try { localStorage.setItem(CACHE_PREFIX + key, JSON.stringify({ t: Date.now(), rows })); } catch (e) { /* plein */ }
      cellState.set(key, 'done');
      return;
    } catch (e) {
      // Serveur saturé ou en panne : on passe au suivant après une courte pause.
      serverIdx++;
      await new Promise((ok) => setTimeout(ok, k < OVERPASS.length ? 300 : 1500));
    }
  }
  cellState.delete(key); // échec : on réessaiera au prochain déplacement
  throw new Error('overpass');
}

// Zones préchargées (data/<zone>.json, mis à jour chaque semaine par GitHub Actions) :
// beaucoup plus rapide et fiable que d'interroger Overpass depuis le téléphone.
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
const map = L.map('map', { zoomControl: false, preferCanvas: true, attributionControl: true }).setView(SYDNEY, 15);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
}).addTo(map);
const renderer = L.canvas({ padding: 0.3, tolerance: 8 });
const layer = L.layerGroup().addTo(map);
const MIN_ZOOM_BENCHES = 13;

function redraw() {
  layer.clearLayers();
  if (map.getZoom() < MIN_ZOOM_BENCHES) { status('Zoome pour voir les bancs'); return; }
  const bounds = map.getBounds().pad(0.2);
  let n = 0;
  for (const b of allBenches()) {
    if (!bounds.contains([b.lat, b.lon])) continue;
    const r = RARITIES[rarityOf(b)];
    const isSel = selected === b.id;
    L.circleMarker([b.lat, b.lon], {
      renderer,
      radius: isSel ? 12 : visited(b.id) ? 8 : 7,
      color: isSel ? '#e0812e' : visited(b.id) ? '#16302b' : '#333333',
      weight: isSel ? 4 : visited(b.id) ? 3 : 1.5,
      fillColor: r.color,
      fillOpacity: 1,
    }).on('click', (e) => { L.DomEvent.stop(e); openBench(b.id); }).addTo(layer);
    n++;
  }
  const loading = [...cellState.values()].includes('loading');
  status(loading ? 'Chargement des bancs…' : n === 0 ? 'Aucun banc connu ici' : '');
}

async function loadVisible() {
  if (map.getZoom() < MIN_ZOOM_BENCHES) { redraw(); return; }
  const b = map.getBounds();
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
  if (failed) toast('Serveur OSM occupé, réessaie en bougeant la carte');
  if (pendingReminder) { pendingReminder = false; showReminder(); }
}
map.on('moveend', loadVisible);
map.on('click', closeSheet);

// ---------------------------------------------------------------- Position GPS
let me = null; // {lat, lon, acc}
let meMarker = null, meCircle = null, follow = false;
function startGps() {
  if (!('geolocation' in navigator)) { toast('Pas de GPS sur cet appareil'); return; }
  navigator.geolocation.watchPosition((p) => {
    const first = !me;
    me = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy };
    const ll = [me.lat, me.lon];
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
  else if (near) action = `<button class="btn btn-main" data-act="checkin">Je m'assois ici${firstVisit ? ` · +${r.xp} XP` : ''}</button>`;
  else action = `<button class="btn btn-main" disabled>${d == null ? 'Active ta position pour t\'asseoir' : `Approche-toi : encore ${fmtDist(d - CHECKIN_RADIUS)}`}</button>`;

  const canRate = visits.length > 0;
  showSheet(`
    <div class="row">
      <span class="chip" style="background:${r.color};color:${r.text}">${r.label}</span>
      <button class="close" data-act="close" aria-label="Fermer">✕</button>
    </div>
    <h2>${esc(b.name || 'Banc sans nom')}</h2>
    <p class="muted">${d == null ? 'Distance inconnue' : `À ${fmtDist(d)}`}${visits.length ? ` · ${visits.length} visite${visits.length > 1 ? 's' : ''}` : ''}${b.osm === false || id.startsWith('me/') ? ' · ajouté par toi' : ''}</p>
    <div class="facts">
      <div class="fact"><b>Type</b><span>${b.type ? TYPES[b.type] : 'Inconnu'}</span></div>
      <div class="fact"><b>Vue</b><span>${stars(b.view)}</span></div>
      <div class="fact"><b>Accès</b><span>${stars(b.access)}</span></div>
      <div class="fact"><b>Randonnée / météo extrême</b><span>${b.extreme ? 'Oui' : 'Non'}</span></div>
    </div>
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

  getPhotos(id).then((blobs) => {
    const box = $('#photos'); if (!box || selected !== id || !blobs.length) return;
    box.innerHTML = '';
    for (const bl of blobs) { const img = new Image(); img.alt = 'Photo du banc'; img.src = URL.createObjectURL(bl); box.appendChild(img); }
  });
  const inp = $('#photo-in');
  if (inp) inp.onchange = async () => {
    const f = inp.files && inp.files[0]; if (!f) return;
    try { await addPhoto(id, await shrink(f)); toast('Photo ajoutée'); openBench(id, true); }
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
  if (first) gain(RARITIES[rarityOf(b)].xp, `Check-in ${RARITIES[rarityOf(b)].label}`);
  else { toast('Re-bienvenue sur ce banc !'); checkBadges(); }
  redraw();
  openBench(id);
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
    toast('Banc mis à jour'); redraw(); openBench(id);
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
    S.lastActive = Date.now(); save();
    gain(XP.add, 'Banc ajouté');
    redraw(); openBench(b.id);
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
    ${list.length ? `<ul class="list">${list.map((b, i) => { const r = RARITIES[rarityOf(b)]; return `<li><button data-open="${esc(b.id)}"><span class="rank">${i + 1}</span><span class="dot" style="background:${r.color}"></span><span>${esc(b.name || 'Banc sans nom')}${visited(b.id) ? ' ✓' : ''}<br><small class="muted">${r.label}${me ? ` · ${fmtDist(distance(me, b))}` : ''}</small></span><span class="score">${scoreOf(b).toFixed(0)}</span></button></li>`; }).join('')}</ul>` : '<p>Aucun banc dans cette zone. Zoome sur un quartier.</p>'}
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
  const types = new Set();
  let early = false;
  for (const id of ids) {
    const b = bench(id);
    if (b) { coll[S.caught[id] || rarityOf(b)]++; if (b.type) types.add(b.type); }
    if (S.visits[id].some((t) => new Date(t).getHours() < 7)) early = true;
  }
  const days = new Set(Object.values(S.visits).flat().map((t) => new Date(t).toDateString()));
  return {
    benches: ids.length, coll, types: types.size, early, days: days.size,
    checkins: Object.values(S.visits).reduce((n, v) => n + v.length, 0),
    ratings: Object.keys(S.ratings).length, added: S.added.length, reported: Object.keys(S.reported).length,
  };
}
const BADGES = [
  ['premier', 'Premier banc', 'Faire ton premier check-in', (s) => s.benches >= 1],
  ['flaneur', 'Flâneur', 'T\'asseoir sur 10 bancs différents', (s) => s.benches >= 10],
  ['pilier', 'Pilier de banc', '50 bancs différents', (s) => s.benches >= 50],
  ['legende', 'Légende du banc', '200 bancs différents', (s) => s.benches >= 200],
  ['galere', 'Même pas mal', 'Un banc Galère', (s) => s.coll.galere >= 1],
  ['panorama', 'Belle vue', 'Un banc Panorama', (s) => s.coll.panorama >= 1],
  ['expedition', 'Explorateur', 'Un banc Expédition', (s) => s.coll.expedition >= 1],
  ['platinium', 'Sommet', 'Un banc Platinium', (s) => s.coll.platinium >= 1],
  ['batisseur', 'Cartographe', 'Ajouter un banc', (s) => s.added >= 1],
  ['detective', 'Détective', 'Signaler un banc disparu', (s) => s.reported >= 1],
  ['critique', 'Critique', 'Noter 10 bancs', (s) => s.ratings >= 10],
  ['materiaux', 'Matériauthèque', 'S\'asseoir sur 5 types de bancs', (s) => s.types >= 5],
  ['matinal', 'Lève-tôt', 'Un check-in avant 7 h', (s) => s.early],
  ['assidu', 'Assidu', 'Des check-ins sur 7 jours différents', (s) => s.days >= 7],
];
function checkBadges() {
  const s = stats();
  for (const [id, name, , test] of BADGES) {
    if (test(s) && !S.seenBadges.includes(id)) {
      S.seenBadges.push(id); save();
      setTimeout(() => toast(`Badge débloqué : ${name}`, true), 2700);
    }
  }
}

function showProfile() {
  selected = null; redraw();
  const s = stats(), lvl = levelOf(S.xp);
  showSheet(`
    <div class="row"><h2>Niveau ${lvl}</h2><button class="close" data-act="close" aria-label="Fermer">✕</button></div>
    <p class="muted">${S.xp} XP · encore ${xpForLevel(lvl + 1) - S.xp} XP pour le niveau ${lvl + 1}</p>
    <div class="stats">
      <div class="stat"><b>${s.benches}</b><span>bancs</span></div>
      <div class="stat"><b>${s.checkins}</b><span>check-ins</span></div>
      <div class="stat"><b>${S.seenBadges.length}</b><span>badges</span></div>
    </div>
    <h3>Collection</h3>
    <div class="collection">${RARITY_ORDER.filter((k) => k !== 'disparu').map((k) => { const r = RARITIES[k]; return `<div class="coll" style="background:${r.color};color:${r.text}"><b>${s.coll[k]}</b><span>${r.label}</span></div>`; }).join('')}</div>
    <h3>Badges</h3>
    <div class="badges">${BADGES.map(([id, name, desc]) => `<div class="badge ${S.seenBadges.includes(id) ? 'got' : ''}"><b>${name}</b><span>${desc}</span></div>`).join('')}</div>
    <h3>Barème</h3>
    <ul class="legend">${RARITY_ORDER.map((k) => `<li><span class="dot" style="background:${RARITIES[k].color}"></span>${RARITIES[k].label}<span>${k === 'disparu' ? `signaler : ${XP.missing} XP` : `${RARITIES[k].xp} XP`}</span></li>`).join('')}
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
loadPrebuilt('sydney').then(loadVisible);
})();

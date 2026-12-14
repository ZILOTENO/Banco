// Télécharge les bancs OSM (amenity=bench) d'une zone via Overpass et écrit data/<zone>.json.
// Lancé par GitHub Actions (voir .github/workflows/bancs.yml). Usage : node scripts/fetch-benches.mjs sydney
import { writeFileSync, mkdirSync } from 'node:fs';

// sud, ouest, nord, est : mêmes zones que ZONES dans app.js
const ZONES = {
  sydney: [-34.12, 150.6, -33.57, 151.35],
  paris: [48.8, 2.22, 48.92, 2.47],
  'new-york': [40.49, -74.27, 40.92, -73.68],
  santiago: [-33.65, -70.85, -33.3, -70.45],
  bangkok: [13.55, 100.35, 13.95, 100.8],
  maurice: [-20.55, 57.3, -19.95, 57.82],
};
const SERVERS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];
const MATERIAL_TO_TYPE = {
  wood: 'bois', timber: 'bois', stone: 'pierre', granite: 'pierre', sandstone: 'pierre', marble: 'pierre',
  metal: 'metal', steel: 'metal', aluminium: 'metal', iron: 'metal', concrete: 'beton', log: 'tronc', tree_trunk: 'tronc',
};

async function fetchWithRetry(query) {
  let wait = 5000;
  for (let attempt = 0; attempt < 12; attempt++) {
    const url = SERVERS[attempt % SERVERS.length];
    try {
      console.log(`Essai ${attempt + 1} : ${url}`);
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Banco/1.0 (github.com/ZILOTENO/Banco)' },
        body: 'data=' + encodeURIComponent(query),
        signal: AbortSignal.timeout(360_000),
      });
      if (r.ok) return await r.json();
      console.log(`  -> HTTP ${r.status}`);
    } catch (e) {
      console.log(`  -> ${e.message}`);
    }
    await new Promise((ok) => setTimeout(ok, wait));
    wait = Math.min(wait * 2, 120_000);
  }
  throw new Error('Tous les serveurs Overpass ont échoué');
}

async function importZone(zone) {
const bbox = ZONES[zone];
if (!bbox) throw new Error(`Zone inconnue : ${zone}`);
const query = `[out:json][timeout:300];nwr["amenity"="bench"](${bbox.join(',')});out center tags;`;
const json = await fetchWithRetry(query);
const rows = json.elements.map((el) => {
  const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
  if (lat == null || lon == null) return null;
  const t = el.tags || {};
  const mat = (t.material || '').toLowerCase().split(';')[0].trim();
  const type = t.swing === 'yes' ? 'balancoire' : (MATERIAL_TO_TYPE[mat] || null);
  const name = t.name || t.memorial || (t.inscription ? t.inscription.slice(0, 80) : null);
  return [`${el.type}/${el.id}`, +lat.toFixed(6), +lon.toFixed(6), name, type];
}).filter(Boolean);

if (rows.length < 20) throw new Error(`Seulement ${rows.length} bancs : réponse suspecte, fichier non modifié`);
mkdirSync('data', { recursive: true });
writeFileSync(`data/${zone}.json`, JSON.stringify({ zone, bbox, t: Date.now(), rows }));
console.log(`${zone} : ${rows.length} bancs écrits dans data/${zone}.json`);
}

// Usage : node scripts/fetch-benches.mjs [zone|all]. Une zone en échec n'empêche pas les autres.
const arg = process.argv[2] || 'all';
const zones = arg === 'all' ? Object.keys(ZONES) : [arg];
let failures = 0;
for (const z of zones) {
  try { await importZone(z); } catch (e) { failures++; console.error(`${z} : ${e.message}`); }
}
if (failures === zones.length) process.exit(1);

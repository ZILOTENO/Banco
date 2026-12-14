// Télécharge les bancs OSM (amenity=bench) d'une zone via Overpass et écrit data/<zone>.json.
// Lancé par GitHub Actions (voir .github/workflows/bancs.yml). Usage : node scripts/fetch-benches.mjs sydney
import { writeFileSync, mkdirSync } from 'node:fs';

const ZONES = {
  sydney: [-34.12, 150.6, -33.57, 151.35], // sud, ouest, nord, est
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

const zone = process.argv[2] || 'sydney';
const bbox = ZONES[zone];
if (!bbox) throw new Error(`Zone inconnue : ${zone}`);
const query = `[out:json][timeout:300];nwr["amenity"="bench"](${bbox.join(',')});out center tags;`;

async function fetchWithRetry() {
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

const json = await fetchWithRetry();
const rows = json.elements.map((el) => {
  const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
  if (lat == null || lon == null) return null;
  const t = el.tags || {};
  const mat = (t.material || '').toLowerCase().split(';')[0].trim();
  const type = t.swing === 'yes' ? 'balancoire' : (MATERIAL_TO_TYPE[mat] || null);
  const name = t.name || t.memorial || (t.inscription ? t.inscription.slice(0, 80) : null);
  return [`${el.type}/${el.id}`, +lat.toFixed(6), +lon.toFixed(6), name, type];
}).filter(Boolean);

if (rows.length < 100) throw new Error(`Seulement ${rows.length} bancs : réponse suspecte, fichier non modifié`);
mkdirSync('data', { recursive: true });
writeFileSync(`data/${zone}.json`, JSON.stringify({ zone, bbox, t: Date.now(), rows }));
console.log(`${rows.length} bancs écrits dans data/${zone}.json`);

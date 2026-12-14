# Banco

Web app mobile de chasse aux bancs publics. Elle s'ouvre dans le navigateur du téléphone et s'installe sur l'écran d'accueil.

- Carte : [Leaflet](https://leafletjs.com) + tuiles [OpenStreetMap](https://www.openstreetmap.org/copyright).
- Bancs : chargés en direct depuis l'API Overpass (`amenity=bench`), mis en cache 7 jours sur le téléphone.
- Jeu : check-in « Je m'assois ici » à moins de 50 m (GPS). 1er passage : XP selon la rareté (Classique 1 XP), puis 1 XP par jour et par banc. Ajout de banc 50 XP. 68 badges (collection, raretés, types, météo et altitude via Open-Meteo, isolement à 1/5/50/500 km via Overpass, voyages, séries, dates), paliers de niveau.
- Sauvegarde : sur le téléphone (localStorage, photos dans IndexedDB). Les comptes arriveront avec Supabase.

Aucune étape de build : `index.html`, `style.css` et `app.js` sont servis tels quels (GitHub Pages).

# Banco

Web app mobile de chasse aux bancs publics. Elle s'ouvre dans le navigateur du téléphone et s'installe sur l'écran d'accueil.

- Carte : [Leaflet](https://leafletjs.com) + tuiles [OpenStreetMap](https://www.openstreetmap.org/copyright).
- Bancs : chargés en direct depuis l'API Overpass (`amenity=bench`), mis en cache 7 jours sur le téléphone.
- Jeu : check-in « Je m'assois ici » à moins de 50 m (GPS), XP selon la rareté, niveaux, badges, collection, notes après check-in, classement, rappel après 3 jours d'inactivité.
- Sauvegarde : sur le téléphone (localStorage, photos dans IndexedDB). Les comptes arriveront avec Supabase.

Aucune étape de build : `index.html`, `style.css` et `app.js` sont servis tels quels (GitHub Pages).

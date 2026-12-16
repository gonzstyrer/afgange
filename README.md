# Busafgange

Et hurtigt, mobilvenligt website der viser kommende **busafgange** omkring brugerens GPS-position (standard **50 meter** og **20 minutter**, begge justerbare) — sorteret efter **kortest tid til næste afgang** eller **perron nr.**, vist med `minutter til: xx`, busnummer (fx `974X`) og perron i parentes (fx `(C9)`).

## Funktioner

- **Variabel GPS-radius (`25 m – 1000 m`, standard `50 m`)**: Finder busstoppesteder via browserens GPS (`Geolocation API`) og filtrerer strengt til den valgte radius (både via Rejseplanen og Haversine-afstand).
- **Kun busser, variabel tidshorisont (`10 – 120 min`, standard `20 min`)**: Viser kun busafgange (bybus i gul, regionalbus i grå, X-/S-bus i blå og natbus i mørk) — uden meta-stationer uden for radius.
- **Valgfri sortering (`Næste øverst` / `Perron nr.`)**: Viser `minutter til: xx`, busnummer, destination inkl. perron i parentes (fx `mod Klitgård (C9)`), stoppested, afstand i meter samt realtidsforsinkelser og aflysninger.
- **Hurtiggenveje til Aalborg Busterminal**: 3 knapper til **Perron afsnit A** (`A1–A6`), **Perron afsnit B** (`B1–B4`) og **Perron afsnit C** (`C2–C9` + Fjernbus), der automatisk overtrumfer radius til `50 m` og gendanner din egen radius ved skift tilbage til GPS.
- **Tre datakilder**:
  - **Rejseplanen Live (uden API-nøgle)** *(standard)*: Henter realtidsafgange direkte via Rejseplanens HAFAS-endpoint (`https://www.rejseplan.dk/gate` med `LocGeoPos` + batchet `StationBoard`) — virker både lokalt via `server.js` og direkte i browseren på GitHub Pages.
  - **Rejseplanen API 2.0 (med API-nøgle)**: Valgfri brug af det officielle API 2.0 med din egen `accessId` fra [labs.rejseplanen.dk](https://labs.rejseplanen.dk) (50.000 kald/md).
  - **Demo-tilstand**: Simulerede busafgange ved din GPS-position til test.
- **Lyst & mørkt tema**: Tilpasset både dagslys og mørke stoppesteder.
- **Klar til hjemmeskærm (PWA)**: Indeholder `manifest.webmanifest`, app-ikoner (inkl. Android `maskable` og iOS `apple-touch-icon`), service worker samt app-genveje ved langt tryk på ikonet (Perron A, B og C). Åbn siden i Chrome/Safari og vælg **Føj til startskærm** / **Installer app**.

## Kør lokalt

Ingen eksterne npm-pakker og ingen API-nøgle er nødvendige (kræver kun Node.js 18+):

```bash
npm start
```

Åbn derefter `http://localhost:3000`.

### Valgfri server-side API 2.0-nøgle

Hvis du ønsker at bruge **Rejseplanen API 2.0** med en nøgle på serveren, kan du oprette en `.env`-fil i rodmappen:

```env
REJSEPLANEN_API_KEY=din-access-id-fra-labs-rejseplanen-dk
```

Alternativt kan du indtaste nøglen direkte i sidens **Indstillinger** (gemmes kun lokalt i din egen browser).

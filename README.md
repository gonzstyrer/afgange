# Busafgange (50 m / 20 min)

Et hurtigt, mobilvenligt website der viser kommende **busafgange** inden for en radius på **50 meter** fra brugerens GPS-position — sorteret med **kortest tid til næste afgang øverst**, vist med `minutter til: xx` og busnummer (fx `974X`), med en øvre grænse på **maks 20 minutter**.

## Funktioner

- **50 m GPS-radius**: Finder busstoppesteder via browserens GPS (`Geolocation API`) og filtrerer strengt til `≤ 50 m` (både via Rejseplanen og Haversine-afstand).
- **Kun busser, maks 20 min**: Viser kun busafgange (bybus, lokalbus, X-bus/ekspresbus/S-bus og natbus) mellem `0` og `20` minutter frem — uden meta-stationer uden for de 50 m.
- **Sorteret efter kortest tid øverst**: Næste afgang vises altid øverst med `minutter til: xx`, busnummer (fx `974X`), retning, stoppested, afstand i meter samt eventuelle realtidsforsinkelser og aflysninger.
- **Hurtiggenveje til Aalborg Busterminal**: 3 knapper til **Perron afsnit A** (`A1–A6`), **Perron afsnit B** (`B1–B4`) og **Perron afsnit C** (`C2–C9` + Fjernbus).
- **Tre datakilder**:
  - **Rejseplanen Live (uden API-nøgle)** *(standard)*: Henter realtidsafgange direkte via Rejseplanens HAFAS-endpoint (`https://www.rejseplan.dk/gate` med `LocGeoPos` + batchet `StationBoard`) — virker både lokalt via `server.js` og direkte i browseren på GitHub Pages.
  - **Rejseplanen API 2.0 (med API-nøgle)**: Valgfri brug af det officielle API 2.0 med din egen `accessId` fra [labs.rejseplanen.dk](https://labs.rejseplanen.dk) (50.000 kald/md).
  - **Demo-tilstand**: Simulerede busafgange ved din GPS-position til test.
- **Lyst & mørkt tema**: Tilpasset både dagslys og mørke stoppesteder.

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

# Busafgange (50 m / 20 min)

Et hurtigt, mobilvenligt website der viser kommende **busafgange** inden for en radius på **50 meter** fra brugerens GPS-position — sorteret med **kortest tid til næste afgang øverst**, vist med `minutter til: xx` og busnummer (fx `954X`), med en øvre grænse på **maks 20 minutter**.

## Funktioner

- **50 m GPS-radius**: Finder busstoppesteder via browserens GPS (`Geolocation API`) og filtrerer strengt til `≤ 50 m` (både via Rejseplanen API og Haversine-afstand).
- **Kun busser, maks 20 min**: Viser kun busafgange (lokalbus, X-bus/ekspresbus og natbus) mellem `0` og `20` minutter frem.
- **Sorteret efter kortest tid øverst**: Næste afgang vises altid øverst med `minutter til: xx`, busnummer (fx `954X`), retning, stoppested, afstand i meter samt eventuelle realtidsforsinkelser.
- **Demo-tilstand + Rejseplanen API 2.0 (Live)**:
  - Fungerer øjeblikkeligt i **Demo-tilstand** ved din GPS-position eller manuelt indtastede koordinater.
  - Understøtter **Rejseplanen API 2.0** med gratis `accessId` fra [labs.rejseplanen.dk](https://labs.rejseplanen.dk) (50.000 kald/md).
- **Lyst & mørkt tema**: Tilpasset både dagslys og mørke stoppesteder.

## Kør lokalt

Ingen eksterne npm-pakker er nødvendige (kræver kun Node.js 18+):

```bash
npm start
```

Åbn derefter `http://localhost:3000`.

### Valgfri server-side API-nøgle

Opret en `.env`-fil i rodmappen, hvis du vil konfigurere din Rejseplanen API 2.0-nøgle på serveren:

```env
REJSEPLANEN_API_KEY=din-access-id-fra-labs-rejseplanen-dk
```

Alternativt kan du indtaste nøglen direkte i sidens **Indstillinger** (gemmes kun i din egen browser).

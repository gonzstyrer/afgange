'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = __dirname;

const REJSEPLAN_GATE_URL = 'https://www.rejseplan.dk/gate';
const REJSEPLANEN_API2_BASE = 'https://www.rejseplanen.dk/api';
// Product bitmask: 32 (Bus / Bybus) + 64 (X-bus / Ekspresbus / S-bus) + 128 (Natbus)
const BUS_PRODUCTS_BITMASK = 224;
const BUS_PRODUCT_CLASSES = new Set([32, 64, 128]);
const DEFAULT_RADIUS_METERS = 50;
const MAX_ALLOWED_RADIUS_METERS = 2000;
const DEFAULT_DURATION_MINUTES = 20;
const MAX_ALLOWED_DURATION_MINUTES = 180;
const MAX_STOPS_FOR_BOARDS = 20;
const DELAY_LOOKBACK_MINUTES = 59;
const DEPARTURE_GRACE_MS = 90_000; // behold afgang 90 sek. efter estimeret tid

const HAFAS_HEADERS = {
  accept: '*/*',
  'accept-language': 'da-DK,da;q=0.8',
  'content-type': 'application/json',
  origin: 'https://www.rejseplan.dk',
  referer: 'https://www.rejseplan.dk/',
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.css', '.js', '.json', '.webmanifest', '.svg']);

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'geolocation=(self)',
  'X-Frame-Options': 'SAMEORIGIN',
};

// Cached Intl.DateTimeFormat instances (avoid per-departure formatter construction)
const cphOffsetFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Copenhagen',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

const cphApi2Formatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Copenhagen',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function loadEnvFile() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && !(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadEnvFile();

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}

/**
 * Computes Europe/Copenhagen UTC offset in ms for a given instant.
 */
function getCopenhagenOffsetMs(utcMs) {
  const parts = cphOffsetFormatter.formatToParts(new Date(utcMs));

  const map = Object.fromEntries(parts.map((p) => [p.type, Number(p.value)]));
  const asCphUtcMs = Date.UTC(
    map.year,
    map.month - 1,
    map.day,
    map.hour % 24,
    map.minute,
    map.second
  );
  return asCphUtcMs - utcMs;
}

function toCopenhagenEpochMs(year, month, day, hour, minute, second = 0) {
  if ([year, month, day, hour, minute, second].some((n) => !Number.isFinite(n))) {
    return null;
  }
  const utcGuessMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const firstOffset = getCopenhagenOffsetMs(utcGuessMs);
  const adjustedMs = utcGuessMs - firstOffset;
  const secondOffset = getCopenhagenOffsetMs(adjustedMs);
  return utcGuessMs - secondOffset;
}

/**
 * Parses HAFAS date ('YYYYMMDD') and time ('HHMMSS' or 'DDHHMMSS') in Europe/Copenhagen time.
 */
function parseHafasDateTimeMs(dateStr, timeStr) {
  if (!dateStr || !timeStr) return null;
  const d = String(dateStr).trim();
  const t = String(timeStr).trim();
  if (d.length < 8 || t.length < 6) return null;

  const year = Number(d.slice(0, 4));
  const month = Number(d.slice(4, 6));
  const day = Number(d.slice(6, 8));
  const dayOffset = t.length > 6 ? Number(t.slice(0, -6)) : 0;
  const hour = Number(t.slice(-6, -4));
  const minute = Number(t.slice(-4, -2));
  const second = Number(t.slice(-2));
  if (!Number.isFinite(dayOffset)) return null;

  return toCopenhagenEpochMs(year, month, day + dayOffset, hour, minute, second);
}

/**
 * Parses Rejseplanen API 2.0 date ('YYYY-MM-DD') and time ('HH:MM[:SS]') in Europe/Copenhagen time.
 */
function parseApi2DateTimeMs(dateStr, timeStr) {
  if (!dateStr || !timeStr) return null;
  const dateParts = String(dateStr).split('-').map(Number);
  const timeParts = String(timeStr).split(':').map(Number);
  if (dateParts.length !== 3 || timeParts.length < 2) return null;
  const [year, month, day] = dateParts;
  const [hour, minute, second = 0] = timeParts;
  return toCopenhagenEpochMs(year, month, day, hour, minute, second);
}

function formatCopenhagenApi2DateTime(utcMs) {
  const parts = cphApi2Formatter.formatToParts(new Date(utcMs));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return {
    date: `${map.year}-${map.month}-${map.day}`,
    time: `${map.hour}:${map.minute}`,
  };
}

function cleanHafasBusLine(prod) {
  if (!prod) return '?';
  const ctx = prod.prodCtx || {};
  const candidate = prod.nameS || ctx.line || prod.number || prod.name || ctx.name || '';
  const cleaned = String(candidate)
    .replace(/^(X\s*Bus|Eks\.?bus|Ekspresbus|Bybus|Natbus|Telebus|Flexbus|Bus)\s+/i, '')
    .trim();
  return cleaned || String(prod.name || '?').trim();
}

function isBusProduct(prod) {
  if (!prod) return false;
  const cls = Number(prod.cls);
  if (Number.isFinite(cls) && BUS_PRODUCT_CLASSES.has(cls)) return true;

  const ctx = prod.prodCtx || {};
  const cat = String(ctx.catOutL || ctx.catOut || ctx.catOutS || '').toUpperCase();
  const name = String(prod.name || ctx.name || '').toUpperCase();
  if (/BUS|EXB|NB|TB|X-BUS|BYBUS|NATBUS|FLEXBUS/.test(cat)) return true;
  if (/BUS/.test(name) && !/TOGBUS/.test(name)) return true;
  if (/^(IC|ICL|RE|S|S-TOG|M|METRO|LET|LETBANE|F|FÆRGE|TOG|LYN|REG)$/.test(cat.trim())) return false;
  return false;
}

function cleanApi2BusLine(dep) {
  const product = dep.ProductAtStop || (Array.isArray(dep.Product) ? dep.Product[0] : dep.Product) || {};
  const candidate = product.line || product.displayNumber || product.num || dep.name || '';
  const cleaned = String(candidate)
    .replace(/^(X\s*Bus|Eks\.?bus|Ekspresbus|Bybus|Natbus|Telebus|Flexbus|Bus)\s+/i, '')
    .trim();
  return cleaned || String(dep.name || '?').trim();
}

function isApi2BusDeparture(dep) {
  const product = dep.ProductAtStop || (Array.isArray(dep.Product) ? dep.Product[0] : dep.Product) || {};
  const cat = String(product.catOut || product.catOutS || dep.type || '').toUpperCase();
  const cls = Number(product.cls);
  if (!Number.isNaN(cls) && BUS_PRODUCT_CLASSES.has(cls)) return true;
  if (/BUS|EXB|NB|TB|X-BUS/i.test(cat)) return true;
  if (/BUS/i.test(String(dep.name || ''))) return true;
  if (/^(IC|ICL|RE|S|M|LET|F|TOG|LYN|REG)$/i.test(cat)) return false;
  return true;
}

// =========================================================================
// Provider 1: Rejseplanen HAFAS (rejseplan.dk/gate, keyless)
// =========================================================================

async function callHafasGate(svcReqL) {
  const payload = {
    id: `afg${Date.now().toString(36)}`,
    ver: '1.96',
    lang: 'da',
    auth: { type: 'AID', aid: 'nextgen' },
    client: { id: 'HAFAS', type: 'WEB', name: 'Rejseplan', l: 'vs_webapp' },
    svcReqL,
  };

  const response = await fetch(REJSEPLAN_GATE_URL, {
    method: 'POST',
    headers: HAFAS_HEADERS,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    throw new Error(`Rejseplanen svarede med HTTP ${response.status}.`);
  }

  const data = await response.json();
  if (data.err && data.err !== 'OK') {
    throw new Error(`Rejseplanen API-fejl (${data.err}): ${data.errTxt || 'Ukendt fejl'}`);
  }
  return data;
}

async function fetchHafasDepartures(lat, lon, radius, duration) {
  // Query HAFAS with a wider walking-distance buffer because LocGeoPos filters by
  // routed walking distance, then apply strict <= radius Haversine filtering below.
  const searchRadius = radius + Math.min(120, Math.max(40, Math.round(radius * 0.4)));
  const maxLoc = Math.min(50, Math.max(25, Math.ceil(radius / 10)));
  const locData = await callHafasGate([
    {
      meth: 'LocGeoPos',
      req: {
        ring: {
          cCrd: { x: Math.round(lon * 1e6), y: Math.round(lat * 1e6) },
          maxDist: searchRadius,
        },
        getStops: true,
        getPOIs: false,
        maxLoc,
        locFltrL: [{ type: 'PROD', mode: 'INC', value: String(BUS_PRODUCTS_BITMASK) }],
      },
      id: '0',
    },
  ]);

  const locSvc = (locData.svcResL || [])[0] || {};
  if (locSvc.err && locSvc.err !== 'OK') {
    if (locSvc.err === 'LOCATION' || locSvc.err === 'NO_MATCH') {
      return { stops: [], departures: [] };
    }
    throw new Error(`Kunne ikke finde stoppesteder (${locSvc.err}): ${locSvc.errTxt || 'Ukendt fejl'}`);
  }

  const rawLocs = locSvc.res?.locL || [];
  const seenStopIds = new Set();
  const stops = rawLocs
    .filter((loc) => loc && (loc.extId || loc.lid))
    .map((loc) => {
      const sLat = loc.crd && Number.isFinite(loc.crd.y) ? loc.crd.y / 1e6 : NaN;
      const sLon = loc.crd && Number.isFinite(loc.crd.x) ? loc.crd.x / 1e6 : NaN;
      const computedDist = !Number.isNaN(sLat) && !Number.isNaN(sLon)
        ? haversineMeters(lat, lon, sLat, sLon)
        : Number(loc.dist);
      const apiDist = Number(loc.dist);
      const dist = Number.isFinite(apiDist) && Number.isFinite(computedDist)
        ? Math.min(apiDist, computedDist)
        : Number.isFinite(computedDist) ? computedDist : apiDist;

      return {
        id: String(loc.extId || loc.lid),
        lid: loc.lid || '',
        name: loc.name || 'Ukendt stoppested',
        lat: sLat,
        lon: sLon,
        dist,
      };
    })
    .filter((s) => {
      if (!Number.isFinite(s.dist) || s.dist > radius) return false;
      if (seenStopIds.has(s.id)) return false;
      seenStopIds.add(s.id);
      return true;
    })
    .sort((a, b) => a.dist - b.dist);

  if (stops.length === 0) {
    return { stops: [], departures: [] };
  }

  const stopsToQuery = stops.slice(0, MAX_STOPS_FOR_BOARDS);
  const queryStart = formatCopenhagenApi2DateTime(Date.now() - DELAY_LOOKBACK_MINUTES * 60_000);
  const hafasDate = queryStart.date.replace(/-/g, '');
  const hafasTime = `${queryStart.time.replace(':', '')}00`;
  const queryDur = Math.min(1439, duration + DELAY_LOOKBACK_MINUTES);
  const maxJny = Math.max(250, queryDur * 2);

  // Batch all StationBoard requests into a single HAFAS HTTP request
  const boardRequests = stopsToQuery.map((stop, idx) => ({
    meth: 'StationBoard',
    req: {
      type: 'DEP',
      stbLoc: stop.lid
        ? { lid: stop.lid, extId: stop.id, name: stop.name, type: 'S' }
        : { extId: stop.id, name: stop.name, type: 'S' },
      date: hafasDate,
      time: hafasTime,
      dur: queryDur,
      maxJny,
      jnyFltrL: [{ type: 'PROD', mode: 'INC', value: String(BUS_PRODUCTS_BITMASK) }],
    },
    id: String(idx),
  }));

  const boardData = await callHafasGate(boardRequests);
  const nowMs = Date.now();
  const seenDepIds = new Set();
  const departures = [];

  for (const svcRes of boardData.svcResL || []) {
    if (!svcRes || (svcRes.err && svcRes.err !== 'OK')) continue;
    const stop = stopsToQuery[Number(svcRes.id)];
    if (!stop) continue;

    const resObj = svcRes.res || {};
    const prodL = resObj.common?.prodL || [];
    const locL = resObj.common?.locL || [];
    const jnyL = resObj.jnyL || [];

    for (let idx = 0; idx < jnyL.length; idx++) {
      const jny = jnyL[idx];
      if (!jny) continue;

      const stbStop = jny.stbStop || {};
      const stopLoc = typeof stbStop.locX === 'number' ? locL[stbStop.locX] : null;

      // HAFAS StationBoard expands meta-stations (e.g. nearby city center stops).
      // Strictly keep only departures from the exact stop within our 50 m radius.
      if (stopLoc && stopLoc.extId && String(stopLoc.extId) !== stop.id) {
        continue;
      }

      const prodIdx = typeof stbStop.dProdX === 'number' ? stbStop.dProdX : jny.prodX;
      const prod = typeof prodIdx === 'number' ? prodL[prodIdx] : null;
      if (!isBusProduct(prod)) continue;

      const scheduledMs = parseHafasDateTimeMs(jny.date, stbStop.dTimeS);
      const rtMs = parseHafasDateTimeMs(jny.date, stbStop.dTimeR);
      const effectiveMs = rtMs || scheduledMs;
      if (!effectiveMs) continue;

      const diffMs = effectiveMs - nowMs;
      const minutesUntil = Math.floor(diffMs / 60_000);
      if (diffMs < -DEPARTURE_GRACE_MS || minutesUntil > duration) continue;

      const depKey = `${stop.id}-${jny.jid || idx}-${stbStop.dTimeS || ''}`;
      if (seenDepIds.has(depKey)) continue;
      seenDepIds.add(depKey);

      const delayMin = scheduledMs && rtMs ? Math.round((rtMs - scheduledMs) / 60_000) : 0;

      const platform = (stbStop.dPltfR && stbStop.dPltfR.txt) || (stbStop.dPltfS && stbStop.dPltfS.txt) || '';
      const category = String((prod && prod.prodCtx && (prod.prodCtx.catOutL || prod.prodCtx.catOut)) || '').trim();

      departures.push({
        id: depKey,
        line: cleanHafasBusLine(prod),
        category,
        direction: jny.dirTxt || 'Ukendt retning',
        stopName: (stopLoc && stopLoc.name) || stop.name,
        stopDist: stop.dist,
        platform,
        scheduledMs: scheduledMs || effectiveMs,
        effectiveMs,
        delayMin,
        cancelled: Boolean(stbStop.dCncl || jny.isCncl),
      });
    }
  }

  departures.sort((a, b) => a.effectiveMs - b.effectiveMs || a.stopDist - b.stopDist);

  return {
    stops: stops.map(({ lid, ...rest }) => rest),
    departures,
  };
}

// =========================================================================
// Provider 2: Rejseplanen API 2.0 (optional accessId key)
// =========================================================================

async function fetchApi2Departures(lat, lon, radius, duration, apiKey) {
  const stopsParams = new URLSearchParams({
    accessId: apiKey,
    originCoordLat: lat.toFixed(6),
    originCoordLong: lon.toFixed(6),
    r: String(radius),
    products: String(BUS_PRODUCTS_BITMASK),
    maxNo: '30',
    format: 'json',
    lang: 'da',
  });

  const stopsRes = await fetch(`${REJSEPLANEN_API2_BASE}/location.nearbystops?${stopsParams.toString()}`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!stopsRes.ok) {
    const err = new Error(`Rejseplanen API 2.0 afviste forespørgslen (HTTP ${stopsRes.status}). Tjek din API-nøgle.`);
    err.statusCode = stopsRes.status;
    throw err;
  }

  const stopsJson = await stopsRes.json();
  const rawItems = stopsJson.stopLocationOrCoordLocation || [];

  const stops = rawItems
    .map((item) => item.StopLocation || item)
    .filter((s) => s && (s.extId || s.id))
    .map((s) => {
      const sLat = Number(s.lat);
      const sLon = Number(s.lon);
      const computedDist = !Number.isNaN(sLat) && !Number.isNaN(sLon)
        ? haversineMeters(lat, lon, sLat, sLon)
        : Number(s.dist);
      const dist = Number.isFinite(Number(s.dist)) ? Math.min(Number(s.dist), computedDist) : computedDist;
      return {
        id: String(s.extId || s.id),
        name: s.name || 'Ukendt stoppested',
        lat: sLat,
        lon: sLon,
        dist,
      };
    })
    .filter((s) => Number.isFinite(s.dist) && s.dist <= radius)
    .sort((a, b) => a.dist - b.dist);

  if (stops.length === 0) {
    return { stops: [], departures: [] };
  }

  const nowMs = Date.now();
  const queryStart = formatCopenhagenApi2DateTime(nowMs - DELAY_LOOKBACK_MINUTES * 60_000);
  const queryDuration = Math.min(1439, duration + DELAY_LOOKBACK_MINUTES);
  const maxJourneys = Math.max(150, queryDuration * 2);
  const boardResults = await Promise.all(
    stops.slice(0, MAX_STOPS_FOR_BOARDS).map(async (stop) => {
      const boardParams = new URLSearchParams({
        accessId: apiKey,
        id: stop.id,
        date: queryStart.date,
        time: queryStart.time,
        duration: String(queryDuration),
        products: String(BUS_PRODUCTS_BITMASK),
        maxJourneys: String(maxJourneys),
        format: 'json',
        lang: 'da',
      });

      const boardRes = await fetch(`${REJSEPLANEN_API2_BASE}/departureBoard?${boardParams.toString()}`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!boardRes.ok) return [];
      const boardJson = await boardRes.json();
      const rawDeps = boardJson.Departure || (boardJson.DepartureBoard && boardJson.DepartureBoard.Departure) || [];
      const list = Array.isArray(rawDeps) ? rawDeps : [rawDeps];

      return list
        .filter((dep) => dep && isApi2BusDeparture(dep))
        .map((dep, idx) => {
          const scheduledMs = parseApi2DateTimeMs(dep.date, dep.time);
          const rtMs = parseApi2DateTimeMs(dep.rtDate || dep.date, dep.rtTime);
          const effectiveMs = rtMs || scheduledMs;
          if (!effectiveMs) return null;

          const delayMin = scheduledMs && rtMs ? Math.round((rtMs - scheduledMs) / 60_000) : 0;
          const product = dep.ProductAtStop || (Array.isArray(dep.Product) ? dep.Product[0] : dep.Product) || {};
          const category = String(product.catOutL || product.catOut || product.catOutS || '').trim();
          return {
            id: `${stop.id}-${dep.JourneyDetailRef?.ref || idx}-${dep.time}`,
            line: cleanApi2BusLine(dep),
            category,
            direction: dep.direction || 'Ukendt retning',
            stopName: dep.stop || stop.name,
            stopDist: stop.dist,
            platform: dep.rtTrack || dep.track || '',
            scheduledMs: scheduledMs || effectiveMs,
            effectiveMs,
            delayMin,
            cancelled: Boolean(dep.cancelled),
            journeyDetailRef: dep.JourneyDetailRef?.ref || '',
          };
        })
        .filter((dep) => {
          if (!dep) return false;
          const diffMs = dep.effectiveMs - nowMs;
          const minutesUntil = Math.floor(diffMs / 60_000);
          return diffMs >= -DEPARTURE_GRACE_MS && minutesUntil <= duration;
        });
    })
  );

  const departures = boardResults
    .flat()
    .sort((a, b) => a.effectiveMs - b.effectiveMs || a.stopDist - b.stopDist);

  return { stops, departures };
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function handleDeparturesApi(req, res, searchParams) {
  const lat = Number(searchParams.get('lat'));
  const lon = Number(searchParams.get('lon'));
  const radius = Math.min(
    MAX_ALLOWED_RADIUS_METERS,
    Math.max(10, Number(searchParams.get('radius')) || DEFAULT_RADIUS_METERS)
  );
  const duration = Math.min(
    MAX_ALLOWED_DURATION_MINUTES,
    Math.max(5, Number(searchParams.get('duration')) || DEFAULT_DURATION_MINUTES)
  );
  const provider = (searchParams.get('provider') || 'hafas').toLowerCase();

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return sendJson(res, 400, { error: 'Ugyldige GPS-koordinater (lat/lon mangler).' });
  }

  try {
    if (provider === 'api2') {
      const headerKey = String(req.headers['x-rejseplanen-key'] || '').trim();
      const apiKey = headerKey || process.env.REJSEPLANEN_API_KEY || '';
      if (!apiKey) {
        return sendJson(res, 401, {
          error: 'Ingen Rejseplanen API 2.0 nøgle angivet. Indtast din accessId under Indstillinger, sæt REJSEPLANEN_API_KEY i .env, eller vælg "Rejseplanen Live (uden API-nøgle)".',
        });
      }
      const result = await fetchApi2Departures(lat, lon, radius, duration, apiKey);
      return sendJson(res, 200, result);
    }

    const result = await fetchHafasDepartures(lat, lon, radius, duration);
    return sendJson(res, 200, result);
  } catch (err) {
    console.error(`Rejseplanen (${provider}) fejl:`, err);
    return sendJson(res, err.statusCode || 502, {
      error: err.message || 'Kunne ikke kontakte Rejseplanen. Tjek internetforbindelsen og prøv igen.',
    });
  }
}

function serveStaticFile(req, res, url) {
  const pathname = url.pathname;
  const target = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.resolve(PUBLIC_DIR, `.${target}`);

  // Prevent directory traversal outside PUBLIC_DIR
  if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== path.join(PUBLIC_DIR, 'index.html')) {
    res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  // Never serve sensitive files
  const basename = path.basename(resolved);
  if (basename.startsWith('.') || basename === 'server.js' || basename === 'package.json') {
    res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  fs.readFile(resolved, (err, data) => {
    if (err) {
      res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(resolved).toLowerCase();
    const etag = `W/"${crypto.createHash('sha1').update(data).digest('base64url').slice(0, 16)}"`;
    const cacheControl = url.searchParams.has('v')
      ? 'public, max-age=31536000, immutable'
      : 'no-cache';

    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, {
        ...SECURITY_HEADERS,
        ETag: etag,
        'Cache-Control': cacheControl,
      });
      res.end();
      return;
    }

    const headers = {
      ...SECURITY_HEADERS,
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': cacheControl,
      ETag: etag,
      Vary: 'Accept-Encoding',
    };

    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    const shouldGzip = COMPRESSIBLE_EXTS.has(ext) && data.length >= 1024 && /\bgzip\b/i.test(acceptEncoding);

    if (req.method === 'HEAD') {
      res.writeHead(200, headers);
      res.end();
      return;
    }

    if (shouldGzip) {
      zlib.gzip(data, (zipErr, compressed) => {
        if (zipErr) {
          res.writeHead(200, headers);
          res.end(data);
          return;
        }
        res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip' });
        res.end(compressed);
      });
      return;
    }

    res.writeHead(200, headers);
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/api/config') {
    return sendJson(res, 200, {
      proxyAvailable: true,
      requiresApiKey: false,
      hasServerKey: Boolean(process.env.REJSEPLANEN_API_KEY),
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/departures') {
    return handleDeparturesApi(req, res, url.searchParams);
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    return serveStaticFile(req, res, url);
  }

  res.writeHead(405, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Method Not Allowed');
});

server.listen(PORT, HOST, () => {
  console.log(`Busafgange server kører på http://localhost:${PORT}`);
});

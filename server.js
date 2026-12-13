'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = __dirname;
const REJSEPLANEN_BASE = 'https://www.rejseplanen.dk/api';
// 32 (Bus) + 64 (ExpressBus / X-bus) + 128 (NightBus)
const BUS_PRODUCTS_BITMASK = 224;
const MAX_RADIUS_METERS = 50;
const MAX_DURATION_MINUTES = 20;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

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
 * Parses a Rejseplanen YYYY-MM-DD + HH:MM[:SS] string in Europe/Copenhagen time
 * and returns a UTC epoch timestamp in milliseconds, regardless of host timezone.
 */
function parseCopenhagenDateTimeMs(dateStr, timeStr) {
  if (!dateStr || !timeStr) return null;
  const dateParts = String(dateStr).split('-').map(Number);
  const timeParts = String(timeStr).split(':').map(Number);
  if (dateParts.length !== 3 || timeParts.length < 2) return null;
  const [year, month, day] = dateParts;
  const [hour, minute, second = 0] = timeParts;

  // Estimate UTC timestamp first, then compute Copenhagen offset at that instant
  const utcGuessMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Copenhagen',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date(utcGuessMs));

  const map = Object.fromEntries(parts.map((p) => [p.type, Number(p.value)]));
  const asCphUtcMs = Date.UTC(map.year, map.month - 1, map.day, map.hour % 24, map.minute, map.second);
  const offsetMs = asCphUtcMs - utcGuessMs;
  return utcGuessMs - offsetMs;
}

function cleanBusLine(dep) {
  const product = dep.ProductAtStop || (Array.isArray(dep.Product) ? dep.Product[0] : dep.Product) || {};
  const candidate = product.line || product.displayNumber || product.num || dep.name || '';
  const cleaned = String(candidate)
    .replace(/^(X\s*Bus|Eks\.?bus|Ekspresbus|Bybus|Natbus|Telebus|Bus)\s+/i, '')
    .trim();
  return cleaned || String(dep.name || '?').trim();
}

function isBusDeparture(dep) {
  const product = dep.ProductAtStop || (Array.isArray(dep.Product) ? dep.Product[0] : dep.Product) || {};
  const cat = String(product.catOut || product.catOutS || dep.type || '').toUpperCase();
  const cls = Number(product.cls);
  if (!Number.isNaN(cls) && [32, 64, 128].includes(cls)) return true;
  if (/BUS|EXB|NB|TB|X-BUS/i.test(cat)) return true;
  if (/BUS/i.test(String(dep.name || ''))) return true;
  if (/^(IC|ICL|RE|S|M|LET|F|TOG|LYN|REG)$/i.test(cat)) return false;
  return true;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function handleDeparturesApi(req, res, searchParams) {
  const lat = Number(searchParams.get('lat'));
  const lon = Number(searchParams.get('lon'));
  const radius = Math.min(MAX_RADIUS_METERS, Math.max(1, Number(searchParams.get('radius')) || MAX_RADIUS_METERS));
  const duration = Math.min(MAX_DURATION_MINUTES, Math.max(1, Number(searchParams.get('duration')) || MAX_DURATION_MINUTES));

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return sendJson(res, 400, { error: 'Ugyldige GPS-koordinater (lat/lon mangler).' });
  }

  const headerKey = String(req.headers['x-rejseplanen-key'] || '').trim();
  const apiKey = headerKey || process.env.REJSEPLANEN_API_KEY || '';
  if (!apiKey) {
    return sendJson(res, 401, {
      error: 'Ingen Rejseplanen API 2.0 nøgle angivet. Indtast din accessId under Indstillinger eller sæt REJSEPLANEN_API_KEY i .env.',
    });
  }

  try {
    const stopsParams = new URLSearchParams({
      accessId: apiKey,
      originCoordLat: lat.toFixed(6),
      originCoordLong: lon.toFixed(6),
      r: String(radius),
      products: String(BUS_PRODUCTS_BITMASK),
      maxNo: '15',
      format: 'json',
      lang: 'da',
    });

    const stopsRes = await fetch(`${REJSEPLANEN_BASE}/location.nearbystops?${stopsParams.toString()}`);
    if (!stopsRes.ok) {
      return sendJson(res, stopsRes.status, {
        error: `Rejseplanen afviste forespørgslen (HTTP ${stopsRes.status}). Tjek din API-nøgle.`,
      });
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
      return sendJson(res, 200, { stops: [], departures: [] });
    }

    const nowMs = Date.now();
    const boardResults = await Promise.all(
      stops.map(async (stop) => {
        const boardParams = new URLSearchParams({
          accessId: apiKey,
          id: stop.id,
          duration: String(duration),
          products: String(BUS_PRODUCTS_BITMASK),
          maxJourneys: '30',
          format: 'json',
          lang: 'da',
        });

        const boardRes = await fetch(`${REJSEPLANEN_BASE}/departureBoard?${boardParams.toString()}`);
        if (!boardRes.ok) return [];
        const boardJson = await boardRes.json();
        const rawDeps = boardJson.Departure || (boardJson.DepartureBoard && boardJson.DepartureBoard.Departure) || [];
        const list = Array.isArray(rawDeps) ? rawDeps : [rawDeps];

        return list
          .filter((dep) => dep && isBusDeparture(dep))
          .map((dep, idx) => {
            const scheduledMs = parseCopenhagenDateTimeMs(dep.date, dep.time);
            const rtMs = parseCopenhagenDateTimeMs(dep.rtDate || dep.date, dep.rtTime);
            const effectiveMs = rtMs || scheduledMs;
            if (!effectiveMs) return null;

            const delayMin = scheduledMs && rtMs ? Math.round((rtMs - scheduledMs) / 60_000) : 0;
            return {
              id: `${stop.id}-${dep.JourneyDetailRef?.ref || idx}-${dep.time}`,
              line: cleanBusLine(dep),
              direction: dep.direction || 'Ukendt retning',
              stopName: dep.stop || stop.name,
              stopDist: stop.dist,
              scheduledMs: scheduledMs || effectiveMs,
              effectiveMs,
              delayMin,
              cancelled: Boolean(dep.cancelled),
            };
          })
          .filter((dep) => {
            if (!dep) return false;
            const diffMin = Math.floor((dep.effectiveMs - nowMs) / 60_000);
            return dep.effectiveMs - nowMs >= -30_000 && diffMin <= duration;
          });
      })
    );

    const departures = boardResults
      .flat()
      .sort((a, b) => a.effectiveMs - b.effectiveMs || a.stopDist - b.stopDist);

    return sendJson(res, 200, { stops, departures });
  } catch (err) {
    console.error('Rejseplanen proxy fejl:', err);
    return sendJson(res, 502, {
      error: 'Kunne ikke kontakte Rejseplanen API 2.0. Tjek internetforbindelsen og prøv igen.',
    });
  }
}

function serveStaticFile(req, res, pathname) {
  const target = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.resolve(PUBLIC_DIR, `.${target}`);

  // Prevent directory traversal outside PUBLIC_DIR
  if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== path.join(PUBLIC_DIR, 'index.html')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  // Never serve sensitive files
  const basename = path.basename(resolved);
  if (basename.startsWith('.') || basename === 'server.js' || basename === 'package.json') {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  fs.readFile(resolved, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/api/config') {
    return sendJson(res, 200, {
      proxyAvailable: true,
      hasServerKey: Boolean(process.env.REJSEPLANEN_API_KEY),
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/departures') {
    return handleDeparturesApi(req, res, url.searchParams);
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    return serveStaticFile(req, res, url.pathname);
  }

  res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Method Not Allowed');
});

server.listen(PORT, HOST, () => {
  console.log(`Busafgange server kører på http://localhost:${PORT}`);
});

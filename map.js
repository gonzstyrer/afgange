// Lazy-loaded interactive map, NT-område & bus route module (ES Module)

const LEAFLET_CSS_URL = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
const LEAFLET_CSS_SRI = 'sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=';
const LEAFLET_JS_URL = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
const LEAFLET_JS_SRI = 'sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=';

const NT_DETAIL_MIN_ZOOM = 12;
const NT_BOUNDS = [[56.55, 8.15], [57.76, 11.20]];
const NT_STOPS_STATIC_URL = './nt-stops.json';
const NT_ROUTES_STATIC_URL = './nt-routes.json';
const OVERPASS_ENDPOINTS = [
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

const NT_HUBS = [
  { id: 'nt-aalborg', name: 'Aalborg Busterminal', lat: 57.0422, lon: 9.9182 },
  { id: 'nt-hjorring', name: 'Hjørring St.', lat: 57.4573, lon: 9.9854 },
  { id: 'nt-frederikshavn', name: 'Frederikshavn St.', lat: 57.4419, lon: 10.5382 },
  { id: 'nt-bronderslev', name: 'Brønderslev St.', lat: 57.2699, lon: 9.9462 },
  { id: 'nt-aars', name: 'Aars Busterminal', lat: 56.8035, lon: 9.5159 },
  { id: 'nt-hobro', name: 'Hobro Busterminal', lat: 56.6391, lon: 9.7931 },
  { id: 'nt-stovring', name: 'Støvring St.', lat: 56.8878, lon: 9.8359 },
  { id: 'nt-hadsund', name: 'Hadsund Busterminal', lat: 56.7155, lon: 10.1147 },
  { id: 'nt-logstor', name: 'Løgstør Busterminal', lat: 56.9665, lon: 9.2564 },
  { id: 'nt-farso', name: 'Farsø Busterminal', lat: 56.7745, lon: 9.3389 },
  { id: 'nt-nibe', name: 'Nibe Busterminal', lat: 56.9817, lon: 9.6391 },
  { id: 'nt-skagen', name: 'Skagen St.', lat: 57.7235, lon: 10.5914 },
  { id: 'nt-saeby', name: 'Sæby Busterminal', lat: 57.3316, lon: 10.5205 },
  { id: 'nt-fjerritslev', name: 'Fjerritslev Busterminal', lat: 57.0875, lon: 9.2665 },
  { id: 'nt-thisted', name: 'Thisted St.', lat: 56.9565, lon: 8.6987 },
  { id: 'nt-nykobing', name: 'Nykøbing Mors', lat: 56.7945, lon: 8.8579 },
  { id: 'nt-brovst', name: 'Brovst Busterminal', lat: 57.0956, lon: 9.5177 },
  { id: 'nt-dronninglund', name: 'Dronninglund', lat: 57.1558, lon: 10.2943 },
];

let leafletLoadPromise = null;

function ensureLeafletLoaded() {
  if (typeof window.L !== 'undefined') {
    return Promise.resolve(true);
  }
  if (leafletLoadPromise) {
    return leafletLoadPromise;
  }

  leafletLoadPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };

    const timer = window.setTimeout(() => finish(typeof window.L !== 'undefined'), 10_000);

    // 1) Inject Leaflet stylesheet with official SRI, CORS & no-referrer
    if (!document.querySelector(`link[href="${LEAFLET_CSS_URL}"]`)) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = LEAFLET_CSS_URL;
      link.integrity = LEAFLET_CSS_SRI;
      link.crossOrigin = 'anonymous';
      link.referrerPolicy = 'no-referrer';
      document.head.append(link);
    }

    // 2) Inject Leaflet script with official SRI, CORS & no-referrer
    const existingScript = document.querySelector(`script[src="${LEAFLET_JS_URL}"]`);
    if (existingScript) {
      existingScript.addEventListener('load', () => {
        window.clearTimeout(timer);
        finish(typeof window.L !== 'undefined');
      }, { once: true });
      existingScript.addEventListener('error', () => {
        window.clearTimeout(timer);
        finish(false);
      }, { once: true });
      return;
    }

    const script = document.createElement('script');
    script.src = LEAFLET_JS_URL;
    script.integrity = LEAFLET_JS_SRI;
    script.crossOrigin = 'anonymous';
    script.referrerPolicy = 'no-referrer';
    script.async = true;
    script.addEventListener('load', () => {
      window.clearTimeout(timer);
      finish(typeof window.L !== 'undefined');
    }, { once: true });
    script.addEventListener('error', () => {
      window.clearTimeout(timer);
      finish(false);
    }, { once: true });
    document.head.append(script);
  });

  return leafletLoadPromise;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeRouteLineKey(raw) {
  return String(raw || '')
    .trim()
    .replace(/^(?:bybus|regionalbus|lokalbus|ekspresbus|x-?bus|natbus|telebus|flexbus|servicebus|bus|linje)\s+/i, '')
    .replace(/\s+/g, ' ')
    .toUpperCase();
}

function normalizeStopText(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b(?:st|station|busterminal|rutebilstation|kommune|aalborg|vej|gade|alle|allé)\b\.?/g, ' ')
    .replace(/[^a-z0-9æøå]+/g, ' ')
    .trim();
}

function flattenPolylinePoints(poly) {
  if (!Array.isArray(poly) || poly.length === 0) return [];
  if (Array.isArray(poly[0]) && typeof poly[0][0] === 'number') {
    return poly;
  }
  const pts = [];
  for (const seg of poly) {
    if (Array.isArray(seg)) {
      for (const pt of seg) {
        if (Array.isArray(pt) && typeof pt[0] === 'number') pts.push(pt);
      }
    }
  }
  return pts;
}

export function createMapController(ctx) {
  const {
    state,
    dom,
    getEffectiveRadius,
    isNtAreaMode,
    getFilteredSortedDepartures,
    getBusBadgeClass,
    formatHHMM,
    parseApi2DateTimeMs,
    haversineMeters,
    setPosition,
    switchTab,
    isDarkTheme,
    prefersReducedMotion,
  } = ctx;

  const mapState = {
    instance: null,
    tileLayer: null,
    overlayGroup: null,
    routeGroup: null,
    canvasRenderer: null,
    stopMarkers: new Map(),
    stopById: new Map(),
    lastFitKey: '',
    selectedFallbackStopId: null,
    ntOsmStops: new Map(),
    ntStaticStatus: 'idle',
    ntStaticPromise: null,
    ntRoutesStatus: 'idle',
    ntRoutesPromise: null,
    ntRoutesData: null,
    activeRoute: null,
    busMarker: null,
    routeRequestSeq: 0,
    ntSelectedStop: null,
    ntLastStopClickMs: 0,
    ntFetchedKeys: new Set(),
    ntFetchTimer: null,
    ntFetchAbort: null,
    ntIsFetching: false,
    ntHasFittedOverview: false,
  };

  function getAnimateFlag() {
    return !prefersReducedMotion();
  }

  function getRouteStrokeColor(line, category) {
    const cls = getBusBadgeClass(line, category);
    const isDark = isDarkTheme();
    if (cls === 'type-x') return isDark ? '#3b82f6' : '#2563eb';
    if (cls === 'type-a') return isDark ? '#ef4444' : '#d92d20';
    if (cls === 'type-s') return isDark ? '#38bdf8' : '#0b6bcb';
    if (cls === 'type-night') return isDark ? '#a78bfa' : '#7c3aed';
    if (cls === 'type-regional') return isDark ? '#38bdf8' : '#0284c7';
    return '#f5b700';
  }

  function setNtMapStatus(text) {
    if (!dom.mapNtStatus) return;
    if (!text) {
      dom.mapNtStatus.hidden = true;
      dom.mapNtStatus.textContent = '';
      return;
    }
    dom.mapNtStatus.hidden = false;
    dom.mapNtStatus.textContent = text;
  }

  function updateMapTiles() {
    if (!mapState.instance || typeof window.L === 'undefined') return;
    if (mapState.tileLayer) return;

    const L = window.L;
    const osmStreet = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a>',
      maxZoom: 19,
    });
    const esriStreet = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', {
      attribution: 'Tiles &copy; Esri',
      maxZoom: 19,
    });
    const esriSat = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
      attribution: 'Tiles &copy; Esri',
      maxZoom: 19,
    });

    osmStreet.addTo(mapState.instance);
    mapState.tileLayer = osmStreet;

    L.control.layers(
      {
        Gadekort: osmStreet,
        'Esri Kort': esriStreet,
        Satellit: esriSat,
      },
      null,
      { position: 'topright', collapsed: true }
    ).addTo(mapState.instance);

    mapState.instance.on('baselayerchange', (ev) => {
      if (dom.stopsMap) {
        dom.stopsMap.classList.toggle('is-satellite', ev.name === 'Satellit');
      }
    });
  }

  function ensureMapInitialized() {
    if (mapState.instance) return true;
    if (!dom.stopsMap || typeof window.L === 'undefined') {
      return false;
    }

    const startLat = state.coords ? state.coords.lat : 57.0422;
    const startLon = state.coords ? state.coords.lon : 9.9182;
    const startZoom = isNtAreaMode() ? 9 : state.coords ? 17 : 8;

    const map = window.L.map(dom.stopsMap, {
      zoomControl: true,
      scrollWheelZoom: false,
    }).setView([startLat, startLon], startZoom);

    // Enable wheel zoom only after user interacts with map so page scroll is never hijacked
    map.on('focus click', () => map.scrollWheelZoom.enable());
    map.on('mouseout blur', () => map.scrollWheelZoom.disable());

    mapState.instance = map;
    mapState.canvasRenderer = window.L.canvas({ padding: 0.5, tolerance: 14 });
    mapState.routeGroup = window.L.featureGroup().addTo(map);
    mapState.overlayGroup = window.L.featureGroup().addTo(map);
    updateMapTiles();

    map.on('click', (e) => {
      if (Date.now() - mapState.ntLastStopClickMs < 150) {
        return;
      }
      const lat = e.latlng.lat;
      const lon = e.latlng.lng;
      if (isNtAreaMode() && map.getZoom() < NT_DETAIL_MIN_ZOOM) {
        map.setView([lat, lon], 13, { animate: getAnimateFlag() });
        return;
      }
      mapState.ntSelectedStop = isNtAreaMode()
        ? { id: `pt-${lat.toFixed(5)}-${lon.toFixed(5)}`, name: 'Valgt punkt på kort', lat, lon, routes: '' }
        : null;
      state.demoAnchorMs = Date.now();
      setPosition({
        lat,
        lon,
        label: 'Valgt punkt på kort',
        isGps: false,
      });
    });

    map.on('moveend', () => {
      if (state.activeTab === 'map' && isNtAreaMode()) {
        renderNtAreaMap({ fit: false });
      }
    });

    return true;
  }

  function getDeparturesForStop(stop, allDepartures) {
    const prefix = `${stop.id}-`;
    return allDepartures.filter((dep) => {
      if (dep.id && String(dep.id).startsWith(prefix)) return true;
      return dep.stopName === stop.name && dep.stopDist === stop.dist;
    });
  }

  function buildStopPopupHtml(stop, stopDeps, { showOpenBoardBtn = false, isLoading = false, routesText = '' } = {}) {
    const distHtml = Number.isFinite(stop.dist)
      ? `<span class="map-popup-dist">${escapeHtml(stop.dist)} m</span>`
      : '';
    const header = `
      <div class="map-popup-header">
        <span class="map-popup-title">${escapeHtml(stop.name)}</span>
        ${distHtml}
      </div>
    `;
    const routesHtml = routesText
      ? `<p class="map-popup-routes">Linjer (OSM): ${escapeHtml(routesText)}</p>`
      : '';

    let bodyHtml;
    if (isLoading) {
      bodyHtml = '<p class="map-popup-empty">Henter kommende busafgange…</p>';
    } else if (stopDeps.length === 0) {
      bodyHtml = `<p class="map-popup-empty">Ingen busafgange inden for de næste ${escapeHtml(state.duration)} min.</p>`;
    } else {
      const stopLatAttr = Number.isFinite(stop.lat) ? stop.lat.toFixed(6) : '';
      const stopLonAttr = Number.isFinite(stop.lon) ? stop.lon.toFixed(6) : '';
      const rows = stopDeps
        .slice(0, 5)
        .map((dep) => {
          const mins = Math.max(0, dep.minutesUntil);
          const badgeCls = getBusBadgeClass(dep.line, dep.category);
          const delayTxt = dep.cancelled
            ? ' (Aflyst)'
            : dep.delayMin > 0
              ? ` (+${dep.delayMin})`
              : '';
          const minsTxt = mins === 0 ? 'Nu' : `${mins} min`;
          return `
            <li class="map-popup-item">
              <button
                type="button"
                class="map-popup-badge ${escapeHtml(badgeCls)} is-route-btn"
                data-route-line="${escapeHtml(dep.line)}"
                data-route-category="${escapeHtml(dep.category || '')}"
                data-route-dir="${escapeHtml(dep.direction || '')}"
                data-route-stop="${escapeHtml(dep.stopName || stop.name || '')}"
                data-route-lat="${escapeHtml(stopLatAttr)}"
                data-route-lon="${escapeHtml(stopLonAttr)}"
                data-route-jdref="${escapeHtml(dep.journeyDetailRef || '')}"
                data-route-effms="${escapeHtml(Number.isFinite(dep.effectiveMs) ? dep.effectiveMs : '')}"
                data-route-schedms="${escapeHtml(Number.isFinite(dep.scheduledMs) ? dep.scheduledMs : '')}"
                data-route-delay="${escapeHtml(Number.isFinite(dep.delayMin) ? dep.delayMin : 0)}"
                aria-label="Vis hele ruten for bus ${escapeHtml(dep.line)} mod ${escapeHtml(dep.direction)} på kortet"
              >${escapeHtml(dep.line)}</button>
              <span class="map-popup-dir">mod ${escapeHtml(dep.direction)}</span>
              <span class="map-popup-mins">${escapeHtml(minsTxt)}${escapeHtml(delayTxt)}</span>
            </li>
          `;
        })
        .join('');
      bodyHtml = `<ul class="map-popup-list">${rows}</ul>`;
    }

    const actionHtml = showOpenBoardBtn
      ? '<button type="button" class="map-popup-action" data-open-departures="true">Vis i Afgange</button>'
      : '';

    return `${header}${routesHtml}${bodyHtml}${actionHtml}`;
  }

  function loadStaticNtRoutes() {
    if (mapState.ntRoutesStatus === 'loaded') {
      return Promise.resolve(mapState.ntRoutesData);
    }
    if (mapState.ntRoutesStatus === 'unavailable') {
      return Promise.resolve(null);
    }
    if (mapState.ntRoutesPromise) {
      return mapState.ntRoutesPromise;
    }

    mapState.ntRoutesStatus = 'loading';
    mapState.ntRoutesPromise = fetch(NT_ROUTES_STATIC_URL, {
      priority: 'low',
      signal: AbortSignal.timeout(15_000),
    })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((data) => {
        if (!data || typeof data.routes !== 'object' || !data.routes) {
          throw new Error('Ugyldig rutefil');
        }
        mapState.ntRoutesData = data;
        mapState.ntRoutesStatus = 'loaded';
        return data;
      })
      .catch(() => {
        mapState.ntRoutesStatus = 'unavailable';
        return null;
      })
      .finally(() => {
        mapState.ntRoutesPromise = null;
      });

    return mapState.ntRoutesPromise;
  }

  async function fetchRouteFromApi2JourneyDetail(journeyDetailRef, req = {}) {
    if (state.source !== 'api2' || !state.apiKey || !journeyDetailRef) {
      return null;
    }
    try {
      const params = new URLSearchParams({
        accessId: state.apiKey,
        id: journeyDetailRef,
        poly: '1',
        format: 'json',
        lang: 'da',
      });
      const res = await fetch(`https://www.rejseplanen.dk/api/journeyDetail?${params.toString()}`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return null;
      const json = await res.json();
      const rawStops = (json.Stops && json.Stops.Stop) || [];
      const stopArr = Array.isArray(rawStops) ? rawStops : [rawStops];
      const stops = stopArr
        .map((s) => {
          if (!s) return null;
          const lat = Number(s.lat);
          const lon = Number(s.lon);
          if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
          const schedMs =
            parseApi2DateTimeMs(s.depDate || s.arrDate, s.depTime || s.arrTime) ||
            parseApi2DateTimeMs(s.arrDate || s.depDate, s.arrTime || s.depTime);
          const rtMs =
            parseApi2DateTimeMs(s.rtDepDate || s.rtArrDate || s.depDate || s.arrDate, s.rtDepTime || s.rtArrTime) ||
            parseApi2DateTimeMs(s.rtArrDate || s.rtDepDate || s.arrDate || s.depDate, s.rtArrTime || s.rtDepTime);
          const effMs = rtMs || schedMs || null;
          const delayMin = schedMs && rtMs ? Math.round((rtMs - schedMs) / 60_000) : 0;
          return {
            lat,
            lon,
            name: String(s.name || 'Stoppested'),
            scheduledMs: schedMs || effMs,
            effectiveMs: effMs,
            delayMin,
            isLiveTime: Boolean(effMs),
          };
        })
        .filter(Boolean);

      if (stops.length < 2) return null;

      let matchedStopIdx = -1;
      if (Number.isFinite(req.stopLat) && Number.isFinite(req.stopLon)) {
        let bestDist = Infinity;
        for (let i = 0; i < stops.length; i++) {
          const d = haversineMeters(req.stopLat, req.stopLon, stops[i].lat, stops[i].lon);
          if (d < bestDist) {
            bestDist = d;
            matchedStopIdx = i;
          }
        }
        if (bestDist > 300) matchedStopIdx = -1;
      }

      let polyline = stops.map((s) => [s.lat, s.lon]);
      const polyGroup = json.PolylineGroup && json.PolylineGroup.polylineDesc;
      const firstPoly = Array.isArray(polyGroup) ? polyGroup[0] : polyGroup;
      if (firstPoly && Array.isArray(firstPoly.crd) && firstPoly.crd.length >= 4) {
        const pts = [];
        for (let i = 0; i + 1 < firstPoly.crd.length; i += 2) {
          const lon = Number(firstPoly.crd[i]);
          const lat = Number(firstPoly.crd[i + 1]);
          if (Number.isFinite(lat) && Number.isFinite(lon)) {
            pts.push([lat, lon]);
          }
        }
        if (pts.length >= 2) polyline = pts;
      }

      return {
        headsign: stops[stops.length - 1].name,
        stops,
        polyline,
        matchedStopIdx,
        source: 'Rejseplanen API 2.0 (Live)',
      };
    } catch {
      return null;
    }
  }

  async function fetchRouteFromPostpassLive(lineKey) {
    if (!lineKey || !/^[A-Z0-9ÆØÅ \-]{1,16}$/i.test(lineKey)) return null;
    try {
      const safeRef = lineKey.replace(/'/g, "''");
      const sql = `SELECT osm_id, tags->>'ref' AS ref, COALESCE(tags->>'to', tags->>'name', '') AS dest, ST_AsGeoJSON(ST_Simplify(geom, 0.0002), 5) AS geojson FROM postpass_line WHERE osm_type = 'R' AND tags @> '{"route":"bus"}'::jsonb AND UPPER(tags->>'ref') = '${safeRef}' AND geom && ST_MakeEnvelope(${NT_BOUNDS[0][1]}, ${NT_BOUNDS[0][0]}, ${NT_BOUNDS[1][1]}, ${NT_BOUNDS[1][0]}, 4326) LIMIT 12`;
      const url = `https://postpass.geofabrik.de/api/interpreter?options%5Bgeojson%5D=false&data=${encodeURIComponent(sql)}`;
      const res = await fetch(url, {
        method: 'GET',
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return null;
      const json = await res.json();
      const rows = Array.isArray(json.result) ? json.result : [];
      const variants = [];
      for (const row of rows) {
        if (!row || !row.geojson) continue;
        let geom;
        try {
          geom = typeof row.geojson === 'string' ? JSON.parse(row.geojson) : row.geojson;
        } catch {
          continue;
        }
        let p = null;
        if (geom.type === 'LineString' && Array.isArray(geom.coordinates) && geom.coordinates.length >= 2) {
          p = geom.coordinates.map((c) => [Number(c[1]), Number(c[0])]);
        } else if (geom.type === 'MultiLineString' && Array.isArray(geom.coordinates)) {
          const segs = geom.coordinates
            .filter((seg) => Array.isArray(seg) && seg.length >= 2)
            .map((seg) => seg.map((c) => [Number(c[1]), Number(c[0])]));
          if (segs.length === 1) p = segs[0];
          else if (segs.length > 1) p = segs;
        }
        if (p) {
          variants.push({ h: String(row.dest || `Linje ${lineKey}`), s: [], p });
        }
      }
      if (variants.length === 0) return null;
      return {
        source: 'OpenStreetMap (Postpass)',
        stops: [],
        routes: { [lineKey]: variants },
      };
    } catch {
      return null;
    }
  }

  function findBestRouteVariant(routesData, req) {
    if (!routesData || !routesData.routes) return null;
    const lineKey = normalizeRouteLineKey(req.line);
    let variants = routesData.routes[lineKey];
    if (!variants) {
      const matchKey = Object.keys(routesData.routes).find((k) => normalizeRouteLineKey(k) === lineKey);
      variants = matchKey ? routesData.routes[matchKey] : null;
    }
    if (!Array.isArray(variants) || variants.length === 0) return null;

    const allStops = Array.isArray(routesData.stops) ? routesData.stops : [];
    const normDir = normalizeStopText(req.direction);
    const dirTokens = normDir ? normDir.split(' ').filter((w) => w.length >= 3) : [];
    const normStop = normalizeStopText(req.stopName);
    const hasCoords = Number.isFinite(req.stopLat) && Number.isFinite(req.stopLon);

    let best = null;
    let bestScore = -Infinity;

    for (const variant of variants) {
      const stopIndices = Array.isArray(variant.s) ? variant.s : [];
      const stopOffsets = Array.isArray(variant.t) ? variant.t : [];
      const stops = [];
      for (let i = 0; i < stopIndices.length; i++) {
        const row = allStops[stopIndices[i]];
        if (!Array.isArray(row) || row.length < 3) continue;
        const offsetVal = Number(stopOffsets[i]);
        stops.push({
          lat: Number(row[0]),
          lon: Number(row[1]),
          name: String(row[2]),
          offsetMin: Number.isFinite(offsetVal) ? offsetVal : null,
        });
      }

      const polyline = Array.isArray(variant.p) && variant.p.length >= 2
        ? variant.p
        : stops.map((s) => [s.lat, s.lon]);

      const flatPts = flattenPolylinePoints(polyline);
      if (flatPts.length < 2) continue;

      let score = 0;
      let matchedStopIdx = -1;
      let minStopDist = Infinity;

      for (let i = 0; i < stops.length; i++) {
        const s = stops[i];
        if (hasCoords) {
          const d = haversineMeters(req.stopLat, req.stopLon, s.lat, s.lon);
          if (d < minStopDist) {
            minStopDist = d;
            matchedStopIdx = i;
          }
        }
        if (normStop && normalizeStopText(s.name) === normStop) {
          if (matchedStopIdx === -1 || minStopDist > 120) {
            matchedStopIdx = i;
            minStopDist = Math.min(minStopDist, 60);
          }
        }
      }

      if (minStopDist <= 180) {
        score += 120;
      } else if (minStopDist <= 500) {
        score += 65;
      } else if (hasCoords && stops.length === 0) {
        let minLineDist = Infinity;
        for (const pt of flatPts) {
          const d = haversineMeters(req.stopLat, req.stopLon, pt[0], pt[1]);
          if (d < minLineDist) minLineDist = d;
        }
        if (minLineDist <= 250) score += 90;
        else if (minLineDist <= 700) score += 40;
      }

      const normHead = normalizeStopText(variant.h || '');
      if (normDir && normHead) {
        if (normHead === normDir) {
          score += 95;
        } else if (normHead.includes(normDir) || normDir.includes(normHead)) {
          score += 75;
        } else if (dirTokens.some((tok) => normHead.includes(tok))) {
          score += 45;
        }
      }

      if (matchedStopIdx >= 0 && stops.length > 1) {
        if (matchedStopIdx === stops.length - 1) {
          score -= 70;
        }
        if (normDir) {
          const hasDestAfter = stops.slice(matchedStopIdx + 1).some((s) => {
            const ns = normalizeStopText(s.name);
            return ns && (ns.includes(normDir) || normDir.includes(ns) || dirTokens.some((tok) => ns.includes(tok)));
          });
          if (hasDestAfter) score += 55;
        }
      }

      if (Array.isArray(variant.p) && variant.p.length >= 2) {
        score += 10;
      }
      score += Math.min(stops.length, 40) * 0.2;

      if (score > bestScore) {
        bestScore = score;
        best = {
          headsign: variant.h || req.direction || (stops.length ? stops[stops.length - 1].name : ''),
          stops,
          polyline,
          matchedStopIdx,
          source: routesData.source || 'Rejseplanen GTFS',
        };
      }
    }

    return best;
  }

  let resizeRafId = 0;
  function scheduleInvalidateSize() {
    if (!mapState.instance || state.activeTab !== 'map') return;
    if (resizeRafId) return;
    resizeRafId = window.requestAnimationFrame(() => {
      resizeRafId = 0;
      if (mapState.instance && state.activeTab === 'map') {
        mapState.instance.invalidateSize({ animate: false });
      }
    });
  }

  function updateRouteBarUI() {
    if (!dom.mapRouteBar) return;
    const wasHidden = dom.mapRouteBar.hidden;
    const active = mapState.activeRoute;
    if (!active) {
      dom.mapRouteBar.hidden = true;
      if (!wasHidden) scheduleInvalidateSize();
      return;
    }

    dom.mapRouteBar.hidden = false;
    if (wasHidden) scheduleInvalidateSize();
    const badgeCls = getBusBadgeClass(active.line, active.category);
    if (dom.mapRouteBadge) {
      dom.mapRouteBadge.className = `map-route-bar-badge ${badgeCls}`;
      dom.mapRouteBadge.textContent = active.line;
    }

    if (active.status === 'loading') {
      if (dom.mapRouteTitle) {
        dom.mapRouteTitle.textContent = active.direction
          ? `Henter rute mod ${active.direction}…`
          : `Henter rute for linje ${active.line}…`;
      }
      if (dom.mapRouteMeta) dom.mapRouteMeta.textContent = '';
      if (dom.btnRouteFit) dom.btnRouteFit.hidden = true;
      return;
    }

    if (active.status === 'not_found') {
      if (dom.mapRouteTitle) {
        dom.mapRouteTitle.textContent = `Ingen rutelinje fundet for linje ${active.line}`;
      }
      if (dom.mapRouteMeta) {
        dom.mapRouteMeta.textContent = 'Prøv en anden linje eller opdatér senere';
      }
      if (dom.btnRouteFit) dom.btnRouteFit.hidden = true;
      return;
    }

    const destLabel = active.headsign || active.direction || '';
    if (dom.mapRouteTitle) {
      dom.mapRouteTitle.textContent = destLabel ? `mod ${destLabel}` : `Linje ${active.line}`;
    }
    if (dom.mapRouteMeta) {
      const parts = [];
      if (Number.isFinite(active.effectiveMs)) {
        const delayTxt = active.delayMin > 0 ? ` (+${active.delayMin} min)` : '';
        parts.push(`Tur kl. ${formatHHMM(new Date(active.effectiveMs))}${delayTxt}`);
      }
      const busPos = computeEstimatedBusPosition(active);
      if (busPos) {
        if (busPos.status === 'en_route') {
          parts.push(`Bus mod ${busPos.nextStop.name}`);
        } else if (busPos.status === 'waiting') {
          parts.push(
            busPos.minsUntilStart > 0
              ? `Afgår om ${busPos.minsUntilStart} min`
              : 'Klar til afgang'
          );
        } else if (busPos.status === 'arrived') {
          parts.push('Ved endestation');
        }
      }
      if (active.stops && active.stops.length > 0) {
        parts.push(`${active.stops.length} stop`);
      }
      dom.mapRouteMeta.textContent = parts.join(' · ');
    }
    if (dom.btnRouteFit) {
      dom.btnRouteFit.hidden = false;
    }
  }

  function syncActiveRouteRealtime() {
    const active = mapState.activeRoute;
    if (!active || active.status !== 'ready' || !Number.isFinite(active.scheduledMs)) return;
    const normLine = normalizeRouteLineKey(active.line);
    const normDir = normalizeStopText(active.direction || active.headsign);
    for (const dep of state.departures) {
      if (!dep || !Number.isFinite(dep.scheduledMs)) continue;
      if (normalizeRouteLineKey(dep.line) !== normLine) continue;
      if (Math.abs(dep.scheduledMs - active.scheduledMs) > 180_000) continue;
      if (normDir && normalizeStopText(dep.direction) !== normDir) continue;
      if (Number.isFinite(dep.effectiveMs)) {
        active.effectiveMs = dep.effectiveMs;
      }
      if (Number.isFinite(dep.delayMin)) {
        active.delayMin = dep.delayMin;
      }
      break;
    }
  }

  function interpolateAlongPolyline(polyPts, fromStop, toStop, frac) {
    const t = Math.max(0, Math.min(1, frac));
    const fallback = {
      lat: fromStop.lat + (toStop.lat - fromStop.lat) * t,
      lon: fromStop.lon + (toStop.lon - fromStop.lon) * t,
    };
    if (!Array.isArray(polyPts) || polyPts.length < 2) return fallback;

    let bestStartIdx = -1;
    let bestStartDist = Infinity;
    for (let i = 0; i < polyPts.length; i++) {
      const d = haversineMeters(fromStop.lat, fromStop.lon, polyPts[i][0], polyPts[i][1]);
      if (d < bestStartDist) {
        bestStartDist = d;
        bestStartIdx = i;
      }
    }

    if (bestStartIdx < 0 || bestStartDist > 600) return fallback;

    let bestEndIdx = -1;
    let bestEndDist = Infinity;
    for (let i = bestStartIdx; i < polyPts.length; i++) {
      const d = haversineMeters(toStop.lat, toStop.lon, polyPts[i][0], polyPts[i][1]);
      if (d < bestEndDist) {
        bestEndDist = d;
        bestEndIdx = i;
      }
    }

    if (bestEndIdx <= bestStartIdx || bestEndDist > 600) return fallback;

    const segLengths = [];
    let totalLen = 0;
    for (let i = bestStartIdx; i < bestEndIdx; i++) {
      const len = haversineMeters(polyPts[i][0], polyPts[i][1], polyPts[i + 1][0], polyPts[i + 1][1]);
      segLengths.push(len);
      totalLen += len;
    }

    const directDist = haversineMeters(fromStop.lat, fromStop.lon, toStop.lat, toStop.lon);
    if (totalLen <= 1 || totalLen > Math.max(25_000, directDist * 5 + 2000)) {
      return fallback;
    }

    const targetLen = totalLen * t;
    let acc = 0;
    for (let k = 0; k < segLengths.length; k++) {
      const segLen = segLengths[k];
      if (acc + segLen >= targetLen && segLen > 0) {
        const localT = (targetLen - acc) / segLen;
        const p1 = polyPts[bestStartIdx + k];
        const p2 = polyPts[bestStartIdx + k + 1];
        return {
          lat: p1[0] + (p2[0] - p1[0]) * localT,
          lon: p1[1] + (p2[1] - p1[1]) * localT,
        };
      }
      acc += segLen;
    }

    const lastPt = polyPts[bestEndIdx];
    return { lat: lastPt[0], lon: lastPt[1] };
  }

  function computeEstimatedBusPosition(active, nowMs = Date.now()) {
    if (!active || active.status !== 'ready' || !Array.isArray(active.stops) || active.stops.length < 2) {
      return null;
    }

    const timed = [];
    for (let i = 0; i < active.stops.length; i++) {
      const s = active.stops[i];
      const timing = computeRouteStopTiming(active, s);
      if (timing && Number.isFinite(timing.estMs)) {
        timed.push({ idx: i, stop: s, estMs: timing.estMs });
      }
    }
    if (timed.length < 2) return null;

    const first = timed[0];
    const last = timed[timed.length - 1];

    if (nowMs <= first.estMs) {
      return {
        status: 'waiting',
        lat: first.stop.lat,
        lon: first.stop.lon,
        stop: first.stop,
        startMs: first.estMs,
        minsUntilStart: Math.max(0, Math.round((first.estMs - nowMs) / 60_000)),
      };
    }

    if (nowMs >= last.estMs) {
      return {
        status: 'arrived',
        lat: last.stop.lat,
        lon: last.stop.lon,
        stop: last.stop,
        arrivedMs: last.estMs,
      };
    }

    let prevPos = 0;
    for (let k = 0; k < timed.length - 1; k++) {
      if (timed[k].estMs <= nowMs) {
        prevPos = k;
      } else {
        break;
      }
    }

    let nextPos = prevPos + 1;
    let startPos = prevPos;
    while (startPos > 0 && timed[startPos - 1].estMs === timed[prevPos].estMs) {
      startPos -= 1;
    }
    while (nextPos < timed.length - 1 && timed[nextPos].estMs <= timed[startPos].estMs) {
      nextPos += 1;
    }

    const tStart = timed[startPos].estMs;
    const tEnd = timed[nextPos].estMs;
    const frac = tEnd > tStart ? Math.max(0, Math.min(1, (nowMs - tStart) / (tEnd - tStart))) : 0;

    const polyPts = flattenPolylinePoints(active.polyline);
    const pt = interpolateAlongPolyline(polyPts, timed[startPos].stop, timed[nextPos].stop, frac);

    return {
      status: 'en_route',
      lat: pt.lat,
      lon: pt.lon,
      prevStop: timed[prevPos].stop,
      nextStop: timed[nextPos].stop,
      nextMs: tEnd,
      minsToNext: Math.max(0, Math.round((tEnd - nowMs) / 60_000)),
      frac,
    };
  }

  function formatBusTooltipText(active, busPos) {
    if (busPos.status === 'en_route') {
      return `Bus ${active.line} · mod ${busPos.nextStop.name}`;
    }
    if (busPos.status === 'waiting') {
      return `Bus ${active.line} · afgår fra ${busPos.stop.name}`;
    }
    return `Bus ${active.line} · ved ${busPos.stop.name}`;
  }

  function buildBusPositionPopupHtml(active, busPos) {
    const badgeCls = getBusBadgeClass(active.line, active.category);
    const destTxt = active.headsign || active.direction || '';
    const delayLine =
      active.delayMin > 0
        ? `<p class="route-stop-time-sub">Inkl. +${escapeHtml(active.delayMin)} min live forsinkelse</p>`
        : '';

    let statusHtml = '';
    if (busPos.status === 'en_route') {
      const nextClock = formatHHMM(new Date(busPos.nextMs));
      const nextRel = busPos.minsToNext <= 0 ? 'nu' : `om ca. ${busPos.minsToNext} min`;
      statusHtml = `
        <div class="route-stop-time-box">
          <div class="route-stop-time-main">
            <strong class="bus-pos-status">Mellem ${escapeHtml(busPos.prevStop.name)} og ${escapeHtml(busPos.nextStop.name)}</strong>
          </div>
          <p class="route-stop-time-sub">Næste stop: ${escapeHtml(busPos.nextStop.name)} (kl. ${escapeHtml(nextClock)}, ${escapeHtml(nextRel)})</p>
          ${delayLine}
        </div>
      `;
    } else if (busPos.status === 'waiting') {
      const startClock = formatHHMM(new Date(busPos.startMs));
      const startRel = busPos.minsUntilStart <= 0 ? 'afgår nu' : `om ${busPos.minsUntilStart} min`;
      statusHtml = `
        <div class="route-stop-time-box">
          <div class="route-stop-time-main">
            <strong class="bus-pos-status">Venter ved ${escapeHtml(busPos.stop.name)}</strong>
          </div>
          <p class="route-stop-time-sub">Afgår kl. ${escapeHtml(startClock)} (${escapeHtml(startRel)})</p>
          ${delayLine}
        </div>
      `;
    } else {
      const arrClock = formatHHMM(new Date(busPos.arrivedMs));
      statusHtml = `
        <div class="route-stop-time-box">
          <div class="route-stop-time-main">
            <strong class="bus-pos-status">Ankommet til ${escapeHtml(busPos.stop.name)}</strong>
          </div>
          <p class="route-stop-time-sub">Forventet ankomst kl. ${escapeHtml(arrClock)}</p>
          ${delayLine}
        </div>
      `;
    }

    return `
      <div class="map-popup-header">
        <span class="map-popup-title">Bus ${escapeHtml(active.line)}</span>
        <span class="route-stop-role is-bus-est">Estimeret (realtid)</span>
      </div>
      <div class="route-stop-line-row">
        <span class="map-popup-badge ${escapeHtml(badgeCls)}">${escapeHtml(active.line)}</span>
        <span class="map-popup-dir">${destTxt ? `mod ${escapeHtml(destTxt)}` : `Linje ${escapeHtml(active.line)}`}</span>
      </div>
      ${statusHtml}
      <p class="bus-pos-disclaimer">Beregnet langs rutestregen ud fra realtids-afgangstid og køretider (ikke direkte GPS i bussen). Opdateres hvert 10. sek.</p>
    `;
  }

  function computeRouteStopTiming(active, stop) {
    if (!active || !stop) return null;

    if (Number.isFinite(stop.effectiveMs)) {
      const estMs = stop.effectiveMs;
      const schedMs = Number.isFinite(stop.scheduledMs) ? stop.scheduledMs : estMs;
      const delayMin = Number.isFinite(stop.delayMin) ? stop.delayMin : 0;
      const originStop = active.matchedStopIdx >= 0 ? active.stops[active.matchedStopIdx] : null;
      const deltaFromOriginMin =
        originStop && Number.isFinite(originStop.effectiveMs)
          ? Math.round((estMs - originStop.effectiveMs) / 60_000)
          : null;
      return {
        estMs,
        schedMs,
        delayMin,
        deltaFromOriginMin,
        isLive: Boolean(stop.isLiveTime),
      };
    }

    if (Number.isFinite(stop.offsetMin)) {
      const originStop = active.matchedStopIdx >= 0 ? active.stops[active.matchedStopIdx] : null;
      if (Number.isFinite(active.effectiveMs) && originStop && Number.isFinite(originStop.offsetMin)) {
        const deltaFromOriginMin = stop.offsetMin - originStop.offsetMin;
        const estMs = active.effectiveMs + deltaFromOriginMin * 60_000;
        const baseSched = Number.isFinite(active.scheduledMs) ? active.scheduledMs : active.effectiveMs;
        const schedMs = baseSched + deltaFromOriginMin * 60_000;
        return {
          estMs,
          schedMs,
          delayMin: Number.isFinite(active.delayMin) ? active.delayMin : 0,
          deltaFromOriginMin,
          isLive: false,
        };
      }
      return {
        estMs: null,
        schedMs: null,
        delayMin: 0,
        deltaFromOriginMin: null,
        offsetFromStartMin: stop.offsetMin,
        isLive: false,
      };
    }

    return null;
  }

  function buildRouteStopPopupHtml(active, stop, idx) {
    const total = (active.stops && active.stops.length) || 0;
    const isOrigin = idx === active.matchedStopIdx;
    const isFirst = idx === 0;
    const isLast = total > 0 && idx === total - 1;

    const roleTag = isOrigin
      ? 'Dit stop'
      : isLast
        ? 'Endestation'
        : isFirst
          ? 'Start'
          : `Stop ${idx + 1}/${total}`;

    const badgeCls = getBusBadgeClass(active.line, active.category);
    const destTxt = active.headsign || active.direction || '';
    const timing = computeRouteStopTiming(active, stop);

    let timingHtml = '<p class="map-popup-empty">Ingen køretid tilgængelig for dette stop.</p>';
    if (timing && Number.isFinite(timing.estMs)) {
      const clockStr = formatHHMM(new Date(timing.estMs));
      const nowMs = Date.now();
      const minsFromNow = Math.round((timing.estMs - nowMs) / 60_000);

      let relTxt;
      let relCls = '';
      if (minsFromNow < -1) {
        relTxt = `Passeret for ${Math.abs(minsFromNow)} min siden`;
        relCls = ' is-past';
      } else if (minsFromNow <= 0) {
        relTxt = 'Nu';
        relCls = ' is-now';
      } else {
        relTxt = `om ${minsFromNow} min`;
      }

      const subParts = [];
      if (isOrigin) {
        subParts.push('Valgt afgang');
      } else if (Number.isFinite(timing.deltaFromOriginMin)) {
        if (timing.deltaFromOriginMin > 0) {
          subParts.push(`+${timing.deltaFromOriginMin} min fra dit stop`);
        } else if (timing.deltaFromOriginMin < 0) {
          subParts.push(`${Math.abs(timing.deltaFromOriginMin)} min før dit stop`);
        } else {
          subParts.push('Samme minut som dit stop');
        }
      }

      if (timing.delayMin > 0 && Number.isFinite(timing.schedMs)) {
        subParts.push(`inkl. +${timing.delayMin} min (planlagt kl. ${formatHHMM(new Date(timing.schedMs))})`);
      }

      const timeLabel = isLast ? 'Forventet ankomst' : minsFromNow < -1 ? 'Passerede ca.' : 'Forventet tid';
      timingHtml = `
        <div class="route-stop-time-box">
          <div class="route-stop-time-main">
            <span class="route-stop-time-label">${escapeHtml(timeLabel)}</span>
            <strong class="route-stop-time-clock">kl. ${escapeHtml(clockStr)}</strong>
            <span class="route-stop-time-rel${relCls}">${escapeHtml(relTxt)}</span>
          </div>
          ${subParts.length ? `<p class="route-stop-time-sub">${escapeHtml(subParts.join(' · '))}</p>` : ''}
        </div>
      `;
    } else if (timing && Number.isFinite(timing.offsetFromStartMin)) {
      timingHtml = `
        <div class="route-stop-time-box">
          <p class="route-stop-time-sub">Ca. +${escapeHtml(timing.offsetFromStartMin)} min fra startstoppested</p>
        </div>
      `;
    }

    return `
      <div class="map-popup-header">
        <span class="map-popup-title">${idx + 1}. ${escapeHtml(stop.name)}</span>
        <span class="route-stop-role${isOrigin ? ' is-origin' : ''}">${escapeHtml(roleTag)}</span>
      </div>
      <div class="route-stop-line-row">
        <span class="map-popup-badge ${escapeHtml(badgeCls)}">${escapeHtml(active.line)}</span>
        <span class="map-popup-dir">${destTxt ? `mod ${escapeHtml(destTxt)}` : `Linje ${escapeHtml(active.line)}`}</span>
      </div>
      ${timingHtml}
      <button
        type="button"
        class="map-popup-action"
        data-search-stop-lat="${escapeHtml(stop.lat.toFixed(6))}"
        data-search-stop-lon="${escapeHtml(stop.lon.toFixed(6))}"
        data-search-stop-name="${escapeHtml(stop.name)}"
      >Søg alle busser her</button>
    `;
  }

  function clearActiveRoute() {
    mapState.routeRequestSeq += 1;
    mapState.activeRoute = null;
    mapState.busMarker = null;
    if (mapState.routeGroup) {
      mapState.routeGroup.clearLayers();
    }
    updateRouteBarUI();
    if (state.activeTab === 'map' && !mapState.instance) {
      renderFallbackMap();
    }
  }

  function renderActiveRouteOnMap({ fit = false } = {}) {
    updateRouteBarUI();
    const L = window.L;
    const map = mapState.instance;
    const group = mapState.routeGroup;

    if (!L || !map || !group) {
      if (state.activeTab === 'map' && !map) {
        renderFallbackMap();
      }
      return;
    }

    let openRouteStopIdx = -1;
    let openBusPopup = false;
    group.eachLayer((layer) => {
      if (layer.isPopupOpen && layer.isPopupOpen()) {
        if (typeof layer._routeStopIdx === 'number') {
          openRouteStopIdx = layer._routeStopIdx;
        } else if (layer._isBusPositionMarker) {
          openBusPopup = true;
        }
      }
    });

    group.clearLayers();
    mapState.busMarker = null;
    const active = mapState.activeRoute;
    if (!active || active.status !== 'ready' || !active.polyline) {
      return;
    }

    const isDark = isDarkTheme();
    const routeColor = getRouteStrokeColor(active.line, active.category);
    const casingColor = isDark ? '#020617' : '#ffffff';

    L.polyline(active.polyline, {
      renderer: mapState.canvasRenderer,
      color: casingColor,
      weight: 8,
      opacity: 0.82,
      lineCap: 'round',
      lineJoin: 'round',
      interactive: false,
    }).addTo(group);

    const routeLine = L.polyline(active.polyline, {
      renderer: mapState.canvasRenderer,
      color: routeColor,
      weight: 4.5,
      opacity: 0.96,
      lineCap: 'round',
      lineJoin: 'round',
      interactive: false,
    }).addTo(group);

    const stops = active.stops || [];
    let markerToReopen = null;

    for (let i = 0; i < stops.length; i++) {
      const s = stops[i];
      const isEndpoint = i === 0 || i === stops.length - 1;
      const isOriginStop = i === active.matchedStopIdx;
      const radius = isOriginStop ? 8 : isEndpoint ? 7 : 5.5;
      const timing = computeRouteStopTiming(active, s);
      const tooltipClock = timing && Number.isFinite(timing.estMs) ? ` · kl. ${formatHHMM(new Date(timing.estMs))}` : '';

      const marker = L.circleMarker([s.lat, s.lon], {
        renderer: mapState.canvasRenderer,
        radius,
        color: isDark ? '#0f172a' : '#ffffff',
        weight: isOriginStop || isEndpoint ? 2.5 : 1.8,
        fillColor: isOriginStop ? '#22c55e' : routeColor,
        fillOpacity: 1,
      })
        .bindTooltip(`${i + 1}. ${escapeHtml(s.name)}${escapeHtml(tooltipClock)}`, { direction: 'top', offset: [0, -8] })
        .bindPopup(() => buildRouteStopPopupHtml(active, s, i), { maxWidth: 290 })
        .addTo(group);

      marker._routeStopIdx = i;
      marker._routeStopData = s;
      marker.on('click', (ev) => {
        L.DomEvent.stopPropagation(ev);
        mapState.ntLastStopClickMs = Date.now();
        marker.setPopupContent(buildRouteStopPopupHtml(active, s, i));
        marker.openPopup();
      });

      if (i === openRouteStopIdx) {
        markerToReopen = marker;
      }
    }

    // Draw real-time estimated live bus marker directly on the route line
    const busPos = computeEstimatedBusPosition(active);
    if (busPos && Number.isFinite(busPos.lat) && Number.isFinite(busPos.lon)) {
      const badgeCls = getBusBadgeClass(active.line, active.category);
      const isEnRoute = busPos.status === 'en_route';
      const busTooltip = formatBusTooltipText(active, busPos);
      const busSvg =
        '<svg class="map-bus-svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<rect x="4" y="3" width="16" height="14" rx="3"/>' +
        '<path d="M4 11h16M8 17v2M16 17v2M8 14h.01M16 14h.01"/>' +
        '</svg>';

      const busIcon = L.divIcon({
        className: '',
        html:
          `<div class="map-bus-marker ${escapeHtml(badgeCls)}${isEnRoute ? ' is-en-route' : ''}">` +
          (isEnRoute ? '<span class="map-bus-pulse" aria-hidden="true"></span>' : '') +
          `<span class="map-bus-pill">${busSvg}<span>${escapeHtml(active.line)}</span></span>` +
          '</div>',
        iconSize: null,
        iconAnchor: [26, 15],
        popupAnchor: [0, -16],
      });

      const busMarker = L.marker([busPos.lat, busPos.lon], {
        icon: busIcon,
        zIndexOffset: 900,
      })
        .bindTooltip(escapeHtml(busTooltip), { direction: 'top', offset: [0, -14] })
        .bindPopup(() => buildBusPositionPopupHtml(active, computeEstimatedBusPosition(active) || busPos), { maxWidth: 300 })
        .addTo(group);

      busMarker._isBusPositionMarker = true;
      busMarker._busPosStatus = busPos.status;
      mapState.busMarker = busMarker;
      busMarker.on('click', (ev) => {
        L.DomEvent.stopPropagation(ev);
        mapState.ntLastStopClickMs = Date.now();
        const freshPos = computeEstimatedBusPosition(active) || busPos;
        busMarker.setPopupContent(buildBusPositionPopupHtml(active, freshPos));
        busMarker.openPopup();
      });

      if (openBusPopup && !fit) {
        markerToReopen = busMarker;
      }
    }

    if (markerToReopen && !fit) {
      markerToReopen.openPopup();
    }

    if (fit) {
      const bounds = routeLine.getBounds();
      if (bounds && bounds.isValid()) {
        window.requestAnimationFrame(() => {
          map.invalidateSize();
          map.fitBounds(bounds, { padding: [36, 36], maxZoom: 15, animate: getAnimateFlag() });
        });
      }
    }
  }

  async function showRouteForDeparture(req) {
    if (!req || !req.line) return;
    const seq = ++mapState.routeRequestSeq;

    mapState.activeRoute = {
      status: 'loading',
      line: req.line,
      category: req.category || '',
      direction: req.direction || '',
      stopName: req.stopName || '',
      effectiveMs: Number.isFinite(req.effectiveMs) ? req.effectiveMs : null,
      scheduledMs: Number.isFinite(req.scheduledMs) ? req.scheduledMs : null,
      delayMin: Number.isFinite(req.delayMin) ? req.delayMin : 0,
      stops: [],
      polyline: null,
      matchedStopIdx: -1,
      headsign: req.direction || '',
      source: '',
    };
    updateRouteBarUI();

    if (state.activeTab !== 'map') {
      switchTab('map', { fit: false });
    } else if (mapState.instance) {
      mapState.instance.closePopup();
    }

    await ensureLeafletLoaded();

    let resolved = await fetchRouteFromApi2JourneyDetail(req.journeyDetailRef, req);
    if (seq !== mapState.routeRequestSeq) return;

    if (!resolved) {
      const routesData = await loadStaticNtRoutes();
      if (seq !== mapState.routeRequestSeq) return;
      if (routesData) {
        resolved = findBestRouteVariant(routesData, req);
      }
    }

    if (!resolved) {
      const liveData = await fetchRouteFromPostpassLive(normalizeRouteLineKey(req.line));
      if (seq !== mapState.routeRequestSeq) return;
      if (liveData) {
        resolved = findBestRouteVariant(liveData, req);
      }
    }

    if (seq !== mapState.routeRequestSeq) return;

    if (!resolved) {
      mapState.activeRoute = {
        ...mapState.activeRoute,
        status: 'not_found',
      };
      renderActiveRouteOnMap({ fit: false });
      return;
    }

    mapState.activeRoute = {
      status: 'ready',
      line: req.line,
      category: req.category || '',
      direction: req.direction || '',
      headsign: resolved.headsign || req.direction || '',
      stopName: req.stopName || '',
      effectiveMs: Number.isFinite(req.effectiveMs) ? req.effectiveMs : null,
      scheduledMs: Number.isFinite(req.scheduledMs) ? req.scheduledMs : null,
      delayMin: Number.isFinite(req.delayMin) ? req.delayMin : 0,
      stops: resolved.stops || [],
      polyline: resolved.polyline,
      matchedStopIdx: Number.isInteger(resolved.matchedStopIdx) ? resolved.matchedStopIdx : -1,
      source: resolved.source || 'Rejseplanen GTFS',
    };

    window.requestAnimationFrame(() => {
      if (seq !== mapState.routeRequestSeq) return;
      if (ensureMapInitialized()) {
        mapState.instance.invalidateSize();
      }
      renderActiveRouteOnMap({ fit: true });
    });
  }

  function loadStaticNtStops() {
    if (mapState.ntStaticStatus === 'loaded') {
      return Promise.resolve(true);
    }
    if (mapState.ntStaticStatus === 'unavailable') {
      return Promise.resolve(false);
    }
    if (mapState.ntStaticPromise) {
      return mapState.ntStaticPromise;
    }

    mapState.ntStaticStatus = 'loading';
    mapState.ntStaticPromise = fetch(NT_STOPS_STATIC_URL, {
      priority: 'low',
      signal: AbortSignal.timeout(15_000),
    })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((data) => {
        const list = data && Array.isArray(data.stops) ? data.stops : [];
        if (list.length === 0) {
          throw new Error('Tom stoppestedsliste');
        }
        for (const row of list) {
          if (!Array.isArray(row) || row.length < 4) continue;
          const id = String(row[0]);
          const lat = Number(row[1]);
          const lon = Number(row[2]);
          const name = String(row[3] || 'Busstoppested');
          const routes = row[4] ? String(row[4]) : '';
          if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
          mapState.ntOsmStops.set(id, { id, name, lat, lon, routes });
        }
        mapState.ntStaticStatus = 'loaded';
        if (state.activeTab === 'map' && isNtAreaMode()) {
          renderNtAreaMap({ fit: false, skipFetch: true });
        }
        return true;
      })
      .catch(() => {
        mapState.ntStaticStatus = 'unavailable';
        if (state.activeTab === 'map' && isNtAreaMode()) {
          renderNtAreaMap({ fit: false, skipFetch: false });
        }
        return false;
      })
      .finally(() => {
        mapState.ntStaticPromise = null;
      });

    return mapState.ntStaticPromise;
  }

  async function fetchOverpassStopsForBounds(bounds) {
    if (mapState.ntStaticStatus === 'loaded') return;

    const s = Math.max(NT_BOUNDS[0][0], bounds.getSouth() - 0.002);
    const w = Math.max(NT_BOUNDS[0][1], bounds.getWest() - 0.003);
    const n = Math.min(NT_BOUNDS[1][0], bounds.getNorth() + 0.002);
    const e = Math.min(NT_BOUNDS[1][1], bounds.getEast() + 0.003);
    if (s >= n || w >= e) return;

    const bboxKey = `${s.toFixed(2)},${w.toFixed(2)},${n.toFixed(2)},${e.toFixed(2)}`;
    if (mapState.ntFetchedKeys.has(bboxKey)) return;

    if (mapState.ntFetchAbort) {
      mapState.ntFetchAbort.abort();
    }
    const controller = new AbortController();
    mapState.ntFetchAbort = controller;
    mapState.ntIsFetching = true;
    setNtMapStatus('Henter busstoppesteder i området…');

    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);

    let fetchedStops = null;
    try {
      const sql = `SELECT osm_id, COALESCE(tags->>'name', tags->>'description', 'Busstoppested') AS name, COALESCE(tags->>'route_ref', tags->>'bus_lines', '') AS route_ref, ST_Y(geom) AS lat, ST_X(geom) AS lon FROM postpass_point WHERE geom && ST_MakeEnvelope(${w.toFixed(5)}, ${s.toFixed(5)}, ${e.toFixed(5)}, ${n.toFixed(5)}, 4326) AND (tags @> '{"highway":"bus_stop"}'::jsonb OR tags @> '{"public_transport":"platform","bus":"yes"}'::jsonb)`;
      const postpassUrl = `https://postpass.geofabrik.de/api/interpreter?options%5Bgeojson%5D=false&data=${encodeURIComponent(sql)}`;
      const ppRes = await fetch(postpassUrl, { method: 'GET', signal });
      if (ppRes.ok) {
        const ppData = await ppRes.json();
        if (ppData && Array.isArray(ppData.result)) {
          fetchedStops = ppData.result
            .filter((row) => row && Number.isFinite(Number(row.lat)) && Number.isFinite(Number(row.lon)))
            .map((row) => ({
              id: `osm-${row.osm_id}`,
              name: String(row.name || 'Busstoppested'),
              lat: Number(row.lat),
              lon: Number(row.lon),
              routes: String(row.route_ref || '').replace(/;/g, ', '),
            }));
        }
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }

    if (!fetchedStops) {
      const query = `[out:json][timeout:15];(node["highway"="bus_stop"](${s.toFixed(5)},${w.toFixed(5)},${n.toFixed(5)},${e.toFixed(5)});node["public_transport"="platform"]["bus"="yes"](${s.toFixed(5)},${w.toFixed(5)},${n.toFixed(5)},${e.toFixed(5)}););out body;`;
      for (const endpoint of OVERPASS_ENDPOINTS) {
        try {
          const res = await fetch(`${endpoint}?data=${encodeURIComponent(query)}`, {
            method: 'GET',
            signal,
          });
          if (!res.ok) continue;
          const data = await res.json();
          if (data && Array.isArray(data.elements)) {
            fetchedStops = data.elements
              .filter((el) => el && Number.isFinite(el.lat) && Number.isFinite(el.lon))
              .map((el) => {
                const tags = el.tags || {};
                return {
                  id: `osm-${el.id}`,
                  name: tags.name || tags.description || 'Busstoppested',
                  lat: el.lat,
                  lon: el.lon,
                  routes: String(tags.route_ref || tags.bus_lines || '').replace(/;/g, ', '),
                };
              });
            break;
          }
        } catch (err) {
          if (err && err.name === 'AbortError') return;
        }
      }
    }

    mapState.ntIsFetching = false;
    if (!fetchedStops) {
      setNtMapStatus('Kunne ikke hente stoppesteder lige nu — tryk på kortet for at søge direkte');
      return;
    }

    mapState.ntFetchedKeys.add(bboxKey);
    for (const stop of fetchedStops) {
      mapState.ntOsmStops.set(stop.id, stop);
    }

    if (state.activeTab === 'map' && isNtAreaMode()) {
      renderNtAreaMap({ fit: false, skipFetch: true });
    }
  }

  function scheduleNtStopsFetch(bounds) {
    if (mapState.ntStaticStatus === 'loaded') return;
    if (mapState.ntFetchTimer) {
      clearTimeout(mapState.ntFetchTimer);
    }
    mapState.ntFetchTimer = setTimeout(() => {
      fetchOverpassStopsForBounds(bounds);
    }, 350);
  }

  function renderNtAreaMap({ fit = false, skipFetch = false } = {}) {
    const L = window.L;
    const map = mapState.instance;
    if (!L || !map) return;

    if (mapState.ntStaticStatus === 'idle') {
      loadStaticNtStops();
    }

    if (fit || (!mapState.ntHasFittedOverview && !mapState.activeRoute)) {
      mapState.ntHasFittedOverview = true;
      map.fitBounds(NT_BOUNDS, { padding: [18, 18], animate: getAnimateFlag() });
    }

    const zoom = map.getZoom();
    const bounds = map.getBounds();

    let openId = mapState.ntSelectedStop ? mapState.ntSelectedStop.id : null;
    if (!openId) {
      for (const [stopId, m] of mapState.stopMarkers.entries()) {
        if (m.isPopupOpen()) {
          openId = stopId;
          break;
        }
      }
    }

    mapState.overlayGroup.clearLayers();
    mapState.stopMarkers.clear();
    mapState.stopById.clear();

    const isDark = isDarkTheme();
    const outlineColor = isDark ? '#f5b700' : '#0b6bcb';
    L.rectangle(NT_BOUNDS, {
      color: outlineColor,
      weight: 1.5,
      dashArray: '8 8',
      fill: false,
      opacity: 0.45,
      interactive: false,
    }).addTo(mapState.overlayGroup);

    if (state.coords && Number.isFinite(state.coords.lat) && Number.isFinite(state.coords.lon)) {
      const userIcon = L.divIcon({
        className: '',
        html: '<div class="map-user-pin"></div>',
        iconSize: [18, 18],
        iconAnchor: [9, 9],
      });
      L.marker([state.coords.lat, state.coords.lon], {
        icon: userIcon,
        zIndexOffset: 450,
        alt: state.coords.label || 'Valgt position',
        title: state.coords.label || 'Valgt position',
      })
        .bindTooltip(escapeHtml(state.coords.label || 'Valgt position'), { direction: 'top', offset: [0, -10] })
        .addTo(mapState.overlayGroup);
    }

    if (dom.mapTip) {
      dom.mapTip.textContent =
        zoom < NT_DETAIL_MIN_ZOOM
          ? 'Tryk på en by eller zoom ind for at vise alle busstoppesteder i området'
          : 'Tryk på et stoppested for at hente afgange · Panorér frit i hele Nordjylland';
    }

    if (zoom < NT_DETAIL_MIN_ZOOM) {
      setNtMapStatus('Hele NT-området · Zoom ind eller tryk på en by for alle stoppesteder');
      if (dom.mapHint) {
        dom.mapHint.textContent = `Hele NT-området · ${NT_HUBS.length} knudepunkter`;
      }

      for (const hub of NT_HUBS) {
        const hubIcon = L.divIcon({
          className: '',
          html: `<div class="map-hub-pin">${escapeHtml(hub.name)}</div>`,
          iconSize: null,
          iconAnchor: [40, 14],
        });
        const marker = L.marker([hub.lat, hub.lon], {
          icon: hubIcon,
          title: hub.name,
          alt: hub.name,
          keyboard: true,
        }).addTo(mapState.overlayGroup);

        marker.on('click', (ev) => {
          L.DomEvent.stopPropagation(ev);
          mapState.ntLastStopClickMs = Date.now();
          mapState.ntSelectedStop = { id: hub.id, name: hub.name, lat: hub.lat, lon: hub.lon, routes: '' };
          map.setView([hub.lat, hub.lon], 14, { animate: getAnimateFlag() });
          state.demoAnchorMs = Date.now();
          setPosition({
            lat: hub.lat,
            lon: hub.lon,
            label: hub.name,
            isGps: false,
          });
        });
      }
      return;
    }

    const visibleStops = [];
    for (const stop of mapState.ntOsmStops.values()) {
      if (bounds.contains([stop.lat, stop.lon])) {
        visibleStops.push(stop);
      }
    }

    if (
      mapState.ntSelectedStop &&
      !mapState.ntOsmStops.has(mapState.ntSelectedStop.id) &&
      bounds.contains([mapState.ntSelectedStop.lat, mapState.ntSelectedStop.lon])
    ) {
      visibleStops.push(mapState.ntSelectedStop);
    }

    const filteredDeps = getFilteredSortedDepartures();
    const normalRadius = zoom >= 15 ? 7.5 : zoom >= 13 ? 6 : 5;
    const stopFill = isDark ? '#f5b700' : '#f59e0b';
    const selectedFill = isDark ? '#38bdf8' : '#0b6bcb';

    for (const stop of visibleStops) {
      const isSelected = Boolean(mapState.ntSelectedStop && mapState.ntSelectedStop.id === stop.id);
      const popupHtml = isSelected
        ? buildStopPopupHtml(stop, filteredDeps, {
            showOpenBoardBtn: true,
            isLoading: state.isLoading,
            routesText: stop.routes || '',
          })
        : buildStopPopupHtml(stop, [], {
            showOpenBoardBtn: false,
            isLoading: true,
            routesText: stop.routes || '',
          });

      const marker = L.circleMarker([stop.lat, stop.lon], {
        renderer: mapState.canvasRenderer,
        radius: isSelected ? 9.5 : normalRadius,
        color: '#ffffff',
        weight: isSelected ? 3 : 2,
        fillColor: isSelected ? selectedFill : stopFill,
        fillOpacity: isSelected ? 1 : 0.94,
      })
        .bindTooltip(
          stop.routes ? `${escapeHtml(stop.name)} (${escapeHtml(stop.routes)})` : escapeHtml(stop.name),
          { direction: 'top', offset: [0, -8] }
        )
        .bindPopup(popupHtml, { maxWidth: 300 })
        .addTo(mapState.overlayGroup);

      if (isSelected) {
        marker.bringToFront();
      }

      marker.on('click', (ev) => {
        L.DomEvent.stopPropagation(ev);
        mapState.ntLastStopClickMs = Date.now();
        mapState.ntSelectedStop = stop;
        marker.setPopupContent(
          buildStopPopupHtml(stop, [], {
            showOpenBoardBtn: true,
            isLoading: true,
            routesText: stop.routes || '',
          })
        );
        marker.openPopup();
        state.demoAnchorMs = Date.now();
        setPosition({
          lat: stop.lat,
          lon: stop.lon,
          label: stop.name,
          isGps: false,
        });
      });

      mapState.stopMarkers.set(stop.id, marker);
      mapState.stopById.set(stop.id, stop);
    }

    if (dom.mapHint) {
      const stopWord = visibleStops.length === 1 ? 'stoppested' : 'stoppesteder';
      dom.mapHint.textContent = `Hele NT-området · ${visibleStops.length} ${stopWord} i udsnit`;
    }

    if (mapState.ntStaticStatus === 'loading') {
      setNtMapStatus('Henter alle busstoppesteder i NT-området…');
    } else if (!mapState.ntIsFetching) {
      setNtMapStatus(
        visibleStops.length > 0
          ? `${visibleStops.length} busstoppesteder i kortudsnittet — tryk på et stop for afgange`
          : 'Ingen busstoppesteder i dette udsnit — panorér eller zoom ud'
      );
    }

    if (openId && mapState.stopMarkers.has(openId)) {
      mapState.stopMarkers.get(openId).openPopup();
    }

    if (!skipFetch && mapState.ntStaticStatus === 'unavailable') {
      scheduleNtStopsFetch(bounds);
    }
  }

  function renderFallbackMap(openStopId = null) {
    if (!dom.stopsMap) return;
    const isNt = isNtAreaMode();
    const activeRadius = getEffectiveRadius();
    const isDark = isDarkTheme();
    const ringColor = isDark ? '#f5b700' : '#0b6bcb';

    dom.stopsMap.replaceChildren();

    if (mapState.activeRoute && mapState.activeRoute.status === 'ready') {
      setNtMapStatus('');
      const active = mapState.activeRoute;
      const wrap = document.createElement('div');
      wrap.className = 'fallback-route-wrap';

      const title = document.createElement('p');
      title.className = 'fallback-nt-title';
      title.textContent = `Linje ${active.line}${active.headsign ? ` mod ${active.headsign}` : ''} (${active.stops.length} stoppesteder):`;

      const ol = document.createElement('ol');
      ol.className = 'fallback-route-stops';
      active.stops.forEach((s, i) => {
        const li = document.createElement('li');
        li.className = 'fallback-route-stop' + (i === active.matchedStopIdx ? ' is-current' : '');
        const timing = computeRouteStopTiming(active, s);
        const clockTxt = timing && Number.isFinite(timing.estMs) ? ` — kl. ${formatHHMM(new Date(timing.estMs))}` : '';
        li.textContent = `${s.name}${clockTxt}`;
        ol.append(li);
      });

      wrap.append(title, ol);
      dom.stopsMap.replaceChildren(wrap);
      return;
    }

    if (isNt) {
      setNtMapStatus('');
      if (dom.mapHint) {
        dom.mapHint.textContent = `Hele NT-området · ${NT_HUBS.length} knudepunkter`;
      }
      const wrap = document.createElement('div');
      wrap.className = 'fallback-nt-wrap';

      const title = document.createElement('p');
      title.className = 'fallback-nt-title';
      title.textContent = 'Hele NT-området — vælg en by eller terminal for at se afgange:';

      const grid = document.createElement('div');
      grid.className = 'fallback-nt-grid';

      for (const hub of NT_HUBS) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'fallback-nt-btn';
        btn.textContent = hub.name;
        btn.addEventListener('click', () => {
          mapState.ntSelectedStop = hub;
          state.demoAnchorMs = Date.now();
          setPosition({
            lat: hub.lat,
            lon: hub.lon,
            label: hub.name,
            isGps: false,
          });
          switchTab('departures');
        });
        grid.append(btn);
      }

      wrap.append(title, grid);
      dom.stopsMap.replaceChildren(wrap);
      return;
    }

    setNtMapStatus('');
    const wrap = document.createElement('div');
    wrap.className = 'fallback-map';

    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('class', 'fallback-map-svg');
    svg.setAttribute('viewBox', '0 0 400 400');
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = `
      <circle cx="200" cy="200" r="150" fill="${ringColor}" fill-opacity="0.08" stroke="${ringColor}" stroke-width="2" stroke-dasharray="6 6" />
      <circle cx="200" cy="200" r="75" fill="none" stroke="${ringColor}" stroke-opacity="0.35" stroke-width="1" stroke-dasharray="3 4" />
      <line x1="200" y1="36" x2="200" y2="364" stroke="${ringColor}" stroke-opacity="0.2" stroke-width="1" />
      <line x1="36" y1="200" x2="364" y2="200" stroke="${ringColor}" stroke-opacity="0.2" stroke-width="1" />
      <text x="200" y="28" text-anchor="middle" font-size="12" font-weight="700" fill="currentColor" opacity="0.65">N</text>
      <text x="200" y="382" text-anchor="middle" font-size="12" font-weight="700" fill="currentColor" opacity="0.65">S</text>
      <text x="378" y="204" text-anchor="middle" font-size="12" font-weight="700" fill="currentColor" opacity="0.65">Ø</text>
      <text x="22" y="204" text-anchor="middle" font-size="12" font-weight="700" fill="currentColor" opacity="0.65">V</text>
    `;
    wrap.append(svg);

    const note = document.createElement('div');
    note.className = 'fallback-map-note';
    note.textContent = `Nærkort · Radius ${activeRadius} m`;
    wrap.append(note);

    const userDot = document.createElement('div');
    userDot.className = 'fallback-user-dot map-user-pin';
    userDot.setAttribute('aria-hidden', 'true');
    wrap.append(userDot);

    if (!state.coords) {
      dom.stopsMap.replaceChildren(wrap);
      return;
    }

    const { lat, lon } = state.coords;
    const filteredDeps = getFilteredSortedDepartures();
    const metersPerDegLat = 111111;
    const metersPerDegLon = 111111 * Math.cos((lat * Math.PI) / 180);
    const spanMeters = Math.max(activeRadius * 1.35, 30);

    let popupEl = null;
    const openStopPopup = (stop, stopDeps) => {
      if (popupEl) popupEl.remove();
      popupEl = document.createElement('div');
      popupEl.className = 'fallback-popup';
      popupEl.innerHTML = `<button type="button" class="fallback-popup-close" aria-label="Luk">&times;</button>${buildStopPopupHtml(stop, stopDeps)}`;
      popupEl.addEventListener('click', (ev) => ev.stopPropagation());
      popupEl.querySelector('.fallback-popup-close').addEventListener('click', () => {
        popupEl.remove();
        popupEl = null;
        mapState.selectedFallbackStopId = null;
      });
      mapState.selectedFallbackStopId = stop.id;
      wrap.append(popupEl);
    };

    for (const stop of state.stops) {
      if (!Number.isFinite(stop.lat) || !Number.isFinite(stop.lon)) continue;
      const dxMeters = (stop.lon - lon) * metersPerDegLon;
      const dyMeters = (stop.lat - lat) * metersPerDegLat;
      const pctX = Math.max(8, Math.min(92, 50 + (dxMeters / spanMeters) * 42));
      const pctY = Math.max(10, Math.min(90, 50 - (dyMeters / spanMeters) * 42));

      const stopDeps = getDeparturesForStop(stop, filteredDeps);
      const pinText = stopDeps.length > 0 ? String(stopDeps.length) : '•';
      const pinCls = stopDeps.length > 0 ? 'map-stop-pin' : 'map-stop-pin has-no-deps';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fallback-stop-btn';
      btn.style.left = `${pctX}%`;
      btn.style.top = `${pctY}%`;
      btn.setAttribute('aria-label', `${stop.name} (${stop.dist} m) — ${stopDeps.length} afgange`);
      const pinDiv = document.createElement('span');
      pinDiv.className = pinCls;
      pinDiv.textContent = pinText;
      btn.append(pinDiv);
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openStopPopup(stop, stopDeps);
      });
      wrap.append(btn);

      if ((openStopId || mapState.selectedFallbackStopId) === stop.id) {
        openStopPopup(stop, stopDeps);
      }
    }

    wrap.addEventListener('click', (ev) => {
      const rect = wrap.getBoundingClientRect();
      const relX = (ev.clientX - rect.left) / rect.width - 0.5;
      const relY = 0.5 - (ev.clientY - rect.top) / rect.height;
      const newLat = lat + (relY * 2 * spanMeters) / metersPerDegLat;
      const newLon = lon + (relX * 2 * spanMeters) / metersPerDegLon;
      mapState.selectedFallbackStopId = null;
      state.demoAnchorMs = Date.now();
      setPosition({
        lat: newLat,
        lon: newLon,
        label: 'Valgt punkt på kort',
        isGps: false,
      });
    });

    dom.stopsMap.replaceChildren(wrap);
  }

  async function renderMap({ fit = false, openStopId = null } = {}) {
    const isNt = isNtAreaMode();
    const count = state.stops.length;
    const activeRadius = getEffectiveRadius();
    if (dom.mapHint && !isNt) {
      const stopWord = count === 1 ? 'stoppested' : 'stoppesteder';
      dom.mapHint.textContent = `Inden for ${activeRadius} m · ${count} ${stopWord}`;
    }

    if (state.activeTab !== 'map') return;

    await ensureLeafletLoaded();
    if (state.activeTab !== 'map') return;

    if (!ensureMapInitialized()) {
      renderFallbackMap(openStopId);
      return;
    }

    mapState.instance.invalidateSize();

    if (isNt) {
      renderNtAreaMap({ fit });
      renderActiveRouteOnMap({ fit: false });
      return;
    }

    setNtMapStatus('');
    if (dom.mapTip) {
      dom.mapTip.textContent = 'Tryk på et stoppested for afgange · Tryk på et linjenummer for at se hele ruten';
    }

    const L = window.L;
    const map = mapState.instance;

    let preservedStopId = openStopId;
    if (!preservedStopId) {
      for (const [stopId, existingMarker] of mapState.stopMarkers.entries()) {
        if (existingMarker.isPopupOpen()) {
          preservedStopId = stopId;
          break;
        }
      }
    }

    mapState.overlayGroup.clearLayers();
    mapState.stopMarkers.clear();
    mapState.stopById.clear();

    if (!state.coords) return;

    const { lat, lon, label } = state.coords;
    const isDark = isDarkTheme();
    const circleColor = isDark ? '#f5b700' : '#0b6bcb';

    const radiusCircle = L.circle([lat, lon], {
      radius: activeRadius,
      color: circleColor,
      weight: 2,
      dashArray: '6 6',
      fillColor: circleColor,
      fillOpacity: 0.1,
      interactive: false,
    }).addTo(mapState.overlayGroup);

    const userIcon = L.divIcon({
      className: '',
      html: '<div class="map-user-pin"></div>',
      iconSize: [18, 18],
      iconAnchor: [9, 9],
    });
    L.marker([lat, lon], {
      icon: userIcon,
      zIndexOffset: 500,
      alt: label || 'Søgepunkt',
      title: label || 'Søgepunkt',
    })
      .bindTooltip(escapeHtml(label || 'Søgepunkt'), { direction: 'top', offset: [0, -10] })
      .addTo(mapState.overlayGroup);

    const filteredDeps = getFilteredSortedDepartures();
    for (const stop of state.stops) {
      if (!Number.isFinite(stop.lat) || !Number.isFinite(stop.lon)) continue;
      const stopDeps = getDeparturesForStop(stop, filteredDeps);
      const pinText = stopDeps.length > 0 ? String(stopDeps.length) : '•';
      const pinCls = stopDeps.length > 0 ? 'map-stop-pin' : 'map-stop-pin has-no-deps';

      const stopIcon = L.divIcon({
        className: '',
        html: `<div class="${pinCls}">${escapeHtml(pinText)}</div>`,
        iconSize: [32, 32],
        iconAnchor: [16, 16],
        popupAnchor: [0, -16],
      });

      const marker = L.marker([stop.lat, stop.lon], {
        icon: stopIcon,
        title: `${stop.name} (${stop.dist} m)`,
        alt: `${stop.name} (${stop.dist} m)`,
        keyboard: true,
      })
        .bindPopup(buildStopPopupHtml(stop, stopDeps, { showOpenBoardBtn: true }), { maxWidth: 300 })
        .addTo(mapState.overlayGroup);

      mapState.stopMarkers.set(stop.id, marker);
      mapState.stopById.set(stop.id, stop);
    }

    const fitKey = `${lat.toFixed(5)},${lon.toFixed(5)},${activeRadius}`;
    if (fit || (mapState.lastFitKey !== fitKey && !mapState.activeRoute)) {
      mapState.lastFitKey = fitKey;
      const bounds = radiusCircle.getBounds();
      for (const stop of state.stops) {
        if (Number.isFinite(stop.lat) && Number.isFinite(stop.lon)) {
          bounds.extend([stop.lat, stop.lon]);
        }
      }
      map.fitBounds(bounds, { padding: [36, 36], maxZoom: 18, animate: getAnimateFlag() });
    }

    if (preservedStopId && mapState.stopMarkers.has(preservedStopId)) {
      const targetMarker = mapState.stopMarkers.get(preservedStopId);
      if (openStopId) {
        map.panTo(targetMarker.getLatLng(), { animate: getAnimateFlag() });
      }
      targetMarker.openPopup();
    }

    renderActiveRouteOnMap({ fit: false });
  }

  // Lightweight 10-second tick updater: refreshes only open popups without clearLayers()
  function refreshCountdownInOpenPopup() {
    if (state.activeTab !== 'map') return;
    if (!mapState.instance) {
      if (mapState.selectedFallbackStopId || (mapState.activeRoute && mapState.activeRoute.status === 'ready')) {
        renderFallbackMap();
      }
      return;
    }

    const filteredDeps = getFilteredSortedDepartures();
    const isNt = isNtAreaMode();

    for (const [stopId, marker] of mapState.stopMarkers.entries()) {
      if (marker.isPopupOpen && marker.isPopupOpen()) {
        const stop = mapState.stopById.get(stopId);
        if (!stop) break;
        const deps = isNt ? filteredDeps : getDeparturesForStop(stop, filteredDeps);
        marker.setPopupContent(
          buildStopPopupHtml(stop, deps, {
            showOpenBoardBtn: true,
            isLoading: state.isLoading,
            routesText: stop.routes || '',
          })
        );
        break;
      }
    }

    if (mapState.routeGroup && mapState.activeRoute && mapState.activeRoute.status === 'ready') {
      const active = mapState.activeRoute;
      mapState.routeGroup.eachLayer((layer) => {
        if (typeof layer._routeStopIdx === 'number' && layer.isPopupOpen && layer.isPopupOpen()) {
          layer.setPopupContent(
            buildRouteStopPopupHtml(active, layer._routeStopData, layer._routeStopIdx)
          );
        }
      });

      const freshPos = computeEstimatedBusPosition(active);
      if (freshPos && Number.isFinite(freshPos.lat) && Number.isFinite(freshPos.lon)) {
        if (mapState.busMarker && mapState.routeGroup.hasLayer(mapState.busMarker)) {
          const prevStatus = mapState.busMarker._busPosStatus;
          if (prevStatus && prevStatus !== freshPos.status) {
            renderActiveRouteOnMap({ fit: false });
          } else {
            mapState.busMarker._busPosStatus = freshPos.status;
            mapState.busMarker.setLatLng([freshPos.lat, freshPos.lon]);
            if (typeof mapState.busMarker.setTooltipContent === 'function') {
              mapState.busMarker.setTooltipContent(escapeHtml(formatBusTooltipText(active, freshPos)));
            }
            if (mapState.busMarker.isPopupOpen && mapState.busMarker.isPopupOpen()) {
              mapState.busMarker.setPopupContent(buildBusPositionPopupHtml(active, freshPos));
            }
            updateRouteBarUI();
          }
        } else {
          renderActiveRouteOnMap({ fit: false });
        }
      } else if (mapState.busMarker) {
        renderActiveRouteOnMap({ fit: false });
      }
    }
  }

  // Delegate clicks inside map popups
  if (dom.stopsMap) {
    dom.stopsMap.addEventListener('click', (ev) => {
      const routeBtn = ev.target && ev.target.closest ? ev.target.closest('[data-route-line]') : null;
      if (routeBtn) {
        ev.stopPropagation();
        mapState.ntLastStopClickMs = Date.now();
        const latVal = Number(routeBtn.getAttribute('data-route-lat'));
        const lonVal = Number(routeBtn.getAttribute('data-route-lon'));
        const effRaw = routeBtn.getAttribute('data-route-effms');
        const schedRaw = routeBtn.getAttribute('data-route-schedms');
        const delayVal = Number(routeBtn.getAttribute('data-route-delay'));
        const effMs = effRaw ? Number(effRaw) : NaN;
        const schedMs = schedRaw ? Number(schedRaw) : NaN;
        showRouteForDeparture({
          line: routeBtn.getAttribute('data-route-line') || '',
          category: routeBtn.getAttribute('data-route-category') || '',
          direction: routeBtn.getAttribute('data-route-dir') || '',
          stopName: routeBtn.getAttribute('data-route-stop') || '',
          stopLat: Number.isFinite(latVal) ? latVal : (state.coords ? state.coords.lat : NaN),
          stopLon: Number.isFinite(lonVal) ? lonVal : (state.coords ? state.coords.lon : NaN),
          journeyDetailRef: routeBtn.getAttribute('data-route-jdref') || '',
          effectiveMs: Number.isFinite(effMs) ? effMs : null,
          scheduledMs: Number.isFinite(schedMs) ? schedMs : null,
          delayMin: Number.isFinite(delayVal) ? delayVal : 0,
        });
        return;
      }
      const searchStopBtn = ev.target && ev.target.closest ? ev.target.closest('[data-search-stop-lat]') : null;
      if (searchStopBtn) {
        ev.stopPropagation();
        mapState.ntLastStopClickMs = Date.now();
        const latVal = Number(searchStopBtn.getAttribute('data-search-stop-lat'));
        const lonVal = Number(searchStopBtn.getAttribute('data-search-stop-lon'));
        const stopName = searchStopBtn.getAttribute('data-search-stop-name') || 'Valgt stoppested';
        if (Number.isFinite(latVal) && Number.isFinite(lonVal)) {
          if (mapState.instance) {
            mapState.instance.closePopup();
          }
          state.demoAnchorMs = Date.now();
          setPosition({
            lat: latVal,
            lon: lonVal,
            label: stopName,
            isGps: false,
          });
        }
        return;
      }
      const target = ev.target && ev.target.closest ? ev.target.closest('[data-open-departures]') : null;
      if (target) {
        ev.stopPropagation();
        switchTab('departures');
      }
    });
  }

  window.addEventListener('resize', scheduleInvalidateSize);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', scheduleInvalidateSize);
  }

  return {
    renderMap,
    refreshCountdownInOpenPopup,
    showRouteForDeparture,
    clearActiveRoute,
    syncActiveRouteRealtime,
    invalidateSize: scheduleInvalidateSize,
    recenter() {
      if (isNtAreaMode()) {
        mapState.ntHasFittedOverview = false;
      }
      renderMap({ fit: true });
    },
    fitActiveRoute() {
      renderActiveRouteOnMap({ fit: true });
    },
    onThemeChange() {
      if (state.activeTab === 'map') {
        renderMap({ fit: false });
      }
    },
    onRadiusChanged({ resetOverview = false } = {}) {
      if (resetOverview) {
        mapState.ntHasFittedOverview = false;
      }
      mapState.ntSelectedStop = null;
    },
    hasActiveRoute() {
      return Boolean(mapState.activeRoute);
    },
    getNtSelectedStop() {
      return mapState.ntSelectedStop;
    },
  };
}

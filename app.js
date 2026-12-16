(() => {
  'use strict';

  const DEFAULT_RADIUS_METERS = 50;
  const DEFAULT_MINUTES_AHEAD = 20;
  const MAX_STOPS_FOR_BOARDS = 20;
  const ALLOWED_RADII = [25, 50, 100, 150, 250, 500, 1000];
  const ALLOWED_DURATIONS = [10, 15, 20, 30, 45, 60, 90, 120];
  const REJSEPLAN_GATE_URL = 'https://www.rejseplan.dk/gate';
  // HAFAS product bitmask: 32 (Bus / Bybus) + 64 (X-bus / Ekspresbus / S-bus) + 128 (Natbus)
  const BUS_PRODUCTS_BITMASK = 224;
  const BUS_PRODUCT_CLASSES = new Set([32, 64, 128]);
  // API 2.0 bus bitmask adds 256 (Flexbus / Telebus) + 59 min delay lookback + 200 m search buffer
  const API2_BUS_PRODUCTS_BITMASK = 480;
  const API2_BUS_PRODUCT_CLASSES = new Set([32, 64, 128, 256]);
  const DELAY_LOOKBACK_MINUTES = 59;
  const API2_STOP_SEARCH_BUFFER_METERS = 200;
  const DEPARTURE_GRACE_MS = 90_000;
  const TICK_INTERVAL_MS = 10_000;
  const AUTO_REFRESH_MS = 60_000;

  const STORAGE_KEYS = {
    theme: 'afgange_theme',
    apiKey: 'afgange_rejseplanen_key',
    source: 'afgange_data_source',
    radius: 'afgange_radius_meters',
    duration: 'afgange_duration_minutes',
    sort: 'afgange_sort_mode',
  };

  function readSavedNumber(key, allowed, fallback) {
    const val = Number(localStorage.getItem(key));
    return allowed.includes(val) ? val : fallback;
  }

  function readSavedSort() {
    const val = localStorage.getItem(STORAGE_KEYS.sort);
    return val === 'platform' ? 'platform' : 'time';
  }

  // Preset areas on Aalborg Busterminal (centroids covering all bays within 50 m)
  const PRESET_AREAS = {
    'aalborg-a': {
      id: 'aalborg-a',
      label: 'Aalborg Busterminal — Perron afsnit A',
      lat: 57.04320,
      lon: 9.91837,
      radius: 50,
    },
    'aalborg-b': {
      id: 'aalborg-b',
      label: 'Aalborg Busterminal — Perron afsnit B',
      lat: 57.04209,
      lon: 9.91786,
      radius: 50,
    },
    'aalborg-c': {
      id: 'aalborg-c',
      label: 'Aalborg Busterminal — Perron afsnit C',
      lat: 57.04139,
      lon: 9.91883,
      radius: 50,
    },
  };

  // Application State
  const state = {
    source: localStorage.getItem(STORAGE_KEYS.source) || 'live',
    apiKey: localStorage.getItem(STORAGE_KEYS.apiKey) || '',
    radius: readSavedNumber(STORAGE_KEYS.radius, ALLOWED_RADII, DEFAULT_RADIUS_METERS),
    duration: readSavedNumber(STORAGE_KEYS.duration, ALLOWED_DURATIONS, DEFAULT_MINUTES_AHEAD),
    sort: readSavedSort(),
    hasServerProxy: false,
    hasServerKey: false,
    activePresetId: null,
    coords: null, // { lat, lon, accuracy, label, isGps }
    stops: [],
    departures: [],
    lastFetchedAt: null,
    isLoading: false,
    demoAnchorMs: Date.now(),
  };

  // DOM References
  const dom = {
    headerClock: document.getElementById('header-clock'),
    btnModeIndicator: document.getElementById('btn-mode-indicator'),
    modeLabel: document.getElementById('mode-label'),
    btnThemeToggle: document.getElementById('btn-theme-toggle'),
    btnSettingsToggle: document.getElementById('btn-settings-toggle'),
    btnSettingsClose: document.getElementById('btn-settings-close'),
    settingsPanel: document.getElementById('settings-panel'),
    locationName: document.getElementById('location-name'),
    coordsDisplay: document.getElementById('coords-display'),
    gpsAccuracy: document.getElementById('gps-accuracy'),
    btnLocate: document.getElementById('btn-locate'),
    btnRefresh: document.getElementById('btn-refresh'),
    selectRadius: document.getElementById('select-radius'),
    selectDuration: document.getElementById('select-duration'),
    selectSort: document.getElementById('select-sort'),
    lastUpdated: document.getElementById('last-updated'),
    boardHint: document.getElementById('board-hint'),
    stopsHeading: document.getElementById('stops-heading'),
    footerSummary: document.getElementById('footer-summary'),
    sourceDemo: document.getElementById('source-demo'),
    sourceLive: document.getElementById('source-live'),
    sourceApi2: document.getElementById('source-api2'),
    apiKeyBox: document.getElementById('api-key-box'),
    inputApiKey: document.getElementById('input-api-key'),
    btnSaveKey: document.getElementById('btn-save-key'),
    manualCoordsForm: document.getElementById('manual-coords-form'),
    inputLat: document.getElementById('input-lat'),
    inputLon: document.getElementById('input-lon'),
    noticeBanner: document.getElementById('notice-banner'),
    departureCount: document.getElementById('departure-count'),
    departuresList: document.getElementById('departures-list'),
    emptyState: document.getElementById('empty-state'),
    emptyTitle: document.getElementById('empty-title'),
    emptyDescription: document.getElementById('empty-description'),
    btnOpenPresets: document.getElementById('btn-open-presets'),
    stopsCountLabel: document.getElementById('stops-count-label'),
    stopsList: document.getElementById('stops-list'),
    presetButtons: Array.from(document.querySelectorAll('[data-preset-id]')),
  };

  // =========================================================================
  // Math & Time Helpers
  // =========================================================================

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

  function formatClock(date) {
    return date.toLocaleTimeString('da-DK', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  }

  function formatHHMM(date) {
    return date.toLocaleTimeString('da-DK', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  }

  function getCopenhagenOffsetMs(utcMs) {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Copenhagen',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(new Date(utcMs));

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

    if ([year, month, day, dayOffset, hour, minute, second].some((n) => !Number.isFinite(n))) {
      return null;
    }

    const utcGuessMs = Date.UTC(year, month - 1, day + dayOffset, hour, minute, second);
    const firstOffset = getCopenhagenOffsetMs(utcGuessMs);
    const adjustedMs = utcGuessMs - firstOffset;
    const secondOffset = getCopenhagenOffsetMs(adjustedMs);
    return utcGuessMs - secondOffset;
  }

  function parseApi2DateTimeMs(dateStr, timeStr) {
    if (!dateStr || !timeStr) return null;
    const dateParts = String(dateStr).split('-').map(Number);
    const timeParts = String(timeStr).split(':').map(Number);
    if (dateParts.length !== 3 || timeParts.length < 2) return null;
    const [year, month, day] = dateParts;
    const [hour, minute, second = 0] = timeParts;
    if ([year, month, day, hour, minute, second].some((n) => !Number.isFinite(n))) {
      return null;
    }
    const utcGuessMs = Date.UTC(year, month - 1, day, hour, minute, second);
    const firstOffset = getCopenhagenOffsetMs(utcGuessMs);
    const adjustedMs = utcGuessMs - firstOffset;
    const secondOffset = getCopenhagenOffsetMs(adjustedMs);
    return utcGuessMs - secondOffset;
  }

  function formatCopenhagenApi2DateTime(utcMs) {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Copenhagen',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(utcMs));
    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    return {
      date: `${map.year}-${map.month}-${map.day}`,
      time: `${map.hour}:${map.minute}`,
    };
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
    const cat = String(product.catOutL || product.catOut || product.catOutS || dep.type || '').toUpperCase();
    const cls = Number(product.cls);
    if (!Number.isNaN(cls) && API2_BUS_PRODUCT_CLASSES.has(cls)) return true;
    if (/BUS|EXB|NB|TB|X-BUS|FLEX|TELE/i.test(cat)) return true;
    if (/BUS/i.test(String(dep.name || ''))) return true;
    if (/^(IC|ICL|RE|S|S-TOG|M|METRO|LET|LETBANE|F|FÆRGE|TOG|LYN|REG)$/i.test(cat.trim())) return false;
    return true;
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

  function getBusBadgeClass(line, category = '') {
    const upper = String(line).toUpperCase().trim();
    const cat = String(category || '').toUpperCase().trim();
    if (upper.endsWith('X') || /X\s*BUS|EKSPRES/.test(cat)) return 'type-x';
    if (upper.endsWith('N') || /NATBUS/.test(cat)) return 'type-night';
    if (upper.endsWith('A')) return 'type-a';
    if (upper.endsWith('S') || upper.endsWith('C')) return 'type-s';
    if (/BYBUS/.test(cat)) return 'type-std';
    if (/^BUS$|^REGIONAL/.test(cat)) return 'type-regional';
    return 'type-std';
  }

  function extractPlatformLabel(stopName, platform) {
    const text = String(stopName || '');
    const areaMatch = text.match(/\bOmråde\s+([A-Z]\d+[A-Z]?|[A-Z]\s*\/\s*Fjernbus)\b/i);
    if (areaMatch) {
      return areaMatch[1].replace(/\s*\/\s*/, ' / ').trim();
    }
    const bayMatch = text.match(/\b(?:Perron|Felt|Standplads|Plads|Spor)\s+([A-Z0-9]+)\b/i);
    if (bayMatch) {
      return bayMatch[1].trim();
    }
    const fallback = String(platform || '').trim();
    return fallback || '';
  }

  // =========================================================================
  // Theme & UI Controls
  // =========================================================================

  function initTheme() {
    const saved = localStorage.getItem(STORAGE_KEYS.theme);
    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    const theme = saved || (prefersDark ? 'dark' : 'light');
    applyTheme(theme);
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem(STORAGE_KEYS.theme, theme);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', theme === 'dark' ? '#12161c' : '#f5f3ee');
    }
  }

  function toggleSettings(forceOpen) {
    const isCurrentlyOpen = !dom.settingsPanel.hidden;
    const nextOpen = typeof forceOpen === 'boolean' ? forceOpen : !isCurrentlyOpen;
    dom.settingsPanel.hidden = !nextOpen;
    dom.btnSettingsToggle.setAttribute('aria-expanded', String(nextOpen));
  }

  function showNotice(message, type = 'info') {
    if (!message) {
      dom.noticeBanner.hidden = true;
      dom.noticeBanner.textContent = '';
      dom.noticeBanner.className = 'notice-banner';
      return;
    }
    dom.noticeBanner.hidden = false;
    dom.noticeBanner.textContent = message;
    dom.noticeBanner.className = `notice-banner${type !== 'info' ? ` is-${type}` : ''}`;
  }

  function updateModeUI() {
    const isHafasLive = state.source === 'live';
    const isApi2Live = state.source === 'api2';
    const isLive = isHafasLive || isApi2Live;

    dom.modeLabel.textContent = isApi2Live
      ? 'API 2.0 Live'
      : isHafasLive
        ? 'Rejseplanen Live'
        : 'Demo';
    dom.btnModeIndicator.classList.toggle('is-live', isLive);
    dom.sourceLive.checked = isHafasLive;
    dom.sourceApi2.checked = isApi2Live;
    dom.sourceDemo.checked = !isLive;
    dom.inputApiKey.value = state.apiKey;
  }

  function setLocateButtonState(isLocating) {
    dom.btnLocate.disabled = isLocating;
    const labelSpan = dom.btnLocate.querySelector('span');
    if (labelSpan) {
      labelSpan.textContent = isLocating ? 'Finder GPS…' : 'Brug min GPS';
    }
  }

  // =========================================================================
  // Data Fetching: Demo Mode & Rejseplanen HAFAS (Live, keyless)
  // =========================================================================

  function generateDemoData(lat, lon) {
    const now = Date.now();
    if (now - state.demoAnchorMs > 12 * 60_000) {
      state.demoAnchorMs = now;
    }

    // Generate simulated nearby stops relative to the user's exact GPS coordinates
    const candidateStops = [
      {
        id: 'demo-stop-1',
        name: 'Stoppested A (Område A2)',
        lat: lat + 0.00014,
        lon: lon + 0.00010,
        routes: [
          { line: '1A', category: 'Bybus', direction: 'Centrum / Banegården', offsetMin: 2, delayMin: 0 },
          { line: '14', category: 'Bybus', direction: 'Nordbyen', offsetMin: 6, delayMin: 1 },
          { line: '200S', category: 'Bus', direction: 'Station Nord', offsetMin: 13, delayMin: 0 },
          { line: '1A', category: 'Bybus', direction: 'Centrum / Banegården', offsetMin: 25, delayMin: 0 },
          { line: '14', category: 'Bybus', direction: 'Nordbyen', offsetMin: 42, delayMin: 0 },
        ],
      },
      {
        id: 'demo-stop-2',
        name: 'Stoppested B (Område B1)',
        lat: lat - 0.00031,
        lon: lon - 0.00019,
        routes: [
          { line: '42', category: 'Bus', direction: 'Sydhavnen', offsetMin: 4, delayMin: 0 },
          { line: '910X', category: 'X Bus', direction: 'Rutebilstationen', offsetMin: 11, delayMin: 2 },
          { line: '42', category: 'Bus', direction: 'Sydhavnen', offsetMin: 19, delayMin: 0 },
        ],
      },
      {
        id: 'demo-stop-far',
        name: 'Stoppested C (Område C3)',
        lat: lat + 0.00066,
        lon: lon,
        routes: [
          { line: '18', category: 'Bybus', direction: 'Østbyen', offsetMin: 3, delayMin: 0 },
          { line: '52', category: 'Bus', direction: 'Aars', offsetMin: 14, delayMin: 0 },
        ],
      },
    ].map((stop) => ({
      ...stop,
      dist: haversineMeters(lat, lon, stop.lat, stop.lon),
    }));

    const activeRadius = getEffectiveRadius();
    const stopsInRange = candidateStops
      .filter((s) => s.dist <= activeRadius)
      .sort((a, b) => a.dist - b.dist);

    const departures = [];
    for (const stop of stopsInRange) {
      for (const route of stop.routes) {
        const scheduledMs = state.demoAnchorMs + route.offsetMin * 60_000;
        const effectiveMs = scheduledMs + (route.delayMin || 0) * 60_000;
        departures.push({
          id: `${stop.id}-${route.line}-${route.offsetMin}`,
          line: route.line,
          category: route.category || '',
          direction: route.direction,
          stopName: stop.name,
          stopDist: stop.dist,
          scheduledMs,
          effectiveMs,
          delayMin: route.delayMin || 0,
          cancelled: false,
        });
      }
    }

    return {
      stops: stopsInRange,
      departures,
    };
  }

  async function fetchFromServerProxy(lat, lon, provider = 'hafas') {
    const params = new URLSearchParams({
      lat: String(lat),
      lon: String(lon),
      radius: String(getEffectiveRadius()),
      duration: String(state.duration),
      provider,
    });
    const headers = {};
    if (provider === 'api2' && state.apiKey) {
      headers['X-Rejseplanen-Key'] = state.apiKey;
    }

    const response = await fetch(`/api/departures?${params.toString()}`, { headers });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || `Serverfejl (${response.status})`);
    }
    return data;
  }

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
      headers: {
        accept: '*/*',
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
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

  async function fetchDirectlyFromRejseplanen(lat, lon) {
    const radius = getEffectiveRadius();
    const duration = state.duration;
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

    const rawLocs = (locSvc.res && locSvc.res.locL) || [];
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
    const maxJny = duration > 30 ? 300 : 200;

    const boardRequests = stopsToQuery.map((stop, idx) => ({
      meth: 'StationBoard',
      req: {
        type: 'DEP',
        stbLoc: stop.lid
          ? { lid: stop.lid, extId: stop.id, name: stop.name, type: 'S' }
          : { extId: stop.id, name: stop.name, type: 'S' },
        dur: duration,
        maxJny,
        jnyFltrL: [{ type: 'PROD', mode: 'INC', value: String(BUS_PRODUCTS_BITMASK) }],
      },
      id: String(idx),
    }));

    const boardData = await callHafasGate(boardRequests);
    const seenDepIds = new Set();
    const departures = [];

    for (const svcRes of boardData.svcResL || []) {
      if (!svcRes || (svcRes.err && svcRes.err !== 'OK')) continue;
      const stop = stopsToQuery[Number(svcRes.id)];
      if (!stop) continue;

      const resObj = svcRes.res || {};
      const prodL = (resObj.common && resObj.common.prodL) || [];
      const locL = (resObj.common && resObj.common.locL) || [];
      const jnyL = resObj.jnyL || [];

      for (let idx = 0; idx < jnyL.length; idx++) {
        const jny = jnyL[idx];
        if (!jny) continue;

        const stbStop = jny.stbStop || {};
        const stopLoc = typeof stbStop.locX === 'number' ? locL[stbStop.locX] : null;

        // Ignore meta-station expansions for stops outside our matched 50 m stop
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

        const depKey = `${stop.id}-${jny.jid || idx}-${stbStop.dTimeS || ''}`;
        if (seenDepIds.has(depKey)) continue;
        seenDepIds.add(depKey);

        const delayMin = scheduledMs && rtMs
          ? Math.round((rtMs - scheduledMs) / 60_000)
          : 0;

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

    return {
      stops: stops.map(({ lid, ...rest }) => rest),
      departures,
    };
  }

  async function fetchDirectlyFromRejseplanenApi2(lat, lon) {
    if (!state.apiKey) {
      throw new Error('Indtast din Rejseplanen API 2.0 nøgle (accessId) under Indstillinger, eller vælg "Rejseplanen Live (uden API-nøgle)".');
    }

    const base = 'https://www.rejseplanen.dk/api';
    const radius = getEffectiveRadius();
    const duration = state.duration;
    const searchRadius = Math.min(10000, radius + API2_STOP_SEARCH_BUFFER_METERS);
    const stopsParams = new URLSearchParams({
      accessId: state.apiKey,
      originCoordLat: lat.toFixed(6),
      originCoordLong: lon.toFixed(6),
      r: String(searchRadius),
      products: String(API2_BUS_PRODUCTS_BITMASK),
      maxNo: '50',
      format: 'json',
      lang: 'da',
    });

    const stopsRes = await fetch(`${base}/location.nearbystops?${stopsParams.toString()}`);
    if (!stopsRes.ok) {
      throw new Error(`Rejseplanen API 2.0 svarede med HTTP ${stopsRes.status}. Tjek din API-nøgle.`);
    }
    const stopsJson = await stopsRes.json();
    const rawItems = stopsJson.stopLocationOrCoordLocation || [];

    const seenStopIds = new Set();
    const stops = rawItems
      .map((item) => item.StopLocation || item)
      .filter((s) => s && (s.extId || s.id))
      .map((s) => {
        const sLat = Number(s.lat);
        const sLon = Number(s.lon);
        const computedDist = !Number.isNaN(sLat) && !Number.isNaN(sLon)
          ? haversineMeters(lat, lon, sLat, sLon)
          : Number(s.dist);
        const apiDist = Number(s.dist);
        const dist = Number.isFinite(apiDist) && Number.isFinite(computedDist)
          ? Math.min(apiDist, computedDist)
          : Number.isFinite(computedDist) ? computedDist : apiDist;
        return {
          id: String(s.extId || s.id),
          name: s.name || 'Ukendt stoppested',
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

    const nowMs = Date.now();
    const lookback = formatCopenhagenApi2DateTime(nowMs - DELAY_LOOKBACK_MINUTES * 60_000);
    const queryDuration = Math.min(1439, duration + DELAY_LOOKBACK_MINUTES);
    const maxJourneys = Math.max(150, queryDuration * 2);

    const boardRequests = stops.slice(0, MAX_STOPS_FOR_BOARDS).map(async (stop) => {
      const boardParams = new URLSearchParams({
        accessId: state.apiKey,
        id: stop.id,
        date: lookback.date,
        time: lookback.time,
        duration: String(queryDuration),
        products: String(API2_BUS_PRODUCTS_BITMASK),
        maxJourneys: String(maxJourneys),
        format: 'json',
        lang: 'da',
      });
      const res = await fetch(`${base}/departureBoard?${boardParams.toString()}`);
      if (!res.ok) return [];
      const json = await res.json();
      const rawDeps = json.Departure || (json.DepartureBoard && json.DepartureBoard.Departure) || [];
      const list = Array.isArray(rawDeps) ? rawDeps : [rawDeps];

      const seenDepIds = new Set();
      return list
        .filter((dep) => dep && isApi2BusDeparture(dep))
        .map((dep, idx) => {
          const scheduledMs = parseApi2DateTimeMs(dep.date, dep.time);
          const rtMs = parseApi2DateTimeMs(dep.rtDate || dep.date, dep.rtTime);
          const effectiveMs = rtMs || scheduledMs;
          if (!effectiveMs) return null;

          const delayMin = scheduledMs && rtMs
            ? Math.round((rtMs - scheduledMs) / 60_000)
            : 0;

          const depId = `${stop.id}-${dep.JourneyDetailRef?.ref || idx}-${dep.date || ''}-${dep.time || ''}`;
          if (seenDepIds.has(depId)) return null;
          seenDepIds.add(depId);

          const product = dep.ProductAtStop || (Array.isArray(dep.Product) ? dep.Product[0] : dep.Product) || {};
          const category = String(product.catOutL || product.catOut || product.catOutS || '').trim();

          return {
            id: depId,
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
          };
        })
        .filter(Boolean);
    });

    const nested = await Promise.all(boardRequests);
    return {
      stops,
      departures: nested.flat(),
    };
  }

  async function refreshDepartures() {
    if (!state.coords) return;

    state.isLoading = true;
    const refreshIcon = dom.btnRefresh.querySelector('.refresh-icon');
    if (refreshIcon) refreshIcon.classList.add('is-spinning');
    dom.btnRefresh.disabled = true;

    if (state.departures.length === 0) {
      renderSkeleton();
    }

    try {
      const { lat, lon } = state.coords;
      let result;

      if (state.source === 'demo') {
        result = generateDemoData(lat, lon);
        showNotice(
          'Demo-tilstand viser simulerede busafgange ved din GPS-position. Skift til Rejseplanen Live under Indstillinger for rigtige realtidsafgange.',
          'info'
        );
      } else if (state.source === 'api2') {
        showNotice('');
        if (state.hasServerProxy) {
          result = await fetchFromServerProxy(lat, lon, 'api2');
        } else {
          result = await fetchDirectlyFromRejseplanenApi2(lat, lon);
        }
      } else {
        showNotice('');
        if (state.hasServerProxy) {
          result = await fetchFromServerProxy(lat, lon, 'hafas');
        } else {
          result = await fetchDirectlyFromRejseplanen(lat, lon);
        }
      }

      state.stops = (result.stops || []).filter((s) => s.dist <= getEffectiveRadius());
      state.departures = result.departures || [];
      state.lastFetchedAt = new Date();
      dom.lastUpdated.textContent = `Opdateret kl. ${formatClock(state.lastFetchedAt)}`;

      renderBoard();
      renderStops();
    } catch (err) {
      console.error('Fejl ved hentning af busafgange:', err);
      const isCorsError = err instanceof TypeError && /fetch|network/i.test(err.message);
      if (isCorsError) {
        showNotice(
          'Browseren blokerede direkte kald til Rejseplanen (CORS). Start den lokale proxy-server med "npm start" eller brug Demo-tilstand.',
          'error'
        );
      } else {
        showNotice(err.message || 'Kunne ikke hente busafgange lige nu.', 'error');
      }
      state.stops = [];
      state.departures = [];
      renderBoard();
      renderStops();
    } finally {
      state.isLoading = false;
      if (refreshIcon) refreshIcon.classList.remove('is-spinning');
      dom.btnRefresh.disabled = false;
    }
  }

  // =========================================================================
  // Filtering, Sorting & Rendering
  // =========================================================================

  function getEffectiveRadius() {
    if (state.activePresetId && PRESET_AREAS[state.activePresetId]) {
      return PRESET_AREAS[state.activePresetId].radius;
    }
    return state.radius;
  }

  function updateConstraintsUI() {
    const activeRadius = getEffectiveRadius();
    const isPresetRadius = Boolean(state.activePresetId && PRESET_AREAS[state.activePresetId]);
    dom.selectRadius.value = String(activeRadius);
    const radiusTag = dom.selectRadius.closest('.constraint-tag');
    if (radiusTag) {
      radiusTag.classList.toggle('is-overridden', isPresetRadius);
      radiusTag.title = isPresetRadius
        ? `Valgt perron-afsnit bruger fast ${activeRadius} m radius (skift radius for at udvide søgningen)`
        : '';
    }
    dom.selectDuration.value = String(state.duration);
    dom.selectSort.value = state.sort;
    dom.boardHint.textContent = `Inden for ${activeRadius} m · 0–${state.duration} min`;
    dom.stopsHeading.textContent = `Stoppesteder inden for ${activeRadius} m`;
    dom.footerSummary.textContent =
      `Viser kun busafgange fra stoppesteder ≤ ${activeRadius} m væk og maks ${state.duration} min frem. Nedtælling opdateres automatisk hvert 10. sekund.`;
  }

  function parsePlatformSortKey(label) {
    const text = String(label || '').trim().toUpperCase();
    if (!text) return { hasPlatform: 1, prefix: '', isUnnumbered: 1, num: Infinity, rest: '' };
    // Match patterns like "A2", "C9", "B10", or "12"
    const match = text.match(/^([A-ZÆØÅ]*)\s*(\d+)(.*)$/);
    if (match) {
      return {
        hasPlatform: 0,
        prefix: match[1] || '',
        isUnnumbered: 0,
        num: Number(match[2]),
        rest: (match[3] || '').trim(),
      };
    }
    // Unnumbered bays like "C / FJERNBUS" sort after numbered bays of the same letter
    const letterMatch = text.match(/^([A-ZÆØÅ]+)/);
    return {
      hasPlatform: 0,
      prefix: letterMatch ? letterMatch[1] : text,
      isUnnumbered: 1,
      num: Infinity,
      rest: text,
    };
  }

  function comparePlatformLabels(aLabel, bLabel) {
    const a = parsePlatformSortKey(aLabel);
    const b = parsePlatformSortKey(bLabel);
    if (a.hasPlatform !== b.hasPlatform) return a.hasPlatform - b.hasPlatform;
    const prefixCmp = a.prefix.localeCompare(b.prefix, 'da');
    if (prefixCmp !== 0) return prefixCmp;
    if (a.isUnnumbered !== b.isUnnumbered) return a.isUnnumbered - b.isUnnumbered;
    if (a.num !== b.num) return a.num - b.num;
    return a.rest.localeCompare(b.rest, 'da', { numeric: true });
  }

  function getFilteredSortedDepartures(nowMs = Date.now()) {
    return state.departures
      .map((dep) => {
        const diffMs = dep.effectiveMs - nowMs;
        const minutesUntil = Math.floor(diffMs / 60_000);
        const platformLabel = extractPlatformLabel(dep.stopName, dep.platform);
        return {
          ...dep,
          diffMs,
          minutesUntil,
          platformLabel,
        };
      })
      .filter((dep) =>
        dep.stopDist <= getEffectiveRadius() &&
        dep.diffMs >= -DEPARTURE_GRACE_MS &&
        dep.minutesUntil <= state.duration
      )
      .sort((a, b) => {
        if (state.sort === 'platform') {
          const platCmp = comparePlatformLabels(a.platformLabel, b.platformLabel);
          if (platCmp !== 0) return platCmp;
        }
        return a.effectiveMs - b.effectiveMs || a.stopDist - b.stopDist;
      });
  }

  function renderSkeleton() {
    dom.emptyState.hidden = true;
    dom.departuresList.innerHTML = `
      <li class="skeleton-row" aria-hidden="true"></li>
      <li class="skeleton-row" aria-hidden="true"></li>
      <li class="skeleton-row" aria-hidden="true"></li>
    `;
  }

  function renderBoard() {
    const items = getFilteredSortedDepartures();
    dom.departureCount.textContent = String(items.length);

    if (items.length === 0) {
      const activeRadius = getEffectiveRadius();
      dom.departuresList.innerHTML = '';
      dom.emptyState.hidden = false;
      if (!state.coords) {
        dom.emptyTitle.textContent = 'Venter på GPS-position';
        dom.emptyDescription.textContent =
          `Klik på "Brug min GPS" eller indtast en GPS-position manuelt for at se busafgange inden for ${activeRadius} meter.`;
      } else if (state.stops.length === 0) {
        dom.emptyTitle.textContent = `Ingen busstoppesteder inden for ${activeRadius} m`;
        dom.emptyDescription.textContent =
          `Der blev ikke fundet busstoppesteder tættere end ${activeRadius} meter på den valgte GPS-position.`;
      } else {
        dom.emptyTitle.textContent = `Ingen busafgange de næste ${state.duration} min`;
        dom.emptyDescription.textContent =
          `Der er fundet ${state.stops.length} stoppested(er) inden for ${activeRadius} m, men ingen busafgange inden for de næste ${state.duration} minutter.`;
      }
      return;
    }

    dom.emptyState.hidden = true;
    const fragment = document.createDocumentFragment();

    items.forEach((dep, index) => {
      const li = document.createElement('li');
      const mins = Math.max(0, dep.minutesUntil);
      const isNext = state.sort === 'time' && index === 0;
      const isUrgent = mins <= 2 && !dep.cancelled;
      const isSoon = mins > 2 && mins <= 5 && !dep.cancelled;

      li.className = [
        'departure-row',
        isNext ? 'is-next' : '',
        isUrgent ? 'is-urgent' : '',
        isSoon ? 'is-soon' : '',
        dep.cancelled ? 'is-cancelled' : '',
      ].filter(Boolean).join(' ');

      const badge = document.createElement('div');
      badge.className = `bus-badge ${getBusBadgeClass(dep.line, dep.category)}`;
      badge.textContent = dep.line;
      badge.setAttribute('aria-label', `Bus ${dep.line}`);

      const details = document.createElement('div');
      details.className = 'departure-details';

      const direction = document.createElement('div');
      direction.className = 'departure-direction';

      const destSpan = document.createElement('span');
      destSpan.className = 'departure-destination';
      destSpan.textContent = `mod ${dep.direction}`;
      direction.append(destSpan);

      const platformLabel = dep.platformLabel;
      if (platformLabel && !String(dep.direction || '').includes(`(${platformLabel})`)) {
        const platformSpan = document.createElement('span');
        platformSpan.className = 'departure-platform';
        platformSpan.textContent = `(${platformLabel})`;
        direction.append(platformSpan);
      }

      const sub = document.createElement('div');
      sub.className = 'departure-sub';

      const stopSpan = document.createElement('span');
      stopSpan.textContent = dep.stopName;

      const sep1 = document.createElement('span');
      sep1.className = 'meta-sep';
      sep1.setAttribute('aria-hidden', 'true');
      sep1.textContent = '·';

      const distSpan = document.createElement('span');
      distSpan.className = 'stop-dist';
      distSpan.textContent = `${dep.stopDist} m`;

      const sep2 = document.createElement('span');
      sep2.className = 'meta-sep';
      sep2.setAttribute('aria-hidden', 'true');
      sep2.textContent = '·';

      const clockSpan = document.createElement('span');
      clockSpan.className = 'clock-time';
      clockSpan.textContent = `kl. ${formatHHMM(new Date(dep.effectiveMs))}`;

      sub.append(stopSpan, sep1, distSpan, sep2, clockSpan);

      if (dep.cancelled) {
        const chip = document.createElement('span');
        chip.className = 'status-chip is-cancelled';
        chip.textContent = 'Aflyst';
        sub.append(chip);
      } else if (dep.delayMin > 0) {
        const chip = document.createElement('span');
        chip.className = 'status-chip is-delayed';
        chip.textContent = `+${dep.delayMin} min`;
        sub.append(chip);
      }

      details.append(direction, sub);

      const countdown = document.createElement('div');
      countdown.className = 'departure-countdown';

      const readout = document.createElement('div');
      readout.className = 'countdown-readout';

      const label = document.createElement('span');
      label.className = 'countdown-label';
      label.textContent = 'minutter til:';

      const value = document.createElement('span');
      value.className = 'countdown-value';
      value.textContent = String(mins);

      readout.append(label, value);
      countdown.append(readout);

      if (mins === 0 && !dep.cancelled) {
        const note = document.createElement('span');
        note.className = 'countdown-note';
        note.textContent = 'Afgår nu';
        countdown.append(note);
      } else if (isNext && !dep.cancelled) {
        const note = document.createElement('span');
        note.className = 'countdown-note';
        note.textContent = 'Næste afgang';
        countdown.append(note);
      }

      li.append(badge, details, countdown);
      fragment.append(li);
    });

    dom.departuresList.innerHTML = '';
    dom.departuresList.append(fragment);
  }

  function renderStops() {
    const count = state.stops.length;
    dom.stopsCountLabel.textContent = `${count} fundet`;
    dom.stopsList.innerHTML = '';

    if (count === 0) {
      const li = document.createElement('li');
      li.className = 'stop-chip';
      li.textContent = state.coords ? `Ingen stoppesteder inden for ${getEffectiveRadius()} m` : 'Ingen GPS-position valgt endnu';
      dom.stopsList.append(li);
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const stop of state.stops) {
      const li = document.createElement('li');
      li.className = 'stop-chip';

      const name = document.createElement('span');
      name.className = 'stop-chip-name';
      name.textContent = stop.name;

      const dist = document.createElement('span');
      dist.className = 'stop-chip-dist';
      dist.textContent = `${stop.dist} m`;

      li.append(name, dist);
      fragment.append(li);
    }
    dom.stopsList.append(fragment);
  }

  // =========================================================================
  // GPS Positioning (with High-Accuracy -> Standard fallback)
  // =========================================================================

  function updatePresetButtonsUI() {
    for (const btn of dom.presetButtons) {
      const isActive = btn.dataset.presetId === state.activePresetId;
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
    }
  }

  function setPosition({ lat, lon, accuracy = null, label = null, isGps = false, presetId = null }) {
    state.activePresetId = presetId;
    state.coords = { lat, lon, accuracy, label, isGps };
    dom.locationName.textContent = label || (isGps ? 'Din GPS-position' : 'Manuel GPS-position');
    dom.coordsDisplay.textContent = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
    dom.gpsAccuracy.textContent = accuracy != null
      ? `±${Math.round(accuracy)} m præcision`
      : presetId
        ? 'Forudvalgt område'
        : 'Manuel position';
    dom.inputLat.value = lat.toFixed(5);
    dom.inputLon.value = lon.toFixed(5);
    updatePresetButtonsUI();
    updateConstraintsUI();
    refreshDepartures();
  }

  function requestPositionOnce(options) {
    return new Promise((resolve, reject) => {
      try {
        navigator.geolocation.getCurrentPosition(resolve, reject, options);
      } catch (err) {
        reject(err);
      }
    });
  }

  async function locateWithGPS(isInitialLoad = false) {
    if (!window.isSecureContext) {
      showNotice(
        'Browseren kræver HTTPS (eller localhost) for at aflæse GPS. Indtast koordinater manuelt under Indstillinger.',
        'warning'
      );
      if (!state.coords) {
        dom.locationName.textContent = 'GPS kræver HTTPS';
        renderBoard();
        renderStops();
      }
      return;
    }

    if (!('geolocation' in navigator)) {
      showNotice('Din browser understøtter ikke GPS-lokation. Indtast koordinater manuelt under Indstillinger.', 'warning');
      if (!state.coords) {
        dom.locationName.textContent = 'Ingen GPS-understøttelse';
        renderBoard();
        renderStops();
      }
      return;
    }

    dom.locationName.textContent = 'Finder din GPS-position…';
    setLocateButtonState(true);

    try {
      let pos;
      try {
        // First attempt: high-accuracy GPS (best for 50 m radius on mobile)
        pos = await requestPositionOnce({
          enableHighAccuracy: true,
          timeout: 7000,
          maximumAge: 15_000,
        });
      } catch (firstErr) {
        // If timeout or position unavailable (common indoors / on desktop), retry with standard accuracy
        if (firstErr && (firstErr.code === 2 || firstErr.code === 3)) {
          pos = await requestPositionOnce({
            enableHighAccuracy: false,
            timeout: 8000,
            maximumAge: 60_000,
          });
        } else {
          throw firstErr;
        }
      }

      setLocateButtonState(false);
      setPosition({
        lat: pos.coords.latitude,
        lon: pos.coords.longitude,
        accuracy: pos.coords.accuracy,
        label: 'Din GPS-position',
        isGps: true,
      });
    } catch (err) {
      setLocateButtonState(false);
      const msg = String(err && err.message ? err.message : '');
      const isPermissionsPolicy = /permissions policy|disabled in this document/i.test(msg);

      if (isPermissionsPolicy) {
        showNotice(
          'GPS er blokeret af indlejret forhåndsvisning (iframe-sikkerhed). Åbn siden direkte i browseren, eller indtast koordinater manuelt.',
          'warning'
        );
      } else if (err && err.code === 1) {
        showNotice(
          'GPS-adgang blev afvist i browseren. Tillad lokalitet for siden, eller indtast koordinater manuelt under Indstillinger.',
          'warning'
        );
      } else if (err && err.code === 3) {
        showNotice('GPS-forespørgsel fik timeout. Prøv igen, eller indtast koordinater manuelt.', 'warning');
      } else {
        showNotice('Kunne ikke aflæse GPS-position. Prøv igen eller indtast koordinater manuelt.', 'warning');
      }

      if (!state.coords) {
        dom.locationName.textContent = 'GPS ikke tilgængelig';
        renderBoard();
        renderStops();
        if (!isInitialLoad) {
          toggleSettings(true);
        }
      }
    }
  }

  // =========================================================================
  // Server Capability Check & Bootstrapping
  // =========================================================================

  async function detectServerProxy() {
    if (window.location.protocol === 'file:' || window.location.hostname.endsWith('.github.io')) {
      state.hasServerProxy = false;
      return;
    }
    try {
      const res = await fetch('/api/config', { cache: 'no-store' });
      if (!res.ok) return;
      const cfg = await res.json();
      state.hasServerProxy = Boolean(cfg.proxyAvailable);
      state.hasServerKey = Boolean(cfg.hasServerKey);
    } catch {
      state.hasServerProxy = false;
    }
  }

  function bindEvents() {
    dom.btnThemeToggle.addEventListener('click', () => {
      const current = document.documentElement.getAttribute('data-theme');
      applyTheme(current === 'dark' ? 'light' : 'dark');
    });

    dom.btnSettingsToggle.addEventListener('click', () => toggleSettings());
    dom.btnSettingsClose.addEventListener('click', () => toggleSettings(false));
    dom.btnModeIndicator.addEventListener('click', () => toggleSettings(true));
    dom.btnOpenPresets.addEventListener('click', () => toggleSettings(true));

    dom.btnLocate.addEventListener('click', () => locateWithGPS(false));
    dom.btnRefresh.addEventListener('click', () => {
      state.demoAnchorMs = Date.now();
      refreshDepartures();
    });

    dom.selectRadius.addEventListener('change', () => {
      const nextRadius = Number(dom.selectRadius.value);
      if (!ALLOWED_RADII.includes(nextRadius)) return;
      state.radius = nextRadius;
      localStorage.setItem(STORAGE_KEYS.radius, String(nextRadius));
      if (state.activePresetId) {
        state.activePresetId = null;
        updatePresetButtonsUI();
      }
      updateConstraintsUI();
      if (state.coords) {
        refreshDepartures();
      } else {
        renderBoard();
        renderStops();
      }
    });

    dom.selectDuration.addEventListener('change', () => {
      const nextDuration = Number(dom.selectDuration.value);
      if (!ALLOWED_DURATIONS.includes(nextDuration)) return;
      state.duration = nextDuration;
      localStorage.setItem(STORAGE_KEYS.duration, String(nextDuration));
      updateConstraintsUI();
      if (state.coords) {
        refreshDepartures();
      } else {
        renderBoard();
      }
    });

    dom.selectSort.addEventListener('change', () => {
      state.sort = dom.selectSort.value === 'platform' ? 'platform' : 'time';
      localStorage.setItem(STORAGE_KEYS.sort, state.sort);
      updateConstraintsUI();
      renderBoard();
    });

    for (const btn of dom.presetButtons) {
      btn.addEventListener('click', () => {
        const preset = PRESET_AREAS[btn.dataset.presetId];
        if (!preset) return;
        state.demoAnchorMs = Date.now();
        setPosition({
          lat: preset.lat,
          lon: preset.lon,
          label: preset.label,
          isGps: false,
          presetId: preset.id,
        });
      });
    }

    const handleSourceChange = (sourceValue) => {
      state.source = sourceValue;
      localStorage.setItem(STORAGE_KEYS.source, sourceValue);
      updateModeUI();
      refreshDepartures();
    };

    dom.sourceDemo.addEventListener('change', () => {
      if (dom.sourceDemo.checked) handleSourceChange('demo');
    });

    dom.sourceLive.addEventListener('change', () => {
      if (dom.sourceLive.checked) handleSourceChange('live');
    });

    dom.sourceApi2.addEventListener('change', () => {
      if (dom.sourceApi2.checked) handleSourceChange('api2');
    });

    dom.btnSaveKey.addEventListener('click', () => {
      state.apiKey = dom.inputApiKey.value.trim();
      localStorage.setItem(STORAGE_KEYS.apiKey, state.apiKey);
      if (state.apiKey) {
        state.source = 'api2';
        localStorage.setItem(STORAGE_KEYS.source, 'api2');
      } else if (state.source === 'api2' && !state.hasServerKey) {
        state.source = 'live';
        localStorage.setItem(STORAGE_KEYS.source, 'live');
      }
      updateModeUI();
      refreshDepartures();
    });

    dom.manualCoordsForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const lat = Number(dom.inputLat.value);
      const lon = Number(dom.inputLon.value);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
      state.demoAnchorMs = Date.now();
      setPosition({ lat, lon, label: 'Manuel GPS-position', isGps: false });
      toggleSettings(false);
    });
  }

  function startTimers() {
    const updateClock = () => {
      dom.headerClock.textContent = formatClock(new Date());
    };
    updateClock();
    setInterval(updateClock, 1000);

    setInterval(() => {
      if (state.departures.length > 0) {
        renderBoard();
      }
    }, TICK_INTERVAL_MS);

    setInterval(() => {
      if (!document.hidden && state.coords && !state.isLoading) {
        refreshDepartures();
      }
    }, AUTO_REFRESH_MS);
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator) || window.location.protocol === 'file:') {
      return;
    }
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js', { scope: './' }).catch((err) => {
        console.warn('Service worker registrering sprang over:', err);
      });
    });
  }

  async function init() {
    initTheme();
    updateConstraintsUI();
    bindEvents();
    startTimers();
    registerServiceWorker();
    await detectServerProxy();
    updateModeUI();

    const presetParam = new URLSearchParams(window.location.search).get('preset');
    if (presetParam && PRESET_AREAS[presetParam]) {
      const preset = PRESET_AREAS[presetParam];
      setPosition({
        lat: preset.lat,
        lon: preset.lon,
        label: preset.label,
        isGps: false,
        presetId: preset.id,
      });
      return;
    }

    locateWithGPS(true);
  }

  init();
})();

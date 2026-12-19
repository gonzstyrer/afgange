// Busafgange — Core Application Module (ES Module, Modern Web Guidance 1.0)

const DEFAULT_RADIUS_METERS = 50;
const DEFAULT_MINUTES_AHEAD = 20;
const MAX_STOPS_FOR_BOARDS = 20;
const DELAY_LOOKBACK_MINUTES = 59;
const DEPARTURE_GRACE_MS = 90_000; // behold afgang 90 sek. efter estimeret tid
const ALLOWED_RADII = [25, 50, 100, 150, 250, 500, 1000];
const NT_AREA_VALUE = 'nt';
const NT_STOP_LOOKUP_RADIUS = 100;
const ALLOWED_DURATIONS = [10, 15, 20, 30, 45, 60, 90, 120];
const REJSEPLAN_GATE_URL = 'https://www.rejseplan.dk/gate';
// HAFAS product bitmask: 32 (Bus / Bybus) + 64 (X-bus / Ekspresbus / S-bus) + 128 (Natbus)
const BUS_PRODUCTS_BITMASK = 224;
const BUS_PRODUCT_CLASSES = new Set([32, 64, 128]);
const TICK_INTERVAL_MS = 10_000;
const AUTO_REFRESH_MS = 60_000;
const STALE_AFTER_RESUME_MS = 30_000;
const FETCH_TIMEOUT_MS = 15_000;
const MAP_MODULE_URL = './map.js?v=20261219';

const STORAGE_KEYS = {
  theme: 'afgange_theme',
  apiKey: 'afgange_rejseplanen_key',
  source: 'afgange_data_source',
  radius: 'afgange_radius_meters',
  duration: 'afgange_duration_minutes',
  sort: 'afgange_sort_mode',
};

// Preset areas on Aalborg Busterminal (centroids covering all bays within 50 m)
const PRESET_AREAS = {
  'aalborg-a': {
    id: 'aalborg-a',
    shortLabel: 'Perron A',
    label: 'Aalborg Busterminal — Perron afsnit A',
    lat: 57.04320,
    lon: 9.91837,
    radius: 50,
  },
  'aalborg-b': {
    id: 'aalborg-b',
    shortLabel: 'Perron B',
    label: 'Aalborg Busterminal — Perron afsnit B',
    lat: 57.04209,
    lon: 9.91786,
    radius: 50,
  },
  'aalborg-c': {
    id: 'aalborg-c',
    shortLabel: 'Perron C',
    label: 'Aalborg Busterminal — Perron afsnit C',
    lat: 57.04139,
    lon: 9.91883,
    radius: 50,
  },
};

// Cached Intl.DateTimeFormat instances (avoids per-item formatter construction)
const clockFormatter = new Intl.DateTimeFormat('da-DK', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

const hhmmFormatter = new Intl.DateTimeFormat('da-DK', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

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

function safeStorageGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeStorageSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors (e.g. private browsing restrictions)
  }
}

function safeStorageRemove(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // Ignore storage errors
  }
}

function readSavedNumber(key, allowed, fallback) {
  const val = Number(safeStorageGet(key));
  return allowed.includes(val) ? val : fallback;
}

function readSavedRadius() {
  const raw = safeStorageGet(STORAGE_KEYS.radius);
  if (raw === NT_AREA_VALUE) return NT_AREA_VALUE;
  const val = Number(raw);
  return ALLOWED_RADII.includes(val) ? val : DEFAULT_RADIUS_METERS;
}

function readSavedSort() {
  const val = safeStorageGet(STORAGE_KEYS.sort);
  return val === 'platform' ? 'platform' : 'time';
}

// Application State
const state = {
  source: safeStorageGet(STORAGE_KEYS.source) || 'live',
  apiKey: safeStorageGet(STORAGE_KEYS.apiKey) || '',
  radius: readSavedRadius(),
  duration: readSavedNumber(STORAGE_KEYS.duration, ALLOWED_DURATIONS, DEFAULT_MINUTES_AHEAD),
  sort: readSavedSort(),
  activeTab: 'departures',
  hasServerProxy: false,
  hasServerKey: false,
  activePresetId: null,
  coords: null, // { lat, lon, accuracy, label, isGps }
  stops: [],
  departures: [],
  renderedItemsById: new Map(),
  renderedOrderKey: '',
  lastFetchedAt: null,
  isLoading: false,
  demoAnchorMs: Date.now(),
};

let departuresAbortController = null;
let departuresRequestSeq = 0;
let mapController = null;
let mapControllerPromise = null;

// DOM References
const dom = {
  srAnnouncer: document.getElementById('sr-announcer'),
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
  btnToggleKey: document.getElementById('btn-toggle-key'),
  btnSaveKey: document.getElementById('btn-save-key'),
  manualCoordsForm: document.getElementById('manual-coords-form'),
  inputLat: document.getElementById('input-lat'),
  inputLon: document.getElementById('input-lon'),
  noticeBanner: document.getElementById('notice-banner'),
  viewTabs: document.getElementById('view-tabs'),
  tabDepartures: document.getElementById('tab-departures'),
  tabMap: document.getElementById('tab-map'),
  tabDepCount: document.getElementById('tab-dep-count'),
  tabStopsCount: document.getElementById('tab-stops-count'),
  panelDepartures: document.getElementById('panel-departures'),
  panelMap: document.getElementById('panel-map'),
  stopsMap: document.getElementById('stops-map'),
  mapHint: document.getElementById('map-hint'),
  mapTip: document.getElementById('map-tip'),
  mapNtStatus: document.getElementById('map-nt-status'),
  mapRouteBar: document.getElementById('map-route-bar'),
  mapRouteBadge: document.getElementById('map-route-badge'),
  mapRouteTitle: document.getElementById('map-route-title'),
  mapRouteMeta: document.getElementById('map-route-meta'),
  btnRouteFit: document.getElementById('btn-route-fit'),
  btnRouteClear: document.getElementById('btn-route-clear'),
  btnMapBack: document.getElementById('btn-map-back'),
  btnMapRecenter: document.getElementById('btn-map-recenter'),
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
// Math, Time & Preference Helpers
// =========================================================================

const darkSchemeMql = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
const reducedMotionMql = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

function prefersReducedMotion() {
  return Boolean(reducedMotionMql && reducedMotionMql.matches);
}

function getSystemTheme() {
  return darkSchemeMql && darkSchemeMql.matches ? 'dark' : 'light';
}

function getEffectiveTheme() {
  const saved = safeStorageGet(STORAGE_KEYS.theme);
  if (saved === 'light' || saved === 'dark') return saved;
  return getSystemTheme();
}

function isDarkTheme() {
  return getEffectiveTheme() === 'dark';
}

function announce(message) {
  if (!dom.srAnnouncer || !message) return;
  dom.srAnnouncer.textContent = '';
  window.requestAnimationFrame(() => {
    dom.srAnnouncer.textContent = message;
  });
}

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
  return clockFormatter.format(date);
}

function formatHHMM(date) {
  return hhmmFormatter.format(date);
}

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
  const parts = cphApi2Formatter.formatToParts(new Date(utcMs));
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
  const cat = String(product.catOut || product.catOutS || dep.type || '').toUpperCase();
  const cls = Number(product.cls);
  if (!Number.isNaN(cls) && BUS_PRODUCT_CLASSES.has(cls)) return true;
  if (/BUS|EXB|NB|TB|X-BUS/i.test(cat)) return true;
  if (/BUS/i.test(String(dep.name || ''))) return true;
  if (/^(IC|ICL|RE|S|M|LET|F|TOG|LYN|REG)$/i.test(cat)) return false;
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
// Theme (Modern 2-state OS-respecting toggle via color-scheme + light-dark())
// =========================================================================

function syncThemeUI() {
  const saved = safeStorageGet(STORAGE_KEYS.theme);
  const effective = getEffectiveTheme();
  const metaScheme = document.querySelector('meta[name="color-scheme"]');

  if (saved === 'light' || saved === 'dark') {
    document.documentElement.dataset.theme = saved;
    if (metaScheme) metaScheme.content = saved;
  } else {
    delete document.documentElement.dataset.theme;
    if (metaScheme) metaScheme.content = 'light dark';
  }

  // Update theme-color meta tags so browser chrome matches explicit override or system default
  const lightMeta = document.querySelector('meta[name="theme-color"][media*="light"]');
  const darkMeta = document.querySelector('meta[name="theme-color"][media*="dark"]');
  const expectedColor = effective === 'dark' ? '#12161c' : '#f5f3ee';
  if (saved === 'light' || saved === 'dark') {
    if (lightMeta) lightMeta.content = expectedColor;
    if (darkMeta) darkMeta.content = expectedColor;
  } else {
    if (lightMeta) lightMeta.content = '#f5f3ee';
    if (darkMeta) darkMeta.content = '#12161c';
  }

  if (dom.btnThemeToggle) {
    dom.btnThemeToggle.setAttribute(
      'aria-label',
      effective === 'dark' ? 'Skift til lyst tema' : 'Skift til mørkt tema'
    );
  }
}

function toggleTheme() {
  const target = getEffectiveTheme() === 'dark' ? 'light' : 'dark';
  if (target === getSystemTheme()) {
    // Reverting to current system preference: remove stored override so OS auto-switching resumes
    safeStorageRemove(STORAGE_KEYS.theme);
  } else {
    safeStorageSet(STORAGE_KEYS.theme, target);
  }
  syncThemeUI();
  if (mapController) {
    mapController.onThemeChange();
  }
}

function initTheme() {
  syncThemeUI();

  if (darkSchemeMql) {
    darkSchemeMql.addEventListener('change', () => {
      syncThemeUI();
      if (mapController) {
        mapController.onThemeChange();
      }
    });
  }

  window.addEventListener('storage', (ev) => {
    if (ev.key === STORAGE_KEYS.theme || ev.key === null) {
      syncThemeUI();
      if (mapController) {
        mapController.onThemeChange();
      }
    }
  });
}

// =========================================================================
// Native <dialog> Settings Panel, Notices & Dynamic Document Title
// =========================================================================

function updateDocumentTitle() {
  const preset = state.activePresetId ? PRESET_AREAS[state.activePresetId] : null;
  if (state.activeTab === 'map') {
    document.title = preset
      ? `Kort (${preset.shortLabel}) — Busafgange`
      : isNtAreaMode()
        ? 'Kort (Hele NT) — Busafgange'
        : 'Kort — Busafgange';
    return;
  }
  document.title = preset
    ? `${preset.shortLabel} (Aalborg) — Busafgange`
    : 'Busafgange — Næste bus';
}

function toggleSettings(forceOpen) {
  const dialog = dom.settingsPanel;
  if (!dialog) return;
  const isCurrentlyOpen = dialog.open;
  const nextOpen = typeof forceOpen === 'boolean' ? forceOpen : !isCurrentlyOpen;

  if (nextOpen && !isCurrentlyOpen) {
    if (typeof dialog.showModal === 'function') {
      dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
    dom.btnSettingsToggle.setAttribute('aria-expanded', 'true');
  } else if (!nextOpen && isCurrentlyOpen) {
    if (typeof dialog.close === 'function') {
      dialog.close();
    } else {
      dialog.removeAttribute('open');
    }
    dom.btnSettingsToggle.setAttribute('aria-expanded', 'false');
  }
}

function initDialogLightDismissFallback() {
  const dialog = dom.settingsPanel;
  if (!dialog) return;

  dialog.addEventListener('close', () => {
    dom.btnSettingsToggle.setAttribute('aria-expanded', 'false');
  });

  // Progressive fallback for browsers without native <dialog closedby="any"> (e.g. Safari)
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const isOutside = (e) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = isOutside(e);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && isOutside(e)) {
        dialog.close();
      }
      pressedOutside = false;
    });
  }
}

function showNotice(message, type = 'info') {
  if (!message) {
    dom.noticeBanner.hidden = true;
    dom.noticeBanner.textContent = '';
    dom.noticeBanner.className = 'notice-banner';
    dom.noticeBanner.setAttribute('role', 'status');
    dom.noticeBanner.setAttribute('aria-live', 'polite');
    return;
  }
  const isError = type === 'error';
  dom.noticeBanner.setAttribute('role', isError ? 'alert' : 'status');
  dom.noticeBanner.setAttribute('aria-live', isError ? 'assertive' : 'polite');
  dom.noticeBanner.hidden = false;
  dom.noticeBanner.textContent = message;
  dom.noticeBanner.className = `notice-banner${type !== 'info' ? ` is-${type}` : ''}`;
}

function updateModeUI() {
  const isHafasLive = state.source === 'live';
  const isApi2Live = state.source === 'api2';
  const isLive = isHafasLive || isApi2Live;

  const labelText = isApi2Live
    ? 'API 2.0 Live'
    : isHafasLive
      ? 'Rejseplanen Live'
      : 'Demo';

  dom.modeLabel.textContent = labelText;
  dom.btnModeIndicator.classList.toggle('is-live', isLive);
  dom.btnModeIndicator.setAttribute('aria-label', `${labelText} — åbn indstillinger`);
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
// Lazy Map Module Loader
// =========================================================================

async function ensureMapModule() {
  if (mapController) return mapController;
  if (!mapControllerPromise) {
    mapControllerPromise = import(MAP_MODULE_URL).then(({ createMapController }) => {
      mapController = createMapController({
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
      });
      return mapController;
    });
  }
  return mapControllerPromise;
}

// =========================================================================
// Data Fetching: Demo Mode, Server Proxy & Rejseplanen Direct (with AbortSignal)
// =========================================================================

function generateDemoData(lat, lon) {
  const now = Date.now();
  if (now - state.demoAnchorMs > 12 * 60_000) {
    state.demoAnchorMs = now;
  }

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

async function fetchFromServerProxy(lat, lon, provider = 'hafas', signal) {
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

  const response = await fetch(`/api/departures?${params.toString()}`, { headers, signal });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Serverfejl (${response.status})`);
  }
  return data;
}

async function callHafasGate(svcReqL, signal) {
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
    signal,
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

async function fetchDirectlyFromRejseplanen(lat, lon, signal) {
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
  ], signal);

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
  const queryStart = formatCopenhagenApi2DateTime(Date.now() - DELAY_LOOKBACK_MINUTES * 60_000);
  const hafasDate = queryStart.date.replace(/-/g, '');
  const hafasTime = `${queryStart.time.replace(':', '')}00`;
  const queryDur = Math.min(1439, duration + DELAY_LOOKBACK_MINUTES);
  const maxJny = Math.max(250, queryDur * 2);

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

  const boardData = await callHafasGate(boardRequests, signal);
  const nowMs = Date.now();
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

async function fetchDirectlyFromRejseplanenApi2(lat, lon, signal) {
  if (!state.apiKey) {
    throw new Error('Indtast din Rejseplanen API 2.0 nøgle (accessId) under Indstillinger, eller vælg "Rejseplanen Live (uden API-nøgle)".');
  }

  const base = 'https://www.rejseplanen.dk/api';
  const radius = getEffectiveRadius();
  const duration = state.duration;
  const stopsParams = new URLSearchParams({
    accessId: state.apiKey,
    originCoordLat: lat.toFixed(6),
    originCoordLong: lon.toFixed(6),
    r: String(radius),
    products: String(BUS_PRODUCTS_BITMASK),
    maxNo: '30',
    format: 'json',
    lang: 'da',
  });

  const stopsRes = await fetch(`${base}/location.nearbystops?${stopsParams.toString()}`, { signal });
  if (!stopsRes.ok) {
    throw new Error(`Rejseplanen API 2.0 svarede med HTTP ${stopsRes.status}. Tjek din API-nøgle.`);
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
  const boardRequests = stops.slice(0, MAX_STOPS_FOR_BOARDS).map(async (stop) => {
    const boardParams = new URLSearchParams({
      accessId: state.apiKey,
      id: stop.id,
      date: queryStart.date,
      time: queryStart.time,
      duration: String(queryDuration),
      products: String(BUS_PRODUCTS_BITMASK),
      maxJourneys: String(maxJourneys),
      format: 'json',
      lang: 'da',
    });
    const res = await fetch(`${base}/departureBoard?${boardParams.toString()}`, { signal });
    if (!res.ok) return [];
    const json = await res.json();
    const rawDeps = json.Departure || (json.DepartureBoard && json.DepartureBoard.Departure) || [];
    const list = Array.isArray(rawDeps) ? rawDeps : [rawDeps];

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
  });

  const nested = await Promise.all(boardRequests);
  return {
    stops,
    departures: nested.flat(),
  };
}

async function refreshDepartures({ userInitiated = false } = {}) {
  if (!state.coords) return;

  // Cancel any in-flight departure fetch so stale responses never overwrite newer selections
  if (departuresAbortController) {
    departuresAbortController.abort();
  }
  const controller = new AbortController();
  departuresAbortController = controller;
  const reqSeq = ++departuresRequestSeq;
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);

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
        result = await fetchFromServerProxy(lat, lon, 'api2', signal);
      } else {
        result = await fetchDirectlyFromRejseplanenApi2(lat, lon, signal);
      }
    } else {
      showNotice('');
      if (state.hasServerProxy) {
        result = await fetchFromServerProxy(lat, lon, 'hafas', signal);
      } else {
        result = await fetchDirectlyFromRejseplanen(lat, lon, signal);
      }
    }

    if (reqSeq !== departuresRequestSeq) return;

    state.stops = (result.stops || []).filter((s) => s.dist <= getEffectiveRadius());
    state.departures = result.departures || [];
    if (mapController && typeof mapController.syncActiveRouteRealtime === 'function') {
      mapController.syncActiveRouteRealtime();
    }
    state.lastFetchedAt = new Date();
    state.isLoading = false;
    dom.lastUpdated.textContent = `Opdateret kl. ${formatClock(state.lastFetchedAt)}`;

    renderBoard({ isTick: false });
    renderStops();

    if (userInitiated) {
      const visibleCount = getFilteredSortedDepartures().length;
      announce(`Opdateret: ${visibleCount} ${visibleCount === 1 ? 'busafgang' : 'busafgange'} inden for ${getEffectiveRadius()} meter.`);
    }
  } catch (err) {
    if (reqSeq !== departuresRequestSeq) return;
    if (err instanceof DOMException && err.name === 'AbortError') return;

    console.error('Fejl ved hentning af busafgange:', err);
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      showNotice('Forespørgslen til Rejseplanen fik timeout efter 15 sek. Prøv igen.', 'error');
    } else {
      const isCorsError = err instanceof TypeError && /fetch|network/i.test(err.message);
      if (isCorsError) {
        showNotice(
          'Browseren blokerede direkte kald til Rejseplanen (CORS). Start den lokale proxy-server med "npm start" eller brug Demo-tilstand.',
          'error'
        );
      } else {
        showNotice(err.message || 'Kunne ikke hente busafgange lige nu.', 'error');
      }
    }
    state.stops = [];
    state.departures = [];
    state.isLoading = false;
    renderBoard({ isTick: false });
    renderStops();
  } finally {
    if (reqSeq === departuresRequestSeq) {
      state.isLoading = false;
      if (refreshIcon) refreshIcon.classList.remove('is-spinning');
      dom.btnRefresh.disabled = false;
    }
  }
}

// =========================================================================
// Filtering, Sorting & Rendering (replaceChildren + in-place 10s tick)
// =========================================================================

function isNtAreaMode() {
  return state.radius === NT_AREA_VALUE && !state.activePresetId;
}

function getEffectiveRadius() {
  if (state.activePresetId && PRESET_AREAS[state.activePresetId]) {
    return PRESET_AREAS[state.activePresetId].radius;
  }
  if (state.radius === NT_AREA_VALUE) {
    return NT_STOP_LOOKUP_RADIUS;
  }
  return state.radius;
}

function updateConstraintsUI() {
  const activeRadius = getEffectiveRadius();
  const isPresetRadius = Boolean(state.activePresetId && PRESET_AREAS[state.activePresetId]);
  const isNt = isNtAreaMode();
  dom.selectRadius.value = isPresetRadius ? String(activeRadius) : String(state.radius);
  const radiusTag = dom.selectRadius.closest('.constraint-tag');
  if (radiusTag) {
    radiusTag.classList.toggle('is-overridden', isPresetRadius);
    radiusTag.title = isPresetRadius
      ? `Valgt perron-afsnit bruger fast ${activeRadius} m radius (skift radius for at udvide søgningen)`
      : '';
  }
  dom.selectDuration.value = String(state.duration);
  dom.selectSort.value = state.sort;
  dom.boardHint.textContent = isNt
    ? `Hele NT-området (valgt stop ≤ ${activeRadius} m) · 0–${state.duration} min`
    : `Inden for ${activeRadius} m · 0–${state.duration} min`;
  dom.stopsHeading.textContent = isNt
    ? `Valgt stop i NT-området (≤ ${activeRadius} m)`
    : `Stoppesteder inden for ${activeRadius} m`;
  dom.footerSummary.textContent = isNt
    ? `Hele NT-området aktivt på Kort-fanen. Tryk på et stoppested på kortet for afgange maks ${state.duration} min frem.`
    : `Viser kun busafgange fra stoppesteder ≤ ${activeRadius} m væk og maks ${state.duration} min frem. Nedtælling opdateres automatisk hvert 10. sekund.`;
}

function parsePlatformSortKey(label) {
  const text = String(label || '').trim().toUpperCase();
  if (!text) return { hasPlatform: 1, prefix: '', isUnnumbered: 1, num: Infinity, rest: '' };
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

function findStopForDeparture(dep) {
  if (!dep) return null;
  for (const stop of state.stops) {
    if (dep.id && String(dep.id).startsWith(`${stop.id}-`)) {
      return stop;
    }
  }
  for (const stop of state.stops) {
    if (stop.name === dep.stopName && stop.dist === dep.stopDist) {
      return stop;
    }
  }
  const ntSelected = mapController ? mapController.getNtSelectedStop() : null;
  if (ntSelected) {
    return ntSelected;
  }
  return state.stops[0] || null;
}

function renderSkeleton() {
  dom.emptyState.hidden = true;
  state.renderedOrderKey = '';
  const items = Array.from({ length: 3 }, () => {
    const li = document.createElement('li');
    li.className = 'skeleton-row';
    li.setAttribute('aria-hidden', 'true');
    return li;
  });
  dom.departuresList.replaceChildren(...items);
}

function updateRowCountdownInPlace(li, dep, index) {
  const mins = Math.max(0, dep.minutesUntil);
  const isNext = state.sort === 'time' && index === 0;
  const isUrgent = mins <= 2 && !dep.cancelled;
  const isSoon = mins > 2 && mins <= 5 && !dep.cancelled;

  li.classList.toggle('is-next', isNext);
  li.classList.toggle('is-urgent', isUrgent);
  li.classList.toggle('is-soon', isSoon);
  li.classList.toggle('is-cancelled', Boolean(dep.cancelled));
  li.classList.remove('is-entering');

  const valEl = li.querySelector('.countdown-value');
  if (valEl) {
    valEl.textContent = String(mins);
  }

  const countdownEl = li.querySelector('.departure-countdown');
  if (countdownEl) {
    let noteEl = countdownEl.querySelector('.countdown-note');
    const desiredNote = mins === 0 && !dep.cancelled
      ? 'Afgår nu'
      : isNext && !dep.cancelled
        ? 'Næste afgang'
        : '';

    if (desiredNote) {
      if (!noteEl) {
        noteEl = document.createElement('span');
        noteEl.className = 'countdown-note';
        countdownEl.append(noteEl);
      }
      noteEl.textContent = desiredNote;
    } else if (noteEl) {
      noteEl.remove();
    }
  }
}

function renderBoard({ isTick = false } = {}) {
  const items = getFilteredSortedDepartures();
  dom.departureCount.textContent = String(items.length);
  if (dom.tabDepCount) {
    dom.tabDepCount.textContent = String(items.length);
  }

  if (items.length === 0) {
    const activeRadius = getEffectiveRadius();
    dom.departuresList.replaceChildren();
    state.renderedItemsById.clear();
    state.renderedOrderKey = '';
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
    if (state.activeTab === 'map' && mapController) {
      if (isTick) {
        mapController.refreshCountdownInOpenPopup();
      } else {
        mapController.renderMap({ fit: false });
      }
    }
    return;
  }

  dom.emptyState.hidden = true;

  // Fast path for 10-second tick: update countdowns in-place without destroying DOM or focus
  const nextOrderKey = items.map((dep) => dep.id).join('|');
  if (isTick && nextOrderKey === state.renderedOrderKey && dom.departuresList.children.length === items.length) {
    state.renderedItemsById.clear();
    items.forEach((dep, index) => {
      state.renderedItemsById.set(dep.id, dep);
      updateRowCountdownInPlace(dom.departuresList.children[index], dep, index);
    });
    if (state.activeTab === 'map' && mapController) {
      mapController.refreshCountdownInOpenPopup();
    }
    return;
  }

  state.renderedOrderKey = nextOrderKey;
  state.renderedItemsById.clear();

  const fragment = document.createDocumentFragment();

  items.forEach((dep, index) => {
    state.renderedItemsById.set(dep.id, dep);

    const li = document.createElement('li');
    const mins = Math.max(0, dep.minutesUntil);
    const isNext = state.sort === 'time' && index === 0;
    const isUrgent = mins <= 2 && !dep.cancelled;
    const isSoon = mins > 2 && mins <= 5 && !dep.cancelled;

    li.className = [
      'departure-row',
      isTick ? '' : 'is-entering',
      isNext ? 'is-next' : '',
      isUrgent ? 'is-urgent' : '',
      isSoon ? 'is-soon' : '',
      dep.cancelled ? 'is-cancelled' : '',
    ].filter(Boolean).join(' ');

    const badge = document.createElement('button');
    badge.type = 'button';
    badge.className = `bus-badge ${getBusBadgeClass(dep.line, dep.category)} is-route-btn`;
    badge.dataset.depId = dep.id;
    badge.textContent = dep.line;
    badge.setAttribute('aria-label', `Vis hele ruten for bus ${dep.line} mod ${dep.direction} på kortet`);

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

  dom.departuresList.replaceChildren(fragment);

  if (state.activeTab === 'map' && mapController) {
    if (isTick) {
      mapController.refreshCountdownInOpenPopup();
    } else {
      mapController.renderMap({ fit: false });
    }
  }
}

function renderStops() {
  const count = state.stops.length;
  dom.stopsCountLabel.textContent = `${count} fundet`;
  if (dom.tabStopsCount) {
    dom.tabStopsCount.textContent = String(count);
  }
  if (dom.mapHint && !isNtAreaMode()) {
    const stopWord = count === 1 ? 'stoppested' : 'stoppesteder';
    dom.mapHint.textContent = `Inden for ${getEffectiveRadius()} m · ${count} ${stopWord}`;
  }

  if (count === 0) {
    const li = document.createElement('li');
    li.className = 'stop-chip';
    li.textContent = state.coords ? `Ingen stoppesteder inden for ${getEffectiveRadius()} m` : 'Ingen GPS-position valgt endnu';
    dom.stopsList.replaceChildren(li);
    if (state.activeTab === 'map' && mapController) {
      mapController.renderMap({ fit: !isNtAreaMode() });
    }
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const stop of state.stops) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'stop-chip-btn';
    btn.dataset.stopId = stop.id;

    const name = document.createElement('span');
    name.className = 'stop-chip-name';
    name.textContent = stop.name;

    const dist = document.createElement('span');
    dist.className = 'stop-chip-dist';
    dist.textContent = `${stop.dist} m`;

    btn.append(name, dist);
    li.append(btn);
    fragment.append(li);
  }
  dom.stopsList.replaceChildren(fragment);

  if (state.activeTab === 'map' && mapController) {
    mapController.renderMap({ fit: !isNtAreaMode() });
  }
}

// =========================================================================
// Accessible View Tabs (Roving tabindex + Arrow/Home/End keyboard support)
// =========================================================================

const MOBILE_MAP_MQ = window.matchMedia('(max-width: 767px)');
let savedDeparturesScrollY = 0;
let mapHistoryPushed = false;
let ignorePopstatePending = false;

function switchTab(tabName, options = {}) {
  const prevTab = state.activeTab;
  const nextTab = tabName === 'map' ? 'map' : 'departures';
  state.activeTab = nextTab;

  const isMap = nextTab === 'map';
  const wasMap = prevTab === 'map';
  const isMobile = MOBILE_MAP_MQ.matches;

  if (isMap && !wasMap) {
    savedDeparturesScrollY = window.scrollY || 0;
  }

  document.documentElement.classList.toggle('is-map-open', isMap);

  if (dom.tabDepartures) {
    dom.tabDepartures.classList.toggle('is-active', !isMap);
    dom.tabDepartures.setAttribute('aria-selected', String(!isMap));
    dom.tabDepartures.tabIndex = isMap ? -1 : 0;
  }
  if (dom.tabMap) {
    dom.tabMap.classList.toggle('is-active', isMap);
    dom.tabMap.setAttribute('aria-selected', String(isMap));
    dom.tabMap.tabIndex = isMap ? 0 : -1;
  }
  if (dom.panelDepartures) {
    dom.panelDepartures.hidden = isMap;
  }
  if (dom.panelMap) {
    dom.panelMap.hidden = !isMap;
  }

  if (isMap) {
    if (!options.fromPopstate && isMobile && !mapHistoryPushed) {
      try {
        window.history.pushState({ liveafgangeView: 'map' }, '', '#kort');
        mapHistoryPushed = true;
      } catch {
        // Ignore History API restrictions (e.g. file://)
      }
    }
  } else {
    if (options.fromPopstate) {
      mapHistoryPushed = false;
    } else if (mapHistoryPushed) {
      mapHistoryPushed = false;
      try {
        if (window.history.state && window.history.state.liveafgangeView === 'map') {
          ignorePopstatePending = true;
          window.history.back();
        }
      } catch {
        ignorePopstatePending = false;
      }
    }

    if (wasMap && isMobile) {
      window.requestAnimationFrame(() => {
        window.scrollTo({ top: savedDeparturesScrollY, behavior: 'instant' });
      });
    }
  }

  updateDocumentTitle();

  if (isMap) {
    ensureMapModule().then((mc) => {
      if (state.activeTab !== 'map') return;
      window.requestAnimationFrame(() => {
        if (state.activeTab !== 'map') return;
        const shouldFit = options.fit !== false && !mc.hasActiveRoute();
        mc.renderMap({ fit: shouldFit, openStopId: options.openStopId || null });
        if (typeof mc.invalidateSize === 'function') {
          mc.invalidateSize();
        }
      });
    });
  }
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

function setPosition({ lat, lon, accuracy = null, label = null, isGps = false, presetId = null, userInitiated = false }) {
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
  updateDocumentTitle();
  refreshDepartures({ userInitiated });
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
      pos = await requestPositionOnce({
        enableHighAccuracy: true,
        timeout: 7000,
        maximumAge: 15_000,
      });
    } catch (firstErr) {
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
      userInitiated: !isInitialLoad,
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
// Server Capability Check, Events & Visibility-Aware Timers
// =========================================================================

async function detectServerProxy() {
  if (window.location.protocol === 'file:' || window.location.hostname.endsWith('.github.io')) {
    state.hasServerProxy = false;
    return;
  }
  try {
    const res = await fetch('/api/config', {
      cache: 'no-store',
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return;
    const cfg = await res.json();
    state.hasServerProxy = Boolean(cfg.proxyAvailable);
    state.hasServerKey = Boolean(cfg.hasServerKey);
  } catch {
    state.hasServerProxy = false;
  }
}

function bindEvents() {
  dom.btnThemeToggle.addEventListener('click', toggleTheme);

  // Event delegation for route buttons on departures list
  dom.departuresList.addEventListener('click', (ev) => {
    const badge = ev.target && ev.target.closest ? ev.target.closest('.bus-badge[data-dep-id]') : null;
    if (!badge) return;
    const dep = state.renderedItemsById.get(badge.dataset.depId);
    if (!dep) return;
    const matchedStop = findStopForDeparture(dep);
    ensureMapModule().then((mc) => {
      mc.showRouteForDeparture({
        line: dep.line,
        category: dep.category || '',
        direction: dep.direction || '',
        stopName: dep.stopName || (matchedStop && matchedStop.name) || '',
        stopLat: matchedStop && Number.isFinite(matchedStop.lat) ? matchedStop.lat : (state.coords ? state.coords.lat : NaN),
        stopLon: matchedStop && Number.isFinite(matchedStop.lon) ? matchedStop.lon : (state.coords ? state.coords.lon : NaN),
        journeyDetailRef: dep.journeyDetailRef || '',
        effectiveMs: Number.isFinite(dep.effectiveMs) ? dep.effectiveMs : null,
        scheduledMs: Number.isFinite(dep.scheduledMs) ? dep.scheduledMs : null,
        delayMin: Number.isFinite(dep.delayMin) ? dep.delayMin : 0,
      });
    });
  });

  // Event delegation for nearby stop chips
  dom.stopsList.addEventListener('click', (ev) => {
    const btn = ev.target && ev.target.closest ? ev.target.closest('.stop-chip-btn[data-stop-id]') : null;
    if (!btn) return;
    switchTab('map', { openStopId: btn.dataset.stopId });
  });

  // Accessible tablist click + Arrow/Home/End keyboard navigation
  const tabs = [dom.tabDepartures, dom.tabMap].filter(Boolean);
  if (dom.tabDepartures) {
    dom.tabDepartures.addEventListener('click', () => switchTab('departures'));
  }
  if (dom.tabMap) {
    dom.tabMap.addEventListener('click', () => switchTab('map'));
  }
  if (dom.viewTabs) {
    dom.viewTabs.addEventListener('keydown', (ev) => {
      const idx = tabs.indexOf(document.activeElement);
      if (idx === -1) return;
      let nextIdx = -1;
      if (ev.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
      else if (ev.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
      else if (ev.key === 'Home') nextIdx = 0;
      else if (ev.key === 'End') nextIdx = tabs.length - 1;
      if (nextIdx === -1) return;

      ev.preventDefault();
      const targetTab = tabs[nextIdx];
      targetTab.focus();
      switchTab(targetTab.dataset.tab);
    });
  }

  if (dom.btnMapBack) {
    dom.btnMapBack.addEventListener('click', () => {
      switchTab('departures');
    });
  }
  if (dom.btnMapRecenter) {
    dom.btnMapRecenter.addEventListener('click', () => {
      ensureMapModule().then((mc) => mc.recenter());
    });
  }
  if (dom.btnRouteFit) {
    dom.btnRouteFit.addEventListener('click', () => {
      if (mapController) mapController.fitActiveRoute();
    });
  }
  if (dom.btnRouteClear) {
    dom.btnRouteClear.addEventListener('click', () => {
      if (mapController) mapController.clearActiveRoute();
      switchTab('departures');
    });
  }

  window.addEventListener('popstate', (ev) => {
    if (ignorePopstatePending) {
      ignorePopstatePending = false;
      return;
    }
    const isMapState = Boolean(ev.state && ev.state.liveafgangeView === 'map');
    if (isMapState && state.activeTab !== 'map') {
      mapHistoryPushed = true;
      switchTab('map', { fromPopstate: true });
    } else if (!isMapState && state.activeTab === 'map') {
      mapHistoryPushed = false;
      switchTab('departures', { fromPopstate: true });
    }
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if (state.activeTab !== 'map' || !MOBILE_MAP_MQ.matches) return;
    if (dom.settingsPanel && dom.settingsPanel.open) return;
    if (document.querySelector('#stops-map .leaflet-popup')) return;
    switchTab('departures');
  });

  if (typeof MOBILE_MAP_MQ.addEventListener === 'function') {
    MOBILE_MAP_MQ.addEventListener('change', () => {
      if (state.activeTab === 'map' && mapController && typeof mapController.invalidateSize === 'function') {
        mapController.invalidateSize();
      }
    });
  }

  dom.btnSettingsToggle.addEventListener('click', () => toggleSettings());
  dom.btnSettingsClose.addEventListener('click', () => toggleSettings(false));
  dom.btnModeIndicator.addEventListener('click', () => toggleSettings(true));
  dom.btnOpenPresets.addEventListener('click', () => toggleSettings(true));

  if (dom.btnToggleKey) {
    dom.btnToggleKey.addEventListener('click', () => {
      const showing = dom.inputApiKey.type === 'text';
      dom.inputApiKey.type = showing ? 'password' : 'text';
      dom.btnToggleKey.setAttribute('aria-pressed', String(!showing));
      dom.btnToggleKey.setAttribute('aria-label', showing ? 'Vis API-nøgle' : 'Skjul API-nøgle');
      dom.btnToggleKey.textContent = showing ? 'Vis' : 'Skjul';
    });
  }

  dom.btnLocate.addEventListener('click', () => locateWithGPS(false));
  dom.btnRefresh.addEventListener('click', () => {
    state.demoAnchorMs = Date.now();
    refreshDepartures({ userInitiated: true });
  });

  dom.selectRadius.addEventListener('change', () => {
    const rawVal = dom.selectRadius.value;
    if (rawVal === NT_AREA_VALUE) {
      state.radius = NT_AREA_VALUE;
      safeStorageSet(STORAGE_KEYS.radius, NT_AREA_VALUE);
      if (state.activePresetId) {
        state.activePresetId = null;
        updatePresetButtonsUI();
      }
      if (mapController) {
        mapController.onRadiusChanged({ resetOverview: true });
      }
      updateConstraintsUI();
      switchTab('map');
      return;
    }

    const nextRadius = Number(rawVal);
    if (!ALLOWED_RADII.includes(nextRadius)) return;
    state.radius = nextRadius;
    safeStorageSet(STORAGE_KEYS.radius, String(nextRadius));
    if (mapController) {
      mapController.onRadiusChanged({ resetOverview: false });
    }
    if (state.activePresetId) {
      state.activePresetId = null;
      updatePresetButtonsUI();
    }
    updateConstraintsUI();
    updateDocumentTitle();
    if (state.coords) {
      refreshDepartures({ userInitiated: true });
    } else {
      renderBoard();
      renderStops();
    }
  });

  dom.selectDuration.addEventListener('change', () => {
    const nextDuration = Number(dom.selectDuration.value);
    if (!ALLOWED_DURATIONS.includes(nextDuration)) return;
    state.duration = nextDuration;
    safeStorageSet(STORAGE_KEYS.duration, String(nextDuration));
    updateConstraintsUI();
    if (state.coords) {
      refreshDepartures({ userInitiated: true });
    } else {
      renderBoard();
    }
  });

  dom.selectSort.addEventListener('change', () => {
    state.sort = dom.selectSort.value === 'platform' ? 'platform' : 'time';
    safeStorageSet(STORAGE_KEYS.sort, state.sort);
    updateConstraintsUI();
    renderBoard({ isTick: false });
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
        userInitiated: true,
      });
    });
  }

  const handleSourceChange = (sourceValue) => {
    state.source = sourceValue;
    safeStorageSet(STORAGE_KEYS.source, sourceValue);
    updateModeUI();
    refreshDepartures({ userInitiated: true });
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
    safeStorageSet(STORAGE_KEYS.apiKey, state.apiKey);
    if (state.apiKey) {
      state.source = 'api2';
      safeStorageSet(STORAGE_KEYS.source, 'api2');
    } else if (state.source === 'api2' && !state.hasServerKey) {
      state.source = 'live';
      safeStorageSet(STORAGE_KEYS.source, 'live');
    }
    updateModeUI();
    refreshDepartures({ userInitiated: true });
  });

  dom.manualCoordsForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const lat = Number(dom.inputLat.value);
    const lon = Number(dom.inputLon.value);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    state.demoAnchorMs = Date.now();
    setPosition({ lat, lon, label: 'Manuel GPS-position', isGps: false, userInitiated: true });
    toggleSettings(false);
  });
}

function startTimers() {
  const updateClock = () => {
    if (document.hidden) return;
    dom.headerClock.textContent = formatClock(new Date());
  };
  updateClock();
  setInterval(updateClock, 1000);

  setInterval(() => {
    if (!document.hidden && state.departures.length > 0) {
      renderBoard({ isTick: true });
    } else if (!document.hidden && state.activeTab === 'map' && mapController && mapController.hasActiveRoute()) {
      mapController.refreshCountdownInOpenPopup();
    }
  }, TICK_INTERVAL_MS);

  setInterval(() => {
    if (!document.hidden && state.coords && !state.isLoading) {
      refreshDepartures({ userInitiated: false });
    }
  }, AUTO_REFRESH_MS);

  // Immediately refresh clock, countdown and stale data when user returns to tab/PWA
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    dom.headerClock.textContent = formatClock(new Date());
    if (state.departures.length > 0) {
      renderBoard({ isTick: true });
    } else if (state.activeTab === 'map' && mapController && mapController.hasActiveRoute()) {
      mapController.refreshCountdownInOpenPopup();
    }
    const ageMs = state.lastFetchedAt ? Date.now() - state.lastFetchedAt.getTime() : Infinity;
    if (state.coords && !state.isLoading && ageMs > STALE_AFTER_RESUME_MS) {
      refreshDepartures({ userInitiated: false });
    }
  });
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
  initDialogLightDismissFallback();
  updateConstraintsUI();
  updateDocumentTitle();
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

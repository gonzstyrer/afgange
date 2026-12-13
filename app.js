(() => {
  'use strict';

  const MAX_RADIUS_METERS = 50;
  const MAX_MINUTES_AHEAD = 20;
  // Rejseplanen API 2.0 product bitmask: 32 (Bus) + 64 (ExpressBus / X-bus) + 128 (NightBus)
  const BUS_PRODUCTS_BITMASK = 224;
  const TICK_INTERVAL_MS = 10_000;
  const AUTO_REFRESH_MS = 60_000;

  const STORAGE_KEYS = {
    theme: 'afgange_theme',
    apiKey: 'afgange_rejseplanen_key',
    source: 'afgange_data_source',
  };

  // Application State
  const state = {
    source: localStorage.getItem(STORAGE_KEYS.source) || 'demo',
    apiKey: localStorage.getItem(STORAGE_KEYS.apiKey) || '',
    hasServerProxy: false,
    hasServerKey: false,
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
    lastUpdated: document.getElementById('last-updated'),
    sourceDemo: document.getElementById('source-demo'),
    sourceLive: document.getElementById('source-live'),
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

  function parseRejseplanenDateTime(dateStr, timeStr) {
    if (!dateStr || !timeStr) return null;
    const dateParts = String(dateStr).split('-').map(Number);
    const timeParts = String(timeStr).split(':').map(Number);
    if (dateParts.length !== 3 || timeParts.length < 2) return null;
    const [year, month, day] = dateParts;
    const [hour, minute, second = 0] = timeParts;
    const d = new Date(year, month - 1, day, hour, minute, second);
    return Number.isNaN(d.getTime()) ? null : d;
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

  function getBusBadgeClass(line) {
    const upper = String(line).toUpperCase().trim();
    if (upper.endsWith('X')) return 'type-x';
    if (upper.endsWith('A')) return 'type-a';
    if (upper.endsWith('S') || upper.endsWith('C')) return 'type-s';
    if (upper.endsWith('N')) return 'type-night';
    return 'type-std';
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
    const isLive = state.source === 'live';
    dom.modeLabel.textContent = isLive ? 'Rejseplanen Live' : 'Demo';
    dom.btnModeIndicator.classList.toggle('is-live', isLive);
    dom.sourceDemo.checked = !isLive;
    dom.sourceLive.checked = isLive;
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
  // Data Fetching: Demo Mode & Rejseplanen API 2.0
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
        name: 'Stoppested A (Nordgående)',
        lat: lat + 0.00014,
        lon: lon + 0.00010,
        routes: [
          { line: '1A', direction: 'Centrum / Banegården', offsetMin: 2, delayMin: 0 },
          { line: '14', direction: 'Nordbyen', offsetMin: 6, delayMin: 1 },
          { line: '200S', direction: 'Station Nord', offsetMin: 13, delayMin: 0 },
          { line: '1A', direction: 'Centrum / Banegården', offsetMin: 25, delayMin: 0 }, // >20 min excluded
        ],
      },
      {
        id: 'demo-stop-2',
        name: 'Stoppested B (Sydgående)',
        lat: lat - 0.00031,
        lon: lon - 0.00019,
        routes: [
          { line: '42', direction: 'Sydhavnen', offsetMin: 4, delayMin: 0 },
          { line: '910X', direction: 'Rutebilstationen', offsetMin: 11, delayMin: 2 },
          { line: '42', direction: 'Sydhavnen', offsetMin: 19, delayMin: 0 },
        ],
      },
      {
        id: 'demo-stop-far',
        name: 'Stoppested C (uden for 50 m)',
        lat: lat + 0.00066,
        lon: lon,
        routes: [
          { line: '18', direction: 'Østbyen', offsetMin: 1, delayMin: 0 },
        ],
      },
    ].map((stop) => ({
      ...stop,
      dist: haversineMeters(lat, lon, stop.lat, stop.lon),
    }));

    const stopsInRange = candidateStops
      .filter((s) => s.dist <= MAX_RADIUS_METERS)
      .sort((a, b) => a.dist - b.dist);

    const departures = [];
    for (const stop of stopsInRange) {
      for (const route of stop.routes) {
        const scheduledMs = state.demoAnchorMs + route.offsetMin * 60_000;
        const effectiveMs = scheduledMs + (route.delayMin || 0) * 60_000;
        departures.push({
          id: `${stop.id}-${route.line}-${route.offsetMin}`,
          line: route.line,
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

  async function fetchFromServerProxy(lat, lon) {
    const params = new URLSearchParams({
      lat: String(lat),
      lon: String(lon),
      radius: String(MAX_RADIUS_METERS),
      duration: String(MAX_MINUTES_AHEAD),
    });
    const headers = {};
    if (state.apiKey) {
      headers['X-Rejseplanen-Key'] = state.apiKey;
    }

    const response = await fetch(`/api/departures?${params.toString()}`, { headers });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || `Serverfejl (${response.status})`);
    }
    return data;
  }

  async function fetchDirectlyFromRejseplanen(lat, lon) {
    if (!state.apiKey) {
      throw new Error('Indtast din Rejseplanen API 2.0 nøgle (accessId) under Indstillinger for at hente live afgange.');
    }

    const base = 'https://www.rejseplanen.dk/api';
    const stopsParams = new URLSearchParams({
      accessId: state.apiKey,
      originCoordLat: lat.toFixed(6),
      originCoordLong: lon.toFixed(6),
      r: String(MAX_RADIUS_METERS),
      products: String(BUS_PRODUCTS_BITMASK),
      maxNo: '15',
      format: 'json',
      lang: 'da',
    });

    const stopsRes = await fetch(`${base}/location.nearbystops?${stopsParams.toString()}`);
    if (!stopsRes.ok) {
      throw new Error(`Rejseplanen svarede med HTTP ${stopsRes.status}. Tjek din API-nøgle.`);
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
      .filter((s) => Number.isFinite(s.dist) && s.dist <= MAX_RADIUS_METERS)
      .sort((a, b) => a.dist - b.dist);

    if (stops.length === 0) {
      return { stops: [], departures: [] };
    }

    const boardRequests = stops.map(async (stop) => {
      const boardParams = new URLSearchParams({
        accessId: state.apiKey,
        id: stop.id,
        duration: String(MAX_MINUTES_AHEAD),
        products: String(BUS_PRODUCTS_BITMASK),
        maxJourneys: '30',
        format: 'json',
        lang: 'da',
      });
      const res = await fetch(`${base}/departureBoard?${boardParams.toString()}`);
      if (!res.ok) return [];
      const json = await res.json();
      const rawDeps = json.Departure || (json.DepartureBoard && json.DepartureBoard.Departure) || [];
      const list = Array.isArray(rawDeps) ? rawDeps : [rawDeps];

      return list
        .filter((dep) => dep && isBusDeparture(dep))
        .map((dep, idx) => {
          const schedDate = parseRejseplanenDateTime(dep.date, dep.time);
          const rtDate = parseRejseplanenDateTime(dep.rtDate || dep.date, dep.rtTime);
          const effectiveDate = rtDate || schedDate;
          if (!effectiveDate) return null;

          const delayMin = schedDate && rtDate
            ? Math.round((rtDate.getTime() - schedDate.getTime()) / 60_000)
            : 0;

          return {
            id: `${stop.id}-${dep.JourneyDetailRef?.ref || idx}-${dep.time}`,
            line: cleanBusLine(dep),
            direction: dep.direction || 'Ukendt retning',
            stopName: dep.stop || stop.name,
            stopDist: stop.dist,
            scheduledMs: schedDate ? schedDate.getTime() : effectiveDate.getTime(),
            effectiveMs: effectiveDate.getTime(),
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
          'Demo-tilstand viser simulerede busafgange ved din GPS-position. Skift til Rejseplanen API 2.0 under Indstillinger for rigtige afgange.',
          'info'
        );
      } else {
        showNotice('');
        if (state.hasServerProxy) {
          result = await fetchFromServerProxy(lat, lon);
        } else {
          result = await fetchDirectlyFromRejseplanen(lat, lon);
        }
      }

      state.stops = (result.stops || []).filter((s) => s.dist <= MAX_RADIUS_METERS);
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

  function getFilteredSortedDepartures(nowMs = Date.now()) {
    return state.departures
      .map((dep) => {
        const diffMs = dep.effectiveMs - nowMs;
        const minutesUntil = Math.floor(diffMs / 60_000);
        return {
          ...dep,
          diffMs,
          minutesUntil,
        };
      })
      .filter((dep) =>
        dep.stopDist <= MAX_RADIUS_METERS &&
        dep.diffMs >= -30_000 &&
        dep.minutesUntil <= MAX_MINUTES_AHEAD
      )
      .sort((a, b) => a.effectiveMs - b.effectiveMs || a.stopDist - b.stopDist);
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
      dom.departuresList.innerHTML = '';
      dom.emptyState.hidden = false;
      if (!state.coords) {
        dom.emptyTitle.textContent = 'Venter på GPS-position';
        dom.emptyDescription.textContent =
          'Klik på "Brug min GPS" eller indtast en GPS-position manuelt for at se busafgange inden for 50 meter.';
      } else if (state.stops.length === 0) {
        dom.emptyTitle.textContent = 'Ingen busstoppesteder inden for 50 m';
        dom.emptyDescription.textContent =
          'Der blev ikke fundet busstoppesteder tættere end 50 meter på den valgte GPS-position.';
      } else {
        dom.emptyTitle.textContent = 'Ingen busafgange de næste 20 min';
        dom.emptyDescription.textContent =
          `Der er fundet ${state.stops.length} stoppested(er) inden for 50 m, men ingen busafgange inden for de næste 20 minutter.`;
      }
      return;
    }

    dom.emptyState.hidden = true;
    const fragment = document.createDocumentFragment();

    items.forEach((dep, index) => {
      const li = document.createElement('li');
      const mins = Math.max(0, dep.minutesUntil);
      const isNext = index === 0;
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
      badge.className = `bus-badge ${getBusBadgeClass(dep.line)}`;
      badge.textContent = dep.line;
      badge.setAttribute('aria-label', `Bus ${dep.line}`);

      const details = document.createElement('div');
      details.className = 'departure-details';

      const direction = document.createElement('div');
      direction.className = 'departure-direction';
      direction.textContent = `mod ${dep.direction}`;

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
      li.textContent = state.coords ? 'Ingen stoppesteder inden for 50 m' : 'Ingen GPS-position valgt endnu';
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

  function setPosition({ lat, lon, accuracy = null, label = null, isGps = false }) {
    state.coords = { lat, lon, accuracy, label, isGps };
    dom.locationName.textContent = label || (isGps ? 'Din GPS-position' : 'Manuel GPS-position');
    dom.coordsDisplay.textContent = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
    dom.gpsAccuracy.textContent = accuracy != null
      ? `±${Math.round(accuracy)} m præcision`
      : 'Manuel position';
    dom.inputLat.value = lat.toFixed(5);
    dom.inputLon.value = lon.toFixed(5);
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
      if (state.hasServerKey && !localStorage.getItem(STORAGE_KEYS.source)) {
        state.source = 'live';
      }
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

    dom.btnSaveKey.addEventListener('click', () => {
      state.apiKey = dom.inputApiKey.value.trim();
      localStorage.setItem(STORAGE_KEYS.apiKey, state.apiKey);
      if (state.apiKey) {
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

  async function init() {
    initTheme();
    bindEvents();
    startTimers();
    await detectServerProxy();
    updateModeUI();
    locateWithGPS(true);
  }

  init();
})();

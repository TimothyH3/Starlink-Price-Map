/**
 * Starlink Regional Service Cost & Surcharge Map Engine
 * tjhansen.net / Starlink Service Cost Map
 */

(function () {
  'use strict';

  const DEFAULT_WORKER_URL = 'https://starlink-surcharge-worker.starlink-surcharge-map.workers.dev/api/check-fee';

  function isSafeWorkerEndpoint(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
      const u = new URL(rawUrl);
      if (u.protocol === 'https:') {
        return u.hostname === 'tjhansen.net' || u.hostname.endsWith('.workers.dev');
      }
      if (u.protocol === 'http:') {
        return u.hostname === 'localhost' || u.hostname === '127.0.0.1';
      }
      return false;
    } catch (e) {
      return false;
    }
  }

  function escapeHtml(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Config: Override with window.STARLINK_CONFIG or localStorage if present
  let savedWorkerUrl = localStorage.getItem('starlink_worker_url');
  if (savedWorkerUrl && savedWorkerUrl.includes('tjhansen.workers.dev')) {
    savedWorkerUrl = DEFAULT_WORKER_URL;
    localStorage.setItem('starlink_worker_url', savedWorkerUrl);
  }
  if (savedWorkerUrl && !isSafeWorkerEndpoint(savedWorkerUrl)) {
    localStorage.removeItem('starlink_worker_url');
    savedWorkerUrl = null;
  }

  const runtimeCfg = window.STARLINK_CONFIG || {};
  const configuredWorkerUrl = isSafeWorkerEndpoint(runtimeCfg.WORKER_API_URL) ? runtimeCfg.WORKER_API_URL : '';

  const CONFIG = {
    SUPABASE_URL: typeof runtimeCfg.SUPABASE_URL === 'string' && runtimeCfg.SUPABASE_URL.startsWith('https://') ? runtimeCfg.SUPABASE_URL : '',
    SUPABASE_ANON_KEY: typeof runtimeCfg.SUPABASE_ANON_KEY === 'string' ? runtimeCfg.SUPABASE_ANON_KEY : '',
    WORKER_API_URL: savedWorkerUrl || configuredWorkerUrl || DEFAULT_WORKER_URL
  };

  // State Management
  let map = null;
  let hexBaseLayer = null;
  let hexHaloLayer = null;
  let baseTileLayer = null;
  let refTileLayer = null;
  let activeRadarPin = null;
  let activeSelectionHex = null;
  let sharedCellTooltip = null;
  let hoverCursorLatLng = null;
  let hoveredCellKey = null;
  let hoverRafId = 0;
  let modeFadeStart = 0;
  let macroFadeStart = 0;
  let macroStatsMeta = null;
  let fallbackAllPointsLoaded = false;
  let selectionRequestSeq = 0;

  const indexedCells = new Map();
  const loadedRegionChunks = new Set();
  const inFlightRegionChunks = new Set();

  let surchargePoints = [];
  let surchargeMacroHexes = [];
  let surchargeMegaHexes = [];
  let surchargeGigaHexes = [];
  let currentlyInspected = null;

  const STATUS_FROM_CODE = ['discounted', 'standard', 'congested', 'high_demand', 'sold_out'];
  const THEME_STORAGE_KEY = 'portfolio-theme-mode';
  const LOWEST_HEX_ZOOM = 7; // Zoom threshold where Res 5 individual cells layer renders
  const CELL_FADE_MS = 380;
  const MODE_FADE_MS = 220;
  const DEG2RAD = Math.PI / 180;
  const FOUR_PI = 4 * Math.PI;
  const LIVE_CHECK_MAINTENANCE = false;
  const CLIENT_VERSION = '2.24.0';
  const CHUNK_BATCH_SIZE = 10;
  const CHUNK_MAX_CONCURRENCY = 2;
  const LIVE_DIRTY_STORAGE_KEY = 'starlink_live_dirty_until';

  function isLiveDirtyWindow() {
    try {
      const until = Number(sessionStorage.getItem(LIVE_DIRTY_STORAGE_KEY) || 0);
      return Number.isFinite(until) && until > Date.now();
    } catch (e) {
      return false;
    }
  }

  function markLiveDirtyWindow() {
    try {
      sessionStorage.setItem(LIVE_DIRTY_STORAGE_KEY, String(Date.now() + 180000));
    } catch (e) {}
  }

  function getApiFetchInit() {
    return isLiveDirtyWindow() ? { cache: 'no-store' } : {};
  }

  function appendDirtyBypassParam(url) {
    if (!isLiveDirtyWindow()) return url;
    return url + (url.includes('?') ? '&' : '?') + `_ts=${Date.now()}`;
  }
  let lastTouchInteractionAt = 0;
  let isMobileDetailsExpanded = false;

  function getDeviceCategory() {
    const w = window.innerWidth || document.documentElement.clientWidth || 1024;
    if (w <= 768) return 'mobile';
    if (w <= 1024) return 'tablet';
    return 'desktop';
  }

  function trackMapEvent(eventName, metric) {
    try {
      const endpoint = `${getWorkerOrigin()}/api/track`;
      const json = JSON.stringify({
        site: 'starlink-map',
        events: [{
          event: eventName,
          metric: metric || 'default',
          ref: document.referrer || ''
        }]
      });
      if (navigator.sendBeacon) {
        const blob = new Blob([json], { type: 'text/plain;charset=UTF-8' });
        if (navigator.sendBeacon(endpoint, blob)) return;
      }
      if (window.fetch) {
        fetch(endpoint, {
          method: 'POST',
          body: json,
          keepalive: true,
          mode: 'cors'
        }).catch(() => {});
      }
    } catch (e) {}
  }

  function isMobileViewport() {
    return window.innerWidth <= 768;
  }

  function isCoarsePointer() {
    return !!(window.matchMedia && window.matchMedia('(hover: none) and (pointer: coarse)').matches);
  }

  function closeRegionsMenu() {
    const container = document.getElementById('regions-dropdown-container');
    const trigger = document.getElementById('btn-regions-menu');
    if (container) container.classList.remove('open');
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
  }

  function dismissSearchUI(blurInput) {
    const dropdown = document.getElementById('search-dropdown');
    if (dropdown) dropdown.className = 'search-dropdown';
    if (blurInput) {
      const searchBox = document.getElementById('search-input');
      if (searchBox && document.activeElement === searchBox) {
        searchBox.blur();
      }
    }
  }

  function getWorkerOrigin() {
    try {
      return new URL(CONFIG.WORKER_API_URL).origin;
    } catch (e) {
      return 'https://starlink-surcharge-worker.starlink-surcharge-map.workers.dev';
    }
  }

  async function checkForAppUpdate() {
    try {
      const resp = await fetch(`${getWorkerOrigin()}/api/client-version?ts=${Date.now()}`, {
        cache: 'no-store'
      });
      if (!resp.ok) return;
      const data = await resp.json();
      if (data && data.version && data.version !== CLIENT_VERSION) {
        try {
          if (sessionStorage.getItem('starlink_reloaded_v') === data.version) return;
          sessionStorage.setItem('starlink_reloaded_v', data.version);
        } catch (e) {}
        const url = new URL(window.location.href);
        url.searchParams.set('_v', data.version);
        window.location.replace(url.toString());
      }
    } catch (e) {}
  }
  const ESRI_TILES = {
    dark: {
      base: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
      ref: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}'
    },
    light: {
      base: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}',
      ref: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}'
    }
  };

  function getSavedTheme() {
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      if (saved === 'light' || saved === 'dark') return saved;
      if (saved === 'auto' && window.matchMedia) {
        return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      }
    } catch (e) {}
    return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  }

  let currentTheme = getSavedTheme();

  function getHexStrokeColor() {
    return currentTheme === 'light' ? '#1e293b' : '#ffffff';
  }

  function applyTheme(theme, persist = false) {
    currentTheme = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', currentTheme);
    if (persist) {
      try { localStorage.setItem(THEME_STORAGE_KEY, currentTheme); } catch (e) {}
    }

    const themeBtn = document.getElementById('theme-toggle-btn');
    if (themeBtn) {
      themeBtn.setAttribute('aria-checked', currentTheme === 'dark' ? 'true' : 'false');
      themeBtn.setAttribute('title', `Switch to ${currentTheme === 'dark' ? 'Light' : 'Dark'} Mode`);
    }

    const urls = ESRI_TILES[currentTheme];
    if (baseTileLayer && typeof baseTileLayer.setUrl === 'function') {
      baseTileLayer.setUrl(urls.base);
    }
    if (refTileLayer && typeof refTileLayer.setUrl === 'function') {
      refTileLayer.setUrl(urls.ref);
    }

    if (map && hexBaseLayer) {
      renderMarkers();
    }

    if (activeSelectionHex && currentlyInspected && currentlyInspected.status !== 'out_of_bounds') {
      const monoStroke = currentTheme === 'light' ? '#000000' : '#ffffff';
      activeSelectionHex.setStyle({
        color: monoStroke,
        fillColor: monoStroke
      });
    }
  }

  // Format currency with cents only if needed
  function formatMoney(val) {
    if (val === null || val === undefined || isNaN(val)) return '$0';
    const num = Number(val);
    return num % 1 === 0 ? `$${num.toFixed(0)}` : `$${num.toFixed(2)}`;
  }

  // Clean address helper: extract city/state/region and strip specific street address numbers, suites, zip codes
  function cleanLocationName(raw) {
    if (!raw || typeof raw !== 'string') return 'US Coordinate';
    let s = raw.trim();
    // Remove country indicator
    s = s.replace(/,\s*(United States of America|United States|USA|US)$/i, '');
    // Remove zip code
    s = s.replace(/\s+\d{5}(-\d{4})?$/, '');

    // Keep coordinate, loading placeholder, or relative area strings as-is
    if (/loading|coordinate|area near/i.test(s) || /^-?\d+\.\d+/.test(s)) {
      return s;
    }

    const parts = s.split(',').map(p => p.trim()).filter(Boolean);
    if (parts.length >= 3) {
      const state = parts[parts.length - 1].replace(/\s+\d{5}(-\d{4})?$/, '').trim();
      const city = parts[parts.length - 2].trim();
      return `${city}, ${state}`;
    } else if (parts.length === 2) {
      let p0 = parts[0];
      let p1 = parts[1].replace(/\s+\d{5}(-\d{4})?$/, '').trim();
      if (/^\d+\s+/.test(p0)) {
        p0 = p0.replace(/^\d+[\w\s.-]+?\s+(Ave|St|Street|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Way|Ct|Court|Ln|Lane)\b/i, '').trim() || p0;
      }
      return `${p0}, ${p1}`;
    }
    return s;
  }

  // Haversine Distance (km)
  function haversineKm(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  // Official Starlink Map Spatial Index (Uber H3 Resolution 5)
  // Starlink schedules spot beams, capacity, and official map availability using H3 Res 5 (~252 km² cells)
  const STARLINK_H3_RES = 5;

  function getH3Cell(lat, lng) {
    if (typeof h3 !== 'undefined' && (h3.latLngToCell || h3.geoToH3)) {
      try {
        const cellId = h3.latLngToCell ? h3.latLngToCell(lat, lng, STARLINK_H3_RES) : h3.geoToH3(lat, lng, STARLINK_H3_RES);
        const center = h3.cellToLatLng ? h3.cellToLatLng(cellId) : h3.h3ToGeo(cellId);
        const boundary = h3.cellToBoundary ? h3.cellToBoundary(cellId) : h3.h3ToGeoBoundary(cellId);
        return {
          cellId,
          cellKey: cellId,
          centerLat: center[0],
          centerLng: center[1],
          boundary: boundary, // Exact 6 [lat, lng] vertices matching official Starlink map
          isH3: true
        };
      } catch (e) {
        console.warn('H3 indexing error:', e);
      }
    }

    // Geodesic regular hexagon fallback (~11.35 km circumradius matching H3 Res 5)
    const fallbackCoords = getHexagonLatLngs(lat, lng, 11.35);
    return {
      cellId: `${Math.round(lat * 100)}_${Math.round(lng * 100)}`,
      cellKey: `${Math.round(lat * 100)}_${Math.round(lng * 100)}`,
      centerLat: lat,
      centerLng: lng,
      boundary: fallbackCoords,
      isH3: false
    };
  }

  function snapToHexGrid(lat, lng) {
    return getH3Cell(lat, lng);
  }

  // Geographic boundary validation: Great Lakes & Contiguous US (matching backend CONUS boundaries)
  const GREAT_LAKES_POLYGONS = [
    [
      [46.75, -92.05], [47.0, -91.65], [47.4, -91.0], [47.9, -90.0], [48.0, -89.4],
      [48.3, -89.2], [48.8, -88.5], [49.0, -88.0], [48.8, -87.0], [48.8, -86.2],
      [48.0, -85.2], [47.5, -84.8], [46.85, -84.6], [46.78, -85.0], [46.72, -85.85],
      [46.56, -86.55], [46.62, -87.36], [46.92, -87.85], [47.42, -88.0], [47.42, -88.5],
      [47.05, -88.65], [46.84, -89.4], [46.75, -90.8], [46.75, -92.05]
    ],
    [
      [41.62, -87.20], [41.75, -87.50], [41.88, -87.60], [42.05, -87.66], [42.50, -87.80],
      [43.00, -87.88], [43.50, -87.75], [44.00, -87.60], [44.50, -87.45], [45.30, -87.00],
      [45.85, -87.00], [46.00, -86.50], [46.10, -85.70], [45.80, -84.75], [45.50, -84.95],
      [45.00, -85.40], [44.20, -86.35], [43.20, -86.35], [42.20, -86.45], [41.75, -86.85],
      [41.62, -87.20]
    ],
    [
      [43.0, -82.4], [43.5, -82.5], [44.0, -83.0], [44.5, -83.4], [45.4, -83.5],
      [45.9, -84.3], [46.1, -84.1], [46.4, -83.7], [46.1, -82.5], [46.0, -81.0],
      [45.4, -80.4], [44.7, -79.8], [44.4, -80.5], [44.0, -81.7], [43.2, -82.0],
      [43.0, -82.4]
    ],
    [
      [41.4, -82.8], [41.6, -83.4], [41.9, -83.2], [42.0, -82.6], [42.3, -81.8],
      [42.7, -80.8], [42.9, -79.0], [42.8, -78.9], [42.5, -79.5], [42.1, -80.2],
      [41.7, -81.4], [41.4, -82.4], [41.4, -82.8]
    ],
    [
      [43.3, -79.8], [43.6, -79.5], [43.8, -78.8], [44.0, -77.8], [44.2, -76.5],
      [44.0, -76.3], [43.6, -76.3], [43.3, -77.0], [43.2, -77.8], [43.2, -79.2],
      [43.3, -79.8]
    ]
  ];

  const CONUS_BOUNDARY_POLYGON = [
    [49.0, -124.8], [49.0, -95.15], [49.38, -95.15], [48.0, -89.5], [47.5, -88.0],
    [46.5, -84.3], [45.4, -83.4], [43.0, -82.42], [42.58, -82.58], [42.33, -83.04], [42.05, -83.14],
    [41.7, -83.4], [41.7, -82.7], [42.2, -81.2], [42.9, -78.9], [43.26, -79.06], [43.35, -78.5],
    [44.0, -76.3], [45.0, -74.8], [45.0, -71.5], [47.46, -69.2], [47.0, -67.8],
    [44.8, -66.9], [43.5, -70.2], [42.0, -70.0], [41.1, -72.0], [40.5, -73.8],
    [38.8, -74.8], [36.9, -75.8], [35.2, -75.4], [33.9, -77.8], [32.0, -80.8],
    [30.4, -81.3], [28.4, -80.4], [26.7, -79.9], [25.7, -80.0], [24.8, -80.5],
    [24.4, -81.9], [25.2, -81.4], [26.5, -82.1], [27.9, -82.9], [29.8, -83.8],
    [30.0, -85.7], [30.4, -87.5], [30.2, -88.1], [29.0, -89.4], [29.7, -93.9],
    [29.3, -94.9], [28.3, -96.6], [27.8, -97.5], [25.8, -97.1], [26.3, -99.0],
    [27.5, -99.6], [29.3, -101.0], [29.0, -103.6], [29.6, -104.5], [31.3, -105.7], [31.78, -106.6],
    [31.33, -108.6], [31.33, -111.1], [32.4, -114.9], [32.5, -116.1], [32.5, -117.2],
    [34.0, -118.6], [34.5, -120.6], [36.6, -122.0], [37.8, -122.6], [40.4, -124.5],
    [42.0, -124.5], [46.2, -124.1], [48.5, -124.8]
  ];

  const ALASKA_BOUNDARY_POLYGON = [
    [71.45, -156.6], [70.25, -148.0], [69.7, -141.0], [64.7, -141.0], [60.3, -141.0],
    [59.8, -135.4], [58.3, -133.5], [56.5, -131.5], [54.7, -129.9], [54.6, -133.5],
    [56.8, -135.8], [59.2, -139.0], [60.2, -146.5], [59.3, -151.9], [57.0, -153.5],
    [55.2, -162.5], [53.8, -166.5], [52.1, -174.5], [51.2, -179.9], [53.2, -179.9],
    [55.5, -163.0], [58.8, -161.8], [61.5, -166.2], [63.8, -165.0], [65.6, -168.1],
    [66.8, -162.5], [68.4, -166.8], [70.6, -160.0], [71.45, -156.6]
  ];

  function isInWestAleutians(lat, lng) {
    return lat >= 51.8 && lat <= 53.6 && ((lng >= 172.0 && lng <= 180.0) || (lng >= -188.0 && lng <= -180.0));
  }

  function pointInPolygon(lat, lng, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i][0], yi = poly[i][1];
      const xj = poly[j][0], yj = poly[j][1];
      const intersect = ((xi > lat) !== (xj > lat)) && (lng < (yj - yi) * (lat - xi) / (xj - xi) + yi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function isInGreatLakes(lat, lng) {
    return GREAT_LAKES_POLYGONS.some(poly => pointInPolygon(lat, lng, poly));
  }

  function isCellOutOfBounds(snapped) {
    const pts = [[snapped.centerLat, snapped.centerLng]];
    if (Array.isArray(snapped.boundary)) {
      for (const v of snapped.boundary) pts.push(v);
    }
    const allInGreatLakes = pts.every(p => isInGreatLakes(p[0], p[1]));
    const anyOnUsLand = pts.some(p =>
      !isInGreatLakes(p[0], p[1]) &&
      (pointInPolygon(p[0], p[1], CONUS_BOUNDARY_POLYGON) ||
       pointInPolygon(p[0], p[1], ALASKA_BOUNDARY_POLYGON) ||
       isInWestAleutians(p[0], p[1]))
    );
    return {
      outOfBounds: allInGreatLakes || !anyOnUsLand,
      reason: allInGreatLakes ? 'great_lakes' : 'outside_us'
    };
  }

  // Authentic pricing resolver: Base Plan + Service Price Adjustment = Total Monthly Fee
  function getPointPricing(pt) {
    const surcharge = pt.surcharge_amount || 0;
    const isUnsampled = !!pt.isUnsampled || pt.status === 'unsampled' ||
      (pt.monthly_service_fee === null && pt.total_monthly_fee === null && pt.base_service_fee === null);

    if (isUnsampled) {
      return {
        base: 120,
        adjustment: 0,
        total: 120,
        surcharge: 0,
        isUnsampled: true
      };
    }

    let base = pt.base_service_fee;
    let adj = pt.service_price_adjustment;
    let total = pt.total_monthly_fee ?? pt.monthly_service_fee;

    // Unprobed priority hotspot seeds default to standard $120/mo baseline rate so they do not falsely appear orange
    if (pt.sample_type === 'hotspot_priority' && !pt.isLiveVerified && adj === 0 && (total === 130 || total === null)) {
      total = 120;
      base = 120;
    }

    if (adj !== undefined && adj !== null) {
      adj = Number(adj);
      if (base === undefined || base === null) {
        if (total !== undefined && total !== null) {
          base = Math.round((Number(total) - adj) * 100) / 100;
        } else {
          base = 120;
        }
      }
      total = Math.round((Number(base) + adj) * 100) / 100;
    } else {
      // Derive if not provided explicitly
      if (total !== undefined && total !== null) {
        total = Number(total);
        if (base === undefined || base === null) {
          base = total >= 130 ? 130 : total <= 55 ? 55 : 120;
        }
        adj = Math.round((total - Number(base)) * 100) / 100;
      } else {
        total = pt.status === 'discounted' ? 55 : pt.status === 'congested' ? 143 : 120;
        base = total >= 130 ? 130 : total <= 55 ? 55 : 120;
        adj = Math.round((total - base) * 100) / 100;
      }
    }

    return {
      base: Number(base),
      adjustment: adj,
      total: Number(total),
      surcharge,
      isUnsampled: false
    };
  }

  // Service tiers:
  // Green: $0-55, Blue: $55-130, Orange: $130+, Red: Demand Surcharge, Purple: Unavailable
  function getTierColor(pt) {
    if (pt.status === 'sold_out') return '#c084fc'; // Purple: unavailable
    const pricing = getPointPricing(pt);
    if ((pricing.surcharge || 0) > 0) return '#ef4444'; // Red: demand surcharge
    const cost = pricing.total !== null ? pricing.total : 120;
    if (cost <= 55) return '#10b981';  // Green: $0 - $55
    if (cost < 130) return '#38bdf8'; // Blue: $55 - $130
    return '#f97316';                 // Orange: $130+
  }

  function getTierKey(pt) {
    if (pt.status === 'sold_out') return 'sold_out'; // Purple: unavailable
    const pricing = getPointPricing(pt);
    if ((pricing.surcharge || 0) > 0) return 'high_demand'; // Red: demand surcharge
    const cost = pricing.total !== null ? pricing.total : 120;
    if (cost <= 55) return 'discounted';  // Green: $0 - $55
    if (cost < 130) return 'standard';   // Blue: $55 - $130
    return 'congested';                  // Orange: $130+
  }

  // Generates geographically invariant regular hexagon coordinates (12.5 km circumradius matching Starlink cells)
  function getHexagonLatLngs(centerLat, centerLng, radiusKm = 12.5) {
    const latRad = centerLat * Math.PI / 180;
    const kmPerLat = 111.132;
    const kmPerLng = 111.320 * Math.cos(latRad);
    const coords = [];
    for (let i = 0; i < 6; i++) {
      const angleDeg = 30 + i * 60; // Pointy-topped hexagon (30, 90, 150, 210, 270, 330)
      const angleRad = angleDeg * Math.PI / 180;
      const dLat = (radiusKm * Math.sin(angleRad)) / kmPerLat;
      const dLng = (radiusKm * Math.cos(angleRad)) / kmPerLng;
      coords.push([centerLat + dLat, centerLng + dLng]);
    }
    return coords;
  }

  // No-op stub preserved for compatibility when Leaflet runs in Canvas mode
  function ensureSvgGradients() {
    return false;
  }

  // Algorithmic regional downsampling for the high-level blended gradient map
  function getMacroMeshPoints(points, minDistanceKm = 160) {
    const sorted = [...points].sort((a, b) => {
      const pricingA = getPointPricing(a);
      const pricingB = getPointPricing(b);
      const costA = pricingA.total !== null ? pricingA.total : 120;
      const costB = pricingB.total !== null ? pricingB.total : 120;
      const prioA = a.status === 'sold_out' ? 999 : costA;
      const prioB = b.status === 'sold_out' ? 999 : costB;
      return prioB - prioA;
    });

    const selected = [];
    for (const pt of sorted) {
      const tooClose = selected.some(s => haversineKm(pt.lat, pt.lng, s.lat, s.lng) < minDistanceKm);
      if (!tooClose) {
        selected.push(pt);
      }
    }
    return selected;
  }

  function formatDate(dStr) {
    if (!dStr) return 'Awaiting check';
    if (/^loading/i.test(dStr)) return dStr;
    try {
      const d = new Date(dStr);
      if (isNaN(d.getTime())) return dStr;
      const datePart = d.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric'
      });
      const timePart = d.toLocaleTimeString('en-US', {
        hour: 'numeric',
        minute: '2-digit',
        hour12: true
      });
      return `${datePart}, ${timePart}`;
    } catch (e) {
      return dStr;
    }
  }

  function easeOutCubic(t) {
    const inv = 1 - t;
    return 1 - inv * inv * inv;
  }

  function toUnitMercator(boundary) {
    if (!Array.isArray(boundary) || boundary.length < 3) return null;
    const raw0 = Number(boundary[0][1]);
    const refLng = raw0 > 165 ? raw0 - 360 : raw0;
    const out = new Float64Array(boundary.length * 2);
    for (let i = 0; i < boundary.length; i++) {
      const lat = Math.max(-85.05, Math.min(85.05, Number(boundary[i][0])));
      let lng = Number(boundary[i][1]);
      if (lng > 165) lng -= 360;
      const diff = lng - refLng;
      if (diff > 180) lng -= 360;
      else if (diff < -180) lng += 360;
      const sinLat = Math.sin(lat * DEG2RAD);
      out[i * 2] = (lng + 180) / 360;
      out[i * 2 + 1] = 0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / FOUR_PI;
    }
    return out;
  }

  function attachMacroGeometryCache(list, fadeTimestamp) {
    if (!Array.isArray(list)) return [];
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (!m.unitCoords && m.boundary) {
        m.unitCoords = toUnitMercator(m.boundary);
      }
      if (!m.fadeStart && fadeTimestamp) {
        m.fadeStart = fadeTimestamp;
      }
    }
    return list;
  }

  function traceUnitHex(ctx, unitCoords, scale, ox, oy) {
    const len = unitCoords.length;
    ctx.moveTo(unitCoords[0] * scale - ox, unitCoords[1] * scale - oy);
    for (let i = 2; i < len; i += 2) {
      ctx.lineTo(unitCoords[i] * scale - ox, unitCoords[i + 1] * scale - oy);
    }
    ctx.closePath();
  }

  function createHexCanvasLayers() {
    const BaseCanvasLayer = L.Renderer.extend({
      options: { padding: 0.35 },

      _initContainer: function () {
        const canvas = this._container = document.createElement('canvas');
        canvas.className = 'leaflet-layer starlink-hex-base-canvas';
        canvas.style.pointerEvents = 'none';
        this._ctx = canvas.getContext('2d', { alpha: true });
        this._fadeRaf = 0;
        this._pendingMoveRedraw = false;
      },

      _destroyContainer: function () {
        if (this._fadeRaf) cancelAnimationFrame(this._fadeRaf);
        this._fadeRaf = 0;
        delete this._ctx;
        L.DomUtil.remove(this._container);
        delete this._container;
      },

      getEvents: function () {
        const events = L.Renderer.prototype.getEvents.call(this);
        events.move = this._onMoveCheck;
        return events;
      },

      _onMoveCheck: function () {
        if (!this._map || !this._bounds || this._map._animatingZoom) return;
        const size = this._map.getSize();
        const viewMin = this._map.containerPointToLayerPoint([0, 0]);
        const viewMax = this._map.containerPointToLayerPoint(size);
        if (
          viewMin.x < this._bounds.min.x ||
          viewMin.y < this._bounds.min.y ||
          viewMax.x > this._bounds.max.x ||
          viewMax.y > this._bounds.max.y
        ) {
          if (!this._pendingMoveRedraw) {
            this._pendingMoveRedraw = true;
            requestAnimationFrame(() => {
              this._pendingMoveRedraw = false;
              if (this._map) this._update();
            });
          }
        }
        if (this._map.getZoom() >= LOWEST_HEX_ZOOM) {
          ensureVisibleChunks();
        }
      },

      _update: function () {
        if (!this._map || (this._map._animatingZoom && this._bounds)) return;
        L.Renderer.prototype._update.call(this);
        const b = this._bounds;
        const container = this._container;
        const size = b.getSize();
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        this._dpr = dpr;
        L.DomUtil.setPosition(container, b.min);
        const targetW = Math.max(1, Math.round(size.x * dpr));
        const targetH = Math.max(1, Math.round(size.y * dpr));
        if (container.width !== targetW || container.height !== targetH) {
          container.width = targetW;
          container.height = targetH;
          container.style.width = size.x + 'px';
          container.style.height = size.y + 'px';
        }
        this._renderZoom = this._map.getZoom();
        this._renderPixelOrigin = this._map.getPixelOrigin();
        this._draw();
      },

      redraw: function () {
        if (!this._map || this._map._animatingZoom) return;
        if (!this._bounds) {
          this._update();
        } else {
          this._draw();
        }
      },

      _draw: function () {
        if (!this._ctx || !this._map || !this._bounds) return;
        if (this._fadeRaf) {
          cancelAnimationFrame(this._fadeRaf);
          this._fadeRaf = 0;
        }

        const ctx = this._ctx;
        const b = this._bounds;
        const size = b.getSize();
        const dpr = this._dpr || 1;
        const zoom = this._renderZoom ?? this._map.getZoom();
        const pixelOrigin = this._renderPixelOrigin || this._map.getPixelOrigin();
        const scale = 256 * Math.pow(2, zoom);
        const ox = pixelOrigin.x;
        const oy = pixelOrigin.y;

        ctx.setTransform(dpr, 0, 0, dpr, -b.min.x * dpr, -b.min.y * dpr);
        ctx.clearRect(b.min.x, b.min.y, size.x, size.y);

        const now = performance.now();
        const baseAlpha = currentTheme === 'light' ? 0.42 : 0.48;
        const modeElapsed = modeFadeStart > 0 ? now - modeFadeStart : MODE_FADE_MS;
        const modeProgress = modeElapsed >= MODE_FADE_MS ? 1 : Math.max(0.05, easeOutCubic(modeElapsed / MODE_FADE_MS));

        const topLeftLL = this._map.layerPointToLatLng(b.min);
        const botRightLL = this._map.layerPointToLatLng(b.max);
        const marginLat = zoom < LOWEST_HEX_ZOOM ? 3.0 : 0.35;
        const marginLng = zoom < LOWEST_HEX_ZOOM ? 4.0 : 0.45;
        const minLat = Math.min(topLeftLL.lat, botRightLL.lat) - marginLat;
        const maxLat = Math.max(topLeftLL.lat, botRightLL.lat) + marginLat;
        const minLng = Math.min(topLeftLL.lng, botRightLL.lng) - marginLng;
        const maxLng = Math.max(topLeftLL.lng, botRightLL.lng) + marginLng;

        const settled = new Map();
        const fading = new Map();
        let hasActiveFade = modeProgress < 1;

        const addHex = (item, color) => {
          const lat = item.centerLat ?? item.lat;
          const rawLng = item.centerLng ?? item.lng;
          const lng = rawLng > 165 ? rawLng - 360 : rawLng;
          if (lat < minLat || lat > maxLat || lng < minLng || lng > maxLng) return;

          if (!item.unitCoords && item.boundary) {
            item.unitCoords = toUnitMercator(item.boundary);
          }
          if (!item.unitCoords) return;

          const fStart = item.fadeStart || 0;
          const age = fStart > 0 ? now - fStart : CELL_FADE_MS;
          if (age >= 0 && age < CELL_FADE_MS) {
            hasActiveFade = true;
            const step = Math.max(0.08, Math.round(easeOutCubic(age / CELL_FADE_MS) * 12) / 12);
            const key = `${step}|${color}`;
            let bucket = fading.get(key);
            if (!bucket) {
              bucket = { step, color, items: [] };
              fading.set(key, bucket);
            }
            bucket.items.push(item.unitCoords);
          } else {
            let list = settled.get(color);
            if (!list) {
              list = [];
              settled.set(color, list);
            }
            list.push(item.unitCoords);
          }
        };

        if (zoom <= 4) {
          const list = surchargeGigaHexes.length > 0 ? surchargeGigaHexes : (surchargeMegaHexes.length > 0 ? surchargeMegaHexes : surchargeMacroHexes);
          for (let i = 0; i < list.length; i++) addHex(list[i], list[i].color);
        } else if (zoom < LOWEST_HEX_ZOOM) {
          for (let i = 0; i < surchargeMacroHexes.length; i++) addHex(surchargeMacroHexes[i], surchargeMacroHexes[i].color);
        } else {
          for (const cell of indexedCells.values()) {
            const fillColor = cell.fillColor || (cell.fillColor = getTierColor(cell));
            addHex(cell, fillColor);
          }
        }

        // Render borderless settled hexes in <=5 batched GPU fills
        ctx.globalAlpha = baseAlpha * modeProgress;
        for (const [color, coordsList] of settled.entries()) {
          ctx.fillStyle = color;
          ctx.beginPath();
          for (let i = 0; i < coordsList.length; i++) {
            traceUnitHex(ctx, coordsList[i], scale, ox, oy);
          }
          ctx.fill();
        }

        // Render newly loaded fading-in batches
        for (const bucket of fading.values()) {
          ctx.globalAlpha = baseAlpha * modeProgress * bucket.step;
          ctx.fillStyle = bucket.color;
          ctx.beginPath();
          for (let i = 0; i < bucket.items.length; i++) {
            traceUnitHex(ctx, bucket.items[i], scale, ox, oy);
          }
          ctx.fill();
        }

        ctx.globalAlpha = 1;
        if (hasActiveFade && !this._map._animatingZoom) {
          this._fadeRaf = requestAnimationFrame(() => this._draw());
        }
      }
    });

    const HaloCanvasLayer = L.Renderer.extend({
      options: { padding: 0.15 },

      _initContainer: function () {
        const canvas = this._container = document.createElement('canvas');
        canvas.className = 'leaflet-layer starlink-hex-halo-canvas';
        canvas.style.pointerEvents = 'none';
        this._ctx = canvas.getContext('2d', { alpha: true });
      },

      _destroyContainer: function () {
        delete this._ctx;
        L.DomUtil.remove(this._container);
        delete this._container;
      },

      _update: function () {
        if (!this._map || (this._map._animatingZoom && this._bounds)) return;
        L.Renderer.prototype._update.call(this);
        const b = this._bounds;
        const container = this._container;
        const size = b.getSize();
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        this._dpr = dpr;
        L.DomUtil.setPosition(container, b.min);
        const targetW = Math.max(1, Math.round(size.x * dpr));
        const targetH = Math.max(1, Math.round(size.y * dpr));
        if (container.width !== targetW || container.height !== targetH) {
          container.width = targetW;
          container.height = targetH;
          container.style.width = size.x + 'px';
          container.style.height = size.y + 'px';
        }
        this._renderZoom = this._map.getZoom();
        this._renderPixelOrigin = this._map.getPixelOrigin();
        this._draw();
      },

      redraw: function () {
        if (!this._map || this._map._animatingZoom) return;
        if (!this._bounds) {
          this._update();
        } else {
          this._draw();
        }
      },

      _draw: function () {
        if (!this._ctx || !this._map || !this._bounds) return;
        const ctx = this._ctx;
        const b = this._bounds;
        const size = b.getSize();
        const dpr = this._dpr || 1;
        const zoom = this._renderZoom ?? this._map.getZoom();

        ctx.setTransform(dpr, 0, 0, dpr, -b.min.x * dpr, -b.min.y * dpr);
        ctx.clearRect(b.min.x, b.min.y, size.x, size.y);

        if (!hoverCursorLatLng || zoom < LOWEST_HEX_ZOOM || this._map._animatingZoom || typeof h3 === 'undefined') {
          return;
        }

        const latLngToCell = h3.latLngToCell || h3.geoToH3;
        const gridDisk = h3.gridDisk || h3.kRing;
        if (typeof latLngToCell !== 'function' || typeof gridDisk !== 'function') return;

        let cursorR5;
        let ringKeys;
        try {
          cursorR5 = latLngToCell(hoverCursorLatLng.lat, hoverCursorLatLng.lng, 5);
          ringKeys = gridDisk(cursorR5, 3);
        } catch {
          return;
        }

        const haloCells = [];
        for (let i = 0; i < ringKeys.length; i++) {
          const cell = indexedCells.get(ringKeys[i]);
          if (cell && cell.unitCoords) haloCells.push(cell);
        }
        if (haloCells.length === 0) return;

        const pixelOrigin = this._renderPixelOrigin || this._map.getPixelOrigin();
        const scale = 256 * Math.pow(2, zoom);
        const ox = pixelOrigin.x;
        const oy = pixelOrigin.y;

        const cursorPt = this._map.latLngToLayerPoint(hoverCursorLatLng);
        const refCell = haloCells[0];
        const refCenterPt = this._map.latLngToLayerPoint([refCell.centerLat, refCell.centerLng]);
        const v0x = refCell.unitCoords[0] * scale - ox;
        const v0y = refCell.unitCoords[1] * scale - oy;
        const hexRadiusPx = Math.max(8, Math.hypot(v0x - refCenterPt.x, v0y - refCenterPt.y));
        const haloRadiusPx = hexRadiusPx * 4.4;

        const rgb = currentTheme === 'light' ? '15, 23, 42' : '255, 255, 255';
        const grad = ctx.createRadialGradient(cursorPt.x, cursorPt.y, haloRadiusPx * 0.08, cursorPt.x, cursorPt.y, haloRadiusPx);
        grad.addColorStop(0.0, `rgba(${rgb}, 0.92)`);
        grad.addColorStop(0.38, `rgba(${rgb}, 0.56)`);
        grad.addColorStop(0.72, `rgba(${rgb}, 0.16)`);
        grad.addColorStop(1.0, `rgba(${rgb}, 0.0)`);

        ctx.beginPath();
        for (let i = 0; i < haloCells.length; i++) {
          traceUnitHex(ctx, haloCells[i].unitCoords, scale, ox, oy);
        }
        ctx.strokeStyle = grad;
        ctx.lineWidth = 1.9;
        ctx.lineJoin = 'round';
        ctx.stroke();

        const hovered = indexedCells.get(cursorR5);
        if (hovered && hovered.unitCoords) {
          const hoverFill = hovered.fillColor || (hovered.fillColor = getTierColor(hovered));
          ctx.beginPath();
          traceUnitHex(ctx, hovered.unitCoords, scale, ox, oy);
          ctx.globalAlpha = 0.22;
          ctx.fillStyle = hoverFill;
          ctx.fill();
          ctx.globalAlpha = 1;
          ctx.strokeStyle = `rgba(${rgb}, 0.96)`;
          ctx.lineWidth = 2.3;
          ctx.stroke();
        }
      }
    });

    return {
      base: new BaseCanvasLayer(),
      halo: new HaloCanvasLayer()
    };
  }

  function clearHoverHalo() {
    hoverCursorLatLng = null;
    if (hoveredCellKey !== null) {
      hoveredCellKey = null;
      if (map) map.getContainer().style.cursor = '';
    }
    if (sharedCellTooltip && map) map.closeTooltip(sharedCellTooltip);
    if (hexHaloLayer) hexHaloLayer.redraw();
  }

  function updateHoverFromLatLng(latlng) {
    if (!map || map.getZoom() < LOWEST_HEX_ZOOM || map._animatingZoom || typeof h3 === 'undefined') {
      clearHoverHalo();
      return;
    }

    hoverCursorLatLng = latlng;
    const latLngToCell = h3.latLngToCell || h3.geoToH3;
    let cellKey = null;
    if (typeof latLngToCell === 'function') {
      try {
        cellKey = latLngToCell(latlng.lat, latlng.lng, 5);
      } catch {
        cellKey = null;
      }
    }

    const hoveredCell = cellKey ? indexedCells.get(cellKey) : null;
    const nextKey = hoveredCell ? cellKey : null;

    if (nextKey !== hoveredCellKey) {
      hoveredCellKey = nextKey;
      map.getContainer().style.cursor = hoveredCell ? 'pointer' : '';
      if (hoveredCell) {
        const pricing = getPointPricing(hoveredCell);
        const s = pricing.surcharge || 0;
        const fee = pricing.total !== null ? pricing.total : 120;
        const tipText = `${formatMoney(fee)}/mo` + (s > 0 ? ` [+$${s} Surcharge]` : '');
        if (!sharedCellTooltip) {
          sharedCellTooltip = L.tooltip({
            className: 'font-mono starlink-hex-tooltip',
            direction: 'top',
            offset: [0, -10]
          });
        }
        sharedCellTooltip.setLatLng([hoveredCell.centerLat, hoveredCell.centerLng]).setContent(tipText);
        map.openTooltip(sharedCellTooltip);
      } else if (sharedCellTooltip) {
        map.closeTooltip(sharedCellTooltip);
      }
    }

    if (hexHaloLayer) hexHaloLayer.redraw();
  }

  // Init Map Canvas
  function initMap() {
    map = L.map('map-view', {
      center: [39.8283, -98.5795],
      zoom: isMobileViewport() ? 3 : 5,
      minZoom: 3,
      maxZoom: 14,
      zoomControl: false
    });

    L.control.zoom({ position: 'bottomright' }).addTo(map);

    // Esri World Gray Canvas (100% Free, Zero API Key, Zero Watermark)
    const tileUrls = ESRI_TILES[currentTheme];
    baseTileLayer = L.tileLayer(tileUrls.base, {
      attribution: '&copy; Esri &mdash; Esri, DeLorme, NAVTEQ',
      maxZoom: 16
    }).addTo(map);

    // Gray Reference Overlay (Labels & US State Borders)
    refTileLayer = L.tileLayer(tileUrls.ref, {
      attribution: '',
      maxZoom: 16
    }).addTo(map);

    const layers = createHexCanvasLayers();
    hexBaseLayer = layers.base.addTo(map);
    hexHaloLayer = layers.halo.addTo(map);

    function getZoomMode(z) {
      if (z <= 4) return 'outermost';
      if (z < LOWEST_HEX_ZOOM) return 'regional';
      return 'cells';
    }

    let lastZoomMode = getZoomMode(map.getZoom());
    map.on('zoomstart', clearHoverHalo);
    map.on('movestart', clearHoverHalo);

    map.on('zoomend', function () {
      const currentMode = getZoomMode(map.getZoom());
      if (currentMode !== lastZoomMode) {
        lastZoomMode = currentMode;
        modeFadeStart = performance.now();
        renderMarkers();
      }
      if (currentMode === 'cells') {
        ensureVisibleChunks();
      }
    });

    map.on('moveend', function () {
      if (map.getZoom() >= LOWEST_HEX_ZOOM) {
        ensureVisibleChunks();
      }
    });

    const mapContainer = map.getContainer();
    if (mapContainer) {
      mapContainer.addEventListener('touchstart', () => {
        lastTouchInteractionAt = Date.now();
        clearHoverHalo();
      }, { passive: true });
      mapContainer.addEventListener('pointerdown', (ev) => {
        if (ev.pointerType === 'touch') {
          lastTouchInteractionAt = Date.now();
          clearHoverHalo();
        }
      }, { passive: true });
    }

    map.on('mousemove', function (e) {
      const src = e.originalEvent;
      if (isCoarsePointer() || (Date.now() - lastTouchInteractionAt) < 700 || (src && src.pointerType === 'touch')) {
        return;
      }
      const ll = e.latlng;
      if (hoverRafId) return;
      hoverRafId = requestAnimationFrame(() => {
        hoverRafId = 0;
        updateHoverFromLatLng(ll);
      });
    });

    map.on('mouseout', function () {
      clearHoverHalo();
    });

    map.on('click', function (e) {
      closeRegionsMenu();
      dismissSearchUI(true);
      if (isCoarsePointer() || (Date.now() - lastTouchInteractionAt) < 1000) {
        clearHoverHalo();
      }
      handleCoordinateSelection(e.latlng.lat, e.latlng.lng);
    });

    loadData();
    bindDomEvents();
    trackMapEvent('page_view', getDeviceCategory());
  }

  // Client-side H3 aggregation fallback to guarantee all 3 zoom resolutions exist
  function computeClientMacroHexes(points, targetRes) {
    if (!window.h3 || !points || points.length === 0) return [];
    const groups = new Map();
    for (const pt of points) {
      const lat = Number(pt.lat);
      const lng = Number(pt.lng);
      if (isNaN(lat) || isNaN(lng)) continue;
      const cost = pt.total_monthly_fee ?? pt.monthly_service_fee ?? (pt.status === 'discounted' ? 55 : pt.status === 'congested' ? 143 : 120);
      const isSold = pt.status === 'sold_out';
      let parentCell = null;
      try {
        const latLngToCell = h3.latLngToCell || h3.geoToH3;
        const cellToParent = h3.cellToParent || h3.h3ToParent;
        if (typeof latLngToCell === 'function' && typeof cellToParent === 'function') {
          const r5 = latLngToCell(lat, lng, 5);
          parentCell = cellToParent(r5, targetRes);
        }
      } catch {
        parentCell = null;
      }
      if (!parentCell) continue;
      if (!groups.has(parentCell)) groups.set(parentCell, { sum: 0, count: 0, soldCount: 0, surchargeCount: 0, latSum: 0, lngSum: 0 });
      const g = groups.get(parentCell);
      g.sum += Number(cost);
      g.count++;
      g.latSum += lat;
      g.lngSum += lng;
      if (isSold) g.soldCount++;
      else if ((Number(pt.surcharge_amount) || 0) > 0) g.surchargeCount++;
    }
    const result = [];
    for (const [cell, g] of groups.entries()) {
      const avgPrice = Math.round((g.sum / g.count) * 100) / 100;
      let tier = 'standard';
      let color = '#38bdf8';
      if (g.soldCount === g.count) { tier = 'sold_out'; color = '#c084fc'; }
      else if (g.surchargeCount * 2 >= g.count) { tier = 'high_demand'; color = '#ef4444'; }
      else if (avgPrice >= 130) { tier = 'congested'; color = '#f97316'; }
      else if (avgPrice > 55) { tier = 'standard'; color = '#38bdf8'; }
      else { tier = 'discounted'; color = '#10b981'; }

      let boundary = [];
      try {
        const cellToBoundary = h3.cellToBoundary || h3.h3ToGeoBoundary;
        if (typeof cellToBoundary === 'function') boundary = cellToBoundary(cell);
      } catch (e) {}

      if (boundary && boundary.length >= 3) {
        result.push({
          h3Index: cell,
          resolution: targetRes,
          centerLat: g.latSum / g.count,
          centerLng: g.lngSum / g.count,
          avgPrice,
          count: g.count,
          tier,
          color,
          boundary
        });
      }
    }
    return result;
  }

  // Pre-index a full object or compact tuple ([h3, lat, lng, fee, surcharge, statusCode]) once in O(1)
  function upsertIndexedPoint(raw, detailsLoaded = false, fadeTimestamp = 0) {
    let ptObj = null;
    let h3Id = null;

    if (Array.isArray(raw)) {
      const [h3Key, lat, lng, fee, surcharge, statusCode] = raw;
      h3Id = h3Key;
      const status = STATUS_FROM_CODE[statusCode] || 'standard';
      ptObj = {
        h3Index: h3Key,
        lat: Number(lat),
        lng: Number(lng),
        total_monthly_fee: Number(fee),
        monthly_service_fee: Number(fee),
        surcharge_amount: Number(surcharge) || 0,
        status,
        location_name: 'Loading location...',
        sampled_at: '',
        last_checked: '',
        detailsLoaded: false
      };
    } else if (raw && typeof raw === 'object') {
      h3Id = raw.h3Index || raw.cellKey || null;
      ptObj = { ...raw, detailsLoaded: detailsLoaded || !!raw.detailsLoaded };
    }

    if (!ptObj || !Number.isFinite(Number(ptObj.lat)) || !Number.isFinite(Number(ptObj.lng))) return null;

    const existingById = h3Id ? indexedCells.get(h3Id) : null;
    let key = h3Id;
    let centerLat = existingById ? existingById.centerLat : Number(ptObj.lat);
    let centerLng = existingById ? existingById.centerLng : Number(ptObj.lng);
    let boundary = existingById ? existingById.boundary : ptObj.boundary;
    let unitCoords = existingById ? existingById.unitCoords : ptObj.unitCoords;
    let isH3 = existingById ? existingById.isH3 : false;

    if (!key || !boundary) {
      if (key && typeof h3 !== 'undefined' && (h3.cellToBoundary || h3.h3ToGeoBoundary)) {
        try {
          const cellToBoundary = h3.cellToBoundary || h3.h3ToGeoBoundary;
          const cellToLatLng = h3.cellToLatLng || h3.h3ToGeo;
          boundary = cellToBoundary(key);
          if (typeof cellToLatLng === 'function') {
            const c = cellToLatLng(key);
            centerLat = c[0];
            centerLng = c[1];
          }
          isH3 = true;
        } catch (e) {}
      }
      if (!boundary) {
        const snapped = snapToHexGrid(Number(ptObj.lat), Number(ptObj.lng));
        key = key || snapped.cellKey;
        centerLat = snapped.centerLat;
        centerLng = snapped.centerLng;
        boundary = snapped.boundary;
        isH3 = snapped.isH3;
      }
    }

    if (!unitCoords && boundary) {
      unitCoords = toUnitMercator(boundary);
    }

    const prev = indexedCells.get(key);
    if (prev) {
      const prevTime = prev.sampled_at ? new Date(prev.sampled_at).getTime() : 0;
      const nextTime = ptObj.sampled_at ? new Date(ptObj.sampled_at).getTime() : 0;
      if (prev.detailsLoaded && !ptObj.detailsLoaded && prev.total_monthly_fee === ptObj.total_monthly_fee) {
        return prev;
      }
      if (prev.isLiveVerified && !ptObj.isLiveVerified && nextTime <= prevTime) {
        return prev;
      }
      if (prevTime > nextTime && nextTime > 0 && !ptObj.isLiveVerified) {
        return prev;
      }
    }

    const merged = {
      ...ptObj,
      h3Index: key,
      cellKey: key,
      centerLat,
      centerLng,
      boundary,
      unitCoords,
      fillColor: getTierColor(ptObj),
      fadeStart: prev ? (prev.fadeStart || 0) : fadeTimestamp,
      isH3
    };
    indexedCells.set(key, merged);
    return merged;
  }

  function rebuildSurchargePointsArray() {
    surchargePoints = Array.from(indexedCells.values());
  }

  function normalizeLongitude(lng) {
    if (!Number.isFinite(lng)) return lng;
    return ((((lng + 180) % 360) + 360) % 360) - 180;
  }

  function getVisibleRes2Keys(bounds) {
    if (!bounds || typeof h3 === 'undefined') return [];
    const latLngToCell = h3.latLngToCell || h3.geoToH3;
    if (typeof latLngToCell !== 'function') return [];

    const keys = new Set();
    try {
      const center = bounds.getCenter();
      const centerLng = normalizeLongitude(center.lng);
      const centerR2 = latLngToCell(center.lat, centerLng, 2);
      if (typeof h3.gridDisk === 'function') {
        for (const k of h3.gridDisk(centerR2, 1)) keys.add(k);
      } else {
        keys.add(centerR2);
      }
    } catch (err) {}

    // Sample clipped regions separately (CONUS, Hawaii, Alaska across antimeridian)
    const regions = [
      { minLat: 22.0, maxLat: 51.0, minLng: -128.0, maxLng: -64.5 },
      { minLat: 18.0, maxLat: 23.0, minLng: -161.5, maxLng: -154.0 },
      { minLat: 50.5, maxLat: 73.0, minLng: -188.0, maxLng: -128.5 },
      { minLat: 50.5, maxLat: 73.0, minLng: 170.0, maxLng: 190.0 }
    ];
    const bSouth = bounds.getSouth() - 2.0;
    const bNorth = bounds.getNorth() + 2.0;
    const bWest = bounds.getWest() - 2.6;
    const bEast = bounds.getEast() + 2.6;

    for (const reg of regions) {
      const s = Math.max(reg.minLat, bSouth);
      const n = Math.min(reg.maxLat, bNorth);
      const w = Math.max(reg.minLng, bWest);
      const e = Math.min(reg.maxLng, bEast);
      if (s > n || w > e) continue;

      for (let lat = s; ; ) {
        for (let lng = w; ; ) {
          try {
            keys.add(latLngToCell(lat, normalizeLongitude(lng), 2));
          } catch (err) {}
          if (lng >= e) break;
          lng = Math.min(e, lng + 1.4);
        }
        if (lat >= n) break;
        lat = Math.min(n, lat + 1.15);
      }
    }
    return Array.from(keys);
  }

  async function fetchRegionalChunkKeys(rawKeys) {
    const missing = rawKeys.filter(k => k && !loadedRegionChunks.has(k) && !inFlightRegionChunks.has(k));
    if (missing.length === 0) return false;

    const origin = getWorkerOrigin();
    let anyLoaded = false;

    const ingestChunkBatch = async (batch) => {
      try {
        const chunkUrl = appendDirtyBypassParam(`${origin}/api/chunks?keys=${encodeURIComponent(batch.join(','))}`);
        const resp = await fetch(chunkUrl, getApiFetchInit());
        if (resp.ok) {
          const data = await resp.json();
          if (data && data.fallbackRequired) {
            if (!fallbackAllPointsLoaded) {
              await loadAllPointsFallback();
            }
            return true;
          }
          const chunks = (data && data.chunks) || {};
          const fadeAt = performance.now();
          let batchAddedRows = false;
          for (const k of batch) {
            if (!Object.prototype.hasOwnProperty.call(chunks, k)) continue;
            loadedRegionChunks.add(k);
            const list = chunks[k];
            if (Array.isArray(list) && list.length > 0) {
              for (const row of list) {
                upsertIndexedPoint(row, false, fadeAt);
              }
              batchAddedRows = true;
            }
          }
          if (batchAddedRows) {
            rebuildSurchargePointsArray();
            if (map && map.getZoom() >= LOWEST_HEX_ZOOM) {
              renderMarkers();
            }
            return true;
          }
          return false;
        }
      } catch (err) {
        if (batch.length === 1) {
          console.warn('Regional chunk fetch failed:', batch[0], err);
        }
      }

      if (batch.length > 1) {
        const mid = Math.ceil(batch.length / 2);
        const [leftOk, rightOk] = await Promise.all([
          ingestChunkBatch(batch.slice(0, mid)),
          ingestChunkBatch(batch.slice(mid))
        ]);
        return leftOk || rightOk;
      }
      return false;
    };

    const batches = [];
    for (let i = 0; i < missing.length; i += CHUNK_BATCH_SIZE) {
      const batch = missing.slice(i, i + CHUNK_BATCH_SIZE);
      batch.forEach(k => inFlightRegionChunks.add(k));
      batches.push(batch);
    }

    let cursor = 0;
    const workerCount = Math.min(CHUNK_MAX_CONCURRENCY, batches.length);
    const workers = [];
    for (let w = 0; w < workerCount; w++) {
      workers.push((async () => {
        while (cursor < batches.length) {
          const batch = batches[cursor++];
          try {
            if (await ingestChunkBatch(batch)) {
              anyLoaded = true;
            }
          } finally {
            batch.forEach(k => inFlightRegionChunks.delete(k));
          }
        }
      })());
    }
    await Promise.all(workers);

    return anyLoaded;
  }

  async function ensureVisibleChunks() {
    if (!map || fallbackAllPointsLoaded || map.getZoom() < LOWEST_HEX_ZOOM) return;
    const keys = getVisibleRes2Keys(map.getBounds());
    if (keys.length > 0) {
      await fetchRegionalChunkKeys(keys);
    }
  }

  async function ensureChunkForCoordinate(lat, lng) {
    if (fallbackAllPointsLoaded || typeof h3 === 'undefined') return;
    const latLngToCell = h3.latLngToCell || h3.geoToH3;
    if (typeof latLngToCell !== 'function') return;
    try {
      const r2 = latLngToCell(lat, lng, 2);
      const keys = typeof h3.gridDisk === 'function' ? h3.gridDisk(r2, 1) : [r2];
      await fetchRegionalChunkKeys(keys);
    } catch (e) {}
  }

  async function fetchPointDetailsFromEdge(cellKey, lat, lng) {
    try {
      const origin = getWorkerOrigin();
      const params = new URLSearchParams();
      if (cellKey) params.set('h3', cellKey);
      if (Number.isFinite(lat)) params.set('lat', String(lat));
      if (Number.isFinite(lng)) params.set('lng', String(lng));
      const detailsUrl = appendDirtyBypassParam(`${origin}/api/point-details?${params.toString()}`);
      const resp = await fetch(detailsUrl, getApiFetchInit());
      if (!resp.ok) return null;
      const data = await resp.json();
      if (!data || !data.found) return null;
      return upsertIndexedPoint({ ...data, h3Index: data.h3Index || cellKey }, true);
    } catch (e) {
      return null;
    }
  }

  async function loadAllPointsFallback() {
    if (fallbackAllPointsLoaded) return;
    const origin = getWorkerOrigin();
    try {
      const ptsUrl = appendDirtyBypassParam(`${origin}/api/points?format=compact&v=${CLIENT_VERSION}`);
      const pResp = await fetch(ptsUrl, getApiFetchInit());
      if (pResp.ok) {
        const data = await pResp.json();
        if (Array.isArray(data) && data.length > 0) {
          const isCompact = Array.isArray(data[0]);
          const fadeAt = performance.now();
          for (const item of data) {
            upsertIndexedPoint(item, !isCompact, fadeAt);
          }
          fallbackAllPointsLoaded = true;
          rebuildSurchargePointsArray();
          if (surchargeGigaHexes.length === 0) {
            surchargeGigaHexes = attachMacroGeometryCache(computeClientMacroHexes(surchargePoints, 2), fadeAt);
          }
          if (surchargeMacroHexes.length === 0) {
            surchargeMacroHexes = attachMacroGeometryCache(computeClientMacroHexes(surchargePoints, 4), fadeAt);
          }
          updateStats();
          renderMarkers();
          return;
        }
      }
    } catch (err) {
      console.warn('Worker fallback points fetch failed:', err);
    }
  }

  // Load Data from precalculated D1 edge macro layer first; stream regional chunks at zoom >= 6
  async function loadData() {
    const origin = getWorkerOrigin();
    const macroUrl = appendDirtyBypassParam(`${origin}/api/macro-hexes?v=${CLIENT_VERSION}`);
    try {
      const mResp = await fetch(macroUrl, getApiFetchInit()).catch(err => {
        console.warn('Worker macro hexes fetch failed:', err);
        return null;
      });

      if (mResp && mResp.ok) {
        const mData = await mResp.json();
        const fadeAt = performance.now();
        macroFadeStart = fadeAt;
        if (mData && typeof mData === 'object' && !Array.isArray(mData)) {
          surchargeMacroHexes = attachMacroGeometryCache(mData.res4 || [], fadeAt);
          surchargeMegaHexes = attachMacroGeometryCache(mData.res3 || [], fadeAt);
          surchargeGigaHexes = attachMacroGeometryCache(mData.res2 || [], fadeAt);
          if (mData.stats) macroStatsMeta = mData.stats;
        } else if (Array.isArray(mData)) {
          surchargeMacroHexes = attachMacroGeometryCache(mData, fadeAt);
        }

        if (surchargeMacroHexes.length > 0 || surchargeGigaHexes.length > 0) {
          updateStats();
          renderMarkers();
          if (map && map.getZoom() >= LOWEST_HEX_ZOOM) {
            ensureVisibleChunks();
          }
          return;
        }
      }
    } catch (err) {
      console.warn('Worker edge fetch attempt failed:', err);
    }

    // Fallback: load full points if precalculated macro cache wasn't available
    await loadAllPointsFallback();
    if (fallbackAllPointsLoaded) return;

    // Secondary: Direct Supabase fetch only if explicitly configured via runtime window.STARLINK_CONFIG
    if (CONFIG.SUPABASE_URL && CONFIG.SUPABASE_ANON_KEY && !CONFIG.SUPABASE_ANON_KEY.includes('...')) {
      try {
        const resp = await fetch(`${CONFIG.SUPABASE_URL}/rest/v1/starlink_surcharges?select=*&order=sampled_at.desc`, {
          headers: {
            'apikey': CONFIG.SUPABASE_ANON_KEY,
            'Authorization': `Bearer ${CONFIG.SUPABASE_ANON_KEY}`
          }
        });

        if (resp.ok) {
          const data = await resp.json();
          if (Array.isArray(data) && data.length > 0) {
            const fadeAt = performance.now();
            for (const row of data) upsertIndexedPoint(row, true, fadeAt);
            fallbackAllPointsLoaded = true;
            rebuildSurchargePointsArray();
            updateStats();
            renderMarkers();
            return;
          }
        }
      } catch (err) {
        console.warn('Direct Supabase fetch fallback failed:', err);
      }
    }

    surchargePoints = [];
    updateStats();
    renderMarkers();
  }

  // Calculate Aggregates
  function updateStats() {
    if (macroStatsMeta && !fallbackAllPointsLoaded && indexedCells.size < macroStatsMeta.totalSamples) {
      const setText = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.textContent = val;
      };
      setText('stat-total-nodes', macroStatsMeta.totalSamples);
      setText('stat-discount-nodes', macroStatsMeta.discountNodes);
      setText('stat-avg-cost', macroStatsMeta.totalSamples > 0 ? `$${macroStatsMeta.avgMonthly}/mo` : '$0');
      setText('stat-surcharge-nodes', macroStatsMeta.surchargesFound);
      return;
    }

    let total = surchargePoints.length;
    let discountCount = 0;
    let standardCount = 0;
    let congestedCount = 0;
    let surchargeCount = 0;
    let soldCount = 0;
    let sumMonthly = 0;

    for (const pt of surchargePoints) {
      const pricing = getPointPricing(pt);
      const isSold = pt.status === 'sold_out';
      const cost = pricing.total !== null ? pricing.total : 120;

      if (!pricing.isUnsampled && pricing.total !== null) {
        sumMonthly += pricing.total;
      }

      if (isSold) {
        soldCount++;
      } else if ((pricing.surcharge || 0) > 0) {
        surchargeCount++;
      } else {
        if (cost <= 55) discountCount++;
        else if (cost < 130) standardCount++;
        else congestedCount++;
      }
    }

    const avgMonthly = total > 0 ? Math.round(sumMonthly / total) : 120;

    const setText = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val;
    };

    setText('stat-total-nodes', total);
    setText('stat-discount-nodes', discountCount);
    setText('stat-avg-cost', total > 0 ? `$${avgMonthly}/mo` : '$0');
    setText('stat-surcharge-nodes', surchargeCount);
  }

  // Trigger high-speed Canvas redraw (borderless translucent fills + smooth fade-in)
  function renderMarkers() {
    if (hexBaseLayer) hexBaseLayer.redraw();
    if (hexHaloLayer) hexHaloLayer.redraw();
  }

  function ensureLowestHexZoom(lat, lng) {
    if (!map) return;
    if (map.getZoom() < LOWEST_HEX_ZOOM) {
      map.invalidateSize({ animate: false });
      map.flyTo([lat, lng], LOWEST_HEX_ZOOM, { duration: 0.65 });
    }
  }

  function inspectAndHydrateCell(cell) {
    displayPointDetails(cell, 0, false);
    if (!cell.detailsLoaded && cell.cellKey) {
      fetchPointDetailsFromEdge(cell.cellKey, cell.centerLat, cell.centerLng).then(hydrated => {
        if (hydrated) {
          rebuildSurchargePointsArray();
          renderMarkers();
        }
        if (
          hydrated &&
          currentlyInspected &&
          (currentlyInspected.cellKey === cell.cellKey || currentlyInspected.h3Index === cell.cellKey)
        ) {
          displayPointDetails(hydrated, 0, true);
        }
      });
    }
  }

  // Hex Grid Selection (O(1) cell lookup + on-demand regional chunk fetch)
  async function handleCoordinateSelection(lat, lng, options = {}) {
    const reqSeq = ++selectionRequestSeq;
    const snapped = snapToHexGrid(lat, lng);

    if (!options.skipAutoZoom) {
      ensureLowestHexZoom(snapped.centerLat, snapped.centerLng);
    }

    let existingInCell = indexedCells.get(snapped.cellKey) || null;
    if (!existingInCell) {
      await ensureChunkForCoordinate(snapped.centerLat, snapped.centerLng);
      if (reqSeq !== selectionRequestSeq) return;
      existingInCell = indexedCells.get(snapped.cellKey) || null;
    }

    if (!existingInCell) {
      existingInCell = await fetchPointDetailsFromEdge(snapped.cellKey, snapped.centerLat, snapped.centerLng);
      if (reqSeq !== selectionRequestSeq) return;
      if (existingInCell) {
        rebuildSurchargePointsArray();
        renderMarkers();
      }
    }

    if (existingInCell) {
      inspectAndHydrateCell(existingInCell);
      dropRadarPin(snapped.centerLat, snapped.centerLng, snapped.boundary, false, false);
    } else {
      const boundaryCheck = isCellOutOfBounds(snapped);
      if (boundaryCheck.outOfBounds) {
        displayOutOfBoundsNotice(snapped.centerLat, snapped.centerLng, snapped.boundary, boundaryCheck.reason);
      } else {
        displayPointDetails({
          lat: snapped.centerLat,
          lng: snapped.centerLng,
          targetLat: lat,
          targetLng: lng,
          base_service_fee: null,
          service_price_adjustment: 0,
          total_monthly_fee: null,
          monthly_service_fee: null,
          surcharge_amount: null,
          status: 'unsampled',
          location_name: `Unsampled Cell (${snapped.centerLat.toFixed(3)}°, ${snapped.centerLng.toFixed(3)}°)`,
          sampled_at: new Date().toISOString(),
          isUnsampled: true,
          cellKey: snapped.cellKey,
          boundary: snapped.boundary
        }, null);
        dropRadarPin(snapped.centerLat, snapped.centerLng, snapped.boundary, true, false);
      }
    }
  }

  function syncMobileWorkspaceSheetClass() {
    const sidebar = document.getElementById('telemetry-sidebar');
    const workspace = document.querySelector('.map-workspace');
    if (!workspace || !sidebar) return;
    const isOpen = isMobileViewport() && !sidebar.classList.contains('collapsed');
    workspace.classList.toggle('mobile-sheet-open', isOpen);
  }

  function openSidebar() {
    const sidebar = document.getElementById('telemetry-sidebar');
    const sidebarToggle = document.getElementById('btn-toggle-sidebar');
    if (sidebar && sidebar.classList.contains('collapsed')) {
      sidebar.classList.remove('collapsed');
      if (sidebarToggle) {
        const label = sidebarToggle.querySelector('span');
        if (label) label.textContent = 'HIDE';
      }
      syncMobileWorkspaceSheetClass();
      if (map) {
        map.invalidateSize({ animate: false });
        setTimeout(() => map.invalidateSize(), 250);
      }
    } else {
      syncMobileWorkspaceSheetClass();
    }
  }

  function closeSidebar() {
    const sidebar = document.getElementById('telemetry-sidebar');
    const sidebarToggle = document.getElementById('btn-toggle-sidebar');
    if (sidebar && !sidebar.classList.contains('collapsed')) {
      sidebar.classList.add('collapsed');
      sidebar.classList.remove('details-expanded');
      isMobileDetailsExpanded = false;
      if (sidebarToggle) {
        const label = sidebarToggle.querySelector('span');
        if (label) label.textContent = 'PANEL';
      }
      syncMobileWorkspaceSheetClass();
      if (map) {
        setTimeout(() => map.invalidateSize(), 250);
      }
    }
  }

  function wireInspectorCardActions(container, expanded) {
    const card = container.querySelector('.pin-card');
    if (!card) return;

    const closeBtn = card.querySelector('.mobile-card-close');
    if (closeBtn) {
      closeBtn.addEventListener('click', closeSidebar);
    }

    const detailsToggle = card.querySelector('.mobile-details-toggle');
    const sidebarEl = document.getElementById('telemetry-sidebar');
    if (sidebarEl) {
      sidebarEl.classList.toggle('details-expanded', !!expanded);
    }
    if (detailsToggle) {
      const label = detailsToggle.querySelector('.mobile-details-label');
      card.classList.toggle('details-expanded', expanded);
      detailsToggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      if (label) label.textContent = expanded ? 'HIDE DETAILS' : 'DETAILS';

      detailsToggle.addEventListener('click', function () {
        isMobileDetailsExpanded = !card.classList.contains('details-expanded');
        card.classList.toggle('details-expanded', isMobileDetailsExpanded);
        if (sidebarEl) {
          sidebarEl.classList.toggle('details-expanded', isMobileDetailsExpanded);
        }
        this.setAttribute('aria-expanded', isMobileDetailsExpanded ? 'true' : 'false');
        if (label) label.textContent = isMobileDetailsExpanded ? 'HIDE DETAILS' : 'DETAILS';
        if (isMobileDetailsExpanded) {
          trackMapEvent('mobile_details_expand', 'expanded');
        }
        if (sidebarEl && isMobileDetailsExpanded) {
          sidebarEl.scrollTop = 0;
        }
      });
    }
  }

  // Render Selection Details in Sidebar
  function displayPointDetails(pt, distKm, preserveExpand = false) {
    if (!preserveExpand) {
      isMobileDetailsExpanded = false;
    }
    const sidebar = document.getElementById('telemetry-sidebar');
    if (sidebar) sidebar.classList.add('has-selection');
    openSidebar();
    currentlyInspected = pt;
    const container = document.getElementById('inspector-content');
    if (!container) return;

    const pricing = getPointPricing(pt);
    const isSold = pt.status === 'sold_out';
    const isUnsampled = pricing.isUnsampled;
    const isLive = !!pt.isLiveVerified || pt.source === 'verified_live';

    const surcharge = pricing.surcharge || 0;
    const totalMonthly = pricing.total;
    const baseMonthly = pricing.base;
    const adjustment = pricing.adjustment;

    const cost = totalMonthly !== null ? totalMonthly : 120;
    let tierClass = isSold ? 'tier-waitlist' :
      surcharge > 0 ? 'tier-high' :
        cost >= 130 ? 'tier-congested' :
          cost > 55 ? 'tier-standard' :
            'tier-discount';

    if (!preserveExpand) {
      const tierMetric = isSold ? 'sold_out' :
        isUnsampled ? 'unsampled' :
          surcharge > 0 ? 'high_demand' :
            cost >= 130 ? 'congested' :
              cost > 55 ? 'standard' :
                'discounted';
      trackMapEvent('cell_inspect', tierMetric);
    }

    let tierTitle = isSold ? 'UNAVAILABLE (SOLD OUT)' :
      isUnsampled ? 'UNSAMPLED CELL' :
        (surcharge > 0 || cost >= 130) ? 'CONGESTION ADJUSTED' :
          cost > 55 ? 'STANDARD BASE RATE' :
            'CHEAPEST / DISCOUNTED';

    let feeDisplay = isUnsampled ? 'PENDING' : `${formatMoney(totalMonthly)}/mo`;

    const cacheLabel = isLive
      ? 'Verified Live from Starlink Checkout'
      : distKm !== null && distKm !== undefined
        ? (distKm === 0 ? 'Verified Ingested Node' : `Ingested Sample (${distKm.toFixed(1)} km away)`)
        : 'No verified sample in database';

    // Surcharge callout banner (only shown if there is an active surcharge)
    let surchargeBanner = '';
    if (surcharge > 0) {
      surchargeBanner = `
        <div class="surcharge-banner-callout font-mono">
          <span>⚠️</span>
          <span>+${formatMoney(surcharge)} ONE-TIME DEMAND SURCHARGE</span>
        </div>
      `;
    }

    // Adjustment label formatting
    let adjText = '$0.00/mo (No regional adjustment)';
    let adjColor = 'var(--text-value)';
    if (!isUnsampled) {
      if (adjustment > 0) {
        adjText = `+${formatMoney(adjustment)}/mo (Congestion Adjustment)`;
        adjColor = 'var(--tier-congested)';
      } else if (adjustment < 0) {
        adjText = `-${formatMoney(Math.abs(adjustment))}/mo (Regional Discount)`;
        adjColor = 'var(--tier-discount)';
      }
    }

    const isPendingDetails = !isUnsampled && pt.detailsLoaded === false;

    container.innerHTML = `
      <div class="pin-card">
        <div class="card-header-bar ${tierClass}">
          <div class="card-header-titles">
            <span class="card-tier-label font-mono">${escapeHtml(tierTitle)}</span>
            <span class="card-mobile-location font-sans">${escapeHtml(cleanLocationName(pt.location_name))}</span>
          </div>
          <div class="card-header-right">
            <span class="card-tier-fee font-mono">${escapeHtml(feeDisplay)}</span>
            <button type="button" class="mobile-card-close" aria-label="Close inspector">✕</button>
          </div>
        </div>
        <button type="button" class="mobile-details-toggle font-mono" aria-expanded="false">
          <span class="mobile-details-label">DETAILS</span>
          <svg class="mobile-details-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="6 9 12 15 18 9"></polyline>
          </svg>
        </button>
        <div class="card-expandable-details">
          ${surchargeBanner}
          <div class="card-body font-mono">
            <div class="prop-row">
              <span class="prop-name">BASE SERVICE PLAN:</span>
              <span class="prop-value">${isUnsampled ? 'Awaiting check' : escapeHtml(`${formatMoney(baseMonthly)}/mo`)}</span>
            </div>
            <div class="prop-row">
              <span class="prop-name">SERVICE PRICE ADJUSTMENT:</span>
              <span class="prop-value font-sans" style="color: ${adjColor}; font-weight: 500;">${isUnsampled ? 'Awaiting check' : escapeHtml(adjText)}</span>
            </div>
            <div class="prop-row" style="padding: 5px 0; border-top: 1px dashed var(--border-dashed); border-bottom: 1px dashed var(--border-dashed); font-weight: 600;">
              <span class="prop-name" style="color: var(--text-primary);">TOTAL MONTHLY SERVICE:</span>
              <span class="prop-value" style="color: var(--accent); font-size: 0.85rem;">${isUnsampled ? 'PENDING' : escapeHtml(`${formatMoney(totalMonthly)}/mo`)}</span>
            </div>
            <div class="prop-row">
              <span class="prop-name">ONE-TIME SURCHARGE:</span>
              <span class="prop-value" style="color: ${surcharge > 0 ? 'var(--tier-high)' : 'var(--tier-discount)'}">${isUnsampled ? 'Pending' : escapeHtml(surcharge > 0 ? `+${formatMoney(surcharge)}` : '$0')}</span>
            </div>
            <div class="prop-row">
              <span class="prop-name">LOCATION:</span>
              <span class="prop-value font-sans">${escapeHtml(cleanLocationName(pt.location_name))}</span>
            </div>
            <div class="prop-row">
              <span class="prop-name">LAST CHECKED:</span>
              <span class="prop-value">${isUnsampled ? 'Awaiting check' : isPendingDetails ? 'Loading...' : escapeHtml(formatDate(pt.last_checked || pt.sampled_at))}</span>
            </div>
          </div>
          <div class="card-footer">
            <button id="btn-live-worker" class="worker-action-btn font-mono" ${LIVE_CHECK_MAINTENANCE ? 'disabled aria-disabled="true"' : ''}>
              <span>${LIVE_CHECK_MAINTENANCE ? 'SITE MAINTENANCE IN PROGRESS' : 'CHECK SERVICE COST'}</span>
            </button>
            <p class="card-note font-sans">
              ${LIVE_CHECK_MAINTENANCE
          ? 'Live address qualification is temporarily disabled while site maintenance is in progress.'
          : isLive
            ? 'Directly qualified from Starlink checkout session via Cloudflare Worker proxy.'
            : isUnsampled
              ? 'Click above to query live Starlink address qualification and checkout pricing.'
              : 'Verified sample from Supabase PostGIS.'}
            </p>
          </div>
        </div>
      </div>
    `;

    wireInspectorCardActions(container, isMobileDetailsExpanded);

    const liveBtn = document.getElementById('btn-live-worker');
    if (liveBtn && !LIVE_CHECK_MAINTENANCE) {
      liveBtn.addEventListener('click', function () {
        triggerLiveWorker(pt.lat, pt.lng);
      });
    }

    dropRadarPin(pt.lat, pt.lng, pt.boundary, !!pt.isUnsampled, false);
  }

  function displayOutOfBoundsNotice(lat, lng, boundary, reason) {
    trackMapEvent('cell_inspect', 'out_of_bounds');
    isMobileDetailsExpanded = false;
    const sidebar = document.getElementById('telemetry-sidebar');
    if (sidebar) sidebar.classList.add('has-selection');
    openSidebar();
    currentlyInspected = { lat, lng, status: 'out_of_bounds' };
    const container = document.getElementById('inspector-content');
    if (container) {
      const detailText = reason === 'great_lakes'
        ? 'This cell is completely over one of the Great Lakes. This map only supports residential US addresses.'
        : 'This map only supports residential US addresses within contiguous US map boundaries.';
      container.innerHTML = `
        <div class="pin-card">
          <div class="card-header-bar tier-oob">
            <div class="card-header-titles">
              <span class="card-tier-label font-mono">OUT OF MAP BOUNDARIES</span>
            </div>
            <div class="card-header-right">
              <span class="card-tier-fee font-mono desktop-oob-mark" style="color: #94a3b8;">✕</span>
              <button type="button" class="mobile-card-close" aria-label="Close inspector">✕</button>
            </div>
          </div>
          <button type="button" class="mobile-details-toggle font-mono" aria-expanded="false">
            <span class="mobile-details-label">DETAILS</span>
            <svg class="mobile-details-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="6 9 12 15 18 9"></polyline>
            </svg>
          </button>
          <div class="card-expandable-details">
            <div class="out-of-bounds-body font-sans">
              <p class="out-of-bounds-lead">Selected area is out of map boundaries.</p>
              <p class="out-of-bounds-note">${detailText}</p>
              <div class="out-of-bounds-coords font-mono">Selected coordinate: ${lat.toFixed(3)}°, ${lng.toFixed(3)}°</div>
            </div>
          </div>
        </div>
      `;
      wireInspectorCardActions(container, false);
    }
    dropRadarPin(lat, lng, boundary, true, true);
  }

  // Pin with Radar Wave Animation (or Grey X for Out of Bounds) & Cell Selection Outline
  function dropRadarPin(lat, lng, boundary, isUnsampled, isOutOfBounds = false) {
    if (activeRadarPin) {
      map.removeLayer(activeRadarPin);
      activeRadarPin = null;
    }
    if (activeSelectionHex) {
      map.removeLayer(activeSelectionHex);
      activeSelectionHex = null;
    }

    if (boundary && isUnsampled) {
      const monoStroke = currentTheme === 'light' ? '#000000' : '#ffffff';
      activeSelectionHex = L.polygon(boundary, isOutOfBounds ? {
        color: '#64748b',
        weight: 1.8,
        opacity: 0.65,
        dashArray: '5, 5',
        fillColor: '#64748b',
        fillOpacity: 0.08,
        interactive: false
      } : {
        color: monoStroke,
        weight: 2.2,
        dashArray: '5, 5',
        fillColor: monoStroke,
        fillOpacity: 0.12,
        interactive: false
      }).addTo(map);
    }

    const icon = L.divIcon({
      className: 'radar-pin-container',
      html: isOutOfBounds
        ? '<div class="radar-x-marker" aria-label="Out of map boundaries"><svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round"><line x1="4" y1="4" x2="16" y2="16"></line><line x1="16" y1="4" x2="4" y2="16"></line></svg></div>'
        : '<div class="radar-pulse"></div><div class="radar-dot"></div>',
      iconSize: [30, 30],
      iconAnchor: [15, 15]
    });

    activeRadarPin = L.marker([lat, lng], { icon: icon }).addTo(map);
  }

  // Invoke Cloudflare Worker Spatial Lookup
  async function triggerLiveWorker(lat, lng) {
    if (LIVE_CHECK_MAINTENANCE) return;
    const liveBtn = document.getElementById('btn-live-worker');
    if (liveBtn) {
      liveBtn.disabled = true;
      liveBtn.innerHTML = '<span class="btn-spinner"></span> <span>PROBING STARLINK CHECKOUT...</span>';
    }

    const targetUrl = `${CONFIG.WORKER_API_URL}?lat=${lat.toFixed(4)}&lng=${lng.toFixed(4)}&force=true`;

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15000);

      const resp = await fetch(targetUrl, { signal: controller.signal, cache: 'no-store' });
      clearTimeout(timeoutId);

      if (resp.ok) {
        const result = await resp.json();
        if (result.source === 'verified_live' || result.source === 'postgis_cache') {
          const updated = {
            h3Index: currentlyInspected?.h3Index || currentlyInspected?.cellKey || undefined,
            lat: result.lat,
            lng: result.lng,
            base_service_fee: result.base_service_fee,
            service_price_adjustment: result.service_price_adjustment,
            total_monthly_fee: result.total_monthly_fee,
            monthly_service_fee: result.total_monthly_fee,
            surcharge_amount: result.surcharge_amount,
            status: result.status,
            last_checked: result.last_checked || result.timestamp || new Date().toISOString(),
            sampled_at: result.timestamp || new Date().toISOString(),
            location_name: result.location_name || `Coordinate: ${lat.toFixed(3)}°N, ${lng.toFixed(3)}°W`,
            isLiveVerified: true,
            adjustment_description: result.adjustment_description,
            isUnsampled: false
          };

          // Persist dirty bypass window for reloads and update O(1) indexed cache & stats
          markLiveDirtyWindow();
          const updatedCell = upsertIndexedPoint(updated, true, performance.now());
          rebuildSurchargePointsArray();
          updateStats();
          renderMarkers();
          displayPointDetails(updatedCell || updated, 0);
        } else if (result.status === 'out_of_bounds' || result.source === 'out_of_bounds') {
          const snapped = snapToHexGrid(lat, lng);
          const reason = isInGreatLakes(snapped.centerLat, snapped.centerLng) ? 'great_lakes' : 'outside_us';
          displayOutOfBoundsNotice(snapped.centerLat, snapped.centerLng, snapped.boundary, reason);
        } else {
          // Unsampled result returned
          const snapped = snapToHexGrid(lat, lng);
          displayPointDetails({
            lat: snapped.centerLat,
            lng: snapped.centerLng,
            base_service_fee: null,
            service_price_adjustment: 0,
            total_monthly_fee: null,
            monthly_service_fee: null,
            surcharge_amount: result.surcharge_amount,
            status: result.status || 'unsampled',
            last_checked: result.last_checked || result.timestamp || new Date().toISOString(),
            sampled_at: result.timestamp || new Date().toISOString(),
            location_name: result.location_name || `Coordinate (${snapped.centerLat.toFixed(3)}°N, ${snapped.centerLng.toFixed(3)}°W)`,
            isUnsampled: true,
            cellKey: snapped.cellKey,
            boundary: snapped.boundary
          }, null);
        }
      } else {
        let errBody = '';
        try { errBody = await resp.text(); } catch (e) { }
        displayLiveQueryError(lat, lng, `HTTP ${resp.status} (${resp.statusText}): ${errBody || 'Proxy returned an error'}`, targetUrl);
      }
    } catch (e) {
      console.error('Worker query error:', e);
      let errorReason = '';
      if (e.name === 'AbortError') {
        errorReason = 'Request timed out after 12 seconds. The Worker API endpoint did not respond.';
      } else {
        errorReason = `Network connection failed (${e.message || 'DNS Resolution Failed'}).`;
      }
      displayLiveQueryError(lat, lng, errorReason, targetUrl);
    } finally {
      if (liveBtn) liveBtn.disabled = false;
    }
  }

  // Display explicit diagnostic error panel when live lookup fails
  function displayLiveQueryError(lat, lng, errorReason, targetUrl) {
    const container = document.getElementById('inspector-content');
    if (!container) return;

    container.innerHTML = `
      <div class="pin-card card-error">
        <div class="card-header-bar tier-error">
          <span class="card-tier-label font-mono">⚠️ LIVE QUERY FAILED</span>
          <span class="card-tier-fee font-mono">OFFLINE</span>
        </div>
        <div class="card-body font-mono">
          <div class="prop-row">
            <span class="prop-name">TARGET COORDINATES:</span>
            <span class="prop-value">${lat.toFixed(4)}°N, ${lng.toFixed(4)}°W</span>
          </div>

          <div class="error-detail-box">
            <div class="error-detail-title">FAILURE DIAGNOSTIC:</div>
            <div class="error-detail-msg">${escapeHtml(errorReason)}</div>
            <div class="error-endpoint-row">
              <span>ENDPOINT PROBED:</span>
              <code class="endpoint-code">${escapeHtml(targetUrl)}</code>
            </div>
          </div>

          <div class="worker-config-panel">
            <label class="config-label font-sans">Worker API Endpoint URL:</label>
            <div class="config-input-group">
              <input type="text" id="input-worker-url" class="font-mono config-url-input" value="${escapeHtml(CONFIG.WORKER_API_URL)}" placeholder="http://localhost:8787/api/check-fee" />
              <button id="btn-save-worker-url" class="font-mono config-save-btn">SAVE</button>
            </div>
            <div class="config-help font-sans">
              • <strong>To test locally:</strong> Run <code>cd cloudflare-worker && npm run dev</code><br/>
              • <strong>To deploy live:</strong> Run <code>cd cloudflare-worker && npm run deploy</code>
            </div>
          </div>
        </div>
        <div class="card-footer">
          <button id="btn-retry-live-worker" class="worker-action-btn font-mono">
            <span>🔄 RETRY LIVE CHECK</span>
          </button>
        </div>
      </div>
    `;

    // Save Worker URL
    const saveBtn = document.getElementById('btn-save-worker-url');
    const urlInput = document.getElementById('input-worker-url');
    if (saveBtn && urlInput) {
      saveBtn.addEventListener('click', function () {
        const newUrl = urlInput.value.trim();
        if (newUrl && isSafeWorkerEndpoint(newUrl)) {
          CONFIG.WORKER_API_URL = newUrl;
          localStorage.setItem('starlink_worker_url', newUrl);
          this.textContent = 'SAVED ✓';
          setTimeout(() => { this.textContent = 'SAVE'; }, 1800);
        } else {
          this.textContent = 'INVALID';
          setTimeout(() => { this.textContent = 'SAVE'; }, 1800);
        }
      });
    }

    // Retry Button
    const retryBtn = document.getElementById('btn-retry-live-worker');
    if (retryBtn) {
      retryBtn.addEventListener('click', function () {
        triggerLiveWorker(lat, lng);
      });
    }

    dropRadarPin(lat, lng);
  }

  // Geocoding Search (OSM Nominatim)
  let searchTimer = null;
  function handleSearchInput(e) {
    const query = e.target.value.trim();
    const dropdown = document.getElementById('search-dropdown');
    const clearBtn = document.getElementById('btn-clear-search');

    if (clearBtn) {
      clearBtn.className = query ? 'search-clear-btn active' : 'search-clear-btn';
    }

    clearTimeout(searchTimer);
    if (!query || query.length < 3) {
      if (dropdown) dropdown.className = 'search-dropdown';
      return;
    }

    searchTimer = setTimeout(async () => {
      try {
        const q = encodeURIComponent(`${query}, USA`);
        const resp = await fetch(`https://nominatim.openstreetmap.org/search?format=json&countrycodes=us&limit=5&q=${q}`);
        if (resp.ok) {
          const list = await resp.json();
          renderSearchResults(list);
        }
      } catch (err) {
        console.warn('Geocoding error:', err);
      }
    }, 300);
  }

  function renderSearchResults(items) {
    const dropdown = document.getElementById('search-dropdown');
    if (!dropdown) return;

    if (!items || items.length === 0) {
      dropdown.className = 'search-dropdown';
      return;
    }

    dropdown.innerHTML = items.map((it, i) => {
      const safeLat = Number(it.lat);
      const safeLon = Number(it.lon);
      if (!Number.isFinite(safeLat) || !Number.isFinite(safeLon)) return '';
      return `
      <li class="search-dropdown-item" data-idx="${i}" data-lat="${safeLat}" data-lon="${safeLon}">
        <div class="item-title font-sans">${escapeHtml(it.display_name)}</div>
        <div class="item-sub font-mono">${safeLat.toFixed(4)}, ${safeLon.toFixed(4)}</div>
      </li>
    `;
    }).join('');

    dropdown.className = 'search-dropdown active';

    dropdown.querySelectorAll('.search-dropdown-item').forEach(el => {
      el.addEventListener('click', function () {
        const lat = parseFloat(this.getAttribute('data-lat'));
        const lon = parseFloat(this.getAttribute('data-lon'));
        const title = this.querySelector('.item-title').textContent.split(',')[0];

        const searchBox = document.getElementById('search-input');
        if (searchBox) {
          searchBox.value = title;
          searchBox.blur();
        }
        dropdown.className = 'search-dropdown';

        map.flyTo([lat, lon], 9, { duration: 1.4 });
        trackMapEvent('address_search', 'nominatim');
        handleCoordinateSelection(lat, lon, { skipAutoZoom: true });
      });
    });
  }

  // DOM Event Bindings
  function bindDomEvents() {
    applyTheme(currentTheme, false);

    const themeBtn = document.getElementById('theme-toggle-btn');
    if (themeBtn) {
      themeBtn.addEventListener('click', function () {
        const nextTheme = currentTheme === 'dark' ? 'light' : 'dark';
        applyTheme(nextTheme, true);
        trackMapEvent('theme_toggle', nextTheme);
        themeBtn.blur();
      });
    }
    const searchInput = document.getElementById('search-input');
    if (searchInput) {
      searchInput.addEventListener('input', handleSearchInput);
      searchInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          const first = document.querySelector('.search-dropdown-item');
          if (first) first.click();
        }
      });
    }

    const clearBtn = document.getElementById('btn-clear-search');
    if (clearBtn) {
      clearBtn.addEventListener('click', function () {
        const searchBox = document.getElementById('search-input');
        if (searchBox) searchBox.value = '';
        const dropdown = document.getElementById('search-dropdown');
        if (dropdown) dropdown.className = 'search-dropdown';
        this.className = 'search-clear-btn';
      });
    }

    // Regions Dropdown & Quick Jumps
    const regionsContainer = document.getElementById('regions-dropdown-container');
    const regionsTrigger = document.getElementById('btn-regions-menu');
    if (regionsContainer && regionsTrigger) {
      regionsTrigger.addEventListener('click', function (e) {
        e.stopPropagation();
        dismissSearchUI(true);
        const isOpen = regionsContainer.classList.toggle('open');
        this.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      });

      document.addEventListener('click', function (e) {
        if (!regionsContainer.contains(e.target)) {
          closeRegionsMenu();
        }
      });

      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') closeRegionsMenu();
      });
    }

    const jumps = {
      'jump-pnw': { coords: [45.5, -120.5], zoom: 6, label: 'Pacific NW' },
      'jump-west': { coords: [38.5, -109.5], zoom: 6, label: 'Intermountain' },
      'jump-appalachia': { coords: [36.5, -83.0], zoom: 6, label: 'Appalachia' },
      'jump-southeast': { coords: [32.5, -85.5], zoom: 6, label: 'Southeast' },
      'jump-texas': { coords: [31.0, -99.0], zoom: 6, label: 'Texas' },
      'jump-reset': { coords: [39.8283, -98.5795], zoom: 5, label: 'Reset US' }
    };

    document.querySelectorAll('[data-region]').forEach(btn => {
      btn.addEventListener('click', function () {
        const id = this.getAttribute('data-region');
        const j = id ? jumps[id] : null;
        if (!j) return;
        closeRegionsMenu();
        trackMapEvent('region_jump', j.label);
        const targetZoom = id === 'jump-reset' ? (isMobileViewport() ? 3 : 5) : j.zoom;
        if (targetZoom >= LOWEST_HEX_ZOOM) {
          ensureChunkForCoordinate(j.coords[0], j.coords[1]);
        }
        map.flyTo(j.coords, targetZoom, { duration: 1.2 });
      });
    });

    // Sidebar Toggle (Desktop) & Initial Mobile Drawer State
    const sidebarToggle = document.getElementById('btn-toggle-sidebar');
    const sidebarCloseBtn = document.getElementById('btn-close-sidebar');
    const sidebar = document.getElementById('telemetry-sidebar');
    let wasMobile = isMobileViewport();
    if (sidebar && wasMobile) {
      sidebar.classList.add('collapsed');
      if (sidebarToggle) {
        const label = sidebarToggle.querySelector('span');
        if (label) label.textContent = 'PANEL';
      }
      syncMobileWorkspaceSheetClass();
      if (map) {
        map.invalidateSize({ animate: false });
      }
    }
    if (sidebarCloseBtn) {
      sidebarCloseBtn.addEventListener('click', closeSidebar);
    }
    if (sidebarToggle && sidebar) {
      sidebarToggle.addEventListener('click', function () {
        sidebar.classList.toggle('collapsed');
        const isCollapsed = sidebar.classList.contains('collapsed');
        const label = this.querySelector('span');
        if (label) label.textContent = isCollapsed ? 'PANEL' : 'HIDE';
        syncMobileWorkspaceSheetClass();
        setTimeout(() => map.invalidateSize(), 250);
      });
    }
    window.addEventListener('resize', () => {
      const nowMobile = isMobileViewport();
      if (wasMobile !== nowMobile) {
        wasMobile = nowMobile;
        if (!nowMobile && sidebar) {
          sidebar.classList.remove('collapsed');
          if (sidebarToggle) {
            const label = sidebarToggle.querySelector('span');
            if (label) label.textContent = 'HIDE';
          }
        }
      }
      syncMobileWorkspaceSheetClass();
      if (map) map.invalidateSize({ animate: false });
    });

    // Force automatic cache-busted reload whenever a newer version deploys
    checkForAppUpdate();
    setInterval(checkForAppUpdate, 60000);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) checkForAppUpdate();
    });
    window.addEventListener('pageshow', function (e) {
      if (e.persisted) checkForAppUpdate();
    });
  }

  // Boot on DOM ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initMap);
  } else {
    initMap();
  }
})();

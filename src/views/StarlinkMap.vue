<template>
  <div class="starlink-map-container" :data-theme="themeMode" :class="{ 'sidebar-collapsed': isSidebarCollapsed }">
    <!-- Ambient Atmospheric Glows -->
    <div class="ambient-glow" aria-hidden="true"></div>
    <div class="ambient-glow glow-secondary" aria-hidden="true"></div>

    <!-- Top Navigation & Telemetry HUD -->
    <header class="map-hud-header">
      <div class="hud-brand">
        <div class="hud-title-group">
          <h1 class="hud-title">Starlink Service Cost Map</h1>
          <span class="hud-badge font-mono">LIVE TELEMETRY</span>
        </div>
      </div>

      <!-- Quick Search Bar -->
      <div class="hud-search-bar">
        <div class="search-input-wrapper">
          <svg class="search-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="11" cy="11" r="8"></circle>
            <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
          </svg>
          <input
            ref="searchInputRef"
            type="text"
            v-model="searchQuery"
            @input="onSearchInput"
            @keydown.enter="executeSearch"
            placeholder="Search US city, zip, or address..."
            class="search-input font-sans"
          />
          <button v-if="searchQuery" @click="clearSearch" class="search-clear-btn" aria-label="Clear search">✕</button>
        </div>

        <!-- Search Results Dropdown -->
        <ul v-if="searchResults.length > 0" class="search-dropdown font-sans">
          <li
            v-for="(item, idx) in searchResults"
            :key="idx"
            @click="selectSearchResult(item)"
            class="search-dropdown-item"
          >
            <div class="item-name">{{ item.display_name }}</div>
            <div class="item-coords font-mono">{{ item.lat.toFixed(4) }}, {{ item.lon.toFixed(4) }}</div>
          </li>
        </ul>
      </div>

      <!-- Quick Action Controls -->
      <div class="hud-controls">
        <button
          @click="toggleTheme"
          class="theme-switch"
          role="switch"
          :aria-checked="themeMode === 'dark' ? 'true' : 'false'"
          aria-label="Toggle color theme (Light / Dark)"
          :title="`Switch to ${themeMode === 'dark' ? 'Light' : 'Dark'} Mode`"
        >
          <span class="theme-switch-thumb" aria-hidden="true"></span>
          <span class="theme-switch-icons" aria-hidden="true">
            <svg class="theme-switch-icon icon-sun" width="12" height="12" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="5"></circle>
              <line x1="12" y1="1" x2="12" y2="3"></line>
              <line x1="12" y1="21" x2="12" y2="23"></line>
              <line x1="4.22" y1="4.22" x2="5.64" y2="5.64"></line>
              <line x1="18.36" y1="18.36" x2="19.78" y2="19.78"></line>
              <line x1="1" y1="12" x2="3" y2="12"></line>
              <line x1="21" y1="12" x2="23" y2="12"></line>
              <line x1="4.22" y1="19.78" x2="5.64" y2="18.36"></line>
              <line x1="18.36" y1="5.64" x2="19.78" y2="4.22"></line>
            </svg>
            <svg class="theme-switch-icon icon-moon" width="12" height="12" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path>
            </svg>
          </span>
        </button>

        <div ref="regionsDropdownRef" class="regions-dropdown-container" :class="{ open: isRegionsMenuOpen }">
          <button
            @click.stop="toggleRegionsMenu"
            class="hud-action-btn regions-trigger-btn font-mono"
            type="button"
            aria-haspopup="true"
            :aria-expanded="isRegionsMenuOpen ? 'true' : 'false'"
            title="Jump to US Region"
          >
            <span>REGIONS</span>
            <svg class="regions-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="6 9 12 15 18 9"></polyline>
            </svg>
          </button>
          <ul class="regions-menu-list font-mono" role="menu">
            <li role="none"><button type="button" @click="selectRegion([45.5, -120.5], 6)" class="regions-menu-item" role="menuitem">Pacific NW</button></li>
            <li role="none"><button type="button" @click="selectRegion([38.5, -109.5], 6)" class="regions-menu-item" role="menuitem">Intermountain</button></li>
            <li role="none"><button type="button" @click="selectRegion([36.5, -83.0], 6)" class="regions-menu-item" role="menuitem">Appalachia</button></li>
            <li role="none"><button type="button" @click="selectRegion([32.5, -85.5], 6)" class="regions-menu-item" role="menuitem">Southeast</button></li>
            <li role="none"><button type="button" @click="selectRegion([31.0, -99.0], 6)" class="regions-menu-item" role="menuitem">Texas</button></li>
            <li role="none" class="regions-menu-divider" aria-hidden="true"></li>
            <li role="none"><button type="button" @click="selectResetUs" class="regions-menu-item reset-view" role="menuitem">Reset US</button></li>
          </ul>
        </div>

        <button @click="toggleSidebar" class="hud-action-btn desktop-only-toggle font-mono" title="Toggle Telemetry Sidebar">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>
            <line x1="9" y1="3" x2="9" y2="21"></line>
          </svg>
          <span>{{ isSidebarCollapsed ? 'PANEL' : 'HIDE' }}</span>
        </button>
      </div>
    </header>

    <!-- Main Workspace: Interactive Map Canvas -->
    <main class="map-viewport-wrapper" :class="{ 'mobile-sheet-open': viewportIsMobile && !isSidebarCollapsed }">
      <div id="starlink-map-canvas" ref="mapCanvas" class="map-canvas"></div>

      <!-- Floating Map Legend -->
      <div class="floating-legend font-mono">
        <div class="legend-header">
          <span class="legend-title">SERVICE TIERS</span>
        </div>
        <div class="legend-items">
          <div class="legend-item tier-green">
            <span class="legend-swatch swatch-green"></span>
            <span class="legend-label">$0–$55</span>
          </div>
          <div class="legend-item tier-cyan">
            <span class="legend-swatch swatch-cyan"></span>
            <span class="legend-label">$55–$130</span>
          </div>
          <div class="legend-item tier-orange">
            <span class="legend-swatch swatch-orange"></span>
            <span class="legend-label">$130+</span>
          </div>
          <div class="legend-item tier-red">
            <span class="legend-swatch swatch-red"></span>
            <span class="legend-label">Demand Surcharge</span>
          </div>
          <div class="legend-item tier-purple">
            <span class="legend-swatch swatch-purple"></span>
            <span class="legend-label">Unavailable</span>
          </div>
        </div>
      </div>

      <!-- Macro Corridor Quick Jumps (Desktop) -->
      <div class="corridor-quickjumps font-mono">
        <span class="quickjump-label">REGIONS:</span>
        <button @click="selectRegion([45.5, -120.5], 6)" class="quickjump-btn">Pacific NW</button>
        <button @click="selectRegion([38.5, -109.5], 6)" class="quickjump-btn">Intermountain</button>
        <button @click="selectRegion([36.5, -83.0], 6)" class="quickjump-btn">Appalachia</button>
        <button @click="selectRegion([32.5, -85.5], 6)" class="quickjump-btn">Southeast</button>
        <button @click="selectRegion([31.0, -99.0], 6)" class="quickjump-btn">Texas</button>
        <button @click="selectResetUs" class="quickjump-btn reset-btn">Reset US</button>
      </div>

      <!-- Telemetry Drawer / Sidebar -->
      <aside class="telemetry-sidebar font-sans" :class="{ collapsed: isSidebarCollapsed, 'has-selection': !!(inspectedLocation || liveQueryError), 'details-expanded': isMobileDetailsExpanded }">
        <div class="sidebar-sheet-handle" aria-hidden="true"><span></span></div>
        <div class="sidebar-section">
          <div class="sidebar-heading-row">
            <h2 class="sidebar-heading font-mono">SELECTION INSPECTOR</h2>
            <button @click="closeSidebar" class="mobile-sheet-close" aria-label="Close inspector">✕</button>
          </div>

          <!-- Live Query Diagnostic Error Card -->
          <div v-if="liveQueryError" class="inspector-card card-error">
            <div class="card-status-banner banner-high_demand">
              <span class="banner-title font-mono">QUERY FAILED</span>
              <span class="banner-surcharge font-mono">OFFLINE</span>
            </div>

            <div class="card-details font-mono">
              <div class="error-detail-box">
                <div class="error-detail-title">FAILURE DIAGNOSTIC:</div>
                <div class="error-detail-msg">{{ liveQueryError.message }}</div>
                <div class="error-endpoint-row">
                  <span>ENDPOINT PROBED:</span>
                  <code class="endpoint-code">{{ liveQueryError.endpoint }}</code>
                </div>
              </div>

              <div class="worker-config-panel">
                <label class="config-label font-sans">Worker API Endpoint URL:</label>
                <div class="config-input-group">
                  <input type="text" v-model="workerApiUrl" class="font-mono config-url-input" placeholder="http://localhost:8787/api/check-fee" />
                  <button @click="saveWorkerUrl" class="font-mono config-save-btn">SAVE</button>
                </div>
                <div class="config-help font-sans">
                  • <strong>Local test:</strong> Run <code>cd cloudflare-worker && npm run dev</code><br/>
                  • <strong>Deploy live:</strong> Run <code>cd cloudflare-worker && npm run deploy</code>
                </div>
              </div>
            </div>

            <div class="card-actions">
              <button
                @click="retryLiveWorkerCheck"
                class="live-check-btn font-mono"
                :disabled="isCheckingLive"
              >
                <span v-if="isCheckingLive" class="spinner"></span>
                <span>{{ isCheckingLive ? 'QUERYING...' : '🔄 RETRY LIVE CHECK' }}</span>
              </button>
            </div>
          </div>

          <!-- Out of Map Boundaries Notice Card -->
          <div v-else-if="inspectedLocation && inspectedLocation.status === 'out_of_bounds'" class="inspector-card" :class="{ 'details-expanded': isMobileDetailsExpanded }">
            <div class="card-status-banner banner-oob">
              <div class="card-header-titles">
                <span class="banner-title font-mono">OUT OF MAP BOUNDARIES</span>
              </div>
              <div class="card-header-right">
                <span class="banner-surcharge font-mono desktop-oob-mark" style="color: #94a3b8;">✕</span>
                <button @click="closeSidebar" type="button" class="mobile-card-close" aria-label="Close inspector">✕</button>
              </div>
            </div>
            <button @click="toggleMobileDetails" type="button" class="mobile-details-toggle font-mono" :aria-expanded="isMobileDetailsExpanded ? 'true' : 'false'">
              <span class="mobile-details-label">{{ isMobileDetailsExpanded ? 'HIDE DETAILS' : 'DETAILS' }}</span>
              <svg class="mobile-details-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polyline points="6 9 12 15 18 9"></polyline>
              </svg>
            </button>
            <div class="card-expandable-details">
              <div class="out-of-bounds-body font-sans">
                <p class="out-of-bounds-lead">Selected area is out of map boundaries.</p>
                <p class="out-of-bounds-note">This map only supports residential US addresses within contiguous US map boundaries (excluding cells completely over the Great Lakes or outside the country).</p>
                <div class="out-of-bounds-coords font-mono">Selected coordinate: {{ inspectedLocation.lat.toFixed(3) }}°, {{ inspectedLocation.lng.toFixed(3) }}°</div>
              </div>
            </div>
          </div>

          <!-- Active Inspected Pin Card -->
          <div v-else-if="inspectedLocation" class="inspector-card" :class="{ 'details-expanded': isMobileDetailsExpanded }">
            <div class="card-status-banner" :class="getBannerClass(inspectedLocation)">
              <div class="card-header-titles">
                <span class="banner-title font-mono">{{ getStatusTitle(inspectedLocation) }}</span>
                <span class="card-mobile-location font-sans">{{ cleanLocationName(inspectedLocation.location_name) }}</span>
              </div>
              <div class="card-header-right">
                <span class="banner-surcharge font-mono">{{ isPending(inspectedLocation) ? 'PENDING' : formatMoney(getPointPricing(inspectedLocation).total) + '/mo' }}</span>
                <button @click="closeSidebar" type="button" class="mobile-card-close" aria-label="Close inspector">✕</button>
              </div>
            </div>
            <button @click="toggleMobileDetails" type="button" class="mobile-details-toggle font-mono" :aria-expanded="isMobileDetailsExpanded ? 'true' : 'false'">
              <span class="mobile-details-label">{{ isMobileDetailsExpanded ? 'HIDE DETAILS' : 'DETAILS' }}</span>
              <svg class="mobile-details-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polyline points="6 9 12 15 18 9"></polyline>
              </svg>
            </button>

            <div class="card-expandable-details">
              <!-- Surcharge Callout Banner -->
              <div v-if="(inspectedLocation.surcharge_amount || 0) > 0" class="surcharge-alert-banner font-mono">
                <span>⚠️</span>
                <span>+{{ formatMoney(inspectedLocation.surcharge_amount) }} ONE-TIME DEMAND SURCHARGE</span>
              </div>

              <div class="card-details font-mono">
                <div class="detail-row">
                  <span class="detail-label">BASE SERVICE PLAN:</span>
                  <span class="detail-value">{{ isPending(inspectedLocation) ? 'Awaiting check' : formatMoney(getPointPricing(inspectedLocation).base) + '/mo' }}</span>
                </div>
                <div class="detail-row">
                  <span class="detail-label">SERVICE PRICE ADJUSTMENT:</span>
                  <span class="detail-value font-sans" :style="{ color: getPointPricing(inspectedLocation).adjustment > 0 ? 'var(--tier-congested, #fb923c)' : getPointPricing(inspectedLocation).adjustment < 0 ? 'var(--tier-discount, #34d399)' : 'var(--text-value, #e2e8f0)', fontWeight: '500' }">
                    {{ isPending(inspectedLocation) ? 'Awaiting check' : getAdjustmentText(inspectedLocation) }}
                  </span>
                </div>
                <div class="detail-row" style="padding: 5px 0; border-top: 1px dashed var(--border-dashed, rgba(255,255,255,0.12)); border-bottom: 1px dashed var(--border-dashed, rgba(255,255,255,0.12)); font-weight: 600;">
                  <span class="detail-label" style="color: var(--text-primary, #ffffff);">TOTAL MONTHLY SERVICE:</span>
                  <span class="detail-value" style="color: var(--accent, #ffffff); font-size: 0.85rem;">{{ isPending(inspectedLocation) ? 'PENDING' : formatMoney(getPointPricing(inspectedLocation).total) + '/mo' }}</span>
                </div>
                <div class="detail-row">
                  <span class="detail-label">ONE-TIME SURCHARGE:</span>
                  <span class="detail-value" :style="{ color: (inspectedLocation.surcharge_amount || 0) > 0 ? 'var(--tier-high, #ef4444)' : 'var(--tier-discount, #34d399)' }">{{ isPending(inspectedLocation) ? 'Pending' : ((inspectedLocation.surcharge_amount || 0) > 0 ? '+' + formatMoney(inspectedLocation.surcharge_amount) : '$0') }}</span>
                </div>
                <div class="detail-row">
                  <span class="detail-label">LOCATION:</span>
                  <span class="detail-value font-sans">{{ cleanLocationName(inspectedLocation.location_name) }}</span>
                </div>
                <div class="detail-row">
                  <span class="detail-label">LAST CHECKED:</span>
                  <span class="detail-value">{{ isPending(inspectedLocation) ? 'Awaiting check' : (inspectedLocation.detailsLoaded === false ? 'Loading...' : formatDate(inspectedLocation.last_checked || inspectedLocation.sampled_at)) }}</span>
                </div>
              </div>

              <!-- Live Worker Trigger Action -->
              <div class="card-actions">
                <button
                  @click="!LIVE_CHECK_MAINTENANCE && triggerLiveWorkerCheck(inspectedLocation.lat, inspectedLocation.lng)"
                  class="live-check-btn font-mono"
                  :disabled="LIVE_CHECK_MAINTENANCE || isCheckingLive"
                  :aria-disabled="LIVE_CHECK_MAINTENANCE ? 'true' : undefined"
                >
                  <span v-if="!LIVE_CHECK_MAINTENANCE && isCheckingLive" class="spinner"></span>
                  <span>{{ LIVE_CHECK_MAINTENANCE ? 'SITE MAINTENANCE IN PROGRESS' : (isCheckingLive ? 'CHECKING SERVICE COST...' : 'CHECK SERVICE COST') }}</span>
                </button>
                <p class="live-check-note font-sans">
                  {{ LIVE_CHECK_MAINTENANCE
                    ? 'Live address qualification is temporarily disabled while site maintenance is in progress.'
                    : inspectedLocation.isLiveVerified
                      ? 'Directly qualified from Starlink checkout session via Cloudflare Worker proxy.'
                      : inspectedLocation.isUnsampled
                        ? 'Click above to query live Starlink address qualification and checkout pricing.'
                        : 'Verified sample from Supabase PostGIS.' }}
                </p>
              </div>
            </div>
          </div>

          <!-- Empty State -->
          <div v-else class="empty-inspector font-sans">
            <div class="empty-icon">📍</div>
            <p class="empty-text">Click anywhere on the map or search an address to inspect local Starlink monthly service rates and congestion fees.</p>
          </div>
        </div>
        <footer class="sidebar-disclaimer font-sans">
          Not associated with Starlink or SpaceX. Prices cannot be guaranteed and information may be flawed or outdated.
        </footer>
      </aside>
    </main>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, onMounted, onBeforeUnmount } from 'vue';
import * as h3 from 'h3-js';

declare const L: any;

interface SurchargeRecord {
  id?: number | string;
  lat: number;
  lng: number;
  base_service_fee?: number | null;
  service_price_adjustment?: number;
  total_monthly_fee?: number | null;
  monthly_service_fee?: number | null;
  surcharge_amount: number | null;
  status: 'standard' | 'discounted' | 'congested' | 'high_demand' | 'sold_out' | 'unsampled' | 'out_of_bounds';
  last_checked?: string;
  sampled_at: string;
  sample_type?: string;
  location_name?: string;
  proximity_km?: number;
  isUnsampled?: boolean;
  isLiveVerified?: boolean;
  h3Index?: string;
  cellKey?: string;
  centerLat?: number;
  centerLng?: number;
  boundary?: [number, number][];
  unitCoords?: Float64Array | null;
  fillColor?: string;
  fadeStart?: number;
  isH3?: boolean;
  adjustment_description?: string;
  detailsLoaded?: boolean;
}

interface MacroHex {
  h3Index: string;
  centerLat: number;
  centerLng: number;
  avgPrice: number;
  count: number;
  tier: 'discounted' | 'standard' | 'congested' | 'high_demand' | 'sold_out';
  color: string;
  boundary: [number, number][];
  unitCoords?: Float64Array | null;
  fadeStart?: number;
}

const DEFAULT_WORKER_URL = 'https://starlink-surcharge-worker.starlink-surcharge-map.workers.dev/api/check-fee';

function isSafeWorkerEndpoint(rawUrl?: string | null): boolean {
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
  } catch {
    return false;
  }
}

// Configurable Endpoints
const runtimeCfg = (window as any).STARLINK_CONFIG || {};
const SUPABASE_URL = typeof runtimeCfg.SUPABASE_URL === 'string' && runtimeCfg.SUPABASE_URL.startsWith('https://')
  ? runtimeCfg.SUPABASE_URL
  : '';
const SUPABASE_ANON_KEY = typeof runtimeCfg.SUPABASE_ANON_KEY === 'string' ? runtimeCfg.SUPABASE_ANON_KEY : '';

let savedWorkerUrl = localStorage.getItem('starlink_worker_url');
if (savedWorkerUrl && savedWorkerUrl.includes('tjhansen.workers.dev')) {
  savedWorkerUrl = DEFAULT_WORKER_URL;
  localStorage.setItem('starlink_worker_url', savedWorkerUrl);
}
if (savedWorkerUrl && !isSafeWorkerEndpoint(savedWorkerUrl)) {
  localStorage.removeItem('starlink_worker_url');
  savedWorkerUrl = null;
}

const configuredWorkerUrl = isSafeWorkerEndpoint(runtimeCfg.WORKER_API_URL) ? runtimeCfg.WORKER_API_URL : '';
const workerApiUrl = ref(savedWorkerUrl || configuredWorkerUrl || DEFAULT_WORKER_URL);

const THEME_STORAGE_KEY = 'portfolio-theme-mode';
const LOWEST_HEX_ZOOM = 7;
const CELL_FADE_MS = 380;
const MODE_FADE_MS = 220;
const DEG2RAD = Math.PI / 180;
const FOUR_PI = 4 * Math.PI;
const LIVE_CHECK_MAINTENANCE = false;
const CLIENT_VERSION = '2.24.0';
const CHUNK_BATCH_SIZE = 10;
const CHUNK_MAX_CONCURRENCY = 2;
const LIVE_DIRTY_STORAGE_KEY = 'starlink_live_dirty_until';

function isLiveDirtyWindow(): boolean {
  try {
    const until = Number(sessionStorage.getItem(LIVE_DIRTY_STORAGE_KEY) || 0);
    return Number.isFinite(until) && until > Date.now();
  } catch {
    return false;
  }
}

function markLiveDirtyWindow(): void {
  try {
    sessionStorage.setItem(LIVE_DIRTY_STORAGE_KEY, String(Date.now() + 180000));
  } catch {}
}

function getApiFetchInit(): RequestInit {
  return isLiveDirtyWindow() ? { cache: 'no-store' } : {};
}

function appendDirtyBypassParam(url: string): string {
  if (!isLiveDirtyWindow()) return url;
  return url + (url.includes('?') ? '&' : '?') + `_ts=${Date.now()}`;
}
const STATUS_FROM_CODE = ['discounted', 'standard', 'congested', 'high_demand', 'sold_out'] as const;
let lastTouchInteractionAt = 0;

function getDeviceCategory(): string {
  if (typeof window === 'undefined') return 'desktop';
  const w = window.innerWidth || document.documentElement.clientWidth || 1024;
  if (w <= 768) return 'mobile';
  if (w <= 1024) return 'tablet';
  return 'desktop';
}

function trackMapEvent(eventName: string, metric?: string) {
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
  } catch {}
}

function isMobileViewport(): boolean {
  return typeof window !== 'undefined' && window.innerWidth <= 768;
}

function isCoarsePointer(): boolean {
  return typeof window !== 'undefined' && !!(window.matchMedia && window.matchMedia('(hover: none) and (pointer: coarse)').matches);
}

function getWorkerOrigin(): string {
  try {
    return new URL(workerApiUrl.value).origin;
  } catch {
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
      } catch {}
      const url = new URL(window.location.href);
      url.searchParams.set('_v', data.version);
      window.location.replace(url.toString());
    }
  } catch {}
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

function getInitialTheme(): 'light' | 'dark' {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
    if (saved === 'auto' && window.matchMedia) {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
  } catch {}
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}

// Reactive State
const mapCanvas = ref<HTMLElement | null>(null);
const themeMode = ref<'light' | 'dark'>(getInitialTheme());
const viewportIsMobile = ref(isMobileViewport());
const isSidebarCollapsed = ref(isMobileViewport());
const isMobileDetailsExpanded = ref(false);
const isRegionsMenuOpen = ref(false);
const regionsDropdownRef = ref<HTMLElement | null>(null);
const searchInputRef = ref<HTMLInputElement | null>(null);
const searchQuery = ref('');
const searchResults = ref<any[]>([]);
const supabaseOnline = ref(false);
const isCheckingLive = ref(false);
const inspectedLocation = ref<SurchargeRecord | null>(null);
const liveQueryError = ref<{ message: string; endpoint: string; lat: number; lng: number } | null>(null);
const filteredCount = ref(0);

const stats = reactive({
  totalSamples: 0,
  discountNodes: 0,
  avgMonthly: 120,
  surchargesFound: 0
});

// Map Engine References
let mapInstance: any = null;
let hexBaseLayer: any = null;
let hexHaloLayer: any = null;
let baseTileLayer: any = null;
let refTileLayer: any = null;
let activePinMarker: any = null;
let activeSelectionHex: any = null;
let sharedCellTooltip: any = null;
let hoverCursorLatLng: any = null;
let hoveredCellKey: string | null = null;
let hoverRafId = 0;
let modeFadeStart = 0;
let macroStatsMeta: { totalSamples: number; discountNodes: number; surchargesFound: number; avgMonthly: number } | null = null;
let fallbackAllPointsLoaded = false;
let selectionRequestSeq = 0;

const indexedCells = new Map<string, SurchargeRecord>();
const loadedRegionChunks = new Set<string>();
const inFlightRegionChunks = new Set<string>();

let rawSurchargeData: SurchargeRecord[] = [];
let macroHexData: MacroHex[] = [];
let megaHexData: MacroHex[] = [];
let gigaHexData: MacroHex[] = [];

function formatMoney(val: any): string {
  if (val === null || val === undefined || isNaN(val)) return '$0';
  const num = Number(val);
  return num % 1 === 0 ? `$${num.toFixed(0)}` : `$${num.toFixed(2)}`;
}

// Clean address helper: extract city/state/region and strip specific street address numbers, suites, zip codes
function cleanLocationName(raw?: string): string {
  if (!raw || typeof raw !== 'string') return 'US Point';
  let s = raw.trim();
  s = s.replace(/,\s*(United States of America|United States|USA|US)$/i, '');
  s = s.replace(/\s+\d{5}(-\d{4})?$/, '');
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

function calculateHaversineDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * (Math.PI / 180)) * Math.cos(lat2 * (Math.PI / 180)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// Official Starlink Map Spatial Index (Uber H3 Resolution 5)
// Starlink officially schedules spot beams, capacity, and map availability using H3 Res 5 (~252 km² cells)
const STARLINK_H3_RES = 5;

function getH3Cell(lat: number, lng: number) {
  try {
    const h3Lib = h3 as any;
    const cellId = h3Lib.latLngToCell ? h3Lib.latLngToCell(lat, lng, STARLINK_H3_RES) : (h3Lib['geoToH3'] ? h3Lib['geoToH3'](lat, lng, STARLINK_H3_RES) : null);
    const center = h3Lib.cellToLatLng ? h3Lib.cellToLatLng(cellId) : (h3Lib['h3ToGeo'] ? h3Lib['h3ToGeo'](cellId) : [lat, lng]);
    const boundary = h3Lib.cellToBoundary ? h3Lib.cellToBoundary(cellId) : (h3Lib['h3ToGeoBoundary'] ? h3Lib['h3ToGeoBoundary'](cellId) : null);
    return {
      cellId,
      cellKey: cellId,
      centerLat: center[0],
      centerLng: center[1],
      boundary: boundary as [number, number][],
      isH3: true
    };
  } catch (e) {
    console.warn('H3 indexing error:', e);
    const fallback = getHexagonLatLngs(lat, lng, 11.35);
    return {
      cellId: `${Math.round(lat * 100)}_${Math.round(lng * 100)}`,
      cellKey: `${Math.round(lat * 100)}_${Math.round(lng * 100)}`,
      centerLat: lat,
      centerLng: lng,
      boundary: fallback,
      isH3: false
    };
  }
}

function snapToHexGrid(lat: number, lng: number) {
  return getH3Cell(lat, lng);
}

function getPointPricing(rec: SurchargeRecord) {
  const surcharge = rec.surcharge_amount || 0;
  const isUnsampled = !!rec.isUnsampled || rec.status === 'unsampled' || 
    (rec.monthly_service_fee === null && rec.total_monthly_fee === null && rec.base_service_fee === null);

  if (isUnsampled) {
    return {
      base: 120,
      adjustment: 0,
      total: 120,
      surcharge: 0,
      isUnsampled: true
    };
  }

  let base = rec.base_service_fee;
  let adj = rec.service_price_adjustment;
  let total = rec.total_monthly_fee ?? rec.monthly_service_fee;

  // Unprobed priority hotspot seeds default to standard $120/mo baseline rate so they do not falsely appear orange
  if (rec.sample_type === 'hotspot_priority' && !rec.isLiveVerified && adj === 0 && (total === 130 || total === null)) {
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
    if (total !== undefined && total !== null) {
      total = Number(total);
      if (base === undefined || base === null) {
        base = total >= 130 ? 130 : total <= 55 ? 55 : 120;
      }
      adj = Math.round((total - Number(base)) * 100) / 100;
    } else {
      total = rec.status === 'discounted' ? 55 : rec.status === 'congested' ? 143 : 120;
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

function isPending(rec: SurchargeRecord): boolean {
  return !!rec.isUnsampled || rec.status === 'unsampled' || (rec.monthly_service_fee === null && rec.surcharge_amount === null);
}

// Service tiers:
// Green: $0-55, Blue: $55-130, Orange: $130+, Red: Demand Surcharge, Purple: Unavailable
function getTierColor(node: SurchargeRecord): string {
  if (node.status === 'sold_out') return '#c084fc'; // Purple: unavailable
  const pricing = getPointPricing(node);
  if ((pricing.surcharge || 0) > 0) return '#ef4444'; // Red: demand surcharge
  const cost = pricing.total !== null ? pricing.total : 120;
  if (cost <= 55) return '#10b981';  // Green: $0 - $55
  if (cost < 130) return '#38bdf8'; // Blue: $55 - $130
  return '#f97316';                 // Orange: $130+
}

function getTierKey(node: SurchargeRecord): string {
  if (node.status === 'sold_out') return 'sold_out'; // Purple: unavailable
  const pricing = getPointPricing(node);
  if ((pricing.surcharge || 0) > 0) return 'high_demand'; // Red: demand surcharge
  const cost = pricing.total !== null ? pricing.total : 120;
  if (cost <= 55) return 'discounted';  // Green: $0 - $55
  if (cost < 130) return 'standard';   // Blue: $55 - $130
  return 'congested';                  // Orange: $130+
}

function getHexagonLatLngs(centerLat: number, centerLng: number, radiusKm: number = 12.5): [number, number][] {
  const latRad = centerLat * Math.PI / 180;
  const kmPerLat = 111.132;
  const kmPerLng = 111.320 * Math.cos(latRad);
  const coords: [number, number][] = [];
  for (let i = 0; i < 6; i++) {
    const angleDeg = 30 + i * 60; // 30, 90, 150, 210, 270, 330 (pointy-topped)
    const angleRad = angleDeg * Math.PI / 180;
    const dLat = (radiusKm * Math.sin(angleRad)) / kmPerLat;
    const dLng = (radiusKm * Math.cos(angleRad)) / kmPerLng;
    coords.push([centerLat + dLat, centerLng + dLng]);
  }
  return coords;
}

function ensureSvgGradients() {
  return false;
}

// Algorithmic regional downsampling for the high-level blended gradient map
function getMacroMeshPoints(points: SurchargeRecord[], minDistanceKm = 160): SurchargeRecord[] {
  const sorted = [...points].sort((a, b) => {
    const costA = getPointPricing(a).total ?? 120;
    const costB = getPointPricing(b).total ?? 120;
    const prioA = a.status === 'sold_out' ? 999 : costA;
    const prioB = b.status === 'sold_out' ? 999 : costB;
    return prioB - prioA;
  });

  const selected: SurchargeRecord[] = [];
  for (const pt of sorted) {
    const tooClose = selected.some(s => calculateHaversineDistance(pt.lat, pt.lng, s.lat, s.lng) < minDistanceKm);
    if (!tooClose) {
      selected.push(pt);
    }
  }
  return selected;
}

function getBannerClass(rec: SurchargeRecord): string {
  if (rec.status === 'sold_out') return 'banner-sold_out';
  const pricing = getPointPricing(rec);
  if (isPending(rec)) return 'banner-unsampled';
  if ((pricing.surcharge || 0) > 0) return 'banner-high_demand';
  const cost = pricing.total !== null ? pricing.total : 120;
  if (cost >= 130) return 'banner-congested';
  if (cost > 55) return 'banner-standard';
  return 'banner-discount';
}

function getStatusTitle(rec: SurchargeRecord): string {
  if (rec.status === 'sold_out') return 'UNAVAILABLE (SOLD OUT)';
  const pricing = getPointPricing(rec);
  if (isPending(rec)) return 'UNSAMPLED CELL';
  const cost = pricing.total !== null ? pricing.total : 120;
  if ((pricing.surcharge || 0) > 0 || cost >= 130) return 'CONGESTION ADJUSTED';
  if (cost > 55) return 'STANDARD BASE RATE';
  return 'CHEAPEST / DISCOUNTED';
}

function getAdjustmentText(rec: SurchargeRecord): string {
  const pricing = getPointPricing(rec);
  const adj = pricing.adjustment;
  if (adj > 0) return `+${formatMoney(adj)}/mo (Congestion Adjustment)`;
  if (adj < 0) return `-${formatMoney(Math.abs(adj))}/mo (Regional Discount)`;
  return `$0.00/mo (Standard)`;
}

function formatDate(dateStr?: string): string {
  if (!dateStr) return 'Awaiting check';
  if (/^loading/i.test(dateStr)) return dateStr;
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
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
  } catch {
    return dateStr;
  }
}

function easeOutCubic(t: number): number {
  const inv = 1 - t;
  return 1 - inv * inv * inv;
}

function toUnitMercator(boundary: [number, number][]): Float64Array | null {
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

function attachMacroGeometryCache(list: MacroHex[], fadeTimestamp: number): MacroHex[] {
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

function traceUnitHex(ctx: CanvasRenderingContext2D, unitCoords: Float64Array, scale: number, ox: number, oy: number) {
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

      const ctx: CanvasRenderingContext2D = this._ctx;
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
      const baseAlpha = themeMode.value === 'light' ? 0.42 : 0.48;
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

      const settled = new Map<string, Float64Array[]>();
      const fading = new Map<string, { step: number; color: string; items: Float64Array[] }>();
      let hasActiveFade = modeProgress < 1;

      const addHex = (item: any, color: string) => {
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
        const list = gigaHexData.length > 0 ? gigaHexData : (megaHexData.length > 0 ? megaHexData : macroHexData);
        for (let i = 0; i < list.length; i++) addHex(list[i], list[i].color);
      } else if (zoom < LOWEST_HEX_ZOOM) {
        for (let i = 0; i < macroHexData.length; i++) addHex(macroHexData[i], macroHexData[i].color);
      } else {
        for (const cell of indexedCells.values()) {
          const fillColor = cell.fillColor || (cell.fillColor = getTierColor(cell));
          addHex(cell, fillColor);
        }
      }

      ctx.globalAlpha = baseAlpha * modeProgress;
      for (const [color, coordsList] of settled.entries()) {
        ctx.fillStyle = color;
        ctx.beginPath();
        for (let i = 0; i < coordsList.length; i++) {
          traceUnitHex(ctx, coordsList[i], scale, ox, oy);
        }
        ctx.fill();
      }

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
      const ctx: CanvasRenderingContext2D = this._ctx;
      const b = this._bounds;
      const size = b.getSize();
      const dpr = this._dpr || 1;
      const zoom = this._renderZoom ?? this._map.getZoom();

      ctx.setTransform(dpr, 0, 0, dpr, -b.min.x * dpr, -b.min.y * dpr);
      ctx.clearRect(b.min.x, b.min.y, size.x, size.y);

      if (!hoverCursorLatLng || zoom < LOWEST_HEX_ZOOM || this._map._animatingZoom) {
        return;
      }

      const h3Lib = h3 as any;
      const latLngToCell = h3Lib.latLngToCell || h3Lib.geoToH3;
      const gridDisk = h3Lib.gridDisk || h3Lib.kRing;
      if (typeof latLngToCell !== 'function' || typeof gridDisk !== 'function') return;

      let cursorR5: string;
      let ringKeys: string[];
      try {
        cursorR5 = latLngToCell(hoverCursorLatLng.lat, hoverCursorLatLng.lng, 5);
        ringKeys = gridDisk(cursorR5, 3);
      } catch {
        return;
      }

      const haloCells: SurchargeRecord[] = [];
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
      const refCenterPt = this._map.latLngToLayerPoint([refCell.centerLat ?? refCell.lat, refCell.centerLng ?? refCell.lng]);
      const uc = refCell.unitCoords!;
      const v0x = uc[0] * scale - ox;
      const v0y = uc[1] * scale - oy;
      const hexRadiusPx = Math.max(8, Math.hypot(v0x - refCenterPt.x, v0y - refCenterPt.y));
      const haloRadiusPx = hexRadiusPx * 4.4;

      const rgb = themeMode.value === 'light' ? '15, 23, 42' : '255, 255, 255';
      const grad = ctx.createRadialGradient(cursorPt.x, cursorPt.y, haloRadiusPx * 0.08, cursorPt.x, cursorPt.y, haloRadiusPx);
      grad.addColorStop(0.0, `rgba(${rgb}, 0.92)`);
      grad.addColorStop(0.38, `rgba(${rgb}, 0.56)`);
      grad.addColorStop(0.72, `rgba(${rgb}, 0.16)`);
      grad.addColorStop(1.0, `rgba(${rgb}, 0.0)`);

      ctx.beginPath();
      for (let i = 0; i < haloCells.length; i++) {
        traceUnitHex(ctx, haloCells[i].unitCoords!, scale, ox, oy);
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
    if (mapInstance) mapInstance.getContainer().style.cursor = '';
  }
  if (sharedCellTooltip && mapInstance) mapInstance.closeTooltip(sharedCellTooltip);
  if (hexHaloLayer) hexHaloLayer.redraw();
}

function updateHoverFromLatLng(latlng: any) {
  if (!mapInstance || mapInstance.getZoom() < LOWEST_HEX_ZOOM || mapInstance._animatingZoom) {
    clearHoverHalo();
    return;
  }

  hoverCursorLatLng = latlng;
  const h3Lib = h3 as any;
  const latLngToCell = h3Lib.latLngToCell || h3Lib.geoToH3;
  let cellKey: string | null = null;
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
    mapInstance.getContainer().style.cursor = hoveredCell ? 'pointer' : '';
    if (hoveredCell) {
      const pricing = getPointPricing(hoveredCell);
      const s = pricing.surcharge || 0;
      const fee = pricing.total !== null ? pricing.total : 120;
      const isSold = hoveredCell.status === 'sold_out';
      let tip = '';
      if (isSold) tip = 'Unavailable (Capacity Sold Out)';
      else if (s > 0) tip = `${formatMoney(fee)}/mo (Red: +$${s} Demand Surcharge)`;
      else if (fee >= 130) tip = `${formatMoney(fee)}/mo (Orange: $130+ Congestion Adjusted)`;
      else if (fee > 55) tip = `${formatMoney(fee)}/mo (Blue: $55–$130 Standard Rate)`;
      else tip = `${formatMoney(fee)}/mo (Green: $0–$55 Cheapest / Discount)`;

      if (!sharedCellTooltip) {
        sharedCellTooltip = L.tooltip({ className: 'starlink-hex-tooltip', direction: 'top', offset: [0, -10] });
      }
      sharedCellTooltip.setLatLng([hoveredCell.centerLat ?? hoveredCell.lat, hoveredCell.centerLng ?? hoveredCell.lng]).setContent(tip);
      mapInstance.openTooltip(sharedCellTooltip);
    } else if (sharedCellTooltip) {
      mapInstance.closeTooltip(sharedCellTooltip);
    }
  }

  if (hexHaloLayer) hexHaloLayer.redraw();
}

async function initMap() {
  if (typeof L === 'undefined') {
    await loadLeafletScript();
  }

  if (!mapCanvas.value) return;

  mapInstance = L.map(mapCanvas.value, {
    center: [39.8283, -98.5795],
    zoom: isMobileViewport() ? 3 : 5,
    minZoom: 3,
    maxZoom: 14,
    zoomControl: false
  });

  L.control.zoom({ position: 'bottomright' }).addTo(mapInstance);

  const tileUrls = ESRI_TILES[themeMode.value];
  baseTileLayer = L.tileLayer(tileUrls.base, {
    attribution: '&copy; Esri &mdash; Esri, DeLorme, NAVTEQ',
    maxZoom: 16
  }).addTo(mapInstance);

  refTileLayer = L.tileLayer(tileUrls.ref, {
    attribution: '',
    maxZoom: 16
  }).addTo(mapInstance);

  const layers = createHexCanvasLayers();
  hexBaseLayer = layers.base.addTo(mapInstance);
  hexHaloLayer = layers.halo.addTo(mapInstance);

  function getZoomMode(z: number): string {
    if (z <= 4) return 'outermost';
    if (z < LOWEST_HEX_ZOOM) return 'regional';
    return 'cells';
  }

  let lastZoomMode = getZoomMode(mapInstance.getZoom());
  mapInstance.on('zoomstart', clearHoverHalo);
  mapInstance.on('movestart', clearHoverHalo);

  mapInstance.on('zoomend', () => {
    const currentMode = getZoomMode(mapInstance.getZoom());
    if (currentMode !== lastZoomMode) {
      lastZoomMode = currentMode;
      modeFadeStart = performance.now();
      renderMarkers();
    }
    if (currentMode === 'cells') {
      ensureVisibleChunks();
    }
  });

  mapInstance.on('moveend', () => {
    if (mapInstance && mapInstance.getZoom() >= LOWEST_HEX_ZOOM) {
      ensureVisibleChunks();
    }
  });

  const mapContainer = mapInstance.getContainer();
  if (mapContainer) {
    mapContainer.addEventListener('touchstart', () => {
      lastTouchInteractionAt = Date.now();
      clearHoverHalo();
    }, { passive: true });
    mapContainer.addEventListener('pointerdown', (ev: any) => {
      if (ev.pointerType === 'touch') {
        lastTouchInteractionAt = Date.now();
        clearHoverHalo();
      }
    }, { passive: true });
  }

  mapInstance.on('mousemove', (e: any) => {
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

  mapInstance.on('mouseout', clearHoverHalo);

  mapInstance.on('click', (e: any) => {
    isRegionsMenuOpen.value = false;
    searchResults.value = [];
    if (searchInputRef.value && document.activeElement === searchInputRef.value) {
      searchInputRef.value.blur();
    }
    if (isCoarsePointer() || (Date.now() - lastTouchInteractionAt) < 1000) {
      clearHoverHalo();
    }
    handleMapClick(e.latlng.lat, e.latlng.lng);
  });

  await fetchSurchargeData();
  trackMapEvent('page_view', getDeviceCategory());
}

function loadLeafletScript(): Promise<void> {
  return new Promise((resolve) => {
    if ((window as any).L) return resolve();
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
    link.integrity = 'sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=';
    link.crossOrigin = '';
    document.head.appendChild(link);

    const script = document.createElement('script');
    script.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
    script.integrity = 'sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=';
    script.crossOrigin = '';
    script.onload = () => resolve();
    document.head.appendChild(script);
  });
}

// Fallback H3 parent aggregation if server cache is stale
function computeClientMacroHexes(points: any[], targetRes: number): MacroHex[] {
  if (!points || points.length === 0) return [];
  const groups = new Map<string, { sum: number; count: number; soldCount: number; latSum: number; lngSum: number }>();
  for (const pt of points) {
    const lat = Number(pt.lat);
    const lng = Number(pt.lng);
    if (isNaN(lat) || isNaN(lng)) continue;
    const cost = pt.total_monthly_fee ?? pt.monthly_service_fee ?? (pt.status === 'discounted' ? 55 : pt.status === 'congested' ? 143 : 120);
    const isSold = pt.status === 'sold_out';
    let parentCell: string | null = null;
    try {
      const latLngToCell = (h3 as any).latLngToCell || (h3 as any).geoToH3;
      const cellToParent = (h3 as any).cellToParent || (h3 as any).h3ToParent;
      if (typeof latLngToCell === 'function' && typeof cellToParent === 'function') {
        const r5 = latLngToCell(lat, lng, 5);
        parentCell = cellToParent(r5, targetRes);
      }
    } catch {
      parentCell = null;
    }
    if (!parentCell) continue;
    if (!groups.has(parentCell)) groups.set(parentCell, { sum: 0, count: 0, soldCount: 0, surchargeCount: 0, latSum: 0, lngSum: 0 });
    const g = groups.get(parentCell)!;
    g.sum += Number(cost);
    g.count++;
    g.latSum += lat;
    g.lngSum += lng;
    if (isSold) g.soldCount++;
    else if ((Number(pt.surcharge_amount) || 0) > 0) g.surchargeCount++;
  }
  const result: MacroHex[] = [];
  for (const [cell, g] of groups.entries()) {
    const avgPrice = Math.round((g.sum / g.count) * 100) / 100;
    let tier: 'discounted' | 'standard' | 'congested' | 'high_demand' | 'sold_out' = 'standard';
    let color = '#38bdf8';
    if (g.soldCount === g.count) { tier = 'sold_out'; color = '#c084fc'; }
    else if (g.surchargeCount * 2 >= g.count) { tier = 'high_demand'; color = '#ef4444'; }
    else if (avgPrice >= 130) { tier = 'congested'; color = '#f97316'; }
    else if (avgPrice > 55) { tier = 'standard'; color = '#38bdf8'; }
    else { tier = 'discounted'; color = '#10b981'; }

    let boundary: [number, number][] = [];
    try {
      const cellToBoundary = (h3 as any).cellToBoundary || (h3 as any).h3ToGeoBoundary;
      if (typeof cellToBoundary === 'function') boundary = cellToBoundary(cell);
    } catch {}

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

function upsertIndexedPoint(raw: any, detailsLoaded: boolean = false, fadeTimestamp: number = 0): SurchargeRecord | null {
  let ptObj: any = null;
  let h3Id: string | null = null;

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
  let centerLat = existingById?.centerLat ?? Number(ptObj.lat);
  let centerLng = existingById?.centerLng ?? Number(ptObj.lng);
  let boundary = existingById?.boundary ?? ptObj.boundary;
  let unitCoords = existingById?.unitCoords ?? ptObj.unitCoords;
  let isH3 = existingById?.isH3 ?? false;

  if (!key || !boundary) {
    if (key) {
      try {
        const h3Lib = h3 as any;
        const cellToBoundary = h3Lib.cellToBoundary || h3Lib.h3ToGeoBoundary;
        const cellToLatLng = h3Lib.cellToLatLng || h3Lib.h3ToGeo;
        if (typeof cellToBoundary === 'function') {
          boundary = cellToBoundary(key);
          if (typeof cellToLatLng === 'function') {
            const c = cellToLatLng(key);
            centerLat = c[0];
            centerLng = c[1];
          }
          isH3 = true;
        }
      } catch {}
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

  const resolvedKey = key!;
  const prev = indexedCells.get(resolvedKey);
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

  const merged: SurchargeRecord = {
    ...ptObj,
    h3Index: resolvedKey,
    cellKey: resolvedKey,
    centerLat,
    centerLng,
    boundary,
    unitCoords,
    fillColor: getTierColor(ptObj),
    fadeStart: prev ? (prev.fadeStart || 0) : fadeTimestamp,
    isH3
  };
  indexedCells.set(resolvedKey, merged);
  return merged;
}

function rebuildSurchargeArray() {
  rawSurchargeData = Array.from(indexedCells.values());
}

function normalizeLongitude(lng: number): number {
  if (!Number.isFinite(lng)) return lng;
  return ((((lng + 180) % 360) + 360) % 360) - 180;
}

function getVisibleRes2Keys(bounds: any): string[] {
  if (!bounds) return [];
  const h3Lib = h3 as any;
  const latLngToCell = h3Lib.latLngToCell || h3Lib.geoToH3;
  if (typeof latLngToCell !== 'function') return [];

  const keys = new Set<string>();
  try {
    const center = bounds.getCenter();
    const centerLng = normalizeLongitude(center.lng);
    const centerR2 = latLngToCell(center.lat, centerLng, 2);
    if (typeof h3Lib.gridDisk === 'function') {
      for (const k of h3Lib.gridDisk(centerR2, 1)) keys.add(k);
    } else {
      keys.add(centerR2);
    }
  } catch {}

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
        } catch {}
        if (lng >= e) break;
        lng = Math.min(e, lng + 1.4);
      }
      if (lat >= n) break;
      lat = Math.min(n, lat + 1.15);
    }
  }
  return Array.from(keys);
}

async function fetchRegionalChunkKeys(rawKeys: string[]): Promise<boolean> {
  const missing = rawKeys.filter(k => k && !loadedRegionChunks.has(k) && !inFlightRegionChunks.has(k));
  if (missing.length === 0) return false;

  const origin = getWorkerOrigin();
  let anyLoaded = false;

  const ingestChunkBatch = async (batch: string[]): Promise<boolean> => {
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
            for (const row of list) upsertIndexedPoint(row, false, fadeAt);
            batchAddedRows = true;
          }
        }
        if (batchAddedRows) {
          rebuildSurchargeArray();
          if (mapInstance && mapInstance.getZoom() >= LOWEST_HEX_ZOOM) {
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

  const batches: string[][] = [];
  for (let i = 0; i < missing.length; i += CHUNK_BATCH_SIZE) {
    const batch = missing.slice(i, i + CHUNK_BATCH_SIZE);
    batch.forEach(k => inFlightRegionChunks.add(k));
    batches.push(batch);
  }

  let cursor = 0;
  const workerCount = Math.min(CHUNK_MAX_CONCURRENCY, batches.length);
  const workers: Promise<void>[] = [];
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
  if (!mapInstance || fallbackAllPointsLoaded || mapInstance.getZoom() < LOWEST_HEX_ZOOM) return;
  const keys = getVisibleRes2Keys(mapInstance.getBounds());
  if (keys.length > 0) {
    await fetchRegionalChunkKeys(keys);
  }
}

async function ensureChunkForCoordinate(lat: number, lng: number) {
  if (fallbackAllPointsLoaded) return;
  try {
    const h3Lib = h3 as any;
    const latLngToCell = h3Lib.latLngToCell || h3Lib.geoToH3;
    if (typeof latLngToCell !== 'function') return;
    const r2 = latLngToCell(lat, lng, 2);
    const keys = typeof h3Lib.gridDisk === 'function' ? h3Lib.gridDisk(r2, 1) : [r2];
    await fetchRegionalChunkKeys(keys);
  } catch {}
}

async function fetchPointDetailsFromEdge(cellKey: string, lat: number, lng: number): Promise<SurchargeRecord | null> {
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
  } catch {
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
        for (const item of data) upsertIndexedPoint(item, !isCompact, fadeAt);
        fallbackAllPointsLoaded = true;
        rebuildSurchargeArray();
        if (gigaHexData.length === 0) gigaHexData = attachMacroGeometryCache(computeClientMacroHexes(rawSurchargeData, 2), fadeAt);
        if (macroHexData.length === 0) macroHexData = attachMacroGeometryCache(computeClientMacroHexes(rawSurchargeData, 4), fadeAt);
        supabaseOnline.value = true;
        computeStats();
        renderMarkers();
      }
    }
  } catch (err) {
    console.warn('Worker fallback points fetch failed:', err);
  }
}

async function fetchSurchargeData() {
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
      if (mData && typeof mData === 'object' && !Array.isArray(mData)) {
        macroHexData = attachMacroGeometryCache(mData.res4 || [], fadeAt);
        megaHexData = attachMacroGeometryCache(mData.res3 || [], fadeAt);
        gigaHexData = attachMacroGeometryCache(mData.res2 || [], fadeAt);
        if (mData.stats) macroStatsMeta = mData.stats;
      } else if (Array.isArray(mData)) {
        macroHexData = attachMacroGeometryCache(mData, fadeAt);
      }

      if (macroHexData.length > 0 || gigaHexData.length > 0) {
        supabaseOnline.value = true;
        computeStats();
        renderMarkers();
        if (mapInstance && mapInstance.getZoom() >= LOWEST_HEX_ZOOM) {
          ensureVisibleChunks();
        }
        return;
      }
    }
  } catch (err) {
    console.warn('Worker fetch attempt failed:', err);
  }

  await loadAllPointsFallback();
  if (fallbackAllPointsLoaded) return;

  // 2. Secondary: Direct Supabase fetch only if explicitly configured via runtime window.STARLINK_CONFIG
  if (SUPABASE_URL && SUPABASE_ANON_KEY && SUPABASE_ANON_KEY !== 'public-anon-key' && !SUPABASE_ANON_KEY.includes('...')) {
    try {
      const resp = await fetch(`${SUPABASE_URL}/rest/v1/starlink_surcharges?select=*&order=sampled_at.desc`, {
        headers: {
          'apikey': SUPABASE_ANON_KEY,
          'Authorization': `Bearer ${SUPABASE_ANON_KEY}`
        }
      });

      if (resp.ok) {
        const data = await resp.json();
        if (Array.isArray(data) && data.length > 0) {
          const fadeAt = performance.now();
          for (const row of data) upsertIndexedPoint(row, true, fadeAt);
          fallbackAllPointsLoaded = true;
          rebuildSurchargeArray();
          supabaseOnline.value = true;
          computeStats();
          renderMarkers();
          return;
        }
      }
    } catch (err) {
      console.warn('Direct Supabase fetch fallback failed:', err);
    }
  }

  rawSurchargeData = [];
  supabaseOnline.value = true;
  computeStats();
  renderMarkers();
  if (activeSelectionHex && inspectedLocation.value && inspectedLocation.value.status !== 'out_of_bounds') {
    const monoStroke = themeMode.value === 'light' ? '#000000' : '#ffffff';
    activeSelectionHex.setStyle({
      color: monoStroke,
      fillColor: monoStroke
    });
  }
}

function computeStats() {
  if (macroStatsMeta && !fallbackAllPointsLoaded && indexedCells.size < macroStatsMeta.totalSamples) {
    stats.totalSamples = macroStatsMeta.totalSamples;
    stats.discountNodes = macroStatsMeta.discountNodes;
    stats.surchargesFound = macroStatsMeta.surchargesFound;
    stats.avgMonthly = macroStatsMeta.avgMonthly;
    return;
  }

  const total = rawSurchargeData.length;
  stats.totalSamples = total;

  let discCount = 0;
  let surchCount = 0;
  let sumMonthly = 0;

  for (const item of rawSurchargeData) {
    const pricing = getPointPricing(item);
    const isSold = item.status === 'sold_out';

    if (!pricing.isUnsampled && pricing.total !== null) {
      sumMonthly += pricing.total;
    }

    if (!isSold) {
      const cost = pricing.total !== null ? pricing.total : 120;
      if ((pricing.surcharge || 0) > 0) surchCount++; // Red: Demand Surcharge
      else if (cost <= 55) discCount++;
    }
  }

  stats.discountNodes = discCount;
  stats.surchargesFound = surchCount;
  stats.avgMonthly = total > 0 ? Math.round(sumMonthly / total) : 120;
}

function renderMarkers() {
  if (hexBaseLayer) hexBaseLayer.redraw();
  if (hexHaloLayer) hexHaloLayer.redraw();
  filteredCount.value = indexedCells.size;
}

function ensureLowestHexZoom(lat: number, lng: number) {
  if (!mapInstance) return;
  if (mapInstance.getZoom() < LOWEST_HEX_ZOOM) {
    mapInstance.invalidateSize({ animate: false });
    mapInstance.flyTo([lat, lng], LOWEST_HEX_ZOOM, { duration: 0.65 });
  }
}

function toggleTheme() {
  themeMode.value = themeMode.value === 'dark' ? 'light' : 'dark';
  trackMapEvent('theme_toggle', themeMode.value);
  document.documentElement.setAttribute('data-theme', themeMode.value);
  try { localStorage.setItem(THEME_STORAGE_KEY, themeMode.value); } catch {}
  const urls = ESRI_TILES[themeMode.value];
  if (baseTileLayer && typeof baseTileLayer.setUrl === 'function') {
    baseTileLayer.setUrl(urls.base);
  }
  if (refTileLayer && typeof refTileLayer.setUrl === 'function') {
    refTileLayer.setUrl(urls.ref);
  }
  renderMarkers();
  if (activeSelectionHex && inspectedLocation.value && inspectedLocation.value.status !== 'out_of_bounds') {
    const monoStroke = themeMode.value === 'light' ? '#000000' : '#ffffff';
    activeSelectionHex.setStyle({
      color: monoStroke,
      fillColor: monoStroke
    });
  }
}

function ensureSidebarOpen() {
  if (isSidebarCollapsed.value) {
    isSidebarCollapsed.value = false;
    if (mapInstance) {
      mapInstance.invalidateSize({ animate: false });
      setTimeout(() => {
        if (mapInstance) mapInstance.invalidateSize();
      }, 250);
    }
  }
}

async function handleMapClick(lat: number, lng: number, options: { skipAutoZoom?: boolean } = {}) {
  isMobileDetailsExpanded.value = false;
  ensureSidebarOpen();
  const reqSeq = ++selectionRequestSeq;
  const snapped = snapToHexGrid(lat, lng);

  if (!options.skipAutoZoom) {
    ensureLowestHexZoom(snapped.centerLat, snapped.centerLng);
  }

  let existingNode = indexedCells.get(snapped.cellKey) || null;
  if (!existingNode) {
    await ensureChunkForCoordinate(snapped.centerLat, snapped.centerLng);
    if (reqSeq !== selectionRequestSeq) return;
    existingNode = indexedCells.get(snapped.cellKey) || null;
  }

  if (!existingNode) {
    existingNode = await fetchPointDetailsFromEdge(snapped.cellKey, snapped.centerLat, snapped.centerLng);
    if (reqSeq !== selectionRequestSeq) return;
    if (existingNode) {
      rebuildSurchargeArray();
      renderMarkers();
    }
  }

  if (existingNode) {
    inspectPoint(existingNode);
    const pricing = getPointPricing(existingNode);
    const cost = pricing.total !== null ? pricing.total : 120;
    const tierMetric = existingNode.status === 'sold_out'
      ? 'sold_out'
      : pricing.isUnsampled
        ? 'unsampled'
        : (pricing.surcharge || 0) > 0
          ? 'high_demand'
          : cost >= 130
            ? 'congested'
            : cost > 55
              ? 'standard'
              : 'discounted';
    trackMapEvent('cell_inspect', tierMetric);
  } else {
    const boundaryCheck = isCellOutOfBounds(snapped);
    if (boundaryCheck.outOfBounds) {
      trackMapEvent('cell_inspect', 'out_of_bounds');
      inspectedLocation.value = {
        lat: snapped.centerLat,
        lng: snapped.centerLng,
        surcharge_amount: null,
        status: 'out_of_bounds',
        sampled_at: new Date().toISOString(),
        isUnsampled: true
      };
      dropRadarPin(snapped.centerLat, snapped.centerLng, snapped.boundary, true, true);
    } else {
      trackMapEvent('cell_inspect', 'unsampled');
      inspectedLocation.value = {
        lat: snapped.centerLat,
        lng: snapped.centerLng,
        base_service_fee: null,
        service_price_adjustment: 0,
        total_monthly_fee: null,
        monthly_service_fee: null,
        surcharge_amount: null,
        status: 'unsampled',
        isUnsampled: true,
        location_name: `Unsampled Cell (${snapped.centerLat.toFixed(3)}°, ${snapped.centerLng.toFixed(3)}°)`,
        sampled_at: new Date().toISOString()
      };
      dropRadarPin(snapped.centerLat, snapped.centerLng, snapped.boundary, true, false);
    }
  }
}

const GREAT_LAKES_POLYGONS: [number, number][][] = [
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

const CONUS_BOUNDARY_POLYGON: [number, number][] = [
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

const ALASKA_BOUNDARY_POLYGON: [number, number][] = [
  [71.45, -156.6], [70.25, -148.0], [69.7, -141.0], [64.7, -141.0], [60.3, -141.0],
  [59.8, -135.4], [58.3, -133.5], [56.5, -131.5], [54.7, -129.9], [54.6, -133.5],
  [56.8, -135.8], [59.2, -139.0], [60.2, -146.5], [59.3, -151.9], [57.0, -153.5],
  [55.2, -162.5], [53.8, -166.5], [52.1, -174.5], [51.2, -179.9], [53.2, -179.9],
  [55.5, -163.0], [58.8, -161.8], [61.5, -166.2], [63.8, -165.0], [65.6, -168.1],
  [66.8, -162.5], [68.4, -166.8], [70.6, -160.0], [71.45, -156.6]
];

function isInWestAleutians(lat: number, lng: number): boolean {
  return lat >= 51.8 && lat <= 53.6 && ((lng >= 172.0 && lng <= 180.0) || (lng >= -188.0 && lng <= -180.0));
}

function pointInPolygon(lat: number, lng: number, poly: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1];
    const xj = poly[j][0], yj = poly[j][1];
    const intersect = ((xi > lat) !== (xj > lat)) && (lng < (yj - yi) * (lat - xi) / (xj - xi) + yi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function isInGreatLakes(lat: number, lng: number): boolean {
  return GREAT_LAKES_POLYGONS.some(poly => pointInPolygon(lat, lng, poly));
}

function isCellOutOfBounds(snapped: { centerLat: number; centerLng: number; boundary?: any[] }): { outOfBounds: boolean; reason: string } {
  const pts: [number, number][] = [[snapped.centerLat, snapped.centerLng]];
  if (Array.isArray(snapped.boundary)) {
    for (const v of snapped.boundary) pts.push([v[0], v[1]]);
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

function inspectPoint(node: SurchargeRecord) {
  ensureSidebarOpen();
  const snapped = snapToHexGrid(node.lat, node.lng);
  inspectedLocation.value = { ...node, cellKey: node.cellKey || snapped.cellKey, proximity_km: 0 };
  dropRadarPin(snapped.centerLat, snapped.centerLng, snapped.boundary, false, false);

  if (node.detailsLoaded === false) {
    const key = node.cellKey || snapped.cellKey;
    fetchPointDetailsFromEdge(key, snapped.centerLat, snapped.centerLng).then(hydrated => {
      if (hydrated) {
        rebuildSurchargeArray();
        computeStats();
        renderMarkers();
      }
      if (
        hydrated &&
        inspectedLocation.value &&
        (inspectedLocation.value.cellKey === key || inspectedLocation.value.h3Index === key)
      ) {
        inspectedLocation.value = { ...hydrated, cellKey: key, proximity_km: 0 };
      }
    });
  }
}

function dropRadarPin(lat: number, lng: number, boundary?: any, isUnsampled?: boolean, isOutOfBounds: boolean = false) {
  if (activePinMarker) {
    mapInstance.removeLayer(activePinMarker);
    activePinMarker = null;
  }
  if (activeSelectionHex) {
    mapInstance.removeLayer(activeSelectionHex);
    activeSelectionHex = null;
  }

  if (boundary && isUnsampled) {
    const monoStroke = themeMode.value === 'light' ? '#000000' : '#ffffff';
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
    }).addTo(mapInstance);
  }

  const radarIcon = L.divIcon({
    className: 'radar-pin-container',
    html: isOutOfBounds
      ? '<div class="radar-x-marker" aria-label="Out of map boundaries"><svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round"><line x1="4" y1="4" x2="16" y2="16"></line><line x1="16" y1="4" x2="4" y2="16"></line></svg></div>'
      : '<div class="radar-pulse"></div><div class="radar-dot"></div>',
    iconSize: [30, 30],
    iconAnchor: [15, 15]
  });

  activePinMarker = L.marker([lat, lng], { icon: radarIcon }).addTo(mapInstance);
}

function saveWorkerUrl() {
  const candidate = workerApiUrl.value.trim();
  if (!isSafeWorkerEndpoint(candidate)) {
    alert('Invalid Worker API URL. Must use HTTPS on *.workers.dev / tjhansen.net or localhost.');
    return;
  }
  workerApiUrl.value = candidate;
  localStorage.setItem('starlink_worker_url', candidate);
  alert('Worker API URL updated to: ' + candidate);
}

function retryLiveWorkerCheck() {
  if (liveQueryError.value) {
    const { lat, lng } = liveQueryError.value;
    triggerLiveWorkerCheck(lat, lng);
  }
}

async function triggerLiveWorkerCheck(lat: number, lng: number) {
  if (LIVE_CHECK_MAINTENANCE) return;
  isCheckingLive.value = true;
  liveQueryError.value = null;

  const targetUrl = `${workerApiUrl.value}?lat=${lat.toFixed(4)}&lng=${lng.toFixed(4)}&force=true`;

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);

    const resp = await fetch(targetUrl, { signal: controller.signal, cache: 'no-store' });
    clearTimeout(timeoutId);

    if (resp.ok) {
      const result = await resp.json();
      if (result.source === 'verified_live' || result.source === 'postgis_cache') {
        const updatedRecord: SurchargeRecord = {
          h3Index: inspectedLocation.value?.h3Index || inspectedLocation.value?.cellKey,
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
          location_name: result.location_name || `Coordinate (${lat.toFixed(3)}°N, ${lng.toFixed(3)}°W)`,
          proximity_km: 0,
          isLiveVerified: true,
          isUnsampled: false
        };
        inspectedLocation.value = updatedRecord;

        markLiveDirtyWindow();
        const updatedCell = upsertIndexedPoint(updatedRecord, true, performance.now());
        if (updatedCell) inspectedLocation.value = { ...updatedCell, proximity_km: 0 };
        rebuildSurchargeArray();
        computeStats();
        renderMarkers();
        dropRadarPin(lat, lng, undefined, false, false);
      } else if (result.status === 'out_of_bounds' || result.source === 'out_of_bounds') {
        const snapped = snapToHexGrid(lat, lng);
        inspectedLocation.value = {
          lat: snapped.centerLat,
          lng: snapped.centerLng,
          surcharge_amount: null,
          status: 'out_of_bounds',
          sampled_at: result.timestamp || new Date().toISOString(),
          isUnsampled: true
        };
        dropRadarPin(snapped.centerLat, snapped.centerLng, snapped.boundary, true, true);
      } else {
        inspectedLocation.value = {
          lat: result.lat || lat,
          lng: result.lng || lng,
          base_service_fee: null,
          service_price_adjustment: 0,
          total_monthly_fee: null,
          monthly_service_fee: null,
          surcharge_amount: result.surcharge_amount ?? null,
          status: result.status || 'unsampled',
          last_checked: result.last_checked || result.timestamp || new Date().toISOString(),
          sampled_at: result.timestamp || new Date().toISOString(),
          location_name: result.location_name || `Coordinate (${lat.toFixed(3)}°N, ${lng.toFixed(3)}°W)`,
          isUnsampled: true,
          proximity_km: 0
        };
        dropRadarPin(lat, lng, undefined, true, false);
      }
    } else {
      let errBody = '';
      try { errBody = await resp.text(); } catch {}
      liveQueryError.value = {
        message: `HTTP ${resp.status} (${resp.statusText}): ${errBody || 'Proxy error'}`,
        endpoint: targetUrl,
        lat,
        lng
      };
    }
  } catch (err: any) {
    console.error('Failed to trigger live service cost check:', err);
    let reason = '';
    if (err.name === 'AbortError') {
      reason = 'Request timed out after 12 seconds. The Worker API endpoint did not respond.';
    } else {
      reason = `Network connection failed (${err.message || 'DNS Resolution Failed'}).`;
    }

    liveQueryError.value = {
      message: reason,
      endpoint: targetUrl,
      lat,
      lng
    };
  } finally {
    isCheckingLive.value = false;
  }
}

let searchDebounceTimer: any = null;
function onSearchInput() {
  clearTimeout(searchDebounceTimer);
  if (!searchQuery.value || searchQuery.value.trim().length < 3) {
    searchResults.value = [];
    return;
  }

  searchDebounceTimer = setTimeout(async () => {
    try {
      const q = encodeURIComponent(`${searchQuery.value.trim()}, USA`);
      const resp = await fetch(`https://nominatim.openstreetmap.org/search?format=json&countrycodes=us&limit=5&q=${q}`);
      if (resp.ok) {
        const list = await resp.json();
        searchResults.value = list.map((item: any) => ({
          display_name: item.display_name,
          lat: parseFloat(item.lat),
          lon: parseFloat(item.lon)
        }));
      }
    } catch (e) {
      console.warn('Geocoding search failed:', e);
    }
  }, 350);
}

function executeSearch() {
  if (searchResults.value.length > 0) {
    selectSearchResult(searchResults.value[0]);
  }
}

function selectSearchResult(item: any) {
  searchQuery.value = item.display_name.split(',')[0];
  searchResults.value = [];
  if (searchInputRef.value && document.activeElement === searchInputRef.value) {
    searchInputRef.value.blur();
  }
  mapInstance.flyTo([item.lat, item.lon], 9, { duration: 1.4 });
  trackMapEvent('address_search', 'nominatim');
  handleMapClick(item.lat, item.lon, { skipAutoZoom: true });
}

function clearSearch() {
  searchQuery.value = '';
  searchResults.value = [];
}

function flyToRegion(center: [number, number], zoom: number) {
  if (mapInstance) {
    if (zoom >= LOWEST_HEX_ZOOM) {
      ensureChunkForCoordinate(center[0], center[1]);
    }
    mapInstance.flyTo(center, zoom, { duration: 1.2 });
  }
}

function resetMapBounds() {
  if (mapInstance) {
    mapInstance.flyTo([39.8283, -98.5795], isMobileViewport() ? 3 : 5, { duration: 1.2 });
  }
}

function toggleRegionsMenu() {
  searchResults.value = [];
  if (searchInputRef.value && document.activeElement === searchInputRef.value) {
    searchInputRef.value.blur();
  }
  isRegionsMenuOpen.value = !isRegionsMenuOpen.value;
}

function selectRegion(center: [number, number], zoom: number) {
  isRegionsMenuOpen.value = false;
  const labelMap: Record<string, string> = {
    '45.5,-120.5': 'Pacific NW',
    '38.5,-109.5': 'Intermountain',
    '36.5,-83': 'Appalachia',
    '32.5,-85.5': 'Southeast',
    '31,-99': 'Texas'
  };
  trackMapEvent('region_jump', labelMap[`${center[0]},${center[1]}`] || 'Region');
  flyToRegion(center, zoom);
}

function selectResetUs() {
  isRegionsMenuOpen.value = false;
  trackMapEvent('region_jump', 'Reset US');
  resetMapBounds();
}

function toggleMobileDetails() {
  isMobileDetailsExpanded.value = !isMobileDetailsExpanded.value;
  if (isMobileDetailsExpanded.value) {
    trackMapEvent('mobile_details_expand', 'expanded');
  }
}

function toggleSidebar() {
  isSidebarCollapsed.value = !isSidebarCollapsed.value;
  setTimeout(() => {
    if (mapInstance) mapInstance.invalidateSize();
  }, 250);
}

function closeSidebar() {
  isSidebarCollapsed.value = true;
  isMobileDetailsExpanded.value = false;
  setTimeout(() => {
    if (mapInstance) mapInstance.invalidateSize();
  }, 250);
}

function handleGlobalClick(e: MouseEvent) {
  if (isRegionsMenuOpen.value && regionsDropdownRef.value && !regionsDropdownRef.value.contains(e.target as Node)) {
    isRegionsMenuOpen.value = false;
  }
}

function handleGlobalKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && isRegionsMenuOpen.value) {
    isRegionsMenuOpen.value = false;
  }
}

function handleViewportResize() {
  const wasMob = viewportIsMobile.value;
  const nowMob = isMobileViewport();
  viewportIsMobile.value = nowMob;
  if (wasMob !== nowMob && !nowMob) {
    isSidebarCollapsed.value = false;
  }
  if (mapInstance) mapInstance.invalidateSize({ animate: false });
}

let updatePollTimer: any = null;
function handleVisibilityUpdate() {
  if (!document.hidden) checkForAppUpdate();
}
function handlePageShowUpdate(e: PageTransitionEvent) {
  if (e.persisted) checkForAppUpdate();
}

onMounted(() => {
  initMap();
  checkForAppUpdate();
  updatePollTimer = setInterval(checkForAppUpdate, 60000);
  document.addEventListener('visibilitychange', handleVisibilityUpdate);
  document.addEventListener('click', handleGlobalClick);
  document.addEventListener('keydown', handleGlobalKeydown);
  window.addEventListener('pageshow', handlePageShowUpdate);
  window.addEventListener('resize', handleViewportResize);
});

onBeforeUnmount(() => {
  if (updatePollTimer) {
    clearInterval(updatePollTimer);
    updatePollTimer = null;
  }
  document.removeEventListener('visibilitychange', handleVisibilityUpdate);
  document.removeEventListener('click', handleGlobalClick);
  document.removeEventListener('keydown', handleGlobalKeydown);
  window.removeEventListener('pageshow', handlePageShowUpdate);
  window.removeEventListener('resize', handleViewportResize);
  if (mapInstance) {
    mapInstance.remove();
    mapInstance = null;
  }
});
</script>

<style scoped>
@font-face {
  font-family: 'D-DIN';
  src: url('/fonts/D-DIN.woff2') format('woff2'),
       url('https://cdn.jsdelivr.net/gh/amcchord/datto-d-din@master/D-DIN.woff2') format('woff2');
  font-weight: 400;
  font-style: normal;
  font-display: swap;
}

@font-face {
  font-family: 'D-DIN';
  src: url('/fonts/D-DIN-Bold.woff2') format('woff2'),
       url('https://cdn.jsdelivr.net/gh/amcchord/datto-d-din@master/D-DIN-Bold.woff2') format('woff2');
  font-weight: 700;
  font-style: normal;
  font-display: swap;
}

@font-face {
  font-family: 'D-DIN';
  src: url('/fonts/D-DIN-Italic.woff2') format('woff2'),
       url('https://cdn.jsdelivr.net/gh/amcchord/datto-d-din@master/D-DIN-Italic.woff2') format('woff2');
  font-weight: 400;
  font-style: italic;
  font-display: swap;
}

.starlink-map-container,
.starlink-map-container *,
.font-mono,
.font-sans {
  font-family: 'D-DIN', -apple-system, BlinkMacSystemFont, sans-serif !important;
}

.starlink-map-container {
  position: relative;
  width: 100%;
  height: 100vh;
  height: 100dvh;
  display: flex;
  flex-direction: column;
  background-color: #000000;
  color: #ffffff;
  overflow: hidden;
  --accent: #ffffff;
  --accent-contrast: #000000;
  --accent-hover: #e5e5e5;
  --accent-glow: rgba(255, 255, 255, 0.18);
  --text-primary: #ffffff;
  --text-value: #f5f5f5;
  --border-dashed: rgba(255, 255, 255, 0.16);
  --tier-discount: #34d399;
  --tier-congested: #fb923c;
  --tier-high: #ef4444;
}

.starlink-map-container[data-theme="light"] {
  background-color: #ffffff;
  color: #000000;
  --accent: #000000;
  --accent-contrast: #ffffff;
  --accent-hover: #262626;
  --accent-glow: rgba(0, 0, 0, 0.12);
  --text-primary: #000000;
  --text-value: #111111;
  --border-dashed: rgba(0, 0, 0, 0.15);
  --tier-discount: #059669;
  --tier-congested: #ea580c;
  --tier-high: #dc2626;
}

/* Ambient Glows (disabled for pure monochrome UI) */
.ambient-glow,
.glow-secondary {
  display: none;
}

/* HUD Header */
.map-hud-header {
  height: 64px;
  background: rgba(0, 0, 0, 0.90);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border-bottom: 1px solid rgba(255, 255, 255, 0.14);
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 24px;
  z-index: 100;
  gap: 16px;
}

.hud-brand {
  display: flex;
  align-items: center;
  gap: 12px;
}

.hud-title-group {
  display: flex;
  align-items: center;
  gap: 10px;
}

.hud-title {
  font-size: 0.98rem;
  font-weight: 600;
  color: #ffffff;
  margin: 0;
  letter-spacing: -0.01em;
}

.hud-badge {
  font-size: 0.65rem;
  padding: 2px 7px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.08);
  color: #ffffff;
  border: 1px solid rgba(255, 255, 255, 0.2);
  letter-spacing: 0.05em;
}

/* Search Bar */
.hud-search-bar {
  position: relative;
  flex: 1;
  max-width: 480px;
}

.search-input-wrapper {
  position: relative;
  display: flex;
  align-items: center;
}

.search-icon {
  position: absolute;
  left: 14px;
  color: #64748b;
  pointer-events: none;
}

.search-input {
  width: 100%;
  padding: 8px 36px 8px 40px;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 8px;
  color: #f1f5f9;
  font-size: 0.88rem;
  outline: none;
  transition: border-color 180ms ease, background 180ms ease;
}
.search-input:focus {
  border-color: rgba(255, 255, 255, 0.45);
  background: rgba(255, 255, 255, 0.08);
}

.search-clear-btn {
  position: absolute;
  right: 12px;
  color: #94a3b8;
  font-size: 0.8rem;
  background: none;
  border: none;
  cursor: pointer;
}

.search-dropdown {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  right: 0;
  background: #0a0a0a;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 8px;
  list-style: none;
  padding: 6px 0;
  margin: 0;
  z-index: 120;
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.7);
  max-height: 280px;
  overflow-y: auto;
}

.search-dropdown-item {
  padding: 8px 14px;
  cursor: pointer;
  border-bottom: 1px solid rgba(255, 255, 255, 0.06);
  transition: background 120ms ease;
}
.search-dropdown-item:last-child {
  border-bottom: none;
}
.search-dropdown-item:hover {
  background: rgba(255, 255, 255, 0.08);
}

.item-name {
  font-size: 0.82rem;
  color: #f1f5f9;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.item-coords {
  font-size: 0.68rem;
  color: #64748b;
  margin-top: 2px;
}

/* Controls */
.hud-controls {
  display: flex;
  align-items: center;
  gap: 14px;
}

.status-indicator {
  display: flex;
  align-items: center;
  gap: 8px;
}

.pulse-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #eab308;
}
.pulse-dot.online {
  background: #10b981;
  box-shadow: 0 0 8px rgba(16, 185, 129, 0.6);
}

.status-label {
  font-size: 0.7rem;
  color: #94a3b8;
  letter-spacing: 0.05em;
}

.hud-action-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid rgba(255, 255, 255, 0.1);
  color: #cbd5e1;
  padding: 6px 12px;
  border-radius: 6px;
  font-size: 0.75rem;
  cursor: pointer;
  transition: all 180ms ease;
}
.hud-action-btn:hover {
  background: rgba(255, 255, 255, 0.1);
  color: #f8fafc;
}

/* Main Workspace */
.map-viewport-wrapper {
  flex: 1;
  position: relative;
  display: flex;
  overflow: hidden;
}

.map-canvas {
  flex: 1;
  height: 100%;
  background: #000000;
  z-index: 10;
}

/* Floating Legend */
.floating-legend {
  position: absolute;
  top: 18px;
  left: 18px;
  background: rgba(10, 10, 10, 0.92);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 8px;
  padding: 14px 16px;
  z-index: 50;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.6);
  min-width: 170px;
}

.legend-header {
  display: flex;
  justify-content: space-between;
  font-size: 0.75rem;
  font-weight: 600;
  color: #94a3b8;
  margin-bottom: 10px;
  padding-bottom: 6px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.07);
}

.legend-items {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.legend-item {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 0.76rem;
  color: #cbd5e1;
  user-select: none;
}

.legend-swatch {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  display: inline-block;
}
.swatch-green { background-color: #10b981; box-shadow: 0 0 6px rgba(16, 185, 129, 0.7); }
.swatch-cyan { background-color: #38bdf8; box-shadow: 0 0 6px rgba(56, 189, 248, 0.7); }
.swatch-orange { background-color: #f97316; box-shadow: 0 0 6px rgba(249, 115, 22, 0.7); }
.swatch-red { background-color: #ef4444; box-shadow: 0 0 6px rgba(239, 68, 68, 0.7); }
.swatch-purple { background-color: #c084fc; box-shadow: 0 0 6px rgba(192, 132, 252, 0.7); }

/* Header Regions Dropdown (Mobile Only) */
.regions-dropdown-container {
  position: relative;
  display: none;
}
.regions-trigger-btn {
  gap: 6px;
}
.regions-chevron {
  transition: transform 180ms ease;
}
.regions-dropdown-container.open .regions-chevron {
  transform: rotate(180deg);
}
.regions-menu-list {
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  min-width: 176px;
  background: #0a0a0a;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 8px;
  padding: 5px;
  margin: 0;
  list-style: none;
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.7);
  z-index: 300;
  display: none;
  flex-direction: column;
  gap: 2px;
}
.regions-dropdown-container.open .regions-menu-list {
  display: flex;
}
.regions-menu-item {
  width: 100%;
  text-align: left;
  background: none;
  border: none;
  color: #cbd5e1;
  padding: 8px 11px;
  border-radius: 6px;
  font-family: inherit;
  font-size: 0.76rem;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease;
}
.regions-menu-item:hover,
.regions-menu-item:active {
  background: rgba(255, 255, 255, 0.1);
  color: #ffffff;
}
.regions-menu-item.reset-view {
  color: #94a3b8;
}
.regions-menu-divider {
  height: 1px;
  background: rgba(255, 255, 255, 0.08);
  margin: 3px 6px;
}

/* Quick Jumps (Desktop) */
.corridor-quickjumps {
  position: absolute;
  bottom: 24px;
  left: 20px;
  display: flex;
  align-items: center;
  gap: 8px;
  background: rgba(10, 10, 10, 0.92);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 8px;
  padding: 8px 14px;
  z-index: 50;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.6);
}
.quickjump-label {
  font-size: 0.72rem;
  color: #737373;
}
.quickjump-btn {
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(255, 255, 255, 0.12);
  color: #d4d4d4;
  padding: 4px 10px;
  border-radius: 5px;
  font-size: 0.74rem;
  cursor: pointer;
  transition: all 150ms ease;
}
.quickjump-btn:hover {
  background: rgba(255, 255, 255, 0.14);
  color: #ffffff;
  border-color: rgba(255, 255, 255, 0.35);
}
.quickjump-btn.reset-btn {
  color: #a3a3a3;
  border-left: 1px solid rgba(255, 255, 255, 0.15);
  margin-left: 4px;
}

/* Telemetry Sidebar */
.telemetry-sidebar {
  width: 380px;
  height: 100%;
  background: #080808;
  border-left: 1px solid rgba(255, 255, 255, 0.14);
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  z-index: 60;
  box-shadow: -16px 0 40px rgba(0, 0, 0, 0.5);
}
.telemetry-sidebar.collapsed {
  display: none;
}

.starlink-map-container button,
.starlink-map-container input,
.starlink-map-container a {
  touch-action: manipulation;
}

.sidebar-section {
  padding: 20px 22px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}

.sidebar-heading-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 14px;
}

.sidebar-heading {
  font-size: 0.72rem;
  color: #737373;
  letter-spacing: 0.08em;
  margin-bottom: 14px;
}

.sidebar-heading-row .sidebar-heading {
  margin-bottom: 0;
}

.sidebar-sheet-handle,
.mobile-sheet-close {
  display: none;
}

.sidebar-disclaimer {
  margin-top: auto;
  padding: 12px 22px 14px;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
  font-size: 0.68rem;
  line-height: 1.45;
  color: #737373;
  opacity: 0.85;
}

/* Inspector Card */
.inspector-card {
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 8px;
  overflow: hidden;
}

.card-status-banner {
  padding: 12px 14px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  background: rgba(255, 255, 255, 0.06);
  border-bottom: 1px solid rgba(255, 255, 255, 0.12);
}
.card-header-titles {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}
.card-header-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.card-mobile-location,
.mobile-card-close,
.mobile-details-toggle {
  display: none;
}
.card-expandable-details {
  display: block;
}
.banner-discount {
  background: rgba(16, 185, 129, 0.14);
  border-bottom-color: rgba(16, 185, 129, 0.3);
}
.banner-discount .banner-surcharge {
  color: #34d399;
}
.banner-standard {
  background: rgba(56, 189, 248, 0.12);
  border-bottom-color: rgba(56, 189, 248, 0.25);
}
.banner-standard .banner-surcharge {
  color: #38bdf8;
}
.banner-congested {
  background: rgba(249, 115, 22, 0.14);
  border-bottom-color: rgba(249, 115, 22, 0.3);
}
.banner-congested .banner-surcharge {
  color: #fb923c;
}
.banner-high_demand {
  background: rgba(239, 68, 68, 0.15);
  border-bottom-color: rgba(239, 68, 68, 0.3);
}
.banner-high_demand .banner-surcharge {
  color: #ef4444;
}
.banner-sold_out {
  background: rgba(192, 132, 252, 0.15);
  border-bottom-color: rgba(192, 132, 252, 0.3);
}
.banner-sold_out .banner-surcharge {
  color: #c084fc;
}
.banner-unsampled {
  background: rgba(148, 163, 184, 0.1);
  border-bottom-color: rgba(148, 163, 184, 0.25);
}
.banner-unsampled .banner-surcharge {
  color: #94a3b8;
}
.banner-oob {
  background: rgba(148, 163, 184, 0.12);
  border-bottom-color: rgba(148, 163, 184, 0.25);
}
.out-of-bounds-body {
  padding: 16px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.out-of-bounds-lead {
  font-size: 0.86rem;
  font-weight: 600;
  color: #e2e8f0;
  line-height: 1.45;
  margin: 0;
}
.out-of-bounds-note {
  font-size: 0.8rem;
  color: #94a3b8;
  line-height: 1.5;
  margin: 0;
}
.out-of-bounds-coords {
  font-size: 0.72rem;
  color: #64748b;
  padding-top: 6px;
  border-top: 1px dashed rgba(255, 255, 255, 0.1);
}

.banner-title {
  font-size: 0.72rem;
  font-weight: 600;
  letter-spacing: 0.04em;
}
.banner-surcharge {
  font-size: 1.15rem;
  font-weight: 700;
}

.surcharge-alert-banner {
  margin: 10px 14px 2px 14px;
  padding: 8px 12px;
  background: rgba(239, 68, 68, 0.14);
  border: 1px solid rgba(239, 68, 68, 0.35);
  border-radius: 6px;
  display: flex;
  align-items: center;
  gap: 8px;
  color: #fca5a5;
  font-size: 0.74rem;
  font-weight: 600;
  letter-spacing: 0.02em;
}

.surcharge-none-banner {
  margin: 8px 14px 0 14px;
  padding: 6px 12px;
  background: rgba(16, 185, 129, 0.08);
  border: 1px solid rgba(16, 185, 129, 0.2);
  border-radius: 6px;
  display: flex;
  align-items: center;
  gap: 6px;
  color: #6ee7b7;
  font-size: 0.72rem;
}

.card-details {
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 0.75rem;
}

.detail-row {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
}
.detail-label {
  color: #64748b;
  flex-shrink: 0;
}
.detail-value {
  color: #e2e8f0;
  text-align: right;
  word-break: break-word;
}

.card-actions {
  padding: 14px;
  border-top: 1px solid rgba(255, 255, 255, 0.05);
}

.live-check-btn {
  width: 100%;
  padding: 10px 14px;
  background: var(--accent);
  border: 1px solid var(--border-dashed);
  color: var(--accent-contrast);
  border-radius: 6px;
  font-size: 0.8rem;
  font-weight: 600;
  letter-spacing: 0.04em;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  transition: all 180ms ease;
}
.live-check-btn:hover:not(:disabled) {
  background: var(--accent-hover);
  box-shadow: 0 0 14px var(--accent-glow);
}
.live-check-btn:disabled {
  background: rgba(128, 128, 128, 0.22);
  border-color: var(--border-dashed, rgba(255, 255, 255, 0.14));
  color: #737373;
  box-shadow: none;
  opacity: 0.78;
  cursor: not-allowed;
}

.live-check-note {
  font-size: 0.7rem;
  color: #64748b;
  margin-top: 8px;
  line-height: 1.4;
  text-align: center;
}

/* Empty Inspector */
.empty-inspector {
  text-align: center;
  padding: 24px 16px;
  color: #64748b;
}
.empty-icon {
  font-size: 1.8rem;
  margin-bottom: 8px;
}
.empty-text {
  font-size: 0.82rem;
  line-height: 1.5;
}

/* Stats Grid */
.stats-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.stat-box {
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.06);
  border-radius: 6px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.stat-number {
  font-size: 1.25rem;
  font-weight: 700;
}
.stat-label {
  font-size: 0.68rem;
  color: #64748b;
}

.text-accent { color: var(--text-primary); }
.text-green { color: #34d399; }
.text-orange { color: #fb923c; }
.text-crimson { color: #f43f5e; }

/* Specs List */
.specs-list {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 0.72rem;
  color: #94a3b8;
}
.spec-bullet {
  color: var(--text-primary);
  margin-right: 4px;
}

/* Error Diagnostic Card */
.card-error {
  border-color: rgba(239, 68, 68, 0.35);
}
.error-detail-box {
  background: rgba(239, 68, 68, 0.08);
  border: 1px solid rgba(239, 68, 68, 0.25);
  border-radius: 6px;
  padding: 10px;
  margin-bottom: 10px;
}
.error-detail-title {
  color: #ef4444;
  font-weight: 600;
  font-size: 0.7rem;
  margin-bottom: 4px;
}
.error-detail-msg {
  color: #fca5a5;
  font-size: 0.72rem;
  line-height: 1.4;
  margin-bottom: 8px;
}
.error-endpoint-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 0.68rem;
  color: #94a3b8;
}
.endpoint-code {
  background: rgba(0, 0, 0, 0.4);
  padding: 3px 6px;
  border-radius: 4px;
  color: #e2e8f0;
  word-break: break-all;
}

.worker-config-panel {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid rgba(255, 255, 255, 0.06);
}
.config-label {
  font-size: 0.7rem;
  color: #94a3b8;
}
.config-input-group {
  display: flex;
  gap: 6px;
}
.config-url-input {
  flex: 1;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 4px;
  padding: 4px 8px;
  color: #ffffff;
  font-size: 0.72rem;
}
.config-save-btn {
  background: var(--accent);
  color: var(--accent-contrast);
  border: none;
  border-radius: 4px;
  padding: 4px 10px;
  font-size: 0.7rem;
  font-weight: 600;
  cursor: pointer;
}
.config-help {
  font-size: 0.68rem;
  color: #64748b;
  line-height: 1.4;
}

/* SVG Hex Aura & Macro Mesh styles */
:deep(.starlink-cell-hex) {
  cursor: pointer;
  filter: none !important;
  box-shadow: none !important;
}
:deep(.starlink-cell-hex:hover) {
  filter: none !important;
  box-shadow: none !important;
}

:deep(.starlink-hex-aura) {
  pointer-events: none;
  opacity: 1.0;
}
:deep(.starlink-aura-congested) {
  fill: url(#hex-aura-congested) !important;
  stroke: none !important;
}
:deep(.starlink-aura-high_demand) {
  fill: url(#hex-aura-high_demand) !important;
  stroke: none !important;
}
:deep(.starlink-aura-standard) {
  fill: url(#hex-aura-standard) !important;
  stroke: none !important;
}
:deep(.starlink-aura-discounted) {
  fill: url(#hex-aura-discounted) !important;
  stroke: none !important;
}
:deep(.starlink-aura-sold_out) {
  fill: url(#hex-aura-sold_out) !important;
  stroke: none !important;
}

:deep(.starlink-macro-hex) {
  pointer-events: none !important;
  cursor: default !important;
  transition: opacity 180ms ease;
}

:deep(.starlink-mesh-aura) {
  pointer-events: none;
  opacity: 1.0;
}
:deep(.starlink-mesh-congested) {
  fill: url(#mesh-aura-congested) !important;
  stroke: none !important;
}
:deep(.starlink-mesh-high_demand) {
  fill: url(#mesh-aura-high_demand) !important;
  stroke: none !important;
}
:deep(.starlink-mesh-standard) {
  fill: url(#mesh-aura-standard) !important;
  stroke: none !important;
}
:deep(.starlink-mesh-discounted) {
  fill: url(#mesh-aura-discounted) !important;
  stroke: none !important;
}
:deep(.starlink-mesh-sold_out) {
  fill: url(#mesh-aura-sold_out) !important;
  stroke: none !important;
}

:deep(.starlink-hex-tooltip) {
  background: rgba(10, 10, 10, 0.95) !important;
  border: 1px solid rgba(255, 255, 255, 0.25) !important;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.6) !important;
  color: #ffffff !important;
  font-size: 0.76rem !important;
  padding: 5px 9px !important;
  border-radius: 4px !important;
}

/* Radar Animation Marker */
:deep(.radar-pin-container) {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
}
:deep(.radar-dot) {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--accent);
  border: 2px solid var(--accent-contrast);
  box-shadow: 0 0 10px var(--accent-glow);
}
:deep(.radar-pulse) {
  position: absolute;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 2px solid var(--accent);
  animation: radarPing 1.6s cubic-bezier(0, 0, 0.2, 1) infinite;
}
.starlink-map-container[data-theme="light"] .map-hud-header {
  background: rgba(255, 255, 255, 0.94);
  border-bottom-color: rgba(0, 0, 0, 0.13);
}
.starlink-map-container[data-theme="light"] .hud-title {
  color: #000000;
}
.starlink-map-container[data-theme="light"] .search-input {
  background: rgba(0, 0, 0, 0.05);
  border-color: rgba(0, 0, 0, 0.13);
  color: #000000;
}
.starlink-map-container[data-theme="light"] .search-input:focus {
  border-color: rgba(0, 0, 0, 0.45);
}
.starlink-map-container[data-theme="light"] .search-dropdown {
  background: #ffffff;
  border-color: rgba(0, 0, 0, 0.14);
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.12);
}
.starlink-map-container[data-theme="light"] .search-dropdown-item:hover {
  background: rgba(0, 0, 0, 0.06);
}
.starlink-map-container[data-theme="light"] .item-name {
  color: #000000;
}
.starlink-map-container[data-theme="light"] .hud-action-btn,
.starlink-map-container[data-theme="light"] .quickjump-btn {
  background: rgba(0, 0, 0, 0.05);
  border-color: rgba(0, 0, 0, 0.13);
  color: #333333;
}
.starlink-map-container[data-theme="light"] .hud-action-btn:hover,
.starlink-map-container[data-theme="light"] .quickjump-btn:hover {
  background: rgba(0, 0, 0, 0.1);
  color: #000000;
  border-color: rgba(0, 0, 0, 0.35);
}
.starlink-map-container[data-theme="light"] .regions-menu-list {
  background: #ffffff;
  border-color: rgba(0, 0, 0, 0.14);
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.12);
}
.starlink-map-container[data-theme="light"] .regions-menu-item {
  color: #334155;
}
.starlink-map-container[data-theme="light"] .regions-menu-item:hover,
.starlink-map-container[data-theme="light"] .regions-menu-item:active {
  background: rgba(0, 0, 0, 0.06);
  color: #000000;
}
.starlink-map-container[data-theme="light"] .regions-menu-divider {
  background: rgba(0, 0, 0, 0.08);
}
.starlink-map-container[data-theme="light"] .mobile-card-close,
.starlink-map-container[data-theme="light"] .mobile-details-toggle {
  background: rgba(0, 0, 0, 0.04);
  border-color: rgba(0, 0, 0, 0.12);
  color: #334155;
}
.starlink-map-container[data-theme="light"] .card-mobile-location {
  color: #475569;
}
.starlink-map-container[data-theme="light"] .map-canvas {
  background: #ffffff;
}
.starlink-map-container[data-theme="light"] .floating-legend,
.starlink-map-container[data-theme="light"] .corridor-quickjumps {
  background: rgba(255, 255, 255, 0.96);
  border-color: rgba(0, 0, 0, 0.13);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.12);
}
.starlink-map-container[data-theme="light"] .legend-header {
  color: #444444;
  border-bottom-color: rgba(0, 0, 0, 0.08);
}
.starlink-map-container[data-theme="light"] .legend-item {
  color: #222222;
}
.starlink-map-container[data-theme="light"] .telemetry-sidebar {
  background: #fafafa;
  border-left-color: rgba(0, 0, 0, 0.13);
  box-shadow: -16px 0 40px rgba(0, 0, 0, 0.1);
}
.starlink-map-container[data-theme="light"] .sidebar-disclaimer {
  border-top-color: rgba(0, 0, 0, 0.08);
  color: #64748b;
}
.starlink-map-container[data-theme="light"] .mobile-sheet-close {
  background: rgba(0, 0, 0, 0.05);
  border-color: rgba(0, 0, 0, 0.14);
  color: #444444;
}
.starlink-map-container[data-theme="light"] .inspector-card {
  background: rgba(255, 255, 255, 0.94);
  border-color: rgba(0, 0, 0, 0.13);
}
.starlink-map-container[data-theme="light"] .detail-value,
.starlink-map-container[data-theme="light"] .out-of-bounds-lead {
  color: #000000;
}
.starlink-map-container[data-theme="light"] .out-of-bounds-note {
  color: #444444;
}
.starlink-map-container[data-theme="light"] :deep(.starlink-cell-hex:hover) {
  stroke: #000000 !important;
}
.starlink-map-container[data-theme="light"] :deep(.starlink-hex-tooltip) {
  background: rgba(255, 255, 255, 0.96) !important;
  color: #000000 !important;
  border-color: rgba(0, 0, 0, 0.25) !important;
}
.starlink-map-container[data-theme="light"] :deep(.radar-x-marker) {
  color: #525252;
  filter: drop-shadow(0 1px 2px rgba(255, 255, 255, 0.9));
}

.theme-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 52px;
  height: 26px;
  border-radius: 9999px;
  padding: 0;
  cursor: pointer;
  outline: none;
  flex-shrink: 0;
  background: rgba(255, 255, 255, 0.08);
  border: 1px solid rgba(255, 255, 255, 0.16);
  transition: border-color 220ms ease, background-color 220ms ease;
}
.starlink-map-container[data-theme="light"] .theme-switch {
  background: rgba(0, 0, 0, 0.06);
  border: 1px solid rgba(0, 0, 0, 0.14);
}
.theme-switch-thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  pointer-events: none;
  z-index: 1;
  transform: translateX(26px);
  background: #000000;
  border: 1px solid rgba(255, 255, 255, 0.28);
  transition: transform 260ms cubic-bezier(0.16, 1, 0.3, 1), background-color 200ms ease, border-color 200ms ease;
}
.starlink-map-container[data-theme="light"] .theme-switch-thumb {
  transform: translateX(0);
  background: #ffffff;
  border: 1px solid rgba(0, 0, 0, 0.14);
}
.theme-switch-icons {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  height: 100%;
  padding: 0 6px;
  pointer-events: none;
  z-index: 2;
}
.theme-switch-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 12px;
  height: 12px;
}
.starlink-map-container[data-theme="dark"] .theme-switch-icon.icon-sun { color: #737373; opacity: 0.4; }
.starlink-map-container[data-theme="dark"] .theme-switch-icon.icon-moon { color: #ffffff; opacity: 1; }
.starlink-map-container[data-theme="light"] .theme-switch-icon.icon-sun { color: #000000; opacity: 1; }
.starlink-map-container[data-theme="light"] .theme-switch-icon.icon-moon { color: #737373; opacity: 0.4; }

:deep(.radar-x-marker) {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  color: #94a3b8;
  filter: drop-shadow(0 1px 4px rgba(0, 0, 0, 0.85));
}

@keyframes radarPing {
  75%, 100% {
    transform: scale(2.4);
    opacity: 0;
  }
}

.spinner {
  width: 14px;
  height: 14px;
  border: 2px solid rgba(128, 128, 128, 0.35);
  border-top-color: var(--accent-contrast);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

/* Responsiveness */
@media (hover: none) and (pointer: coarse) {
  :deep(.starlink-cell-hex:hover) {
    stroke: none !important;
    stroke-width: 0 !important;
    fill-opacity: initial !important;
  }
}

@media (max-width: 900px) {
  .map-hud-header {
    padding: 0 14px;
    gap: 12px;
  }
  .hud-search-bar {
    max-width: 280px;
  }
  .corridor-quickjumps {
    left: 12px;
    right: 12px;
    bottom: 16px;
    max-width: calc(100% - 76px);
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
    scrollbar-width: none;
  }
  .corridor-quickjumps::-webkit-scrollbar {
    display: none;
  }
  .quickjump-btn {
    flex-shrink: 0;
  }
  .telemetry-sidebar {
    position: absolute;
    right: 0;
    top: 0;
    bottom: 0;
    width: 340px;
    max-width: 100%;
    height: 100%;
  }
}

@media (max-width: 768px) {
  .map-hud-header {
    height: auto;
    flex-wrap: wrap;
    padding: calc(10px + env(safe-area-inset-top, 0px)) 12px 10px;
    gap: 8px 10px;
  }
  .hud-brand {
    flex: 1;
    min-width: 0;
  }
  .hud-title {
    font-size: 0.88rem;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .hud-badge {
    display: none;
  }
  .hud-controls {
    gap: 8px;
    flex-shrink: 0;
  }
  .regions-dropdown-container {
    display: block;
  }
  .desktop-only-toggle,
  .corridor-quickjumps {
    display: none;
  }
  .hud-action-btn {
    padding: 6px 10px;
    min-height: 36px;
    font-size: 0.72rem;
  }
  .regions-menu-list {
    min-width: 185px;
  }
  .regions-menu-item {
    padding: 10px 12px;
    font-size: 0.78rem;
  }
  .hud-search-bar {
    order: 3;
    flex: 1 0 100%;
    max-width: none;
    width: 100%;
  }
  .search-input {
    font-size: 16px;
    line-height: 1.3;
    padding: 8px 38px 8px 34px;
    border-radius: 8px;
    min-height: 40px;
  }
  .search-icon {
    left: 11px;
  }
  .search-clear-btn {
    right: 6px;
    min-width: 30px;
    min-height: 30px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .search-dropdown {
    max-height: 44dvh;
  }
  .search-dropdown-item {
    padding: 10px 12px;
  }
  .floating-legend {
    top: 10px;
    left: 10px;
    right: 10px;
    min-width: 0;
    width: auto;
    padding: 7px 10px;
    border-radius: 8px;
  }
  .legend-header {
    display: none;
  }
  .legend-items {
    flex-direction: row;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 5px 10px;
  }
  .legend-item {
    gap: 5px;
    font-size: 0.68rem;
    white-space: nowrap;
  }
  .legend-swatch {
    width: 9px;
    height: 9px;
    flex-shrink: 0;
  }
  :deep(.leaflet-bottom.leaflet-right) {
    bottom: calc(14px + env(safe-area-inset-bottom, 0px));
    right: 4px;
    transition: bottom 200ms ease;
  }
  .map-viewport-wrapper.mobile-sheet-open :deep(.leaflet-bottom.leaflet-right) {
    bottom: calc(106px + env(safe-area-inset-bottom, 0px));
  }
  :deep(.leaflet-control-zoom a) {
    width: 36px !important;
    height: 36px !important;
    line-height: 36px !important;
    font-size: 18px !important;
  }
  :deep(.leaflet-control-attribution) {
    font-size: 9px !important;
    max-width: calc(100vw - 70px);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .telemetry-sidebar {
    position: fixed;
    left: 0;
    right: 0;
    top: auto;
    bottom: 0;
    width: 100%;
    max-width: 100%;
    height: auto;
    max-height: min(68dvh, 560px);
    border-left: none;
    border-top: 1px solid rgba(255, 255, 255, 0.16);
    border-radius: 14px 14px 0 0;
    box-shadow: 0 -16px 40px rgba(0, 0, 0, 0.55);
    padding-bottom: env(safe-area-inset-bottom, 0px);
    z-index: 250;
  }
  .telemetry-sidebar.collapsed {
    display: none;
  }
  .starlink-map-container[data-theme="light"] .telemetry-sidebar {
    border-top-color: rgba(0, 0, 0, 0.14);
    box-shadow: 0 -14px 36px rgba(15, 23, 42, 0.14);
  }
  .telemetry-sidebar.has-selection .sidebar-sheet-handle,
  .telemetry-sidebar.has-selection .sidebar-heading-row {
    display: none;
  }
  .telemetry-sidebar.has-selection .sidebar-section {
    padding: 0;
    border-bottom: none;
  }
  .telemetry-sidebar.has-selection .inspector-card {
    border: none;
    border-radius: 0;
    background: transparent;
  }
  .sidebar-sheet-handle {
    display: flex;
    justify-content: center;
    padding: 10px 0 2px;
    flex-shrink: 0;
  }
  .sidebar-sheet-handle span {
    width: 38px;
    height: 4px;
    border-radius: 999px;
    background: rgba(148, 163, 184, 0.55);
  }
  .mobile-sheet-close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.16);
    background: rgba(255, 255, 255, 0.06);
    color: #cbd5e1;
    font-size: 0.9rem;
    cursor: pointer;
    flex-shrink: 0;
  }
  .sidebar-section {
    padding: 8px 16px 18px;
  }
  .card-status-banner {
    padding: 10px 12px;
    gap: 10px;
  }
  .banner-title {
    font-size: 0.69rem;
    line-height: 1.25;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .card-mobile-location {
    display: block;
    font-size: 0.74rem;
    color: #cbd5e1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .card-mobile-location:empty {
    display: none;
  }
  .desktop-oob-mark {
    display: none;
  }
  .mobile-card-close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    border-radius: 7px;
    border: 1px solid rgba(255, 255, 255, 0.16);
    background: rgba(255, 255, 255, 0.06);
    color: #cbd5e1;
    font-size: 0.85rem;
    cursor: pointer;
    flex-shrink: 0;
  }
  .mobile-details-toggle {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    width: 100%;
    padding: 8px 12px;
    min-height: 36px;
    background: rgba(255, 255, 255, 0.04);
    border: none;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
    color: #94a3b8;
    font-size: 0.72rem;
    font-weight: 600;
    letter-spacing: 0.06em;
    cursor: pointer;
  }
  .mobile-details-chevron {
    transition: transform 200ms ease;
  }
  .inspector-card.details-expanded .mobile-details-chevron {
    transform: rotate(180deg);
  }
  .card-expandable-details {
    display: none;
  }
  .inspector-card.details-expanded .card-expandable-details {
    display: block;
  }
  .card-details {
    padding: 10px 12px;
    gap: 7px;
  }
  .card-actions {
    padding: 10px 12px 12px;
  }
  .live-check-btn {
    min-height: 42px;
  }
  .telemetry-sidebar.has-selection:not(.details-expanded) .sidebar-disclaimer {
    display: none;
  }
  .sidebar-disclaimer {
    margin-top: 0;
    padding: 10px 16px 14px;
    font-size: 0.66rem;
  }
}
</style>

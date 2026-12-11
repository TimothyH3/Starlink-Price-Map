/**
 * Cloudflare Worker: Starlink Regional Service Cost & Surcharge Spatial API Proxy
 * Routes:
 *   - GET /check-fee?lat={lat}&lng={lng} or /api/check-fee
 *   - GET /points or /api/points
 *   - POST /ingest or /api/ingest
 *   - DELETE /points?filter=...
 *   - GET /api/cron-tick (Manual trigger / diagnostic)
 *   - GET /api/migrate-thresholds (Sync PostGIS database rows to new tier definitions)
 *
 * Scheduled Cron: Runs every 10 minutes ("* /10 * * * *") via native Cloudflare Cron Triggers.
 * Cost: $0.00 / month (Included entirely within free plan).
 */

import * as h3 from 'h3-js';
import { selectNextCronTargets, ExistingSamplePoint } from './sampler';
import {
  upsertEdgePoints,
  getRegionalChunksJson,
  getMacroHexesRawJson,
  getEdgePointDetails,
  readEdgeSampleIndex,
  seedMissingMacroGeometry,
  rebuildMacroSnapshots,
  warmRegionChunkCache,
  createPointsStreamResponse,
  computeH3Hierarchy,
  normalizeEdgeRow,
  NormalizedEdgeRow,
  STATUS_CODES
} from './edgeCache';

import {
  handleTrackAnalytics,
  handleGetAnalyticsSummary,
  renderAnalyticsDashboardHtml
} from './analytics';

export const CLIENT_VERSION = '2.24.0';
export const LIVE_CHECK_MAINTENANCE = false;

function getCacheControlHeader(url: URL, sMaxAgeSec: number = 120): string {
  if (url.searchParams.has('_ts') || url.searchParams.has('ts')) {
    return 'no-store';
  }
  return `public, max-age=30, s-maxage=${sMaxAgeSec}`;
}

export interface Env {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  ADMIN_API_KEY?: string;
  ALLOWED_ORIGINS?: string;
  DB?: D1Database;
}

export interface ServiceCostResult {
  lat: number;
  lng: number;
  base_service_fee: number | null;
  service_price_adjustment: number;
  total_monthly_fee: number | null;
  monthly_service_fee: number | null; // Alias of total_monthly_fee for backward compatibility
  surcharge_amount: number | null;
  status: 'discounted' | 'standard' | 'congested' | 'high_demand' | 'sold_out' | 'unsampled' | 'out_of_bounds';
  tier_label: string;
  adjustment_description?: string;
  location_name?: string;
  timestamp: string;
  last_checked?: string;
  source: 'verified_live' | 'postgis_cache' | 'standard_capacity' | 'unsampled' | 'cron_worker' | 'out_of_bounds';
  distance_km?: number;
  message?: string;
  starlink_verify_url: string;
}

export interface MacroHex {
  h3Index: string;
  resolution: number;
  centerLat: number;
  centerLng: number;
  avgPrice: number;
  count: number;
  tier: 'discounted' | 'standard' | 'congested' | 'high_demand' | 'sold_out';
  color: string;
  boundary: [number, number][];
}

export interface MacroHexBundle {
  res4: MacroHex[];
  res3: MacroHex[];
  res2: MacroHex[];
}

function formatPrice(val: number): string {
  return val % 1 === 0 ? val.toFixed(0) : val.toFixed(2);
}

// ---------------------------------------------------------------------------
// CONUS & WATER BODY BOUNDARY VERIFICATION
// ---------------------------------------------------------------------------
const CONUS_STATES = new Set([
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA', 'ID', 'IL', 'IN', 'IA',
  'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV',
  'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD',
  'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'DC'
]);

// Polygons covering water surfaces of the Great Lakes and Gulf of Mexico
const WATER_POLYGONS: Record<string, [number, number][]> = {
  lakeSuperior: [
    [46.75, -92.05], [47.0, -91.65], [47.4, -91.0], [47.9, -90.0], [48.0, -89.4],
    [48.3, -89.2], [48.8, -88.5], [49.0, -88.0], [48.8, -87.0], [48.8, -86.2],
    [48.0, -85.2], [47.5, -84.8], [46.85, -84.6], [46.78, -85.0], [46.72, -85.85],
    [46.56, -86.55], [46.62, -87.36], [46.92, -87.85], [47.42, -88.0], [47.42, -88.5],
    [47.05, -88.65], [46.84, -89.4], [46.75, -90.8], [46.75, -92.05]
  ],
  lakeMichigan: [
    [41.62, -87.20], [41.75, -87.50], [41.88, -87.60], [42.05, -87.66], [42.50, -87.80],
    [43.00, -87.88], [43.50, -87.75], [44.00, -87.60], [44.50, -87.45], [45.30, -87.00],
    [45.85, -87.00], [46.00, -86.50], [46.10, -85.70], [45.80, -84.75], [45.50, -84.95],
    [45.00, -85.40], [44.20, -86.35], [43.20, -86.35], [42.20, -86.45], [41.75, -86.85],
    [41.62, -87.20]
  ],
  lakeHuron: [
    [43.0, -82.4], [43.5, -82.5], [44.0, -83.0], [44.5, -83.4], [45.4, -83.5],
    [45.9, -84.3], [46.1, -84.1], [46.4, -83.7], [46.1, -82.5], [46.0, -81.0],
    [45.4, -80.4], [44.7, -79.8], [44.4, -80.5], [44.0, -81.7], [43.2, -82.0],
    [43.0, -82.4]
  ],
  lakeErie: [
    [41.4, -82.8], [41.6, -83.4], [41.9, -83.2], [42.0, -82.6], [42.3, -81.8],
    [42.7, -80.8], [42.9, -79.0], [42.8, -78.9], [42.5, -79.5], [42.1, -80.2],
    [41.7, -81.4], [41.4, -82.4], [41.4, -82.8]
  ],
  lakeOntario: [
    [43.3, -79.8], [43.6, -79.5], [43.8, -78.8], [44.0, -77.8], [44.2, -76.5],
    [44.0, -76.3], [43.6, -76.3], [43.3, -77.0], [43.2, -77.8], [43.2, -79.2],
    [43.3, -79.8]
  ],
  gulfOfMexico: [
    [24.0, -97.5], [26.0, -97.1], [27.8, -97.0], [28.5, -96.0], [29.0, -94.8],
    [29.4, -93.8], [29.2, -91.0], [28.8, -89.4], [30.0, -88.5], [30.0, -86.0],
    [29.6, -84.0], [28.0, -83.0], [26.5, -82.2], [25.0, -81.8], [24.3, -82.5],
    [24.0, -97.5]
  ]
};

function pointInPolygon(lat: number, lng: number, vs: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = vs.length - 1; i < vs.length; j = i++) {
    const xi = vs[i][0], yi = vs[i][1];
    const xj = vs[j][0], yj = vs[j][1];
    const intersect = ((yi > lng) !== (yj > lng)) &&
      (lat < (xj - xi) * (lng - yi) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

export function isWaterCoordinate(lat: number, lng: number): boolean {
  const inConusBox = lat >= 24.4 && lat <= 49.4 && lng >= -125.0 && lng <= -66.9;
  const inAlaskaBox = lat >= 51.0 && lat <= 71.6 && ((lng >= -179.9 && lng <= -129.9) || (lng >= 172.0 && lng <= 180.0));
  if (!inConusBox && !inAlaskaBox) {
    return true;
  }
  // Check Great Lakes and Gulf polygons
  for (const poly of Object.values(WATER_POLYGONS)) {
    if (pointInPolygon(lat, lng, poly)) {
      return true;
    }
  }
  return false;
}

const VALID_STATUS_SET = new Set(['discounted', 'standard', 'congested', 'high_demand', 'sold_out']);
const SAFE_DELETE_FILTER_RE = /^(id=eq\.\d+|location_name=like\.[A-Za-z0-9_.*%-]+|sample_type=eq\.[A-Za-z0-9_-]+)$/;
const UTF8_ENCODER = new TextEncoder();

function parseAllowedOrigin(request: Request, env: Env): string | null {
  const origin = request.headers.get('Origin');
  if (!origin) return null;

  try {
    const parsed = new URL(origin);
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return parsed.origin;
    }

    const configured = (env.ALLOWED_ORIGINS || 'https://tjhansen.net,https://www.tjhansen.net,https://timothyh3.github.io')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);

    if (configured.includes('*') || configured.includes(parsed.origin)) {
      return parsed.origin;
    }
  } catch {
    return null;
  }

  return null;
}

function buildCorsHeaders(request: Request, env: Env): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin'
  };

  const allowedOrigin = parseAllowedOrigin(request, env);
  if (allowedOrigin) {
    headers['Access-Control-Allow-Origin'] = allowedOrigin;
    headers['Access-Control-Allow-Methods'] = 'GET, POST, DELETE, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, X-Admin-Key';
    headers['Access-Control-Max-Age'] = '86400';
    headers['Vary'] = 'Origin';
  }

  return headers;
}

async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest('SHA-256', UTF8_ENCODER.encode(a)),
    crypto.subtle.digest('SHA-256', UTF8_ENCODER.encode(b))
  ]);
  const viewA = new Uint8Array(digestA);
  const viewB = new Uint8Array(digestB);
  let diff = 0;
  for (let i = 0; i < viewA.length; i++) {
    diff |= viewA[i] ^ viewB[i];
  }
  return diff === 0;
}

function extractAdminToken(request: Request): string {
  const authHeader = request.headers.get('Authorization') || '';
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  if (bearerMatch) {
    return bearerMatch[1].trim();
  }
  return (request.headers.get('X-Admin-Key') || '').trim();
}

async function hasValidAdminAuth(request: Request, env: Env): Promise<boolean> {
  const expected = env.ADMIN_API_KEY || '';
  if (expected.length < 16) return false;
  const provided = extractAdminToken(request);
  if (!provided) return false;
  return timingSafeEqualStrings(provided, expected);
}

async function requireAdminAuth(
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>
): Promise<Response | null> {
  const expected = env.ADMIN_API_KEY || '';
  if (expected.length < 16) {
    return new Response(
      JSON.stringify({ error: 'Admin endpoint unavailable: ADMIN_API_KEY is not configured.' }),
      { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
    );
  }
  if (!(await hasValidAdminAuth(request, env))) {
    return new Response(
      JSON.stringify({ error: 'Unauthorized' }),
      { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
    );
  }
  return null;
}

function sanitizeIngestRecord(raw: any): any | null {
  if (!raw || typeof raw !== 'object') return null;
  const lat = Number(raw.lat);
  const lng = Number(raw.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return null;
  }
  const status = typeof raw.status === 'string' && VALID_STATUS_SET.has(raw.status) ? raw.status : 'standard';
  const baseFee = raw.base_service_fee != null ? Number(raw.base_service_fee) : 120;
  const adj = raw.service_price_adjustment != null ? Number(raw.service_price_adjustment) : 0;
  const totalFee = raw.total_monthly_fee ?? raw.monthly_service_fee ?? (baseFee + adj);
  const totalNum = Number(totalFee);
  const surchargeNum = raw.surcharge_amount != null ? Number(raw.surcharge_amount) : 0;

  if (
    !Number.isFinite(baseFee) || baseFee < 0 || baseFee > 10000 ||
    !Number.isFinite(adj) || adj < -10000 || adj > 10000 ||
    !Number.isFinite(totalNum) || totalNum < 0 || totalNum > 10000 ||
    !Number.isFinite(surchargeNum) || surchargeNum < 0 || surchargeNum > 10000
  ) {
    return null;
  }

  return {
    ...raw,
    lat,
    lng,
    status,
    base_service_fee: baseFee,
    service_price_adjustment: adj,
    total_monthly_fee: totalNum,
    monthly_service_fee: totalNum,
    surcharge_amount: surchargeNum,
    location_name: typeof raw.location_name === 'string' ? raw.location_name.slice(0, 200) : undefined,
    adjustment_description: typeof raw.adjustment_description === 'string' ? raw.adjustment_description.slice(0, 160) : 'Service Price Adjustment',
    sample_type: typeof raw.sample_type === 'string' ? raw.sample_type.slice(0, 64) : undefined
  };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const corsHeaders = buildCorsHeaders(request, env);

    if (request.method === 'OPTIONS') {
      if (request.headers.get('Origin') && !corsHeaders['Access-Control-Allow-Origin']) {
        return new Response(null, { status: 403, headers: corsHeaders });
      }
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);
    const pathname = url.pathname;
    const supabaseKey = env.SUPABASE_SERVICE_ROLE_KEY || '';

    // Privacy-first user analytics ingestion endpoint (Origin-validated, cookieless)
    if (request.method === 'POST' && (pathname === '/track' || pathname === '/api/track')) {
      return handleTrackAnalytics(request, env.DB, corsHeaders, env.ADMIN_API_KEY || '');
    }

    // Ingest batch endpoint (authenticated + bounded + schema-validated)
    if (request.method === 'POST' && (pathname === '/ingest' || pathname === '/api/ingest')) {
      const authError = await requireAdminAuth(request, env, corsHeaders);
      if (authError) return authError;

      let body: any;
      try {
        body = await request.json();
      } catch {
        return new Response(
          JSON.stringify({ error: 'Invalid JSON payload for ingest' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      if (!body || typeof body !== 'object') {
        return new Response(
          JSON.stringify({ error: 'Invalid ingest body: expected JSON object or array of records.' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const rawRecords = Array.isArray(body) ? body : (Array.isArray(body.records) ? body.records : [body]);
      if (rawRecords.length === 0) {
        return new Response(
          JSON.stringify({ error: 'Empty ingest batch.' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      if (rawRecords.length > 45) {
        return new Response(
          JSON.stringify({ error: 'Batch exceeds max 45 records per ingest request.' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      try {
        let savedCount = 0;
        let rejectedCount = 0;
        const savedRecords: any[] = [];
        const errors: string[] = [];
        for (const candidate of rawRecords) {
          const rec = sanitizeIngestRecord(candidate);
          if (!rec) {
            rejectedCount++;
            continue;
          }
          const saveRes = await saveToSupabase(env, rec, supabaseKey, false);
          if (saveRes.ok) {
            savedCount++;
            const syncedIso = new Date().toISOString();
            rec.sampled_at = syncedIso;
            rec.last_checked = syncedIso;
            savedRecords.push(rec);
          } else {
            errors.push(`Upstream save failed (HTTP ${saveRes.status || 500})`);
          }
        }

        invalidateSupabaseDeltaCache();

        const skipD1 = url.searchParams.get('skipD1') === '1' || (body as any)?.skipD1 === true;
        let d1Synced = !skipD1;
        let d1Warning: string | undefined;
        if (!skipD1 && env.DB && savedRecords.length > 0) {
          try {
            await upsertEdgePoints(env.DB, savedRecords, { markDirty: true });
          } catch (d1Err: any) {
            d1Synced = false;
            d1Warning = d1Err?.message || 'D1 edge mirror skipped';
            console.warn('Ingest D1 mirror skipped:', d1Err);
          }
        }

        return new Response(
          JSON.stringify({
            success: errors.length === 0 && rejectedCount === 0,
            count: savedCount,
            d1Synced,
            ...(d1Warning ? { d1Warning } : {}),
            ...(rejectedCount > 0 ? { rejected: rejectedCount } : {}),
            ...(errors.length > 0 ? { errors } : {})
          }),
          { status: errors.length > 0 && savedCount === 0 ? 502 : 200, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
        );
      } catch (err: any) {
        console.error('Ingest execution error:', err);
        return new Response(
          JSON.stringify({ error: err?.message || 'Ingest failed' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    }

    // Cron diagnostic probe endpoint (POST + Admin Auth)
    if (pathname === '/api/cron-tick' || pathname === '/cron-tick') {
      if (request.method !== 'POST') {
        return new Response(
          JSON.stringify({ error: 'Method not allowed. Use POST.' }),
          { status: 405, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      const authError = await requireAdminAuth(request, env, corsHeaders);
      if (authError) return authError;

      try {
        const tickResult = await runScheduledSampling(env);
        const hasDbFailure = tickResult.db_errors.length > 0 && tickResult.saved_count === 0;
        return new Response(
          JSON.stringify({
            status: tickResult.db_errors.length > 0 ? 'error' : 'ok',
            type: 'manual_cron_trigger',
            timestamp: new Date().toISOString(),
            ...tickResult
          }),
          { status: hasDbFailure ? 502 : 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      } catch (err: any) {
        console.error('Cron tick error:', err);
        return new Response(
          JSON.stringify({ error: 'Cron tick execution failed' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    }

    // Database migration endpoint (POST + Admin Auth)
    if (pathname === '/api/migrate-thresholds' || pathname === '/migrate-thresholds') {
      if (request.method !== 'POST') {
        return new Response(
          JSON.stringify({ error: 'Method not allowed. Use POST.' }),
          { status: 405, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      const authError = await requireAdminAuth(request, env, corsHeaders);
      if (authError) return authError;

      try {
        const migrationResult = await migrateSupabaseThresholds(env, supabaseKey);
        return new Response(
          JSON.stringify({
            status: 'ok',
            timestamp: new Date().toISOString(),
            migration: migrationResult
          }),
          { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      } catch (err: any) {
        console.error('Threshold migration error:', err);
        return new Response(
          JSON.stringify({ error: 'Threshold migration failed' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    }

    // Administrative delete endpoint (Admin Auth + strict filter allowlist)
    if (request.method === 'DELETE' && (pathname === '/points' || pathname === '/api/points')) {
      const authError = await requireAdminAuth(request, env, corsHeaders);
      if (authError) return authError;

      if (!env.SUPABASE_URL || !supabaseKey) {
        return new Response(
          JSON.stringify({ error: 'Database credentials missing.' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const deleteFilter = url.searchParams.get('filter');
      if (!deleteFilter || !SAFE_DELETE_FILTER_RE.test(deleteFilter)) {
        return new Response(
          JSON.stringify({ error: 'Missing or disallowed filter parameter (expected id=eq.<num>, sample_type=eq.<val>, or location_name=like.<pattern>).' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      const deleteUrl = `${env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/starlink_surcharges?${deleteFilter}`;
      try {
        const delResp = await fetch(deleteUrl, {
          method: 'DELETE',
          headers: {
            'apikey': supabaseKey,
            'Authorization': `Bearer ${supabaseKey}`,
            'Prefer': 'return=representation'
          }
        });
        const respText = await delResp.text();
        return new Response(respText, {
          status: delResp.status,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      } catch (err: any) {
        console.error('Delete records error:', err);
        return new Response(
          JSON.stringify({ error: 'Failed to delete records from Supabase' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    }

    // Built-in Analytics Dashboard UI (client fetches protected /api/analytics with ADMIN_API_KEY)
    if (request.method === 'GET' && (pathname === '/analytics' || pathname === '/analytics/')) {
      return renderAnalyticsDashboardHtml();
    }

    // Authenticated Analytics Summary JSON API
    if (request.method === 'GET' && pathname === '/api/analytics') {
      const authError = await requireAdminAuth(request, env, corsHeaders);
      if (authError) return authError;
      if (!env.DB) {
        return new Response(
          JSON.stringify({ error: 'D1 binding DB is not configured.' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      const daysParam = parseInt(url.searchParams.get('days') || '30', 10) || 30;
      return handleGetAnalyticsSummary(env.DB, daysParam, corsHeaders);
    }

    // D1 Edge Cache bootstrap, sync, and maintenance endpoint (Admin Auth; mutations require POST)
    if (pathname === '/api/sync-d1' || pathname === '/sync-d1') {
      const authError = await requireAdminAuth(request, env, corsHeaders);
      if (authError) return authError;

      if (!env.DB) {
        return new Response(
          JSON.stringify({ error: 'D1 binding DB is not configured.' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      const action = url.searchParams.get('action') || 'status';
      if (action !== 'status' && request.method !== 'POST') {
        return new Response(
          JSON.stringify({ error: 'Mutating sync-d1 actions require POST.' }),
          { status: 405, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      try {
        if (action === 'sync') {
          const startPage = Math.max(0, parseInt(url.searchParams.get('startPage') || '0', 10) || 0);
          const pages = Math.min(20, Math.max(1, parseInt(url.searchParams.get('pages') || '6', 10) || 6));
          const fetchRes = await fetchPaginatedSupabaseRows<any>(env, supabaseKey, '*', pages, startPage);
          if (!fetchRes.ok) {
            return new Response(
              JSON.stringify({ error: fetchRes.error || 'Supabase read failed', rowsRead: fetchRes.rows.length }),
              { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            );
          }
          const upsertRes = await upsertEdgePoints(env.DB, fetchRes.rows, { markDirty: false });
          const maybeMore = fetchRes.rows.length >= pages * 1000;
          return new Response(
            JSON.stringify({
              ok: true,
              action: 'sync',
              startPage,
              pagesRequested: pages,
              rowsRead: fetchRes.rows.length,
              upsertedToD1: upsertRes.upserted,
              touchedRegions: upsertRes.touchedR2.length,
              nextPage: maybeMore ? startPage + pages : null
            }),
            { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
          );
        }

        if (action === 'seed-geom') {
          const limit = Math.min(500, Math.max(50, parseInt(url.searchParams.get('limit') || '450', 10) || 450));
          const geomRes = await seedMissingMacroGeometry(env.DB, limit);
          return new Response(
            JSON.stringify({ ok: true, action: 'seed-geom', ...geomRes }),
            { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
          );
        }

        if (action === 'macros') {
          const stats = await rebuildMacroSnapshots(env.DB);
          return new Response(
            JSON.stringify({ ok: true, action: 'macros', stats }),
            { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
          );
        }

        if (action === 'chunks') {
          const offset = Math.max(0, parseInt(url.searchParams.get('offset') || '0', 10) || 0);
          const limit = Math.min(36, Math.max(1, parseInt(url.searchParams.get('limit') || '25', 10) || 25));
          const warmRes = await warmRegionChunkCache(env.DB, offset, limit);
          return new Response(
            JSON.stringify({ ok: true, action: 'chunks', ...warmRes }),
            { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
          );
        }

        const [ptsCnt, geomCnt, cacheCnt] = await Promise.all([
          env.DB.prepare('SELECT COUNT(*) AS c FROM edge_points').first<{ c: number }>(),
          env.DB.prepare('SELECT COUNT(*) AS c FROM macro_geometry').first<{ c: number }>(),
          env.DB.prepare('SELECT COUNT(*) AS c FROM chunk_cache').first<{ c: number }>()
        ]);
        return new Response(
          JSON.stringify({
            ok: true,
            action: 'status',
            edge_points: Number(ptsCnt?.c || 0),
            macro_geometry: Number(geomCnt?.c || 0),
            chunk_cache: Number(cacheCnt?.c || 0)
          }),
          { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
        );
      } catch (err: any) {
        console.error('D1 sync action error:', err);
        return new Response(
          JSON.stringify({ error: 'D1 sync action failed' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    }

    if (request.method !== 'GET') {
      return new Response(
        JSON.stringify({ error: 'Method not allowed.' }),
        { status: 405, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Health check
    if (pathname === '/health' || pathname === '/') {
      return new Response(
        JSON.stringify({
          status: 'ok',
          service: 'starlink-service-cost-spatial-proxy',
          client_version: CLIENT_VERSION,
          maintenance: LIVE_CHECK_MAINTENANCE,
          cron: 'active (every 10 min)',
          time: new Date().toISOString()
        }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
      );
    }

    // Authoritative frontend version & maintenance signal (never cached)
    if (pathname === '/client-version' || pathname === '/api/client-version') {
      return new Response(
        JSON.stringify({
          version: CLIENT_VERSION,
          maintenance: LIVE_CHECK_MAINTENANCE,
          timestamp: new Date().toISOString()
        }),
        {
          status: 200,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store, no-cache, must-revalidate'
          }
        }
      );
    }

    // Deliver all ingested nodes (from D1 edge cache + Supabase delta if newer, else Supabase)
    if (pathname === '/points' || pathname === '/api/points') {
      const compact = url.searchParams.get('format') === 'compact';
      const cacheHeader = getCacheControlHeader(url, 120);
      if (env.DB) {
        try {
          const delta = await getSupabaseDeltaOverlay(env, env.DB, supabaseKey);
          const streamed = await createPointsStreamResponse(env.DB, compact, corsHeaders, delta.byR5, cacheHeader);
          if (streamed) return streamed;
        } catch (d1Err) {
          console.warn('D1 /api/points read failed, falling back to Supabase:', d1Err);
        }
      }
      if (compact) {
        const res = await fetchPaginatedSupabaseRows<any>(
          env,
          supabaseKey,
          'lat,lng,total_monthly_fee,monthly_service_fee,surcharge_amount,status',
          45
        );
        const tuples = (res.rows || []).map(r => {
          const lat = Math.round(Number(r.lat) * 10000) / 10000;
          const lng = Math.round(Number(r.lng) * 10000) / 10000;
          const fee = Number(r.total_monthly_fee ?? r.monthly_service_fee ?? (r.status === 'discounted' ? 55 : r.status === 'congested' ? 143 : 120));
          const surcharge = Number(r.surcharge_amount) || 0;
          const code = STATUS_CODES[r.status] ?? 1;
          return [null, lat, lng, fee, surcharge, code];
        });
        return new Response(
          JSON.stringify(tuples),
          {
            status: 200,
            headers: {
              ...corsHeaders,
              'Content-Type': 'application/json',
              'Cache-Control': cacheHeader
            }
          }
        );
      }
      const points = await fetchPointsFromSupabase(env);
      return new Response(
        JSON.stringify(points),
        {
          status: 200,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json',
            'Cache-Control': cacheHeader
          }
        }
      );
    }

    // Deliver precalculated high-level Uber H3 macro hexagons (D1 edge snapshot first, else client fallback)
    if (pathname === '/macro-hexes' || pathname === '/api/macro-hexes') {
      const resParam = url.searchParams.get('res');
      const cacheHeader = getCacheControlHeader(url, 120);
      if (env.DB) {
        try {
          const allowRefresh = url.searchParams.get('refresh') === '1' && await hasValidAdminAuth(request, env);
          const rawMacroJson = await getMacroHexesRawJson(
            env.DB,
            resParam,
            ctx,
            allowRefresh
          );
          if (rawMacroJson) {
            return new Response(rawMacroJson, {
              status: 200,
              headers: {
                ...corsHeaders,
                'Content-Type': 'application/json',
                'Cache-Control': cacheHeader
              }
            });
          }
        } catch (d1Err) {
          console.warn('D1 /api/macro-hexes read failed, signaling client compact fallback:', d1Err);
        }
      }

      return new Response(
        JSON.stringify({ res4: [], res3: [], res2: [], fallbackRequired: true }),
        {
          status: 200,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store'
          }
        }
      );
    }

    // Regional H3 Res 2 chunking endpoint for on-demand viewport streaming at zoom >= 7
    if (pathname === '/chunks' || pathname === '/api/chunks') {
      if (!env.DB) {
        return new Response(
          JSON.stringify({ format: 'tuple', chunks: {}, fallbackRequired: true }),
          { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
        );
      }
      try {
        const rawKeys = (url.searchParams.get('keys') || '')
          .split(',')
          .map(s => s.trim())
          .filter(Boolean);
        const delta = await getSupabaseDeltaOverlay(env, env.DB, supabaseKey);
        const jsonStr = await getRegionalChunksJson(env.DB, rawKeys, {
          ctx,
          bestEffortCacheWrite: true,
          deltaByR2: delta.byR2
        });
        return new Response(jsonStr, {
          status: 200,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json',
            'Cache-Control': getCacheControlHeader(url, 120)
          }
        });
      } catch (err) {
        console.warn('Regional chunks D1 read failed, signaling fallback:', err);
        return new Response(
          JSON.stringify({ format: 'tuple', chunks: {}, fallbackRequired: true }),
          { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
        );
      }
    }

    // On-demand single hex metadata lookup (D1 indexed PK read + Supabase delta overlay -> PostGIS fallback)
    if (pathname === '/point-details' || pathname === '/api/point-details') {
      const h3Param = url.searchParams.get('h3');
      const latParam = url.searchParams.get('lat');
      const lngParam = url.searchParams.get('lng');
      const lat = latParam ? parseFloat(latParam) : null;
      const lng = lngParam ? parseFloat(lngParam) : null;
      const cleanH3 = h3Param && /^[0-9a-f]{15}$/i.test(h3Param.trim()) ? h3Param.trim() : null;
      const targetH3 = cleanH3 || (lat !== null && lng !== null && Number.isFinite(lat) && Number.isFinite(lng) ? (computeH3Hierarchy(lat, lng)?.r5 || null) : null);
      const cacheHeader = getCacheControlHeader(url, 120);

      if (env.DB) {
        try {
          const [edgeRow, delta] = await Promise.all([
            getEdgePointDetails(env.DB, targetH3, lat, lng),
            getSupabaseDeltaOverlay(env, env.DB, supabaseKey)
          ]);
          const deltaRow = targetH3 ? delta.byR5.get(targetH3) : undefined;
          if (deltaRow && (!edgeRow || Date.parse(deltaRow.sampled_at) >= Date.parse(edgeRow.sampled_at || ''))) {
            return new Response(
              JSON.stringify({ found: true, ...formatEdgePointFromNormalized(deltaRow) }),
              {
                status: 200,
                headers: {
                  ...corsHeaders,
                  'Content-Type': 'application/json',
                  'Cache-Control': cacheHeader
                }
              }
            );
          }
          if (edgeRow) {
            return new Response(
              JSON.stringify({ found: true, ...edgeRow }),
              {
                status: 200,
                headers: {
                  ...corsHeaders,
                  'Content-Type': 'application/json',
                  'Cache-Control': cacheHeader
                }
              }
            );
          }
        } catch (d1Err) {
          console.warn('D1 /api/point-details read failed, falling back to PostGIS:', d1Err);
        }
      }

      if (lat !== null && lng !== null && Number.isFinite(lat) && Number.isFinite(lng) && env.SUPABASE_URL && supabaseKey) {
        const starlinkVerifyUrl = `https://www.starlink.com/residential?serviceAddress=${lat.toFixed(4)},${lng.toFixed(4)}`;
        const nearest = await queryPostGISProximity(env, lat, lng, starlinkVerifyUrl, supabaseKey);
        if (nearest) {
          const nearestH3 = computeH3Hierarchy(nearest.lat, nearest.lng)?.r5 || null;
          if (!targetH3 || nearestH3 === targetH3) {
            if (env.DB) {
              ctx.waitUntil(
                upsertEdgePoints(env.DB, [nearest], { markDirty: true }).catch(err =>
                  console.warn('D1 point-details write skipped:', err)
                )
              );
            }
            return new Response(
              JSON.stringify({ found: true, ...nearest, h3Index: nearestH3 }),
              { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
            );
          }
        }
      }

      return new Response(
        JSON.stringify({ found: false }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
      );
    }

    // Single location lookup: GET /check-fee?lat={lat}&lng={lng}
    if (pathname !== '/check-fee' && pathname !== '/api/check-fee') {
      return new Response(
        JSON.stringify({ error: 'Endpoint not found. Use /api/check-fee?lat={lat}&lng={lng} or /api/points' }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (LIVE_CHECK_MAINTENANCE) {
      return new Response(
        JSON.stringify({
          error: 'Site maintenance in progress. Please reload the page.',
          maintenance: true,
          version: CLIENT_VERSION
        }),
        {
          status: 503,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store'
          }
        }
      );
    }

    const latParam = url.searchParams.get('lat');
    const lngParam = url.searchParams.get('lng');

    if (!latParam || !lngParam) {
      return new Response(
        JSON.stringify({ error: "Missing required query parameters 'lat' and 'lng'." }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const lat = parseFloat(latParam);
    const lng = parseFloat(lngParam);

    if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return new Response(
        JSON.stringify({ error: "Invalid coordinate bounds. Latitude must be between -90 and 90, Longitude between -180 and 180." }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const starlinkVerifyUrl = `https://www.starlink.com/residential?serviceAddress=${lat.toFixed(4)},${lng.toFixed(4)}`;
    const forceLive = url.searchParams.get('force') === 'true' || url.searchParams.get('refresh') === 'true';

    // Immediate gatekeeper for water bodies / coordinates outside CONUS map bounds
    if (isWaterCoordinate(lat, lng)) {
      return new Response(
        JSON.stringify({
          lat,
          lng,
          base_service_fee: null,
          service_price_adjustment: 0,
          total_monthly_fee: null,
          monthly_service_fee: null,
          surcharge_amount: null,
          status: 'out_of_bounds',
          tier_label: 'Out of Map Boundaries',
          location_name: `Outside Supported US Area (${lat.toFixed(3)}°, ${lng.toFixed(3)}°)`,
          timestamp: new Date().toISOString(),
          source: 'out_of_bounds',
          message: 'Selected area is out of map boundaries. This map only supports residential US addresses.',
          starlink_verify_url: starlinkVerifyUrl
        } satisfies ServiceCostResult),
        {
          status: 200,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=3600'
          }
        }
      );
    }

    // Tier 1: Query Supabase PostGIS spatial cache (radius 25 km) unless forced
    let result: ServiceCostResult | null = null;
    if (!forceLive && env.SUPABASE_URL && supabaseKey) {
      result = await queryPostGISProximity(env, lat, lng, starlinkVerifyUrl, supabaseKey);
    }

    // Tier 2: If no PostGIS cache hit, attempt genuine Starlink live qualification
    if (!result) {
      result = await probeStarlinkLive(lat, lng, starlinkVerifyUrl);

      // Persist verified live result before returning so reloads reflect updated state immediately
      if (result && result.source === 'verified_live' && env.SUPABASE_URL && supabaseKey) {
        await saveToSupabase(env, result, supabaseKey);
      }
    }

    // Tier 3: Return unsampled status if unreachable
    const finalResult: ServiceCostResult = result || {
      lat,
      lng,
      base_service_fee: null,
      service_price_adjustment: 0,
      total_monthly_fee: null,
      monthly_service_fee: null,
      surcharge_amount: null,
      status: 'unsampled',
      tier_label: 'Unsampled Cell',
      location_name: `Coordinate (${lat.toFixed(3)}°N, ${lng.toFixed(3)}°W)`,
      timestamp: new Date().toISOString(),
      source: 'unsampled',
      message: 'No verified sample in database within 25 km. Awaiting background sampling pipeline ingestion.',
      starlink_verify_url: starlinkVerifyUrl
    };

    return new Response(
      JSON.stringify(finalResult),
      {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store'
        }
      }
    );
  },

  /**
   * Cloudflare Worker Native Cron Trigger handler
   * Runs automatically every 10 minutes on Cloudflare's edge isolates.
   */
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil((async () => {
      const res = await runScheduledSampling(env);
      if (res.db_errors.length > 0) {
        console.error('[Cron Trigger] Database write errors detected:', JSON.stringify(res.db_errors));
      }
    })());
  }
};

/**
 * Executes a CONUS-wide adaptive scheduled sampling step:
 * Discovers unsampled H3 cells nationwide (Pass 0 Res 3 -> Pass 1 Res 4 -> Pass 2 Res 5)
 * before refreshing stale cells (>30 days old).
 */
async function runScheduledSampling(env: Env): Promise<{
  sampled: any[];
  saved_count: number;
  db_errors: string[];
  heartbeat_ok?: boolean;
  discovery?: {
    active_pass: 0 | 1 | 2 | 'refresh';
    pass_total: number;
    existing_points: number;
    pass_coverage: Record<string, number | undefined>;
    attempted_probes: number;
  };
  message: string;
}> {
  const supabaseKey = env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!env.SUPABASE_URL || !supabaseKey) {
    return { sampled: [], saved_count: 0, db_errors: ['Supabase credentials missing'], message: 'Supabase credentials missing' };
  }

  let existingPoints: ExistingSamplePoint[] = [];
  let subrequestsUsed = 0;

  if (env.DB) {
    try {
      existingPoints = await readEdgeSampleIndex(env.DB);
    } catch (d1Err) {
      console.warn('[Cron Trigger] D1 sample index read failed, falling back to Supabase:', d1Err);
    }
  }

  if (existingPoints.length === 0) {
    const indexRes = await fetchPaginatedSupabaseRows<ExistingSamplePoint>(
      env,
      supabaseKey,
      'lat,lng,sampled_at',
      31
    );

    if (!indexRes.ok) {
      const heartbeatOk = await pingSupabaseTable(env, supabaseKey);
      const errMsg = indexRes.error || 'Failed to read existing coordinates from Supabase';
      return {
        sampled: [],
        saved_count: 0,
        db_errors: [errMsg],
        heartbeat_ok: heartbeatOk,
        message: `Aborted cron tick: ${errMsg}`
      };
    }
    existingPoints = indexRes.rows;
    subrequestsUsed = indexRes.fetchCount;
  }

  // Deterministic 10-minute tick index rotates cleanly across uncovered cells without external state
  const tickIndex = Math.floor(Date.now() / (10 * 60 * 1000));
  const selection = selectNextCronTargets(existingPoints, tickIndex);

  const TARGET_SAVES_PER_TICK = 2;
  const MAX_PROBES_PER_TICK = 4;
  const MAX_SUBREQUESTS_SAFE = 48; // Cloudflare Workers Free limit is 50 subrequests/invocation

  const results: any[] = [];
  const dbErrors: string[] = [];
  let savedCount = 0;
  let attemptedProbes = 0;

  for (const t of selection.candidates) {
    if (results.length >= TARGET_SAVES_PER_TICK || attemptedProbes >= MAX_PROBES_PER_TICK) {
      break;
    }
    // Reserve up to 4 fetches for probeStarlinkLive + 1 fetch for saveToSupabase
    if (subrequestsUsed + 5 > MAX_SUBREQUESTS_SAFE) {
      break;
    }

    if (isWaterCoordinate(t.lat, t.lng)) {
      console.warn(`[Cron Trigger] Skipping target in water body: ${t.name} (${t.lat}, ${t.lng})`);
      continue;
    }

    attemptedProbes++;
    subrequestsUsed += 4; // Conservative bound for reverse-geocode + lead + hydrate + pricing
    const starlinkVerifyUrl = `https://www.starlink.com/residential?serviceAddress=${t.lat.toFixed(4)},${t.lng.toFixed(4)}`;

    try {
      const liveRes = await probeStarlinkLive(t.lat, t.lng, starlinkVerifyUrl);
      if (liveRes && liveRes.source === 'verified_live') {
        liveRes.source = 'cron_worker';
        subrequestsUsed += 1;
        const saveRes = await saveToSupabase(env, liveRes, supabaseKey);
        if (saveRes.ok) {
          savedCount++;
        } else if (saveRes.error) {
          dbErrors.push(`${t.name}: ${saveRes.error}`);
        }
        results.push({
          target: t.name,
          pass: t.pass,
          lat: t.lat,
          lng: t.lng,
          total_monthly_fee: liveRes.total_monthly_fee,
          status: liveRes.status,
          location_name: liveRes.location_name,
          saved: saveRes.ok
        });
      }
    } catch (err: any) {
      console.error(`[Cron Trigger] Probe error for ${t.name}:`, err?.message || err);
    }
  }

  let heartbeatOk: boolean | undefined;
  if (savedCount > 0) {
    lastMacroCalcTime = 0;
  } else if (subrequestsUsed < MAX_SUBREQUESTS_SAFE) {
    heartbeatOk = await pingSupabaseTable(env, supabaseKey);
  }

  if (env.DB) {
    try {
      const macroMeta = await env.DB
        .prepare(`SELECT dirty, updated_at FROM chunk_cache WHERE cache_key = 'macro:4'`)
        .first<{ dirty: number; updated_at: string }>();
      const ageMs = macroMeta?.updated_at ? Date.now() - Date.parse(macroMeta.updated_at) : Infinity;
      if (!macroMeta || (macroMeta.dirty === 1 && ageMs >= 15 * 60 * 1000)) {
        await rebuildMacroSnapshots(env.DB);
      }
    } catch (err) {
      console.warn('[Cron Trigger] Macro snapshot refresh skipped:', err);
    }
  }

  return {
    sampled: results,
    saved_count: savedCount,
    db_errors: dbErrors,
    ...(heartbeatOk !== undefined ? { heartbeat_ok: heartbeatOk } : {}),
    discovery: {
      active_pass: selection.activePass,
      pass_total: selection.passTotal,
      existing_points: selection.existingCount,
      pass_coverage: selection.passCoverage,
      attempted_probes: attemptedProbes
    },
    message: `Cron tick completed (pass=${selection.activePass}, total=${selection.passTotal}, window_hits=${selection.passCoverage.uncoveredInWindow}/${selection.passCoverage.scannedWindow}). Probed ${results.length}/${attemptedProbes} valid targets, saved ${savedCount} to Supabase.`
  };
}

/**
 * Executes Starlink's exact address qualification and pricing flow:
 * 1. Reverse-geocode lat/lng -> place_id & address components
 * 2. POST /api/webagg/v1/public/leads -> processorToken
 * 3. GET /api/webagg/v1/public/sign-up/lead -> hydrates cart
 * 4. GET /api/webagg/v1/public/sign-up/pricing -> exact fee breakdown
 */
async function probeStarlinkLive(
  lat: number,
  lng: number,
  starlinkVerifyUrl: string
): Promise<ServiceCostResult | null> {
  const browserHeaders = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Origin': 'https://starlink.com',
    'Referer': 'https://starlink.com/residential'
  };

  try {
    // 1. Reverse geocode
    const geoResp = await fetch(
      `https://starlink.com/api/marketing/v1/addresses/reverse-geocode?latitude=${lat}&longitude=${lng}`,
      { headers: browserHeaders }
    );
    if (!geoResp.ok) return null;
    const geoData = await geoResp.json() as any;
    const geoContent: any[] = Array.isArray(geoData?.content) ? geoData.content : [];
    const firstMatch = geoContent[0];
    if (!firstMatch) {
      return {
        lat,
        lng,
        base_service_fee: null,
        service_price_adjustment: 0,
        total_monthly_fee: null,
        monthly_service_fee: null,
        surcharge_amount: null,
        status: 'out_of_bounds',
        tier_label: 'Out of Map Boundaries',
        location_name: `Outside Supported US Area (${lat.toFixed(3)}°, ${lng.toFixed(3)}°)`,
        timestamp: new Date().toISOString(),
        source: 'out_of_bounds',
        message: 'Selected area is out of map boundaries. This map only supports residential US addresses.',
        starlink_verify_url: starlinkVerifyUrl
      };
    }

    // Merge address components across all returned reverse-geocode specificity levels.
    // Unaddressed rural areas (e.g. most of Nevada BLM land) return a bare global Plus Code in content[0]
    // with state/country metadata in content[1..N].
    const comps: Record<string, { short_name: string; long_name: string }> = {};
    for (const entry of geoContent) {
      for (const c of entry.address_components || []) {
        for (const t of c.types || []) {
          if (!comps[t]) {
            comps[t] = { short_name: c.short_name, long_name: c.long_name };
          }
        }
      }
    }

    const country = comps['country']?.short_name || '';
    const stateShort = comps['administrative_area_level_1']?.short_name || '';
    const stateLong = comps['administrative_area_level_1']?.long_name || '';
    const county = comps['administrative_area_level_2']?.long_name || '';
    const city = comps['locality']?.long_name || '';
    const zipCode = comps['postal_code']?.short_name || '';

    // Gatekeeper: Must resolve to a US state within CONUS boundaries
    if (country !== 'US' || !CONUS_STATES.has(stateShort)) {
      console.warn(`[Starlink Live] Address is outside CONUS: ${firstMatch.formatted_address} (${stateShort}, ${country})`);
      return {
        lat,
        lng,
        base_service_fee: null,
        service_price_adjustment: 0,
        total_monthly_fee: null,
        monthly_service_fee: null,
        surcharge_amount: null,
        status: 'out_of_bounds',
        tier_label: 'Out of Map Boundaries',
        location_name: firstMatch.formatted_address || `Outside Supported US Area (${lat.toFixed(3)}°, ${lng.toFixed(3)}°)`,
        timestamp: new Date().toISOString(),
        source: 'out_of_bounds',
        message: 'Selected area is out of map boundaries. This map only supports residential US addresses.',
        starlink_verify_url: starlinkVerifyUrl
      };
    }

    // Pick readable US location label if content[0] is only a bare Plus Code (e.g. "85G2RVX2+X2")
    const genericStateUnnamed = stateLong ? `Unnamed Road, ${stateLong}, USA` : '';
    const readableMatch = geoContent.find((entry) => {
      const addr: string = entry.formatted_address || '';
      const types: string[] = entry.types || [];
      if (!addr || !addr.includes(',')) return false;
      if (types.includes('administrative_area_level_1') || types.includes('country')) return false;
      if (genericStateUnnamed && addr === genericStateUnnamed) return false;
      return true;
    });
    const fallbackRegionLabel = county
      ? `${county}, ${stateShort}, USA`
      : city
        ? `${city}, ${stateShort}, USA`
        : `${stateLong || stateShort}, USA`;
    const resolvedLocationName = (firstMatch.formatted_address && firstMatch.formatted_address.includes(','))
      ? firstMatch.formatted_address
      : (readableMatch?.formatted_address || fallbackRegionLabel);

    // 2. Create Lead
    const leadPayload = {
      source: 0,
      sourceV2: '1',
      leadAttributes: {
        page: '/residential',
        activation: 'false'
      },
      countryCode: country,
      locale: 'en-US',
      latitude: lat,
      longitude: lng,
      formattedAddress: firstMatch.formatted_address || resolvedLocationName,
      placeId: firstMatch.place_id || readableMatch?.place_id,
      zipCode: zipCode,
      region: stateShort,
      administrativeArea: stateLong,
      locality: city
    };

    const leadResp = await fetch('https://starlink.com/api/webagg/v1/public/leads', {
      method: 'POST',
      headers: {
        ...browserHeaders,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(leadPayload)
    });
    if (!leadResp.ok) return null;
    const leadData = await leadResp.json() as any;
    const processorToken = leadData?.content?.processorToken;
    if (!processorToken) return null;

    // 3. Hydrate lead/cart session
    const hydrateResp = await fetch(
      `https://starlink.com/api/webagg/v1/public/sign-up/lead?processorToken=${processorToken}`,
      {
        headers: {
          ...browserHeaders,
          'Referer': `https://starlink.com/order?processorToken=${processorToken}`
        }
      }
    );
    if (!hydrateResp.ok) return null;

    // 4. Retrieve exact pricing breakdown
    const priceResp = await fetch(
      `https://starlink.com/api/webagg/v1/public/sign-up/pricing?processorToken=${processorToken}`,
      {
        headers: {
          ...browserHeaders,
          'Referer': `https://starlink.com/order?processorToken=${processorToken}`
        }
      }
    );
    if (!priceResp.ok) return null;
    const priceData = await priceResp.json() as any;
    const content = priceData?.content || {};

    const surchargeProds = content.demandSurchargeProducts || [];
    let surcharge = 0;
    if (surchargeProds.length > 0) {
      surcharge = surchargeProds[0].price || 0;
    }

    const deposit = content.depositAmount || 0;
    const baseServiceFee = content.serviceAmount ?? 120;

    // Authentically extract Service Price Adjustment from Starlink promotionEvaluation
    let servicePriceAdjustment = 0;
    let adjustmentDesc = 'Service Price Adjustment';

    const promoApps = content.promotionEvaluation?.promotionApplications || [];
    for (const app of promoApps) {
      const desc = (app.publicDescription || app.description || '').trim();
      if (/service.*adjustment|price.*adjustment/i.test(desc)) {
        servicePriceAdjustment = Number(app.unitDelta ?? app.lineDelta ?? 0);
        adjustmentDesc = app.publicDescription || 'Service Price Adjustment';
        break;
      }
    }

    // Total monthly service cost includes the adjustment added to the base
    const totalMonthlyFee = Math.round((baseServiceFee + servicePriceAdjustment) * 100) / 100;

    let status: 'discounted' | 'standard' | 'congested' | 'high_demand' | 'sold_out' = 'standard';
    let tierLabel = `$${formatPrice(totalMonthlyFee)}/mo Standard Base Rate`;

    // Service tiers: Green: <= $55, Blue: $55-130, Orange: $130+, Red: Demand Surcharge, Purple: unavailable
    if (deposit > 0) {
      status = 'sold_out';
      tierLabel = 'Unavailable (Sold Out)';
    } else if (surcharge > 0) {
      status = 'high_demand';
      tierLabel = `+$${surcharge} Demand Surcharge ($${formatPrice(totalMonthlyFee)}/mo)`;
    } else if (totalMonthlyFee >= 130) {
      status = 'congested';
      tierLabel = `$${formatPrice(totalMonthlyFee)}/mo (Congested)`;
    } else if (totalMonthlyFee > 55) {
      status = 'standard';
      tierLabel = `$${formatPrice(totalMonthlyFee)}/mo (Standard)`;
    } else {
      status = 'discounted';
      tierLabel = `$${formatPrice(totalMonthlyFee)}/mo (Discounted)`;
    }

    let summaryMsg = '';
    if (deposit > 0) {
      summaryMsg = `Verified live from Starlink checkout: Cell capacity currently sold out (Waitlist deposit required).`;
    } else if (surcharge > 0) {
      summaryMsg = `Verified live from Starlink checkout: $${formatPrice(totalMonthlyFee)}/mo service ($${formatPrice(baseServiceFee)} base ${servicePriceAdjustment >= 0 ? '+' : '-'}$${formatPrice(Math.abs(servicePriceAdjustment))} adjustment) + $${surcharge} one-time congestion surcharge.`;
    } else if (servicePriceAdjustment !== 0) {
      const sign = servicePriceAdjustment > 0 ? '+' : '-';
      summaryMsg = `Verified live from Starlink checkout: $${formatPrice(totalMonthlyFee)}/mo service ($${formatPrice(baseServiceFee)} base ${sign}$${formatPrice(Math.abs(servicePriceAdjustment))} ${adjustmentDesc}).`;
    } else {
      summaryMsg = `Verified live from Starlink checkout: $${formatPrice(totalMonthlyFee)}/mo standard residential plan.`;
    }

    return {
      lat,
      lng,
      base_service_fee: baseServiceFee,
      service_price_adjustment: servicePriceAdjustment,
      total_monthly_fee: totalMonthlyFee,
      monthly_service_fee: totalMonthlyFee,
      surcharge_amount: surcharge,
      status,
      tier_label: tierLabel,
      adjustment_description: adjustmentDesc,
      location_name: resolvedLocationName || `${city}, ${stateShort}`,
      timestamp: new Date().toISOString(),
      source: 'verified_live',
      message: summaryMsg,
      starlink_verify_url: starlinkVerifyUrl
    };
  } catch (err) {
    console.error('Starlink live probe error:', err);
    return null;
  }
}

/**
 * Queries Supabase PostGIS RPC for verified nodes within 25 km
 */
async function queryPostGISProximity(
  env: Env,
  lat: number,
  lng: number,
  starlinkVerifyUrl: string,
  apiKey: string
): Promise<ServiceCostResult | null> {
  const rpcUrl = `${env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/rpc/get_nearby_surcharge`;

  if (!apiKey) return null;

  try {
    const resp = await fetch(rpcUrl, {
      method: 'POST',
      headers: {
        'apikey': apiKey,
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        p_lat: lat,
        p_lng: lng,
        p_radius_km: 10.0,
        p_max_age_days: 30
      })
    });

    if (resp.ok) {
      const rows = await resp.json() as any[];
      if (Array.isArray(rows) && rows.length > 0) {
        const nearest = rows[0];
        const surcharge = nearest.surcharge_amount || 0;
        const totalMonthlyFee = nearest.total_monthly_fee ?? nearest.monthly_service_fee ?? (nearest.status === 'discounted' ? 55 : nearest.status === 'congested' ? 143 : 120);
        const baseService = nearest.base_service_fee ?? (totalMonthlyFee >= 130 ? 130 : totalMonthlyFee <= 55 ? 55 : 120);
        const adjustment = nearest.service_price_adjustment ?? Math.round((totalMonthlyFee - baseService) * 100) / 100;

        let status = nearest.status;
        if (!status || status === 'standard' || status === 'congested') {
          if (status === 'sold_out') status = 'sold_out';
          else if (surcharge > 0) status = 'high_demand';
          else if (totalMonthlyFee >= 130) status = 'congested';
          else if (totalMonthlyFee > 55) status = 'standard';
          else status = 'discounted';
        }

        let tierLabel = `$${formatPrice(totalMonthlyFee)}/mo`;
        if (surcharge > 0) tierLabel = `+$${surcharge} Demand Surcharge`;
        else if (status === 'discounted') tierLabel = `$${formatPrice(totalMonthlyFee)}/mo Discounted`;
        else if (status === 'congested') tierLabel = `$${formatPrice(totalMonthlyFee)}/mo Congested`;
        else tierLabel = `$${formatPrice(totalMonthlyFee)}/mo Standard`;

        return {
          lat: nearest.lat,
          lng: nearest.lng,
          base_service_fee: baseService,
          service_price_adjustment: adjustment,
          total_monthly_fee: totalMonthlyFee,
          monthly_service_fee: totalMonthlyFee,
          surcharge_amount: surcharge,
          status,
          tier_label: tierLabel,
          location_name: nearest.location_name || `PostGIS Node (${nearest.lat.toFixed(3)}°, ${nearest.lng.toFixed(3)}°)`,
          timestamp: nearest.sampled_at,
          source: 'postgis_cache',
          distance_km: Math.round(nearest.distance_km * 10) / 10,
          message: `Matched verified PostGIS sample located ${Math.round(nearest.distance_km * 10) / 10} km away.`,
          starlink_verify_url: starlinkVerifyUrl
        };
      }
    }
  } catch (err) {
    console.error('PostGIS proximity query failed:', err);
  }

  return null;
}

/**
 * Saves a live-verified coordinate into Supabase PostGIS cache using stored procedure
 */
async function saveToSupabase(
  env: Env,
  result: ServiceCostResult,
  apiKey: string,
  syncEdge: boolean = true
): Promise<{ ok: boolean; status?: number; error?: string }> {
  if (!env.SUPABASE_URL || !apiKey) {
    return { ok: false, error: 'Missing Supabase credentials' };
  }

  const rpcUrl = `${env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/rpc/upsert_starlink_surcharge`;
  const payload = {
    p_lat: result.lat,
    p_lng: result.lng,
    p_surcharge_amount: result.surcharge_amount ?? 0,
    p_status: result.status,
    p_sample_type: (result as any).sample_type || result.source || 'live_user_qualified',
    p_location_name: result.location_name,
    p_base_service_fee: result.base_service_fee ?? 120,
    p_service_price_adjustment: result.service_price_adjustment ?? 0,
    p_total_monthly_fee: result.total_monthly_fee ?? (result as any).monthly_service_fee ?? 120,
    p_adjustment_description: result.adjustment_description || 'Service Price Adjustment'
  };

  try {
    const resp = await fetch(rpcUrl, {
      method: 'POST',
      headers: {
        'apikey': apiKey,
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    if (!resp.ok) {
      const errText = await resp.text();
      console.warn('Supabase upsert warning:', resp.status, errText);
      return { ok: false, status: resp.status, error: `HTTP ${resp.status}: ${errText}` };
    }
    invalidateSupabaseDeltaCache();
    if (syncEdge && env.DB) {
      try {
        const syncedIso = new Date().toISOString();
        await upsertEdgePoints(
          env.DB,
          [{ ...result, sampled_at: syncedIso, last_checked: syncedIso }],
          { markDirty: true }
        );
      } catch (d1Err) {
        console.warn('D1 mirror write skipped:', d1Err);
      }
    }
    return { ok: true, status: resp.status };
  } catch (err: any) {
    console.error('Error saving to Supabase:', err);
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * Issues a lightweight 1-row PostgREST query to keep Supabase active if a cron batch writes 0 rows
 */
async function pingSupabaseTable(env: Env, apiKey: string): Promise<boolean> {
  if (!env.SUPABASE_URL || !apiKey) return false;
  try {
    const url = `${env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/starlink_surcharges?select=id&limit=1`;
    const resp = await fetch(url, {
      headers: {
        'apikey': apiKey,
        'Authorization': `Bearer ${apiKey}`
      }
    });
    return resp.ok;
  } catch (err) {
    console.warn('Supabase keep-alive heartbeat failed:', err);
    return false;
  }
}

let cachedDeltaState: {
  fetchedAt: number;
  d1MaxTs: string;
  byR5: Map<string, NormalizedEdgeRow>;
  byR2: Map<string, NormalizedEdgeRow[]>;
} | null = null;

let cachedD1MaxState: { fetchedAt: number; maxTs: string } | null = null;

function invalidateSupabaseDeltaCache(): void {
  cachedDeltaState = null;
  cachedD1MaxState = null;
}

function formatEdgePointFromNormalized(norm: NormalizedEdgeRow): any {
  return {
    h3Index: norm.r5,
    lat: norm.lat,
    lng: norm.lng,
    base_service_fee: norm.base_fee,
    service_price_adjustment: norm.adj,
    total_monthly_fee: norm.total_fee,
    monthly_service_fee: norm.total_fee,
    surcharge_amount: norm.surcharge,
    status: norm.status,
    adjustment_description: norm.adj_desc,
    location_name: norm.location_name,
    sampled_at: norm.sampled_at,
    last_checked: norm.last_checked,
    sample_type: norm.sample_type,
    source: 'supabase_delta'
  };
}

/**
 * Fetches only Supabase rows newer than D1 `edge_points` MAX(sampled_at) so reloads always reflect
 * recent live checks or backfill ingest batches even when D1 write quota is exhausted.
 */
async function getSupabaseDeltaOverlay(
  env: Env,
  db: D1Database,
  apiKey: string
): Promise<{ byR5: Map<string, NormalizedEdgeRow>; byR2: Map<string, NormalizedEdgeRow[]> }> {
  const empty = {
    byR5: new Map<string, NormalizedEdgeRow>(),
    byR2: new Map<string, NormalizedEdgeRow[]>()
  };
  if (!env.SUPABASE_URL || !apiKey) return empty;

  try {
    const nowMs = Date.now();
    let d1MaxTs = '';
    if (cachedD1MaxState && (nowMs - cachedD1MaxState.fetchedAt) < 30_000) {
      d1MaxTs = cachedD1MaxState.maxTs;
    } else {
      const maxRow = await db.prepare('SELECT MAX(sampled_at) AS max_ts FROM edge_points').first<{ max_ts: string | null }>();
      d1MaxTs = maxRow?.max_ts || '';
      cachedD1MaxState = { fetchedAt: nowMs, maxTs: d1MaxTs };
    }
    if (!d1MaxTs) return empty;

    if (cachedDeltaState && cachedDeltaState.d1MaxTs === d1MaxTs && (nowMs - cachedDeltaState.fetchedAt) < 15_000) {
      return { byR5: cachedDeltaState.byR5, byR2: cachedDeltaState.byR2 };
    }

    const parsedMax = Date.parse(d1MaxTs);
    const sinceIso = Number.isFinite(parsedMax) ? new Date(parsedMax + 500).toISOString() : d1MaxTs;
    const baseUrl = env.SUPABASE_URL.replace(/\/$/, '');
    const cols = 'lat,lng,base_service_fee,service_price_adjustment,total_monthly_fee,monthly_service_fee,surcharge_amount,status,adjustment_description,location_name,sampled_at,last_checked,sample_type';

    const byR5 = new Map<string, NormalizedEdgeRow>();
    const byR2 = new Map<string, NormalizedEdgeRow[]>();
    const PAGE_SIZE = 1000;
    const MAX_PAGES = 6;

    for (let page = 0; page < MAX_PAGES; page++) {
      const offset = page * PAGE_SIZE;
      const url = `${baseUrl}/rest/v1/starlink_surcharges?select=${encodeURIComponent(cols)}&sampled_at=gt.${encodeURIComponent(sinceIso)}&order=sampled_at.desc&limit=${PAGE_SIZE}&offset=${offset}`;
      const resp = await fetch(url, {
        headers: {
          apikey: apiKey,
          Authorization: `Bearer ${apiKey}`
        }
      });
      if (!resp.ok) break;
      const batch = await resp.json();
      if (!Array.isArray(batch) || batch.length === 0) break;

      for (const raw of batch) {
        const norm = normalizeEdgeRow(raw);
        if (!norm) continue;
        const prev = byR5.get(norm.r5);
        if (!prev || norm.sampled_at >= prev.sampled_at) {
          byR5.set(norm.r5, norm);
        }
      }
      if (batch.length < PAGE_SIZE) break;
    }

    for (const norm of byR5.values()) {
      let list = byR2.get(norm.r2);
      if (!list) {
        list = [];
        byR2.set(norm.r2, list);
      }
      list.push(norm);
    }

    cachedDeltaState = { fetchedAt: nowMs, d1MaxTs, byR5, byR2 };
    return { byR5, byR2 };
  } catch (err) {
    console.warn('Supabase delta overlay lookup skipped:', err);
    return empty;
  }
}

/**
 * Fetches paginated rows from Supabase starlink_surcharges past PostgREST's 1,000-row default limit.
 */
async function fetchPaginatedSupabaseRows<T = any>(
  env: Env,
  apiKey: string,
  selectColumns: string,
  maxPages: number,
  startPage: number = 0
): Promise<{ ok: boolean; rows: T[]; fetchCount: number; error?: string }> {
  if (!env.SUPABASE_URL || !apiKey) {
    return { ok: false, rows: [], fetchCount: 0, error: 'Missing Supabase credentials' };
  }

  const PAGE_SIZE = 1000;
  const baseUrl = env.SUPABASE_URL.replace(/\/$/, '');
  const allRows: T[] = [];
  let fetchCount = 0;

  try {
    for (let offsetIdx = 0; offsetIdx < maxPages; offsetIdx++) {
      const page = startPage + offsetIdx;
      const offset = page * PAGE_SIZE;
      const url = `${baseUrl}/rest/v1/starlink_surcharges?select=${encodeURIComponent(selectColumns)}&order=sampled_at.desc&limit=${PAGE_SIZE}&offset=${offset}`;
      fetchCount++;
      const resp = await fetch(url, {
        headers: {
          'apikey': apiKey,
          'Authorization': `Bearer ${apiKey}`
        }
      });

      if (!resp.ok) {
        const errText = await resp.text();
        return {
          ok: false,
          rows: allRows,
          fetchCount,
          error: `HTTP ${resp.status} reading starlink_surcharges (page ${page}): ${errText}`
        };
      }

      const data = await resp.json();
      if (!Array.isArray(data)) {
        return { ok: false, rows: allRows, fetchCount, error: 'Unexpected non-array response from Supabase' };
      }

      allRows.push(...data);
      if (data.length < PAGE_SIZE) {
        break;
      }
    }

    return { ok: true, rows: allRows, fetchCount };
  } catch (err: any) {
    return { ok: false, rows: allRows, fetchCount, error: err?.message || String(err) };
  }
}

/**
 * Fetches all ingested surcharge & service cost nodes from Supabase
 */
async function fetchPointsFromSupabase(env: Env): Promise<any[]> {
  const apiKey = env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!env.SUPABASE_URL || !apiKey) return [];

  const res = await fetchPaginatedSupabaseRows<any>(env, apiKey, '*', 45);
  if (!res.ok) {
    console.error('Failed to fetch points from Supabase:', res.error);
  }
  return res.rows;
}

/**
 * Migrates existing PostGIS database rows to align with newly defined thresholds:
 * - total_monthly_fee > 55 AND total_monthly_fee < 130 -> 'standard'
 * - total_monthly_fee <= 55 -> 'discounted'
 */
async function migrateSupabaseThresholds(env: Env, apiKey: string): Promise<any> {
  if (!env.SUPABASE_URL || !apiKey) {
    return { error: 'Missing Supabase credentials' };
  }

  const baseUrl = env.SUPABASE_URL.replace(/\/$/, '');
  const headers = {
    'apikey': apiKey,
    'Authorization': `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    'Prefer': 'return=representation'
  };

  // 1. Update any active demand surcharge nodes to 'high_demand'
  const patchSurchargeUrl = `${baseUrl}/rest/v1/starlink_surcharges?surcharge_amount=gt.0&status=neq.sold_out`;
  const surResp = await fetch(patchSurchargeUrl, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ status: 'high_demand' })
  });
  const surData = await surResp.json();

  // 2. Update any nodes >= $130 with no surcharge to 'congested'
  const patchCongestedUrl = `${baseUrl}/rest/v1/starlink_surcharges?total_monthly_fee=gte.130&surcharge_amount=eq.0&status=neq.sold_out`;
  const congResp = await fetch(patchCongestedUrl, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ status: 'congested' })
  });
  const congData = await congResp.json();

  // 3. Update any nodes between $55 and $130 (no surcharge) to 'standard'
  const patchStandardUrl = `${baseUrl}/rest/v1/starlink_surcharges?total_monthly_fee=gt.55&total_monthly_fee=lt.130&surcharge_amount=eq.0&status=neq.sold_out`;
  const stdResp = await fetch(patchStandardUrl, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ status: 'standard' })
  });
  const stdData = await stdResp.json();

  // 4. Update any nodes <= $55 (no surcharge) to 'discounted'
  const patchDiscountUrl = `${baseUrl}/rest/v1/starlink_surcharges?total_monthly_fee=lte.55&surcharge_amount=eq.0&status=neq.sold_out`;
  const discResp = await fetch(patchDiscountUrl, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ status: 'discounted' })
  });
  const discData = await discResp.json();

  return {
    updatedSurchargeCount: Array.isArray(surData) ? surData.length : surData,
    updatedCongestedCount: Array.isArray(congData) ? congData.length : congData,
    updatedStandardCount: Array.isArray(stdData) ? stdData.length : stdData,
    updatedDiscountCount: Array.isArray(discData) ? discData.length : discData
  };
}

let cachedMacroBundle: MacroHexBundle | null = null;
let lastMacroCalcTime = 0;

/**
 * Returns precalculated Uber H3 macro hexagons representing regional & national averages.
 * Stored in server memory and edge-cached to prevent on-page-load computation.
 */
export async function getPrecalculatedMacroHexes(env: Env, forceRefresh: boolean = false): Promise<MacroHexBundle> {
  const now = Date.now();
  if (!forceRefresh && cachedMacroBundle && (now - lastMacroCalcTime) < 120000) {
    return cachedMacroBundle;
  }
  const points = await fetchPointsFromSupabase(env);
  cachedMacroBundle = {
    res4: computeMacroHexes(points, 4),
    res3: computeMacroHexes(points, 3),
    res2: computeMacroHexes(points, 2)
  };
  lastMacroCalcTime = now;
  return cachedMacroBundle;
}

/**
 * Computes high-level Uber H3 hexagons from granular Resolution 5 nodes for a given target resolution.
 * Calculates the average price for all cells within each parent hexagon and applies the tier color.
 */
export function computeMacroHexes(points: any[], targetRes: number = 4): MacroHex[] {
  const groups = new Map<string, { sum: number; count: number; soldCount: number; surchargeCount: number; latSum: number; lngSum: number }>();

  for (const pt of points) {
    const lat = Number(pt.lat);
    const lng = Number(pt.lng);
    if (isNaN(lat) || isNaN(lng)) continue;

    const cost = pt.total_monthly_fee ?? pt.monthly_service_fee ?? (pt.status === 'discounted' ? 55 : pt.status === 'congested' ? 143 : 120);
    const isSold = pt.status === 'sold_out';
    const hasSurcharge = !isSold && (Number(pt.surcharge_amount) || 0) > 0;

    // Parent cell in Uber H3 hierarchy (Res 4 = regional, Res 3 = national entire-US, Res 2 = continental)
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

    if (!groups.has(parentCell)) {
      groups.set(parentCell, { sum: 0, count: 0, soldCount: 0, surchargeCount: 0, latSum: 0, lngSum: 0 });
    }
    const g = groups.get(parentCell)!;
    g.sum += Number(cost);
    g.count++;
    g.latSum += lat;
    g.lngSum += lng;
    if (isSold) g.soldCount++;
    if (hasSurcharge) g.surchargeCount++;
  }

  const macroHexes: MacroHex[] = [];

  for (const [parentCell, g] of groups.entries()) {
    const avgPrice = Math.round((g.sum / g.count) * 100) / 100;
    let tier: 'discounted' | 'standard' | 'congested' | 'high_demand' | 'sold_out' = 'standard';
    let color = '#38bdf8'; // Blue: $55 - $130

    if (g.soldCount === g.count) {
      tier = 'sold_out';
      color = '#c084fc'; // Purple: unavailable
    } else if (g.surchargeCount * 2 >= g.count) {
      tier = 'high_demand';
      color = '#ef4444'; // Red: demand surcharge
    } else if (avgPrice >= 130) {
      tier = 'congested';
      color = '#f97316'; // Orange: $130+
    } else if (avgPrice > 55) {
      tier = 'standard';
      color = '#38bdf8'; // Blue: $55 - $130
    } else {
      tier = 'discounted';
      color = '#10b981'; // Green: $0 - $55
    }

    let boundary: [number, number][] = [];
    let centerLat = g.latSum / g.count;
    let centerLng = g.lngSum / g.count;

    try {
      const cellToBoundary = (h3 as any).cellToBoundary || (h3 as any).h3ToGeoBoundary;
      if (typeof cellToBoundary === 'function') {
        boundary = cellToBoundary(parentCell) as [number, number][];
      }
      const cellToLatLng = (h3 as any).cellToLatLng || (h3 as any).h3ToGeo;
      if (typeof cellToLatLng === 'function') {
        const center = cellToLatLng(parentCell);
        centerLat = center[0];
        centerLng = center[1];
      }
    } catch (err) {
      console.warn('Error computing boundary for H3 index:', parentCell, err);
    }

    if (boundary.length >= 3) {
      macroHexes.push({
        h3Index: parentCell,
        resolution: targetRes,
        centerLat,
        centerLng,
        avgPrice,
        count: g.count,
        tier,
        color,
        boundary
      });
    }
  }

  return macroHexes;
}

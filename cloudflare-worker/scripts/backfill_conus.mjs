/**
 * Polite local backfill bot for filling unsampled CONUS H3 cells across Pass 0 -> Pass 1 -> Pass 2.
 *
 * Uses the exact CONUS lattice in src/conusGrid.ts, the exact 8.8 km spatial coverage rule from
 * src/sampler.ts, and an offline US Census/Atlas county TopoJSON lookup (data/counties-10m.json)
 * so Starlink's strictly rate-limited reverse-geocode endpoint is never called. Each cell uses
 * 3 Starlink calls (leads -> sign-up/lead -> sign-up/pricing) gated by a global AIMD pacer, and
 * streams verified records via /api/ingest in <= 25-record batches.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONUS_GRID_TS_PATH = path.resolve(__dirname, '..', 'src', 'conusGrid.ts');
const COUNTIES_TOPO_PATH = path.resolve(__dirname, 'data', 'counties-10m.json');

const DEFAULT_WORKER_URL = 'https://starlink-surcharge-worker.starlink-surcharge-map.workers.dev';
const DEFAULT_STATE_FILE = path.join(os.tmpdir(), 'starlink_conus_backfill_state.json');

const CELL_COVERED_RADIUS_KM = 8.8;
const CELL_COVERED_RADIUS_SQ_KM = CELL_COVERED_RADIUS_KM * CELL_COVERED_RADIUS_KM;

const FIPS_TO_STATE = {
  '01': ['AL', 'Alabama'],
  '02': ['AK', 'Alaska'],
  '04': ['AZ', 'Arizona'],
  '05': ['AR', 'Arkansas'],
  '06': ['CA', 'California'],
  '08': ['CO', 'Colorado'],
  '09': ['CT', 'Connecticut'],
  '10': ['DE', 'Delaware'],
  '11': ['DC', 'District of Columbia'],
  '12': ['FL', 'Florida'],
  '13': ['GA', 'Georgia'],
  '16': ['ID', 'Idaho'],
  '17': ['IL', 'Illinois'],
  '18': ['IN', 'Indiana'],
  '19': ['IA', 'Iowa'],
  '20': ['KS', 'Kansas'],
  '21': ['KY', 'Kentucky'],
  '22': ['LA', 'Louisiana'],
  '23': ['ME', 'Maine'],
  '24': ['MD', 'Maryland'],
  '25': ['MA', 'Massachusetts'],
  '26': ['MI', 'Michigan'],
  '27': ['MN', 'Minnesota'],
  '28': ['MS', 'Mississippi'],
  '29': ['MO', 'Missouri'],
  '30': ['MT', 'Montana'],
  '31': ['NE', 'Nebraska'],
  '32': ['NV', 'Nevada'],
  '33': ['NH', 'New Hampshire'],
  '34': ['NJ', 'New Jersey'],
  '35': ['NM', 'New Mexico'],
  '36': ['NY', 'New York'],
  '37': ['NC', 'North Carolina'],
  '38': ['ND', 'North Dakota'],
  '39': ['OH', 'Ohio'],
  '40': ['OK', 'Oklahoma'],
  '41': ['OR', 'Oregon'],
  '42': ['PA', 'Pennsylvania'],
  '44': ['RI', 'Rhode Island'],
  '45': ['SC', 'South Carolina'],
  '46': ['SD', 'South Dakota'],
  '47': ['TN', 'Tennessee'],
  '48': ['TX', 'Texas'],
  '49': ['UT', 'Utah'],
  '50': ['VT', 'Vermont'],
  '51': ['VA', 'Virginia'],
  '53': ['WA', 'Washington'],
  '54': ['WV', 'West Virginia'],
  '55': ['WI', 'Wisconsin'],
  '56': ['WY', 'Wyoming']
};

const STARLINK_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Origin': 'https://starlink.com',
  'Referer': 'https://starlink.com/residential'
};

function printHelp() {
  console.log(`Usage: node scripts/backfill_conus.mjs [options]

Options:
  --min-pass <0|1|2>      Starting CONUS pass (default: 0)
  --max-pass <0|1|2>      Ending CONUS pass (default: 2)
  --concurrency <1..8>    Parallel workers sharing global AIMD pacer (default: 1)
  --req-gap-ms <ms>       Minimum delay between HTTP requests (default: 950)
  --max-req-gap-ms <ms>   Maximum AIMD backoff gap between requests (default: 5000)
  --ingest-batch <1..25>  Records per /api/ingest POST (default: 20)
  --worker-url <url>      Cloudflare Worker base URL
  --state-file <path>     JSON state/skip file path
  --limit <n>             Max cells to queue in this run
  --skip-d1               Write only to Supabase during ingest (skip per-batch D1 mirror)
  --dry-run               Probe without posting to /api/ingest
  --help                  Show this help message
`);
}

function parseArgs(argv) {
  const opts = {
    minPass: 0,
    maxPass: 2,
    concurrency: 1,
    minReqGapMs: 950,
    maxReqGapMs: 5000,
    ingestBatch: 20,
    workerUrl: DEFAULT_WORKER_URL,
    adminKey: process.env.ADMIN_API_KEY || '',
    stateFile: DEFAULT_STATE_FILE,
    limit: Infinity,
    skipD1: false,
    dryRun: false,
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    if (a === '--help' || a === '-h') { opts.help = true; }
    else if (a === '--min-pass' && next !== undefined) { opts.minPass = Number(next); i++; }
    else if (a === '--max-pass' && next !== undefined) { opts.maxPass = Number(next); i++; }
    else if (a === '--concurrency' && next !== undefined) { opts.concurrency = Math.max(1, Math.min(8, Number(next))); i++; }
    else if (a === '--req-gap-ms' && next !== undefined) { opts.minReqGapMs = Math.max(100, Number(next)); i++; }
    else if (a === '--max-req-gap-ms' && next !== undefined) { opts.maxReqGapMs = Math.max(opts.minReqGapMs, Number(next)); i++; }
    else if (a === '--ingest-batch' && next !== undefined) { opts.ingestBatch = Math.max(1, Math.min(25, Number(next))); i++; }
    else if (a === '--worker-url' && next !== undefined) { opts.workerUrl = next.replace(/\/$/, ''); i++; }
    else if (a === '--state-file' && next !== undefined) { opts.stateFile = next; i++; }
    else if (a === '--limit' && next !== undefined) { opts.limit = Math.max(1, Number(next)); i++; }
    else if (a === '--skip-d1') { opts.skipD1 = true; }
    else if (a === '--dry-run') { opts.dryRun = true; }
  }
  return opts;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadPassesFromGridTs(filePath) {
  const src = fs.readFileSync(filePath, 'utf8');
  const blockMatch = src.match(/CONUS_GRID_PASSES_B64\s*=\s*\[([\s\S]*?)\]/);
  if (!blockMatch) {
    throw new Error(`Could not locate CONUS_GRID_PASSES_B64 in ${filePath}`);
  }
  const b64List = [...blockMatch[1].matchAll(/'([A-Za-z0-9+/=]+)'/g)].map((m) => m[1]);
  if (b64List.length !== 3) {
    throw new Error(`Expected 3 CONUS grid passes, found ${b64List.length}`);
  }

  return b64List.map((b64) => {
    const buf = Buffer.from(b64, 'base64');
    const count = Math.floor(buf.length / 5);
    const coords = new Float64Array(count * 2);
    for (let i = 0; i < count; i++) {
      const o = i * 5;
      const b0 = buf[o];
      const b1 = buf[o + 1];
      const b2 = buf[o + 2];
      const b3 = buf[o + 3];
      const b4 = buf[o + 4];
      const latU = b0 | (b1 << 8) | ((b2 & 0x07) << 16);
      const lngU = (b2 >> 3) | (b3 << 5) | (b4 << 13);
      const rawLng = (lngU - 1880000) / 10000;
      coords[i * 2] = (latU + 200000) / 10000;
      coords[i * 2 + 1] = rawLng < -180 ? rawLng + 360 : rawLng;
    }
    return coords;
  });
}

function pointInRing(lat, lng, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if (((xi > lat) !== (xj > lat)) && (lng < (yj - yi) * (lat - xi) / (xj - xi) + yi)) {
      inside = !inside;
    }
  }
  return inside;
}

function pointInPolygonRings(lat, lng, polyRings) {
  if (!pointInRing(lat, lng, polyRings[0])) return false;
  for (let h = 1; h < polyRings.length; h++) {
    if (pointInRing(lat, lng, polyRings[h])) return false;
  }
  return true;
}

function formatCountyLabel(countyName, stateShort) {
  if (stateShort === 'DC') return 'Washington, DC, USA';
  const clean = String(countyName || '').trim();
  if (!clean) return `${stateShort}, USA`;
  if (stateShort === 'AK') {
    return `${clean}, AK, USA`;
  }
  if (/(county|parish|city|borough)$/i.test(clean)) {
    return `${clean}, ${stateShort}, USA`;
  }
  const suffix = stateShort === 'LA' ? 'Parish' : 'County';
  return `${clean} ${suffix}, ${stateShort}, USA`;
}

function buildOfflineCountyGeocoder(topoPath) {
  if (!fs.existsSync(topoPath)) {
    throw new Error(`Offline US county boundary dataset missing: ${topoPath}`);
  }
  const topo = JSON.parse(fs.readFileSync(topoPath, 'utf8'));
  const { scale, translate } = topo.transform;

  const decodedArcs = topo.arcs.map((arc) => {
    let x = 0;
    let y = 0;
    return arc.map(([dx, dy]) => {
      x += dx;
      y += dy;
      return [y * scale[1] + translate[1], x * scale[0] + translate[0]];
    });
  });

  const decodeRing = (arcIndices) => {
    const ring = [];
    for (const idx of arcIndices) {
      const arc = idx < 0 ? [...decodedArcs[~idx]].reverse() : decodedArcs[idx];
      for (let i = 0; i < arc.length; i++) {
        if (i === 0 && ring.length > 0) continue;
        ring.push(arc[i]);
      }
    }
    return ring;
  };

  const decodeGeom = (geom) => {
    if (geom.type === 'Polygon') return [geom.arcs.map(decodeRing)];
    if (geom.type === 'MultiPolygon') return geom.arcs.map((p) => p.map(decodeRing));
    return [];
  };

  const counties = [];
  for (const g of topo.objects.counties.geometries) {
    const fips = String(g.id || '').padStart(5, '0');
    const stInfo = FIPS_TO_STATE[fips.slice(0, 2)];
    if (!stInfo) continue;

    const polys = decodeGeom(g);
    let minLat = 90;
    let maxLat = -90;
    let minLng = 180;
    let maxLng = -180;
    for (const poly of polys) {
      for (const [la, ln] of poly[0]) {
        if (la < minLat) minLat = la;
        if (la > maxLat) maxLat = la;
        if (ln < minLng) minLng = ln;
        if (ln > maxLng) maxLng = ln;
      }
    }

    counties.push({
      stateShort: stInfo[0],
      stateLong: stInfo[1],
      countyName: g.properties?.name || '',
      polys,
      minLat,
      maxLat,
      minLng,
      maxLng
    });
  }

  return function resolveOfflineConusCounty(lat, lng) {
    for (const c of counties) {
      if (lat < c.minLat || lat > c.maxLat || lng < c.minLng || lng > c.maxLng) continue;
      for (const p of c.polys) {
        if (pointInPolygonRings(lat, lng, p)) {
          return {
            stateShort: c.stateShort,
            stateLong: c.stateLong,
            countyName: c.countyName,
            locationName: formatCountyLabel(c.countyName, c.stateShort)
          };
        }
      }
    }
    return null;
  };
}

function buildSpatialIndex(rows) {
  const LAT_MIN = 18;
  const LAT_MAX = 75;
  const LNG_MIN = -188;
  const LNG_MAX = -60;
  const LAT_BUCKET_SCALE = 10;
  const LNG_BUCKET_SCALE = 3.0;
  const GRID_MIN_BLAT = Math.floor(LAT_MIN * LAT_BUCKET_SCALE);
  const GRID_ROWS = Math.ceil((LAT_MAX - LAT_MIN) * LAT_BUCKET_SCALE) + 2;
  const GRID_MIN_BLNG = Math.floor(LNG_MIN * LNG_BUCKET_SCALE);
  const GRID_COLS = Math.ceil((LNG_MAX - LNG_MIN) * LNG_BUCKET_SCALE) + 2;
  const wrapIdxLng = (lng) => (lng > 0 ? lng - 360 : lng);

  const lats = new Float64Array(rows.length);
  const lngs = new Float64Array(rows.length);
  const next = new Int32Array(rows.length);
  const gridHead = new Int32Array(GRID_ROWS * GRID_COLS).fill(-1);
  let count = 0;

  for (const row of rows) {
    const lat = Number(Array.isArray(row) ? row[1] : row.lat);
    const rawLng = Number(Array.isArray(row) ? row[2] : row.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(rawLng)) continue;
    const lng = wrapIdxLng(rawLng);
    if (lat < LAT_MIN || lat >= LAT_MAX || lng < LNG_MIN || lng >= LNG_MAX) continue;

    const idx = count++;
    lats[idx] = lat;
    lngs[idx] = lng;
    const r = Math.floor(lat * LAT_BUCKET_SCALE) - GRID_MIN_BLAT;
    const c = Math.floor(lng * LNG_BUCKET_SCALE) - GRID_MIN_BLNG;
    const cell = r * GRID_COLS + c;
    next[idx] = gridHead[cell];
    gridHead[cell] = idx;
  }

  return function hasNearbyPoint(lat, rawLng) {
    if (count === 0) return false;
    const lng = wrapIdxLng(rawLng);
    const cosLat = Math.max(1e-6, Math.cos(lat * (Math.PI / 180)));
    const lngKmPerDeg = 111.32 * cosLat;
    const rBase = Math.floor(lat * LAT_BUCKET_SCALE) - GRID_MIN_BLAT;
    const cBase = Math.floor(lng * LNG_BUCKET_SCALE) - GRID_MIN_BLNG;
    const rMin = Math.max(0, rBase - 1);
    const rMax = Math.min(GRID_ROWS - 1, rBase + 1);
    const cMin = Math.max(0, cBase - 1);
    const cMax = Math.min(GRID_COLS - 1, cBase + 1);

    for (let r = rMin; r <= rMax; r++) {
      const rowOffset = r * GRID_COLS;
      for (let c = cMin; c <= cMax; c++) {
        let ptr = gridHead[rowOffset + c];
        while (ptr !== -1) {
          const dy = (lat - lats[ptr]) * 111.132;
          if (dy * dy <= CELL_COVERED_RADIUS_SQ_KM) {
            const dx = (lng - lngs[ptr]) * lngKmPerDeg;
            if (dy * dy + dx * dx <= CELL_COVERED_RADIUS_SQ_KM) {
              return true;
            }
          }
          ptr = next[ptr];
        }
      }
    }
    return false;
  };
}

function loadState(stateFile) {
  try {
    if (fs.existsSync(stateFile)) {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      return {
        skippedKeys: new Set(Array.isArray(parsed.skippedKeys) ? parsed.skippedKeys : []),
        stats: parsed.stats || {}
      };
    }
  } catch (err) {
    console.warn(`Warning: failed to load state file (${stateFile}), starting fresh:`, err.message);
  }
  return { skippedKeys: new Set(), stats: {} };
}

function saveState(stateFile, state) {
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        updatedAt: new Date().toISOString(),
        skippedKeys: Array.from(state.skippedKeys),
        stats: state.stats
      }),
      'utf8'
    );
  } catch (err) {
    console.warn(`Warning: could not persist state file (${stateFile}):`, err.message);
  }
}

/**
 * Serialized global AIMD HTTP request pacer preventing bursty 429 collisions across workers.
 */
class RateLimitControl {
  constructor(minReqGapMs, maxReqGapMs) {
    this.baseGapMs = minReqGapMs;
    this.maxGapMs = maxReqGapMs;
    this.currentGapMs = minReqGapMs;
    this.nextSlotAt = 0;
    this.pauseUntil = 0;
    this.consecutive429s = 0;
    this.cleanStreak = 0;
    this.aborted = false;
    this.abortReason = '';
    this.slotChain = Promise.resolve();
  }

  acquireSlot() {
    const job = this.slotChain.then(async () => {
      while (!this.aborted) {
        const now = Date.now();
        const gateAt = Math.max(this.nextSlotAt, this.pauseUntil);
        if (now < gateAt) {
          await sleep(gateAt - now);
          continue;
        }
        const jitter = Math.floor(Math.random() * Math.max(40, Math.round(this.currentGapMs * 0.2)));
        this.nextSlotAt = Date.now() + this.currentGapMs + jitter;
        return;
      }
    });
    this.slotChain = job.catch(() => {});
    return job;
  }

  onSuccess() {
    this.consecutive429s = 0;
    this.cleanStreak++;
    if (this.cleanStreak >= 60 && this.currentGapMs > this.baseGapMs) {
      this.currentGapMs = Math.max(this.baseGapMs, this.currentGapMs - 25);
      this.cleanStreak = 0;
    }
  }

  onBlocked(status, retryAfterHeader) {
    if (status === 403) {
      this.aborted = true;
      this.abortReason = 'Received HTTP 403 from Starlink; pausing immediately to respect access controls.';
      return;
    }

    if (status === 429) {
      this.cleanStreak = 0;
      const now = Date.now();
      if (now < this.pauseUntil) {
        return;
      }

      this.consecutive429s++;
      this.currentGapMs = Math.min(this.maxGapMs, Math.max(this.currentGapMs + 200, Math.round(this.currentGapMs * 1.35)));

      if (this.consecutive429s >= 6) {
        this.aborted = true;
        this.abortReason = 'Repeated HTTP 429 rate limits from Starlink despite AIMD backoff; pausing cleanly.';
        return;
      }

      let cooldownSec = Math.min(300, 60 * this.consecutive429s);
      const parsedRetry = Number(retryAfterHeader);
      if (Number.isFinite(parsedRetry) && parsedRetry > 0) {
        cooldownSec = Math.max(cooldownSec, parsedRetry);
      }

      this.pauseUntil = now + cooldownSec * 1000;
      this.nextSlotAt = this.pauseUntil;
      console.warn(
        `[AIMD Pacer] HTTP 429 #${this.consecutive429s}. Cooling down ${cooldownSec}s, widening request gap to ${this.currentGapMs}ms.`
      );
    }
  }
}

async function fetchJsonWithRetry(url, init, rateCtrl) {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await rateCtrl.acquireSlot();
    if (rateCtrl.aborted) {
      return { aborted: true, ok: false, status: 0, data: null };
    }

    try {
      const resp = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(15000)
      });

      if (resp.status === 429 || resp.status === 403) {
        rateCtrl.onBlocked(resp.status, resp.headers.get('retry-after'));
        if (rateCtrl.aborted) {
          return { aborted: true, ok: false, status: resp.status, data: null };
        }
        continue;
      }

      if (resp.status >= 500 && attempt < maxAttempts) {
        await sleep(500 * attempt);
        continue;
      }

      if (!resp.ok) {
        return { aborted: false, ok: false, status: resp.status, data: null };
      }

      const data = await resp.json();
      rateCtrl.onSuccess();
      return { aborted: false, ok: true, status: resp.status, data };
    } catch (err) {
      if (attempt < maxAttempts) {
        await sleep(400 * attempt);
        continue;
      }
      return { aborted: false, ok: false, status: 0, error: err?.message || String(err), data: null };
    }
  }
  return { aborted: false, ok: false, status: 0, data: null };
}

async function probeStarlinkDirect(target, rateCtrl) {
  const { lat, lng, geo } = target;
  const leadPayload = {
    source: 0,
    sourceV2: '1',
    leadAttributes: { page: '/residential', activation: 'false' },
    countryCode: 'US',
    locale: 'en-US',
    latitude: lat,
    longitude: lng,
    formattedAddress: geo.locationName,
    zipCode: '',
    region: geo.stateShort,
    administrativeArea: geo.stateLong,
    locality: geo.countyName
  };

  const lead = await fetchJsonWithRetry(
    'https://starlink.com/api/webagg/v1/public/leads',
    {
      method: 'POST',
      headers: { ...STARLINK_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify(leadPayload)
    },
    rateCtrl
  );
  if (lead.aborted) return { type: 'aborted' };
  const processorToken = lead.data?.content?.processorToken;
  if (!lead.ok || !processorToken) {
    return { type: 'error', reason: `leads failed (status=${lead.status})` };
  }

  const orderHeaders = {
    ...STARLINK_HEADERS,
    Referer: `https://starlink.com/order?processorToken=${processorToken}`
  };

  const hydrate = await fetchJsonWithRetry(
    `https://starlink.com/api/webagg/v1/public/sign-up/lead?processorToken=${processorToken}`,
    { headers: orderHeaders },
    rateCtrl
  );
  if (hydrate.aborted) return { type: 'aborted' };
  if (!hydrate.ok) {
    return { type: 'error', reason: `hydrate failed (status=${hydrate.status})` };
  }

  const price = await fetchJsonWithRetry(
    `https://starlink.com/api/webagg/v1/public/sign-up/pricing?processorToken=${processorToken}`,
    { headers: orderHeaders },
    rateCtrl
  );
  if (price.aborted) return { type: 'aborted' };
  if (!price.ok) {
    return { type: 'error', reason: `pricing failed (status=${price.status})` };
  }

  const content = price.data?.content || {};
  const surchargeProds = content.demandSurchargeProducts || [];
  const surcharge = surchargeProds.length > 0 ? Number(surchargeProds[0].price || 0) : 0;
  const deposit = Number(content.depositAmount || 0);
  const baseServiceFee = Number(content.serviceAmount ?? 120);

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

  const totalMonthlyFee = Math.round((baseServiceFee + servicePriceAdjustment) * 100) / 100;
  let status = 'standard';
  if (deposit > 0) status = 'sold_out';
  else if (surcharge > 0) status = 'high_demand';
  else if (totalMonthlyFee >= 130) status = 'congested';
  else if (totalMonthlyFee > 55) status = 'standard';
  else status = 'discounted';

  return {
    type: 'ok',
    record: {
      lat,
      lng,
      base_service_fee: baseServiceFee,
      service_price_adjustment: servicePriceAdjustment,
      total_monthly_fee: totalMonthlyFee,
      monthly_service_fee: totalMonthlyFee,
      surcharge_amount: surcharge,
      status,
      sample_type: 'backfill_bot',
      adjustment_description: adjustmentDesc,
      location_name: geo.locationName
    }
  };
}

async function flushIngestBatch(workerUrl, records, dryRun, adminKey, skipD1 = false) {
  if (records.length === 0) return { saved: 0, errors: [] };
  if (dryRun) return { saved: records.length, errors: [] };

  const headers = { 'Content-Type': 'application/json' };
  if (adminKey) {
    headers['Authorization'] = `Bearer ${adminKey}`;
  }

  const ingestUrl = skipD1 ? `${workerUrl}/api/ingest?skipD1=1` : `${workerUrl}/api/ingest`;
  const resp = await fetch(ingestUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(records),
    signal: AbortSignal.timeout(25000)
  });

  if (!resp.ok) {
    const txt = await resp.text().catch(() => '');
    return { saved: 0, errors: [`HTTP ${resp.status}: ${txt}`] };
  }
  const res = await resp.json();
  return {
    saved: Number(res.count || 0),
    errors: Array.isArray(res.errors) ? res.errors : []
  };
}

function formatDuration(ms) {
  const sec = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  if (!opts.dryRun && !opts.adminKey) {
    throw new Error('Missing ADMIN_API_KEY environment variable. Set $env:ADMIN_API_KEY before running live backfill.');
  }

  console.log('Loading offline CONUS lattice and US county boundary polygons...');
  const passes = loadPassesFromGridTs(CONUS_GRID_TS_PATH);
  const resolveOfflineCounty = buildOfflineCountyGeocoder(COUNTIES_TOPO_PATH);
  const state = loadState(opts.stateFile);

  console.log(`Fetching existing points from ${opts.workerUrl}/api/points?format=compact ...`);
  const ptsResp = await fetch(`${opts.workerUrl}/api/points?format=compact&ts=${Date.now()}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(30000)
  });
  if (!ptsResp.ok) {
    throw new Error(`Failed to fetch existing points: HTTP ${ptsResp.status}`);
  }
  const existingRows = await ptsResp.json();
  const hasNearby = buildSpatialIndex(existingRows);

  console.log(`Loaded ${existingRows.length} existing Supabase points and ${state.skippedKeys.size} skipped border entries.`);

  const passQueues = [[], [], []];
  let totalQueued = 0;
  let preSkippedOob = 0;

  for (let p = opts.minPass; p <= opts.maxPass; p++) {
    const coords = passes[p];
    const total = Math.floor(coords.length / 2);
    for (let i = 0; i < total; i++) {
      if (totalQueued >= opts.limit) break;
      const lat = coords[i * 2];
      const lng = coords[i * 2 + 1];
      const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
      if (hasNearby(lat, lng) || state.skippedKeys.has(key)) continue;

      const geo = resolveOfflineCounty(lat, lng);
      if (!geo) {
        state.skippedKeys.add(key);
        preSkippedOob++;
        continue;
      }

      passQueues[p].push({ pass: p, idx: i, lat, lng, key, geo });
      totalQueued++;
    }
    console.log(`Pass ${p}: ${passQueues[p].length} unsampled US county cells queued (of ${total} grid points).`);
  }

  if (preSkippedOob > 0) {
    console.log(`Filtered ${preSkippedOob} edge/shoreline coordinates outside US county boundaries offline (0 network requests).`);
    saveState(opts.stateFile, state);
  }

  if (totalQueued === 0) {
    console.log('All selected passes are already filled. Nothing to do.');
    return;
  }

  const rateCtrl = new RateLimitControl(opts.minReqGapMs, opts.maxReqGapMs);
  const pendingIngest = [];
  let flushChain = Promise.resolve();
  let interrupted = false;

  const stats = {
    processed: 0,
    probedOk: 0,
    savedTotal: 0,
    failed: 0,
    ingestErrors: 0,
    startedAt: Date.now()
  };

  function queueFlush(force = false) {
    if (!force && pendingIngest.length < opts.ingestBatch) return flushChain;
    const batch = pendingIngest.splice(0, opts.ingestBatch);
    if (batch.length === 0) return flushChain;

    flushChain = flushChain.then(async () => {
      try {
        const res = await flushIngestBatch(opts.workerUrl, batch, opts.dryRun, opts.adminKey, opts.skipD1);
        stats.savedTotal += res.saved;
        stats.ingestErrors += res.errors.length;
        if (res.errors.length > 0) {
          console.warn(`[Ingest] ${res.errors.length} batch warnings:`, res.errors[0]);
        }
      } catch (err) {
        stats.ingestErrors += batch.length;
        console.warn('[Ingest] Batch POST error:', err?.message || err);
      }
    });
    return flushChain;
  }

  async function drainPending() {
    while (pendingIngest.length > 0) {
      await queueFlush(true);
    }
    await flushChain;
  }

  process.on('SIGINT', async () => {
    if (interrupted) return;
    interrupted = true;
    console.log('\nInterrupted! Flushing remaining records and saving progress state...');
    await drainPending();
    state.stats = stats;
    saveState(opts.stateFile, state);
    process.exit(130);
  });

  for (let p = opts.minPass; p <= opts.maxPass; p++) {
    const queue = passQueues[p];
    if (queue.length === 0) {
      console.log(`=== PASS ${p} ALREADY COMPLETE (0 remaining) ===`);
      continue;
    }

    const passStart = Date.now();
    let cursor = 0;
    let passDone = 0;
    console.log(`\n=== STARTING PASS ${p}: ${queue.length} cells (concurrency=${opts.concurrency}, reqGap=${rateCtrl.currentGapMs}ms) ===`);

    const workerFn = async () => {
      while (!interrupted && !rateCtrl.aborted) {
        const idx = cursor++;
        if (idx >= queue.length) break;

        const target = queue[idx];
        const res = await probeStarlinkDirect(target, rateCtrl);

        stats.processed++;
        passDone++;

        if (res.type === 'aborted') {
          break;
        } else if (res.type === 'ok') {
          stats.probedOk++;
          pendingIngest.push(res.record);
          if (pendingIngest.length >= opts.ingestBatch) {
            await queueFlush(false);
          }
        } else {
          stats.failed++;
        }

        if (stats.processed % 20 === 0 || passDone === queue.length) {
          const elapsed = Date.now() - stats.startedAt;
          const ratePerSec = stats.processed / Math.max(0.1, elapsed / 1000);
          const remainingAll = totalQueued - stats.processed;
          const etaMs = (remainingAll / Math.max(0.05, ratePerSec)) * 1000;
          console.log(
            `[Pass ${p} ${passDone}/${queue.length} | Total ${stats.processed}/${totalQueued}] ` +
            `ok=${stats.probedOk} saved=${stats.savedTotal} err=${stats.failed} ` +
            `gap=${rateCtrl.currentGapMs}ms (${ratePerSec.toFixed(2)} cells/s, ETA ${formatDuration(etaMs)})`
          );
          saveState(opts.stateFile, { skippedKeys: state.skippedKeys, stats });
        }
      }
    };

    await Promise.all(Array.from({ length: opts.concurrency }, () => workerFn()));
    await drainPending();
    state.stats = stats;
    saveState(opts.stateFile, state);

    if (rateCtrl.aborted) {
      console.error(`\n[Stopped] ${rateCtrl.abortReason}`);
      break;
    }

    console.log(`=== PASS ${p} COMPLETE in ${formatDuration(Date.now() - passStart)} (Total saved so far: ${stats.savedTotal}) ===`);
  }

  await drainPending();
  if (!opts.dryRun && stats.savedTotal > 0) {
    try {
      const hdrs = opts.adminKey ? { Authorization: `Bearer ${opts.adminKey}` } : {};
      await fetch(`${opts.workerUrl}/api/sync-d1?action=macros`, {
        method: 'POST',
        headers: hdrs,
        signal: AbortSignal.timeout(15000)
      });
    } catch {}
  }
  state.stats = stats;
  saveState(opts.stateFile, state);

  console.log('\nBackfill run summary:', JSON.stringify({
    processed: stats.processed,
    probedOk: stats.probedOk,
    savedTotal: stats.savedTotal,
    preSkippedOob,
    failed: stats.failed,
    ingestErrors: stats.ingestErrors,
    finalReqGapMs: rateCtrl.currentGapMs,
    aborted: rateCtrl.aborted,
    abortReason: rateCtrl.abortReason || undefined,
    elapsed: formatDuration(Date.now() - stats.startedAt)
  }, null, 2));

  if (rateCtrl.aborted) {
    process.exit(2);
  }
}

main().catch((err) => {
  console.error('Backfill fatal error:', err);
  process.exit(1);
});

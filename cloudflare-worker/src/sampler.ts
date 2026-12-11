import { CONUS_GRID_PASS_COUNTS, getConusPassBinary, readConusPassCoord } from './conusGrid';

export interface ExistingSamplePoint {
  lat: number;
  lng: number;
  sampled_at?: string;
}

export interface CronTarget {
  name: string;
  lat: number;
  lng: number;
  pass: 0 | 1 | 2 | 'refresh';
  gridIndex: number;
}

export interface TargetSelectionResult {
  candidates: CronTarget[];
  activePass: 0 | 1 | 2 | 'refresh';
  passTotal: number;
  existingCount: number;
  passCoverage: {
    scannedWindow: number;
    uncoveredInWindow: number;
  };
}

const CELL_COVERED_RADIUS_KM = 8.8;
const CELL_COVERED_RADIUS_SQ_KM = CELL_COVERED_RADIUS_KM * CELL_COVERED_RADIUS_KM;
const STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const CANDIDATE_BATCH_LIMIT = 6;

// Uniform bucket grid strictly larger than CELL_COVERED_RADIUS_KM across CONUS + Alaska:
// lat: [18, 75) at 0.10 deg (~11.1 km); lng: [-188, -60) at 1/3 deg (~11.47 km at 72N)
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

function normalizeIndexLng(lng: number): number {
  return lng > 0 ? lng - 360 : lng;
}

interface SpatialIndex {
  lats: Float64Array;
  lngs: Float64Array;
  gridHead: Int32Array;
  next: Int32Array;
  count: number;
}

function buildSpatialIndex(rows: ExistingSamplePoint[]): SpatialIndex {
  const n = rows.length;
  const lats = new Float64Array(n);
  const lngs = new Float64Array(n);
  const next = new Int32Array(n);
  const gridHead = new Int32Array(GRID_ROWS * GRID_COLS);
  gridHead.fill(-1);

  let count = 0;

  for (let i = 0; i < n; i++) {
    const lat = Number(rows[i].lat);
    const rawLng = Number(rows[i].lng);
    if (!Number.isFinite(lat) || !Number.isFinite(rawLng)) continue;
    const lng = normalizeIndexLng(rawLng);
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

  return { lats, lngs, gridHead, next, count };
}

function hasNearbyPoint(lat: number, rawLng: number, index: SpatialIndex): boolean {
  if (index.count === 0) return false;

  const lng = normalizeIndexLng(rawLng);
  const cosLat = Math.max(1e-6, Math.cos(lat * (Math.PI / 180)));
  const lngKmPerDeg = 111.32 * cosLat;
  const rBase = Math.floor(lat * LAT_BUCKET_SCALE) - GRID_MIN_BLAT;
  const cBase = Math.floor(lng * LNG_BUCKET_SCALE) - GRID_MIN_BLNG;

  const rMin = rBase > 0 ? rBase - 1 : 0;
  const rMax = rBase + 1 < GRID_ROWS ? rBase + 1 : GRID_ROWS - 1;
  const cMin = cBase > 0 ? cBase - 1 : 0;
  const cMax = cBase + 1 < GRID_COLS ? cBase + 1 : GRID_COLS - 1;

  const { lats, lngs, gridHead, next } = index;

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
}

/**
 * Probes a bounded rotated slice of a hierarchical pass.
 * Because each pass is Morton + golden-ratio permuted across CONUS, any contiguous slice of
 * scanLimit indices is a representative nationwide sample and runs in O(1) bounded CPU (<1 ms).
 */
function findUncoveredCandidatesInPass(
  pass: 0 | 1 | 2,
  spatialIndex: SpatialIndex,
  tickIndex: number
): {
  candidates: CronTarget[];
  scanned: number;
  total: number;
} {
  const total = CONUS_GRID_PASS_COUNTS[pass];
  const bin = getConusPassBinary(pass);
  const start = (((tickIndex * 2) % total) + total) % total;
  // Pass 0/1 check up to 250 spread points (<0.8% uncovered promotes); Pass 2 checks up to 400 (<0.5% promotes)
  const scanLimit = Math.min(total, pass === 2 ? 400 : 250);
  const passLabels = ['CONUS P0 R3', 'CONUS P1 R4', 'CONUS P2 R5'] as const;
  const labelPrefix = passLabels[pass];

  const candidates: CronTarget[] = [];
  let scanned = 0;

  for (let offset = 0; offset < scanLimit; offset++) {
    scanned++;
    const gridIdx = (start + offset) % total;
    const [lat, lng] = readConusPassCoord(bin, gridIdx);
    if (hasNearbyPoint(lat, lng, spatialIndex)) continue;

    candidates.push({
      name: `${labelPrefix} #${gridIdx} (${lat.toFixed(2)}°, ${lng.toFixed(2)}°)`,
      lat,
      lng,
      pass,
      gridIndex: gridIdx
    });

    if (candidates.length >= CANDIDATE_BATCH_LIMIT) {
      break;
    }
  }

  return { candidates, scanned, total };
}

function pickStaleRefreshTargets(
  rows: ExistingSamplePoint[],
  tickIndex: number,
  nowMs: number
): { candidates: CronTarget[]; totalStale: number } {
  const cutoffMs = nowMs - STALE_AFTER_MS;
  // +1 day lexicographical ISO prefilter eliminates Date.parse calls on all fresh rows
  const isoFilterUpper = new Date(cutoffMs + 86400000).toISOString().slice(0, 10);
  const TOP_WINDOW = 24;
  const oldest: { lat: number; lng: number; ts: number; idx: number }[] = [];
  let totalStale = 0;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const sa = r.sampled_at;
    if (sa && sa.length >= 10 && sa.slice(0, 10) > isoFilterUpper) {
      continue;
    }

    const lat = Number(r.lat);
    const lng = Number(r.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

    const parsedTs = sa ? Date.parse(sa) : 0;
    const ts = Number.isFinite(parsedTs) ? parsedTs : 0;
    if (ts > cutoffMs) continue;

    totalStale++;
    if (oldest.length < TOP_WINDOW || ts < oldest[oldest.length - 1].ts) {
      oldest.push({ lat, lng, ts, idx: i });
      oldest.sort((a, b) => a.ts - b.ts);
      if (oldest.length > TOP_WINDOW) {
        oldest.pop();
      }
    }
  }

  if (oldest.length === 0) {
    return { candidates: [], totalStale: 0 };
  }

  const start = (((tickIndex * 2) % oldest.length) + oldest.length) % oldest.length;
  const candidates: CronTarget[] = [];

  for (let offset = 0; offset < oldest.length && candidates.length < CANDIDATE_BATCH_LIMIT; offset++) {
    const entry = oldest[(start + offset) % oldest.length];
    const tooClose = candidates.some((chosen) => {
      const dy = (entry.lat - chosen.lat) * 111.132;
      const dx = (entry.lng - chosen.lng) * 111.32 * Math.cos(entry.lat * (Math.PI / 180));
      return dy * dy + dx * dx <= CELL_COVERED_RADIUS_SQ_KM;
    });
    if (tooClose) continue;

    candidates.push({
      name: `Refresh Stale #${entry.idx} (${entry.lat.toFixed(2)}°, ${entry.lng.toFixed(2)}°)`,
      lat: entry.lat,
      lng: entry.lng,
      pass: 'refresh',
      gridIndex: entry.idx
    });
  }

  return { candidates, totalStale };
}

/**
 * Selects the next unsampled CONUS H3 targets prior to refreshing stale existing nodes (>30 days old).
 * Executes in O(rows) integer bucket indexing + bounded O(1) pass window scan (< 3 ms CPU at 30k rows).
 */
export function selectNextCronTargets(
  existingRows: ExistingSamplePoint[],
  tickIndex: number,
  nowMs: number = Date.now()
): TargetSelectionResult {
  const spatialIndex = buildSpatialIndex(existingRows);

  // Skip passes that have <2 uncovered points in a full representative window (un-addressable wilderness)
  const MIN_HITS_TO_STAY = 2;

  for (const passIdx of [0, 1, 2] as const) {
    const { candidates, scanned, total } = findUncoveredCandidatesInPass(passIdx, spatialIndex, tickIndex);
    if (candidates.length >= MIN_HITS_TO_STAY || (passIdx === 2 && candidates.length > 0)) {
      return {
        candidates,
        activePass: passIdx,
        passTotal: total,
        existingCount: spatialIndex.count,
        passCoverage: {
          scannedWindow: scanned,
          uncoveredInWindow: candidates.length
        }
      };
    }
  }

  // Fallback Tier: all CONUS passes discovered — refresh stalest points (>30 days old)
  const { candidates, totalStale } = pickStaleRefreshTargets(existingRows, tickIndex, nowMs);
  return {
    candidates,
    activePass: 'refresh',
    passTotal: totalStale,
    existingCount: spatialIndex.count,
    passCoverage: {
      scannedWindow: existingRows.length,
      uncoveredInWindow: candidates.length
    }
  };
}

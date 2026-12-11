import * as h3 from 'h3-js';
import type { ExistingSamplePoint } from './sampler';

export const STATUS_CODES: Record<string, number> = {
  discounted: 0,
  standard: 1,
  congested: 2,
  high_demand: 3,
  sold_out: 4
};

export interface EdgePointInput {
  lat: number;
  lng: number;
  base_service_fee?: number | null;
  service_price_adjustment?: number | null;
  total_monthly_fee?: number | null;
  monthly_service_fee?: number | null;
  surcharge_amount?: number | null;
  status?: string;
  adjustment_description?: string | null;
  location_name?: string | null;
  sampled_at?: string | null;
  last_checked?: string | null;
  timestamp?: string | null;
  sample_type?: string | null;
  source?: string | null;
}

export interface EdgeStatsMeta {
  totalSamples: number;
  discountNodes: number;
  surchargesFound: number;
  avgMonthly: number;
  updatedAt: string;
}

function round4(val: number): number {
  return Math.round(val * 10000) / 10000;
}

function normalizePriceTier(avgPrice: number, allSoldOut: boolean, hasMajoritySurcharge: boolean = false): { tier: string; color: string } {
  if (allSoldOut) return { tier: 'sold_out', color: '#c084fc' };
  if (hasMajoritySurcharge) return { tier: 'high_demand', color: '#ef4444' };
  if (avgPrice >= 130) return { tier: 'congested', color: '#f97316' };
  if (avgPrice > 55) return { tier: 'standard', color: '#38bdf8' };
  return { tier: 'discounted', color: '#10b981' };
}

export function computeH3Hierarchy(lat: number, lng: number): {
  r5: string;
  r4: string;
  r3: string;
  r2: string;
} | null {
  try {
    const latLngToCell = (h3 as any).latLngToCell || (h3 as any).geoToH3;
    const cellToParent = (h3 as any).cellToParent || (h3 as any).h3ToParent;
    if (typeof latLngToCell !== 'function' || typeof cellToParent !== 'function') {
      return null;
    }
    const r5 = latLngToCell(lat, lng, 5) as string;
    const r4 = cellToParent(r5, 4) as string;
    const r3 = cellToParent(r5, 3) as string;
    const r2 = cellToParent(r5, 2) as string;
    return { r5, r4, r3, r2 };
  } catch {
    return null;
  }
}

function computeRoundedBoundaryJson(h3Idx: string): string | null {
  try {
    const cellToBoundary = (h3 as any).cellToBoundary || (h3 as any).h3ToGeoBoundary;
    if (typeof cellToBoundary !== 'function') return null;
    const raw = cellToBoundary(h3Idx) as [number, number][];
    if (!Array.isArray(raw) || raw.length < 3) return null;
    const rounded = raw.map(([lat, lng]) => [round4(lat), round4(lng)]);
    return JSON.stringify(rounded);
  } catch {
    return null;
  }
}

function normalizeIso(raw: string | null | undefined, fallbackIso: string): string {
  if (!raw) return fallbackIso;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallbackIso;
}

export type NormalizedEdgeRow = {
  r5: string;
  r4: string;
  r3: string;
  r2: string;
  lat: number;
  lng: number;
  base_fee: number;
  adj: number;
  total_fee: number;
  surcharge: number;
  status: string;
  adj_desc: string;
  location_name: string | null;
  sampled_at: string;
  last_checked: string;
  sample_type: string;
};

export function normalizeEdgeRow(rec: EdgePointInput): NormalizedEdgeRow | null {
  const lat = Number(rec.lat);
  const lng = Number(rec.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const h = computeH3Hierarchy(lat, lng);
  if (!h) return null;

  const status = rec.status && rec.status in STATUS_CODES ? rec.status : 'standard';
  const fallbackFee = status === 'discounted' ? 55 : status === 'congested' ? 143 : status === 'high_demand' ? 170 : 120;
  const totalFee = Number(rec.total_monthly_fee ?? rec.monthly_service_fee ?? fallbackFee);
  const baseFee = Number(rec.base_service_fee ?? (totalFee >= 130 ? 130 : totalFee <= 55 ? 55 : 120));
  const adj = Number(rec.service_price_adjustment ?? Math.round((totalFee - baseFee) * 100) / 100);
  const surcharge = Math.max(0, Math.round(Number(rec.surcharge_amount ?? 0)));
  const nowIso = new Date().toISOString();
  const sampledAt = normalizeIso(rec.sampled_at || rec.timestamp, nowIso);
  const lastChecked = normalizeIso(rec.last_checked, sampledAt);

  return {
    r5: h.r5,
    r4: h.r4,
    r3: h.r3,
    r2: h.r2,
    lat: round4(lat),
    lng: round4(lng),
    base_fee: Number.isFinite(baseFee) ? baseFee : 120,
    adj: Number.isFinite(adj) ? adj : 0,
    total_fee: Number.isFinite(totalFee) ? totalFee : 120,
    surcharge: Number.isFinite(surcharge) ? surcharge : 0,
    status,
    adj_desc: rec.adjustment_description || 'Service Price Adjustment',
    location_name: rec.location_name ?? null,
    sampled_at: sampledAt,
    last_checked: lastChecked,
    sample_type: rec.sample_type || rec.source || 'cron_worker'
  };
}

/**
 * Upserts normalized points into D1 `edge_points` and marks touched region chunks & macros dirty.
 * Uses 5 rows per INSERT statement (80 params <= D1 100-param limit) to handle large sync batches cleanly.
 */
export async function upsertEdgePoints(
  db: D1Database,
  records: EdgePointInput[],
  options: { markDirty?: boolean } = {}
): Promise<{ upserted: number; touchedR2: string[] }> {
  const byCell = new Map<string, NonNullable<ReturnType<typeof normalizeEdgeRow>>>();
  for (const rec of records) {
    const norm = normalizeEdgeRow(rec);
    if (!norm) continue;
    const prev = byCell.get(norm.r5);
    if (!prev || norm.sampled_at >= prev.sampled_at) {
      byCell.set(norm.r5, norm);
    }
  }

  const rows = Array.from(byCell.values());
  if (rows.length === 0) return { upserted: 0, touchedR2: [] };

  const touchedR2Set = new Set<string>();
  for (const r of rows) {
    touchedR2Set.add(r.r2);
  }
  const touchedR2 = Array.from(touchedR2Set);

  const COLS_PER_ROW = 16;
  const ROWS_PER_STMT = 5; // 5 * 16 = 80 params (well below D1's 100-param limit)
  const stmts: D1PreparedStatement[] = [];

  for (let i = 0; i < rows.length; i += ROWS_PER_STMT) {
    const slice = rows.slice(i, i + ROWS_PER_STMT);
    const placeholders = slice
      .map(() => `(${new Array(COLS_PER_ROW).fill('?').join(',')})`)
      .join(',');
    const sql =
      `INSERT INTO edge_points (h3_r5,r2,r3,r4,lat,lng,base_fee,adj,total_fee,surcharge,status,adj_desc,location_name,sampled_at,last_checked,sample_type) ` +
      `VALUES ${placeholders} ` +
      `ON CONFLICT(h3_r5) DO UPDATE SET ` +
      `r2=excluded.r2,r3=excluded.r3,r4=excluded.r4,lat=excluded.lat,lng=excluded.lng,` +
      `base_fee=excluded.base_fee,adj=excluded.adj,total_fee=excluded.total_fee,surcharge=excluded.surcharge,` +
      `status=excluded.status,adj_desc=excluded.adj_desc,` +
      `location_name=COALESCE(excluded.location_name,edge_points.location_name),` +
      `sampled_at=excluded.sampled_at,last_checked=excluded.last_checked,sample_type=excluded.sample_type ` +
      `WHERE excluded.sampled_at >= edge_points.sampled_at`;

    const params: any[] = [];
    for (const r of slice) {
      params.push(
        r.r5,
        r.r2,
        r.r3,
        r.r4,
        r.lat,
        r.lng,
        r.base_fee,
        r.adj,
        r.total_fee,
        r.surcharge,
        r.status,
        r.adj_desc,
        r.location_name,
        r.sampled_at,
        r.last_checked,
        r.sample_type
      );
    }
    stmts.push(db.prepare(sql).bind(...params));
  }

  if (options.markDirty !== false) {
    const nowIso = new Date().toISOString();
    for (const r2 of touchedR2) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO chunk_cache (cache_key, payload, dirty, updated_at) VALUES (?, '[]', 1, ?) ` +
            `ON CONFLICT(cache_key) DO UPDATE SET dirty = 1 WHERE chunk_cache.dirty != 1`
          )
          .bind(`chunk:${r2}`, nowIso)
      );
    }
    stmts.push(
      db.prepare(`UPDATE chunk_cache SET dirty = 1 WHERE cache_key IN ('macro:2','macro:3','macro:4') AND dirty != 1`)
    );
  }

  const STMTS_PER_BATCH = 40;
  for (let i = 0; i < stmts.length; i += STMTS_PER_BATCH) {
    await db.batch(stmts.slice(i, i + STMTS_PER_BATCH));
  }

  return { upserted: rows.length, touchedR2 };
}

function serializeCompactChunk(rows: Array<{
  h3_r5: string;
  lat: number;
  lng: number;
  total_fee: number;
  surcharge: number;
  status: string;
}>): string {
  const compact = rows.map(r => [
    r.h3_r5,
    round4(Number(r.lat)),
    round4(Number(r.lng)),
    Number(r.total_fee),
    Number(r.surcharge) || 0,
    STATUS_CODES[r.status] ?? 1
  ]);
  return JSON.stringify(compact);
}

export interface RegionalChunksOptions {
  ctx?: ExecutionContext;
  bestEffortCacheWrite?: boolean;
  deltaByR2?: Map<string, NormalizedEdgeRow[]>;
}

function mergeChunkPayloadWithDelta(payloadJson: string, deltas: NormalizedEdgeRow[]): string {
  let tuples: any[] = [];
  try {
    const parsed = JSON.parse(payloadJson || '[]');
    if (Array.isArray(parsed)) tuples = parsed;
  } catch {
    tuples = [];
  }
  const byR5 = new Map<string, any[]>();
  for (const item of tuples) {
    if (Array.isArray(item) && typeof item[0] === 'string') {
      byR5.set(item[0], item);
    }
  }
  for (const d of deltas) {
    byR5.set(d.r5, [
      d.r5,
      round4(d.lat),
      round4(d.lng),
      Number(d.total_fee),
      Number(d.surcharge) || 0,
      STATUS_CODES[d.status] ?? 1
    ]);
  }
  return JSON.stringify(Array.from(byR5.values()));
}

async function persistChunkCacheWrites(
  db: D1Database,
  writeStmts: D1PreparedStatement[],
  bestEffort: boolean
): Promise<void> {
  if (writeStmts.length === 0) return;
  try {
    for (let i = 0; i < writeStmts.length; i += 40) {
      await db.batch(writeStmts.slice(i, i + 40));
    }
  } catch (err) {
    if (!bestEffort) throw err;
    console.warn('D1 chunk cache writeback skipped:', err);
  }
}

/**
 * Fetches requested H3 Res 2 regional chunks (`[h3, lat, lng, fee, surcharge, statusCode][]`),
 * compiling and caching any missing or dirty chunks in D1 on demand.
 */
export async function getRegionalChunksJson(
  db: D1Database,
  rawKeys: string[],
  options: RegionalChunksOptions = {}
): Promise<string> {
  const bestEffort = options.bestEffortCacheWrite !== false;
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const k of rawKeys) {
    const clean = k.trim();
    if (!/^[0-9a-f]{15}$/i.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    keys.push(clean);
    if (keys.length >= 36) break;
  }

  if (keys.length === 0) {
    return '{"format":"tuple","fields":["h3","lat","lng","fee","surcharge","statusCode"],"chunks":{}}';
  }

  const cacheKeys = keys.map(k => `chunk:${k}`);
  const existingMap = new Map<string, { payload: string; dirty: number }>();

  // Keep bound parameters <= 100
  const placeholders = cacheKeys.map(() => '?').join(',');
  const cachedRes = await db
    .prepare(`SELECT cache_key, payload, dirty FROM chunk_cache WHERE cache_key IN (${placeholders})`)
    .bind(...cacheKeys)
    .all<{ cache_key: string; payload: string; dirty: number }>();

  for (const row of cachedRes.results || []) {
    existingMap.set(row.cache_key, { payload: row.payload, dirty: row.dirty });
  }

  const missingOrDirtyR2: string[] = [];
  for (const r2 of keys) {
    const hit = existingMap.get(`chunk:${r2}`);
    if (!hit || hit.dirty === 1) {
      missingOrDirtyR2.push(r2);
    }
  }

  if (missingOrDirtyR2.length > 0) {
    const r2Placeholders = missingOrDirtyR2.map(() => '?').join(',');
    const ptsRes = await db
      .prepare(
        `SELECT r2, h3_r5, lat, lng, total_fee, surcharge, status FROM edge_points WHERE r2 IN (${r2Placeholders})`
      )
      .bind(...missingOrDirtyR2)
      .all<{
        r2: string;
        h3_r5: string;
        lat: number;
        lng: number;
        total_fee: number;
        surcharge: number;
        status: string;
      }>();

    const grouped = new Map<string, any[]>();
    for (const r2 of missingOrDirtyR2) {
      grouped.set(r2, []);
    }
    for (const row of ptsRes.results || []) {
      const list = grouped.get(row.r2);
      if (list) list.push(row);
    }

    const nowIso = new Date().toISOString();
    const writeStmts: D1PreparedStatement[] = [];
    for (const [r2, list] of grouped.entries()) {
      const payload = serializeCompactChunk(list);
      const ck = `chunk:${r2}`;
      existingMap.set(ck, { payload, dirty: 0 });
      writeStmts.push(
        db
          .prepare(
            `INSERT INTO chunk_cache (cache_key, payload, dirty, updated_at) VALUES (?, ?, 0, ?) ` +
            `ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload, dirty = 0, updated_at = excluded.updated_at`
          )
          .bind(ck, payload, nowIso)
      );
    }

    if (writeStmts.length > 0) {
      if (options.ctx) {
        options.ctx.waitUntil(persistChunkCacheWrites(db, writeStmts, bestEffort));
      } else {
        await persistChunkCacheWrites(db, writeStmts, bestEffort);
      }
    }
  }

  const parts: string[] = [];
  for (const r2 of keys) {
    let payload = existingMap.get(`chunk:${r2}`)?.payload || '[]';
    const deltaList = options.deltaByR2?.get(r2);
    if (deltaList && deltaList.length > 0) {
      payload = mergeChunkPayloadWithDelta(payload, deltaList);
    }
    parts.push(`"${r2}":${payload}`);
  }

  return `{"format":"tuple","fields":["h3","lat","lng","fee","surcharge","statusCode"],"chunks":{${parts.join(',')}}}`;
}

/**
 * Computes and stores static H3 boundaries for any uncached macro hexes (up to `limit` per call)
 * so macro rebuilds never hit Cloudflare Workers' 10ms Free Plan CPU cap.
 */
export async function seedMissingMacroGeometry(
  db: D1Database,
  limit: number = 450,
  bestEffortWrite: boolean = false
): Promise<{ inserted: number; remainingEstimate: number }> {
  const missingR4 = await db
    .prepare(
      `SELECT DISTINCT r4 AS h3_idx, 4 AS res FROM edge_points WHERE r4 NOT IN (SELECT h3_idx FROM macro_geometry) LIMIT ?`
    )
    .bind(limit)
    .all<{ h3_idx: string; res: number }>();

  const targets: Array<{ h3_idx: string; res: number }> = [...(missingR4.results || [])];

  if (targets.length < limit) {
    const rem = limit - targets.length;
    const missingR3 = await db
      .prepare(
        `SELECT DISTINCT r3 AS h3_idx, 3 AS res FROM edge_points WHERE r3 NOT IN (SELECT h3_idx FROM macro_geometry) LIMIT ?`
      )
      .bind(rem)
      .all<{ h3_idx: string; res: number }>();
    targets.push(...(missingR3.results || []));
  }

  if (targets.length < limit) {
    const rem = limit - targets.length;
    const missingR2 = await db
      .prepare(
        `SELECT DISTINCT r2 AS h3_idx, 2 AS res FROM edge_points WHERE r2 NOT IN (SELECT h3_idx FROM macro_geometry) LIMIT ?`
      )
      .bind(rem)
      .all<{ h3_idx: string; res: number }>();
    targets.push(...(missingR2.results || []));
  }

  if (targets.length === 0) {
    return { inserted: 0, remainingEstimate: 0 };
  }

  const stmts: D1PreparedStatement[] = [];
  for (const item of targets) {
    const bJson = computeRoundedBoundaryJson(item.h3_idx);
    if (!bJson) continue;
    stmts.push(
      db
        .prepare(`INSERT OR IGNORE INTO macro_geometry (h3_idx, res, boundary) VALUES (?, ?, ?)`)
        .bind(item.h3_idx, item.res, bJson)
    );
  }

  try {
    for (let i = 0; i < stmts.length; i += 40) {
      await db.batch(stmts.slice(i, i + 40));
    }
  } catch (err) {
    if (!bestEffortWrite) throw err;
    console.warn('D1 macro geometry seed writeback skipped:', err);
    return { inserted: 0, remainingEstimate: targets.length };
  }

  return {
    inserted: stmts.length,
    remainingEstimate: targets.length >= limit ? limit : 0
  };
}

interface MacroSnapshotBundle {
  statsMeta: EdgeStatsMeta;
  res4Json: string;
  res3Json: string;
  res2Json: string;
}

async function buildMacroSnapshotBundle(
  db: D1Database,
  bestEffortWrite: boolean
): Promise<MacroSnapshotBundle> {
  const aggRes = await db
    .prepare(
      `SELECT e.r4 AS h3_idx, MIN(e.r3) AS r3, MIN(e.r2) AS r2, ` +
      `SUM(e.total_fee) AS sum_fee, COUNT(*) AS cnt, ` +
      `SUM(CASE WHEN e.status = 'sold_out' THEN 1 ELSE 0 END) AS sold_cnt, ` +
      `SUM(CASE WHEN e.total_fee <= 55 AND e.surcharge = 0 AND e.status != 'sold_out' THEN 1 ELSE 0 END) AS disc_cnt, ` +
      `SUM(CASE WHEN e.surcharge > 0 AND e.status != 'sold_out' THEN 1 ELSE 0 END) AS high_cnt, ` +
      `SUM(e.lat) AS sum_lat, SUM(e.lng) AS sum_lng, g.boundary AS boundary ` +
      `FROM edge_points e LEFT JOIN macro_geometry g ON g.h3_idx = e.r4 GROUP BY e.r4`
    )
    .all<{
      h3_idx: string;
      r3: string;
      r2: string;
      sum_fee: number;
      cnt: number;
      sold_cnt: number;
      disc_cnt: number;
      high_cnt: number;
      sum_lat: number;
      sum_lng: number;
      boundary: string | null;
    }>();

  const geomRes = await db
    .prepare(`SELECT h3_idx, boundary FROM macro_geometry WHERE res IN (2, 3)`)
    .all<{ h3_idx: string; boundary: string }>();

  const geomMap = new Map<string, string>();
  for (const g of geomRes.results || []) {
    geomMap.set(g.h3_idx, g.boundary);
  }

  const newGeomInserts: D1PreparedStatement[] = [];
  const res4Items: string[] = [];

  type ParentAcc = { sumFee: number; cnt: number; soldCnt: number; surCnt: number; sumLat: number; sumLng: number };
  const res3Map = new Map<string, ParentAcc>();
  const res2Map = new Map<string, ParentAcc>();

  let totalSamples = 0;
  let discountNodes = 0;
  let surchargesFound = 0;
  let totalFeeSum = 0;

  for (const row of aggRes.results || []) {
    const cnt = Number(row.cnt) || 0;
    if (cnt === 0) continue;

    const highCnt = Number(row.high_cnt) || 0;
    totalSamples += cnt;
    discountNodes += Number(row.disc_cnt) || 0;
    surchargesFound += highCnt;
    totalFeeSum += Number(row.sum_fee) || 0;

    let bStr = row.boundary;
    if (!bStr) {
      bStr = computeRoundedBoundaryJson(row.h3_idx);
      if (bStr && newGeomInserts.length < 300) {
        newGeomInserts.push(
          db.prepare(`INSERT OR IGNORE INTO macro_geometry (h3_idx, res, boundary) VALUES (?, 4, ?)`).bind(row.h3_idx, bStr)
        );
      }
    }

    if (bStr) {
      const avgPrice = Math.round((row.sum_fee / cnt) * 100) / 100;
      const { tier, color } = normalizePriceTier(avgPrice, row.sold_cnt === cnt, highCnt * 2 >= cnt);
      res4Items.push(
        `{"h3Index":"${row.h3_idx}","resolution":4,"centerLat":${round4(row.sum_lat / cnt)},"centerLng":${round4(row.sum_lng / cnt)},"avgPrice":${avgPrice},"count":${cnt},"tier":"${tier}","color":"${color}","boundary":${bStr}}`
      );
    }

    for (const [targetMap, parentId] of [
      [res3Map, row.r3],
      [res2Map, row.r2]
    ] as const) {
      let acc = targetMap.get(parentId);
      if (!acc) {
        acc = { sumFee: 0, cnt: 0, soldCnt: 0, surCnt: 0, sumLat: 0, sumLng: 0 };
        targetMap.set(parentId, acc);
      }
      acc.sumFee += row.sum_fee;
      acc.cnt += cnt;
      acc.soldCnt += row.sold_cnt;
      acc.surCnt += highCnt;
      acc.sumLat += row.sum_lat;
      acc.sumLng += row.sum_lng;
    }
  }

  const buildParentList = (map: Map<string, ParentAcc>, res: number): string => {
    const out: string[] = [];
    for (const [idx, acc] of map.entries()) {
      let bStr = geomMap.get(idx) || null;
      if (!bStr) {
        bStr = computeRoundedBoundaryJson(idx);
        if (bStr && newGeomInserts.length < 300) {
          newGeomInserts.push(
            db.prepare(`INSERT OR IGNORE INTO macro_geometry (h3_idx, res, boundary) VALUES (?, ?, ?)`).bind(idx, res, bStr)
          );
        }
      }
      if (!bStr) continue;
      const avgPrice = Math.round((acc.sumFee / acc.cnt) * 100) / 100;
      const { tier, color } = normalizePriceTier(avgPrice, acc.soldCnt === acc.cnt, acc.surCnt * 2 >= acc.cnt);
      out.push(
        `{"h3Index":"${idx}","resolution":${res},"centerLat":${round4(acc.sumLat / acc.cnt)},"centerLng":${round4(acc.sumLng / acc.cnt)},"avgPrice":${avgPrice},"count":${acc.cnt},"tier":"${tier}","color":"${color}","boundary":${bStr}}`
      );
    }
    return `[${out.join(',')}]`;
  };

  const nowIso = new Date().toISOString();
  const statsMeta: EdgeStatsMeta = {
    totalSamples,
    discountNodes,
    surchargesFound,
    avgMonthly: totalSamples > 0 ? Math.round(totalFeeSum / totalSamples) : 120,
    updatedAt: nowIso
  };

  const res4Json = `[${res4Items.join(',')}]`;
  const res3Json = buildParentList(res3Map, 3);
  const res2Json = buildParentList(res2Map, 2);

  const writes: D1PreparedStatement[] = [
    ...newGeomInserts,
    db
      .prepare(
        `INSERT INTO chunk_cache (cache_key, payload, dirty, updated_at) VALUES ('macro:4', ?, 0, ?) ` +
        `ON CONFLICT(cache_key) DO UPDATE SET payload=excluded.payload, dirty=0, updated_at=excluded.updated_at`
      )
      .bind(res4Json, nowIso),
    db
      .prepare(
        `INSERT INTO chunk_cache (cache_key, payload, dirty, updated_at) VALUES ('macro:3', ?, 0, ?) ` +
        `ON CONFLICT(cache_key) DO UPDATE SET payload=excluded.payload, dirty=0, updated_at=excluded.updated_at`
      )
      .bind(res3Json, nowIso),
    db
      .prepare(
        `INSERT INTO chunk_cache (cache_key, payload, dirty, updated_at) VALUES ('macro:2', ?, 0, ?) ` +
        `ON CONFLICT(cache_key) DO UPDATE SET payload=excluded.payload, dirty=0, updated_at=excluded.updated_at`
      )
      .bind(res2Json, nowIso),
    db
      .prepare(
        `INSERT INTO chunk_cache (cache_key, payload, dirty, updated_at) VALUES ('meta:stats', ?, 0, ?) ` +
        `ON CONFLICT(cache_key) DO UPDATE SET payload=excluded.payload, dirty=0, updated_at=excluded.updated_at`
      )
      .bind(JSON.stringify(statsMeta), nowIso)
  ];

  try {
    for (let i = 0; i < writes.length; i += 40) {
      await db.batch(writes.slice(i, i + 40));
    }
  } catch (err) {
    if (!bestEffortWrite) throw err;
    console.warn('D1 macro snapshot writeback skipped:', err);
  }

  return { statsMeta, res4Json, res3Json, res2Json };
}

/**
 * Rebuilds Res 4, Res 3, and Res 2 precalculated macro hexes + summary stats from a SINGLE
 * D1 aggregation scan, interpolating cached boundaries so serialization uses minimal Worker CPU.
 */
export async function rebuildMacroSnapshots(db: D1Database): Promise<EdgeStatsMeta> {
  const bundle = await buildMacroSnapshotBundle(db, false);
  return bundle.statsMeta;
}

let lastMacroRebuildAttemptAt = 0;

/**
 * Serves precalculated macro hexes directly from D1 `chunk_cache` without parsing or recomputing polygons,
 * scheduling a background refresh via `waitUntil` if dirty and past throttle window.
 */
export async function getMacroHexesRawJson(
  db: D1Database,
  resParam: string | null,
  ctx?: ExecutionContext,
  forceRefresh: boolean = false
): Promise<string | null> {
  if (forceRefresh) {
    await rebuildMacroSnapshots(db);
  }

  const rows = await db
    .prepare(`SELECT cache_key, payload, dirty, updated_at FROM chunk_cache WHERE cache_key IN ('macro:2','macro:3','macro:4','meta:stats')`)
    .all<{ cache_key: string; payload: string; dirty: number; updated_at: string }>();

  const byKey = new Map<string, { payload: string; dirty: number; updated_at: string }>();
  for (const r of rows.results || []) {
    byKey.set(r.cache_key, { payload: r.payload, dirty: r.dirty, updated_at: r.updated_at });
  }

  const m2 = byKey.get('macro:2');
  const m3 = byKey.get('macro:3');
  const m4 = byKey.get('macro:4');
  const stats = byKey.get('meta:stats');

  if (!m2 || !m3 || !m4) {
    const cntRow = await db.prepare(`SELECT COUNT(*) AS cnt FROM edge_points`).first<{ cnt: number }>();
    if (!cntRow || Number(cntRow.cnt) === 0) {
      return null;
    }
    await seedMissingMacroGeometry(db, 450, true);
    const rebuilt = await buildMacroSnapshotBundle(db, true);
    if (resParam === '4') return rebuilt.res4Json;
    if (resParam === '3') return rebuilt.res3Json;
    if (resParam === '2') return rebuilt.res2Json;
    return `{"res4":${rebuilt.res4Json},"res3":${rebuilt.res3Json},"res2":${rebuilt.res2Json},"stats":${JSON.stringify(rebuilt.statsMeta)}}`;
  }

  const isDirty = m2.dirty === 1 || m3.dirty === 1 || m4.dirty === 1;
  const nowMs = Date.now();
  const ageMs = nowMs - Date.parse(m4.updated_at || '1970-01-01T00:00:00Z');
  if (ctx && isDirty && ageMs > 15 * 60 * 1000 && (nowMs - lastMacroRebuildAttemptAt) > 15 * 60 * 1000) {
    lastMacroRebuildAttemptAt = nowMs;
    ctx.waitUntil(
      buildMacroSnapshotBundle(db, true).catch(err => console.warn('Background macro rebuild skipped:', err))
    );
  }

  if (resParam === '4') return m4.payload;
  if (resParam === '3') return m3.payload;
  if (resParam === '2') return m2.payload;

  return `{"res4":${m4.payload},"res3":${m3.payload},"res2":${m2.payload},"stats":${stats?.payload || 'null'}}`;
}

export async function getEdgePointDetails(
  db: D1Database,
  h3Param: string | null,
  lat: number | null,
  lng: number | null
): Promise<any | null> {
  let targetH3 = h3Param && /^[0-9a-f]{15}$/i.test(h3Param.trim()) ? h3Param.trim() : null;
  if (!targetH3 && lat !== null && lng !== null && Number.isFinite(lat) && Number.isFinite(lng)) {
    targetH3 = computeH3Hierarchy(lat, lng)?.r5 || null;
  }
  if (!targetH3) return null;

  const row = await db
    .prepare(
      `SELECT h3_r5, lat, lng, base_fee, adj, total_fee, surcharge, status, adj_desc, location_name, sampled_at, last_checked, sample_type ` +
      `FROM edge_points WHERE h3_r5 = ? LIMIT 1`
    )
    .bind(targetH3)
    .first<any>();

  if (!row) return null;

  return {
    h3Index: row.h3_r5,
    lat: row.lat,
    lng: row.lng,
    base_service_fee: row.base_fee,
    service_price_adjustment: row.adj,
    total_monthly_fee: row.total_fee,
    monthly_service_fee: row.total_fee,
    surcharge_amount: row.surcharge,
    status: row.status,
    adjustment_description: row.adj_desc,
    location_name: row.location_name,
    sampled_at: row.sampled_at,
    last_checked: row.last_checked,
    sample_type: row.sample_type,
    source: 'edge_d1'
  };
}

/**
 * Reads sampled coordinates & timestamps from D1 for cron target discovery, using a 6-hour cached
 * snapshot row (`index:sample_points`) so cron ticks read 1 D1 row instead of scanning ~15k+ rows.
 */
export async function readEdgeSampleIndex(db: D1Database): Promise<ExistingSamplePoint[]> {
  try {
    const cached = await db
      .prepare(`SELECT payload, updated_at FROM chunk_cache WHERE cache_key = 'index:sample_points'`)
      .first<{ payload: string; updated_at: string }>();
    if (cached && cached.payload && cached.updated_at) {
      const ageMs = Date.now() - Date.parse(cached.updated_at);
      if (Number.isFinite(ageMs) && ageMs < 6 * 60 * 60 * 1000) {
        const parsed = JSON.parse(cached.payload);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed.map((item: any) =>
            Array.isArray(item)
              ? { lat: Number(item[0]), lng: Number(item[1]), sampled_at: String(item[2] || '') }
              : item
          );
        }
      }
    }
  } catch (err) {
    console.warn('Cached sample index read skipped:', err);
  }

  const PAGE = 10000;
  const rows: ExistingSamplePoint[] = [];
  for (let offset = 0; offset < 60000; offset += PAGE) {
    const res = await db
      .prepare(`SELECT lat, lng, sampled_at FROM edge_points LIMIT ? OFFSET ?`)
      .bind(PAGE, offset)
      .all<ExistingSamplePoint>();
    const list = res.results || [];
    rows.push(...list);
    if (list.length < PAGE) break;
  }

  if (rows.length > 0) {
    try {
      const compactPayload = JSON.stringify(
        rows.map(r => [round4(Number(r.lat)), round4(Number(r.lng)), r.sampled_at])
      );
      await db
        .prepare(
          `INSERT INTO chunk_cache (cache_key, payload, dirty, updated_at) VALUES ('index:sample_points', ?, 0, ?) ` +
          `ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload, dirty = 0, updated_at = excluded.updated_at`
        )
        .bind(compactPayload, new Date().toISOString())
        .run();
    } catch (err) {
      console.warn('Cached sample index writeback skipped:', err);
    }
  }

  return rows;
}

/**
 * Pre-warms cached compact chunk payloads in D1 so first zoom requests serve with 0 query build cost.
 */
export async function warmRegionChunkCache(
  db: D1Database,
  offset: number = 0,
  limit: number = 25
): Promise<{ built: number; nextOffset: number | null; totalRegions: number }> {
  const r2List = await db
    .prepare(`SELECT DISTINCT r2 FROM edge_points ORDER BY r2 LIMIT ? OFFSET ?`)
    .bind(limit, offset)
    .all<{ r2: string }>();

  const keys = (r2List.results || []).map(r => r.r2);
  if (keys.length === 0) {
    return { built: 0, nextOffset: null, totalRegions: 0 };
  }

  await getRegionalChunksJson(db, keys, { bestEffortCacheWrite: false });

  const countRes = await db.prepare(`SELECT COUNT(DISTINCT r2) AS total FROM edge_points`).first<{ total: number }>();
  const totalRegions = Number(countRes?.total || keys.length);
  const nextOffset = offset + keys.length < totalRegions ? offset + keys.length : null;

  return { built: keys.length, nextOffset, totalRegions };
}

/**
 * Streams all `edge_points` rows as JSON from D1 in bounded pages to avoid hitting memory/CPU limits,
 * seamlessly overlaying any newer Supabase delta rows when D1 write quota prevented live sync.
 */
export async function createPointsStreamResponse(
  db: D1Database,
  compact: boolean,
  corsHeaders: Record<string, string>,
  deltaByR5?: Map<string, NormalizedEdgeRow>,
  cacheControlHeader: string = 'public, max-age=30, s-maxage=120'
): Promise<Response | null> {
  const countRow = await db.prepare(`SELECT COUNT(*) AS cnt FROM edge_points`).first<{ cnt: number }>();
  if ((!countRow || Number(countRow.cnt) === 0) && (!deltaByR5 || deltaByR5.size === 0)) {
    return null;
  }

  const encoder = new TextEncoder();
  const PAGE = 4000;

  const stream = new ReadableStream({
    async start(controller) {
      try {
        controller.enqueue(encoder.encode('['));
        let first = true;

        for (let offset = 0; offset < 60000; offset += PAGE) {
          const sql = compact
            ? `SELECT h3_r5, lat, lng, total_fee, surcharge, status FROM edge_points ORDER BY sampled_at DESC LIMIT ? OFFSET ?`
            : `SELECT h3_r5, lat, lng, base_fee AS base_service_fee, adj AS service_price_adjustment, total_fee AS total_monthly_fee, total_fee AS monthly_service_fee, surcharge AS surcharge_amount, status, adj_desc AS adjustment_description, location_name, sampled_at, last_checked, sample_type FROM edge_points ORDER BY sampled_at DESC LIMIT ? OFFSET ?`;

          const res = await db.prepare(sql).bind(PAGE, offset).all<any>();
          const batch = res.results || [];
          if (batch.length === 0) break;

          const filtered = deltaByR5 && deltaByR5.size > 0
            ? batch.filter((r: any) => !deltaByR5.has(r.h3_r5))
            : batch;

          const serialized = compact
            ? filtered
                .map((r: any) =>
                  JSON.stringify([
                    r.h3_r5,
                    round4(Number(r.lat)),
                    round4(Number(r.lng)),
                    Number(r.total_fee),
                    Number(r.surcharge) || 0,
                    STATUS_CODES[r.status] ?? 1
                  ])
                )
                .join(',')
            : filtered
                .map((r: any) => {
                  const { h3_r5: _drop, ...rest } = r;
                  return JSON.stringify(rest);
                })
                .join(',');

          if (serialized.length > 0) {
            controller.enqueue(encoder.encode(first ? serialized : `,${serialized}`));
            first = false;
          }

          if (batch.length < PAGE) break;
        }

        if (deltaByR5 && deltaByR5.size > 0) {
          const deltaList = Array.from(deltaByR5.values());
          const serializedDelta = compact
            ? deltaList
                .map(d =>
                  JSON.stringify([
                    d.r5,
                    round4(d.lat),
                    round4(d.lng),
                    Number(d.total_fee),
                    Number(d.surcharge) || 0,
                    STATUS_CODES[d.status] ?? 1
                  ])
                )
                .join(',')
            : deltaList
                .map(d =>
                  JSON.stringify({
                    lat: d.lat,
                    lng: d.lng,
                    base_service_fee: d.base_fee,
                    service_price_adjustment: d.adj,
                    total_monthly_fee: d.total_fee,
                    monthly_service_fee: d.total_fee,
                    surcharge_amount: d.surcharge,
                    status: d.status,
                    adjustment_description: d.adj_desc,
                    location_name: d.location_name,
                    sampled_at: d.sampled_at,
                    last_checked: d.last_checked,
                    sample_type: d.sample_type
                  })
                )
                .join(',');

          if (serializedDelta.length > 0) {
            controller.enqueue(encoder.encode(first ? serializedDelta : `,${serializedDelta}`));
          }
        }

        controller.enqueue(encoder.encode(']'));
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    }
  });

  return new Response(stream, {
    status: 200,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json',
      'Cache-Control': cacheControlHeader
    }
  });
}

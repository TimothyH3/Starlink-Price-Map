/**
 * Generates cloudflare-worker/src/conusGrid.ts:
 * Hierarchical Uber H3 Resolution 5 CONUS land lattice ordered for nationwide discovery:
 *   - PASS 0 (~626 cells): 1 cell per CONUS Res 3 parent (nationwide macro sweep)
 *   - PASS 1 (~3,756 cells): Remaining Res 4 parents across CONUS (regional densification)
 *   - PASS 2 (~26,262 cells): Remaining Res 5 beam cells across CONUS (full honeycomb fill)
 *
 * Each pass is 2D Morton-sorted then permuted with a golden-ratio coprime stride
 * so consecutive 10-minute cron picks span opposite regions of the country.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import h3 from 'h3-js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_ROOT = path.resolve(__dirname, '..');
const OUTPUT_PATH = path.join(WORKER_ROOT, 'src', 'conusGrid.ts');
const COUNTIES_TOPO_PATH = path.join(__dirname, 'data', 'counties-10m.json');

// Polygons covering exclusively water surfaces of the Great Lakes (from scripts/sample_demand.py)
const GREAT_LAKES_POLYGONS = [
  [
    [46.7, -92.2], [47.0, -91.7], [47.4, -91.0], [47.9, -90.0], [48.0, -89.4],
    [48.3, -89.2], [48.8, -88.5], [49.0, -88.0], [48.8, -87.0], [48.8, -86.2],
    [48.0, -85.2], [47.5, -84.8], [46.8, -84.4], [46.4, -84.6], [46.5, -85.5],
    [46.7, -86.5], [46.5, -87.4], [46.9, -87.9], [47.4, -88.0], [47.4, -88.5],
    [47.0, -88.6], [46.8, -89.4], [46.7, -90.8], [46.7, -92.2]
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

const COASTAL_WATER_POLYGONS = [
  [
    [24.0, -97.5], [26.0, -97.1], [27.8, -97.0], [28.5, -96.0], [29.0, -94.8],
    [29.4, -93.8], [29.2, -91.0], [28.8, -89.4], [30.0, -88.5], [30.0, -86.0],
    [29.6, -84.0], [28.0, -83.0], [26.5, -82.2], [25.0, -81.8], [24.3, -82.5],
    [24.0, -97.5]
  ]
];

// CONUS mainland polygon (from scripts/sample_demand.py)
const CONUS_POLYGON = [
  [49.0, -124.8], [49.0, -95.15], [49.38, -95.15], [48.0, -89.5], [47.5, -88.0],
  [46.5, -84.3], [45.4, -83.4], [43.0, -82.4], [41.7, -82.8], [42.9, -78.9],
  [44.0, -76.3], [45.0, -74.8], [45.0, -71.5], [47.46, -69.2], [47.0, -67.8],
  [44.8, -66.9], [43.5, -70.2], [42.0, -70.0], [41.1, -72.0], [40.5, -73.8],
  [38.8, -74.8], [36.9, -75.8], [35.2, -75.4], [33.9, -77.8], [32.0, -80.8],
  [30.4, -81.3], [28.4, -80.4], [26.7, -79.9], [25.7, -80.0], [24.8, -80.5],
  [24.4, -81.9], [25.2, -81.4], [26.5, -82.1], [27.9, -82.9], [29.8, -83.8],
  [30.0, -85.7], [30.4, -87.5], [30.2, -88.1], [29.0, -89.4], [29.7, -93.9],
  [29.3, -94.9], [28.3, -96.6], [27.8, -97.5], [25.8, -97.1], [26.3, -99.0],
  [27.5, -99.6], [29.3, -101.0], [29.0, -103.6], [31.3, -105.1], [31.75, -106.6],
  [31.33, -108.6], [31.33, -111.1], [32.4, -114.9], [32.5, -116.1], [32.5, -117.2],
  [34.0, -118.6], [34.5, -120.6], [36.6, -122.0], [37.8, -122.6], [40.4, -124.5],
  [42.0, -124.5], [46.2, -124.1], [48.5, -124.8]
];

function pointInPolygon(lat, lng, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    const intersect = ((xi > lat) !== (xj > lat)) && (lng < (yj - yi) * (lat - xi) / (xj - xi) + yi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function isConusLand(lat, lng) {
  for (const poly of GREAT_LAKES_POLYGONS) {
    if (pointInPolygon(lat, lng, poly)) return false;
  }
  for (const poly of COASTAL_WATER_POLYGONS) {
    if (pointInPolygon(lat, lng, poly)) return false;
  }
  if (lat < 30.0 && lng > -80.0) return false;
  if (lng < -124.6) return false;
  if (lat >= 32.5 && lat < 34.5 && lng < -120.6) return false;
  return pointInPolygon(lat, lng, CONUS_POLYGON);
}

function distSqDeg(aLat, aLng, bLat, bLng) {
  const dLat = aLat - bLat;
  const dLng = (aLng - bLng) * Math.cos(aLat * Math.PI / 180);
  return dLat * dLat + dLng * dLng;
}

function wrapPackLng(lng) {
  return lng > 0 ? lng - 360 : lng;
}

function mortonKey(lat, lng) {
  const wLng = wrapPackLng(lng);
  const y = Math.max(0, Math.min(4095, Math.round((lat - 24.0) / 48.0 * 4095)));
  const x = Math.max(0, Math.min(4095, Math.round((wLng + 188.0) / 123.0 * 4095)));
  let z = 0;
  for (let bit = 11; bit >= 0; bit--) {
    z = (z * 4) + (((y >> bit) & 1) << 1) + ((x >> bit) & 1);
  }
  return z;
}

function gcd(a, b) {
  while (b !== 0) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
}

function distributeCrossCountry(items) {
  if (items.length <= 2) return items;
  const sorted = [...items].sort((a, b) => mortonKey(a.lat, a.lng) - mortonKey(b.lat, b.lng));
  const n = sorted.length;
  let stride = Math.max(1, Math.round(n * 0.618033988749895));
  while (gcd(stride, n) !== 1) {
    stride++;
  }
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = sorted[(i * stride) % n];
  }
  return out;
}

function encodeCoordsBase64(items) {
  const buf = Buffer.allocUnsafe(items.length * 5);
  for (let i = 0; i < items.length; i++) {
    const latE4 = Math.round(items[i].lat * 10000);
    const lngE4 = Math.round(wrapPackLng(items[i].lng) * 10000);
    const latU = latE4 - 200000;
    const lngU = lngE4 + 1880000;
    if (latU < 0 || latU >= 524288 || lngU < 0 || lngU >= 2097152) {
      throw new Error(`Coordinate out of packing bounds: ${items[i].lat}, ${items[i].lng}`);
    }
    const offset = i * 5;
    buf[offset] = latU & 0xff;
    buf[offset + 1] = (latU >> 8) & 0xff;
    buf[offset + 2] = ((latU >> 16) & 0x07) | ((lngU & 0x1f) << 3);
    buf[offset + 3] = (lngU >> 5) & 0xff;
    buf[offset + 4] = (lngU >> 13) & 0xff;
  }
  return buf.toString('base64');
}

function loadAlaskaLandCells(topoPath) {
  if (!fs.existsSync(topoPath)) {
    throw new Error(`County boundary file not found: ${topoPath}`);
  }
  const topo = JSON.parse(fs.readFileSync(topoPath, 'utf8'));
  const { scale, translate } = topo.transform;
  const decodedArcs = topo.arcs.map((arc) => {
    let x = 0;
    let y = 0;
    return arc.map(([dx, dy]) => {
      x += dx;
      y += dy;
      return [x * scale[0] + translate[0], y * scale[1] + translate[1]];
    });
  });

  const decodeRing = (refs) => {
    const pts = [];
    for (const r of refs) {
      const rev = r < 0;
      const raw = decodedArcs[rev ? ~r : r];
      const sl = rev ? [...raw].reverse() : raw;
      for (let i = 0; i < sl.length; i++) {
        if (pts.length > 0 && i === 0) continue;
        pts.push(sl[i]);
      }
    }
    return pts;
  };

  const akCells = new Set();
  for (const g of topo.objects.counties.geometries) {
    const fips = String(g.id || '').padStart(5, '0');
    if (!fips.startsWith('02')) continue;
    const polys = g.type === 'Polygon' ? [g.arcs] : g.arcs;
    for (const poly of polys) {
      const outer = decodeRing(poly[0]).map(([lng, lat]) => [lat, lng]);
      if (outer.length < 3) continue;
      const holes = poly
        .slice(1)
        .map((h) => decodeRing(h).map(([lng, lat]) => [lat, lng]))
        .filter((h) => h.length >= 3);
      for (const c of h3.polygonToCells([outer, ...holes], 5)) {
        akCells.add(c);
      }
    }
  }
  return Array.from(akCells);
}

const rawR5 = h3.polygonToCells(CONUS_POLYGON, 5);
const landR5 = [];
const byR3 = new Map();
const byR4 = new Map();

for (const cell of rawR5) {
  const [lat, lng] = h3.cellToLatLng(cell);
  if (!isConusLand(lat, lng)) continue;
  const r3 = h3.cellToParent(cell, 3);
  const r4 = h3.cellToParent(cell, 4);
  const entry = { cell, lat, lng, r3, r4 };
  landR5.push(entry);
  if (!byR3.has(r3)) byR3.set(r3, []);
  byR3.get(r3).push(entry);
  if (!byR4.has(r4)) byR4.set(r4, []);
  byR4.get(r4).push(entry);
}

const usedCells = new Set();
const pass0Raw = [];
const pass1Raw = [];
const pass2Raw = [];

// Pass 0: Closest land R5 cell to each Res 3 parent center
for (const [r3, children] of byR3.entries()) {
  const [pLat, pLng] = h3.cellToLatLng(r3);
  let best = children[0];
  let bestDist = Infinity;
  for (const child of children) {
    const d = distSqDeg(pLat, pLng, child.lat, child.lng);
    if (d < bestDist) {
      bestDist = d;
      best = child;
    }
  }
  usedCells.add(best.cell);
  pass0Raw.push(best);
}

// Pass 1: Closest land R5 cell to each remaining Res 4 parent not already represented in Pass 0
for (const [r4, children] of byR4.entries()) {
  if (children.some((c) => usedCells.has(c.cell))) continue;
  const [pLat, pLng] = h3.cellToLatLng(r4);
  let best = children[0];
  let bestDist = Infinity;
  for (const child of children) {
    const d = distSqDeg(pLat, pLng, child.lat, child.lng);
    if (d < bestDist) {
      bestDist = d;
      best = child;
    }
  }
  usedCells.add(best.cell);
  pass1Raw.push(best);
}

// Pass 2: Remaining CONUS R5 cells + Alaska land R5 cells
for (const entry of landR5) {
  if (!usedCells.has(entry.cell)) {
    usedCells.add(entry.cell);
    pass2Raw.push(entry);
  }
}

const alaskaR5Cells = loadAlaskaLandCells(COUNTIES_TOPO_PATH);
let alaskaAdded = 0;
for (const cell of alaskaR5Cells) {
  if (usedCells.has(cell)) continue;
  usedCells.add(cell);
  const [lat, lng] = h3.cellToLatLng(cell);
  pass2Raw.push({ cell, lat, lng });
  alaskaAdded++;
}

const pass0 = distributeCrossCountry(pass0Raw);
const pass1 = distributeCrossCountry(pass1Raw);
const pass2 = distributeCrossCountry(pass2Raw);

const b64Pass0 = encodeCoordsBase64(pass0);
const b64Pass1 = encodeCoordsBase64(pass1);
const b64Pass2 = encodeCoordsBase64(pass2);

const tsSource = `/**
 * Auto-generated by scripts/generate_conus_grid.mjs — do not edit manually.
 * Hierarchical Uber H3 Resolution 5 land lattice across CONUS + Alaska:
 * - Pass 0 (${pass0.length} points): 1 representative point per CONUS H3 Res 3 hex
 * - Pass 1 (${pass1.length} points): remaining CONUS H3 Res 4 hex centers
 * - Pass 2 (${pass2.length} points): remaining CONUS H3 Res 5 hex centers + ${alaskaAdded} Alaska Res 5 land cells
 * Total: ${pass0.length + pass1.length + pass2.length} US land cells.
 *
 * Packed as 5 bytes/point (19-bit lat offset + 21-bit lng offset at 1e-4 deg precision)
 * to keep Cloudflare Worker CPU (< 2 ms) and bundle size within Free Plan limits.
 */

export const CONUS_GRID_PASS_COUNTS = [${pass0.length}, ${pass1.length}, ${pass2.length}] as const;

const CONUS_GRID_PASSES_B64 = [
  '${b64Pass0}',
  '${b64Pass1}',
  '${b64Pass2}'
] as const;

const decodedBinaryCache: (string | null)[] = [null, null, null];
const decodedPassCache: (Float64Array | null)[] = [null, null, null];

/**
 * Lazily returns the packed 5-bytes/point binary string for a CONUS pass.
 */
export function getConusPassBinary(passIndex: 0 | 1 | 2): string {
  let bin = decodedBinaryCache[passIndex];
  if (!bin) {
    bin = atob(CONUS_GRID_PASSES_B64[passIndex]);
    decodedBinaryCache[passIndex] = bin;
  }
  return bin;
}

/**
 * Decodes a single coordinate pair from a CONUS pass binary string at 1e-4 deg precision.
 */
export function readConusPassCoord(bin: string, index: number): [number, number] {
  const o = index * 5;
  const b0 = bin.charCodeAt(o);
  const b1 = bin.charCodeAt(o + 1);
  const b2 = bin.charCodeAt(o + 2);
  const b3 = bin.charCodeAt(o + 3);
  const b4 = bin.charCodeAt(o + 4);

  const latU = b0 | (b1 << 8) | ((b2 & 0x07) << 16);
  const lngU = (b2 >> 3) | (b3 << 5) | (b4 << 13);
  const rawLng = (lngU - 1880000) / 10000;

  return [(latU + 200000) / 10000, rawLng < -180 ? rawLng + 360 : rawLng];
}

/**
 * Lazily decodes an entire hierarchical CONUS pass into packed [lat0, lng0, lat1, lng1, ...] Float64 pairs.
 */
export function getConusPassCoords(passIndex: 0 | 1 | 2): Float64Array {
  const cached = decodedPassCache[passIndex];
  if (cached) return cached;

  const bin = getConusPassBinary(passIndex);
  const count = Math.floor(bin.length / 5);
  const coords = new Float64Array(count * 2);

  for (let i = 0; i < count; i++) {
    const [lat, lng] = readConusPassCoord(bin, i);
    coords[i * 2] = lat;
    coords[i * 2 + 1] = lng;
  }

  decodedPassCache[passIndex] = coords;
  return coords;
}
`;

fs.writeFileSync(OUTPUT_PATH, tsSource, 'utf8');
console.log(JSON.stringify({
  totalConusR5: landR5.length,
  pass0Count: pass0.length,
  pass1Count: pass1.length,
  pass2Count: pass2.length,
  maineCount: landR5.filter((x) => x.lng > -69.5 && x.lat > 43.5).length,
  fileBytes: Buffer.byteLength(tsSource, 'utf8'),
  outputPath: OUTPUT_PATH
}, null, 2));

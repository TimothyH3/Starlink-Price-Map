CREATE TABLE IF NOT EXISTS edge_points (
  h3_r5 TEXT PRIMARY KEY,
  r2 TEXT NOT NULL,
  r3 TEXT NOT NULL,
  r4 TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  base_fee REAL NOT NULL DEFAULT 120,
  adj REAL NOT NULL DEFAULT 0,
  total_fee REAL NOT NULL DEFAULT 120,
  surcharge INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'standard',
  adj_desc TEXT DEFAULT 'Service Price Adjustment',
  location_name TEXT,
  sampled_at TEXT NOT NULL,
  last_checked TEXT NOT NULL,
  sample_type TEXT DEFAULT 'cron_worker'
);

CREATE INDEX IF NOT EXISTS idx_edge_points_r2 ON edge_points(r2);
CREATE INDEX IF NOT EXISTS idx_edge_points_r4 ON edge_points(r4);
CREATE INDEX IF NOT EXISTS idx_edge_points_sampled_at ON edge_points(sampled_at);

CREATE TABLE IF NOT EXISTS chunk_cache (
  cache_key TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  dirty INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS macro_geometry (
  h3_idx TEXT PRIMARY KEY,
  res INTEGER NOT NULL,
  boundary TEXT NOT NULL
);

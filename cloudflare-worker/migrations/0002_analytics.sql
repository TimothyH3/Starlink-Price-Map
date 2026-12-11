CREATE TABLE IF NOT EXISTS analytics_daily_counts (
  day TEXT NOT NULL,
  site TEXT NOT NULL,
  event TEXT NOT NULL,
  metric TEXT NOT NULL DEFAULT '',
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, site, event, metric)
);

CREATE INDEX IF NOT EXISTS idx_analytics_daily_day ON analytics_daily_counts(day DESC);

CREATE TABLE IF NOT EXISTS analytics_daily_visitors (
  day TEXT NOT NULL,
  site TEXT NOT NULL,
  visitor_hash TEXT NOT NULL,
  PRIMARY KEY (day, site, visitor_hash)
);

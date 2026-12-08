-- Global seasonal campaign flags managed from the CuraFit Dashboard (e.g., global Ramadan opt-in season)
CREATE TABLE IF NOT EXISTS seasonal_campaigns (
  key TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  season_id TEXT,
  start_date TEXT,
  end_date TEXT,
  default_iftar_time TEXT NOT NULL DEFAULT '18:05',
  default_suhoor_cutoff_time TEXT NOT NULL DEFAULT '04:20',
  updated_at TEXT NOT NULL,
  updated_by TEXT
);
--> statement-breakpoint
INSERT OR IGNORE INTO seasonal_campaigns (
  key,
  enabled,
  season_id,
  start_date,
  end_date,
  default_iftar_time,
  default_suhoor_cutoff_time,
  updated_at,
  updated_by
) VALUES (
  'ramadan_season',
  0,
  NULL,
  NULL,
  NULL,
  '18:05',
  '04:20',
  '2026-12-08T00:00:00.000Z',
  'system_seed'
);

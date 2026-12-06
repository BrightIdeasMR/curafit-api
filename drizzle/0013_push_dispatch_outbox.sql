-- BRI-16: Durable Push Notification Outbox & Queue Dispatch Ledger
-- Guarantees idempotent (user_id, trigger_type, logical_date) deduplication,
-- bounded exponential-backoff retries, dead-letter observability, and seamless
-- dual-mode operation across Cloudflare Free (D1 outbox drain) and Workers Paid (Cloudflare Queues).

CREATE TABLE IF NOT EXISTS push_dispatch_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  trigger_type TEXT NOT NULL,
  logical_date TEXT NOT NULL,
  locale TEXT NOT NULL DEFAULT 'en',
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_push_dispatch_outbox_due
  ON push_dispatch_outbox (status, next_attempt_at);

CREATE INDEX IF NOT EXISTS idx_push_dispatch_outbox_user
  ON push_dispatch_outbox (user_id, created_at);

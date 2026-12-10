-- Phase 2: D1 TTL Pruning Support & Hot-Path Performance Indexes
ALTER TABLE coaching_requests ADD COLUMN created_at TEXT;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_coaching_requests_created ON coaching_requests(created_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sync_outbox_at ON coaching_sync_outbox(at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_changes_at ON coaching_changes(at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_push_outbox_status_updated ON push_dispatch_outbox(status, updated_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_webhook_events_received ON store_webhook_events(received_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_usage_quotas_user_window ON coaching_usage_quotas(user_id, window_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_usage_quotas_updated ON coaching_usage_quotas(updated_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_auth_sessions_ttl ON coaching_auth_sessions(expires_at, revoked_at);

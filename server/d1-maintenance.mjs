// Bounded Cron-Triggered D1 TTL Pruning (Phase 2 Cost & Storage Hardening)
import { logEvent } from './logger.mjs';

const DAY_MS = 86400000;

/**
 * Runs bounded-batch TTL cleanup across append-only operational tables while strictly preserving
 * lifetime quotas, active trial windows, and account-closure/claim security tombstones.
 * @param {{ DB?: any }} env
 * @param {number} [nowMs]
 * @param {{ batchLimit?: number }} [opts]
 * @returns {Promise<{ ok: boolean, skipped?: boolean, deleted: Record<string, number> }>}
 */
export async function runD1TtlPruning(env, nowMs = Date.now(), { batchLimit = 500 } = {}) {
  const db = env?.DB;
  if (!db) return { ok: true, skipped: true, deleted: {} };
  const limit = Math.max(1, Math.min(2000, Number(batchLimit) || 500));
  const isoAgo = days => new Date(nowMs - days * DAY_MS).toISOString();

  const cut7d = isoAgo(7);
  const cut14d = isoAgo(14);
  const cut30d = isoAgo(30);
  const cut45d = isoAgo(45);
  const cut90d = isoAgo(90);

  /** @type {Array<{ key: string, sql: string, binds: Array<string | number> }>} */
  const jobs = [
    {
      key: 'coaching_requests',
      sql: `DELETE FROM coaching_requests WHERE rowid IN (SELECT rowid FROM coaching_requests WHERE created_at IS NOT NULL AND created_at < ? LIMIT ?)`,
      binds: [cut30d, limit]
    },
    {
      key: 'coaching_sync_outbox',
      sql: `DELETE FROM coaching_sync_outbox WHERE rowid IN (SELECT rowid FROM coaching_sync_outbox WHERE at < ? LIMIT ?)`,
      binds: [cut30d, limit]
    },
    {
      key: 'coaching_changes',
      sql: `DELETE FROM coaching_changes WHERE rowid IN (SELECT rowid FROM coaching_changes WHERE at < ? LIMIT ?)`,
      binds: [cut90d, limit]
    },
    {
      key: 'push_dispatch_outbox',
      sql: `DELETE FROM push_dispatch_outbox WHERE id IN (SELECT id FROM push_dispatch_outbox WHERE status IN ('sent', 'dead_letter') AND updated_at < ? LIMIT ?)`,
      binds: [cut14d, limit]
    },
    {
      key: 'store_webhook_events',
      sql: `DELETE FROM store_webhook_events WHERE rowid IN (SELECT rowid FROM store_webhook_events WHERE received_at < ? LIMIT ?)`,
      binds: [cut90d, limit]
    },
    {
      key: 'coaching_refresh_tokens',
      sql: `DELETE FROM coaching_refresh_tokens WHERE token_hash IN (SELECT token_hash FROM coaching_refresh_tokens WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR (rotated_at IS NOT NULL AND rotated_at < ?) OR expires_at < ? LIMIT ?)`,
      binds: [cut7d, cut7d, cut7d, limit]
    },
    {
      key: 'coaching_auth_sessions',
      // CRITICAL: Never prune '__deleted__', '__claimed__', or '__all__' security tombstones/watermarks.
      sql: `DELETE FROM coaching_auth_sessions WHERE rowid IN (SELECT rowid FROM coaching_auth_sessions WHERE session_id NOT IN ('__deleted__', '__claimed__', '__all__') AND ((expires_at IS NOT NULL AND expires_at < ?) OR (revoked_at IS NOT NULL AND revoked_at < ?)) LIMIT ?)`,
      binds: [cut7d, cut7d, limit]
    },
    {
      key: 'coaching_usage_quotas',
      // CRITICAL: Never prune lifetime starter quotas or active trial windows.
      sql: `DELETE FROM coaching_usage_quotas WHERE rowid IN (SELECT rowid FROM coaching_usage_quotas WHERE window_key != 'lifetime' AND window_key NOT LIKE 'trial:%' AND updated_at < ? LIMIT ?)`,
      binds: [cut45d, limit]
    }
  ];

  /** @type {Record<string, number>} */
  const deleted = {};
  for (const job of jobs) {
    try {
      const res = await db.prepare(job.sql).bind(...job.binds).run();
      deleted[job.key] = Number(res?.meta?.changes || 0);
    } catch (err) {
      const msg = String(err?.message || err || '');
      if (!/no such (table|column)/i.test(msg)) {
        logEvent('d1_ttl_pruning_job_error', { table: job.key, message: msg }, 'warn');
      }
      deleted[job.key] = 0;
    }
  }

  logEvent('d1_ttl_pruning_completed', { deleted, batchLimit: limit });
  return { ok: true, deleted };
}

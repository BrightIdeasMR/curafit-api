import test from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { migrateLocal } from '../scripts/local-migrations.mjs';
import cloudflareEntry from '../server/cloudflare-entry.mjs';
import {
  PUSH_OUTBOX_MAX_ATTEMPTS,
  buildPushDedupeKey,
  computePushRetryBackoffMs,
  enqueuePushNotification,
  drainPushOutbox,
  handlePushQueueBatch,
  runScheduledNotifications,
  formatPushNotification,
  registerPushToken
} from '../server/push.mjs';

async function withLocalD1(fn) {
  const mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } };',
    compatibilityDate: '2025-10-11',
    d1Databases: ['DB']
  });
  try {
    const db = await mf.getD1Database('DB');
    await migrateLocal(db);
    return await fn(db);
  } finally {
    await mf.dispose();
  }
}

test('BRI-16: push_dispatch_outbox migration enforces idempotent (userId, triggerType, logicalDate) deduplication', async () => {
  await withLocalD1(async (db) => {
    await registerPushToken(db, 'user_dedupe_1', {
      deviceId: 'dev-android-1',
      platform: 'android',
      token: 'fcm_token_valid_1234567890',
      locale: 'ar',
      timezone: 'Africa/Cairo'
    });

    const deliveredCalls = [];
    const env = {
      DB: db,
      _pushSender: async (row, trigger) => {
        deliveredCalls.push({ userId: row.user_id, trigger, locale: row.locale });
        return { delivered: true, pruneToken: false };
      }
    };

    const nowMs = Date.parse('2026-12-06T07:00:00Z'); // 09:00 Africa/Cairo
    const first = await enqueuePushNotification(env, {
      userId: 'user_dedupe_1',
      trigger: 'daily_checkin_reminder',
      logicalDate: '2026-12-06',
      locale: 'ar',
      userName: 'ربيع الخولي',
      dedupe: ['push_notice_daily_checkin', '2026-12-06']
    }, nowMs);
    assert.equal(first.enqueued, true);
    assert.equal(first.duplicate, false);
    assert.equal(first.dedupeKey, buildPushDedupeKey('user_dedupe_1', 'daily_checkin_reminder', '2026-12-06'));

    const duplicate = await enqueuePushNotification(env, {
      userId: 'user_dedupe_1',
      trigger: 'daily_checkin_reminder',
      logicalDate: '2026-12-06',
      locale: 'ar',
      userName: 'ربيع الخولي'
    }, nowMs + 5000);
    assert.equal(duplicate.enqueued, false);
    assert.equal(duplicate.duplicate, true);

    const drained = await drainPushOutbox(env, { nowMs: nowMs + 6000 });
    assert.equal(drained.claimed, 1);
    assert.equal(drained.sent, 1);
    assert.equal(drained.delivered, 1);
    assert.equal(deliveredCalls.length, 1);

    const row = await db.prepare('SELECT status, attempts FROM push_dispatch_outbox WHERE dedupe_key = ?')
      .bind(first.dedupeKey).first();
    assert.equal(row.status, 'sent');
    assert.equal(row.attempts, 1);
  });
});

test('BRI-16: exponential backoff retries transient failures and dead-letters after 5 attempts', async () => {
  await withLocalD1(async (db) => {
    await registerPushToken(db, 'user_retry_1', {
      deviceId: 'dev-ios-1',
      platform: 'ios',
      token: 'apns_token_valid_1234567890',
      locale: 'en',
      timezone: 'Africa/Cairo'
    });

    const env = {
      DB: db,
      _pushSender: async () => ({ delivered: false, pruneToken: false, error: 'fcm_503_unavailable' })
    };

    let t = Date.parse('2026-12-06T10:00:00Z');
    const enq = await enqueuePushNotification(env, {
      userId: 'user_retry_1',
      trigger: 'hydration_reminder',
      logicalDate: '2026-12-06',
      locale: 'en',
      userName: 'Rabee'
    }, t);
    assert.equal(enq.enqueued, true);

    for (let attempt = 1; attempt <= PUSH_OUTBOX_MAX_ATTEMPTS; attempt++) {
      const drained = await drainPushOutbox(env, { nowMs: t });
      assert.equal(drained.claimed, 1, `Attempt ${attempt} must claim the due outbox row`);
      const row = await db.prepare('SELECT status, attempts, next_attempt_at, last_error FROM push_dispatch_outbox WHERE id = ?')
        .bind(enq.outboxId).first();
      assert.equal(row.attempts, attempt);
      assert.equal(row.last_error, 'fcm_503_unavailable');

      if (attempt < PUSH_OUTBOX_MAX_ATTEMPTS) {
        assert.equal(drained.retried, 1);
        assert.equal(row.status, 'queued');
        const expectedDelay = computePushRetryBackoffMs(attempt);
        assert.equal(row.next_attempt_at, t + expectedDelay);
        // Draining before next_attempt_at must NOT re-claim prematurely
        const earlyDrain = await drainPushOutbox(env, { nowMs: t + expectedDelay - 1000 });
        assert.equal(earlyDrain.claimed, 0);
        t = row.next_attempt_at;
      } else {
        assert.equal(drained.deadLettered, 1);
        assert.equal(row.status, 'dead_letter');
      }
    }
  });
});

test('BRI-16: Cloudflare Queue consumer acks delivered/duplicate jobs, prunes 410 tokens, and retries transient errors', async () => {
  await withLocalD1(async (db) => {
    assert.equal(typeof cloudflareEntry.queue, 'function', 'cloudflare-entry.mjs must export queue()');

    await registerPushToken(db, 'user_q_ok', {
      deviceId: 'dev-q-1',
      platform: 'android',
      token: 'fcm_token_queue_ok_123456',
      locale: 'ar',
      timezone: 'Africa/Cairo'
    });
    await registerPushToken(db, 'user_q_prune', {
      deviceId: 'dev-q-stale',
      platform: 'android',
      token: 'fcm_token_queue_stale_123456',
      locale: 'en',
      timezone: 'Africa/Cairo'
    });
    await registerPushToken(db, 'user_q_fail', {
      deviceId: 'dev-q-fail',
      platform: 'ios',
      token: 'apns_token_queue_fail_123456',
      locale: 'en',
      timezone: 'Africa/Cairo'
    });

    const published = [];
    const env = {
      DB: db,
      PUSH_QUEUE: {
        async send(msg) {
          published.push(msg);
        }
      },
      _pushSender: async (row) => {
        if (row.user_id === 'user_q_ok') return { delivered: true, pruneToken: false };
        if (row.user_id === 'user_q_prune') return { delivered: false, pruneToken: true };
        return { delivered: false, pruneToken: false, error: 'transient_timeout' };
      }
    };

    const nowMs = Date.parse('2026-12-06T12:00:00Z');
    await enqueuePushNotification(env, { userId: 'user_q_ok', trigger: 'daily_checkin_reminder', logicalDate: '2026-12-06', locale: 'ar', userName: 'أحمد' }, nowMs);
    await enqueuePushNotification(env, { userId: 'user_q_prune', trigger: 'hydration_reminder', logicalDate: '2026-12-06', locale: 'en', userName: 'Omar' }, nowMs);
    await enqueuePushNotification(env, { userId: 'user_q_fail', trigger: 'pre_workout_reminder', logicalDate: '2026-12-06', locale: 'en', userName: 'Sara' }, nowMs);
    assert.equal(published.length, 3);

    const ackedIds = [];
    const retriedIds = [];
    const batch = {
      messages: published.map((body) => ({
        body,
        ack: () => ackedIds.push(body.userId),
        retry: (opts) => retriedIds.push({ userId: body.userId, delaySeconds: opts?.delaySeconds })
      }))
    };

    const result = await handlePushQueueBatch(batch, env, nowMs + 1000);
    assert.equal(result.processed, 3);
    assert.equal(result.delivered, 1);
    assert.equal(result.pruned, 1);
    assert.equal(result.acked, 2);
    assert.equal(result.retried, 1);
    assert.deepEqual(ackedIds.sort(), ['user_q_ok', 'user_q_prune']);
    assert.equal(retriedIds[0].userId, 'user_q_fail');
    assert.ok(retriedIds[0].delaySeconds >= 30);

    // Unregistered token must have been pruned from coaching_push_tokens
    const staleRow = await db.prepare('SELECT * FROM coaching_push_tokens WHERE user_id = ?').bind('user_q_prune').first();
    assert.equal(staleRow, null);

    // Re-delivering an already-sent queue message must ack idempotently with zero duplicate sends
    let duplicateAcked = false;
    await handlePushQueueBatch({
      messages: [{ body: published[0], ack: () => { duplicateAcked = true; }, retry: () => { throw new Error('Should not retry'); } }]
    }, env, nowMs + 5000);
    assert.equal(duplicateAcked, true);
  });
});

test('BRI-16: runScheduledNotifications respects Ramadan Suhoor quiet-hours exemption and daylight fasting suppression via D1 outbox', async () => {
  await withLocalD1(async (db) => {
    const accountBody = JSON.stringify({
      profile: { name: 'ربيع الخولي', locale: 'ar', timezone: 'Africa/Cairo' },
      ramadanMode: { enabled: true, startDate: '2026-12-01', endDate: '2026-12-30', suhoorCutoffTime: '04:20', iftarTime: '18:05' },
      notificationPreferences: {
        channels: ['in_app', 'push'],
        channelsConfigured: true,
        quietHoursStart: '22:00',
        quietHoursEnd: '08:00',
        ramadanSuhoorReminder: true,
        exemptSuhoorFromQuietHours: true,
        mealReminders: true,
        waterReminder: true
      }
    });
    await db.prepare('INSERT INTO coaching_accounts (user_id, revision, body) VALUES (?, ?, ?)').bind('user_ramadan_1', 1, accountBody).run();
    await registerPushToken(db, 'user_ramadan_1', {
      deviceId: 'dev-ramadan-1',
      platform: 'android',
      token: 'fcm_token_ramadan_1234567890',
      locale: 'ar',
      timezone: 'Africa/Cairo'
    });

    const sentTriggers = [];
    const env = {
      DB: db,
      _pushSender: async (row, trigger) => {
        sentTriggers.push(trigger);
        return { delivered: true, pruneToken: false };
      }
    };

    // 03:15 Africa/Cairo (UTC+2 -> 01:15Z): inside Quiet Hours, Suhoor exempt -> must send ramadan_suhoor_reminder
    const suhoorRes = await runScheduledNotifications(env, Date.parse('2026-12-06T01:15:00Z'));
    assert.equal(suhoorRes.mode, 'd1_outbox');
    assert.equal(suhoorRes.delivered, 1);
    assert.deepEqual(sentTriggers, ['ramadan_suhoor_reminder']);

    // 15:00 Africa/Cairo (UTC+2 -> 13:00Z): Ramadan daylight -> hydration_reminder strictly suppressed!
    const daylightRes = await runScheduledNotifications(env, Date.parse('2026-12-06T13:00:00Z'));
    assert.equal(daylightRes.delivered, 0);
    assert.deepEqual(sentTriggers, ['ramadan_suhoor_reminder']);
  });
});

test('BRI-16: all localized AR & EN push templates avoid forbidden AI wording and personalize first name', () => {
  const forbidden = /\b(ai[- ]powered|artificial intelligence|automated algorithm|chatbot)\b|ذكاء اصطناعي|خوارزمية|محرك ذكي/i;
  const triggers = [
    'daily_checkin_reminder',
    'pre_workout_reminder',
    'meal_reminder',
    'hydration_reminder',
    'coaching_case_review',
    'weekly_checkin_due',
    'plan_renewal_due',
    'trial_ending_day5',
    'ramadan_suhoor_reminder',
    'streak_saver_evening',
    'friend_challenge_cheer',
    'proactive_pr_celebration',
    'proactive_sleep_recovery',
    'proactive_protein_swaps',
    'proactive_lifecycle_adjusted',
    'cycle_wellness_reminder'
  ];
  for (const trigger of triggers) {
    for (const locale of ['ar', 'en']) {
      const msg = formatPushNotification(trigger, { locale, userName: locale === 'ar' ? 'ربيع الخولي' : 'Rabee Elkholey' });
      assert.ok(msg.title.length > 0 && msg.body.length > 0, `Empty copy for ${trigger}/${locale}`);
      assert.equal(forbidden.test(`${msg.title} ${msg.body}`), false, `Forbidden AI copy in ${trigger}/${locale}: ${msg.body}`);
      assert.ok(msg.body.includes(locale === 'ar' ? 'ربيع' : 'Rabee'), `Missing first-name personalization for ${trigger}/${locale}`);
    }
  }
});

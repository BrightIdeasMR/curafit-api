import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { Miniflare } from 'miniflare';
import { migrateLocal } from '../scripts/local-migrations.mjs';
import cloudflareEntry from '../server/cloudflare-entry.mjs';
import { resolveEntitlements, incrementQuotaUsage } from '../server/subscriptions.mjs';
import { syncAndEvaluateBadges } from '../server/badges.mjs';
import { runScheduledNotifications } from '../server/push.mjs';
import { runD1TtlPruning } from '../server/d1-maintenance.mjs';
import { searchFoodCatalog } from '../server/food-catalog.mjs';
import { generate, empty } from '../server/coaching.mjs';

const ROOT = resolve('.');

function wrapD1Counter(rawDb) {
  const stats = {
    statementsExecuted: 0,
    batchCalls: 0,
    quotaWrites: 0,
    sqls: []
  };
  const wrapStmt = (stmt, sql) => ({
    bind(...args) {
      return wrapStmt(stmt.bind(...args), sql);
    },
    async first(...args) {
      stats.statementsExecuted++;
      stats.sqls.push(sql);
      return stmt.first(...args);
    },
    async all(...args) {
      stats.statementsExecuted++;
      stats.sqls.push(sql);
      return stmt.all(...args);
    },
    async run(...args) {
      stats.statementsExecuted++;
      stats.sqls.push(sql);
      if (/coaching_usage_quotas/i.test(sql) && /\b(INSERT|UPDATE|DELETE)\b/i.test(sql)) stats.quotaWrites++;
      return stmt.run(...args);
    },
    _raw: stmt,
    _sql: sql
  });

  const dbProxy = {
    prepare(sql) {
      return wrapStmt(rawDb.prepare(sql), sql);
    },
    async batch(stmts) {
      stats.batchCalls++;
      for (const s of stmts) {
        stats.statementsExecuted++;
        if (s._sql) {
          stats.sqls.push(s._sql);
          if (/coaching_usage_quotas/i.test(s._sql) && /\b(INSERT|UPDATE|DELETE)\b/i.test(s._sql)) stats.quotaWrites++;
        }
      }
      return rawDb.batch(stmts.map(s => s._raw || s));
    },
    async exec(sql) {
      return rawDb.exec(sql);
    }
  };

  return { dbProxy, stats, reset: () => { stats.statementsExecuted = 0; stats.batchCalls = 0; stats.quotaWrites = 0; stats.sqls = []; } };
}

function b64url(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

test('Phase 2 D1 Read Reductions, Caching, PUSH_QUEUE, TTL Pruning, FTS5 & RAM Budgets', async t => {
  const mf = new Miniflare({
    modules: true,
    scriptPath: 'dist/server/index.js',
    compatibilityDate: '2025-10-11',
    compatibilityFlags: ['nodejs_als'],
    d1Databases: ['DB'],
    kvNamespaces: ['CACHE_KV'],
    bindings: {
      AUTH_JWT_SECRET: 'd1-ram-budget-test-secret-256-bits',
      AUTH_ISSUER: 'https://auth.curafit.local',
      AUTH_AUDIENCE: 'curafit-kmm',
      OAUTH_GOOGLE_CLIENT_IDS: 'curafit-android-client-id',
      ENABLE_ISOLATE_CACHE: 'true',
      ENFORCE_PRO_ENTITLEMENTS: 'true'
    }
  });

  try {
    const rawDb = await mf.getD1Database('DB');
    const cacheKv = await mf.getKVNamespace('CACHE_KV');
    await migrateLocal(rawDb);

    // Seed Google JWKS for onboarding test user
    const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
    const pubJwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
    pubJwk.kid = 'budget-k1'; pubJwk.use = 'sig'; pubJwk.alg = 'RS256';
    const nowSec = Math.floor(Date.now() / 1000);
    const idToken = await (async () => {
      const h = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'budget-k1' }));
      const b = b64url(JSON.stringify({ iss: 'https://accounts.google.com', aud: 'curafit-android-client-id', sub: 'budget-sub-1', email: 'budget@curafit.app', email_verified: true, name: 'Budget User', iat: nowSec, exp: nowSec + 3600 }));
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(`${h}.${b}`));
      return `${h}.${b}.${b64url(sig)}`;
    })();

    const { dbProxy, stats, reset } = wrapD1Counter(rawDb);
    const env = {
      DB: dbProxy,
      CACHE_KV: cacheKv,
      AUTH_JWT_SECRET: 'd1-ram-budget-test-secret-256-bits',
      AUTH_ISSUER: 'https://auth.curafit.local',
      AUTH_AUDIENCE: 'curafit-kmm',
      OAUTH_GOOGLE_CLIENT_IDS: 'curafit-android-client-id',
      OAUTH_GOOGLE_JWKS_JSON: JSON.stringify({ keys: [pubJwk] }),
      ENABLE_ISOLATE_CACHE: 'true',
      ENFORCE_PRO_ENTITLEMENTS: 'true'
    };

    const call = (path, opts = {}) => cloudflareEntry.fetch(new Request(`https://curafit-api.bright-ideas.workers.dev${path}`, opts), env, { waitUntil() {} });

    const reg = (await (await call('/v1/auth/oauth/google', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken, deviceId: 'budget-dev-1' }) })).json()).data;
    const hdr = { Authorization: `Bearer ${reg.accessToken}`, 'Content-Type': 'application/json' };
    const genRes = await call('/v1/commands', {
      method: 'POST',
      headers: { ...hdr, 'Idempotency-Key': 'budget-gen-1' },
      body: JSON.stringify({
        revision: 0,
        action: 'generate',
        payload: { name: 'Budget User', age: 30, sex: 'male', weight: 80, height: 178, goal: 'lose', targetWeight: 74, region: 'egypt', serviceTrack: 'nutrition_and_workouts', selectedWorkoutDays: [1, 3, 5], healthConfirmed: true }
      })
    });
    assert.equal(genRes.status, 200);

    await t.test('1. /v1/dashboard payload & 304 fast-paths for /v1/dashboard and /v1/state execute <= 3 D1 queries', async () => {
      const dashCold = await call('/v1/dashboard', { headers: hdr });
      assert.equal(dashCold.status, 200);
      const dashEtag = dashCold.headers.get('ETag');
      assert.ok(dashEtag);
      const dashBody = (await dashCold.json()).data;
      assert.equal(dashBody.viewKind, 'dashboard');
      assert.ok(dashBody.todaySummary);
      assert.ok(dashBody.progressSummary);
      assert.ok(dashBody.waterTarget);
      assert.ok(dashBody.brief && Array.isArray(dashBody.brief.notes));
      assert.ok(dashBody.entitlements);

      reset();
      const dash304 = await call('/v1/dashboard', { headers: { ...hdr, 'If-None-Match': dashEtag } });
      assert.equal(dash304.status, 304);
      assert.ok(stats.statementsExecuted <= 3, `Expected /v1/dashboard 304 <= 3 D1 queries, got ${stats.statementsExecuted}: ${stats.sqls.join(' | ')}`);

      const stateCold = await call('/v1/state', { headers: hdr });
      assert.equal(stateCold.status, 200);
      const stateEtag = stateCold.headers.get('ETag');
      assert.ok(stateEtag);

      reset();
      const state304 = await call('/v1/state', { headers: { ...hdr, 'If-None-Match': stateEtag } });
      assert.equal(state304.status, 304);
      assert.ok(stats.statementsExecuted <= 3, `Expected /v1/state 304 <= 3 D1 queries, got ${stats.statementsExecuted}`);
    });

    await t.test('2. /v1/sync/changes uses <= 4 D1 queries & /v1/foods/barcode makes 0 quota writes', async () => {
      reset();
      const syncRes = await call('/v1/sync/changes?after=0', { headers: hdr });
      assert.equal(syncRes.status, 200);
      assert.ok(stats.statementsExecuted <= 4, `Expected /v1/sync/changes <= 4 D1 queries, got ${stats.statementsExecuted}`);

      reset();
      const bcRes = await call('/v1/foods/barcode/6221073008043', { headers: hdr });
      assert.equal(bcRes.status, 200);
      assert.equal(stats.quotaWrites, 0, 'Barcode scan must execute 0 D1 quota writes under Free Forever');
    });

    await t.test('3. resolveEntitlements batching, isolate cache (0 D1 reads) & invalidation', async () => {
      const isoWrapper = wrapD1Counter(rawDb);
      await rawDb.prepare("INSERT OR REPLACE INTO coaching_subscriptions(user_id,provider,external_tx_id,product_id,status,trial_used,auto_renew_enabled,expires_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .bind('ent-cache-u1', 'apple', 'ent-tx-1', 'curafit_pro.monthly', 'active', 1, 1, '2028-01-01T00:00:00Z', '2026-12-01T00:00:00Z').run();

      const ent1 = await resolveEntitlements(isoWrapper.dbProxy, null, 'ent-cache-u1', '2026-12-10', { CACHE_KV: cacheKv, ENABLE_ISOLATE_CACHE: 'true' });
      assert.equal(ent1.tier, 'pro');
      assert.equal(isoWrapper.stats.batchCalls, 1, 'Cold resolveEntitlements must execute 1 D1 batch');

      isoWrapper.reset();
      const ent2 = await resolveEntitlements(isoWrapper.dbProxy, null, 'ent-cache-u1', '2026-12-10', { CACHE_KV: cacheKv, ENABLE_ISOLATE_CACHE: 'true' });
      assert.equal(ent2.tier, 'pro');
      assert.equal(isoWrapper.stats.statementsExecuted, 0, 'Warm isolate cache must hit 0 D1 queries');

      await incrementQuotaUsage(isoWrapper.dbProxy, 'ent-cache-u1', 'meal_capture', '2026-12-10', { CACHE_KV: cacheKv, ENABLE_ISOLATE_CACHE: 'true' });
      isoWrapper.reset();
      await resolveEntitlements(isoWrapper.dbProxy, null, 'ent-cache-u1', '2026-12-10', { CACHE_KV: cacheKv, ENABLE_ISOLATE_CACHE: 'true' });
      assert.ok(isoWrapper.stats.batchCalls >= 1, 'Write must invalidate isolate entitlement cache');
    });

    await t.test('4. syncAndEvaluateBadges read phase uses 1 batched D1 round-trip', async () => {
      const badgeWrap = wrapD1Counter(rawDb);
      const cleanState = generate(empty(), { name: 'Badge User', age: 29, sex: 'male', weight: 78, height: 175, goal: 'maintain', serviceTrack: 'nutrition_only', healthConfirmed: true }, 'badge-seed');
      await syncAndEvaluateBadges(badgeWrap.dbProxy, cleanState, 'badge-user-1', Date.now(), { readOnly: true });
      assert.equal(badgeWrap.stats.batchCalls, 1, 'syncAndEvaluateBadges read phase must execute 1 D1 batch');
    });

    await t.test('5. runScheduledNotifications dispatches due push_dispatch_outbox rows to PUSH_QUEUE.sendBatch', async () => {
      const nowMs = Date.now();
      await rawDb.prepare(
        "INSERT OR REPLACE INTO push_dispatch_outbox(id,dedupe_key,user_id,trigger_type,logical_date,locale,payload_json,status,attempts,max_attempts,next_attempt_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)"
      ).bind('out-due-1', 'dedupe-out-1', reg.user.userId, 'daily_checkin', '2026-12-10', 'en', JSON.stringify({ title: 'CuraFit', body: 'Check-in ready' }), 'queued', 0, 5, nowMs - 1000, new Date(nowMs).toISOString(), new Date(nowMs).toISOString()).run();

      const sentBatches = [];
      const mockQueue = {
        async send() {},
        async sendBatch(msgs) { sentBatches.push(msgs); }
      };
      const cronRes = await runScheduledNotifications({ DB: rawDb, PUSH_QUEUE: mockQueue }, nowMs);
      assert.ok(sentBatches.length >= 1, `Expected PUSH_QUEUE.sendBatch to be invoked for due outbox rows, got ${JSON.stringify(cronRes)}`);
      assert.ok(sentBatches.flat().some(m => m.body?.outboxId === 'out-due-1'));
    });

    await t.test('6. runD1TtlPruning removes expired rows while preserving lifetime quotas and security tombstones', async () => {
      const nowMs = Date.parse('2026-12-10T12:00:00Z');
      const old90d = '2026-08-01T00:00:00.000Z';
      await rawDb.prepare("INSERT OR REPLACE INTO coaching_requests(user_id,request_key,digest,response,created_at) VALUES('ttl-u','k-old','d','{}',?)").bind(old90d).run();
      await rawDb.prepare("INSERT OR REPLACE INTO coaching_auth_sessions(user_id,session_id,created_at,expires_at) VALUES('ttl-u','expired-s1',?,?)").bind(old90d, old90d).run();
      await rawDb.prepare("INSERT OR REPLACE INTO coaching_auth_sessions(user_id,session_id,created_at,expires_at) VALUES('ttl-u','__deleted__',?,?)").bind(old90d, old90d).run();
      await rawDb.prepare("INSERT OR REPLACE INTO coaching_usage_quotas(user_id,quota_key,window_key,used_count,updated_at) VALUES('ttl-u','meal_swap','2026-08-01',2,?)").bind(old90d).run();
      await rawDb.prepare("INSERT OR REPLACE INTO coaching_usage_quotas(user_id,quota_key,window_key,used_count,updated_at) VALUES('ttl-u','meal_capture','lifetime',3,?)").bind(old90d).run();
      await rawDb.prepare("INSERT OR REPLACE INTO coaching_usage_quotas(user_id,quota_key,window_key,used_count,updated_at) VALUES('ttl-u','meal_capture','trial:store:t1',10,?)").bind(old90d).run();

      const pruneRes = await runD1TtlPruning({ DB: rawDb }, nowMs);
      assert.equal(pruneRes.ok, true);
      assert.equal(await rawDb.prepare("SELECT COUNT(*) AS n FROM coaching_requests WHERE user_id='ttl-u'").first().then(r => r.n), 0);
      assert.equal(await rawDb.prepare("SELECT COUNT(*) AS n FROM coaching_auth_sessions WHERE user_id='ttl-u' AND session_id='expired-s1'").first().then(r => r.n), 0);
      assert.equal(await rawDb.prepare("SELECT COUNT(*) AS n FROM coaching_auth_sessions WHERE user_id='ttl-u' AND session_id='__deleted__'").first().then(r => r.n), 1);
      assert.equal(await rawDb.prepare("SELECT COUNT(*) AS n FROM coaching_usage_quotas WHERE user_id='ttl-u' AND window_key='2026-08-01'").first().then(r => r.n), 0);
      assert.equal(await rawDb.prepare("SELECT COUNT(*) AS n FROM coaching_usage_quotas WHERE user_id='ttl-u' AND window_key='lifetime'").first().then(r => r.n), 1);
      assert.equal(await rawDb.prepare("SELECT COUNT(*) AS n FROM coaching_usage_quotas WHERE user_id='ttl-u' AND window_key='trial:store:t1'").first().then(r => r.n), 1);
    });

    await t.test('7. Primary D1 catalog_foods FTS5 search works with seeded rows & Worker cold heap < 40 MB', async () => {
      await rawDb.prepare(
        "INSERT OR REPLACE INTO catalog_foods(id,name_en,name_ar,name_ar_norm,aliases,aliases_norm,category,regions_json,kcal,protein,carbs,fat,source) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)"
      ).bind('fts-test-koshary', 'Egyptian Koshary Probe', 'كشري مصري', 'كشري مصري', 'koshary', 'koshary', 'dishes', '["egypt"]', 165, 5.2, 31.0, 2.1, 'd1-test').run();
      await rawDb.prepare("INSERT INTO catalog_foods_fts(catalog_foods_fts) VALUES('rebuild')").run();

      const ftsRes = await searchFoodCatalog({ q: 'koshary', db: rawDb, limit: 10 });
      assert.ok(ftsRes.items.some(i => i.id === 'fts-test-koshary'), 'Primary D1 FTS5 lookup must return seeded catalog_foods row');

      const heapOut = JSON.parse(execFileSync(process.execPath, [
        '--input-type=module',
        '-e',
        "await import('./dist/server/index.js'); console.log(JSON.stringify({ mb: process.memoryUsage().heapUsed / 1024 / 1024 }));"
      ], { cwd: ROOT, encoding: 'utf8' }).trim());
      assert.ok(heapOut.mb < 40, `Worker cold heap ${heapOut.mb.toFixed(1)} MB exceeded 40 MB limit`);
    });
  } finally {
    await mf.dispose();
  }
});

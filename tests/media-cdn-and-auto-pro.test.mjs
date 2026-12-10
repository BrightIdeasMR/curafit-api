import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import { migrateLocal } from '../scripts/local-migrations.mjs';
import { resolvePublicCdnUrl, resolveCatalogBundleUrl } from '../server/catalog-cdn.mjs';
import { catalog } from '../server/workouts.mjs';
import {
  enrichWorkoutPlan,
  composeActiveRecoverySession
} from '../server/workout-sessions-composer.mjs';
import { createTodaySessionOverride } from '../server/workouts-adaptive-sessions.mjs';
import { presentBootstrap } from '../server/presentation.mjs';
import { generate, empty } from '../server/coaching.mjs';

const TEST_ENV = {
  AUTH_JWT_SECRET: 'media-auto-pro-test-secret-key-256-bit',
  AUTH_ISSUER: 'https://auth.curafit.test',
  AUTH_AUDIENCE: 'curafit-kmm',
  RATE_LIMIT_PER_MINUTE: '500',
  OAUTH_GOOGLE_CLIENT_IDS: 'curafit-android-client-id',
  OAUTH_APPLE_CLIENT_IDS: 'com.brightideas.curafit'
};

function b64url(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function createTestOidcSigner(kid = 'media-autopro-k1') {
  const kp = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify']
  );
  const pubJwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
  pubJwk.kid = kid;
  pubJwk.use = 'sig';
  pubJwk.alg = 'RS256';
  const signJwt = async (payload) => {
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
    const body = b64url(JSON.stringify(payload));
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(`${header}.${body}`));
    return `${header}.${body}.${b64url(sig)}`;
  };
  return { jwksJson: JSON.stringify({ keys: [pubJwk] }), signJwt };
}

test('resolvePublicCdnUrl resolves relative & legacy r2.dev URLs to cdn.curafit.app even without env', () => {
  assert.equal(
    resolvePublicCdnUrl('v1/exercises/videos/barbell-bench-press.mp4'),
    'https://cdn.curafit.app/v1/exercises/videos/barbell-bench-press.mp4'
  );
  assert.equal(
    resolvePublicCdnUrl('/v1/exercises/posters/barbell-bench-press.webp', null),
    'https://cdn.curafit.app/v1/exercises/posters/barbell-bench-press.webp'
  );
  assert.equal(
    resolvePublicCdnUrl('https://pub-2c247a5ddc9243d291db0b2dfa9d79c9.r2.dev/v1/exercises/videos/squat.mp4', undefined),
    'https://cdn.curafit.app/v1/exercises/videos/squat.mp4'
  );
  assert.equal(
    resolvePublicCdnUrl('v1/exercises/videos/squat.mp4', { PUBLIC_CDN_BASE_URL: 'https://assets.example.com/' }),
    'https://assets.example.com/v1/exercises/videos/squat.mp4'
  );
  // Preserve resolveCatalogBundleUrl({}) returning null when unconfigured
  assert.equal(resolveCatalogBundleUrl({}), null);
});

test('workout composers & bootstrap normalize exercise media URLs to cdn.curafit.app without env', () => {
  const draft = {
    name: 'Media Tester',
    age: 29,
    weight: 78,
    height: 176,
    sex: 'male',
    goal: 'lose',
    serviceTrack: 'nutrition_and_workouts',
    dietType: 'balanced',
    selectedWorkoutDays: [0, 1, 2, 3, 4, 5, 6],
    sessionDuration: 45,
    fitnessLevel: 'intermediate',
    healthConfirmed: true
  };
  const s = generate(empty(), draft);
  const enriched = enrichWorkoutPlan(s.workoutPlan, {
    prefs: s.onboarding?.workoutPrefs || {},
    profile: s.profile || {},
    goal: 'lose'
  });
  for (const day of enriched.days) {
    for (const ex of day.exercises) {
      assert.match(ex.mediaUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/videos\/.+\.mp4$/);
      assert.match(ex.thumbnailUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/posters\/.+\.webp$/);
    }
    for (const ex of [...(day.warmupExercises || []), ...(day.cooldownExercises || [])]) {
      assert.match(ex.mediaUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/videos\/.+\.mp4$/);
      assert.match(ex.thumbnailUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/posters\/.+\.webp$/);
    }
    for (const ex of day.conditioningFinisher?.exercises || []) {
      assert.match(ex.mediaUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/videos\/.+\.mp4$/);
      assert.match(ex.thumbnailUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/posters\/.+\.webp$/);
    }
  }

  const activeRec = composeActiveRecoverySession(s);
  assert.ok(activeRec.exercises.length > 0);
  for (const ex of activeRec.exercises) {
    assert.match(ex.mediaUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/videos\/.+\.mp4$/);
    assert.match(ex.thumbnailUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/posters\/.+\.webp$/);
  }

  const override = createTodaySessionOverride(structuredClone(s), { mode: 'bodyweight_hotel', durationMin: 30 });
  assert.ok(override.exercises.length > 0);
  for (const ex of override.exercises) {
    assert.match(ex.mediaUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/videos\/.+\.mp4$/);
    assert.match(ex.thumbnailUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/posters\/.+\.webp$/);
  }

  // Legacy D1 overrides with relative or r2.dev URLs must also normalize in presentBootstrap
  const legacyState = structuredClone(s);
  const bootDate = presentBootstrap(legacyState).serverDate;
  legacyState.todayWorkoutOverrides = {
    [bootDate]: {
      ...override,
      date: bootDate,
      exercises: [
        {
          ...override.exercises[0],
          mediaUrl: 'v1/exercises/videos/legacy-rel.mp4',
          thumbnailUrl: 'https://pub-2c247a5ddc9243d291db0b2dfa9d79c9.r2.dev/v1/exercises/posters/legacy-r2.webp'
        }
      ]
    }
  };
  const boot = presentBootstrap(legacyState);
  assert.equal(boot.todayWorkoutOverride.exercises[0].mediaUrl, 'https://cdn.curafit.app/v1/exercises/videos/legacy-rel.mp4');
  assert.equal(boot.todayWorkoutOverride.exercises[0].thumbnailUrl, 'https://cdn.curafit.app/v1/exercises/posters/legacy-r2.webp');
});

test('Built Worker bundle: CDN media URLs across endpoints & AUTO_PRO_NEW_ACCOUNTS behavior', async (t) => {
  assert.equal(existsSync('dist/server/cloudflare.js'), true, 'Expected dist/server/cloudflare.js to be built before running tests');
  const { default: builtWorker } = await import('../dist/server/cloudflare.js');

  const mf = new Miniflare({
    modules: true,
    scriptPath: 'dist/server/index.js',
    compatibilityDate: '2025-10-11',
    compatibilityFlags: ['nodejs_als'],
    d1Databases: ['DB'],
    r2Buckets: ['CURAFIT_MEDIA_BUCKET'],
    bindings: TEST_ENV
  });

  try {
    const db = await mf.getD1Database('DB');
    await migrateLocal(db);

    const googleSigner = await createTestOidcSigner('g-k1');
    const appleSigner = await createTestOidcSigner('a-k1');
    const BASE_ENV = {
      ...TEST_ENV,
      DB: db,
      ENFORCE_PRO_ENTITLEMENTS: 'true',
      PUBLIC_CDN_BASE_URL: 'https://cdn.curafit.app',
      CATALOG_PUBLIC_BASE_URL: 'https://cdn.curafit.app',
      OAUTH_GOOGLE_JWKS_JSON: googleSigner.jwksJson,
      OAUTH_APPLE_JWKS_JSON: appleSigner.jwksJson
    };

    const call = (path, opts = {}, envExtra = {}) => {
      const env = { ...BASE_ENV, ...envExtra };
      const url = `https://api.curafit.app/v1/${path}`;
      return builtWorker.fetch(new Request(url, opts), env, { waitUntil() {} });
    };

    const okJson = async (res, status = 200) => {
      const text = await res.text();
      assert.equal(res.status, status, `Expected ${status}, got ${res.status}: ${text}`);
      const parsed = JSON.parse(text);
      assert.equal(parsed.ok, true, `Expected ok:true, got ${text}`);
      return parsed.data;
    };

    const signGoogle = (sub, email) => {
      const nowSec = Math.floor(Date.now() / 1000);
      return googleSigner.signJwt({
        iss: 'https://accounts.google.com',
        aud: 'curafit-android-client-id',
        sub,
        email,
        email_verified: true,
        name: 'Tester Pro',
        iat: nowSec,
        exp: nowSec + 3600
      });
    };

    const signApple = (sub, email) => {
      const nowSec = Math.floor(Date.now() / 1000);
      return appleSigner.signJwt({
        iss: 'https://appleid.apple.com',
        aud: 'com.brightideas.curafit',
        sub,
        email,
        email_verified: true,
        iat: nowSec,
        exp: nowSec + 3600
      });
    };

    await t.test('AUTO_PRO_NEW_ACCOUNTS=true grants active promo Pro on Google & Apple new registrations', async () => {
      const gToken = await signGoogle('auto-pro-g-1', 'autopro-g@curafit.app');
      const regG = await okJson(await call('auth/oauth/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: gToken })
      }, { AUTO_PRO_NEW_ACCOUNTS: 'true' }), 201);

      assert.equal(regG.isNewUser, true);
      assert.equal(regG.user.entitlement, 'pro');

      const hdr = { Authorization: `Bearer ${regG.accessToken}`, 'Content-Type': 'application/json' };

      const sess = await okJson(await call('auth/session', { headers: hdr }, { AUTO_PRO_NEW_ACCOUNTS: 'true' }));
      assert.equal(sess.entitlement, 'pro');

      const ent = await okJson(await call('entitlements', { headers: hdr }, { AUTO_PRO_NEW_ACCOUNTS: 'true' }));
      assert.equal(ent.tier, 'pro');
      assert.equal(ent.status, 'active');
      assert.equal(ent.fairUseTier, 'pro');
      assert.equal(ent.provider, 'promo');
      assert.equal(ent.trialEligible, false);

      const refreshed = await okJson(await call('auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: regG.refreshToken })
      }, { AUTO_PRO_NEW_ACCOUNTS: 'true' }));
      assert.equal(refreshed.user.entitlement, 'pro');
      const hdrRefreshed = { Authorization: `Bearer ${refreshed.accessToken}`, 'Content-Type': 'application/json' };

      const boot = await okJson(await call('bootstrap', { headers: hdrRefreshed }, { AUTO_PRO_NEW_ACCOUNTS: 'true' }));
      assert.equal(boot.entitlements.tier, 'pro');
      assert.equal(boot.entitlements.provider, 'promo');

      // Generate onboarding plan & verify Pro-gated endpoints succeed under ENFORCE_PRO_ENTITLEMENTS=true
      const gen = await okJson(await call('commands', {
        method: 'POST',
        headers: { ...hdrRefreshed, 'Idempotency-Key': 'autopro-gen-1' },
        body: JSON.stringify({
          revision: 0,
          action: 'generate',
          payload: {
            name: 'Tester Pro',
            age: 28,
            weight: 76,
            height: 175,
            sex: 'male',
            goal: 'lose',
            serviceTrack: 'nutrition_and_workouts',
            dietType: 'balanced',
            selectedWorkoutDays: [0, 2, 4],
            sessionDuration: 45,
            fitnessLevel: 'intermediate',
            healthConfirmed: true
          }
        })
      }, { AUTO_PRO_NEW_ACCOUNTS: 'true' }));

      // Pro-gated grocery list & muscle-status & session override must return 200 (not 402)
      const groc = await okJson(await call(`plans/${encodeURIComponent(gen.active_plan_id)}/grocery-list`, { headers: hdrRefreshed }));
      assert.ok(Array.isArray(groc.categories));
      assert.equal(groc.preview, false);
      const ms = await okJson(await call('workouts/muscle-status', { headers: hdrRefreshed }));
      assert.ok(ms.regions || Array.isArray(ms.muscles));

      // Verify built Worker bundle returns valid cdn.curafit.app URLs on all exercise endpoints
      const wp = await okJson(await call(`workout-plans/${encodeURIComponent(gen.workoutPlan.id)}`, { headers: hdrRefreshed }));
      for (const day of wp.days) {
        for (const ex of [...day.exercises, ...(day.warmupExercises || []), ...(day.cooldownExercises || []), ...(day.conditioningFinisher?.exercises || [])]) {
          assert.match(ex.mediaUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/videos\/.+\.mp4$/);
          assert.match(ex.thumbnailUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/posters\/.+\.webp$/);
        }
      }

      const ar = await okJson(await call('workouts/active-recovery', { headers: hdrRefreshed }));
      for (const ex of ar.exercises) {
        assert.match(ex.mediaUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/videos\/.+\.mp4$/);
        assert.match(ex.thumbnailUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/posters\/.+\.webp$/);
      }

      const ov = await okJson(await call('workouts/session-override-today', {
        method: 'POST',
        headers: { ...hdrRefreshed, 'Idempotency-Key': 'autopro-ovr-1' },
        body: JSON.stringify({ mode: 'bodyweight_hotel', durationMin: 30 })
      }));
      for (const ex of ov.exercises) {
        assert.match(ex.mediaUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/videos\/.+\.mp4$/);
        assert.match(ex.thumbnailUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/posters\/.+\.webp$/);
      }

      const exList = await okJson(await call('exercises?limit=10', { headers: hdrRefreshed }));
      assert.ok(exList.items.length > 0);
      for (const ex of exList.items) {
        assert.match(ex.mediaUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/videos\/.+\.mp4$/);
        assert.match(ex.thumbnailUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/posters\/.+\.webp$/);
      }

      const bootAfterOvr = await okJson(await call('bootstrap', { headers: hdrRefreshed }));
      for (const ex of bootAfterOvr.todayWorkoutOverride?.exercises || []) {
        assert.match(ex.mediaUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/videos\/.+\.mp4$/);
        assert.match(ex.thumbnailUrl, /^https:\/\/cdn\.curafit\.app\/v1\/exercises\/posters\/.+\.webp$/);
      }

      // Cross-store guard must NOT block verifying a store receipt when user only has promo subscription
      const verifyRes = await call('subscriptions/verify', {
        method: 'POST',
        headers: hdrRefreshed,
        body: JSON.stringify({
          platform: 'android',
          productId: 'curafit_pro.annual',
          purchaseToken: 'play-token-autopro-tester-123456'
        })
      }, { STRICT_STORE_VERIFICATION: 'false' });
      const verified = await okJson(verifyRes);
      assert.equal(verified.verified, true);
      assert.equal(verified.entitlements.tier, 'pro');
      assert.equal(verified.entitlements.provider, 'google');

      // Apple OAuth new account gets promo Pro, and deleting a promo-only account must NOT create trial tombstones
      const aToken = await signApple('auto-pro-a-1', 'autopro-a@curafit.app');
      const regA = await okJson(await call('auth/oauth/apple', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identityToken: aToken })
      }, { AUTO_PRO_NEW_ACCOUNTS: 'true' }), 201);
      assert.equal(regA.user.entitlement, 'pro');

      await okJson(await call('account/delete', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${regA.accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true })
      }));
      const tombCount = await db.prepare('SELECT COUNT(*) AS c FROM coaching_trial_tombstones').first();
      assert.equal(Number(tombCount?.c || 0), 0, 'Deleting promo-only account must not create trial tombstones');

      // Re-registering same Apple sub after deletion with AUTO_PRO_NEW_ACCOUNTS=false starts free & trialEligible=true
      const aToken2 = await signApple('auto-pro-a-1', 'autopro-a@curafit.app');
      const regA2 = await okJson(await call('auth/oauth/apple', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identityToken: aToken2 })
      }, { AUTO_PRO_NEW_ACCOUNTS: 'false' }), 201);
      assert.equal(regA2.user.entitlement, 'free');
      const entA2 = await okJson(await call('entitlements', {
        headers: { Authorization: `Bearer ${regA2.accessToken}` }
      }));
      assert.equal(entA2.tier, 'free');
      assert.equal(entA2.trialEligible, true);
    });

    await t.test('AUTO_PRO_NEW_ACCOUNTS unset or false keeps new accounts free', async () => {
      const gToken = await signGoogle('free-g-1', 'free-g@curafit.app');
      const regFree = await okJson(await call('auth/oauth/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: gToken })
      }), 201);
      assert.equal(regFree.user.entitlement, 'free');
      const ent = await okJson(await call('entitlements', {
        headers: { Authorization: `Bearer ${regFree.accessToken}` }
      }));
      assert.equal(ent.tier, 'free');
      assert.equal(ent.provider, null);
      assert.equal(ent.trialEligible, true);
    });

    assert.ok(catalog.exercises.length >= 588);
  } finally {
    await mf.dispose();
  }
});

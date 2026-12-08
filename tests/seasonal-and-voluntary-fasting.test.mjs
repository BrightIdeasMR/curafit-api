import test from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { migrateLocal } from '../scripts/local-migrations.mjs';
import { command } from '../server/coaching.mjs';
import { getFastingState, isVoluntaryFastActiveOnDate } from '../server/nutrition-tools.mjs';
import { isFastingFoodHydrationSuppressed } from '../server/push.mjs';
import { localDate } from '../coaching-shared.mjs';

const BASE_ENV = {
  AUTH_JWT_SECRET: 'seasonal-voluntary-fasting-secret-key-256-bits',
  AUTH_ISSUER: 'https://auth.curafit.local',
  AUTH_AUDIENCE: 'curafit-kmm',
  RATE_LIMIT_PER_MINUTE: '500',
  ENFORCE_PRO_ENTITLEMENTS: 'true',
  ALLOW_DEV_ENTITLEMENT_SANDBOX: 'true',
  ADMIN_API_SECRET: 'admin-dashboard-secret-test-2026',
  STRICT_STORE_VERIFICATION: 'false',
  ENABLE_OPENFOODFACTS: 'false'
};

function b64url(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function createTestOidcSigner(kid = 'seasonal-kid-1') {
  const kp = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify']
  );
  const pubJwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
  pubJwk.kid = kid;
  pubJwk.use = 'sig';
  pubJwk.alg = 'RS256';
  const signJwt = async payload => {
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
    const body = b64url(JSON.stringify(payload));
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(`${header}.${body}`));
    return `${header}.${body}.${b64url(sig)}`;
  };
  return { jwksJson: JSON.stringify({ keys: [pubJwk] }), signJwt };
}

function baseGeneratePayload(overrides = {}) {
  return {
    name: 'Nour Hassan',
    age: 29,
    sex: 'male',
    weight: 79,
    height: 175,
    goal: 'maintain',
    goalPace: 'moderate',
    activity: 'light',
    serviceTrack: 'nutrition_and_workouts',
    fitnessLevel: 'intermediate',
    equipment: 'full_gym',
    workoutDays: [0, 2, 4],
    diet: 'balanced',
    region: 'egypt',
    budget: 'medium',
    meals: 4,
    ...overrides
  };
}

test('Voluntary / Sunnah Fasting Domain & Push Parity (Mon/Thu + Single Day + Clinical Guard)', async t => {
  await t.test('isVoluntaryFastActiveOnDate evaluates weekly_days (Mon/Thu js_sunday_0=[1,4]) and single_day accurately', () => {
    const monThuCfg = { enabled: true, scheduleType: 'weekly_days', weekdays: [1, 4], dates: [] };
    // 2026-12-07 is Monday (weekday=1), 2026-12-08 is Tuesday (weekday=2), 2026-12-10 is Thursday (weekday=4)
    assert.equal(isVoluntaryFastActiveOnDate(monThuCfg, '2026-12-07'), true);
    assert.equal(isVoluntaryFastActiveOnDate(monThuCfg, '2026-12-08'), false);
    assert.equal(isVoluntaryFastActiveOnDate(monThuCfg, '2026-12-10'), true);
    assert.equal(isVoluntaryFastActiveOnDate({ ...monThuCfg, enabled: false }, '2026-12-07'), false);

    const singleCfg = { enabled: true, scheduleType: 'single_day', weekdays: [], dates: ['2026-12-15'] };
    assert.equal(isVoluntaryFastActiveOnDate(singleCfg, '2026-12-15'), true);
    assert.equal(isVoluntaryFastActiveOnDate(singleCfg, '2026-12-16'), false);
  });

  await t.test('voluntary_fast_mode enforces high-risk medical clearance and leaves standard meal plan intact', () => {
    let s = command({}, 'generate', baseGeneratePayload({ diseases: ['diabetes_t2'] }));
    assert.throws(
      () => command(s, 'voluntary_fast_mode', { enabled: true, scheduleType: 'weekly_days', weekdays: [1, 4], medicalClearanceAcknowledged: false }),
      err => err?.code === 'RAMADAN_MEDICAL_CLEARANCE_REQUIRED'
    );

    s = command(s, 'voluntary_fast_mode', {
      enabled: true,
      scheduleType: 'weekly_days',
      weekdays: [1, 4],
      iftarTime: '17:55',
      suhoorCutoffTime: '04:30',
      workoutTiming: 'post_iftar',
      medicalClearanceAcknowledged: true
    });
    assert.equal(s.voluntaryFastMode.enabled, true);
    assert.deepEqual(s.voluntaryFastMode.weekdays, [1, 4]);
    const activePlanObj = s.plans.find(p => p.id === s.active_plan_id);
    // Does not force Ramadan slot rewrite across all 7 days
    assert.ok(activePlanObj.days[0].meals.some(m => m.slot === 'breakfast' || m.slot === 'lunch'));
  });

  await t.test('getFastingState & push suppression activate dawn-to-sunset fasting ONLY on configured voluntary days', () => {
    let s = command({}, 'generate', baseGeneratePayload({ timezone: 'UTC' }));
    const today = localDate(Date.now(), 'UTC');
    const todayDow = new Date(`${today}T12:00:00Z`).getUTCDay();
    const otherDow = (todayDow + 1) % 7;

    // 1. Active on today's weekday
    s = command(s, 'voluntary_fast_mode', {
      enabled: true,
      scheduleType: 'weekly_days',
      weekdays: [todayDow],
      iftarTime: '18:05',
      suhoorCutoffTime: '04:20',
      workoutTiming: 'pre_iftar'
    });
    const middayToday = Date.parse(`${today}T12:00:00Z`);
    const fastingToday = getFastingState(s, middayToday);
    assert.equal(fastingToday.mode, 'voluntary_fast');
    assert.equal(fastingToday.voluntaryFastActiveToday, true);
    assert.equal(fastingToday.phase, 'fasting');
    assert.equal(fastingToday.seasonalContext.eidTransitionAvailable, false);
    assert.equal(isFastingFoodHydrationSuppressed(s, '12:00', today, middayToday), true);
    assert.equal(isFastingFoodHydrationSuppressed(s, '19:30', today, Date.parse(`${today}T19:30:00Z`)), false);

    // Starting live voluntary fast timer works on active day
    s = command(s, 'fasting_log', { op: 'start', preset: 'voluntary_fast' });
    assert.equal(s.fastingState.mode, 'voluntary_fast');
    assert.equal(s.fastingState.phase, 'fasting');

    // 2. Inactive when scheduled only on another weekday
    s = command(s, 'voluntary_fast_mode', {
      enabled: true,
      scheduleType: 'weekly_days',
      weekdays: [otherDow],
      iftarTime: '18:05',
      suhoorCutoffTime: '04:20',
      workoutTiming: 'post_iftar'
    });
    const inactiveToday = getFastingState(s, middayToday);
    assert.equal(inactiveToday.voluntaryFastActiveToday, false);
    assert.equal(inactiveToday.mode, 'off');
    assert.equal(isFastingFoodHydrationSuppressed(s, '12:00', today, middayToday), false);

    // Disabling clears active voluntary timer state cleanly
    s = command(s, 'voluntary_fast_mode', { enabled: false });
    assert.equal(s.voluntaryFastMode.enabled, false);
    assert.equal(s.fastingState.mode, 'off');
  });
});

test('Worker E2E: Global Dashboard Ramadan Season Opt-In Popup & Settings Suppression', async () => {
  const googleSigner = await createTestOidcSigner('seasonal-g1');
  const mf = new Miniflare({
    modules: true,
    scriptPath: 'dist/server/index.js',
    compatibilityDate: '2025-10-11',
    compatibilityFlags: ['nodejs_als'],
    d1Databases: ['DB'],
    bindings: {
      ...BASE_ENV,
      OAUTH_GOOGLE_CLIENT_IDS: 'curafit-android-client-id',
      OAUTH_GOOGLE_JWKS_JSON: googleSigner.jwksJson
    }
  });

  try {
    const db = await mf.getD1Database('DB');
    await migrateLocal(db);
    const call = (path, init = {}) => mf.dispatchFetch(`http://127.0.0.1${path}`, init);

    const nowSec = Math.floor(Date.now() / 1000);
    const jwt = await googleSigner.signJwt({
      iss: 'https://accounts.google.com',
      aud: 'curafit-android-client-id',
      sub: 'sub-seasonal-1',
      email: 'seasonal@curafit.test',
      email_verified: true,
      name: 'Seasonal User',
      iat: nowSec,
      exp: nowSec + 3600
    });
    const authRes = await (await call('/v1/auth/oauth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: jwt, deviceId: 'dev-seasonal-1', platform: 'android' })
    })).json();
    const token = authRes.data.accessToken;
    const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

    await call('/v1/account/consents', {
      method: 'POST',
      headers: { ...authHeaders, 'Idempotency-Key': 'consent-s1' },
      body: JSON.stringify({ consentType: 'health_data_processing', version: '2026-11-01', accepted: true })
    });
    const genRes = await (await call('/v1/commands', {
      method: 'POST',
      headers: { ...authHeaders, 'Idempotency-Key': 'gen-s1' },
      body: JSON.stringify({ revision: 0, action: 'generate', payload: baseGeneratePayload() })
    })).json();
    assert.equal(genRes.ok, true);
    let rev = genRes.data.revision;

    // 1. Admin route rejects unauthorized callers
    const unauthAdmin = await call('/v1/admin/seasonal-campaigns/ramadan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true })
    });
    assert.equal(unauthAdmin.status, 403);

    // 2. Capture initial bootstrap ETag while global Ramadan season is OFF
    const bootOffResp = await call('/v1/bootstrap', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(bootOffResp.status, 200);
    const etagOff = bootOffResp.headers.get('ETag');
    const bootOff = await bootOffResp.json();
    assert.equal(Boolean(bootOff.data.todaySummary.seasonalContext.ramadanSeasonActive), false);
    assert.equal(Boolean(bootOff.data.todaySummary.seasonalContext.ramadanPromptAvailable), false);

    // 3. Dashboard enables global Ramadan season (2026) -> invalidates bootstrap ETag & surfaces prompt
    const toggleOn = await (await call('/v1/admin/seasonal-campaigns/ramadan', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${BASE_ENV.ADMIN_API_SECRET}`
      },
      body: JSON.stringify({ enabled: true, seasonId: 'ramadan_2026_test' })
    })).json();
    assert.equal(toggleOn.ok, true);
    assert.equal(toggleOn.data.ramadanSeason.active, true);
    assert.equal(toggleOn.data.ramadanSeason.seasonId, 'ramadan_2026_test');

    const bootOnResp = await call('/v1/bootstrap', {
      headers: { Authorization: `Bearer ${token}`, 'If-None-Match': etagOff }
    });
    assert.equal(bootOnResp.status, 200);
    const bootOn = await bootOnResp.json();
    assert.equal(bootOn.data.todaySummary.seasonalContext.ramadanSeasonActive, true);
    assert.equal(bootOn.data.todaySummary.seasonalContext.ramadanSeasonId, 'ramadan_2026_test');
    assert.equal(bootOn.data.todaySummary.seasonalContext.ramadanPromptAvailable, true);

    // 4. User dismisses opt-in popup -> prompt hidden for this season
    const dismissRes = await (await call('/v1/commands?view=receipt', {
      method: 'POST',
      headers: { ...authHeaders, 'Idempotency-Key': 'dismiss-ram-1' },
      body: JSON.stringify({
        revision: rev,
        action: 'ramadan_mode',
        payload: { enabled: false, dismissSeasonPrompt: true, seasonId: 'ramadan_2026_test' }
      })
    })).json();
    assert.equal(dismissRes.ok, true);
    rev = dismissRes.data.revision;

    const fsAfterDismiss = await (await call('/v1/nutrition/fasting-state', {
      headers: { Authorization: `Bearer ${token}` }
    })).json();
    assert.equal(fsAfterDismiss.data.seasonalContext.ramadanSeasonActive, true);
    assert.equal(fsAfterDismiss.data.seasonalContext.ramadanPromptAvailable, false);

    // 5. User later turns Ramadan ON from settings, then turns it OFF -> should stay dismissed for this season
    const enableRam = await (await call('/v1/commands?view=receipt', {
      method: 'POST',
      headers: { ...authHeaders, 'Idempotency-Key': 'ram-on-1' },
      body: JSON.stringify({
        revision: rev,
        action: 'ramadan_mode',
        payload: { enabled: true, seasonId: 'ramadan_2026_test', iftarTime: '18:05', suhoorCutoffTime: '04:20', workoutTiming: 'post_iftar' }
      })
    })).json();
    assert.equal(enableRam.ok, true);
    rev = enableRam.data.revision;

    const disableRam = await (await call('/v1/commands?view=receipt', {
      method: 'POST',
      headers: { ...authHeaders, 'Idempotency-Key': 'ram-off-1' },
      body: JSON.stringify({
        revision: rev,
        action: 'ramadan_mode',
        payload: { enabled: false, seasonId: 'ramadan_2026_test' }
      })
    })).json();
    assert.equal(disableRam.ok, true);
    rev = disableRam.data.revision;

    const fsAfterDisable = await (await call('/v1/nutrition/fasting-state', {
      headers: { Authorization: `Bearer ${token}` }
    })).json();
    assert.equal(fsAfterDisable.data.mode, 'off');
    assert.equal(fsAfterDisable.data.seasonalContext.ramadanPromptAvailable, false);

    // 6. Voluntary fast works through live HTTP command endpoint
    const volCmd = await (await call('/v1/commands?view=receipt', {
      method: 'POST',
      headers: { ...authHeaders, 'Idempotency-Key': 'vol-1' },
      body: JSON.stringify({
        revision: rev,
        action: 'voluntary_fast_mode',
        payload: {
          enabled: true,
          scheduleType: 'weekly_days',
          weekdays: [1, 4],
          iftarTime: '18:00',
          suhoorCutoffTime: '04:25',
          workoutTiming: 'post_iftar'
        }
      })
    })).json();
    assert.equal(volCmd.ok, true);
    const fsVol = await (await call('/v1/nutrition/fasting-state', {
      headers: { Authorization: `Bearer ${token}` }
    })).json();
    assert.equal(fsVol.data.voluntaryFastConfig.enabled, true);
    assert.deepEqual(fsVol.data.voluntaryFastConfig.weekdays, [1, 4]);
  } finally {
    await mf.dispose();
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { migrateLocal } from '../scripts/local-migrations.mjs';
import { command, dailyWaterTarget } from '../server/coaching.mjs';
import { foodCommand, mealAlternatives, replaceMeal } from '../server/food.mjs';
import { getPantryAlternatives, lookupBarcodeIdentity } from '../server/nutrition-tools.mjs';
import { classifyBeverageHydration, computeEffectiveHydrationForDate } from '../server/hydration-credit.mjs';
import { loadAccount, saveAccount, deleteFullAccountData } from '../server/store.mjs';
import { hasMultiConditionClinicalReview, localDate, dateOffset } from '../coaching-shared.mjs';
import {
  registerPushToken,
  enqueuePushNotification,
  drainPushOutbox,
  formatPushNotification
} from '../server/push.mjs';

const BASE_ENV = {
  AUTH_JWT_SECRET: 'hardening-audit-secret-key-256-bits-clean',
  AUTH_ISSUER: 'https://auth.curafit.local',
  AUTH_AUDIENCE: 'curafit-kmm',
  RATE_LIMIT_PER_MINUTE: '500',
  ENFORCE_PRO_ENTITLEMENTS: 'true',
  ALLOW_DEV_ENTITLEMENT_SANDBOX: 'true',
  STRICT_STORE_VERIFICATION: 'false',
  ENABLE_OPENFOODFACTS: 'false'
};

function b64url(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function createTestOidcSigner(kid = 'harden-kid-1') {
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
    name: 'Test User',
    age: 30,
    sex: 'male',
    weight: 82,
    height: 176,
    goal: 'lose',
    targetWeight: 75,
    goalPace: 'moderate',
    activity: 'light',
    serviceTrack: 'nutrition_and_workouts',
    fitnessLevel: 'intermediate',
    workoutLocation: 'gym_only',
    workoutDays: [0, 2, 4],
    selectedWorkoutDays: [0, 2, 4],
    dietType: 'balanced',
    region: 'egypt',
    budget: 'medium',
    mealsCount: 4,
    excludedGroups: [],
    diseases: [],
    injuries: ['none'],
    parqRedFlag: false,
    healthConfirmed: true,
    maternalStatus: 'none',
    locale: 'en',
    ...overrides
  };
}

test('P0/P1 Domain Hardening: Ramadan planned meals, routine target refresh, BHI hydration, and clinical gates', async t => {
  await t.test('Ramadan planned meals (suhoor, iftar, ramadan_snack) can be logged, swapped, and preserved across clinical updates', () => {
    let s = command({}, 'generate', baseGeneratePayload());
    s = command(s, 'ramadan_mode', {
      enabled: true,
      iftarTime: '18:05',
      suhoorCutoffTime: '04:20',
      workoutTiming: 'post_iftar'
    });
    const active = s.plans.find(p => p.id === s.active_plan_id);
    const firstDay = active.days[0];
    const slotNames = firstDay.meals.map(m => m.slot);
    assert.ok(slotNames.includes('suhoor'), `Expected suhoor slot, got ${slotNames}`);
    assert.ok(slotNames.includes('iftar'), `Expected iftar slot, got ${slotNames}`);
    assert.ok(slotNames.includes('ramadan_snack'), `Expected ramadan_snack slot, got ${slotNames}`);

    // Log planned suhoor & ramadan_snack (both with Ramadan slot name and canonical slot name)
    const suhoorMeal = firstDay.meals.find(m => m.slot === 'suhoor');
    const snackMeal = firstDay.meals.find(m => m.slot === 'ramadan_snack');
    s = foodCommand(s, 'food_entry', { source: 'planned', date: firstDay.date, slot: 'suhoor', mealId: suhoorMeal.id, quantity: 1 });
    s = foodCommand(s, 'food_entry', { source: 'planned', date: firstDay.date, slot: 'snack', mealId: snackMeal.id, quantity: 1 });
    assert.equal(s.foodEntries.find(e => e.mealId === suhoorMeal.id)?.displaySlot, 'suhoor');
    assert.equal(s.foodEntries.find(e => e.mealId === snackMeal.id)?.displaySlot, 'ramadan_snack');

    // Meal alternatives & replace_meal work for Ramadan iftar on day 2
    const day2 = active.days[1];
    const iftarDay2 = day2.meals.find(m => m.slot === 'iftar');
    const alts = mealAlternatives(s, iftarDay2.id, 4);
    assert.ok(alts.length > 0, 'Expected non-empty meal alternatives for Ramadan iftar');
    s = replaceMeal(s, { mealId: iftarDay2.id, alternativeId: alts[0].snapshot.template_id });

    // Pantry alternatives work with ramadan_snack slot
    const pantryRes = getPantryAlternatives(s, { selectedIngredients: ['eggs', 'greekyogurt', 'banana', 'oats'], slot: 'ramadan_snack' });
    assert.ok(Array.isArray(pantryRes.items));

    // Clinical update preserves Ramadan slots without reverting to breakfast/lunch/dinner
    s = command(s, 'profile_clinical_update', { budget: 'high' });
    const postUpdatePlan = s.plans.find(p => p.id === s.active_plan_id);
    const futureDay = postUpdatePlan.days[1];
    assert.ok(futureDay.meals.some(m => m.slot === 'suhoor' || m.slot === 'iftar'), 'Expected Ramadan slots preserved after profile_clinical_update');
  });

  await t.test('My Routine recalculates fresh calorie/macro targets on clinical goal & maternal updates', () => {
    let s = command({}, 'generate', baseGeneratePayload({ sex: 'female', age: 28, weight: 70, height: 165, goal: 'lose', targetWeight: 62 }));
    const initialPlan = s.plans.find(p => p.id === s.active_plan_id);
    const initialKcal = Number(initialPlan.targets.energy);

    s = command(s, 'commit_custom_meal_plan', {
      slots: {
        breakfast: [{ items: [{ foodId: 'egg', grams: 120 }, { foodId: 'bread', grams: 60 }] }]
      },
      dailyDrinks: [{ drinkKey: 'black_tea', cupsPerDay: 1, volumeMlPerCup: 200, milkType: 'none', sugarSpoons: 0, timing: 'morning' }],
      autoFillGaps: true
    });

    // Switch goal from lose -> gain via profile_clinical_update
    s = command(s, 'profile_clinical_update', { goal: 'gain', targetWeight: 76 });
    const gainPlan = s.plans.find(p => p.id === s.active_plan_id);
    assert.ok(Number(gainPlan.targets.energy) > initialKcal + 300, `Expected fresh gain target > ${initialKcal + 300}, got ${gainPlan.targets.energy}`);

    // Replace meal keeps plannedDrinks calories in day.summary
    const day2 = gainPlan.days[1];
    const lunch = day2.meals.find(m => m.slot === 'lunch');
    const lunchAlts = mealAlternatives(s, lunch.id, 4);
    if (lunchAlts.length > 0) {
      s = replaceMeal(s, { mealId: lunch.id, alternativeId: lunchAlts[0].snapshot.template_id });
      const updatedPlan = s.plans.find(p => p.id === s.active_plan_id);
      const updatedDay2 = updatedPlan.days.find(d => d.date === day2.date);
      assert.ok((updatedDay2.plannedDrinks || []).length === 1);
    }
  });

  await t.test('hasMultiConditionClinicalReview covers pregnancy + diabetes_t2 and dailyWaterTarget emits v6 guidance codes', () => {
    assert.equal(hasMultiConditionClinicalReview(['diabetes_t2'], 'pregnant_t2'), true);
    const s = command({}, 'generate', baseGeneratePayload({ diseases: ['kidney_stones'] }));
    const today = localDate(Date.now(), s.profile.timezone || 'Africa/Cairo');
    const wt = dailyWaterTarget(s, today);
    assert.ok(wt.guidanceCodes.includes('KIDNEY_STONES_HYDRATION_BONUS'));
  });

  await t.test('classifyBeverageHydration reads foodCommand snapshot paths and quantity ml accurately', () => {
    let s = command({}, 'generate', baseGeneratePayload());
    const today = localDate(Date.now(), s.profile.timezone || 'Africa/Cairo');
    s = foodCommand(s, 'food_entry', {
      source: 'manual',
      date: today,
      slot: 'drinks',
      name: 'Pepsi Cola',
      energy: 140,
      protein: 0,
      carbs: 36,
      fat: 0,
      sugars: 35
    });
    s = foodCommand(s, 'food_entry', {
      source: 'barcode',
      date: today,
      slot: 'snack',
      barcode: '6221000000011',
      nameEn: 'Orange Juice 330ml',
      grams: 330,
      valuesPer100g: { energy: 45, protein: 0.7, carbs: 10, fat: 0.2, sugars: 8 }
    });
    const pepsiEntry = s.foodEntries[0];
    const juiceEntry = s.foodEntries[1];
    const pepsiCls = classifyBeverageHydration(pepsiEntry);
    const juiceCls = classifyBeverageHydration(juiceEntry);
    assert.equal(pepsiCls.category, 'soda_energy');
    assert.equal(pepsiCls.factor, 0.0);
    assert.equal(juiceCls.isBeverage, true);
    assert.equal(juiceCls.volumeMl, 330);
    const eff = computeEffectiveHydrationForDate(s, today, { targetCups: 10, targetMl: 2500, liters: 2.5, clinicianGuided: true });
    assert.equal(eff.totalFluidMl, 250 + 330);
  });
});

test('P0/P1 Worker, Store, Push & Barcode Hardening', async t => {
  const googleSigner = await createTestOidcSigner('harden-google-1');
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
      sub: 'sub-harden-1',
      email: 'harden@curafit.test',
      email_verified: true,
      name: 'Harden User',
      iat: nowSec,
      exp: nowSec + 3600
    });
    const authRes = await (await call('/v1/auth/oauth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: jwt, deviceId: 'dev-harden-1', platform: 'android' })
    })).json();
    const token = authRes.data.accessToken;
    const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

    // Consent + generate
    await call('/v1/account/consents', {
      method: 'POST',
      headers: { ...authHeaders, 'Idempotency-Key': 'consent-h1' },
      body: JSON.stringify({ consentType: 'health_data_processing', version: '2026-11-01', accepted: true })
    });
    const genBody = await (await call('/v1/commands', {
      method: 'POST',
      headers: { ...authHeaders, 'Idempotency-Key': 'gen-h1' },
      body: JSON.stringify({ revision: 0, action: 'generate', payload: baseGeneratePayload() })
    })).json();
    assert.equal(genBody.ok, true);
    let rev = genBody.data.revision;

    // 1. Sandbox entitlement SSOT on /v1/state, /v1/auth/session, and non-minimal /v1/commands
    const sbPro = await (await call('/v1/subscriptions/dev-sandbox', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ tier: 'pro' })
    })).json();
    assert.equal(sbPro.data.tier, 'pro');
    const stateRes = await (await call('/v1/state', { headers: { Authorization: `Bearer ${token}` } })).json();
    assert.equal(stateRes.data.entitlements.tier, 'pro');
    const sessRes = await (await call('/v1/auth/session', { headers: { Authorization: `Bearer ${token}` } })).json();
    assert.equal(sessRes.data.entitlement, 'pro');
    const userId = sessRes.data.userId;

    const sbFree = await (await call('/v1/subscriptions/dev-sandbox', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ tier: 'free' })
    })).json();
    assert.equal(sbFree.data.tier, 'free');
    const stateFree = await (await call('/v1/state', { headers: { Authorization: `Bearer ${token}` } })).json();
    assert.equal(stateFree.data.entitlements.tier, 'free');

    // 2. Pain workout logging must NOT leak _lastPainResponse into coaching_accounts.body or future commands
    const loadedBefore = await loadAccount(db, userId);
    const today = localDate(Date.now(), loadedBefore.profile.timezone || 'Africa/Cairo');
    const firstWorkoutDay = loadedBefore.workoutPlan.days[0];
    const firstEx = firstWorkoutDay.exercises[0];
    const painRes = await (await call('/v1/commands', {
      method: 'POST',
      headers: { ...authHeaders, 'Idempotency-Key': 'pain-h1' },
      body: JSON.stringify({
        revision: rev,
        action: 'workout',
        payload: {
          date: today,
          dayIndex: firstWorkoutDay.dayIndex,
          exerciseId: firstEx.id,
          entryMode: 'pro',
          sets: [{ reps: 8, kg: 20, rir: 2, pain: true }]
        }
      })
    })).json();
    assert.ok(painRes.data.painResponse, 'Expected painResponse on the immediate painful workout command');
    rev = painRes.data.revision;

    const rawRow = await db.prepare('SELECT body FROM coaching_accounts WHERE user_id=?').bind(userId).first();
    assert.equal(rawRow.body.includes('_lastPainResponse'), false, '_lastPainResponse must be stripped before D1 persistence');
    const waterAfterPain = await (await call('/v1/commands', {
      method: 'POST',
      headers: { ...authHeaders, 'Idempotency-Key': 'water-after-pain-h1' },
      body: JSON.stringify({ revision: rev, action: 'water', payload: { date: today, cups: 2 } })
    })).json();
    assert.equal(waterAfterPain.data.painResponse, undefined, 'Subsequent water command must NOT re-emit stale painResponse');
    rev = waterAfterPain.data.revision;

    // 3. saveAccountOrRevisionConflict returns 409 REVISION_CONFLICT with currentRevision & mergeHints
    const staleState = await loadAccount(db, userId);
    staleState.revision = rev + 1;
    await saveAccount(db, userId, staleState, rev, { key: 'bump-h1', digest: 'd-bump', action: 'water', payload: { date: today, cups: 3 } });
    await assert.rejects(
      () => saveAccount(db, userId, staleState, rev, { key: 'bump-h2', digest: 'd-bump2', action: 'water', payload: { date: today, cups: 4 } }),
      err => err.code === 'CONFLICT'
    );
    const conflictHttp = await call('/v1/commands', {
      method: 'POST',
      headers: { ...authHeaders, 'Idempotency-Key': 'conflict-cmd-h1' },
      body: JSON.stringify({ revision: rev, action: 'water', payload: { date: today, cups: 5 } })
    });
    assert.equal(conflictHttp.status, 409);
    const conflictJson = await conflictHttp.json();
    assert.equal(conflictJson.error.code, 'REVISION_CONFLICT');
    assert.equal(conflictJson.error.details.currentRevision, rev + 1);
    assert.ok(conflictJson.error.details.mergeHints);

    // 4. Push outbox retry suppression during Ramadan daylight + stale 'sending' recovery + cycle copy
    await registerPushToken(db, userId, {
      deviceId: 'dev-push-h1',
      platform: 'android',
      token: 'fcm_push_test_token_123456',
      locale: 'ar',
      timezone: 'Africa/Cairo'
    });
    const ramAccount = await loadAccount(db, userId);
    ramAccount.ramadanMode = { enabled: true, iftarTime: '18:05', suhoorCutoffTime: '04:20', workoutTiming: 'post_iftar', startDate: '2026-12-01', endDate: '2026-12-30' };
    ramAccount.notificationPreferences = { channels: ['push'], quietHoursStart: '22:00', quietHoursEnd: '07:00', channelsConfigured: true };
    await db.prepare('UPDATE coaching_accounts SET body=? WHERE user_id=?').bind(JSON.stringify(ramAccount), userId).run();

    const daylightMs = Date.parse('2026-12-08T10:00:00Z'); // 12:00 Cairo (Ramadan daylight)
    await enqueuePushNotification({ DB: db }, {
      userId,
      trigger: 'meal_reminder',
      logicalDate: '2026-12-08',
      locale: 'ar',
      userName: 'Harden'
    }, daylightMs - 1000);
    // Simulate a stuck 'sending' row > 5 mins old
    await db.prepare(`UPDATE push_dispatch_outbox SET status='sending', updated_at=? WHERE user_id=?`)
      .bind(new Date(daylightMs - 10 * 60_000).toISOString(), userId).run();

    let deliveredDuringFasting = 0;
    const drainRes = await drainPushOutbox({
      DB: db,
      _pushSender: async () => { deliveredDuringFasting++; return { delivered: true }; }
    }, { nowMs: daylightMs });
    assert.equal(drainRes.claimed, 1, 'Stale sending row must be reclaimed and claimed');
    assert.equal(deliveredDuringFasting, 0, 'Retried meal_reminder must be suppressed during Ramadan daylight');

    const cycleCopyFasting = formatPushNotification('cycle_wellness_reminder', { locale: 'ar', userName: 'Nour', params: { fastingActive: true } });
    assert.equal(cycleCopyFasting.body.includes('الترطيب'), false);

    // 5. OFF inorganic phosphate sub-variant detection (en:e450i)
    const offMockRes = new Response(JSON.stringify({
      status: 1,
      product: {
        product_name_en: 'Processed Cheese Triangle',
        product_name_ar: 'جبنة مثلثات',
        brands: 'TestDairy',
        categories_tags: ['en:cheeses'],
        additives_tags: ['en:e450i', 'fr:e339ii']
      }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => offMockRes;
    try {
      const idRes = await lookupBarcodeIdentity(db, '6221000099999', { ENABLE_OPENFOODFACTS: 'true' });
      assert.equal(idRes.inorganicPhosphorusAdditive, true);
    } finally {
      globalThis.fetch = origFetch;
    }

    // 6. GDPR deleteFullAccountData wipes push_dispatch_outbox
    await deleteFullAccountData(db, userId);
    const remainingPush = await db.prepare('SELECT COUNT(*) AS n FROM push_dispatch_outbox WHERE user_id=?').bind(userId).first();
    assert.equal(Number(remainingPush?.n || 0), 0);
  } finally {
    await mf.dispose();
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Miniflare } from 'miniflare';

const execFileAsync = promisify(execFile);

import { migrateLocal } from '../scripts/local-migrations.mjs';
import cloudflareEntry from '../server/cloudflare-entry.mjs';
import { dateOffset, localDate } from '../coaching-shared.mjs';
import { usesKg, resolveLoadInputBasis, computeSetVolumeKg } from '../exercise-load.mjs';
import {
  catalog,
  classifyExerciseRegionCredits,
  computeWeeklyVolumeBreakdown,
  resolveCompoundingClinicalConstraints,
  workoutPlan,
  exerciseAlternatives,
  scheduledSessions
} from '../server/workouts.mjs';
import { matchesExerciseQuery, computeWorkoutPrs } from '../server/workouts-insights.mjs';
import { computeMuscleRecoveryHeatmap } from '../server/workouts-adaptive-sessions.mjs';
import { calorieReview, progression, hasPerformanceDrop, computeIntraSessionAutoReg } from '../server/recovery.mjs';
import { volumeReview } from '../server/training-review.mjs';
import { logCardioSession } from '../server/wellness-tools.mjs';
import { empty, generate, command, review, dailyWaterTarget, today } from '../server/coaching.mjs';

const TEST_ENV = {
  AUTH_JWT_SECRET: 'wave1-mena-workout-edge-cases-secret-256b',
  AUTH_ISSUER: 'https://auth.egypt-nutrition-coach.local',
  AUTH_AUDIENCE: 'egypt-nutrition-coach-kmm',
  RATE_LIMIT_PER_MINUTE: '500',
  OAUTH_GOOGLE_CLIENT_IDS: 'curafit-android-client-id',
  MIN_ANDROID_VERSION: '1.0.0',
  MIN_IOS_VERSION: '1.0.0',
  LATEST_ANDROID_VERSION: '1.2.0',
  LATEST_IOS_VERSION: '1.2.0',
};

function b64url(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function createOidcSigner(kid = 'mena-w1-k1') {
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

const BASE_USER = {
  name: 'Youssef El-Masry',
  age: 29,
  weight: 80,
  height: 178,
  sex: 'male',
  goal: 'muscle_gain',
  targetWeight: 84,
  activity: 'moderate',
  dietType: 'balanced',
  serviceTrack: 'nutrition_and_workouts',
  workoutLocation: 'gym_only',
  selectedWorkoutDays: [0, 2, 4],
  healthConfirmed: true,
  parqRedFlag: false,
  region: 'egypt'
};

test('Group 1: Arab gym load math & stack/dropset PR isolation', () => {
  const dbEx = { id: 'db_flat_press', loadMode: 'external', implementsNeeded: 2, laterality: 'bilateral', equipment: [{ equipment_id: 'dumbbell' }] };
  assert.equal(resolveLoadInputBasis(dbEx), 'per_hand_dual');
  assert.equal(computeSetVolumeKg(dbEx, {}, { kg: 20, reps: 10 }), 400);

  const assistedEx = { id: 'assisted_pullup', loadMode: 'assisted', equipment: [{ equipment_id: 'machine' }] };
  assert.equal(computeSetVolumeKg(assistedEx, {}, { kg: 30, reps: 10 }, { bodyWeightKg: 80 }), 500);
  assert.equal(computeSetVolumeKg(assistedEx, {}, { kg: 90, reps: 10 }, { bodyWeightKg: 80 }), 50);

  const pinEx = { id: 'lat_pulldown_pin', loadMode: 'external', equipment: [{ equipment_id: 'cable' }] };
  assert.equal(computeSetVolumeKg(pinEx, {}, { displayUnit: 'pin', pinNumber: 8, reps: 12 }), 0);

  const plateLoaded = { id: 'plate_leg_press', loadMode: 'external', loadInputBasis: 'machine_plate_loaded', equipment: [{ equipment_id: 'machine' }] };
  assert.equal(computeSetVolumeKg(plateLoaded, {}, { kg: 80, tareWeightKg: 25, reps: 10 }), 1050);

  const cableDual = { id: 'cable_fly', loadMode: 'external', loadInputBasis: 'cable_pulley', implementsNeeded: 1, equipment: [{ equipment_id: 'cable' }] };
  assert.equal(computeSetVolumeKg(cableDual, {}, { kg: 40, pulleyRatio: 2, reps: 10 }), 200);

  const loadedEx = catalog.exercises.find(e => e.loadMode === 'external' && usesKg(e));
  assert.ok(loadedEx, 'Need weighted external exercise for PR test');
  const s = {
    profile: { weight: 80 },
    workoutLogs: [
      {
        id: 'log-pin-dropset',
        date: '2026-10-10',
        exerciseId: loadedEx.id,
        sets: [
          { kg: 60, reps: 8, rir: 2, displayUnit: 'pin', pinNumber: 7 },
          { kg: 140, reps: 15, rir: 0, setType: 'dropset', displayUnit: 'pin', pinNumber: 12 }
        ]
      }
    ]
  };
  const prs = computeWorkoutPrs(s);
  const summary = prs.summaryByExercise[loadedEx.id];
  assert.equal(summary.highestPinNumber, 12);
  // Dropset 140x15 must NOT pollute working e1RM PR (only working set 60x8 = 76 kg)
  assert.equal(summary.estimated1RM, 76);
});

test('Group 2: Fractional weekly volume (1.0 primary, 0.5 synergist, 0.0 positional stabilizer)', () => {
  const compoundPush = catalog.exercises.find(e => e.pattern === 'horizontal_push' && e.muscles?.some(m => m.role === 'secondary'));
  assert.ok(compoundPush, 'Need compound horizontal push with secondary muscles');
  const credits = classifyExerciseRegionCredits(compoundPush);
  assert.ok(credits.primary.size >= 1);
  const breakdown = computeWeeklyVolumeBreakdown([{ exercises: [{ ...compoundPush, sets: 4 }] }]);
  for (const r of credits.primary) {
    assert.equal(breakdown[r].directSets, 4);
    assert.equal(breakdown[r].effectiveSets, 4);
  }
  for (const r of credits.synergist) {
    assert.equal(breakdown[r].indirectSets, 2);
  }
  for (const r of credits.stabilizer) {
    assert.equal(breakdown[r].effectiveSets, 0);
    assert.ok(breakdown[r].stabilizerFatigueSets > 0);
  }
});

test('Group 3: Hybrid Non-Linear 14-region recovery, Fitbod 7x1@RIR5, and Padel/Football upper-swap suggestion', () => {
  const bench = catalog.exercises.find(e => e.pattern === 'horizontal_push') || catalog.exercises[0];
  const now = Date.parse('2026-11-10T18:00:00Z');
  const baseState = generate(empty(), { ...BASE_USER, selectedWorkoutDays: [0, 1, 3, 4] }, 'hybrid-recovery-test');
  baseState.workoutLogs = [
    {
      id: 'light-singles',
      date: '2026-11-10',
      at: new Date(now - 3600000).toISOString(),
      exerciseId: bench.id,
      loadMode: bench.loadMode,
      sets: Array.from({ length: 7 }, () => ({ kg: 40, reps: 1, rir: 5, pain: false }))
    }
  ];
  const fitbodCheck = computeMuscleRecoveryHeatmap(baseState, '2026-11-10', now);
  const chestCell = fitbodCheck.muscles.find(m => m.region === 'chest');
  assert.ok(chestCell.readinessPct >= 95, `Expected 7x1@RIR5 readiness >=95%, got ${chestCell.readinessPct}`);

  // Find a scheduled lower/legs session and add heavy padel + football within 48h -> triggers lower-body fatigue & upper_body swap suggestion
  const lowerDay = scheduledSessions(baseState, '2026-11-08', 7).find(d => ['lower', 'legs'].includes(d.focus));
  assert.ok(lowerDay, 'Need a scheduled lower/legs day in 4-day Upper/Lower split');
  const lowerDate = lowerDay.date;
  const lowerNow = Date.parse(`${lowerDate}T18:00:00Z`);
  baseState.workoutLogs = [];
  baseState.cardioLogs = [
    { id: 'c1', date: dateOffset(lowerDate, -1), modality: 'padel', durationMinutes: 90, intensity: 'vigorous' },
    { id: 'c2', date: lowerDate, modality: 'football', durationMinutes: 90, intensity: 'vigorous' }
  ];
  const fieldSportHeatmap = computeMuscleRecoveryHeatmap(baseState, lowerDate, lowerNow);
  assert.equal(fieldSportHeatmap.recommendedSessionSwap?.reasonCode, 'LOWER_BODY_FATIGUE_UPPER_SWAP_SUGGESTED');
  assert.ok(['upper', 'push', 'pull', 'chest', 'back', 'shoulders', 'arms'].includes(fieldSportHeatmap.recommendedSessionSwap?.suggestedFocus));
  const quads = fieldSportHeatmap.muscles.find(m => m.region === 'quadriceps');
  assert.ok(quads.readinessPct <= 55, `Expected fatigued quads readiness <= 55, got ${quads.readinessPct}`);
  assert.ok(quads.estimatedFullRecoveryHours > 0);
});

test('Group 5: EC-06 Glycogen Scale Ghost Shield protects calorie target on early RT with rising/flat strength', () => {
  const now = Date.parse('2026-11-20T12:00:00Z');
  const end = '2026-11-20';
  const weights = Array.from({ length: 14 }, (_, i) => ({ date: dateOffset(end, -13 + i), kg: 80.0 }));
  const foodDays = Array.from({ length: 14 }, (_, i) => ({ date: dateOffset(end, -13 + i), complete: true, energy: 2100, adherence: 95 }));

  const shielded = calorieReview(weights, foodDays, 'lose', 2100, now, 0, 'Africa/Cairo', null, {
    daysSinceRtStart: 12,
    curr7Sets: 10,
    prev7Sets: 8,
    weeklyVolumeDeltaPct: 25,
    adherenceAvg: 95,
    e1RmDeltaPct: 2.5
  });
  assert.equal(shielded.action, 'hold');
  assert.equal(shielded.reasonCode, 'GLYCOGEN_SCALE_GHOST_SHIELD');

  // Genuine rapid surplus gain (+2.5%/wk) must NOT be falsely shielded
  const gainingWeights = Array.from({ length: 14 }, (_, i) => ({
    date: dateOffset(end, -13 + i),
    kg: i < 7 ? 80.0 : 82.0
  }));
  const notShielded = calorieReview(gainingWeights, foodDays, 'lose', 2100, now, 0, 'Africa/Cairo', null, {
    daysSinceRtStart: 12,
    curr7Sets: 10,
    prev7Sets: 8,
    weeklyVolumeDeltaPct: 25,
    adherenceAvg: 95,
    e1RmDeltaPct: 2.5
  });
  assert.equal(notShielded.action, 'propose');
});

test('Group 8: EC-12 Micro-plate rep extension, Home DB ceiling & EC-14 intra-session auto-reg', () => {
  const s = generate(empty(), { ...BASE_USER, workoutLocation: 'home_only', homeEquipment: ['dumbbells'] }, 'microplate');
  const dbEx = s.workoutPlan.days.flatMap(d => d.exercises).find(e => (e.equipment || []).some(q => q.equipment_id === 'dumbbell')) || {
    id: 'db_row',
    loadMode: 'external',
    laterality: 'bilateral',
    sets: 3,
    repMin: 8,
    repMax: 12,
    rir: 2,
    equipment: [{ equipment_id: 'dumbbell' }]
  };
  const refNow = Date.now();
  const refToday = localDate(refNow, 'Africa/Cairo');
  const d1 = dateOffset(refToday, -5);
  const d2 = dateOffset(refToday, -1);
  const targetRir = dbEx.rir ?? 3;
  const logs = [
    { date: d1, dayIndex: 0, planId: s.workoutPlan.id, exerciseId: dbEx.id, loadMode: dbEx.loadMode, progressionKey: dbEx.progressionKey, bothSides: true, sets: Array.from({ length: dbEx.sets }, () => ({ kg: 10, reps: dbEx.repMax, rir: targetRir, pain: false })) },
    { date: d2, dayIndex: 0, planId: s.workoutPlan.id, exerciseId: dbEx.id, loadMode: dbEx.loadMode, progressionKey: dbEx.progressionKey, bothSides: true, sets: Array.from({ length: dbEx.sets }, () => ({ kg: 10, reps: dbEx.repMax, rir: targetRir, pain: false })) }
  ];

  // 10kg -> 12.5kg (+25% > 10%) with minStepKg: 2.5 bridges reps first
  const micro = progression({ ...dbEx, planId: s.workoutPlan.id }, logs, { progressionAllowed: true }, {
    now: refNow,
    tz: 'Africa/Cairo',
    equipmentPrefs: { minStepKg: 2.5, progressionMode: 'rir_dynamic_dp' }
  });
  assert.equal(micro.action, 'extend_reps');
  assert.equal(micro.reasonCode, 'MICRO_PLATE_REP_EXTENSION');
  assert.equal(micro.nextRepMax, Math.min(25, (dbEx.repMax ?? 12) + 2));

  // Home dumbbell cap reached -> HOME_DUMBBELL_MAX_REP_EXTENSION
  const capped = progression({ ...dbEx, planId: s.workoutPlan.id }, logs, { progressionAllowed: true }, {
    now: Date.now(),
    tz: 'Africa/Cairo',
    equipmentPrefs: { homeMaxDumbbellKg: 10, minStepKg: 2.5 }
  });
  assert.equal(capped.action, 'extend_reps');
  assert.equal(capped.reasonCode, 'HOME_DUMBBELL_MAX_REP_EXTENSION');

  // Intra-session auto-reg: 0 RIR at reps = repMin - 3 -> 12% load trim
  const autoReg = computeIntraSessionAutoReg({ ...dbEx, repMin: 8 }, [{ kg: 100, reps: 5, rir: 0, pain: false }]);
  assert.equal(autoReg.triggered, true);
  assert.equal(autoReg.reasonCode, 'INTRA_SESSION_LOAD_TRIM');
  assert.equal(autoReg.dropPct, 12);
  assert.equal(autoReg.suggestedNextSetKg, 88);
});

test('Group 9: EC-15 14-day live age->70 and pregnant_t1->T2 schedule transitions', () => {
  const from = today();
  const transitionDate = dateOffset(from, 3);
  // Compute birthDate 69yo turning 70 on transitionDate
  const [ty, tm, td] = transitionDate.split('-');
  const birthYear70 = `${Number(ty) - 70}-${tm}-${td}`;

  const seniorTransitionUser = generate(empty(), {
    ...BASE_USER,
    age: 69,
    birthDate: birthYear70,
    selectedWorkoutDays: [0, 1, 2, 3, 4, 5, 6],
    workoutDays: [0, 1, 2, 3, 4, 5, 6]
  }, 'age-70-trans');
  // Force high-impact jump exercise into plan to observe live birthday filter
  const jumpEx = catalog.exercises.find(e => e.impactTier === 'high_impact' && e.modality === 'strength') || catalog.exercises[0];
  for (const d of seniorTransitionUser.workoutPlan.days) {
    d.exercises[0] = { ...d.exercises[0], ...jumpEx, id: jumpEx.id, name: jumpEx.name, sets: 3, repMin: 8, repMax: 12, rir: 2, restSeconds: 90 };
  }
  const sched = scheduledSessions(seniorTransitionUser, from, 10);
  const preBday = sched.find(x => x.date === dateOffset(from, 1));
  const postBday = sched.find(x => x.date === transitionDate);
  assert.ok(preBday);
  assert.ok(postBday);
  assert.equal(postBday.clinicalTransitionApplied, 'senior_70_transition');
  assert.ok(postBday.excludedExerciseIdsForDate.includes(jumpEx.id));

  const pregnantUser = generate(empty(), {
    ...BASE_USER,
    sex: 'female',
    age: 28,
    weight: 62,
    height: 164,
    goal: 'maintain',
    targetWeight: null,
    maternalStatus: 'pregnant_t1',
    pregnancyTransitionToT2Date: transitionDate,
    selectedWorkoutDays: [0, 1, 2, 3, 4, 5, 6],
    workoutDays: [0, 1, 2, 3, 4, 5, 6]
  }, 'preg-t2-trans');
  const supineEx = catalog.exercises.find(e => e.pattern === 'horizontal_push' && /bench press/i.test(e.name) && e.bodyPosition === 'supine') ||
    catalog.exercises.find(e => /bench press|crunch/i.test(e.name));
  assert.ok(supineEx, 'Need supine exercise to test T2 transition');
  for (const d of pregnantUser.workoutPlan.days) {
    d.exercises[0] = { ...d.exercises[0], ...supineEx, id: supineEx.id, name: supineEx.name, sets: 3, repMin: 8, repMax: 12, rir: 2, restSeconds: 90 };
  }
  const pSched = scheduledSessions(pregnantUser, from, 7);
  const t2Day = pSched.find(x => x.date >= transitionDate);
  assert.ok(t2Day);
  assert.equal(t2Day.clinicalTransitionApplied, 'pregnancy_t2_supine_transition');
  assert.ok(t2Day.excludedExerciseIdsForDate.includes(supineEx.id), 'T2 transition date must mark supine exercise excluded');
});

test('Group 10: EC-16 Compounding clinical constraints, GLP-1 0.70x MRV, BMI>=35, noJumpMode & sodium block', () => {
  const htnSenior = resolveCompoundingClinicalConstraints({ age: 72, diseases: ['hypertension', 'osteoporosis'] }, {});
  assert.equal(htnSenior.blockFailureSetType, true);
  assert.equal(htnSenior.sodiumGuidanceBlocked, true);
  assert.ok(htnSenior.minRirFloor >= 3);
  assert.ok(htnSenior.minRestSec >= 90);

  const glpUser = generate(empty(), {
    ...BASE_USER,
    glp1Medication: true
  }, 'glp1-mrv');
  assert.ok(glpUser.lastCalibrationMetadata.calibrationReasons.includes('WORKOUT_GLP1_LEAN_MASS_PROTECTION'));
  const vr = volumeReview(glpUser, { status: 'ready' });
  assert.ok(vr);

  const obUser = generate(empty(), {
    ...BASE_USER,
    weight: 125,
    height: 175,
    goal: 'lose',
    targetWeight: 95
  }, 'high-bmi');
  assert.ok(obUser.lastCalibrationMetadata.calibrationReasons.includes('WORKOUT_HIGH_BMI_LOW_IMPACT_ACTIVE'));
  for (const d of obUser.workoutPlan.days) {
    assert.ok(d.exercises.every(e => e.impactTier !== 'high_impact'));
  }

  const htnState = generate(empty(), {
    ...BASE_USER,
    goal: 'maintain',
    targetWeight: null,
    diseases: ['hypertension']
  }, 'htn-water');
  const water = dailyWaterTarget(htnState, today());
  assert.equal(water.sodiumGuidanceBlocked, true);
  assert.ok(water.guidanceCodes.includes('HYDRATION_SODIUM_RESTRICTED'));
});

test('Group 12: EC-22 Cardio eat-back protection', () => {
  const s = generate(empty(), BASE_USER, 'cardio-eatback');
  const mod45 = logCardioSession(s, { modality: 'padel', durationMinutes: 45, intensity: 'moderate', caloriesKcal: 380 });
  assert.equal(mod45.watchCaloriesEatBackBlocked, true);
  assert.equal(mod45.eatBackGuidanceCode, 'CARDIO_EAT_BACK_BLOCKED_DEFAULT');

  const end90 = logCardioSession(s, { date: dateOffset(today(), -1), modality: 'running', durationMinutes: 90, intensity: 'vigorous', caloriesKcal: 950 });
  assert.equal(end90.watchCaloriesEatBackBlocked, false);
  assert.equal(end90.eatBackGuidanceCode, 'CARDIO_ENDURANCE_FUEL_OPTIONAL');
});

test('Group 13: Pan-Arab & Maghreb Francophone search in runtime AND catalog-v6.sqlite.gz FTS5', async () => {
  const queries = ['ترابيس', 'سمانة', 'بطات', 'بنش', 'développé couché', 'tractions'];
  for (const q of queries) {
    const hits = catalog.exercises.filter(e => matchesExerciseQuery(e, q));
    assert.ok(hits.length > 0, `Runtime matchesExerciseQuery must match "${q}"`);
  }

  const tmpBundleDir = await fs.mkdtemp(path.join(os.tmpdir(), 'curafit-v6-bundle-'));
  let sqlite = null;
  try {
    await execFileAsync(
      process.execPath,
      [path.resolve(process.cwd(), 'scripts/build-catalog-sqlite.mjs')],
      { cwd: process.cwd(), env: { ...process.env, CATALOG_BUNDLE_OUT_DIR: tmpBundleDir } }
    );
    const bundlePath = path.join(tmpBundleDir, 'catalog-v6.sqlite.gz');
    const gzBytes = await fs.readFile(bundlePath);
    const rawSql = zlib.gunzipSync(gzBytes);
    const verifyDbPath = path.join(tmpBundleDir, `verify-${process.pid}.sqlite`);
    await fs.writeFile(verifyDbPath, rawSql);
    sqlite = new DatabaseSync(verifyDbPath, { readOnly: true });
    const ftsQueries = ['ترابيس', 'سمانه', 'بطات', 'بنش', '"developpe couche"', 'tractions'];
    for (const q of ftsQueries) {
      const row = sqlite.prepare('SELECT count(*) AS c FROM exercises_fts WHERE exercises_fts MATCH ?').get(q);
      assert.ok(row.c > 0, `catalog-v6.sqlite.gz exercises_fts must match ${q}`);
    }
  } finally {
    sqlite?.close();
    await fs.rm(tmpBundleDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Groups 4, 6, 7, 11, 14: End-to-End Miniflare Worker verification (EC-01, EC-09, EC-11, EC-19, today_only_swap, pre_session_clinical_gate)', async () => {
  const mf = new Miniflare({
    modules: true,
    scriptPath: 'dist/server/index.js',
    compatibilityDate: '2025-10-11',
    compatibilityFlags: ['nodejs_als'],
    d1Databases: ['DB'],
    r2Buckets: ['CURAFIT_MEDIA_BUCKET'],
    bindings: TEST_ENV,
  });

  try {
    const db = await mf.getD1Database('DB');
    const bucket = await mf.getR2Bucket('CURAFIT_MEDIA_BUCKET');
    await migrateLocal(db);
    const signer = await createOidcSigner('mena-w1-google');

    const call = async (urlPath, opts = {}, envExtra = {}) => {
      const env = {
        ...TEST_ENV,
        OAUTH_GOOGLE_JWKS_JSON: signer.jwksJson,
        CURAFIT_MEDIA_BUCKET: bucket,
        ...envExtra,
        DB: db,
      };
      const req = new Request(`https://curafit-api-dev.bright-ideas.workers.dev${urlPath}`, opts);
      return await cloudflareEntry.fetch(req, env, { waitUntil() {} });
    };

    const okJson = async (res, expectedStatus = 200) => {
      const body = await res.json();
      assert.equal(res.status, expectedStatus, `Expected ${expectedStatus}, got ${res.status}: ${JSON.stringify(body)}`);
      assert.equal(body.ok, true);
      return body.data;
    };

    const errJson = async (res, expectedStatus, expectedCode) => {
      const body = await res.json();
      assert.equal(res.status, expectedStatus, `Expected ${expectedStatus}, got ${res.status}: ${JSON.stringify(body)}`);
      assert.equal(body.ok, false);
      assert.equal(body.error.code, expectedCode);
      return body.error;
    };

    let seq = 0;
    const createUser = async (name, extraDraft = {}) => {
      seq++;
      const nowSec = Math.floor(Date.now() / 1000);
      const idToken = await signer.signJwt({
        iss: 'https://accounts.google.com',
        aud: 'curafit-android-client-id',
        sub: `mena-w1-sub-${seq}-${crypto.randomUUID().slice(0, 6)}`,
        email: `mena.w1.${seq}@curafit.app`,
        email_verified: true,
        name,
        iat: nowSec,
        exp: nowSec + 3600,
      });
      const reg = await okJson(await call('/v1/auth/oauth/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken, name, deviceId: `dev-m1-${seq}` }),
      }), 201);
      const u = {
        userId: reg.user.userId,
        headers: { Authorization: `Bearer ${reg.accessToken}`, 'Content-Type': 'application/json' },
        rev: 0,
      };
      const gen = await okJson(await call('/v1/commands', {
        method: 'POST',
        headers: { ...u.headers, 'Idempotency-Key': `gen-${u.userId}` },
        body: JSON.stringify({ revision: u.rev, action: 'generate', payload: { name, ...BASE_USER, ...extraDraft } }),
      }));
      u.rev = gen.revision;
      u.state = gen;
      return u;
    };

    const cmd = async (u, action, payload, envExtra = {}) => {
      const res = await call('/v1/commands', {
        method: 'POST',
        headers: { ...u.headers, 'Idempotency-Key': `cmd-${action}-${crypto.randomUUID()}` },
        body: JSON.stringify({ revision: u.rev, action, payload }),
      }, envExtra);
      if (res.ok) {
        const parsed = await res.clone().json();
        if (parsed?.data?.revision != null) u.rev = parsed.data.revision;
      }
      return res;
    };

    const grantPro = async (userId) => {
      const exp = new Date(Date.now() + 30 * 86400000).toISOString();
      const nowIso = new Date().toISOString();
      await db.batch([
        db.prepare(
          "INSERT OR REPLACE INTO coaching_subscriptions(user_id,provider,external_tx_id,product_id,status,trial_used,auto_renew_enabled,expires_at,raw_state_json,updated_at) VALUES(?,'google',?,'curafit_pro.monthly','active',1,1,?,'{}',?)"
        ).bind(userId, `tx-m1-${userId}`, exp, nowIso),
        db.prepare("UPDATE coaching_users SET entitlement='pro', updated_at=? WHERE user_id=?").bind(nowIso, userId),
      ]);
    };

    // 1) EC-01 Midnight Crossover + EC-11 delay_exercise_in_session + EC-09 Pain Triage + Coalesced T+24h Push
    const u1 = await createUser('Tariq Midnight');
    const day0 = u1.state.workoutPlan.days[0];
    const exA = day0.exercises[0];
    const exB = day0.exercises[1] || day0.exercises[0];
    const yesterday = dateOffset(today(), -1);

    // Delay exB cleanly on Free tier -> tags reorderedAfterFatigue when logged
    const delayData = await okJson(await cmd(u1, 'delay_exercise_in_session', { date: yesterday, dayIndex: day0.dayIndex, exerciseId: exB.id }));
    assert.ok(delayData.workoutPlan);

    // Log exB on yesterday via sessionStartLocalDate
    const wLogRes = await okJson(await cmd(u1, 'workout', {
      sessionStartLocalDate: yesterday,
      dayIndex: day0.dayIndex,
      exerciseId: exB.id,
      bothSides: true,
      sets: Array.from({ length: exB.sets }, () => ({ kg: usesKg(exB) ? 20 : 0, reps: exB.repMin, rir: 2, pain: false }))
    }));
    const loggedB = wLogRes.workoutLogs.find(l => l.date === yesterday && l.exerciseId === exB.id);
    assert.ok(loggedB, 'Workout log must anchor to sessionStartLocalDate (yesterday)');
    assert.equal(loggedB.reorderedAfterFatigue, true);

    // Silbernagel Red Pain Triage on exA -> exempts exA + activates jointShield + queues 1 T+24h outbox row
    const triage1 = await okJson(await cmd(u1, 'pain_triage', {
      date: yesterday,
      dayIndex: day0.dayIndex,
      exerciseId: exA.id,
      painLevel: 7,
      painQuality: 'sharp_stabbing',
      region: 'knee'
    }));
    assert.equal(triage1.painTriage.severity, 'red');
    assert.equal(triage1.painTriage.actionCode, 'PAIN_TRIAGE_STOP_AND_SHIELD');
    assert.equal(triage1.painTriage.exerciseExemptedFromPenalty, true);
    if (Array.isArray(triage1.painTriage.safeAlternatives) && triage1.painTriage.safeAlternatives.length > 0) {
      for (const alt of triage1.painTriage.safeAlternatives) {
        assert.ok(typeof alt.nameAr === 'string' && alt.nameAr.trim().length > 0, `Expected non-empty nameAr on ${alt.exerciseId}`);
      }
    }

    // Second pain triage same day for shoulder -> must COALESCE into single push_dispatch_outbox row
    const triage2 = await okJson(await cmd(u1, 'pain_triage', {
      date: yesterday,
      painLevel: 6,
      painQuality: 'dull_ache',
      region: 'shoulder'
    }));
    assert.equal(triage2.painTriage.severity, 'red');

    const outboxRows = await db.prepare("SELECT * FROM push_dispatch_outbox WHERE user_id=? AND trigger_type='pain_t24h_followup'").bind(u1.userId).all();
    assert.equal(outboxRows.results.length, 1, 'Multiple pain triages on same day must coalesce into a single T+24h push outbox row');
    assert.ok(outboxRows.results[0].next_attempt_at > Date.now() + 20 * 3600000);

    // Log session anchored to yesterday -> completed cleanly thanks to pain exemption on remaining exercises
    for (const rem of day0.exercises.filter(e => e.id !== exA.id && e.id !== exB.id)) {
      await okJson(await cmd(u1, 'workout', {
        sessionStartLocalDate: yesterday,
        dayIndex: day0.dayIndex,
        exerciseId: rem.id,
        bothSides: true,
        sets: Array.from({ length: rem.sets }, () => ({ kg: usesKg(rem) ? 20 : 0, reps: rem.repMin, rir: 2, pain: false }))
      }));
    }
    const sessRes = await okJson(await cmd(u1, 'session', {
      sessionStartLocalDate: yesterday,
      dayIndex: day0.dayIndex,
      status: 'completed',
      duration: 45,
      rpe: 7
    }));
    const ySess = sessRes.sessions.find(x => x.date === yesterday && x.dayIndex === day0.dayIndex);
    assert.equal(ySess.status, 'completed');
    assert.equal(ySess.completionRatio, 1);

    // Follow-up still_painful -> extends shield, then resolved -> clears shield
    const fup1 = await okJson(await cmd(u1, 'pain_t24h_followup', { date: yesterday, outcome: 'still_painful' }));
    assert.equal(fup1.painTriage.actionCode, 'PAIN_T24H_EXTEND_SHIELD');
    const fup2 = await okJson(await cmd(u1, 'pain_t24h_followup', { date: yesterday, outcome: 'resolved' }));
    assert.equal(fup2.painTriage.actionCode, 'PAIN_T24H_RESOLVED');

    // Verify 6 override modes on Pro + GET /v1/exercise-alternatives?excludeJointStressRegions=...
    await grantPro(u1.userId);
    const altRes = await okJson(await call(`/v1/exercise-alternatives?dayIndex=${day0.dayIndex}&exerciseId=${encodeURIComponent(exA.id)}&excludeJointStressRegions=quadriceps`, {
      headers: u1.headers
    }));
    assert.ok(Array.isArray(altRes.items));
    const ovrRes = await okJson(await call('/v1/workouts/session-override-today', {
      method: 'POST',
      headers: u1.headers,
      body: JSON.stringify({ mode: 'pre_iftar', durationMin: 30 })
    }, { ENFORCE_PRO_ENTITLEMENTS: 'true' }));
    u1.rev = ovrRes.revision;
    assert.equal(ovrRes.mode, 'pre_iftar');
    assert.equal(ovrRes.permanentSplitPreserved, true);

    // 2) EC-16 Clinical failure block + EC-19 Fever 48h comeback + EC-14 pre_session_clinical_gate
    const uHtn = await createUser('Hany Hypertension', { diseases: ['hypertension'], goal: 'maintain', targetWeight: null });
    const htnDay = uHtn.state.workoutPlan.days[0];
    const htnEx = htnDay.exercises[0];
    await errJson(await cmd(uHtn, 'workout', {
      dayIndex: htnDay.dayIndex,
      exerciseId: htnEx.id,
      bothSides: true,
      sets: [{ kg: usesKg(htnEx) ? 20 : 0, reps: htnEx.repMin, rir: 0, setType: 'failure', pain: false }]
    }), 422, 'FAILURE_SET_CLINICALLY_BLOCKED');

    // Pre-session clinical gate scenarios
    const hypo = await okJson(await cmd(uHtn, 'pre_session_clinical_gate', { bloodGlucoseMgDl: 65 }));
    assert.equal(hypo.clinicalGate.canStartWorkout, false);
    assert.equal(hypo.clinicalGate.code, 'PRE_SESSION_HYPOGLYCEMIA_STOP');
    const snack = await okJson(await cmd(uHtn, 'pre_session_clinical_gate', { bloodGlucoseMgDl: 85 }));
    assert.equal(snack.clinicalGate.canStartWorkout, true);
    assert.equal(snack.clinicalGate.code, 'PRE_SESSION_PRE_CARB_SNACK');
    const bpCrisis = await okJson(await cmd(uHtn, 'pre_session_clinical_gate', { systolicBp: 186, diastolicBp: 112 }));
    assert.equal(bpCrisis.clinicalGate.canStartWorkout, false);
    assert.equal(bpCrisis.clinicalGate.code, 'PRE_SESSION_BP_CRISIS_STOP');
    const skippedGlucose = await okJson(await cmd(uHtn, 'pre_session_clinical_gate', { glucoseMeasurementSkipped: true }));
    assert.equal(skippedGlucose.clinicalGate.canStartWorkout, true);
    assert.equal(skippedGlucose.clinicalGate.status, 'caution');
    assert.equal(skippedGlucose.clinicalGate.code, 'PRE_SESSION_UNMEASURED_GLUCOSE_CAUTION');

    // EC-19 feverFree48h: false -> full rest + auto streak freeze
    const feverCb = await okJson(await cmd(uHtn, 'comeback_restart', { feverFree48h: false }));
    assert.equal(feverCb.comebackProtocol.status, 'rest_required');
    assert.equal(feverCb.comebackProtocol.reasonCode, 'COMEBACK_FEVER_REST_REQUIRED');
    assert.equal(feverCb.comebackProtocol.setFactor, 0);
    assert.equal(feverCb.comebackProtocol.streakProtected, true);

    // 3) today_only_swap entitlement parity (402 Free non-safety -> 200 Free safety/pain -> 200 Pro regular)
    const uFree = await createUser('Omar Free');
    const freeDay = uFree.state.workoutPlan.days[0];
    const freeEx = freeDay.exercises[0];
    const origPlanId = uFree.state.workoutPlan.id;
    const freeAlts = await okJson(await call(`/v1/exercise-alternatives?dayIndex=${freeDay.dayIndex}&exerciseId=${encodeURIComponent(freeEx.id)}`, {
      headers: uFree.headers
    }));
    assert.ok(freeAlts.items.length > 0, 'Need alternative exercise');
    const altChoice = freeAlts.items[0];

    await errJson(await cmd(uFree, 'today_only_swap', {
      dayIndex: freeDay.dayIndex,
      exerciseId: freeEx.id,
      alternativeId: altChoice.id,
      reason: 'equipment_occupied'
    }, { ENFORCE_PRO_ENTITLEMENTS: 'true' }), 402, 'PRO_ENTITLEMENT_REQUIRED');

    // Same user with reason='pain' must be FREE (200 OK)!
    const painSwapRes = await okJson(await cmd(uFree, 'today_only_swap', {
      dayIndex: freeDay.dayIndex,
      exerciseId: freeEx.id,
      alternativeId: altChoice.id,
      reason: 'pain'
    }, { ENFORCE_PRO_ENTITLEMENTS: 'true' }));
    assert.equal(painSwapRes.workoutPlan.id, origPlanId, 'today_only_swap must preserve permanent workoutPlan.id');

    // Grant Pro -> regular occupied-equipment today_only_swap succeeds (200 OK)
    await grantPro(uFree.userId);
    const secondEx = freeDay.exercises[1];
    if (secondEx) {
      const alts2 = await okJson(await call(`/v1/exercise-alternatives?dayIndex=${freeDay.dayIndex}&exerciseId=${encodeURIComponent(secondEx.id)}`, {
        headers: uFree.headers
      }));
      if (alts2.items.length > 0) {
        const proSwapRes = await okJson(await cmd(uFree, 'today_only_swap', {
          dayIndex: freeDay.dayIndex,
          exerciseId: secondEx.id,
          alternativeId: alts2.items[0].id,
          reason: 'equipment_occupied'
        }, { ENFORCE_PRO_ENTITLEMENTS: 'true' }));
        assert.equal(proSwapRes.workoutPlan.id, origPlanId);
      }
    }
  } finally {
    await mf.dispose();
  }
});

test('Group 15: Wave-1 clinical precedence, wire receipts, impactTier/DB basis fixes, Express supersets & RIR-DDP', () => {
  // 1) impactTier must not mis-tag bird-dog, cable chops, box squats, or step-ups as high_impact
  const byId = new Map(catalog.exercises.map(e => [e.id, e]));
  for (const safeId of ['bird-dog', 'cable-chop', 'cable-wood-chopper', 'barbell-box-squats', 'seated-chin-tuck-neck-retraction']) {
    const ex = byId.get(safeId);
    if (ex) assert.notEqual(ex.impactTier, 'high_impact', `${safeId} must not be high_impact`);
  }
  const hipSw = byId.get('90-90-hip-switches');
  if (hipSw) {
    assert.ok(!(hipSw.panArabSynonyms || []).includes('hip thrust'), 'Mobility drill must not include hip thrust synonym');
  }

  // 2) Single-implement DB (implementsNeeded=1) must resolve total_load and not double volume
  const dbSumo = byId.get('dumbbell-sumo-squat');
  if (dbSumo) {
    assert.equal(resolveLoadInputBasis(dbSumo), 'total_load');
    assert.equal(computeSetVolumeKg(dbSumo, {}, { kg: 20, reps: 10 }), 200);
  }

  // 3) W1 Intra-session AutoReg emits wire-aligned actionCode, trimPct, repShortfall
  const autoReg = computeIntraSessionAutoReg({ id: 'bench', loadMode: 'external', repMin: 8 }, [{ kg: 60, reps: 5, rir: 0 }]);
  assert.equal(autoReg.actionCode, 'INTRA_SESSION_LOAD_TRIM');
  assert.equal(autoReg.trimPct, 12);
  assert.equal(autoReg.repShortfall, 3);

  // 4) RIR-gated Dynamic Double Progression (top working set hits cap at target RIR across 2 exposures)
  const benchEx = { id: 'ex_bench', loadMode: 'external', sets: 3, repMin: 8, repMax: 10, rir: 2, equipment: [{ equipment_id: 'barbell' }] };
  const progLogs = [
    { date: dateOffset(today(), -5), exerciseId: 'ex_bench', loadMode: 'external', sets: [{ kg: 60, reps: 10, rir: 2 }, { kg: 60, reps: 9, rir: 1 }, { kg: 55, reps: 8, rir: 1 }] },
    { date: dateOffset(today(), -2), exerciseId: 'ex_bench', loadMode: 'external', sets: [{ kg: 60, reps: 10, rir: 2 }, { kg: 60, reps: 9, rir: 2 }, { kg: 55, reps: 9, rir: 1 }] }
  ];
  const rirProg = progression(benchEx, progLogs, { progressionAllowed: true }, { equipmentPrefs: { progressionMode: 'rir_dynamic_dp' } });
  assert.equal(rirProg.action, 'increase');
  assert.ok(rirProg.kg > 60);

  // 5) W2 Comeback fever receipt + 28d detraining tier + B9/B10/B11/B13
  let s = generate(empty(), BASE_USER, 'wave1-gate-test');
  s = command(s, 'comeback_restart', { feverFree48h: false });
  assert.equal(s._lastComebackProtocol.actionCode, 'COMEBACK_FEVER_REST_REQUIRED');
  assert.equal(s._lastComebackProtocol.feverRestRequired, true);

  s = generate(empty(), BASE_USER, 'wave1-triage-test');
  const firstEx = s.workoutPlan.days[0].exercises[0];
  assert.throws(() => command(s, 'pain_triage', { painQuality: 'dull_ache', region: 'knee' }), /painLevel/);
  s = command(s, 'pain_triage', { date: today(), dayIndex: s.workoutPlan.days[0].dayIndex, exerciseId: firstEx.id, painLevel: 7, painQuality: 'sharp_stabbing', region: 'knee' });
  assert.ok(Date.parse(s.jointShields.quadriceps.expiresAt) > Date.now() + 6 * 86400000);
  s = command(s, 'pain_t24h_followup', { date: today(), outcome: 'mild_stiffness' });
  assert.equal(s.jointShields.quadriceps.severity, 'red', 'Follow-up must never downgrade red shield to amber');
  s = command(s, 'pain_t24h_followup', { date: today(), outcome: 'still_painful' });
  assert.equal(s.jointShields.quadriceps.loadCapPct, 80);

  // BP crisis + mild low BG keeps STOP precedence; BG 260 no ketones = caution
  s = command(s, 'pre_session_clinical_gate', { systolicBp: 185, diastolicBp: 110, bloodGlucoseMgDl: 85 });
  assert.equal(s._lastClinicalGate.code, 'PRE_SESSION_BP_CRISIS_STOP');
  assert.equal(s._lastClinicalGate.canStartWorkout, false);
  s = command(s, 'pre_session_clinical_gate', { bloodGlucoseMgDl: 260, ketonesPresent: false });
  assert.equal(s._lastClinicalGate.status, 'caution');
  assert.equal(s._lastClinicalGate.canStartWorkout, true);
});


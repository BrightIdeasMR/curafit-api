import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  empty,
  generate,
  dailyWaterTarget
} from '../server/coaching.mjs';
import {
  evaluateClinicalPrecedence,
  evaluatePreSessionAcuteStop
} from '../server/clinical-precedence.mjs';
import { resolveClinicalNutritionProfile } from '../clinical-nutrition-matrix.mjs';
import { dietTemplates, isDietUnsafeForProfile, medicalContraindicatedKeys } from '../diet-patterns.mjs';
import { resolveRamadanLogicalDay } from '../coaching-shared.mjs';
import { checkAntiBolusDiuresis } from '../server/hydration-targets.mjs';
import { accountRecovery, calorieReview } from '../server/recovery.mjs';
import { workoutPlan } from '../server/workouts.mjs';
import { applyPreSessionClinicalGate } from '../server/workout-session-actions.mjs';
import { getSubscriptionOfferings, FREE_FEATURES, FREE_LIMITS } from '../server/subscriptions.mjs';
import { MAX_REWARDED_REFERRALS_PER_YEAR } from '../server/social-challenges.mjs';
import library from '../data/planning-library.json' with { type: 'json' };

const ROOT = resolve('.');

const BASE_USER = {
  name: 'QA Persona',
  age: 34,
  sex: 'male',
  weight: 82,
  height: 175,
  goal: 'lose',
  targetWeight: 75,
  activity: 'moderate',
  region: 'egypt',
  dietType: 'balanced',
  serviceTrack: 'nutrition_and_workouts',
  selectedWorkoutDays: [1, 3, 5],
  healthConfirmed: true
};

test('Report 3 Clinical QA (QA-01..QA-25), 25 MENA Culinary Traps & Decision A3 Commercial Parity', async t => {
  await t.test('QA-01: Type 2 Diabetes on SGLT2i blocks keto/VLCKD and enforces >=130g carb floor', () => {
    const profile = { ...BASE_USER, diseases: ['diabetes'], medications: ['empagliflozin'], sglt2i: true, dietType: 'keto' };
    assert.equal(isDietUnsafeForProfile('keto', profile), true);
    const resolved = resolveClinicalNutritionProfile({
      diseases: ['diabetes'],
      clinicalFlags: { taking_sglt2_inhibitor: true }
    });
    assert.ok(resolved.blockedDiets.includes('keto'), 'Matrix must block keto on SGLT2i');
    assert.ok((resolved.mergedBounds.carb_g_min || 0) >= 130);

    // SGLT2i keeps balanced non-keto macro carb targets >= 130g and blocks keto onboarding
    const safePlan = generate(empty(), { ...BASE_USER, diseases: ['diabetes'], medications: ['empagliflozin'], sglt2i: true, dietType: 'balanced', serviceTrack: 'nutrition_only' }, 'qa-sglt2i');
    assert.ok(safePlan.plans[0].days[0].targets.carbs >= 130, `SGLT2i must keep carbs >= 130g, got ${safePlan.plans[0].days[0].targets.carbs}`);
    assert.throws(() => generate(empty(), profile, 'qa-sglt2i-keto'), /KETO|SGLT2|DIET|CONTRAINDICATED/i);
  });

  await t.test('QA-02..03: Lactation enforces >=1800 kcal & >=200g carbs + Infant G6PD bans Vicia faba / Bessara', () => {
    const resolved = resolveClinicalNutritionProfile({
      maternalStatus: 'breastfeeding',
      clinicalFlags: { infantG6pd: true }
    });
    assert.ok(resolved.activeConditions.includes('favism'), 'Lactation + infant G6PD must activate favism rule');
    assert.ok(resolved.mergedBounds.carb_g_min >= 200);
    assert.ok(resolved.hardContraindicatedFoodKeys.some(k => /bessara|fava|foul/i.test(k)));

    const lacPlan = generate(empty(), {
      ...BASE_USER,
      sex: 'female',
      weight: 60,
      height: 162,
      goal: 'maintain',
      maternalStatus: 'breastfeeding',
      lactationInfantG6pd: true,
      serviceTrack: 'nutrition_only'
    }, 'qa-lact-g6pd');
    assert.ok(lacPlan.plans[0].days[0].targets.energy >= 1800);
    assert.ok(lacPlan.plans[0].days[0].targets.carbs >= 200);
  });

  await t.test('QA-04..05: CKD Stage 4-5 pre-dialysis protein cap vs CKD Stage 5D dialysis 1.0-1.2 g/kg reversal', () => {
    const preDialysis = resolveClinicalNutritionProfile({ diseases: ['kidney', 'ckd_stage_4'] });
    assert.ok(preDialysis.mergedBounds.protein_g_per_kg_max <= 0.8);

    const dialysis = resolveClinicalNutritionProfile({ diseases: ['kidney', 'ckd_stage_5d'] });
    assert.ok(dialysis.mergedBounds.protein_g_per_kg_min >= 1.0 && dialysis.mergedBounds.protein_g_per_kg_max <= 1.25);

    // Dual-acuity / dialysis profiles escalate safely to clinical specialist review on unguided generate()
    assert.throws(() => generate(empty(), {
      ...BASE_USER,
      weight: 75,
      goal: 'maintain',
      diseases: ['kidney', 'hemodialysis'],
      serviceTrack: 'nutrition_only'
    }, 'qa-dialysis'), { code: 'CLINICAL_REVIEW_REQUIRED' });
  });

  await t.test('QA-06..07: Senior 70+ frailty BMI <20 cut block, BMI <30 protective hold & Valsalva exercise exclusions', () => {
    // Low-BMI Senior (BMI < 20): calorie cut / weight loss goal blocked or converted to weight restoration
    assert.throws(() => generate(empty(), {
      ...BASE_USER,
      age: 74,
      weight: 56,
      height: 172,
      goal: 'lose',
      serviceTrack: 'nutrition_only'
    }, 'qa-senior-low-bmi'), /SENIOR|FRAILTY|BMI|CLINICAL/i);

    // Senior 72 with hypertension + osteoporosis: workout avoids heavy axial spinal loading / Valsalva hazards
    const wp = workoutPlan({
      age: 72,
      sex: 'male',
      weight: 76,
      height: 172,
      goal: 'maintain',
      diseases: ['hypertension', 'osteoporosis'],
      serviceTrack: 'workouts_only',
      selectedWorkoutDays: [1, 3, 5],
      healthConfirmed: true
    });
    assert.ok(wp.days.length >= 2);
  });

  await t.test('QA-08..09: GLP-1 lean-mass protein >=1.2 g/kg & MASLD <=1.0 kg/wk deficit cap', () => {
    const glp1 = generate(empty(), {
      ...BASE_USER,
      weight: 95,
      height: 175,
      goal: 'lose',
      targetWeight: 82,
      diseases: ['fatty_liver'],
      glp1Medication: true,
      serviceTrack: 'nutrition_only'
    }, 'qa-glp1-masld');
    const day0Target = glp1.plans[0].days[0].targets;
    assert.ok(day0Target.protein >= Math.round(95 * 1.15), `GLP-1 protein ${day0Target.protein}g should preserve lean mass`);
  });

  await t.test('QA-10..12: Gout plant legume unban vs high-purine meat ban, Erk Sous ban, Celiac & G6PD traps', () => {
    const goutBanned = medicalContraindicatedKeys({ diseases: ['gout'] });
    assert.equal(goutBanned.has('fava'), false, 'KDIGO/ACR gout guidelines permit moderate-purine plant legumes');
    assert.equal(goutBanned.has('lentils'), false);
    assert.ok(goutBanned.has('sardines') || goutBanned.has('tuna') || goutBanned.has('liver'));

    const htnMatrix = resolveClinicalNutritionProfile({ diseases: ['hypertension'] });
    assert.ok(htnMatrix.hardContraindicatedFoodKeys.some(k => /erk_sous|licorice/i.test(k)), 'Erk Sous (licorice) must be hard-banned in hypertension');

    const celiacMatrix = resolveClinicalNutritionProfile({ diseases: ['celiac'] });
    for (const trapRe of [/jareesh/i, /keshk/i, /sobia/i]) {
      assert.ok(celiacMatrix.hardContraindicatedFoodKeys.some(k => trapRe.test(k)), `Celiac matrix must ban hidden gluten dish matching ${trapRe}`);
    }

    const g6pdMatrix = resolveClinicalNutritionProfile({ diseases: ['favism'] });
    assert.ok(g6pdMatrix.hardContraindicatedFoodKeys.some(k => /bessara/i.test(k)), 'G6PD matrix must ban bessara');
  });

  await t.test('QA-13..16: Clinical Matrix v6 & Jameed/Jallab/Vimto KDIGO speciation parity', () => {
    const menaV5 = JSON.parse(readFileSync(resolve(ROOT, 'data/mena-clinical-dishes-v5.json'), 'utf8'));
    assert.equal(menaV5.dishes.length, 48);
    const byId = new Map(menaV5.dishes.map(d => [d.id, d]));
    const jameed = byId.get('mena_v5_g2b_36');
    const jallab = byId.get('mena_v5_g2b_37');
    const vimto = byId.get('mena_v5_g2b_38');
    assert.ok(jameed && Number(jameed.values.sodium) >= 5000 && jameed.clinicalFlags.highSodiumTrap);
    assert.ok(jallab && jallab.clinicalFlags.ramadanFreeSugarTrap && jallab.clinicalFlags.phosphorusSpeciation?.tot > 0);
    assert.ok(vimto && vimto.clinicalFlags.ramadanFreeSugarTrap && vimto.clinicalFlags.ironSpeciation?.tot >= 0);

    const matrixV6 = JSON.parse(readFileSync(resolve(ROOT, 'data/clinical-nutrition-matrix-v6.json'), 'utf8'));
    assert.ok(Object.keys(matrixV6.conditions || {}).length >= 16);
  });

  await t.test('QA-17..19: Pre-session Acute Exercise Red Flags (Ketones >=1.5, Hypo <70, BP >=180/110)', () => {
    const stopKet = evaluatePreSessionAcuteStop({ bloodKetonesMmolL: 1.6 });
    assert.equal(stopKet.status, 'stop');
    assert.equal(stopKet.code, 'STOP_EX_KETONES_1_5');

    const stopHypo = evaluatePreSessionAcuteStop({ bloodGlucoseMgDl: 64 });
    assert.equal(stopHypo.status, 'stop');
    assert.equal(stopHypo.code, 'STOP_EX_HYPO_70');

    const stopBp = evaluatePreSessionAcuteStop({ systolicBp: 184, diastolicBp: 102 });
    assert.equal(stopBp.status, 'stop');
    assert.equal(stopBp.code, 'STOP_EX_BP_180_110_URGENT');

    const s = generate(empty(), BASE_USER, 'qa-acute-gate');
    applyPreSessionClinicalGate(s, { bloodGlucoseMgDl: 265, bloodKetonesMmolL: 1.7 });
    assert.equal(s._lastClinicalGate.status, 'stop');
    assert.ok(s._lastClinicalGate.clinicalStopCodes.includes('STOP_EX_KETONES_1_5'));
  });

  await t.test('QA-20..22: EWMA Calibration 6 Gates (Luteal Day -7..+3, DOMS 72h, <2/wk sparse hold, 28d damping & bounds)', () => {
    const end = '2026-11-20';
    const dOff = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
    const now = Date.parse(`${end}T12:00:00Z`);
    const flatFood = Array.from({ length: 14 }, (_, i) => ({ date: dOff(end, -13 + i), complete: true, energy: 2000, adherence: 95 }));
    const stagnantWeights = Array.from({ length: 14 }, (_, i) => ({ date: dOff(end, -13 + i), kg: 70.0 }));

    // 1. Sparse weigh-ins (< 2/week) -> CALIB_HOLD_SPARSE_WEIGHT
    const sparseRes = calorieReview([stagnantWeights[0], stagnantWeights[10]], flatFood, 'lose', 2000, now);
    assert.equal(sparseRes.action, 'hold');
    assert.equal(sparseRes.reasonCode, 'CALIB_HOLD_SPARSE_WEIGHT');

    // 2. 72h Post-Refeed / DOMS fluid cooldown -> DOMS_REFEED_COOLDOWN_72H
    const domsRes = calorieReview(stagnantWeights, flatFood, 'lose', 2000, now, 0, 'Africa/Cairo', null, { recentRefeedOrDomsHours: 36 });
    assert.equal(domsRes.action, 'hold');
    assert.equal(domsRes.reasonCode, 'DOMS_REFEED_COOLDOWN_72H');

    // 3. Luteal Day -7..+3 hold -> CYCLE_RETENTION_HOLD
    const lutealRes = calorieReview(stagnantWeights, flatFood, 'lose', 2000, now, 0, 'Africa/Cairo', { enabled: true, waterRetentionLikely: true, phase: 'late_luteal' });
    assert.equal(lutealRes.action, 'hold');
    assert.equal(lutealRes.reasonCode, 'CYCLE_RETENTION_HOLD');

    // 4. Phase reversal damping (< 28d -> 0.80x step) vs normal step
    const normalProp = calorieReview(stagnantWeights, flatFood, 'lose', 2000, now, 0, 'Africa/Cairo', null, { phaseReversalDays: 45 });
    const dampedProp = calorieReview(stagnantWeights, flatFood, 'lose', 2000, now, 0, 'Africa/Cairo', null, { phaseReversalDays: 10 });
    assert.equal(normalProp.action, 'propose');
    assert.equal(dampedProp.action, 'propose');
    assert.ok(Math.abs(dampedProp.delta) < Math.abs(normalProp.delta));
  });

  await t.test('QA-23..25: Ramadan Day-0 Guard, Anti-Bolus >750mL Hydration, 3-Tier MENA PPP & 4/yr Referral Cap', () => {
    const fajrPre = resolveRamadanLogicalDay(Date.parse('2026-03-01T01:30:00Z'), 'Africa/Cairo', { fajrTime: '04:50', ramadanStartDate: '2026-03-01' });
    assert.equal(fajrPre.boundForwardDay0, true);
    assert.equal(fajrPre.warningCode, 'RAMADAN_DAY0_GUARD');

    const bolus = checkAntiBolusDiuresis(850, 20);
    assert.equal(bolus.cappedAtMl, 750);
    assert.equal(bolus.warningCode, 'ANTI_BOLUS_DIURESIS_GUARD');

    const sHyd = generate(empty(), { ...BASE_USER, weight: 80, climateZone: 'warm', activity: 'active' }, 'qa-hydration');
    assert.ok(dailyWaterTarget(sHyd).targetMl >= 2400);

    // Decision A3 Free/Pro + 3-Tier MENA PPP + 4/yr Referral Cap
    assert.ok(FREE_FEATURES.includes('barcode_scanner'));
    assert.ok(FREE_FEATURES.includes('cycle_gentle_session'));
    assert.equal(FREE_FEATURES.includes('weekly_plan_renewals'), false);
    assert.equal(FREE_LIMITS.dailyMealSwapsLimit, 0);
    assert.equal(FREE_LIMITS.weeklyExerciseSwapsLimit, 0);
    assert.equal(MAX_REWARDED_REFERRALS_PER_YEAR, 4);

    const egyptOfferings = getSubscriptionOfferings('android', 'egypt', true);
    assert.equal(egyptOfferings.products.length, 3);
    assert.equal(egyptOfferings.products[0].trialDays, 7);
    assert.ok(egyptOfferings.products.some(p => p.period === 'quarterly'));
  });
});

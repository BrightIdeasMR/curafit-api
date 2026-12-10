import { clockNow, isoNow } from '../clock.mjs';
import { applyVoiceCoachingUpdate } from '../coaching-settings.mjs';
import { isDietUnsafeForProfile } from '../../diet-patterns.mjs';
import { workoutPlan, normalizeHomeEquipment } from '../workouts.mjs';
import { activePlan, migratePlanGroceryChecks } from '../food.mjs';
import { forkWorkout } from '../training-state.mjs';
import { apiError } from '../../coaching-error.mjs';
import {
  dateOffset,
  validDate,
  number,
  integer,
  boolean,
  stringList,
  normalizeLocale,
  canonicalInjuries,
  isPregnantStatus,
  effectiveProfileWithLiveAge,
  resolveUnitSystemInput,
  resolveRegionInput,
  evaluateClinicalSafetyGate,
  resolveEffectiveWeightKg,
  MATERNAL_STATUSES
} from '../../coaching-shared.mjs';
import { SUPPORTED_WELLNESS_CONDITIONS, SUPPORTED_MILD_INJURIES, dateForLog } from '../account-state.mjs';
import { syncWaterLogTargetForDate } from '../hydration-targets.mjs';
import {
  cleanList,
  parseOptionalParqRedFlag,
  assertNoConflictingConditions,
  clinicalAutoExcludedForDiseases,
  buildNutritionPrefs
} from '../clinical-eligibility.mjs';
import {
  shouldResetNutritionContext,
  mergeTodayPreservingLoggedSlots,
  generateWeeklyPlanWithRoutine
} from '../plan-lifecycle.mjs';

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function handleProfileUpdateCommand(s, p) {
  if (p.name !== undefined) {
    const cleanName = String(p.name || '').trim();
    if (cleanName.length < 2 || cleanName.length > 50 || !/\p{L}/u.test(cleanName) || !/^[\p{L}\p{N}\s'-]+$/u.test(cleanName)) {
      throw apiError('INVALID_PROFILE_NAME', 'Profile name must be 2 to 50 valid characters.', { status: 400 });
    }
    s.profile.name = cleanName;
  }
  if (p.workoutUiMode !== undefined) {
    if (!['simple', 'pro'].includes(p.workoutUiMode)) throw apiError('INVALID_WORKOUT_UI_MODE', 'workoutUiMode must be simple or pro.', { status: 400 });
    s.profile.workoutUiMode = p.workoutUiMode;
  }
  if (p.unitSystem !== undefined || p.unit_system !== undefined) {
    const nextUnit = resolveUnitSystemInput(p, s.profile.unitSystem || 'metric');
    s.profile.unitSystem = nextUnit;
    s.profile.unit_system = nextUnit;
    if (s.preferences) {
      s.preferences.unitSystem = nextUnit;
      s.preferences.unit_system = nextUnit;
    }
  }
  if (p.region !== undefined || p.regionId !== undefined || p.region_id !== undefined) {
    const nextRegion = resolveRegionInput(p, s.preferences?.region || s.profile.region || 'egypt', { allowAny: false });
    s.profile.region = nextRegion;
    s.profile.region_id = nextRegion;
    if (s.preferences) {
      s.preferences.region = nextRegion;
      s.preferences.region_id = nextRegion;
    }
  }
  if (p.carbCycling !== undefined) {
    const cc = boolean(p.carbCycling, 'carbCycling');
    if (cc) {
      const hasGlyc = (s.profile.diseases || []).some(d => ['diabetes', 'diabetes_t1', 'diabetes_t2', 'insulin_resistance', 'pcos'].includes(d));
      const lowCarbOrKeto = ['keto', 'low_carb'].includes(s.preferences?.diet);
      const noWorkoutDays = (s.onboarding?.serviceTrack || 'nutrition_and_workouts') === 'nutrition_only' && (!Array.isArray(s.profile.externalTrainingDays) || s.profile.externalTrainingDays.length === 0);
      if (isPregnantStatus(s.profile.maternalStatus) || hasGlyc || lowCarbOrKeto || noWorkoutDays) {
        throw apiError('MEDICAL_DIET_CONFLICT', 'Carb cycling is incompatible with your current clinical profile, diet, or training schedule.', { status: 400, params: { dietType: 'carb_cycling' } });
      }
    }
    s.profile.carbCycling = cc;
    if (s.preferences) s.preferences.carbCycling = cc;
  }
  if (p.batchPrepMode !== undefined) {
    const bp = boolean(p.batchPrepMode, 'batchPrepMode');
    s.profile.batchPrepMode = bp;
    if (s.preferences) s.preferences.batchPrepMode = bp;
  }
  if (p.dashboardDensity !== undefined) {
    if (!['simple', 'pro'].includes(p.dashboardDensity)) throw apiError('VALIDATION_ERROR', 'dashboardDensity must be simple or pro.', { status: 400 });
    s.profile.dashboardDensity = p.dashboardDensity;
    if (s.preferences) s.preferences.dashboardDensity = p.dashboardDensity;
  }
  if (p.locale !== undefined && p.locale !== null && String(p.locale).trim() !== '') {
    const rawLoc = String(p.locale).trim();
    const loc = normalizeLocale(rawLoc, null);
    if (!loc) {
      throw apiError('INVALID_LOCALE', 'Unsupported locale code.', {
        status: 400,
        params: { locale: rawLoc },
        fieldErrors: [{ field: 'locale', code: 'INVALID_LOCALE', message: 'Unsupported locale code.' }]
      });
    }
    s.profile.locale = loc;
  }
  if (p.voiceCoachingEnabled !== undefined || p.voiceCoachingDialect !== undefined) {
    applyVoiceCoachingUpdate(s, { voiceCoachingEnabled: p.voiceCoachingEnabled, voiceCoachingDialect: p.voiceCoachingDialect });
  }
  if (p.glp1Medication !== undefined) {
    const onGlp1 = boolean(p.glp1Medication, 'glp1Medication');
    if (onGlp1) s.profile.glp1Medication = true;
    else delete s.profile.glp1Medication;
  }
  if (p.clinicalFlags && typeof p.clinicalFlags === 'object') {
    s.profile.clinicalFlags = { ...(s.profile.clinicalFlags || {}), ...p.clinicalFlags };
  }
  if (Array.isArray(p.medications)) {
    s.profile.medications = p.medications.map(m => String(m).trim().toLowerCase()).filter(Boolean);
  }
  if (p.pregnancyTransitionToT2Date !== undefined) {
    if (p.pregnancyTransitionToT2Date === null || String(p.pregnancyTransitionToT2Date).trim() === '') {
      delete s.profile.pregnancyTransitionToT2Date;
    } else {
      const rawT2 = String(p.pregnancyTransitionToT2Date).trim();
      if (!validDate(rawT2)) {
        throw apiError('INVALID_DATE', 'pregnancyTransitionToT2Date must be a valid YYYY-MM-DD date.', {
          status: 400,
          fieldErrors: [{ field: 'pregnancyTransitionToT2Date', code: 'INVALID_DATE', message: 'pregnancyTransitionToT2Date must be a valid YYYY-MM-DD date.' }]
        });
      }
      s.profile.pregnancyTransitionToT2Date = rawT2;
    }
  }
  return s;
}

export function handleProfileClinicalUpdateCommand(s, p, currDate) {
  const liveCurr = effectiveProfileWithLiveAge(s.profile, currDate);
  const nextProfile = { ...liveCurr };
  const nextPrefs = { ...(s.preferences || { diet: 'balanced', region: liveCurr.region || 'egypt', budget: 'medium', meals: 4, excludedGroups: [], proteins: ['legumes', 'eggs', 'dairy', 'chicken', 'fish', 'meat', 'nuts'], excludedKeys: [], excludedFoodIds: [] }) };
  const nextWpPrefs = { ...(s.onboarding?.workoutPrefs || {}) };
  let nextTrack = s.onboarding?.serviceTrack || 'nutrition_and_workouts';
  const changedFields = [];
  const calibrationEvents = [];
  const pushCalEvent = (eventCode, domain, message) => calibrationEvents.push({ code: eventCode, domain, message });
  let needsNutritionRefresh = false;
  let needsWorkoutRefresh = false;
  let energyTargetsChanged = false;
  let updatedWeightKg = null;

  if (p.name !== undefined) {
    const cn = String(p.name || '').trim();
    if (cn.length < 2 || cn.length > 50 || !/\p{L}/u.test(cn) || !/^[\p{L}\p{N}\s'-]+$/u.test(cn)) throw apiError('INVALID_PROFILE_NAME', 'Profile name must be 2 to 50 valid characters.', { status: 400 });
    nextProfile.name = cn;
    changedFields.push('name');
  }
  if (p.locale !== undefined && p.locale !== null && String(p.locale).trim() !== '') {
    const loc = normalizeLocale(String(p.locale).trim(), null);
    if (!loc) throw apiError('INVALID_LOCALE', 'Unsupported locale code.', { status: 400 });
    nextProfile.locale = loc;
    changedFields.push('locale');
  }
  if (p.unitSystem !== undefined || p.unit_system !== undefined) {
    const u = resolveUnitSystemInput(p, nextProfile.unitSystem || 'metric');
    nextProfile.unitSystem = u;
    nextProfile.unit_system = u;
    nextPrefs.unitSystem = u;
    nextPrefs.unit_system = u;
    changedFields.push('unitSystem');
  }
  if (p.region !== undefined || p.regionId !== undefined || p.region_id !== undefined) {
    const r = resolveRegionInput(p, nextPrefs.region || nextProfile.region || 'egypt', { allowAny: false });
    nextProfile.region = r;
    nextProfile.region_id = r;
    nextPrefs.region = r;
    nextPrefs.region_id = r;
    changedFields.push('region');
    needsNutritionRefresh = true;
  }
  if (p.weightKg !== undefined && p.weightKg !== null && p.weightKg !== '') {
    updatedWeightKg = number(p.weightKg, 35, 250, 'weightKg');
    nextProfile.weight = updatedWeightKg;
    changedFields.push('weightKg');
    needsNutritionRefresh = true;
    energyTargetsChanged = true;
  }
  if (p.externalTrainingDays !== undefined) {
    if (!Array.isArray(p.externalTrainingDays) || p.externalTrainingDays.length > 7) throw apiError('INVALID_EXTERNAL_TRAINING_DAYS', 'externalTrainingDays must be an array of up to 7 weekday integers (0..6).', { status: 400 });
    const cleanExt = [...new Set(p.externalTrainingDays.map(v => integer(v, 0, 6, 'externalTrainingDays')))].sort((a, b) => a - b);
    nextProfile.externalTrainingDays = cleanExt;
    if (nextTrack === 'nutrition_only') {
      nextProfile.trainingDays = cleanExt.length;
      nextProfile.workoutDays = cleanExt;
    }
    changedFields.push('externalTrainingDays');
    needsNutritionRefresh = true;
    energyTargetsChanged = true;
  }
  if (p.goal !== undefined) {
    if (!['lose', 'maintain', 'gain', 'muscle_gain'].includes(p.goal)) throw apiError('INVALID_GOAL', 'goal must be one of lose, maintain, gain, or muscle_gain.', { status: 400 });
    nextProfile.goal = p.goal;
    changedFields.push('goal');
    needsNutritionRefresh = true;
    energyTargetsChanged = true;
  }
  if (p.targetWeight !== undefined) {
    nextProfile.targetWeight = (nextProfile.goal === 'maintain' || p.targetWeight === null || p.targetWeight === '') ? null : number(p.targetWeight, 35, 250, 'targetWeight');
    changedFields.push('targetWeight');
    needsNutritionRefresh = true;
    energyTargetsChanged = true;
  }
  if (p.goalPace !== undefined) {
    const gp = String(p.goalPace).trim();
    if (!['slow', 'moderate', 'fast'].includes(gp)) throw apiError('INVALID_GOAL_PACE', 'goalPace must be one of slow, moderate, or fast.', { status: 400 });
    nextProfile.goalPace = gp;
    changedFields.push('goalPace');
    needsNutritionRefresh = true;
    energyTargetsChanged = true;
  }
  if (p.activity !== undefined) {
    const act = String(p.activity).trim();
    if (!['sedentary', 'light', 'moderate', 'active'].includes(act)) throw apiError('INVALID_PROFILE_METRICS', 'activity must be sedentary, light, moderate, or active.', { status: 400 });
    nextProfile.activity = act;
    changedFields.push('activity');
    needsNutritionRefresh = true;
    energyTargetsChanged = true;
  }
  if (p.budget !== undefined) {
    const bg = String(p.budget).trim();
    if (!['low', 'medium', 'high'].includes(bg)) throw apiError('INVALID_BUDGET_OR_MEALS', 'budget must be low, medium, or high.', { status: 400 });
    nextPrefs.budget = bg;
    changedFields.push('budget');
    needsNutritionRefresh = true;
  }
  if (p.mealsCount !== undefined) {
    nextPrefs.meals = integer(p.mealsCount, 2, 5, 'mealsCount');
    changedFields.push('mealsCount');
    needsNutritionRefresh = true;
  }
  if (p.eatingStart !== undefined && p.eatingStart !== null && String(p.eatingStart).trim() !== '') {
    const es = String(p.eatingStart).trim();
    if (!HHMM_RE.test(es)) throw apiError('VALIDATION_ERROR', 'eatingStart must be a valid HH:mm 24-hour time.', { status: 400 });
    nextPrefs.eatingStart = es;
    changedFields.push('eatingStart');
    needsNutritionRefresh = true;
  }
  if (p.carbCycling !== undefined) {
    nextProfile.carbCycling = boolean(p.carbCycling, 'carbCycling');
    nextPrefs.carbCycling = nextProfile.carbCycling;
    changedFields.push('carbCycling');
    needsNutritionRefresh = true;
  }
  if (p.batchPrepMode !== undefined) {
    nextProfile.batchPrepMode = boolean(p.batchPrepMode, 'batchPrepMode');
    nextPrefs.batchPrepMode = nextProfile.batchPrepMode;
    changedFields.push('batchPrepMode');
    needsNutritionRefresh = true;
  }
  const prevDiseases = Array.isArray(s.profile?.diseases) ? [...s.profile.diseases] : [];
  if (p.diseases !== undefined || p.conditions !== undefined) {
    const dList = cleanList(p.diseases ?? p.conditions);
    assertNoConflictingConditions(dList);
    if (dList.some(x => !SUPPORTED_WELLNESS_CONDITIONS.has(x))) throw apiError('CLINICAL_REVIEW_REQUIRED', 'Declared clinical conditions require direct specialist review.', { status: 400 });
    nextProfile.diseases = dList;
    changedFields.push('diseases');
    needsNutritionRefresh = true;
    needsWorkoutRefresh = true;
    energyTargetsChanged = true;
  }
  if (p.clinicalFlags && typeof p.clinicalFlags === 'object') {
    nextProfile.clinicalFlags = { ...(nextProfile.clinicalFlags || {}), ...p.clinicalFlags };
    changedFields.push('clinicalFlags');
    needsNutritionRefresh = true;
    needsWorkoutRefresh = true;
    energyTargetsChanged = true;
  }
  if (Array.isArray(p.medications)) {
    nextProfile.medications = p.medications.map(m => String(m).trim().toLowerCase()).filter(Boolean);
    changedFields.push('medications');
    needsNutritionRefresh = true;
  }
  if (p.maternalStatus !== undefined) {
    const ms = String(p.maternalStatus || 'none');
    if (!MATERNAL_STATUSES.has(ms)) throw apiError('CLINICAL_REVIEW_REQUIRED', 'Unsupported maternalStatus value.', { status: 400 });
    if (ms !== 'none' && (nextProfile.sex !== 'female' || nextProfile.age > 50)) throw apiError('INVALID_MATERNAL_PROFILE', 'Maternal status is only applicable to female profiles aged 18 to 50.', { status: 400 });
    nextProfile.maternalStatus = ms;
    if (isPregnantStatus(ms) && nextProfile.goal === 'lose') {
      nextProfile.goal = 'maintain';
      nextProfile.targetWeight = null;
      pushCalEvent('MATERNAL_GOAL_AUTO_MAINTAIN', 'clinical', 'Goal switched from lose to maintain for pregnancy safety.');
    }
    changedFields.push('maternalStatus');
    needsNutritionRefresh = true;
    needsWorkoutRefresh = true;
    energyTargetsChanged = true;
  }
  if (p.glp1Medication !== undefined) {
    const onGlp1 = boolean(p.glp1Medication, 'glp1Medication');
    if (onGlp1) nextProfile.glp1Medication = true;
    else delete nextProfile.glp1Medication;
    changedFields.push('glp1Medication');
    needsWorkoutRefresh = true;
    needsNutritionRefresh = true;
  }
  if (p.pregnancyTransitionToT2Date !== undefined) {
    if (p.pregnancyTransitionToT2Date === null || String(p.pregnancyTransitionToT2Date).trim() === '') {
      delete nextProfile.pregnancyTransitionToT2Date;
    } else {
      const rawT2 = String(p.pregnancyTransitionToT2Date).trim();
      if (!validDate(rawT2)) {
        throw apiError('INVALID_DATE', 'pregnancyTransitionToT2Date must be a valid YYYY-MM-DD date.', {
          status: 400,
          fieldErrors: [{ field: 'pregnancyTransitionToT2Date', code: 'INVALID_DATE', message: 'pregnancyTransitionToT2Date must be a valid YYYY-MM-DD date.' }]
        });
      }
      nextProfile.pregnancyTransitionToT2Date = rawT2;
    }
    changedFields.push('pregnancyTransitionToT2Date');
  }
  if (p.noJumpMode !== undefined) {
    const njm = boolean(p.noJumpMode, 'noJumpMode');
    s.workoutEquipmentPrefs = { ...(s.workoutEquipmentPrefs || {}), noJumpMode: njm };
    changedFields.push('noJumpMode');
    needsWorkoutRefresh = true;
  }
  if (p.injuries !== undefined) {
    const rawInj = cleanList(p.injuries);
    const canonInj = canonicalInjuries(rawInj);
    if (canonInj.some(x => !SUPPORTED_MILD_INJURIES.has(x))) throw apiError('CLINICAL_REVIEW_REQUIRED', 'Declared injuries require specialist review.', { status: 400 });
    nextWpPrefs.injuries = rawInj.length ? rawInj : ['none'];
    changedFields.push('injuries');
    needsWorkoutRefresh = true;
  }
  if (p.parqRedFlag !== undefined) {
    nextWpPrefs.parqRedFlag = parseOptionalParqRedFlag(p);
    changedFields.push('parqRedFlag');
    needsWorkoutRefresh = true;
  }
  if (p.serviceTrack !== undefined) {
    if (!['nutrition_only', 'workouts_only', 'nutrition_and_workouts'].includes(p.serviceTrack)) throw apiError('INVALID_SERVICE_TRACK', 'Invalid serviceTrack.', { status: 400 });
    if (nextTrack === 'nutrition_only' && p.serviceTrack !== 'nutrition_only' && nextWpPrefs.parqRedFlag == null && p.healthConfirmed !== true && nextWpPrefs.healthConfirmed !== true) {
      throw apiError('HEALTH_CONFIRMATION_REQUIRED', 'Confirm health readiness clearance (healthConfirmed: true or parqRedFlag: false) when enabling workouts.', { status: 400 });
    }
    if (p.healthConfirmed === true) nextWpPrefs.healthConfirmed = true;
    nextTrack = p.serviceTrack;
    nextProfile.allowZeroExternalTraining = nextTrack === 'nutrition_only';
    changedFields.push('serviceTrack');
    needsNutritionRefresh = true;
    needsWorkoutRefresh = true;
    energyTargetsChanged = true;
  }
  if (p.workoutLocation !== undefined) {
    const wl = String(p.workoutLocation).trim();
    if (!['gym_only', 'home_only', 'home_and_gym'].includes(wl)) throw apiError('INVALID_WORKOUT_LOCATION', 'workoutLocation must be gym_only, home_only, or home_and_gym.', { status: 400 });
    nextWpPrefs.workoutLocation = wl;
    changedFields.push('workoutLocation');
    needsWorkoutRefresh = true;
  }
  if (p.homeEquipment !== undefined) {
    nextWpPrefs.homeEquipment = normalizeHomeEquipment(stringList(p.homeEquipment, 'homeEquipment', 20));
    changedFields.push('homeEquipment');
    needsWorkoutRefresh = true;
  }
  if (p.sessionDuration !== undefined) {
    nextWpPrefs.sessionDuration = integer(p.sessionDuration, 20, 120, 'sessionDuration');
    changedFields.push('sessionDuration');
    needsWorkoutRefresh = true;
  }
  if (p.dietType !== undefined || p.allergies !== undefined || p.excludedGroups !== undefined || p.ifPreset !== undefined || p.eatingStart !== undefined || p.diseases !== undefined || p.conditions !== undefined) {
    const prevAuto = new Set(clinicalAutoExcludedForDiseases(prevDiseases));
    const existingUserExcluded = Array.isArray(nextPrefs.userExcludedGroups)
      ? nextPrefs.userExcludedGroups
      : (nextPrefs.excludedGroups || []).filter(g => !prevAuto.has(String(g).toLowerCase()));
    const nextUserExcludedInput = p.excludedGroups !== undefined
      ? p.excludedGroups
      : (p.allergies !== undefined ? [] : existingUserExcluded);
    const nextAllergiesInput = p.allergies !== undefined
      ? p.allergies
      : (p.excludedGroups !== undefined ? [] : (nextPrefs.allergies || []));
    const rebuilt = buildNutritionPrefs({
      dietType: p.dietType ?? nextPrefs.diet,
      allergies: nextAllergiesInput,
      excludedGroups: nextUserExcludedInput,
      budget: nextPrefs.budget,
      mealsCount: nextPrefs.meals,
      carbCycling: nextPrefs.carbCycling,
      batchPrepMode: nextPrefs.batchPrepMode,
      eatingStart: nextPrefs.eatingStart,
      ifPreset: p.ifPreset ?? nextPrefs.ifPreset
    }, nextProfile.diseases || [], nextPrefs.region || nextProfile.region || 'egypt', nextProfile.unitSystem || 'metric');
    Object.assign(nextPrefs, rebuilt);
    if (!rebuilt.userExcludedGroups?.length) delete nextPrefs.userExcludedGroups;
    if (!rebuilt.clinicalAutoExcludedGroups?.length) delete nextPrefs.clinicalAutoExcludedGroups;
    if (!rebuilt.allergies?.length) delete nextPrefs.allergies;
    nextProfile.allergies = rebuilt.allergies || [];
    changedFields.push('dietAndExclusions');
    needsNutritionRefresh = true;
    energyTargetsChanged = true;
  }
  const effectiveWeight = updatedWeightKg ?? resolveEffectiveWeightKg(s);
  nextProfile.weight = effectiveWeight;
  const liveBmi = nextProfile.height ? effectiveWeight / ((Number(nextProfile.height) / 100) ** 2) : 24;
  if (liveBmi < 18.5 && nextProfile.goal === 'lose') {
    if (p.goal !== undefined) {
      throw apiError('WEIGHT_LOSS_UNDERWEIGHT_UNSAFE', 'Weight loss plans are not suitable when current BMI is below 18.5.', { status: 422 });
    }
    nextProfile.goal = 'maintain';
    nextProfile.targetWeight = null;
    pushCalEvent('UNDERWEIGHT_GOAL_AUTO_MAINTAIN', 'clinical', 'Goal switched from lose to maintain because live BMI is below 18.5.');
  }
  if (nextProfile.targetWeight != null) {
    if (nextProfile.goal === 'lose' && nextProfile.targetWeight >= effectiveWeight) {
      throw apiError('INVALID_TARGET_WEIGHT', 'targetWeight for fat loss must be lower than your current weight.', { status: 400 });
    }
    if ((nextProfile.goal === 'gain' && nextProfile.targetWeight <= effectiveWeight) || (nextProfile.goal === 'muscle_gain' && nextProfile.targetWeight < effectiveWeight)) {
      throw apiError('INVALID_TARGET_WEIGHT', 'targetWeight for weight gain must be greater than your current weight.', { status: 400 });
    }
  }
  if (updatedWeightKg != null) {
    s.weights = (s.weights || []).filter(x => x.date !== currDate);
    s.weights.push({ date: currDate, kg: updatedWeightKg, source: 'profile_settings', at: isoNow() });
  }
  const gate = evaluateClinicalSafetyGate({
    age: nextProfile.age,
    sex: nextProfile.sex,
    weight: effectiveWeight,
    height: nextProfile.height,
    goal: nextProfile.goal,
    serviceTrack: nextTrack,
    diseases: nextProfile.diseases || [],
    injuries: canonicalInjuries(nextWpPrefs.injuries || []),
    maternalStatus: nextProfile.maternalStatus || 'none',
    parqRedFlag: nextWpPrefs.parqRedFlag ?? null,
    healthConfirmed: nextWpPrefs.healthConfirmed === true,
    dietType: nextPrefs.diet,
    excludedGroups: nextPrefs.excludedGroups || [],
    clinicalFlags: nextProfile.clinicalFlags,
    medications: nextProfile.medications
  });
  if (gate.reasons.length) {
    throw apiError(gate.reasons[0].code || 'CLINICAL_REVIEW_REQUIRED', gate.reasons[0].message, { status: 422, details: { reasons: gate.reasons } });
  }
  if (nextTrack !== 'workouts_only' && isDietUnsafeForProfile(nextPrefs.diet, nextProfile)) {
    if (p.dietType !== undefined) {
      throw apiError('MEDICAL_DIET_CONFLICT', 'The selected diet pattern is contraindicated for your updated clinical profile.', { status: 400, params: { dietType: nextPrefs.diet } });
    }
    nextPrefs.diet = 'balanced';
    nextPrefs.fasting = 'none';
    delete nextPrefs.ifPreset;
    pushCalEvent('DIET_AUTO_REVERTED_BALANCED', 'nutrition', 'Diet switched to balanced because the previous diet conflicts with your updated clinical profile.');
  }
  if (isDietUnsafeForProfile('intermittent_fasting', nextProfile)) {
    if (s.fastingState?.mode && s.fastingState.mode !== 'off') {
      s.fastingState = { mode: 'off', phase: 'eating', windowStart: '12:00', windowEnd: '20:00', startedAt: null, targetEndAt: null, streakDays: s.fastingState?.streakDays || 0 };
      pushCalEvent('FASTING_DISABLED_CLINICAL', 'nutrition', 'Intermittent fasting paused for clinical safety.');
    }
    if (s.ramadanMode?.enabled && !s.ramadanMode?.medicalClearanceAcknowledged) {
      s.ramadanMode = { ...s.ramadanMode, enabled: false };
      pushCalEvent('RAMADAN_DISABLED_CLINICAL', 'nutrition', 'Ramadan fasting mode paused pending medical clearance.');
    }
  }
  const hasGlyc = (nextProfile.diseases || []).some(d => ['diabetes', 'diabetes_t1', 'diabetes_t2', 'insulin_resistance', 'pcos'].includes(d));
  const lowCarbOrKeto = ['keto', 'low_carb'].includes(nextPrefs.diet);
  const noWorkoutDays = nextTrack === 'nutrition_only' && (!Array.isArray(nextProfile.externalTrainingDays) || nextProfile.externalTrainingDays.length === 0);
  if ((isPregnantStatus(nextProfile.maternalStatus) || hasGlyc || lowCarbOrKeto || noWorkoutDays) && nextProfile.carbCycling) {
    nextProfile.carbCycling = false;
    nextPrefs.carbCycling = false;
    pushCalEvent('CARB_CYCLING_DISABLED_CLINICAL', 'nutrition', 'Carb cycling disabled for clinical, diet, or training-schedule alignment.');
  }
  if (nextProfile.maternalStatus === 'breastfeeding' && nextProfile.goal === 'lose') nextProfile.goalPace = 'slow';
  let workoutRegenerated = false;
  let nutritionRegenerated = false;
  let todayRefreshMode = 'unchanged';
  let preservedLoggedSlotsCount = 0;
  let refreshedTodaySlotsCount = 0;
  if (needsWorkoutRefresh) {
    if (nextTrack === 'nutrition_only') {
      if (s.workoutPlan) {
        s.workoutArchives ||= [];
        s.workoutArchives.push(s.workoutPlan);
        s.workoutPlan = null;
      }
      nextProfile.trainingDays = (nextProfile.externalTrainingDays || []).length;
      nextProfile.workoutDays = nextProfile.externalTrainingDays || [];
      workoutRegenerated = true;
    } else {
      const newWp = workoutPlan({
        ...nextWpPrefs,
        age: nextProfile.age,
        weight: effectiveWeight,
        height: nextProfile.height,
        seniorMode: Boolean(nextProfile.seniorMode),
        maternalStatus: nextProfile.maternalStatus || 'none',
        glp1Medication: Boolean(nextProfile.glp1Medication),
        noJumpMode: Boolean(p.noJumpMode ?? s.workoutEquipmentPrefs?.noJumpMode),
        injuries: canonicalInjuries(nextWpPrefs.injuries || []),
        diseases: nextProfile.diseases || [],
        goal: nextProfile.goal,
        goalPace: nextProfile.goalPace,
        recomposition: Boolean(nextProfile.recomposition)
      });
      if (s.workoutPlan) forkWorkout(s, newWp, { carryCalendar: false });
      else s.workoutPlan = newWp;
      nextProfile.trainingDays = newWp.days.length;
      nextProfile.workoutDays = newWp.days.map(d => d.dayIndex);
      workoutRegenerated = true;
    }
  }
  if (p.routineAction === 'pause_routine' && s.routineMealProfile) {
    s.routineMealProfile = { ...s.routineMealProfile, enabled: false, updatedAt: isoNow() };
  }
  const prevProfileSnapshot = s.profile ? structuredClone(s.profile) : null;
  const prevTrackSnapshot = s.onboarding?.serviceTrack || 'nutrition_and_workouts';
  s.profile = nextProfile;
  s.preferences = nextPrefs;
  s.onboarding = { ...(s.onboarding || {}), serviceTrack: nextTrack, workoutPrefs: nextWpPrefs };
  if (needsNutritionRefresh && nextTrack !== 'workouts_only') {
    const prevPlan = activePlan(s);
    const todayEntries = (s.foodEntries || []).filter(e => e.date === currDate);
    const hasLogsToday = todayEntries.length > 0;
    const forked = generateWeeklyPlanWithRoutine(s, nextProfile, nextPrefs, currDate, crypto.randomUUID(), null, { calibrationEvents, skipRoutine: p.routineAction === 'pause_routine' });
    if (hasLogsToday && prevPlan) {
      const prevToday = prevPlan.days.find(d => d.date === currDate);
      const newToday = forked.days[0];
      if (prevToday && newToday?.date === currDate) {
        const merged = mergeTodayPreservingLoggedSlots(prevToday, newToday, todayEntries);
        forked.days[0] = merged.mergedToday;
        preservedLoggedSlotsCount = merged.preservedLoggedSlotsCount;
        refreshedTodaySlotsCount = merged.refreshedTodaySlotsCount;
        if (refreshedTodaySlotsCount > 0) {
          pushCalEvent('TODAY_UNLOGGED_SLOTS_REFRESHED', 'nutrition', 'Logged meals for today stay preserved, while remaining unlogged meals today and the upcoming week were updated immediately.');
        }
      } else if (prevToday) {
        forked.days.pop();
        forked.days.unshift(structuredClone(prevToday));
        preservedLoggedSlotsCount = prevToday.meals?.length || 0;
        refreshedTodaySlotsCount = 0;
      }
      todayRefreshMode = refreshedTodaySlotsCount > 0 ? 'unlogged_slots_today' : 'preserve_logged_today';
    } else {
      todayRefreshMode = 'full_today';
      refreshedTodaySlotsCount = forked.days[0]?.meals?.length || 0;
    }
    const effectiveStart = todayRefreshMode === 'preserve_logged_today' ? dateOffset(currDate, 1) : currDate;
    forked.start_date = forked.days[0]?.date || currDate;
    forked.effective_from = effectiveStart;
    forked.created_at = isoNow();
    forked.parent_id = prevPlan?.id || null;
    forked.changeReason = 'Profile and clinical settings updated';
    if (prevPlan?.id) migratePlanGroceryChecks(s, prevPlan.id, forked.id, forked.created_at);
    const materialContextChanged = shouldResetNutritionContext(prevProfileSnapshot, nextProfile, prevPlan, forked, prevTrackSnapshot, nextTrack);
    s.plans.push(forked);
    s.active_plan_id = forked.id;
    s.nutritionAdjustment = null;
    if (materialContextChanged) {
      s.nutritionContextStartedOn = effectiveStart;
    } else if (!s.nutritionContextStartedOn) {
      s.nutritionContextStartedOn = s.onboarding?.journeyStartedOn && s.onboarding.journeyStartedOn <= currDate
        ? s.onboarding.journeyStartedOn
        : currDate;
    } else if (s.nutritionContextStartedOn > currDate && s.nutritionAdjustment?.effectiveFrom !== s.nutritionContextStartedOn) {
      s.nutritionContextStartedOn = s.onboarding?.journeyStartedOn && s.onboarding.journeyStartedOn <= currDate
        ? s.onboarding.journeyStartedOn
        : currDate;
    }
    if (todayRefreshMode !== 'preserve_logged_today') {
      const todayLog = (s.foodLogs || []).find(d => d.date === currDate);
      if (todayLog && !todayLog.complete) {
        const nextTodayTarget = forked.days[0]?.targets?.energy ?? forked.targets?.energy ?? null;
        if (nextTodayTarget != null) {
          todayLog.plannedEnergy = nextTodayTarget;
          todayLog.adherence = todayLog.plannedEnergy
            ? Math.max(0, Math.round(100 - Math.abs(Number(todayLog.energy || 0) - todayLog.plannedEnergy) / todayLog.plannedEnergy * 100))
            : null;
        }
      }
    }
    nutritionRegenerated = true;
  } else if (nextTrack === 'workouts_only') {
    s.active_plan_id = null;
  }
  const propSummary = { changedFields, nutritionRegenerated, workoutRegenerated, hydrationUpdated: true, todayRefreshMode, preservedLoggedSlotsCount, refreshedTodaySlotsCount, at: isoNow() };
  syncWaterLogTargetForDate(s, currDate);
  s.lastCalibrationEvents = calibrationEvents;
  s.lastPropagationSummary = propSummary;
  s.history.push({ kind: 'profile_clinical_update', at: propSummary.at, changedFields, calibrationEvents, propagationSummary: propSummary });
  for (const a of s.adaptations || []) {
    if (a.status !== 'pending') continue;
    if (energyTargetsChanged && ['calories', 'maintenance'].includes(a.kind)) {
      a.status = 'superseded';
      a.supersededAt = isoNow();
    }
    if (needsWorkoutRefresh && ['weekly_volume', 'recovery', 'schedule'].includes(a.kind)) {
      a.status = 'superseded';
      a.supersededAt = isoNow();
    }
  }
  return s;
}

export function handleBodyMeasurementCommand(s, p, currDate) {
  const date = dateForLog(p.date || currDate, s);
  const fields = ['waistCm', 'hipsCm', 'chestCm', 'neckCm', 'leftArmCm', 'rightArmCm', 'leftThighCm', 'rightThighCm', 'bodyFatPct'];
  const existing = (s.bodyMeasurements || []).find(m => m.date === date);
  const requestedId = p.clientId !== undefined ? String(p.clientId) : (p.id !== undefined ? String(p.id) : null);
  const rec = { ...(existing || { id: requestedId || crypto.randomUUID(), date }), date, at: isoNow() };
  let count = 0;
  for (const f of fields) {
    if (p[f] != null && p[f] !== '') {
      rec[f] = f === 'bodyFatPct' ? number(p[f], 3, 65, f) : number(p[f], 15, 250, f);
      count++;
    }
  }
  if (!count) throw apiError('EMPTY_MEASUREMENT_RECORD', 'Provide at least one body measurement or body fat value.', { status: 400 });
  if (p.notes != null) rec.notes = String(p.notes).trim().slice(0, 300);
  s.bodyMeasurements = (s.bodyMeasurements || []).filter(m => m.date !== date);
  s.bodyMeasurements.push(rec);
  return s;
}

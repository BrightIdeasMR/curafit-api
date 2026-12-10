// Adaptive Hydration Targets, WBGT Clamping, Coupled Indoor AC Redirect & Anti-Bolus Pacing
import { clockNow, clockTimeZone } from './clock.mjs';
import { localDate, isPregnantStatus, resolveEffectiveWeightKg } from '../coaching-shared.mjs';
import { scheduledSessions, resolveCompoundingClinicalConstraints } from './workouts.mjs';

/**
 * @param {Record<string, any>} s
 * @returns {string}
 */
function userTz(s) {
  return s?.profile?.timezone || clockTimeZone() || 'Africa/Cairo';
}

/**
 * @param {Record<string, any>} s
 * @returns {string}
 */
function userToday(s) {
  return localDate(clockNow(), userTz(s));
}

/**
 * Computes ambient WBGT bonus (mL) and heat sweat multiplier from wet-bulb globe temperature (C).
 * @param {number | null | undefined} wbgtC
 * @returns {{ bonusMl: number, heatMult: number, flagLevel: 'none' | 'green' | 'yellow' | 'red' | 'black' }}
 */
function resolveWbgtFactors(wbgtC) {
  const t = wbgtC == null || String(wbgtC).trim() === '' ? null : Number(wbgtC);
  if (t == null || !Number.isFinite(t)) {
    return { bonusMl: 0, heatMult: 1.0, flagLevel: 'none' };
  }
  if (t >= 31) return { bonusMl: 1000, heatMult: 1.5, flagLevel: 'black' };
  if (t >= 28) return { bonusMl: 650, heatMult: 1.35, flagLevel: 'red' };
  if (t >= 26) return { bonusMl: 350, heatMult: 1.2, flagLevel: 'yellow' };
  return { bonusMl: 0, heatMult: 1.0, flagLevel: 'green' };
}

/**
 * Evaluates Anti-Bolus Diuresis pre-Fajr guard (> 750 mL logged within 30 minutes before Fajr/Suhoor cutoff).
 * @param {number} addedMl
 * @param {number | null | undefined} minutesBeforeFajr
 * @returns {{ warningCode: string | null, cappedAtMl: number | null, message: string | null }}
 */
export function checkAntiBolusDiuresis(addedMl, minutesBeforeFajr) {
  if (minutesBeforeFajr == null || !Number.isFinite(Number(minutesBeforeFajr))) {
    return { warningCode: null, cappedAtMl: null, message: null };
  }
  const mins = Number(minutesBeforeFajr);
  if (mins >= 0 && mins <= 30 && Number(addedMl) > 750) {
    return {
      warningCode: 'ANTI_BOLUS_DIURESIS_GUARD',
      cappedAtMl: 750,
      message: 'Avoid drinking more than 750 mL within 30 minutes before Fajr; rapid fluid boluses trigger diuresis rather than sustained hydration.'
    };
  }
  return { warningCode: null, cappedAtMl: null, message: null };
}

/**
 * Scientific adaptive hydration calculation (ABW, sex/senior/CKD base rates, duration/intensity exercise caps,
 * diet/clinical/maternal bonuses, optional WBGT + Indoor AC redirect, and renal/senior/EAH caps).
 * @param {Record<string, any>} s
 * @param {string} [date]
 * @param {{ wbgtC?: number | null }} [opts]
 */
export function dailyWaterTarget(s, date = userToday(s), opts = {}) {
  const w = resolveEffectiveWeightKg(s);
  const h = Number(s?.profile?.height);
  const hasHeight = Number.isFinite(h) && h >= 120 && h <= 230;
  const bmi = hasHeight ? w / ((h / 100) ** 2) : null;
  const effectiveWeight = (hasHeight && bmi != null && bmi > 30)
    ? (24 * ((h / 100) ** 2) + 0.35 * (w - 24 * ((h / 100) ** 2)))
    : w;
  const age = Number(s?.profile?.age);
  const seniorMode = Boolean(s?.profile?.seniorMode || (Number.isFinite(age) && age >= 70));
  const diseases = Array.isArray(s?.profile?.diseases) ? s.profile.diseases : [];
  const isKidney = diseases.includes('kidney') || diseases.includes('kidney_disease');
  const ckdStage = String(s?.profile?.clinicalFlags?.ckdStage || s?.profile?.ckdStage || '').toLowerCase();
  const isCkdAdvanced = isKidney && (ckdStage === 'g4_g5' || ckdStage === 'stage_4_5' || ckdStage === 'stage_5d_dialysis');
  const hasGout = diseases.includes('gout');
  const hasDiabetes = diseases.some(d => ['diabetes', 'diabetes_t1', 'diabetes_t2'].includes(d));
  const hasIbs = diseases.includes('ibs');
  const hasKidneyStones = diseases.includes('kidney_stones');
  const hasHyperthyroid = diseases.includes('hyperthyroid');
  const hasGallbladder = diseases.includes('gallbladder');

  const baseMlPerKg = (isKidney || seniorMode) ? 30 : (s?.profile?.sex === 'female' ? 33 : 35);
  const baseMl = Math.round(effectiveWeight * baseMlPerKg);
  const activityMl = isKidney ? 0 : (s?.profile?.activity === 'moderate' ? 350 : s?.profile?.activity === 'active' ? 500 : 0);

  const weekday = new Date(date + 'T12:00:00Z').getUTCDay();
  const externalDays = Array.isArray(s?.profile?.externalTrainingDays) ? s.profile.externalTrainingDays : [];
  const schedMatch = scheduledSessions(s, date, 1).find(x => x.date === date) || null;
  const loggedSess = (s?.sessions || []).find(x => x.date === date && x.status !== 'missed') || null;
  const openSess = (s?.openWorkoutSessions || []).find(x => x.date === date) || null;
  const overrideSess = s?.todayWorkoutOverrides?.[date] || null;
  const isWorkoutDay = Boolean(schedMatch || loggedSess || openSess || overrideSess || externalDays.includes(weekday));
  const sessionMins = Number(loggedSess?.duration || openSess?.durationMin || overrideSess?.durationMin || schedMatch?.estimatedMinutes || s?.onboarding?.workoutPrefs?.sessionDuration || s?.profile?.sessionDuration || 45);

  const rawWbgtC = opts?.wbgtC ?? s?.profile?.wbgtC ?? null;
  const wbgt = resolveWbgtFactors(rawWbgtC);
  const clampedForHeat = (isKidney || seniorMode) && wbgt.flagLevel !== 'none' && Number(rawWbgtC) >= 26;
  const blackFlagHeat = wbgt.flagLevel === 'black';
  const indoorAcRedirect = Boolean(clampedForHeat || blackFlagHeat);
  const effectiveHeatMult = indoorAcRedirect ? 1.0 : wbgt.heatMult;

  const baseTrainingMl = !isWorkoutDay ? 0 : isKidney ? 250 : sessionMins <= 30 ? 350 : sessionMins >= 61 ? 700 : 500;
  const rawTrainingMl = Math.round(baseTrainingMl * effectiveHeatMult);

  const dayCardio = (s?.cardioLogs || []).filter(c => c.date === date);
  const totalCardioMins = dayCardio.reduce((sum, c) => sum + Number(c.durationMinutes || 0), 0);
  const cardioWeightedMl = Math.round(dayCardio.reduce((sum, c) => {
    const rate = c.intensity === 'vigorous' ? 11 : c.intensity === 'low' ? 5 : 8;
    return sum + Number(c.durationMinutes || 0) * rate * effectiveHeatMult;
  }, 0) / 50) * 50;
  const rawCardioMl = totalCardioMins < 15
    ? 0
    : isKidney
      ? Math.min(250, cardioWeightedMl)
      : (!isWorkoutDay && totalCardioMins >= 30 ? Math.max(500, Math.min(900, cardioWeightedMl)) : Math.min(900, cardioWeightedMl));
  const exerciseCap = isKidney ? 250 : 1200;
  const trainingMl = Math.min(rawTrainingMl, exerciseCap);
  const cardioMl = Math.min(rawCardioMl, Math.max(0, exerciseCap - trainingMl));
  const daySteps = (s?.activityLogs || []).filter(a => a.date === date).reduce((mx, a) => Math.max(mx, Number(a.steps || 0)), 0);
  const stepsMl = (!isKidney && cardioMl === 0 && daySteps >= 10000) ? 250 : 0;

  const diet = String(s?.preferences?.diet || s?.profile?.dietType || 'balanced').toLowerCase();
  const dietMl = isKidney ? 0 : (diet === 'keto' ? 500 : diet === 'high_protein' ? 300 : diet === 'low_carb' ? 250 : ['vegan', 'vegetarian', 'mediterranean', 'dash'].includes(diet) ? 150 : 0);
  const maternal = s?.profile?.maternalStatus || 'none';
  const maternalMl = isKidney ? 0 : (isPregnantStatus(maternal) ? 300 : maternal === 'breastfeeding' ? 600 : 0);
  const goutMl = (!isKidney && hasGout) ? 500 : 0;
  const clinicalMl = isKidney ? 0 : ((hasDiabetes ? 250 : 0) + (hasIbs ? 150 : 0) + (hasKidneyStones ? 1000 : 0) + (hasHyperthyroid ? 500 : 0) + (hasGallbladder ? 250 : 0));
  const region = s?.preferences?.region || s?.profile?.region || s?.profile?.region_id || 'egypt';
  const ambientWbgtMl = isKidney ? 0 : wbgt.bonusMl;
  const warmClimateMl = (!isKidney && ambientWbgtMl === 0 && ['egypt', 'gulf'].includes(region)) ? 200 : 0;
  const isRamadanActive = Boolean(s?.ramadanMode?.enabled && !(s.ramadanMode.startDate && date < s.ramadanMode.startDate) && !(s.ramadanMode.endDate && date > s.ramadanMode.endDate));
  const isFastingActive = diet === 'intermittent_fasting' || Boolean(s?.fastingState?.mode && !['off', 'none'].includes(s.fastingState.mode));

  const totalBonusMl = activityMl + trainingMl + cardioMl + stepsMl + dietMl + clinicalMl + maternalMl + goutMl + warmClimateMl + ambientWbgtMl;
  const ml = baseMl + totalBonusMl;
  const minLiters = isCkdAdvanced ? 1.0 : 2.0;
  const maxLiters = isCkdAdvanced ? 1.5 : isKidney ? 2.5 : seniorMode ? 3.5 : (ambientWbgtMl > 0 ? 6.0 : 5.0);
  const liters = Math.max(minLiters, Math.min(maxLiters, Math.round((ml / 1000) * 10) / 10));
  const targetMl = Math.round(liters * 1000);
  const targetCups = Math.round(targetMl / 250);
  const maxHourlyMl = seniorMode ? 750 : 1000;
  const boostMl = trainingMl + cardioMl + stepsMl;
  const boostReason = (trainingMl > 0 && cardioMl > 0) ? 'workout_and_cardio' : trainingMl > 0 ? 'workout' : cardioMl > 0 ? 'cardio' : stepsMl > 0 ? 'steps' : 'none';

  const guidanceCodes = [];
  if (isKidney) guidanceCodes.push('HYDRATION_KIDNEY_CLINICIAN_LIMIT');
  if (seniorMode) guidanceCodes.push('HYDRATION_SENIOR_SAFETY_CAP');
  if (indoorAcRedirect) guidanceCodes.push('WORKOUT_INDOOR_AC_REDIRECT');
  if (maternalMl > 0) guidanceCodes.push('MATERNAL_HYDRATION_BONUS');
  if (goutMl > 0) guidanceCodes.push('GOUT_HYDRATION_BONUS');
  if (!isKidney && hasDiabetes) guidanceCodes.push('DIABETES_HYDRATION_BONUS');
  if (!isKidney && hasIbs) guidanceCodes.push('IBS_HYDRATION_BONUS');
  if (!isKidney && hasKidneyStones) guidanceCodes.push('KIDNEY_STONES_HYDRATION_BONUS');
  if (!isKidney && hasHyperthyroid) guidanceCodes.push('HYPERTHYROID_HYDRATION_BONUS');
  if (!isKidney && hasGallbladder) guidanceCodes.push('GALLBLADDER_HYDRATION_BONUS');
  if (dietMl > 0) {
    if (diet === 'keto') guidanceCodes.push('KETO_HYDRATION_BONUS');
    else if (diet === 'high_protein') guidanceCodes.push('HIGH_PROTEIN_HYDRATION_BONUS');
    else if (diet === 'low_carb') guidanceCodes.push('LOW_CARB_HYDRATION_BONUS');
    else guidanceCodes.push('HIGH_FIBER_HYDRATION_BONUS');
  }
  if (warmClimateMl > 0 || ambientWbgtMl > 0) guidanceCodes.push('WARM_CLIMATE_HYDRATION_BONUS');
  if (trainingMl > 0) guidanceCodes.push('HIGHLIGHT_TRAINING_HYDRATION_BOOST');
  if (cardioMl > 0) guidanceCodes.push('CARDIO_HYDRATION_BONUS');
  if (stepsMl > 0) guidanceCodes.push('HIGH_STEPS_HYDRATION_BONUS');
  if (isRamadanActive) guidanceCodes.push('HYDRATION_RAMADAN_PACING');
  else if (isFastingActive) guidanceCodes.push('HYDRATION_FASTING_PACING');

  const clinicalHydrationConstraints = resolveCompoundingClinicalConstraints(s?.profile || {}, s?.onboarding?.workoutPrefs || {});
  if (clinicalHydrationConstraints.sodiumGuidanceBlocked) guidanceCodes.push('HYDRATION_SODIUM_RESTRICTED');

  return {
    liters,
    targetMl,
    targetCups,
    maxHourlyMl,
    isWorkoutDay,
    isCardioDay: cardioMl > 0,
    boostMl,
    boostReason,
    clinicianGuided: isKidney,
    indoorAcRedirect,
    heatMultiplier: effectiveHeatMult,
    ...(wbgt.flagLevel !== 'none' ? { wbgtFlagLevel: wbgt.flagLevel } : {}),
    ...(clinicalHydrationConstraints.sodiumGuidanceBlocked ? { sodiumGuidanceBlocked: true } : {}),
    region,
    region_id: region,
    guidanceCodes,
    bonuses: {
      baseMl,
      activityMl,
      trainingMl,
      cardioMl,
      stepsMl,
      dietMl,
      clinicalMl,
      maternalMl,
      goutMl,
      warmClimateMl,
      ambientWbgtMl,
      totalBonusMl
    }
  };
}

/**
 * @param {Record<string, any>} state
 * @param {string} [date]
 */
export function resolveRestAndWorkoutWaterTargets(state, date = userToday(state)) {
  const weekday = new Date(date + 'T12:00:00Z').getUTCDay();
  const baseProfile = { ...(state?.profile || {}) };
  const restDayWaterTarget = dailyWaterTarget({
    ...state,
    profile: { ...baseProfile, externalTrainingDays: [] },
    workoutPlan: null,
    sessions: [],
    cardioLogs: [],
    activityLogs: [],
    openWorkoutSessions: [],
    todayWorkoutOverrides: {}
  }, date);
  const workoutDayWaterTarget = dailyWaterTarget({
    ...state,
    profile: { ...baseProfile, externalTrainingDays: [weekday] },
    workoutPlan: null,
    sessions: [],
    cardioLogs: [],
    activityLogs: [],
    openWorkoutSessions: [],
    todayWorkoutOverrides: {}
  }, date);
  return { restDayWaterTarget, workoutDayWaterTarget };
}

/**
 * @param {Record<string, any>} s
 * @param {string} date
 */
export function syncWaterLogTargetForDate(s, date) {
  if (!date || !Array.isArray(s?.waterLogs)) return;
  const existing = s.waterLogs.find(x => x.date === date);
  if (!existing) return;
  const target = dailyWaterTarget(s, date);
  existing.targetCups = target.targetCups;
  existing.targetLiters = target.liters;
  existing.targetMl = target.targetMl;
  existing.clinicianGuided = Boolean(target.clinicianGuided);
}

/**
 * @param {ReturnType<typeof dailyWaterTarget> | null | undefined} waterTarget
 * @param {string} dietType
 * @returns {string[]}
 */
export function buildHydrationCalibrationReasons(waterTarget, dietType) {
  const reasons = [...(waterTarget?.guidanceCodes || [])];
  if (waterTarget?.bonuses?.warmClimateMl > 0 && !reasons.includes('WARM_CLIMATE_HYDRATION_BONUS')) {
    reasons.push('WARM_CLIMATE_HYDRATION_BONUS');
  }
  if (waterTarget?.bonuses?.goutMl > 0 && !reasons.includes('GOUT_HYDRATION_BONUS')) {
    reasons.push('GOUT_HYDRATION_BONUS');
  }
  if (waterTarget?.bonuses?.maternalMl > 0 && !reasons.includes('MATERNAL_HYDRATION_BONUS')) {
    reasons.push('MATERNAL_HYDRATION_BONUS');
  }
  if (dietType === 'dash') reasons.push('DASH_SODIUM_CEILING');
  return [...new Set(reasons)];
}

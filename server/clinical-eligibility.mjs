import { clockNow, isoNow } from './clock.mjs';
import { mealAvailabilityWithFallback } from '../planner-core.mjs';
import { DIETS, FIXED_DIET_MEALS, normalizeFastingPreset } from '../diet-patterns.mjs';
import { EXCLUSIONS } from '../planner-exclusions.mjs';
import { workoutPlan } from './workouts.mjs';
import { library } from './food.mjs';
import { resolveClinicalNutritionProfile } from '../clinical-nutrition-matrix.mjs';
import { apiError } from '../coaching-error.mjs';
import {
  localDate,
  validDate,
  validTimeZone,
  integer,
  boolean,
  stringList,
  normalizeLocale,
  normalizeWeekdayDraft,
  canonicalInjuries,
  computeAgeFromBirthDate,
  assertNoConflictingDiabetes,
  resolveUnitSystemInput,
  resolveRegionInput,
  evaluateClinicalSafetyGate,
  SUPPORTED_WELLNESS_CONDITIONS
} from '../coaching-shared.mjs';
import { SUPPORTED_MILD_INJURIES } from './account-state.mjs';

export const cleanList = a => a == null ? [] : stringList(a, 'selections').filter(x => x !== 'none');

export function defaultTimezoneForRegion(region) {
  return ({ egypt: 'Africa/Cairo', gulf: 'Asia/Riyadh', levant: 'Asia/Amman', maghreb: 'Africa/Casablanca' })[region] || 'Africa/Cairo';
}

export function defaultLocaleForRegion(region) {
  return normalizeLocale(({ gulf: 'ar-SA', levant: 'ar-JO', maghreb: 'ar-MA' })[region] || 'ar-EG', 'ar') || 'ar';
}

export function resolveEatingStart(d) {
  if (d.ifStartHour != null) {
    const h = integer(d.ifStartHour, 0, 23, 'ifStartHour');
    return `${String(h).padStart(2, '0')}:00`;
  }
  return d.eatingStart || '12:00';
}

export function parseOptionalParqRedFlag(d) {
  if (d?.parqRedFlag === undefined || d?.parqRedFlag === null) return null;
  return boolean(d.parqRedFlag, 'parqRedFlag');
}

export function assertNoConflictingConditions(diseases) {
  assertNoConflictingDiabetes(diseases);
}

export function clinicalAutoExcludedForDiseases(declaredDiseases = []) {
  return [...new Set([
    ...(declaredDiseases.includes('favism') ? ['fava'] : []),
    ...(declaredDiseases.includes('lactose_intolerance') ? ['dairy', 'milk', 'yogurt', 'cheese'] : []),
    ...(declaredDiseases.includes('celiac') ? ['gluten'] : [])
  ])];
}

export function buildNutritionPrefs(d, declaredDiseases, region, unitSystem = 'metric') {
  const dietType = d.dietType || 'balanced';
  if (!Object.hasOwn(DIETS, dietType)) {
    throw apiError('INVALID_DIET_TYPE', 'Selected dietType is not supported.', {
      status: 400,
      params: { dietType },
      fieldErrors: [{ field: 'dietType', code: 'INVALID_DIET_TYPE', message: 'Selected dietType is not supported.' }]
    });
  }
  const ALLERGY_ALIAS_MAP = {
    nut_allergy: 'nuts',
    lactose: 'dairy',
    lactose_intolerance: 'dairy',
    wheat: 'gluten',
    celiac: 'gluten',
    seafood: 'fish',
    fava_beans: 'fava',
    favism: 'fava'
  };
  const rawAllergies = cleanList(d.allergies).map(x => String(x).toLowerCase());
  const mappedAllergies = rawAllergies.map(x => ALLERGY_ALIAS_MAP[x] || x).filter(id => EXCLUSIONS.some(g => g.id === id));
  const rawExcluded = cleanList(d.excludedGroups).map(x => x.toLowerCase());
  if (rawExcluded.some(id => !EXCLUSIONS.some(g => g.id === id))) {
    throw apiError('INVALID_EXCLUDED_INGREDIENTS', 'excludedKeys or excludedGroups contains an unknown entry.', {
      status: 400,
      fieldErrors: [{ field: 'excludedGroups', code: 'INVALID_EXCLUDED_INGREDIENTS', message: 'excludedGroups contains an unknown entry.' }]
    });
  }
  const fixed = FIXED_DIET_MEALS[dietType];
  const userExcludedGroups = [...new Set([...rawExcluded, ...mappedAllergies])];
  const clinicalAutoExcludedGroups = clinicalAutoExcludedForDiseases(declaredDiseases);
  const excludedGroups = [...new Set([...userExcludedGroups, ...clinicalAutoExcludedGroups])];
  const baseProteins = dietType === 'vegan'
    ? ['legumes', 'nuts']
    : dietType === 'vegetarian'
      ? ['legumes', 'eggs', 'dairy', 'nuts']
      : ['legumes', 'eggs', 'dairy', 'chicken', 'fish', 'meat', 'nuts'];
  const proteins = declaredDiseases.includes('lactose_intolerance') ? baseProteins.filter(p => p !== 'dairy') : baseProteins;
  const eatingStart = resolveEatingStart(d);
  const rawIfPreset = d.ifPreset ?? d.fastingPreset ?? d.fasting;
  let resolvedFasting = fixed?.fasting || 'none';
  let resolvedIfPreset = null;
  if (dietType === 'intermittent_fasting') {
    const parsed = normalizeFastingPreset(rawIfPreset, '16_8');
    if (!parsed) {
      throw apiError('FASTING_WINDOW_INVALID', 'ifPreset must be one of 12_12, 14_10, 16_8, or 18_6.', {
        status: 400,
        fieldErrors: [{ field: 'ifPreset', code: 'FASTING_WINDOW_INVALID', message: 'Invalid intermittent fasting preset.' }]
      });
    }
    resolvedFasting = parsed.fasting;
    resolvedIfPreset = parsed.preset;
  } else if (rawIfPreset != null && rawIfPreset !== '' && rawIfPreset !== 'none' && rawIfPreset !== 'off') {
    const parsed = normalizeFastingPreset(rawIfPreset, null);
    if (!parsed) {
      throw apiError('FASTING_WINDOW_INVALID', 'ifPreset must be one of 12_12, 14_10, 16_8, or 18_6.', {
        status: 400,
        fieldErrors: [{ field: 'ifPreset', code: 'FASTING_WINDOW_INVALID', message: 'Invalid intermittent fasting preset.' }]
      });
    }
    resolvedFasting = parsed.fasting;
    resolvedIfPreset = parsed.preset;
  }
  return {
    diet: dietType,
    fasting: resolvedFasting,
    ...(resolvedIfPreset ? { ifPreset: resolvedIfPreset } : {}),
    eatingStart,
    carbCycling: d.carbCycling === true,
    batchPrepMode: d.batchPrepMode === true,
    dashboardDensity: ['simple', 'pro'].includes(d.dashboardDensity) ? d.dashboardDensity : 'simple',
    region,
    region_id: region,
    unitSystem,
    unit_system: unitSystem,
    budget: d.budget || 'medium',
    meals: fixed?.meals || integer(d.mealsCount ?? 4, 2, 5, 'mealsCount'),
    proteins,
    excludedKeys: [],
    excludedFoodIds: [],
    ...(userExcludedGroups.length ? { userExcludedGroups } : {}),
    ...(clinicalAutoExcludedGroups.length ? { clinicalAutoExcludedGroups } : {}),
    excludedGroups,
    ...(rawAllergies.length ? { allergies: rawAllergies } : {})
  };
}

export function evaluateEligibility(d = {}) {
  const parqRedFlag = parseOptionalParqRedFlag(d);
  const rawRegion = d.region ?? d.regionId ?? d.region_id ?? 'egypt';
  const dobTz = d.timezone && validTimeZone(String(d.timezone).trim()) ? String(d.timezone).trim() : defaultTimezoneForRegion(rawRegion);
  const todayDate = localDate(clockNow(), dobTz);
  const rawBirthDate = d.birthDate != null && String(d.birthDate).trim() !== '' ? String(d.birthDate).trim() : null;
  let ageNum = NaN;
  if (rawBirthDate) {
    if (validDate(rawBirthDate) && rawBirthDate <= todayDate) ageNum = computeAgeFromBirthDate(rawBirthDate, todayDate);
  } else if (d.age != null && d.age !== '') {
    ageNum = Number(d.age);
  }
  const weightNum = Number(d.weight), heightNum = Number(d.height);
  const rawDiseases = d.diseases ?? d.conditions;
  const diseases = Array.isArray(rawDiseases) ? rawDiseases.filter(x => x && x !== 'none') : [];
  const injuries = Array.isArray(d.injuries) ? canonicalInjuries(d.injuries) : [];
  const gate = evaluateClinicalSafetyGate({
    age: ageNum,
    sex: d.sex,
    weight: weightNum,
    height: heightNum,
    goal: d.goal,
    serviceTrack: d.serviceTrack,
    diseases,
    injuries,
    maternalStatus: d.maternalStatus || 'none',
    parqRedFlag,
    healthConfirmed: d.healthConfirmed === true,
    dietType: d.dietType || 'balanced',
    excludedGroups: Array.isArray(d.excludedGroups) ? d.excludedGroups : [],
    clinicalFlags: d.clinicalFlags && typeof d.clinicalFlags === 'object' ? d.clinicalFlags : {},
    medications: Array.isArray(d.medications) ? d.medications : []
  });
  const { reasons, notes, questions, unsupportedInjuries, maternal } = gate;
  const calculatedBmi = (Number.isFinite(weightNum) && Number.isFinite(heightNum) && heightNum >= 120 && heightNum <= 230)
    ? weightNum / ((heightNum / 100) ** 2)
    : null;
  const clinicalMatrix = resolveClinicalNutritionProfile({
    diseases,
    maternalStatus: maternal,
    age: Number.isInteger(ageNum) ? ageNum : null,
    sex: d.sex || null,
    bmi: calculatedBmi,
    dietType: d.dietType || 'balanced',
    ramadanActive: Boolean(d.ramadanMode?.enabled),
    clinicalFlags: d.clinicalFlags && typeof d.clinicalFlags === 'object' ? d.clinicalFlags : {},
    labs: d.labs && typeof d.labs === 'object' ? d.labs : {}
  });
  const hardMatrixEscalation = clinicalMatrix.conflictEscalations.length > 0 || clinicalMatrix.triggeredHighAcuity.some(t =>
    t.selfGuidedPlanAllowed === false &&
    !(t.triggerId === 'pregnancy_high_risk_comorbidity' && diseases.includes('diabetes_t2') && !diseases.includes('diabetes_t1') && !diseases.includes('kidney') && !diseases.includes('hyperthyroid') && !d.clinicalFlags?.preeclampsia)
  );
  if (hardMatrixEscalation && !reasons.some(r => ['MULTI_CONDITION_CLINICAL_REVIEW', 'CLINICAL_OR_INJURY_REQUIRES_REVIEW', 'CLINICAL_REVIEW_REQUIRED'].includes(r.code))) {
    reasons.push({
      code: 'CLINICAL_REVIEW_REQUIRED',
      severity: 'requires_review',
      message: 'Declared clinical thresholds or overlapping therapeutic constraints require direct CuraFit Specialist Team review before plan generation.'
    });
  }
  if (d.serviceTrack !== 'nutrition_only' && injuries.length > 0 && injuries.length < 4 && !unsupportedInjuries.length) {
    try {
      const safeDraft = normalizeWeekdayDraft({
        ...d,
        injuries,
        diseases,
        age: Number.isInteger(ageNum) ? ageNum : 30,
        seniorMode: Number.isInteger(ageNum) && ageNum >= 70,
        maternalStatus: maternal
      });
      workoutPlan(safeDraft);
    } catch (err) {
      if (err?.code === 'WORKOUT_INFEASIBLE') {
        reasons.push({
          code: 'MULTI_INJURY_REQUIRES_REVIEW',
          severity: 'requires_review',
          message: 'Current injury exclusions and equipment leave no safe exercises for at least one scheduled workout day; switch to nutrition_only or seek specialist review.'
        });
      }
    }
  }
  if (d.serviceTrack !== 'workouts_only' && !reasons.length && gate.activeProteinPillars.length > 0) {
    try {
      const checkPrefs = buildNutritionPrefs(d, diseases, resolveRegionInput(d, 'egypt'), resolveUnitSystemInput(d, 'metric'));
      const avail = mealAvailabilityWithFallback(checkPrefs, library, {
        diseases,
        maternalStatus: maternal,
        clinicalFlags: d.clinicalFlags,
        medications: d.medications
      });
      if (Object.values(avail.choices || {}).some(n => n === 0)) {
        reasons.push({
          code: 'PLAN_CONSTRAINTS_UNMET',
          severity: 'requires_review',
          message: 'Current dietary exclusions leave zero eligible meals for at least one meal slot; relax exclusions or protein choices.'
        });
      } else if (Array.isArray(avail.warningCodes)) {
        avail.warningCodes.forEach((code, idx) => {
          if (code && !notes.some(n => n.code === code)) {
            notes.push({ code, severity: 'info', message: avail.warnings?.[idx] || '' });
          }
        });
      }
    } catch {}
  }
  const status = reasons.length ? 'requires_review' : questions.length ? 'needs_input' : 'eligible';
  const eligibilityReasons = [...new Set(reasons.map(r => r.message))];
  const eligibilityReasonCodes = [...new Set(reasons.map(r => r.code))];
  const warningCodes = [...new Set(notes.map(n => n.code))];
  return {
    status,
    reviewScope: 'system_generated_screening_not_medical_diagnosis',
    reasons,
    eligibilityReasons,
    eligibilityReasonCodes,
    notes,
    warningCodes,
    questions,
    seniorMode: gate.seniorMode,
    computedAge: Number.isInteger(ageNum) ? ageNum : null,
    activeProteinPillars: gate.activeProteinPillars,
    supportedAdaptations: {
      diseases: diseases.filter(x => SUPPORTED_WELLNESS_CONDITIONS.has(x)),
      injuries: injuries.filter(x => SUPPORTED_MILD_INJURIES.has(x)),
      maternalStatus: maternal
    },
    clinicalMatrix: {
      schemaVersion: clinicalMatrix.schemaVersion,
      activeConditions: clinicalMatrix.activeConditions,
      activeLifeStages: clinicalMatrix.activeLifeStages,
      mergedBounds: clinicalMatrix.mergedBounds,
      blockedDiets: clinicalMatrix.blockedDiets,
      cautionDiets: clinicalMatrix.cautionDiets,
      recommendedDiets: clinicalMatrix.recommendedDiets,
      mealFrequencyRule: clinicalMatrix.mealFrequencyRule,
      triggeredHighAcuity: clinicalMatrix.triggeredHighAcuity,
      conflictEscalations: clinicalMatrix.conflictEscalations,
      requiresSpecialistReview: clinicalMatrix.requiresSpecialistReview
    },
    permittedFunctions: status === 'requires_review'
      ? ['browse_food_catalog', 'browse_exercise_catalog', 'export_clinical_summary']
      : ['generate_plan', 'log_execution', 'adaptive_review'],
    clinicalSummary: status === 'requires_review'
      ? {
          generatedAt: isoNow(),
          ...(rawBirthDate ? { birthDate: rawBirthDate } : {}),
          age: Number.isFinite(ageNum) ? ageNum : null,
          weightKg: Number.isFinite(weightNum) ? weightNum : null,
          heightCm: Number.isFinite(heightNum) ? heightNum : null,
          declaredDiseases: diseases,
          declaredInjuries: injuries,
          maternalStatus: maternal,
          parqRedFlag: parqRedFlag ?? null,
          note: 'CuraFit Specialist Team screening summary suitable for sharing with a physician, registered dietitian, or physical therapist.'
        }
      : null
  };
}

// Acyclic Deterministic Clinical Nutrition Rule Matrix (Doc 2 — 2026.12-clinical-matrix-v6)
// Imports ONLY data/clinical-nutrition-matrix-v6.json so check-modules.mjs dependency graph remains acyclic.
import matrixData from './data/clinical-nutrition-matrix-v6.json' with { type: 'json' };

export const CLINICAL_MATRIX_VERSION = matrixData.schemaVersion;
export const CLINICAL_MATRIX_CONDITIONS = Object.freeze(Object.keys(matrixData.conditions || {}));
export const NEW_V6_CLINICAL_CONDITIONS = Object.freeze([
  'h_pylori_gastritis',
  'gerd',
  'kidney_stones',
  'gallbladder',
  'hyperthyroid',
  'osteoporosis'
]);

const RESTRICTIVE_OVERLAP_CONDITIONS = new Set([
  'celiac',
  'ibs',
  'lactose_intolerance',
  'kidney',
  'kidney_stones',
  'gallbladder',
  'favism',
  'h_pylori_gastritis'
]);

const UPPER_BOUND_KEYS = Object.freeze([
  'protein_g_per_kg_max',
  'sodium_mg_max',
  'potassium_mg_max',
  'phosphorus_mg_max',
  'sat_fat_pct_max',
  'added_sugar_g_max',
  'fat_pct_max',
  'max_fat_per_meal_g',
  'caffeine_mg_max',
  'water_cap_ml'
]);

const LOWER_BOUND_KEYS = Object.freeze([
  'protein_g_per_kg_min',
  'fiber_g_min',
  'calcium_mg_min',
  'iron_mg_min_female',
  'water_bonus_ml'
]);

export const UNMANAGEABLE_SINGLE_CONDITION_ALIASES = Object.freeze({
  dialysis: 'dialysis',
  hemodialysis: 'dialysis',
  peritoneal_dialysis: 'dialysis',
  ckd_stage_5d: 'dialysis',
  cirrhosis: 'cirrhosis',
  decompensated_liver_disease: 'cirrhosis',
  ascites: 'cirrhosis',
  hepatic_encephalopathy: 'cirrhosis',
  mash_cirrhosis: 'cirrhosis',
  post_bariatric_early: 'post_bariatric_early',
  rygb_under_6_months: 'post_bariatric_early',
  sleeve_gastrectomy_under_6_months: 'post_bariatric_early',
  bpd_ds_post_op: 'post_bariatric_early',
  active_ibd_flare: 'active_ibd_flare',
  crohns_disease_active: 'active_ibd_flare',
  ulcerative_colitis_active: 'active_ibd_flare',
  eating_disorder: 'eating_disorder',
  anorexia_nervosa: 'eating_disorder',
  bulimia_nervosa: 'eating_disorder',
  binge_eating_disorder: 'eating_disorder',
  arfid: 'eating_disorder',
  severe_disordered_eating: 'eating_disorder'
});

function isPregnant(maternalStatus) {
  return ['pregnant_t1', 'pregnant_t2', 'pregnant_t3', 'pregnant'].includes(maternalStatus);
}

export function getClinicalConditionRule(conditionKey) {
  const key = String(conditionKey || '').trim().toLowerCase();
  const normalized = key === 'diabetes' ? 'diabetes_t2' : key;
  return matrixData.conditions?.[normalized] || null;
}

export function getLifeStageModifier(lifeStageKey) {
  return matrixData.lifeStageModifiers?.[String(lifeStageKey || '').trim()] || null;
}

export function getHighAcuityTriggers() {
  return Array.isArray(matrixData.highAcuityTriggers) ? matrixData.highAcuityTriggers : [];
}

function minNonNull(current, candidate) {
  const n = candidate == null ? null : Number(candidate);
  if (n == null || !Number.isFinite(n)) return current;
  return current == null ? n : Math.min(current, n);
}

function maxNonNull(current, candidate) {
  const n = candidate == null ? null : Number(candidate);
  if (n == null || !Number.isFinite(n)) return current;
  return current == null ? n : Math.max(current, n);
}

export function resolveClinicalNutritionProfile({
  diseases = [],
  maternalStatus = 'none',
  age = null,
  sex = null,
  bmi = null,
  dietType = 'balanced',
  ramadanActive = false,
  clinicalFlags = {},
  labs = {}
} = {}) {
  const rawList = Array.isArray(diseases) ? diseases.map(x => String(x || '').trim().toLowerCase()).filter(x => x && x !== 'none') : [];
  const normalizedConds = [];
  const rawSet = new Set(rawList);
  for (const d of rawList) {
    const mapped = d === 'diabetes' ? 'diabetes_t2' : d;
    if (matrixData.conditions?.[mapped] && !normalizedConds.includes(mapped)) {
      normalizedConds.push(mapped);
    }
  }
  // Lactating mothers of G6PD-deficient infants must also strictly exclude Vicia faba (Report 3 G6PD Rule)
  if (maternalStatus === 'breastfeeding' && clinicalFlags?.infantG6pd === true && !normalizedConds.includes('favism')) {
    normalizedConds.push('favism');
  }
  const activeCondSet = new Set(normalizedConds);

  const activeLifeStages = [];
  if (isPregnant(maternalStatus)) activeLifeStages.push('pregnancy');
  if (maternalStatus === 'breastfeeding') activeLifeStages.push('lactation');
  const numAge = age == null || age === '' ? null : Number(age);
  if ((numAge != null && Number.isFinite(numAge) && numAge >= 70) || clinicalFlags?.senior70Plus === true) {
    activeLifeStages.push('senior_70_plus');
  }

  const hardSet = new Set();
  const softSet = new Set();
  const preferredSet = new Set();
  const planningContraindicatedSet = new Set();
  const blockedDietSet = new Set();
  const cautionDietSet = new Set();
  const recommendedDietSet = new Set();

  const mergedBounds = {};
  for (const k of [...UPPER_BOUND_KEYS, ...LOWER_BOUND_KEYS]) {
    mergedBounds[k] = null;
  }

  let mealsPerDayMin = null;
  let mealsPerDayMax = null;
  let maxFastingHours = null;
  let preSleepCutoffHours = null;

  for (const cKey of normalizedConds) {
    const rule = matrixData.conditions[cKey];
    if (!rule) continue;
    for (const k of rule.hardContraindicatedFoodKeys || []) hardSet.add(k);
    for (const k of rule.softLimitFoodKeys || []) softSet.add(k);
    for (const k of rule.preferredFoodKeys || []) preferredSet.add(k);
    for (const k of rule.planningContraindicatedKeys || []) planningContraindicatedSet.add(k);
    for (const d of rule.blockedDiets || []) blockedDietSet.add(d);
    for (const d of rule.cautionDiets || []) cautionDietSet.add(d);
    for (const d of rule.recommendedDiets || []) recommendedDietSet.add(d);

    const bounds = rule.dailyNutrientBounds || {};
    for (const k of UPPER_BOUND_KEYS) mergedBounds[k] = minNonNull(mergedBounds[k], bounds[k]);
    for (const k of LOWER_BOUND_KEYS) mergedBounds[k] = maxNonNull(mergedBounds[k], bounds[k]);

    const mf = rule.mealFrequencyRule;
    if (mf) {
      mealsPerDayMin = maxNonNull(mealsPerDayMin, mf.meals_per_day_min);
      mealsPerDayMax = minNonNull(mealsPerDayMax, mf.meals_per_day_max);
      maxFastingHours = minNonNull(maxFastingHours, mf.max_fasting_hours);
      preSleepCutoffHours = maxNonNull(preSleepCutoffHours, mf.pre_sleep_cutoff_hours);
    }
  }

  for (const lsKey of activeLifeStages) {
    const mod = matrixData.lifeStageModifiers?.[lsKey];
    if (!mod) continue;
    for (const k of mod.hardContraindicatedFoodKeys || []) hardSet.add(k);
    for (const k of mod.planningContraindicatedKeys || []) planningContraindicatedSet.add(k);
    for (const d of mod.blockedDiets || []) blockedDietSet.add(d);
    for (const d of mod.recommendedDiets || []) recommendedDietSet.add(d);

    const ov = mod.nutrientBoundOverrides || {};
    for (const k of UPPER_BOUND_KEYS) mergedBounds[k] = minNonNull(mergedBounds[k], ov[k]);
    for (const k of LOWER_BOUND_KEYS) {
      if (k === 'iron_mg_min_female' && ov[k] != null) continue;
      mergedBounds[k] = maxNonNull(mergedBounds[k], ov[k]);
    }
    if (ov.iron_mg_min_female != null) {
      mergedBounds.iron_mg_min_female = Number(ov.iron_mg_min_female);
    }
  }

  // Report 3 Layer-1/2 overrides:
  // 1) CKD Stage 5D Dialysis upward protein reversal (1.0-1.2 g/kg instead of 0.6-0.8 g/kg pre-dialysis)
  const isCkdDialysis = Boolean(
    rawSet.has('dialysis') ||
    rawSet.has('hemodialysis') ||
    rawSet.has('peritoneal_dialysis') ||
    rawSet.has('ckd_stage_5d') ||
    String(clinicalFlags?.ckdStage || '').toUpperCase() === '5D'
  );
  if (isCkdDialysis) {
    mergedBounds.protein_g_per_kg_min = Math.max(1.0, Number(mergedBounds.protein_g_per_kg_min ?? 0));
    mergedBounds.protein_g_per_kg_max = Math.max(1.2, Number(mergedBounds.protein_g_per_kg_max ?? 0));
  }
  // 2) SGLT2 inhibitor euglycemic DKA hard lock: block keto & enforce >=130 g/d CHO
  if (clinicalFlags?.taking_sglt2_inhibitor === true || clinicalFlags?.sglt2i === true) {
    blockedDietSet.add('keto');
    mergedBounds.carb_g_min = Math.max(130, Number(mergedBounds.carb_g_min ?? 0));
  }
  // 3) Lactation anti-ketogenic / anti-IF lock: >=200 g/d CHO
  if (maternalStatus === 'breastfeeding') {
    blockedDietSet.add('keto');
    blockedDietSet.add('intermittent_fasting');
    mergedBounds.carb_g_min = Math.max(200, Number(mergedBounds.carb_g_min ?? 0));
  }

  // Exact set precedence: hard > soft > preferred; blocked > caution > recommended
  for (const k of hardSet) {
    softSet.delete(k);
    preferredSet.delete(k);
  }
  for (const k of softSet) {
    preferredSet.delete(k);
  }
  for (const d of blockedDietSet) {
    cautionDietSet.delete(d);
    recommendedDietSet.delete(d);
  }
  for (const d of cautionDietSet) {
    recommendedDietSet.delete(d);
  }

  // Vegetarian/vegan 1.8x non-heme iron multiplier when applicable
  const normDiet = String(dietType || 'balanced').trim().toLowerCase();
  if ((normDiet === 'vegetarian' || normDiet === 'vegan') && mergedBounds.iron_mg_min_female != null) {
    mergedBounds.iron_mg_min_female = Math.round(mergedBounds.iron_mg_min_female * 1.8 * 10) / 10;
  }

  const effectiveWaterBonusMl = mergedBounds.water_cap_ml != null ? 0 : (mergedBounds.water_bonus_ml || 0);

  // Automatic conflict escalations
  const conflictEscalations = [];
  if (
    mergedBounds.protein_g_per_kg_min != null &&
    mergedBounds.protein_g_per_kg_max != null &&
    mergedBounds.protein_g_per_kg_min > mergedBounds.protein_g_per_kg_max
  ) {
    conflictEscalations.push('PROTEIN_BOUND_CONFLICT');
  }
  if (mergedBounds.water_cap_ml != null && (mergedBounds.water_bonus_ml || 0) > 0) {
    conflictEscalations.push('HYDRATION_BOUND_CONFLICT');
  }
  if (activeCondSet.has('kidney') && mergedBounds.calcium_mg_min != null && mergedBounds.calcium_mg_min > 1000) {
    conflictEscalations.push('CALCIUM_CKD_CONFLICT');
  }
  const restrictiveOverlapCount = normalizedConds.filter(c => RESTRICTIVE_OVERLAP_CONDITIONS.has(c)).length;
  if (restrictiveOverlapCount >= 3) {
    conflictEscalations.push('TRIPLE_RESTRICTIVE_OVERLAP');
  }

  // Evaluate all 15 high-acuity triggers
  const triggerById = new Map((matrixData.highAcuityTriggers || []).map(t => [t.triggerId, t]));
  const matchedTriggerIds = new Set();

  for (const d of rawList) {
    if (Object.hasOwn(UNMANAGEABLE_SINGLE_CONDITION_ALIASES, d)) {
      matchedTriggerIds.add(UNMANAGEABLE_SINGLE_CONDITION_ALIASES[d]);
    }
  }
  const eGFR = labs?.eGFR != null ? Number(labs.eGFR) : (clinicalFlags?.eGFR != null ? Number(clinicalFlags.eGFR) : null);
  const uacr = labs?.uacr != null ? Number(labs.uacr) : (clinicalFlags?.uacr != null ? Number(clinicalFlags.uacr) : null);
  const serumK = labs?.serum_K != null ? Number(labs.serum_K) : (clinicalFlags?.serumK != null ? Number(clinicalFlags.serumK) : null);
  const tg = labs?.triglycerides_mg_dl != null ? Number(labs.triglycerides_mg_dl) : (clinicalFlags?.triglycerides_mg_dl != null ? Number(clinicalFlags.triglycerides_mg_dl) : null);
  const numBmi = bmi != null && Number.isFinite(Number(bmi)) ? Number(bmi) : null;

  if (
    activeCondSet.has('kidney') && (
      (eGFR != null && eGFR < 30) ||
      (uacr != null && uacr >= 300) ||
      (serumK != null && serumK > 5.5) ||
      clinicalFlags?.persistent_acidosis === true
    )
  ) {
    matchedTriggerIds.add('ckd_stage_4_5_or_severe_albuminuria');
  }
  if (
    activeCondSet.has('kidney') &&
    activeLifeStages.includes('senior_70_plus') && (
      (eGFR != null && eGFR < 30) ||
      clinicalFlags?.frailty === true ||
      clinicalFlags?.sarcopenia === true ||
      (numBmi != null && numBmi < 20)
    )
  ) {
    matchedTriggerIds.add('ckd_plus_senior_70_plus_frailty');
  }
  if (activeCondSet.has('kidney') && activeCondSet.has('hyperthyroid')) {
    matchedTriggerIds.add('ckd_plus_hyperthyroid_catabolic_conflict');
  }
  if (activeCondSet.has('kidney') && (activeCondSet.has('kidney_stones') || activeCondSet.has('gout'))) {
    matchedTriggerIds.add('ckd_plus_kidney_stones_or_gout_hydration_conflict');
  }
  if (
    activeCondSet.has('kidney') &&
    (activeCondSet.has('diabetes_t1') || activeCondSet.has('diabetes_t2')) && (
      (eGFR != null && eGFR < 45) ||
      (uacr != null && uacr >= 300) ||
      activeCondSet.has('diabetes_t1')
    )
  ) {
    matchedTriggerIds.add('ckd_plus_diabetes_advanced');
  }
  if (
    activeLifeStages.includes('pregnancy') && (
      activeCondSet.has('diabetes_t1') ||
      activeCondSet.has('diabetes_t2') ||
      activeCondSet.has('kidney') ||
      activeCondSet.has('hyperthyroid') ||
      rawSet.has('hypertension_stage2_or_preeclampsia') ||
      clinicalFlags?.preeclampsia === true
    )
  ) {
    matchedTriggerIds.add('pregnancy_high_risk_comorbidity');
  }
  if (
    (activeCondSet.has('diabetes_t1') || activeCondSet.has('diabetes_t2')) &&
    (clinicalFlags?.taking_sglt2_inhibitor === true || clinicalFlags?.taking_insulin === true || clinicalFlags?.taking_sulfonylurea === true) &&
    (normDiet === 'keto' || normDiet === 'intermittent_fasting' || ramadanActive === true)
  ) {
    matchedTriggerIds.add('diabetes_medicated_fasting_or_ketogenic_request');
  }
  if (tg != null && tg >= 500) {
    matchedTriggerIds.add('severe_hypertriglyceridemia');
  }
  if (restrictiveOverlapCount >= 3) {
    matchedTriggerIds.add('triple_restrictive_gi_or_allergen_overlap');
  }
  const hasGiAlarm = Boolean(
    clinicalFlags?.dysphagia ||
    clinicalFlags?.gi_bleeding ||
    clinicalFlags?.melena ||
    clinicalFlags?.unexplained_weight_loss ||
    clinicalFlags?.persistent_vomiting
  );
  const hasHighRiskIda = Boolean(
    activeCondSet.has('anemia') &&
    clinicalFlags?.newly_diagnosed_uninvestigated === true &&
    (sex === 'male' || (numAge != null && numAge >= 55))
  );
  if ((hasGiAlarm && (activeCondSet.has('gerd') || activeCondSet.has('h_pylori_gastritis'))) || hasHighRiskIda) {
    matchedTriggerIds.add('gi_alarm_symptoms_or_unexplained_ida_high_risk');
  }

  const triggeredHighAcuity = [...matchedTriggerIds]
    .map(id => triggerById.get(id))
    .filter(Boolean)
    .map(t => ({
      triggerId: t.triggerId,
      triggerType: t.triggerType,
      requiresSpecialistReview: t.requiresSpecialistReview,
      selfGuidedPlanAllowed: t.selfGuidedPlanAllowed,
      specialistReferral: t.specialistReferral
    }));

  const requiresSpecialistReview = Boolean(
    conflictEscalations.length > 0 ||
    triggeredHighAcuity.some(t => t.requiresSpecialistReview)
  );

  return {
    schemaVersion: CLINICAL_MATRIX_VERSION,
    activeConditions: normalizedConds,
    activeLifeStages,
    hardContraindicatedFoodKeys: [...hardSet],
    softLimitFoodKeys: [...softSet],
    preferredFoodKeys: [...preferredSet],
    planningContraindicatedKeys: [...planningContraindicatedSet],
    blockedDiets: [...blockedDietSet],
    cautionDiets: [...cautionDietSet],
    recommendedDiets: [...recommendedDietSet],
    mergedBounds: {
      ...mergedBounds,
      effective_water_bonus_ml: effectiveWaterBonusMl
    },
    mealFrequencyRule: {
      mealsPerDayMin,
      mealsPerDayMax,
      maxFastingHours,
      preSleepCutoffHours
    },
    triggeredHighAcuity,
    conflictEscalations,
    requiresSpecialistReview
  };
}

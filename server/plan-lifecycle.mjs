import { clockNow, isoNow } from './clock.mjs';
import {
  makeWeek,
  estimateNeeds,
  applyDietMacroTargets,
  fitMeal,
  planningTemplates,
  scaleSnapshot,
  sumSnapshots,
  assessDay,
  validatePreferences,
  nutritionQualityIssues,
  checkPlanFeasibility
} from '../planner-core.mjs';
import { FIXED_DIET_MEALS, assertDietDay, isDietUnsafeForProfile, normalizeFastingPreset } from '../diet-patterns.mjs';
import { CLINICAL_CONSTANTS } from '../clinical-constants.mjs';
import { workoutPlan, normalizeHomeEquipment } from './workouts.mjs';
import { library, activePlan, migratePlanGroceryChecks } from './food.mjs';
import { ensureTrainingState, forkWorkout } from './training-state.mjs';
import {
  buildCustomHybridMealPlan,
  buildRoutinePayloadForState,
  evaluateRoutineCompatibility,
  isProForRoutine
} from './custom-meal-builder.mjs';
import { apiError } from '../coaching-error.mjs';
import {
  localDate,
  dateOffset,
  validDate,
  validTimeZone,
  number,
  integer,
  stringList,
  normalizeLocale,
  MATERNAL_STATUSES,
  normalizeWeekdayDraft,
  canonicalInjuries,
  isPregnantStatus,
  minSafeEnergyFloor,
  resolveProfileBirthDateAndAge,
  effectiveProfileWithLiveAge,
  hasMultiConditionClinicalReview,
  resolveUnitSystemInput,
  resolveRegionInput,
  computeActiveProteinPillars,
  evaluateClinicalSafetyGate,
  buildCalibrationMetadata,
  buildSpecialistHighlights,
  resolveEffectiveWeightKg
} from '../coaching-shared.mjs';
import {
  SUPPORTED_WELLNESS_CONDITIONS,
  SUPPORTED_MILD_INJURIES,
  userTz,
  userToday,
  discardPending,
  isRamadanActiveOnDate,
  normalize
} from './account-state.mjs';
import { dailyWaterTarget, resolveRestAndWorkoutWaterTargets, buildHydrationCalibrationReasons } from './hydration-targets.mjs';
import {
  cleanList,
  defaultTimezoneForRegion,
  defaultLocaleForRegion,
  parseOptionalParqRedFlag,
  assertNoConflictingConditions,
  clinicalAutoExcludedForDiseases,
  buildNutritionPrefs,
  evaluateEligibility
} from './clinical-eligibility.mjs';

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function profileWithRecentBodyFat(s, baseProfile, referenceDate) {
  const measurements = Array.isArray(s?.bodyMeasurements) ? s.bodyMeasurements : [];
  const latestBf = [...measurements]
    .filter(m => m && m.bodyFatPct != null && Number.isFinite(Number(m.bodyFatPct)) && m.date && m.date <= referenceDate && m.date >= dateOffset(referenceDate, -60))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)))
    .at(-1);
  if (latestBf) {
    return { ...baseProfile, bodyFatPct: Number(latestBf.bodyFatPct), bodyFatPctRecordedAt: latestBf.date, referenceDate };
  }
  if (baseProfile?.bodyFatPct != null && Number.isFinite(Number(baseProfile.bodyFatPct))) {
    return { ...baseProfile, referenceDate };
  }
  return baseProfile;
}

export function applyDietMacroPreview(targets, dietType, profileOrWeight) {
  const prof = profileOrWeight && typeof profileOrWeight === 'object' ? profileOrWeight : { weight: profileOrWeight };
  return applyDietMacroTargets(targets, dietType, prof);
}

export function shouldResetNutritionContext(prevProfile, nextProfile, prevPlan, nextPlan, prevTrack, nextTrack) {
  if (!prevProfile || !prevPlan) return true;
  if (prevTrack !== nextTrack) return true;
  if (prevProfile.goal !== nextProfile.goal) return true;
  if (Boolean(prevProfile.recomposition) !== Boolean(nextProfile.recomposition)) return true;
  if ((prevProfile.goalPace || 'moderate') !== (nextProfile.goalPace || 'moderate')) return true;
  if ((prevProfile.activity || 'sedentary') !== (nextProfile.activity || 'sedentary')) return true;
  if ((prevProfile.maternalStatus || 'none') !== (nextProfile.maternalStatus || 'none')) return true;
  if (prevPlan?.targets?.energy != null && nextPlan?.targets?.energy != null && Math.abs(Number(nextPlan.targets.energy) - Number(prevPlan.targets.energy)) >= 100) return true;
  return false;
}

export function mergeTodayPreservingLoggedSlots(prevToday, newToday, todayEntries = []) {
  if (!prevToday || !newToday) {
    return { mergedToday: newToday, preservedLoggedSlotsCount: 0, refreshedTodaySlotsCount: newToday?.meals?.length || 0 };
  }
  const loggedMealIds = new Set(todayEntries.filter(e => e.mealId).map(e => String(e.mealId)));
  const prevMeals = Array.isArray(prevToday.meals) ? prevToday.meals : [];
  for (const entry of todayEntries) {
    if (entry?.source === 'planned' && !entry.mealId && entry.slot) {
      const matched = prevMeals.find(m => m.slot === entry.slot && !loggedMealIds.has(String(m.id)));
      if (matched) loggedMealIds.add(String(matched.id));
    }
  }
  const loggedBySlot = new Map();
  const leftoverLogged = [];
  for (const pm of prevMeals) {
    if (!loggedMealIds.has(String(pm.id))) continue;
    const arr = loggedBySlot.get(pm.slot) || [];
    arr.push(pm);
    loggedBySlot.set(pm.slot, arr);
  }
  const mergedMeals = [];
  let preservedLoggedSlotsCount = 0;
  let refreshedTodaySlotsCount = 0;
  for (const nm of (newToday.meals || [])) {
    const slotQueue = loggedBySlot.get(nm.slot);
    if (slotQueue && slotQueue.length) {
      mergedMeals.push(structuredClone(slotQueue.shift()));
      preservedLoggedSlotsCount++;
    } else {
      mergedMeals.push(nm);
      refreshedTodaySlotsCount++;
    }
  }
  for (const rem of loggedBySlot.values()) {
    for (const pm of rem) {
      leftoverLogged.push(structuredClone(pm));
      preservedLoggedSlotsCount++;
    }
  }
  if (leftoverLogged.length) mergedMeals.push(...leftoverLogged);
  const loggedDrinkIds = new Set(todayEntries.filter(e => e.plannedDrinkId).map(e => String(e.plannedDrinkId)));
  const preservedDrinks = (Array.isArray(prevToday.plannedDrinks) ? prevToday.plannedDrinks : [])
    .filter(pd => loggedDrinkIds.has(String(pd.id)))
    .map(pd => structuredClone(pd));
  const preservedDrinkKeys = new Set(preservedDrinks.map(pd => String(pd.drinkId || pd.id)));
  const refreshedDrinks = (Array.isArray(newToday.plannedDrinks) ? newToday.plannedDrinks : [])
    .filter(pd => !preservedDrinkKeys.has(String(pd.drinkId || pd.id)));
  const mergedDrinks = [...preservedDrinks, ...refreshedDrinks];
  const summary = sumSnapshots([...mergedMeals.map(m => m.snapshot), ...mergedDrinks.map(pd => pd.snapshot)]);
  return {
    mergedToday: {
      ...newToday,
      ...(refreshedTodaySlotsCount === 0 && prevToday.targets ? { targets: structuredClone(prevToday.targets) } : {}),
      meals: mergedMeals,
      ...(mergedDrinks.length ? { plannedDrinks: mergedDrinks } : {}),
      summary
    },
    preservedLoggedSlotsCount,
    refreshedTodaySlotsCount
  };
}

export function syncNutritionPlanWithWorkoutSchedule(s, currDate, reason = 'Workout schedule updated') {
  const current = activePlan(s);
  if (!current || !Array.isArray(current.days)) return;
  const workoutDaySet = new Set(Array.isArray(s.profile?.workoutDays) ? s.profile.workoutDays : []);
  const overrides = (s.scheduleOverrides || []).filter(o => !s.workoutPlan?.id || o.planId === s.workoutPlan.id);
  const isWorkoutOnDate = dStr => {
    if (overrides.some(o => o.toDate === dStr)) return true;
    if (overrides.some(o => o.fromDate === dStr)) return false;
    return workoutDaySet.has(new Date(dStr + 'T12:00:00Z').getUTCDay());
  };
  const plan = structuredClone(current);
  plan.id = 'plan-' + crypto.randomUUID();
  plan.parent_id = current.id;
  plan.created_at = isoNow();
  plan.changeReason = reason;
  plan.profile = structuredClone(s.profile);
  const ccActive = Boolean(plan.targets?.carb_cycling && plan.targets?.carb_cycling_workout_multiplier && plan.targets?.carb_cycling_rest_multiplier);
  const floor = minSafeEnergyFloor(s.profile);
  for (const day of plan.days) {
    if (day.date < currDate) continue;
    const nextIsWorkout = isWorkoutOnDate(day.date);
    const changedFlag = Boolean(day.is_workout_day) !== nextIsWorkout;
    day.is_workout_day = nextIsWorkout;
    if (ccActive && changedFlag && day.targets && !(s.foodEntries || []).some(e => e.date === day.date)) {
      const mult = nextIsWorkout ? Number(plan.targets.carb_cycling_workout_multiplier) : Number(plan.targets.carb_cycling_rest_multiplier);
      const baseE = Number(plan.targets.energy || day.targets.energy || 2000);
      const nextE = Math.max(floor, Math.min(CLINICAL_CONSTANTS.MAX_ENERGY_CEILING, Math.round((baseE * mult) / 10) * 10));
      day.targets = {
        ...day.targets,
        energy: nextE,
        carbs: Math.round(Math.max(0, nextE - Number(day.targets.protein || 0) * 4 - Number(day.targets.fat || 0) * 9) / 4 * 10) / 10,
        carb_cycling_day_type: nextIsWorkout ? 'high_carb_training' : 'lower_carb_rest'
      };
    }
  }
  migratePlanGroceryChecks(s, current.id, plan.id, plan.created_at);
  s.plans.push(plan);
  s.active_plan_id = plan.id;
}

export function retargetPlan(plan, energy, prefs, effective, profile = null) {
  const effectiveProfile = profile || plan.profile || {};
  const previous = structuredClone(plan.targets);
  const isPregnant = isPregnantStatus(effectiveProfile?.maternalStatus);
  const hasGlycemic = Array.isArray(effectiveProfile?.diseases) && effectiveProfile.diseases.some(d => ['diabetes', 'diabetes_t1', 'diabetes_t2', 'insulin_resistance', 'pcos'].includes(d));
  const calcMacrosForEnergy = targetE => {
    const fatShare = Math.max(0.20, Math.min(0.45, Number(previous.fat) * 9 / Math.max(1, Number(previous.energy) - Number(previous.protein) * 4)));
    let fat = Math.round(Math.max(targetE * 0.20, (targetE - previous.protein * 4) * fatShare) / 9);
    let carbs = Math.round(Math.max(0, targetE - previous.protein * 4 - fat * 9) / 4);
    if (isPregnant && !['keto', 'low_carb'].includes(prefs?.diet) && carbs < CLINICAL_CONSTANTS.PREGNANCY_MIN_CARBS_G) {
      carbs = CLINICAL_CONSTANTS.PREGNANCY_MIN_CARBS_G;
      fat = Math.round(Math.max(targetE * 0.20, targetE - previous.protein * 4 - carbs * 4) / 9);
    }
    if (hasGlycemic && !['keto', 'low_carb'].includes(prefs?.diet)) {
      const maxGlycCarbs = Math.round((targetE * 0.44) / 4);
      if (carbs > maxGlycCarbs) {
        carbs = maxGlycCarbs;
        fat = Math.round(Math.max(targetE * 0.20, targetE - previous.protein * 4 - carbs * 4) / 9);
      }
    }
    return { energy: targetE, protein: previous.protein, fat, carbs };
  };
  const baseMacros = calcMacrosForEnergy(energy);
  plan.targets.energy = baseMacros.energy;
  plan.targets.protein = baseMacros.protein;
  plan.targets.fat = baseMacros.fat;
  plan.targets.carbs = baseMacros.carbs;
  const ccActive = Boolean(plan.targets?.carb_cycling && plan.targets?.carb_cycling_workout_multiplier && plan.targets?.carb_cycling_rest_multiplier);
  const floor = minSafeEnergyFloor(effectiveProfile);
  const templateMap = new Map();
  for (const t of library.templates || []) templateMap.set(t.id, t);
  try {
    for (const t of planningTemplates(library, prefs || { diet: 'balanced', region: 'egypt' }, true, effectiveProfile)) templateMap.set(t.id, t);
  } catch {}
  const fitOpts = {
    capProtein: Boolean(effectiveProfile?.diseases?.includes('kidney') || effectiveProfile?.diseases?.includes('gout')),
    reduceCarbs: Boolean(hasGlycemic && !['keto', 'low_carb'].includes(prefs?.diet || 'balanced'))
  };
  for (const day of plan.days) {
    day.targets ||= structuredClone(previous);
    if (day.date < effective) continue;
    assertDietDay(day.meals.map(m => m.snapshot), prefs.diet, day.targets, effectiveProfile);
    if (nutritionQualityIssues(sumSnapshots(day.meals.map(m => m.snapshot)), day.targets).length) {
      throw apiError('ENERGY_CHANGE_TARGETS_UNMET', 'Proposed calorie change cannot satisfy minimum protein or nutrition targets.', { status: 400 });
    }
    const prevDayEnergy = Number(day.targets.energy || previous.energy || energy);
    const nextDayEnergy = ccActive
      ? Math.max(floor, Math.min(CLINICAL_CONSTANTS.MAX_ENERGY_CEILING, Math.round((energy * (day.is_workout_day ? Number(plan.targets.carb_cycling_workout_multiplier) : Number(plan.targets.carb_cycling_rest_multiplier))) / 10) * 10))
      : energy;
    const dayMacros = calcMacrosForEnergy(nextDayEnergy);
    const dayFactor = nextDayEnergy / Math.max(1, prevDayEnergy);
    day.targets = {
      ...structuredClone(plan.targets),
      ...dayMacros,
      ...(ccActive ? { carb_cycling_day_type: day.is_workout_day ? 'high_carb_training' : 'lower_carb_rest' } : {})
    };
    for (const meal of day.meals) {
      meal.id = crypto.randomUUID();
      const nextMealEnergy = Math.max(1, Math.round(Number(meal.target_energy || meal.snapshot?.values?.energy || 300) * dayFactor * 10) / 10);
      const fixedMealProtein = Number(meal.target_protein ?? meal.snapshot?.values?.protein ?? 0);
      meal.target_energy = nextMealEnergy;
      meal.target_protein = fixedMealProtein;
      const tpl = meal.snapshot?.template_id ? templateMap.get(meal.snapshot.template_id) : null;
      if (tpl) {
        meal.snapshot = fitMeal(tpl, nextMealEnergy, fixedMealProtein, library, fitOpts);
      } else {
        meal.snapshot = scaleSnapshot(meal.snapshot, dayFactor);
      }
    }
    const mains = day.meals.filter(m => m.slot !== 'snack');
    if (mains.length) {
      for (let pass = 0; pass < 3; pass++) {
        const cur = sumSnapshots(day.meals.map(m => m.snapshot)).values;
        const eGap = day.targets.energy - Number(cur.energy);
        const pGap = day.targets.protein - Number(cur.protein);
        if (Math.abs(eGap) < day.targets.energy * 0.02 && Math.abs(pGap) < day.targets.protein * 0.025) break;
        for (const m of mains) {
          const tpl = m.snapshot?.template_id ? templateMap.get(m.snapshot.template_id) : null;
          if (!tpl) continue;
          const nextE = Math.max(1, Number(m.snapshot.values.energy) + eGap / mains.length);
          const nextP = Math.max(1, Number(m.snapshot.values.protein) + pGap / mains.length);
          const candidate = fitMeal(tpl, nextE, nextP, library, fitOpts);
          const nextSnaps = day.meals.map(x => x === m ? candidate : x.snapshot);
          try { assertDietDay(nextSnaps, prefs.diet, day.targets, effectiveProfile); } catch { continue; }
          const curErr = Math.abs(Number(cur.energy) - day.targets.energy) / Math.max(1, day.targets.energy) + Math.abs(Number(cur.protein) - day.targets.protein) / Math.max(1, day.targets.protein) * 2;
          const nextSum = sumSnapshots(nextSnaps).values;
          const nextErr = Math.abs(Number(nextSum.energy) - day.targets.energy) / Math.max(1, day.targets.energy) + Math.abs(Number(nextSum.protein) - day.targets.protein) / Math.max(1, day.targets.protein) * 2;
          if (nextErr < curErr) m.snapshot = candidate;
        }
      }
    }
    assertDietDay(day.meals.map(m => m.snapshot), prefs.diet, day.targets, effectiveProfile);
    day.summary = sumSnapshots(day.meals.map(m => m.snapshot));
    if (nutritionQualityIssues(day.summary, day.targets).length) {
      throw apiError('ENERGY_CHANGE_TARGETS_UNMET', 'Proposed calorie change cannot satisfy minimum protein or nutrition targets.', { status: 400 });
    }
  }
  plan.warnings = plan.days.flatMap(d => {
    const messages = assessDay(d.summary, d.targets || plan.targets, {
      userModified: Boolean(d.userModified),
      diet: prefs?.diet,
      conditions: d.targets?.medical_conditions || effectiveProfile?.diseases
    });
    return messages.length ? [{ date: d.date, messages }] : [];
  });
  return plan;
}

export function validateEnergyChange(s, energy, delta = 0) {
  if (delta < 0 && isPregnantStatus(s.profile?.maternalStatus)) {
    throw apiError('MATERNAL_CALORIE_CUT_BLOCKED', 'Calorie reductions are disabled during pregnancy for maternal safety.', { status: 422 });
  }
  const floor = minSafeEnergyFloor(s.profile);
  if (energy < floor || energy > 4200) {
    throw apiError('ENERGY_CHANGE_OUT_OF_RANGE', 'Adjusted daily calories exceed safe planning bounds (1200/1500/1600/1800..4200 kcal).', { status: 400 });
  }
  if (delta < 0 && s.profile) {
    const baseTdee = Number(activePlan(s)?.targets?.tdee) || estimateNeeds(s.profile).tdee;
    if (s.profile.maternalStatus === 'breastfeeding' && energy < Math.round((baseTdee + 400 - 300) / 10) * 10) {
      throw apiError('ENERGY_CHANGE_OUT_OF_RANGE', 'Breastfeeding deficit cannot exceed -300 kcal/day below lactation maintenance.', { status: 400 });
    }
    if (s.profile.seniorMode && energy < Math.round((baseTdee - 400) / 10) * 10) {
      throw apiError('ENERGY_CHANGE_OUT_OF_RANGE', 'Senior safety mode (70+) caps daily calorie deficit at -400 kcal/day.', { status: 400 });
    }
  }
}

export function generateWeeklyPlanWithRoutine(s, planProfile, prefs, startDate, seed, acceptedEnergy = null, { calibrationEvents = null, skipRoutine = false } = {}) {
  const enrichedProfile = profileWithRecentBodyFat(s, planProfile, startDate);
  if (!skipRoutine && s.routineMealProfile?.enabled) {
    const tempState = {
      ...s,
      profile: enrichedProfile,
      preferences: prefs,
      ...(acceptedEnergy != null ? { nutritionAdjustment: { energy: acceptedEnergy } } : {})
    };
    const routinePayload = buildRoutinePayloadForState(tempState, {
      isRamadan: Boolean(s.ramadanMode?.enabled),
      isPro: isProForRoutine(s),
      startDate
    });
    if (routinePayload) {
      try {
        const res = buildCustomHybridMealPlan(tempState, routinePayload, { previewOnly: false, now: clockNow(), recalculateTargets: true });
        if (res.canCommit) {
          if (s.routineMealProfile) s.routineMealProfile = { ...s.routineMealProfile, pausedConflicts: [] };
          return {
            id: `plan-${seed}`,
            start_date: res.days[0]?.date || startDate,
            end_date: res.days.at(-1)?.date || res.endDate,
            source: 'user_hybrid_builder',
            autoFillGaps: res.autoFillGaps,
            profile: structuredClone(enrichedProfile),
            preferences: structuredClone(prefs || {}),
            targets: structuredClone(res.targets),
            days: res.days,
            warnings: res.warnings,
            clinicalWarnings: res.clinicalWarnings,
            engine_version: 'weekly-planner-0.11.0',
            data_version: library.data_version
          };
        }
        const conflicts = [
          ...(res.clinicalWarnings || []).filter(w => w.severity === 'blocked').map(w => ({ code: w.code, slot: w.slot || null, message: w.message })),
          ...(res.gaps || []).filter(g => g.severity === 'hard').map(g => ({ code: g.type, slot: g.slot || null, message: g.message }))
        ];
        if (s.routineMealProfile) {
          s.routineMealProfile = { ...s.routineMealProfile, enabled: false, pausedConflicts: conflicts, updatedAt: isoNow() };
        }
        if (Array.isArray(calibrationEvents)) {
          calibrationEvents.push({ code: 'ROUTINE_PAUSED_DUE_TO_CONFLICT', domain: 'nutrition', message: 'Your saved meal routine was paused because one or more dishes conflict with your updated settings; your draft is preserved for editing.' });
        }
      } catch (err) {
        if (s.routineMealProfile) {
          s.routineMealProfile = { ...s.routineMealProfile, enabled: false, pausedConflicts: [{ code: err?.code || 'ROUTINE_INCOMPATIBLE', message: err?.message || 'Saved routine conflicts with updated settings.' }], updatedAt: isoNow() };
        }
        if (Array.isArray(calibrationEvents)) {
          calibrationEvents.push({ code: 'ROUTINE_PAUSED_DUE_TO_CONFLICT', domain: 'nutrition', message: 'Your saved meal routine was paused because one or more dishes conflict with your updated settings; your draft is preserved for editing.' });
        }
      }
    }
  }
  if (isRamadanActiveOnDate(s.ramadanMode, startDate)) {
    try {
      const ramState = {
        ...s,
        profile: enrichedProfile,
        preferences: prefs,
        ...(acceptedEnergy != null ? { nutritionAdjustment: { energy: acceptedEnergy } } : {})
      };
      const ramRes = buildCustomHybridMealPlan(
        ramState,
        { slots: {}, dailyDrinks: [], autoFillGaps: true, startDate },
        { previewOnly: false, now: clockNow(), allowAutoOnly: true, recalculateTargets: true }
      );
      if (ramRes.canCommit) {
        return {
          id: `plan-${seed}`,
          start_date: ramRes.days[0]?.date || startDate,
          end_date: ramRes.days.at(-1)?.date || ramRes.endDate,
          source: 'ramadan_schedule',
          autoFillGaps: true,
          profile: structuredClone(enrichedProfile),
          preferences: structuredClone(prefs || {}),
          targets: structuredClone(ramRes.targets),
          days: ramRes.days,
          warnings: ramRes.warnings,
          clinicalWarnings: ramRes.clinicalWarnings,
          engine_version: 'weekly-planner-0.11.0',
          data_version: library.data_version
        };
      }
    } catch {}
  }
  return makeWeek(enrichedProfile, prefs, library, startDate, seed, acceptedEnergy);
}

export function adjustCalories(s, a) {
  const currDate = userToday(s);
  if (s.profile?.birthDate) s.profile = effectiveProfileWithLiveAge(s.profile, currDate);
  const previous = activePlan(s), energy = Number(previous.targets.energy) + a.delta;
  validateEnergyChange(s, energy, a.delta);
  const effective = dateOffset(currDate, 1);
  if (s.foodEntries.some(e => e.date >= effective)) {
    throw apiError('FUTURE_FOOD_ENTRIES_CONFLICT', 'Food logs already exist on or after the effective adjustment date.', { status: 400 });
  }
  let plan;
  if (previous.source === 'user_hybrid_builder' && s.routineMealProfile?.enabled) {
    const reSolved = generateWeeklyPlanWithRoutine(s, { ...s.profile, weight: resolveEffectiveWeightKg(s) }, s.preferences, previous.start_date || currDate, crypto.randomUUID(), energy);
    plan = structuredClone(reSolved);
    plan.id = 'plan-' + crypto.randomUUID();
    plan.programId = previous.programId || previous.id;
    plan.parent_id = previous.id;
    plan.created_at = isoNow();
    plan.effective_from = effective;
    plan.changeReason = a.reason;
    plan.days = plan.days.map(d => {
      if (d.date < effective) {
        const prevDay = (previous.days || []).find(pd => pd.date === d.date);
        if (prevDay) return structuredClone(prevDay);
      }
      return d;
    });
  } else {
    plan = structuredClone(previous);
    plan.id = 'plan-' + crypto.randomUUID();
    plan.programId = previous.programId || previous.id;
    plan.parent_id = previous.id;
    plan.created_at = isoNow();
    plan.effective_from = effective;
    plan.changeReason = a.reason;
    retargetPlan(plan, energy, s.preferences, effective, s.profile);
  }
  const calMeta = buildCalibrationMetadata({
    calibrationReasons: [a.reasonCode || 'CALORIE_ADAPTATION_APPLIED', ...(plan.targets?.noteCodes || []), ...buildHydrationCalibrationReasons(dailyWaterTarget(s, currDate), s.preferences?.diet || 'balanced')],
    adjustedCalories: plan.targets.energy,
    previousCalories: previous.targets.energy,
    adjustedMacros: { protein: plan.targets.protein, carbs: plan.targets.carbs, fat: plan.targets.fat },
    injuries: s.onboarding?.serviceTrack === 'nutrition_only' ? [] : (s.onboarding?.workoutPrefs?.injuries || []),
    seniorMode: Boolean(s.profile?.seniorMode),
    maternalStatus: s.profile?.maternalStatus || 'none',
    dietType: s.preferences?.diet || 'balanced',
    diseases: s.profile?.diseases || [],
    excludedGroups: s.preferences?.excludedGroups || []
  });
  plan.calibrationMetadata = calMeta;
  s.lastCalibrationMetadata = calMeta;
  migratePlanGroceryChecks(s, previous.id, plan.id, plan.created_at);
  s.plans.push(plan);
  s.active_plan_id = plan.id;
  s.lastCalorieChange = clockNow();
  s.nutritionAdjustment = { energy, protein: plan.targets.protein, effectiveFrom: effective, reason: a.reason };
}

export function previewPlan(d = {}) {
  const normalized = normalizeWeekdayDraft(d);
  const parqRedFlag = parseOptionalParqRedFlag(normalized);
  const rawDiseases = normalized.diseases ?? normalized.conditions;
  const region = resolveRegionInput(normalized, 'egypt');
  const unitSystem = resolveUnitSystemInput(normalized, 'metric');
  const elig = evaluateEligibility({ ...normalized, region, unitSystem, diseases: rawDiseases });
  const tz = normalized.timezone && validTimeZone(normalized.timezone) ? normalized.timezone : defaultTimezoneForRegion(region);
  const currDate = localDate(clockNow(), tz);
  const { birthDate, age } = resolveProfileBirthDateAndAge(normalized, currDate);
  const weight = number(normalized.weight, 35, 250, 'weight'), height = number(normalized.height, 120, 230, 'height');
  if (!['male', 'female'].includes(normalized.sex)) throw apiError('INVALID_SEX', 'sex must be male or female.', { status: 400 });
  const goal = normalized.goal || 'maintain';
  if (!['lose', 'maintain', 'gain', 'muscle_gain'].includes(goal)) throw apiError('INVALID_GOAL', 'goal must be one of lose, maintain, gain, or muscle_gain.', { status: 400 });
  const maternalStatus = normalized.maternalStatus || 'none';
  if (!MATERNAL_STATUSES.has(maternalStatus)) throw apiError('CLINICAL_REVIEW_REQUIRED', 'Unsupported maternalStatus value.', { status: 400 });
  if (maternalStatus !== 'none' && (normalized.sex !== 'female' || age > 50)) throw apiError('INVALID_MATERNAL_PROFILE', 'Maternal status is only applicable to female profiles aged 18 to 50.', { status: 400 });
  if (isPregnantStatus(maternalStatus) && goal === 'lose') throw apiError('MATERNAL_CALORIE_CUT_BLOCKED', 'Calorie reductions are disabled during pregnancy for maternal safety.', { status: 422 });
  const bmi = weight / ((height / 100) ** 2);
  if (bmi < 12.5 || bmi > 65) throw apiError('BMI_OUT_OF_RANGE', 'Calculated BMI is outside the standard CuraFit Specialist Team planning range (12.5..65).', { status: 400 });
  if (bmi < 18.5 && goal === 'lose') throw apiError('WEIGHT_LOSS_UNDERWEIGHT_UNSAFE', 'Weight loss plans are not suitable when current BMI is below 18.5.', { status: 400 });
  const targetWeight = (goal === 'maintain' || normalized.targetWeight == null || normalized.targetWeight === '') ? null : number(normalized.targetWeight, 35, 250, 'targetWeight');
  const bmiWarningOverride = normalized.bmiWarningOverride === true;
  if (targetWeight && goal === 'lose' && (targetWeight >= weight || (!bmiWarningOverride && targetWeight / (height / 100) ** 2 < 18.5))) {
    throw apiError('INVALID_TARGET_WEIGHT', 'targetWeight is inconsistent with your goal and safe BMI floor (18.5).', { status: 400 });
  }
  if (targetWeight && ((goal === 'gain' && targetWeight <= weight) || (goal === 'muscle_gain' && targetWeight < weight))) {
    throw apiError('INVALID_TARGET_WEIGHT', 'targetWeight for weight gain must be greater than current weight.', { status: 400 });
  }
  const declaredDiseases = cleanList(rawDiseases);
  assertNoConflictingConditions(declaredDiseases);
  const prefs = buildNutritionPrefs(normalized, declaredDiseases, region, unitSystem);
  const dietType = prefs.diet;
  const clinicalFlags = normalized.clinicalFlags && typeof normalized.clinicalFlags === 'object' ? normalized.clinicalFlags : {};
  const medications = Array.isArray(normalized.medications) ? normalized.medications : [];
  if (normalized.serviceTrack !== 'workouts_only' && isDietUnsafeForProfile(dietType, { diseases: declaredDiseases, maternalStatus, goal, clinicalFlags, medications })) {
    throw apiError('MEDICAL_DIET_CONFLICT', 'The selected diet pattern is contraindicated for your declared medical conditions, maternal status, or goal.', { status: 400, params: { dietType } });
  }
  if (normalized.serviceTrack !== 'workouts_only' && prefs.fasting && prefs.fasting !== 'none' && isDietUnsafeForProfile('intermittent_fasting', { diseases: declaredDiseases, maternalStatus, goal, clinicalFlags, medications })) {
    throw apiError('MEDICAL_DIET_CONFLICT', 'Intermittent fasting windows are contraindicated for your declared medical conditions, maternal status, or goal.', { status: 400, params: { dietType: 'intermittent_fasting' } });
  }
  if (normalized.serviceTrack !== 'workouts_only') validatePreferences(prefs, library);
  const extDays = Array.isArray(normalized.externalTrainingDays) ? normalized.externalTrainingDays : [];
  const workoutDaysCount = normalized.serviceTrack === 'nutrition_only'
    ? extDays.length
    : (normalized.selectedWorkoutDays?.length ? normalized.selectedWorkoutDays.length : (normalized.workoutDaysCount ?? 3));
  const seniorMode = age >= 70 || normalized.seniorMode === true;
  const recomposition = goal === 'muscle_gain' && targetWeight != null && Math.abs(targetWeight - weight) < 0.5;
  const effectiveGoalPace = (maternalStatus === 'breastfeeding' && goal === 'lose') ? 'slow' : (normalized.goalPace || 'moderate');
  const previewProfile = {
    age, weight, height, sex: normalized.sex, goal,
    targetWeight, goalPace: effectiveGoalPace,
    activity: normalized.activity || normalized.dailyActivity || 'light',
    trainingDays: workoutDaysCount,
    diseases: declaredDiseases,
    maternalStatus,
    seniorMode,
    allowZeroExternalTraining: normalized.serviceTrack === 'nutrition_only',
    recomposition,
    ketoAcknowledged: dietType === 'keto',
    fastingAcknowledged: dietType === 'intermittent_fasting',
    ...(Object.keys(clinicalFlags).length ? { clinicalFlags } : {}),
    ...(medications.length ? { medications } : {}),
    ...(normalized.glp1Medication === true ? { glp1Medication: true } : {})
  };
  const baseTargets = estimateNeeds(previewProfile);
  const targets = applyDietMacroPreview(baseTargets, dietType, previewProfile);
  const injuries = Array.isArray(normalized.injuries) ? canonicalInjuries(cleanList(normalized.injuries)) : [];
  const level = normalized.fitnessLevel || 'beginner', loc = normalized.workoutLocation || 'gym_only';
  const workoutUiModeDefault = (level === 'beginner' || loc === 'home_only' || seniorMode === true) ? 'simple' : 'pro';
  const reqSplit = normalized.workoutSplitPreference || 'auto';
  const recommendedSplit = normalized.serviceTrack === 'nutrition_only'
    ? null
    : (reqSplit === 'auto'
      ? (workoutDaysCount <= 3 ? 'full_body' : workoutDaysCount >= 5 ? 'ppl' : 'upper_lower')
      : ((reqSplit === 'upper_lower' && workoutDaysCount < 2) || (reqSplit === 'ppl' && workoutDaysCount < 3) || (reqSplit === 'bro_split' && workoutDaysCount < 4))
        ? 'full_body'
        : reqSplit);
  let estimatedExercisesPerSession = null;
  const wpWarnings = [];
  const wpWarningCodes = [];
  let nutritionFeasible = true;
  let workoutFeasible = true;
  const blockingConflicts = [];
  const pushConflict = (code, field, message) => {
    if (!blockingConflicts.some(c => c.code === code && c.field === field)) blockingConflicts.push({ code, field, message });
  };
  const multiCondReason = elig.reasons.find(r => r.code === 'MULTI_CONDITION_CLINICAL_REVIEW');
  if (multiCondReason) {
    pushConflict('MULTI_CONDITION_CLINICAL_REVIEW', 'diseases', multiCondReason.message);
  }
  let previewWp = null;
  let resolvedWorkoutDays = normalized.serviceTrack === 'nutrition_only' ? extDays : (Array.isArray(normalized.selectedWorkoutDays) ? normalized.selectedWorkoutDays : []);
  if (normalized.serviceTrack !== 'nutrition_only') {
    if (parqRedFlag === true) {
      workoutFeasible = false;
      pushConflict('PARQ_CLEARANCE_REQUIRED', 'parqRedFlag', 'Physician clearance is required before workout planning after a positive PAR-Q screening response.');
    }
    try {
      const wp = workoutPlan({ ...normalized, age, seniorMode, maternalStatus, injuries, goal, diseases: declaredDiseases, goalPace: effectiveGoalPace, recomposition });
      previewWp = wp;
      if (wp?.days?.length) resolvedWorkoutDays = wp.days.map(day => day.dayIndex);
      estimatedExercisesPerSession = wp?.days?.length ? Math.round(wp.days.reduce((sum, day) => sum + (day.exercises?.length || 0), 0) / wp.days.length) : null;
      if (wp?.warnings?.length) wpWarnings.push(...wp.warnings);
      if (wp?.warningCodes?.length) wpWarningCodes.push(...wp.warningCodes);
      if (injuries.length >= 4) {
        workoutFeasible = false;
        pushConflict('MULTI_INJURY_REQUIRES_REVIEW', 'injuries', 'Four or more concurrent injuries require specialist review before workout planning; switch to nutrition_only or seek clinical clearance.');
      }
    } catch (err) {
      if (err?.code === 'WORKOUT_INFEASIBLE') {
        workoutFeasible = false;
        estimatedExercisesPerSession = 0;
        const msg = 'Current injury exclusions and equipment leave no safe exercises for at least one scheduled workout day; switch to nutrition_only or seek specialist review.';
        if (!elig.reasons.some(r => r.code === 'MULTI_INJURY_REQUIRES_REVIEW')) {
          elig.reasons.push({ code: 'MULTI_INJURY_REQUIRES_REVIEW', severity: 'requires_review', message: msg });
          elig.eligibilityReasons = [...new Set([...(elig.eligibilityReasons || []), msg])];
          elig.eligibilityReasonCodes = [...new Set([...(elig.eligibilityReasonCodes || []), 'MULTI_INJURY_REQUIRES_REVIEW'])];
          elig.status = 'requires_review';
          elig.permittedFunctions = ['browse_food_catalog', 'browse_exercise_catalog', 'export_clinical_summary'];
          if (!elig.clinicalSummary) {
            elig.clinicalSummary = {
              generatedAt: isoNow(),
              ...(birthDate ? { birthDate } : {}),
              age,
              weightKg: weight,
              heightCm: height,
              declaredDiseases,
              declaredInjuries: injuries,
              maternalStatus,
              parqRedFlag: parqRedFlag ?? null,
              note: 'CuraFit Specialist Team screening summary suitable for sharing with a physician, registered dietitian, or physical therapist.'
            };
          }
        }
        pushConflict('MULTI_INJURY_REQUIRES_REVIEW', 'injuries', msg);
      } else {
        throw err;
      }
    }
  }
  const baseWaterProfile = {
    weight, height, sex: normalized.sex, age, seniorMode,
    activity: normalized.activity || normalized.dailyActivity || 'light',
    maternalStatus, diseases: declaredDiseases,
    sessionDuration: normalized.sessionDuration ?? 45,
    ...(Object.keys(clinicalFlags).length ? { clinicalFlags } : {})
  };
  const waterPrefs = { region, diet: dietType };
  const waterOnboarding = { workoutPrefs: { sessionDuration: normalized.sessionDuration ?? 45 } };
  const mockState = { profile: { ...baseWaterProfile, externalTrainingDays: resolvedWorkoutDays, region }, preferences: waterPrefs, onboarding: waterOnboarding, sessions: [], workoutPlan: null };
  const waterTarget = dailyWaterTarget(mockState, currDate);
  const { restDayWaterTarget, workoutDayWaterTarget } = resolveRestAndWorkoutWaterTargets(mockState, currDate);
  const activeProteinPillars = computeActiveProteinPillars(dietType, declaredDiseases, prefs.excludedGroups);
  const slotFallbackWarnings = [];
  const slotFallbackWarningCodes = [];
  if (normalized.serviceTrack !== 'workouts_only') {
    if (activeProteinPillars.length === 0) {
      nutritionFeasible = false;
      pushConflict('PLAN_CONSTRAINTS_UNMET', 'excludedGroups', 'At least one protein source must remain available to build a safe nutrition plan.');
    } else {
      const nutrFeas = checkPlanFeasibility(previewProfile, prefs, library);
      if (!nutrFeas.feasible) {
        nutritionFeasible = false;
        pushConflict(nutrFeas.code || 'PLAN_CONSTRAINTS_UNMET', nutrFeas.field || 'excludedGroups', nutrFeas.message);
      } else {
        if (Array.isArray(nutrFeas.warnings)) slotFallbackWarnings.push(...nutrFeas.warnings);
        if (Array.isArray(nutrFeas.warningCodes)) slotFallbackWarningCodes.push(...nutrFeas.warningCodes);
      }
    }
  }
  const extraPreviewWarnings = [...slotFallbackWarnings];
  const extraPreviewWarningCodes = [...slotFallbackWarningCodes];
  if (normalized.serviceTrack !== 'workouts_only' && Number(targets.energy) >= 3000 && prefs.meals === 2) {
    extraPreviewWarnings.push('High daily energy target (>= 3000 kcal) split across 2 meals creates very large meal portions; consider 3-4 meals for comfort and absorption.');
    extraPreviewWarningCodes.push('HIGH_ENERGY_LOW_MEAL_COUNT_WARNING');
  }
  if (normalized.serviceTrack !== 'workouts_only' && declaredDiseases.includes('kidney') && ['vegan', 'vegetarian'].includes(dietType)) {
    extraPreviewWarnings.push('Plant-based renal plans require close potassium and phosphorus review with your nephrologist or registered dietitian.');
    extraPreviewWarningCodes.push('CLINICAL_RENAL_MICRO_REVIEW');
  }
  const warnings = [...(targets.notes || []), ...(elig.notes || []).map(n => n.message), ...wpWarnings, ...extraPreviewWarnings];
  const warningCodes = [...new Set([...(targets.noteCodes || []), ...(elig.notes || []).map(n => n.code).filter(Boolean), ...wpWarningCodes, ...extraPreviewWarningCodes])];
  const eligibilityReasons = [...new Set([...(elig.reasons || []).map(r => r.message), ...blockingConflicts.map(c => c.message)])];
  const eligibilityReasonCodes = [...new Set([...(elig.reasons || []).map(r => r.code), ...blockingConflicts.map(c => c.code)])];
  const calibrationMetadata = buildCalibrationMetadata({
    calibrationReasons: [...warningCodes, ...buildHydrationCalibrationReasons(waterTarget, dietType)],
    adjustedCalories: targets.energy,
    previousCalories: null,
    adjustedMacros: { protein: targets.protein, carbs: targets.carbs, fat: targets.fat },
    injuries: normalized.serviceTrack === 'nutrition_only' ? [] : injuries,
    seniorMode,
    maternalStatus,
    dietType,
    diseases: declaredDiseases,
    excludedGroups: prefs.excludedGroups,
    activeProteinPillars
  });
  const specialistHighlights = buildSpecialistHighlights({
    maternalStatus,
    seniorMode,
    diseases: declaredDiseases,
    allergies: prefs.allergies || [],
    excludedGroups: prefs.excludedGroups || [],
    injuries: normalized.serviceTrack === 'nutrition_only' ? [] : injuries,
    protectedJoints: calibrationMetadata.protectedJoints,
    goal,
    goalPace: effectiveGoalPace,
    recomposition,
    serviceTrack: normalized.serviceTrack,
    workoutDaysCount: normalized.serviceTrack === 'nutrition_only' ? extDays.length : (previewWp?.days?.length || workoutDaysCount),
    region,
    restDayWaterTarget,
    workoutDayWaterTarget,
    warningCodes
  });
  const decisionExplanations = [];
  const seenDecisionCodes = new Set();
  const pushDecisionExplanation = entry => {
    if (!entry?.code || seenDecisionCodes.has(entry.code)) return;
    seenDecisionCodes.add(entry.code);
    decisionExplanations.push(entry);
  };
  for (const block of [...(elig.reasons || []), ...blockingConflicts]) {
    if (block?.code && block?.message) {
      pushDecisionExplanation({
        code: block.code,
        domain: 'clinical_safety',
        severity: 'blocking',
        ...(block.field ? { recoveryField: block.field } : {}),
        message: block.message
      });
    }
  }
  if (isPregnantStatus(maternalStatus)) {
    pushDecisionExplanation({
      code: 'MATERNAL_PREGNANCY_LOSE_BLOCKED',
      domain: 'maternal_safety',
      severity: 'guardrail',
      recoveryField: 'maternalStatus',
      message: 'Calorie deficits and ketogenic or low-carbohydrate dieting stay paused during pregnancy to protect maternal nourishment.'
    });
  } else if (maternalStatus === 'breastfeeding') {
    pushDecisionExplanation({
      code: 'BREASTFEEDING_FAST_PACE_BLOCKED',
      domain: 'maternal_safety',
      severity: 'guardrail',
      recoveryField: 'maternalStatus',
      message: 'Fast weight-loss pace, ketogenic dieting, and intermittent fasting stay paused during breastfeeding to safeguard energy and milk supply.'
    });
  }
  if (seniorMode) {
    pushDecisionExplanation({
      code: 'SENIOR_SAFETY_MODE_ACTIVE',
      domain: 'senior_safety',
      severity: 'guardrail',
      recoveryField: 'birthDate',
      message: 'Senior 70+ comfort mode keeps calorie pacing steady, protects daily protein floors, and emphasizes joint-friendly training.'
    });
  }
  if (waterTarget?.clinicianGuided) {
    pushDecisionExplanation({
      code: 'HYDRATION_KIDNEY_CLINICIAN_LIMIT',
      domain: 'hydration',
      severity: 'guardrail',
      recoveryField: 'diseases',
      message: 'Daily hydration follows a conservative renal ceiling; confirm your exact fluid target with your treating clinician.'
    });
  }
  return {
    eligibility: elig,
    feasibility: { nutritionFeasible, workoutFeasible, blockingConflicts },
    targets: { ...targets, kcal: targets.energy, seniorMode },
    dailyCalories: targets.energy,
    macros: { protein: targets.protein, carbs: targets.carbs, fat: targets.fat },
    waterTarget,
    restDayWaterTarget,
    workoutDayWaterTarget,
    waterTargetLiters: waterTarget.liters,
    estimatedExercisesPerSession,
    forecast: targets.forecast || null,
    estimatedWeeksMin: targets.forecast?.estimated_weeks_min ?? 0,
    estimatedWeeksMax: targets.forecast?.estimated_weeks_max ?? 0,
    recommendedSplit,
    seniorMode,
    computedAge: age,
    ...(birthDate ? { birthDate } : {}),
    unitSystem,
    unit_system: unitSystem,
    region,
    region_id: region,
    warnings,
    warningCodes,
    eligibilityReasons,
    eligibilityReasonCodes,
    decisionExplanations,
    clinicalBlocks: elig.reasons || [],
    calibrationMetadata,
    specialistHighlights,
    workoutUiModeDefault
  };
}

export function generate(s, d, seed = crypto.randomUUID()) {
  d = normalizeWeekdayDraft(d);
  const parqRedFlag = parseOptionalParqRedFlag(d);
  if (d.overwriteExisting === false && s.profile) {
    throw apiError('PROFILE_ALREADY_EXISTS', 'An existing profile already exists on this account; pass overwriteExisting: true to replace it.', { status: 409 });
  }
  const rawDiseasesInput = d.diseases ?? d.conditions;
  const region = resolveRegionInput(d, s.preferences?.region || s.profile?.region || 'egypt');
  const unitSystem = resolveUnitSystemInput(d, s.profile?.unitSystem || 'metric');
  const dobTz = d.timezone && validTimeZone(String(d.timezone).trim()) ? String(d.timezone).trim() : defaultTimezoneForRegion(region);
  const dobRefDate = localDate(clockNow(), dobTz);
  const { birthDate, age } = resolveProfileBirthDateAndAge(d, dobRefDate);
  const weight = number(d.weight, 35, 250, 'weight'), height = number(d.height, 120, 230, 'height');
  if (!['male', 'female'].includes(d.sex)) throw apiError('INVALID_SEX', 'sex must be male or female.', { status: 400 });
  if ((rawDiseasesInput != null && !Array.isArray(rawDiseasesInput)) || (d.injuries != null && !Array.isArray(d.injuries))) {
    throw apiError('INVALID_HEALTH_FLAGS', 'diseases and injuries must be arrays of condition IDs.', { status: 400 });
  }
  const maternalStatus = d.maternalStatus || 'none';
  if (!MATERNAL_STATUSES.has(maternalStatus)) throw apiError('CLINICAL_REVIEW_REQUIRED', 'Unsupported maternalStatus value.', { status: 400 });
  if (maternalStatus !== 'none' && (d.sex !== 'female' || age > 50)) {
    throw apiError('INVALID_MATERNAL_PROFILE', 'Maternal status is only applicable to female profiles aged 18 to 50.', { status: 400 });
  }
  const declaredDiseases = cleanList(rawDiseasesInput), rawInjuries = cleanList(d.injuries), declaredInjuries = canonicalInjuries(rawInjuries);
  assertNoConflictingConditions(declaredDiseases);
  const unsupportedClinical = declaredDiseases.some(x => !SUPPORTED_WELLNESS_CONDITIONS.has(x)) || declaredInjuries.some(x => !SUPPORTED_MILD_INJURIES.has(x));
  if (unsupportedClinical) throw apiError('CLINICAL_REVIEW_REQUIRED', 'Declared clinical conditions or injuries require direct specialist review before plan generation.', { status: 400 });
  if (!['lose', 'maintain', 'gain', 'muscle_gain'].includes(d.goal)) throw apiError('INVALID_GOAL', 'goal must be one of lose, maintain, gain, or muscle_gain.', { status: 400 });
  if (isPregnantStatus(maternalStatus) && d.goal === 'lose') throw apiError('MATERNAL_CALORIE_CUT_BLOCKED', 'Calorie reductions are disabled during pregnancy for maternal safety.', { status: 422 });
  if (!['nutrition_only', 'workouts_only', 'nutrition_and_workouts'].includes(d.serviceTrack)) throw apiError('INVALID_SERVICE_TRACK', 'serviceTrack must be one of nutrition_only, workouts_only, or nutrition_and_workouts.', { status: 400 });
  if (parqRedFlag === true && d.serviceTrack !== 'nutrition_only') {
    throw apiError('PARQ_CLEARANCE_REQUIRED', 'Physician clearance is required before workout planning after a positive PAR-Q screening response. Switch serviceTrack to nutrition_only or obtain medical clearance.', {
      status: 422,
      params: { serviceTrack: d.serviceTrack },
      fieldErrors: [{ field: 'parqRedFlag', code: 'PARQ_CLEARANCE_REQUIRED', message: 'Workout plan creation is paused while parqRedFlag is true.' }]
    });
  }
  if (hasMultiConditionClinicalReview(declaredDiseases, maternalStatus)) {
    throw apiError('MULTI_CONDITION_CLINICAL_REVIEW', 'Multiple overlapping or high-acuity clinical conditions require direct specialist review before plan generation.', {
      status: 422,
      params: { conditions: declaredDiseases, maternalStatus },
      fieldErrors: [{ field: 'diseases', code: 'MULTI_CONDITION_CLINICAL_REVIEW', message: 'Declared clinical condition combination requires specialist review.' }]
    });
  }
  if (d.serviceTrack !== 'nutrition_only' && declaredInjuries.length >= 4) {
    throw apiError('MULTI_INJURY_REQUIRES_REVIEW', 'Four or more concurrent injuries require specialist review before workout planning; switch to nutrition_only or seek clinical clearance.', {
      status: 422,
      params: { injuryCount: declaredInjuries.length, injuries: declaredInjuries },
      fieldErrors: [{ field: 'injuries', code: 'MULTI_INJURY_REQUIRES_REVIEW', message: 'Four or more concurrent injuries require specialist review.' }]
    });
  }
  const bmi = weight / ((height / 100) ** 2);
  if (bmi < 12.5 || bmi > 65) throw apiError('BMI_OUT_OF_RANGE', 'Calculated BMI is outside the standard CuraFit Specialist Team planning range (12.5..65).', { status: 400 });
  if (bmi < 18.5 && d.goal === 'lose') throw apiError('WEIGHT_LOSS_UNDERWEIGHT_UNSAFE', 'Weight loss plans are not suitable when current BMI is below 18.5.', { status: 400 });
  const timezone = d.timezone ? String(d.timezone).trim() : defaultTimezoneForRegion(region);
  if (!validTimeZone(timezone)) throw apiError('INVALID_TIMEZONE', 'Invalid IANA timezone identifier.', { status: 400 });
  let locale = defaultLocaleForRegion(region);
  if (d.locale != null && String(d.locale).trim() !== '') {
    const parsedLocale = normalizeLocale(d.locale, null);
    if (!parsedLocale) {
      throw apiError('INVALID_LOCALE', 'Unsupported locale code.', {
        status: 400,
        params: { locale: String(d.locale).trim() },
        fieldErrors: [{ field: 'locale', code: 'INVALID_LOCALE', message: 'Unsupported locale code.' }]
      });
    }
    locale = parsedLocale;
  }
  const cleanName = String(d.name ?? s.profile?.name ?? '').trim();
  if (d.name !== undefined && d.name !== null && String(d.name).trim() !== '') {
    if (cleanName.length < 2 || cleanName.length > 50 || !/\p{L}/u.test(cleanName) || !/^[\p{L}\p{N}\s'-]+$/u.test(cleanName)) {
      throw apiError('INVALID_PROFILE_NAME', 'Profile name must be 2 to 50 valid characters.', { status: 400 });
    }
  }
  const seniorMode = age >= 70 || d.seniorMode === true;
  let pregnancyTransitionToT2Date = null;
  if (d.pregnancyTransitionToT2Date != null && String(d.pregnancyTransitionToT2Date).trim() !== '') {
    const rawT2Date = String(d.pregnancyTransitionToT2Date).trim();
    if (!validDate(rawT2Date)) {
      throw apiError('INVALID_DATE', 'pregnancyTransitionToT2Date must be a valid YYYY-MM-DD date.', {
        status: 400,
        fieldErrors: [{ field: 'pregnancyTransitionToT2Date', code: 'INVALID_DATE', message: 'pregnancyTransitionToT2Date must be a valid YYYY-MM-DD date.' }]
      });
    }
    if (maternalStatus === 'pregnant_t1') pregnancyTransitionToT2Date = rawT2Date;
  }
  const effectiveGoalPace = (maternalStatus === 'breastfeeding' && d.goal === 'lose') ? 'slow' : (d.goalPace || 'moderate');
  const wp = d.serviceTrack === 'nutrition_only'
    ? null
    : workoutPlan({
        ...d,
        age,
        weight,
        height,
        seniorMode,
        maternalStatus,
        glp1Medication: Boolean(d.glp1Medication),
        noJumpMode: Boolean(d.noJumpMode),
        injuries: declaredInjuries,
        diseases: declaredDiseases,
        goalPace: effectiveGoalPace,
        recomposition: d.goal === 'muscle_gain' && d.targetWeight != null && Math.abs(Number(d.targetWeight) - weight) < 0.5
      });
  const externalTrainingDays = d.serviceTrack !== 'nutrition_only' || d.externalTrainingDays == null
    ? []
    : (Array.isArray(d.externalTrainingDays) && d.externalTrainingDays.length <= 7
      ? [...new Set(d.externalTrainingDays.map(v => integer(v, 0, 6, 'externalTrainingDays')))]
      : (() => { throw apiError('INVALID_EXTERNAL_TRAINING_DAYS', 'externalTrainingDays must be an array of up to 7 weekday integers (0..6).', { status: 400 }); })());
  const level = d.fitnessLevel ?? 'beginner';
  const loc = d.workoutLocation ?? 'gym_only';
  const defaultUiMode = (level === 'beginner' || loc === 'home_only' || seniorMode === true) ? 'simple' : 'pro';
  const workoutUiMode = ['simple', 'pro'].includes(d.workoutUiMode) ? d.workoutUiMode : (s.profile?.workoutUiMode || defaultUiMode);
  const clinicalFlags = d.clinicalFlags && typeof d.clinicalFlags === 'object' ? structuredClone(d.clinicalFlags) : null;
  const medications = Array.isArray(d.medications) ? d.medications.map(m => String(m).trim().toLowerCase()).filter(Boolean) : [];
  const profile = {
    weekdayConvention: 'js_sunday_0',
    name: cleanName.slice(0, 50),
    ...(birthDate ? { birthDate } : {}),
    age,
    weight,
    height,
    sex: d.sex,
    goal: d.goal,
    ...(d.bodyFatPct != null && String(d.bodyFatPct).trim() !== ''
      ? { bodyFatPct: number(d.bodyFatPct, 5, 55, 'bodyFatPct'), bodyFatPctRecordedAt: localDate(clockNow(), timezone) }
      : {}),
    targetWeight: (d.goal === 'maintain' || d.targetWeight == null || d.targetWeight === '') ? null : number(d.targetWeight, 35, 250, 'targetWeight'),
    bmiWarningOverride: d.bmiWarningOverride === true,
    goalPace: effectiveGoalPace,
    activity: d.activity || d.dailyActivity || 'light',
    timezone,
    locale,
    unitSystem,
    unit_system: unitSystem,
    region,
    region_id: region,
    seniorMode,
    maternalStatus,
    workoutUiMode,
    ...(d.glp1Medication === true ? { glp1Medication: true } : {}),
    ...(clinicalFlags && Object.keys(clinicalFlags).length ? { clinicalFlags } : {}),
    ...(medications.length ? { medications } : {}),
    ...(pregnancyTransitionToT2Date ? { pregnancyTransitionToT2Date } : {}),
    avatarUrl: s.profile?.avatarUrl || null,
    trainingDays: wp?.days.length || externalTrainingDays.length,
    workoutDays: wp?.days.map(x => x.dayIndex) || externalTrainingDays,
    externalTrainingDays,
    allowZeroExternalTraining: d.serviceTrack === 'nutrition_only',
    diseases: declaredDiseases,
    onboardingWeightKg: weight,
    carbCycling: d.carbCycling === true,
    batchPrepMode: d.batchPrepMode === true,
    ketoAcknowledged: d.dietType === 'keto',
    fastingAcknowledged: d.dietType === 'intermittent_fasting' || Boolean(d.fastingAcknowledged === true && (d.ifPreset ?? d.fastingPreset ?? d.fasting))
  };
  if (profile.targetWeight && profile.goal === 'lose' && (profile.targetWeight >= weight || (!profile.bmiWarningOverride && profile.targetWeight / (height / 100) ** 2 < 18.5))) {
    throw apiError('INVALID_TARGET_WEIGHT', 'targetWeight is inconsistent with your goal and safe BMI floor (18.5).', { status: 400 });
  }
  const prefs = buildNutritionPrefs(d, declaredDiseases, region, unitSystem);
  if (d.serviceTrack !== 'workouts_only' && isDietUnsafeForProfile(prefs.diet, { diseases: declaredDiseases, maternalStatus, goal: d.goal, clinicalFlags: profile.clinicalFlags, medications: profile.medications })) {
    throw apiError('MEDICAL_DIET_CONFLICT', 'The selected diet pattern is contraindicated for your declared medical conditions, maternal status, or goal.', { status: 400, params: { dietType: prefs.diet } });
  }
  const activeProteinPillars = computeActiveProteinPillars(prefs.diet, declaredDiseases, prefs.excludedGroups);
  if (d.serviceTrack !== 'workouts_only' && activeProteinPillars.length === 0) {
    throw apiError('PLAN_CONSTRAINTS_UNMET', 'At least one protein source must remain available to build a safe nutrition plan.', {
      status: 400,
      fieldErrors: [{ field: 'excludedGroups', code: 'PLAN_CONSTRAINTS_UNMET', message: 'At least one protein source must remain available.' }]
    });
  }
  profile.recomposition = profile.goal === 'muscle_gain' && profile.targetWeight != null && Math.abs(profile.targetWeight - weight) < 0.5;
  if (d.serviceTrack !== 'workouts_only') validatePreferences(prefs, library);
  const startLocalDate = localDate(clockNow(), timezone);
  if (d.serviceTrack === 'workouts_only' && parqRedFlag !== false && d.healthConfirmed !== true) {
    throw apiError('HEALTH_CONFIRMATION_REQUIRED', 'Confirm health readiness clearance before creating or modifying a workout plan.', { status: 400 });
  }
  if (profile.targetWeight && ((profile.goal === 'gain' && profile.targetWeight <= weight) || (profile.goal === 'muscle_gain' && profile.targetWeight < weight))) {
    throw apiError('INVALID_TARGET_WEIGHT', 'targetWeight for weight gain must be greater than current weight.', { status: 400 });
  }
  const plan = d.serviceTrack === 'workouts_only' ? null : makeWeek(profileWithRecentBodyFat(s, profile, startLocalDate), prefs, library, startLocalDate, seed);
  const journeyStartedOn = s.onboarding?.journeyStartedOn ?? (!s.profile ? startLocalDate : null);
  const previousPlanEnergy = activePlan(s)?.targets?.energy ?? null;
  const prevProfileForContext = s.profile ? structuredClone(s.profile) : null;
  const prevPlanForContext = activePlan(s);
  const prevTrackForContext = s.onboarding?.serviceTrack || null;
  if (s.profile) {
    s.history.push({ at: isoNow(), kind: 'profile', profile: s.profile, planId: s.active_plan_id, workoutPlanId: s.workoutPlan?.id });
    if (d.overwriteExisting === true) {
      if (s.routineMealProfile) {
        s.routineMealProfile = { ...s.routineMealProfile, enabled: false, updatedAt: isoNow() };
      }
      if (Array.isArray(s.foodEntries)) {
        s.foodEntries = s.foodEntries.filter(e => {
          if (!e) return false;
          if (e.date >= startLocalDate && e.source === 'planned') return false;
          return true;
        });
        if (Array.isArray(s.foodLogs)) {
          s.foodLogs = s.foodLogs.filter(x => {
            if (!x) return false;
            if (x.date >= startLocalDate && !(s.foodEntries || []).some(e => e.date === x.date)) return false;
            return true;
          });
        }
      }
      s.todayWorkoutOverrides = {};
      s.postFeastSpread = null;
      s.lastDiningRebalance = null;
      s.seasonalFlex = null;
      if (Array.isArray(s.flexDates)) s.flexDates = s.flexDates.filter(fd => fd < startLocalDate);
      if (Array.isArray(s.scheduleOverrides)) s.scheduleOverrides = s.scheduleOverrides.filter(o => o.fromDate < startLocalDate && o.toDate < startLocalDate);
    }
    if (profile.sex !== 'female') {
      s.cycleSettings = null;
    }
  }
  s.profile = profile;
  s.preferences = prefs;
  s.nutritionAdjustment = null;
  if (wp && s.workoutPlan) {
    forkWorkout(s, wp, { carryCalendar: false });
  } else {
    if (s.workoutPlan) {
      s.workoutArchives ||= [];
      s.workoutArchives.push(s.workoutPlan);
    }
    s.workoutPlan = wp;
  }
  const normEquip = wp ? normalizeHomeEquipment(stringList(d.homeEquipment ?? ['none'], 'homeEquipment', 20)) : ['none'];
  const workoutPrefs = {
    weekdayConvention: 'js_sunday_0',
    fitnessLevel: level,
    selectedWorkoutDays: wp?.days.map(x => x.dayIndex) || externalTrainingDays,
    workoutDaysCount: wp?.days.length || externalTrainingDays.length,
    workoutSplitPreference: wp ? d.workoutSplitPreference ?? 'auto' : 'auto',
    workoutLocation: loc,
    dayLocations: wp ? Object.fromEntries(wp.days.map(day => [day.dayIndex, day.location])) : {},
    homeEquipment: normEquip,
    sessionDuration: wp ? d.sessionDuration ?? 45 : 45,
    injuries: rawInjuries.length ? rawInjuries : ['none'],
    healthConfirmed: d.healthConfirmed === true || parqRedFlag === false,
    ...(typeof parqRedFlag === 'boolean' ? { parqRedFlag } : {}),
    externalTrainingDays
  };
  s.onboarding = { serviceTrack: d.serviceTrack, workoutPrefs, isAuthenticated: true, ...(journeyStartedOn ? { journeyStartedOn } : {}) };
  ensureTrainingState(s);
  const waterSnapshot = dailyWaterTarget(s, startLocalDate);
  const { restDayWaterTarget: genRestWater, workoutDayWaterTarget: genWorkoutWater } = resolveRestAndWorkoutWaterTargets(s, startLocalDate);
  const calibrationMetadata = buildCalibrationMetadata({
    calibrationReasons: [
      ...(plan?.targets?.noteCodes || []),
      ...(wp?.warningCodes || []),
      ...buildHydrationCalibrationReasons(waterSnapshot, prefs.diet)
    ],
    adjustedCalories: plan?.targets?.energy ?? null,
    previousCalories: previousPlanEnergy,
    adjustedMacros: plan?.targets ? { protein: plan.targets.protein, carbs: plan.targets.carbs, fat: plan.targets.fat } : null,
    injuries: d.serviceTrack === 'nutrition_only' ? [] : declaredInjuries,
    seniorMode,
    maternalStatus,
    dietType: prefs.diet,
    diseases: declaredDiseases,
    excludedGroups: prefs.excludedGroups,
    activeProteinPillars
  });
  const specialistHighlights = buildSpecialistHighlights({
    maternalStatus,
    seniorMode,
    diseases: declaredDiseases,
    allergies: prefs.allergies || [],
    excludedGroups: prefs.excludedGroups || [],
    injuries: d.serviceTrack === 'nutrition_only' ? [] : declaredInjuries,
    protectedJoints: calibrationMetadata.protectedJoints,
    goal: profile.goal,
    goalPace: profile.goalPace,
    recomposition: profile.recomposition,
    serviceTrack: d.serviceTrack,
    workoutDaysCount: d.serviceTrack === 'nutrition_only' ? externalTrainingDays.length : (wp?.days?.length || externalTrainingDays.length),
    region,
    restDayWaterTarget: genRestWater,
    workoutDayWaterTarget: genWorkoutWater,
    warningCodes: [...(plan?.targets?.noteCodes || []), ...(wp?.warningCodes || [])]
  });
  s.lastCalibrationMetadata = calibrationMetadata;
  s.lastSpecialistHighlights = specialistHighlights;
  if (plan) {
    plan.programId = plan.id;
    plan.created_at = isoNow();
    plan.effective_from = startLocalDate;
    plan.calibrationMetadata = calibrationMetadata;
    plan.specialistHighlights = specialistHighlights;
    s.plans.push(plan);
    s.active_plan_id = plan.id;
  } else {
    s.active_plan_id = null;
  }
  if (prefs.diet === 'intermittent_fasting') {
    const ifSpec = normalizeFastingPreset(prefs.ifPreset ?? prefs.fasting, '16_8');
    const [hh, mm] = prefs.eatingStart.split(':').map(Number);
    const endH = (hh + ifSpec.windowHours) % 24;
    s.fastingState = {
      ...(s.fastingState || {}),
      mode: `if_${ifSpec.preset}`,
      preset: ifSpec.preset,
      windowHours: ifSpec.windowHours,
      windowStart: prefs.eatingStart,
      windowEnd: `${String(endH).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
    };
  } else if (isPregnantStatus(maternalStatus) || maternalStatus === 'breastfeeding' || isDietUnsafeForProfile('intermittent_fasting', profile)) {
    s.fastingState = { mode: 'off', phase: 'eating', windowStart: '12:00', windowEnd: '20:00', startedAt: null, targetEndAt: null, streakDays: s.fastingState?.streakDays || 0 };
    if (s.ramadanMode?.enabled && !s.ramadanMode?.medicalClearanceAcknowledged) {
      s.ramadanMode = { ...s.ramadanMode, enabled: false };
    }
  } else if (s.fastingState?.mode?.startsWith('if_')) {
    s.fastingState = { ...(s.fastingState || {}), mode: 'off', preset: null, windowHours: null, phase: 'eating', startedAt: null, targetEndAt: null };
  }
  const materialContextChanged = shouldResetNutritionContext(prevProfileForContext, profile, prevPlanForContext, plan, prevTrackForContext, d.serviceTrack);
  if (materialContextChanged || !s.nutritionContextStartedOn) {
    s.nutritionContextStartedOn = startLocalDate;
  } else if (s.nutritionContextStartedOn > startLocalDate) {
    s.nutritionContextStartedOn = s.onboarding?.journeyStartedOn && s.onboarding.journeyStartedOn <= startLocalDate
      ? s.onboarding.journeyStartedOn
      : startLocalDate;
  }
  s.lastReview = null;
  s.sessionAdjustment = null;
  discardPending(s);
  return s;
}

export function previewClinicalProfile(inputState, p = {}) {
  const s = normalize(structuredClone(inputState));
  if (!s.profile) throw apiError('PROFILE_REQUIRED', 'Complete onboarding profile generation before previewing plan settings.', { status: 400 });
  const tz = userTz(s), currDate = userToday(s);
  const liveCurr = effectiveProfileWithLiveAge(s.profile, currDate);
  const nextProfile = { ...liveCurr };
  const nextPrefs = { ...(s.preferences || { diet: 'balanced', region: liveCurr.region || 'egypt', budget: 'medium', meals: 4, excludedGroups: [], proteins: ['legumes', 'eggs', 'dairy', 'chicken', 'fish', 'meat', 'nuts'], excludedKeys: [], excludedFoodIds: [] }) };
  const nextWpPrefs = { ...(s.onboarding?.workoutPrefs || {}) };
  let nextTrack = s.onboarding?.serviceTrack || 'nutrition_and_workouts';
  const nextRamadan = p.ramadanMode && typeof p.ramadanMode === 'object' ? { ...(s.ramadanMode || {}), ...p.ramadanMode } : s.ramadanMode;
  const calibrationEvents = [];
  const blockingConflicts = [];
  const pushBlock = (code, field, message) => blockingConflicts.push({ code, field, message });

  const prevDiseases = Array.isArray(s.profile?.diseases) ? [...s.profile.diseases] : [];
  try {
    if (p.region !== undefined || p.regionId !== undefined || p.region_id !== undefined) {
      const r = resolveRegionInput(p, nextPrefs.region || nextProfile.region || 'egypt', { allowAny: false });
      nextProfile.region = r;
      nextProfile.region_id = r;
      nextPrefs.region = r;
      nextPrefs.region_id = r;
    }
    if (p.weightKg !== undefined && p.weightKg !== null && p.weightKg !== '') {
      nextProfile.weight = number(p.weightKg, 35, 250, 'weightKg');
    } else {
      nextProfile.weight = resolveEffectiveWeightKg(s);
    }
    if (p.externalTrainingDays !== undefined && Array.isArray(p.externalTrainingDays)) {
      const cleanExt = [...new Set(p.externalTrainingDays.map(v => integer(v, 0, 6, 'externalTrainingDays')))].sort((a, b) => a - b);
      nextProfile.externalTrainingDays = cleanExt;
      if (nextTrack === 'nutrition_only') {
        nextProfile.trainingDays = cleanExt.length;
        nextProfile.workoutDays = cleanExt;
      }
    }
    if (p.goal !== undefined && ['lose', 'maintain', 'gain', 'muscle_gain'].includes(p.goal)) nextProfile.goal = p.goal;
    if (p.targetWeight !== undefined) {
      nextProfile.targetWeight = (nextProfile.goal === 'maintain' || p.targetWeight === null || p.targetWeight === '') ? null : number(p.targetWeight, 35, 250, 'targetWeight');
    }
    if (p.goalPace !== undefined) nextProfile.goalPace = String(p.goalPace);
    if (p.activity !== undefined) nextProfile.activity = String(p.activity);
    if (p.budget !== undefined) nextPrefs.budget = String(p.budget);
    if (p.mealsCount !== undefined) nextPrefs.meals = integer(p.mealsCount, 2, 5, 'mealsCount');
    if (p.eatingStart !== undefined && p.eatingStart !== null && HHMM_RE.test(String(p.eatingStart).trim())) nextPrefs.eatingStart = String(p.eatingStart).trim();
    if (p.carbCycling !== undefined) {
      nextProfile.carbCycling = Boolean(p.carbCycling);
      nextPrefs.carbCycling = nextProfile.carbCycling;
    }
    if (p.batchPrepMode !== undefined) {
      nextProfile.batchPrepMode = Boolean(p.batchPrepMode);
      nextPrefs.batchPrepMode = nextProfile.batchPrepMode;
    }
    if (p.diseases !== undefined || p.conditions !== undefined) {
      const dList = cleanList(p.diseases ?? p.conditions);
      assertNoConflictingConditions(dList);
      nextProfile.diseases = dList;
    }
    if (p.clinicalFlags && typeof p.clinicalFlags === 'object') {
      nextProfile.clinicalFlags = { ...(nextProfile.clinicalFlags || {}), ...p.clinicalFlags };
    }
    if (Array.isArray(p.medications)) {
      nextProfile.medications = p.medications.map(m => String(m).trim().toLowerCase()).filter(Boolean);
    }
    if (p.maternalStatus !== undefined) {
      const ms = String(p.maternalStatus || 'none');
      if (MATERNAL_STATUSES.has(ms)) {
        nextProfile.maternalStatus = ms;
        if (isPregnantStatus(ms) && nextProfile.goal === 'lose') {
          nextProfile.goal = 'maintain';
          nextProfile.targetWeight = null;
          calibrationEvents.push({ code: 'MATERNAL_GOAL_AUTO_MAINTAIN', domain: 'clinical', message: 'Goal switched from lose to maintain for pregnancy safety.' });
        }
      }
    }
    if (p.serviceTrack !== undefined && ['nutrition_only', 'workouts_only', 'nutrition_and_workouts'].includes(p.serviceTrack)) {
      nextTrack = p.serviceTrack;
      nextProfile.allowZeroExternalTraining = nextTrack === 'nutrition_only';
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
    }
  } catch (err) {
    pushBlock(err?.code || 'VALIDATION_ERROR', err?.fieldErrors?.[0]?.field || null, err?.message || 'Invalid settings selection.');
  }

  const effectiveWeight = Number(nextProfile.weight || resolveEffectiveWeightKg(s));
  const liveBmi = nextProfile.height ? effectiveWeight / ((Number(nextProfile.height) / 100) ** 2) : 24;
  if (liveBmi < 18.5 && nextProfile.goal === 'lose') {
    pushBlock('WEIGHT_LOSS_UNDERWEIGHT_UNSAFE', 'goal', 'Weight loss plans are not suitable when current BMI is below 18.5.');
  }
  if (nextProfile.targetWeight != null) {
    if (nextProfile.goal === 'lose' && nextProfile.targetWeight >= effectiveWeight) {
      pushBlock('INVALID_TARGET_WEIGHT', 'targetWeight', 'Target weight for fat loss must be lower than your current weight.');
    } else if ((nextProfile.goal === 'gain' && nextProfile.targetWeight <= effectiveWeight) || (nextProfile.goal === 'muscle_gain' && nextProfile.targetWeight < effectiveWeight)) {
      pushBlock('INVALID_TARGET_WEIGHT', 'targetWeight', 'Target weight for weight gain must be greater than your current weight.');
    }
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
  for (const r of gate.reasons || []) {
    pushBlock(r.code || 'CLINICAL_REVIEW_REQUIRED', r.field || null, r.message);
  }
  if (nextTrack !== 'workouts_only' && isDietUnsafeForProfile(nextPrefs.diet, nextProfile)) {
    pushBlock('MEDICAL_DIET_CONFLICT', 'dietType', 'The selected diet pattern is contraindicated for your clinical profile.');
  }
  const activeProteinPillars = computeActiveProteinPillars(nextPrefs.diet, nextProfile.diseases || [], nextPrefs.excludedGroups || []);
  if (nextTrack !== 'workouts_only' && activeProteinPillars.length === 0) {
    pushBlock('PLAN_CONSTRAINTS_UNMET', 'excludedGroups', 'At least one protein source must remain available to build a safe nutrition plan.');
  }
  if (nextProfile.goal === 'muscle_gain' && nextTrack !== 'nutrition_only' && Number(nextProfile.trainingDays || 0) === 0) {
    pushBlock('MUSCLE_GAIN_REQUIRES_RESISTANCE_DAYS', 'goal', 'Muscle gain goal requires at least one weekly resistance training day.');
  }
  if (nextProfile.maternalStatus === 'breastfeeding' && nextProfile.goal === 'lose' && nextProfile.goalPace !== 'slow') {
    nextProfile.goalPace = 'slow';
    calibrationEvents.push({ code: 'BREASTFEEDING_FAST_PACE_BLOCKED', domain: 'maternal_safety', message: 'Weight-loss pace is kept gentle (slow) during breastfeeding to safeguard energy and milk supply.' });
  }
  const hasGlyc = (nextProfile.diseases || []).some(d => ['diabetes', 'diabetes_t1', 'diabetes_t2', 'insulin_resistance', 'pcos'].includes(d));
  const lowCarbOrKeto = ['keto', 'low_carb'].includes(nextPrefs.diet);
  const noWorkoutDays = nextTrack === 'nutrition_only' && (!Array.isArray(nextProfile.externalTrainingDays) || nextProfile.externalTrainingDays.length === 0);
  if ((isPregnantStatus(nextProfile.maternalStatus) || hasGlyc || lowCarbOrKeto || noWorkoutDays) && nextProfile.carbCycling) {
    nextProfile.carbCycling = false;
    nextPrefs.carbCycling = false;
    calibrationEvents.push({ code: 'CARB_CYCLING_DISABLED_CLINICAL', domain: 'nutrition', message: 'Carb cycling is disabled for clinical, diet, or training-schedule alignment.' });
  }

  const previewState = { ...s, profile: nextProfile, preferences: nextPrefs, ramadanMode: nextRamadan, onboarding: { ...(s.onboarding || {}), serviceTrack: nextTrack, workoutPrefs: nextWpPrefs } };
  const currentPlan = activePlan(s);
  const currentTargets = currentPlan?.targets
    ? {
        energy: Math.round(Number(currentPlan.targets.energy || 0)),
        protein: Math.round(Number(currentPlan.targets.protein || 0)),
        carbs: Math.round(Number(currentPlan.targets.carbs || 0)),
        fat: Math.round(Number(currentPlan.targets.fat || 0))
      }
    : null;

  let computedTargets = null;
  try {
    const rawNeeds = estimateNeeds(profileWithRecentBodyFat(previewState, { ...nextProfile, allowZeroExternalTraining: nextTrack === 'nutrition_only' || Number(nextProfile.trainingDays || 0) === 0 }, currDate));
    const withDiet = applyDietMacroTargets(rawNeeds, nextPrefs.diet || 'balanced', nextProfile);
    computedTargets = {
      energy: Math.round(Number(withDiet.energy || 0)),
      protein: Math.round(Number(withDiet.protein || 0)),
      carbs: Math.round(Number(withDiet.carbs || 0)),
      fat: Math.round(Number(withDiet.fat || 0)),
      fiber: withDiet.fiber != null ? Math.round(Number(withDiet.fiber)) : null,
      minEnergyFloor: withDiet.min_energy_floor ?? minSafeEnergyFloor(nextProfile),
      bmi: withDiet.bmi ?? Math.round(liveBmi * 10) / 10,
      forecast: withDiet.forecast || null,
      noteCodes: withDiet.noteCodes || []
    };
  } catch (err) {
    if (!blockingConflicts.length) pushBlock(err?.code || 'TARGET_CALCULATION_ERROR', null, err?.message || 'Unable to calculate targets for this combination.');
  }

  const delta = computedTargets && currentTargets
    ? {
        energy: computedTargets.energy - currentTargets.energy,
        protein: computedTargets.protein - currentTargets.protein,
        carbs: computedTargets.carbs - currentTargets.carbs,
        fat: computedTargets.fat - currentTargets.fat
      }
    : null;

  const waterTarget = dailyWaterTarget(previewState, currDate);
  const { restDayWaterTarget, workoutDayWaterTarget } = resolveRestAndWorkoutWaterTargets(previewState, currDate);
  const fixedDietDef = FIXED_DIET_MEALS[nextPrefs.diet] || null;
  const todayEntries = (s.foodEntries || []).filter(e => e.date === currDate);
  const preserveToday = todayEntries.length > 0;
  const prevTodayMeals = currentPlan?.days?.find(d => d.date === currDate)?.meals || [];
  const loggedMealIdSet = new Set(todayEntries.filter(e => e.mealId).map(e => String(e.mealId)));
  const loggedTodaySlotsCount = prevTodayMeals.filter(m => loggedMealIdSet.has(String(m.id))).length;
  const expectedMealsCount = fixedDietDef ? fixedDietDef.meals : nextPrefs.meals;
  const refreshedTodaySlotsCount = Math.max(0, expectedMealsCount - loggedTodaySlotsCount);
  const todayRefreshMode = !preserveToday ? 'full_today' : (refreshedTodaySlotsCount > 0 ? 'unlogged_slots_today' : 'preserve_logged_today');
  const recentUpdatesCount = (s.history || []).filter(h => h.kind === 'profile_clinical_update' && h.at && Date.parse(h.at) >= clockNow() - 7 * 86400000).length;
  const routineCompatibility = nextTrack === 'workouts_only'
    ? { hasRoutine: Boolean(s.routineMealProfile), enabled: false, compatible: true, conflicts: [], warningsCount: 0 }
    : evaluateRoutineCompatibility(s, { profile: nextProfile, preferences: nextPrefs, ramadanMode: nextRamadan, now: clockNow() });

  const decisionExplanations = [];
  const seenCodes = new Set();
  const addExp = entry => {
    if (entry?.code && !seenCodes.has(entry.code)) {
      seenCodes.add(entry.code);
      decisionExplanations.push(entry);
    }
  };
  for (const b of blockingConflicts) addExp({ code: b.code, domain: 'clinical_safety', severity: 'blocking', ...(b.field ? { recoveryField: b.field } : {}), message: b.message });
  for (const ev of calibrationEvents) addExp({ code: ev.code, domain: ev.domain || 'nutrition', severity: 'guardrail', message: ev.message });
  if (fixedDietDef) {
    addExp({ code: 'FIXED_DIET_MEAL_COUNT', domain: 'nutrition', severity: 'info', recoveryField: 'dietType', message: `${nextPrefs.diet} uses ${fixedDietDef.meals} structured meals per day; switch to balanced for 2 to 5 meals flexibility.` });
  }
  if (waterTarget?.clinicianGuided) {
    addExp({ code: 'HYDRATION_KIDNEY_CLINICIAN_LIMIT', domain: 'hydration', severity: 'guardrail', recoveryField: 'diseases', message: 'Daily hydration follows a conservative renal ceiling; confirm your exact fluid limit with your treating clinician.' });
  }

  return {
    canSave: blockingConflicts.length === 0 && computedTargets != null,
    serviceTrack: nextTrack,
    liveWeightKg: effectiveWeight,
    liveBmi: Math.round(liveBmi * 10) / 10,
    healthyWeightRangeKg: nextProfile.height
      ? {
          min: Math.round(18.5 * ((Number(nextProfile.height) / 100) ** 2) * 10) / 10,
          max: Math.round(24.9 * ((Number(nextProfile.height) / 100) ** 2) * 10) / 10
        }
      : null,
    resolvedDiet: nextPrefs.diet,
    resolvedMealsCount: fixedDietDef ? fixedDietDef.meals : nextPrefs.meals,
    fixedMealsCount: fixedDietDef ? fixedDietDef.meals : null,
    resolvedGoal: nextProfile.goal,
    resolvedGoalPace: nextProfile.goalPace,
    activeProteinPillars,
    preserveToday,
    todayRefreshMode,
    loggedTodaySlotsCount,
    refreshedTodaySlotsCount,
    effectiveFrom: todayRefreshMode === 'preserve_logged_today' ? dateOffset(currDate, 1) : currDate,
    targets: computedTargets,
    currentTargets,
    delta,
    waterTarget,
    restDayWaterTarget,
    workoutDayWaterTarget,
    decisionExplanations,
    calibrationEvents,
    blockingConflicts,
    routineCompatibility,
    planHoppingNotice: recentUpdatesCount >= 2
      ? {
          code: 'PLAN_HOPPING_ADVISORY',
          recentUpdates7d: recentUpdatesCount,
          message: 'You updated your plan settings multiple times this week; holding a steady plan for 10 to 14 days gives your CuraFit Specialist Team cleaner progress signals.'
        }
      : null
  };
}

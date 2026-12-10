import { clockNow, isoNow } from '../clock.mjs';
import { scaleSnapshot, sumSnapshots, assessDay } from '../../planner-core.mjs';
import { activePlan, plannedEnergyForDate, dayTotals, migratePlanGroceryChecks } from '../food.mjs';
import { canonicalGroceryKey, groceryAliasKeysFor } from '../../grocery-consolidation.mjs';
import { apiError } from '../../coaching-error.mjs';
import {
  dateOffset,
  number,
  integer,
  boolean,
  resolveClientId,
  minSafeEnergyFloor,
  effectiveProfileWithLiveAge,
  buildCalibrationMetadata,
  buildSpecialistHighlights,
  resolveEffectiveWeightKg,
  resolveLogicalEatingDate
} from '../../coaching-shared.mjs';
import { dateForLog } from '../account-state.mjs';
import {
  dailyWaterTarget,
  resolveRestAndWorkoutWaterTargets,
  buildHydrationCalibrationReasons,
  checkAntiBolusDiuresis
} from '../hydration-targets.mjs';
import { generateWeeklyPlanWithRoutine } from '../plan-lifecycle.mjs';

export function handleRenewPlanCommand(s, p, currDate) {
  const current = activePlan(s);
  if (!current) throw apiError('PLAN_NOT_ACTIVE_FOR_TRACK', 'No active nutrition plan exists for a workouts-only track.', { status: 400 });
  const earlyRenew = p?.earlyRenew === true;
  if (!earlyRenew && current.days.at(-1).date >= currDate) {
    throw apiError('PLAN_STILL_ACTIVE', 'Current weekly nutrition plan is still active; renewal is allowed after it ends or with earlyRenew: true.', { status: 400 });
  }
  if (earlyRenew) {
    const remainingPlanDays = (current.days || []).filter(d => d.date > currDate).length;
    const recentEarlyCount = (s.history || []).filter(h => h.kind === 'plan_renewal' && h.earlyRenew && Date.parse(h.at) >= clockNow() - 7 * 86400000).length;
    if (remainingPlanDays > 2 && recentEarlyCount >= 2) {
      throw apiError('EARLY_RENEWAL_LIMIT_REACHED', 'Early plan renewal limit (2 per 7 days while more than 2 days remain) has been reached.', {
        status: 409,
        params: { remainingDays: remainingPlanDays, maxEarlyRenewalsPerWeek: 2, remainingPlanDays, maxPerWeek: 2 }
      });
    }
  }
  const start = currDate;
  if (s.profile?.birthDate) s.profile = effectiveProfileWithLiveAge(s.profile, currDate);
  const liveWeight = resolveEffectiveWeightKg(s);
  const renewProfile = { ...s.profile, weight: liveWeight };
  const effectiveFrom = earlyRenew ? dateOffset(currDate, 1) : start;
  if ((s.foodEntries || []).some(e => e.date >= effectiveFrom)) {
    throw apiError('FUTURE_FOOD_ENTRIES_CONFLICT', 'Food logs already exist on or after the renewal effective date.', { status: 400 });
  }
  const next = generateWeeklyPlanWithRoutine(s, renewProfile, s.preferences, start, crypto.randomUUID(), s.nutritionAdjustment?.energy ?? null);
  if (earlyRenew) {
    const todayPlanDay = current.days.find(d => d.date === currDate);
    if (todayPlanDay) next.days[0] = structuredClone(todayPlanDay);
    next.changeReason = 'Early weekly plan renewal (today preserved)';
  }
  const spread = s.postFeastSpread;
  if (spread && spread.mode === 'gentle_spread' && Number(spread.dailyReductionKcal) > 0 && Array.isArray(spread.affectedDates)) {
    const floor = minSafeEnergyFloor(renewProfile);
    for (const d of next.days) {
      if (d.date < effectiveFrom || !spread.affectedDates.includes(d.date)) continue;
      const baseE = Number(d.targets?.energy ?? next.targets?.energy ?? 2000);
      const nextE = Math.max(floor, Math.round(baseE - Number(spread.dailyReductionKcal)));
      if (nextE < baseE) {
        d.targets = { ...(d.targets || next.targets), energy: nextE, postFeastAdjustmentKcal: -(baseE - nextE) };
        const ratio = Math.max(0.85, nextE / Math.max(1, baseE));
        for (const m of d.meals || []) if (m.snapshot) m.snapshot = scaleSnapshot(m.snapshot, ratio);
        d.summary = sumSnapshots(d.meals.map(m => m.snapshot));
      }
    }
  }
  next.warnings = next.days.flatMap(d => {
    const messages = assessDay(d.summary, d.targets || next.targets, { userModified: Boolean(d.userModified), diet: s.preferences?.diet || next.preferences?.diet, conditions: d.targets?.medical_conditions || renewProfile?.diseases });
    return messages.length ? [{ date: d.date, messages }] : [];
  });
  next.created_at = isoNow();
  next.programId = current.programId || current.id;
  next.parent_id = current.id;
  next.effective_from = effectiveFrom;
  const renewWater = dailyWaterTarget(s, currDate);
  const renewCalMeta = buildCalibrationMetadata({
    calibrationReasons: ['PLAN_WEEKLY_RENEWAL', ...(next.targets?.noteCodes || []), ...buildHydrationCalibrationReasons(renewWater, s.preferences?.diet || 'balanced')],
    adjustedCalories: next.targets?.energy ?? null,
    previousCalories: current.targets?.energy ?? null,
    adjustedMacros: next.targets ? { protein: next.targets.protein, carbs: next.targets.carbs, fat: next.targets.fat } : null,
    injuries: s.onboarding?.serviceTrack === 'nutrition_only' ? [] : (s.onboarding?.workoutPrefs?.injuries || []),
    seniorMode: Boolean(s.profile?.seniorMode),
    maternalStatus: s.profile?.maternalStatus || 'none',
    dietType: s.preferences?.diet || 'balanced',
    diseases: s.profile?.diseases || [],
    excludedGroups: s.preferences?.excludedGroups || []
  });
  const renewTrack = s.onboarding?.serviceTrack || 'nutrition_and_workouts';
  const renewTrainDays = renewTrack === 'nutrition_only' ? (s.profile?.externalTrainingDays?.length || 0) : (s.workoutPlan?.days?.length || s.profile?.workoutDays?.length || 0);
  const { restDayWaterTarget: renewRestWater, workoutDayWaterTarget: renewWorkoutWater } = resolveRestAndWorkoutWaterTargets(s, currDate);
  const renewHighlights = buildSpecialistHighlights({
    maternalStatus: s.profile?.maternalStatus || 'none',
    seniorMode: Boolean(s.profile?.seniorMode),
    diseases: s.profile?.diseases || [],
    allergies: s.preferences?.allergies || [],
    excludedGroups: s.preferences?.excludedGroups || [],
    injuries: renewTrack === 'nutrition_only' ? [] : (s.onboarding?.workoutPrefs?.injuries || []),
    protectedJoints: renewCalMeta.protectedJoints,
    goal: s.profile?.goal || 'maintain',
    goalPace: s.profile?.goalPace || 'moderate',
    recomposition: Boolean(s.profile?.recomposition),
    serviceTrack: renewTrack,
    workoutDaysCount: renewTrainDays,
    region: s.preferences?.region || s.profile?.region || 'egypt',
    restDayWaterTarget: renewRestWater,
    workoutDayWaterTarget: renewWorkoutWater,
    warningCodes: next.targets?.noteCodes || []
  });
  next.calibrationMetadata = renewCalMeta;
  next.specialistHighlights = renewHighlights;
  s.lastCalibrationMetadata = renewCalMeta;
  s.lastSpecialistHighlights = renewHighlights;
  migratePlanGroceryChecks(s, current.id, next.id, next.created_at);
  s.history.push({ kind: 'plan_renewal', earlyRenew, at: next.created_at, fromPlanId: current.id, toPlanId: next.id });
  s.plans.push(next);
  s.active_plan_id = next.id;
  return s;
}

export function handleWeightCommand(s, p, currDate) {
  const date = dateForLog(p.date || currDate, s), kg = number(p.kg, 35, 250, 'kg');
  const source = ['manual', 'health_connect', 'apple_health', 'wearable'].includes(p.source) ? p.source : 'manual';
  const externalRecordId = p.externalRecordId ? String(p.externalRecordId).slice(0, 120) : null;
  if (externalRecordId && (s.weights || []).some(x => x.externalRecordId === externalRecordId)) {
    s._weightSkipped = true;
    return s;
  }
  const existingOnDate = (s.weights || []).find(x => x.date === date);
  if (p.protectManual === true && existingOnDate && existingOnDate.source === 'manual') {
    s._weightSkipped = true;
    return s;
  }
  s._weightSkipped = false;
  s.weights = s.weights.filter(x => x.date !== date);
  s.weights.push({ date, kg, source, ...(externalRecordId ? { externalRecordId } : {}), at: isoNow() });
  if (s.profile) {
    if (s.profile.onboardingWeightKg == null && Number.isFinite(Number(s.profile.weight))) s.profile.onboardingWeightKg = Number(s.profile.weight);
    s.profile.weight = resolveEffectiveWeightKg(s);
  }
  return s;
}

export function handleWaterCommand(s, p, tz) {
  const defaultWaterDate = resolveLogicalEatingDate(s, clockNow(), tz);
  const date = dateForLog(p.date || defaultWaterDate, s), target = dailyWaterTarget(s, date);
  const existing = (s.waterLogs || []).find(x => x.date === date);
  const cups = p.addCups != null ? Math.max(0, Math.min(30, (existing?.cups || 0) + integer(p.addCups, -30, 30, 'addCups'))) : integer(p.cups, 0, 30, 'cups');
  const addedMl = p.addCups != null ? Math.max(0, Number(p.addCups) * 250) : Math.max(0, (cups - (existing?.cups || 0)) * 250);
  const bolusCheck = checkAntiBolusDiuresis(addedMl, p.minutesBeforeFajr);
  const nowTs = isoNow();
  s.waterLogs = (s.waterLogs || []).filter(x => x.date !== date);
  s.waterLogs.push({
    date,
    cups,
    liters: Math.round(cups * 0.25 * 100) / 100,
    targetCups: target.targetCups,
    targetLiters: target.liters,
    targetMl: target.targetMl,
    clinicianGuided: Boolean(target.clinicianGuided),
    ...(bolusCheck.warningCode ? { warningCode: bolusCheck.warningCode, antiBolusWarning: bolusCheck.message } : {}),
    firstLoggedAt: existing?.firstLoggedAt || nowTs,
    at: nowTs
  });
  return s;
}

export function handleFoodDailyTotalCommand(s, p) {
  const date = dateForLog(p.date, s), plan = activePlan(s);
  if (s.foodEntries.some(e => e.date === date)) throw apiError('DAILY_TOTAL_REQUIRES_DETAILED_CONVERSION', 'This day has detailed food entries; use food_complete instead.', { status: 400 });
  const energy = number(p.energy, 0, 10000, 'energy'), complete = boolean(p.complete, 'complete'), plannedEnergy = plannedEnergyForDate(s, date);
  const protein = p.protein == null || p.protein === '' ? null : number(p.protein, 0, 600, 'protein');
  const carbs = p.carbs == null || p.carbs === '' ? null : number(p.carbs, 0, 1500, 'carbs');
  const fat = p.fat == null || p.fat === '' ? null : number(p.fat, 0, 500, 'fat');
  s.foodLogs = s.foodLogs.filter(x => x.date !== date);
  s.foodLogs.push({
    date,
    complete,
    adherence: plannedEnergy ? Math.max(0, Math.round(100 - Math.abs(energy - plannedEnergy) / plannedEnergy * 100)) : null,
    energy,
    ...(protein != null ? { protein } : {}),
    ...(carbs != null ? { carbs } : {}),
    ...(fat != null ? { fat } : {}),
    plannedEnergy,
    planId: plan?.id,
    source: 'daily_total',
    completionPolicy: 1,
    confirmedAt: complete ? isoNow() : null
  });
  return s;
}

export function handleFoodFavoriteCommand(s, p) {
  const op = p.op || (typeof p.favorite === 'boolean' ? (p.favorite ? 'add' : 'remove') : null);
  if (!['add', 'remove'].includes(op)) throw apiError('INVALID_FAVORITE_PAYLOAD', 'Favorite op must be add or remove.', { status: 400 });
  if (op === 'remove') {
    const targetId = p.id || p.foodId || p.item?.id || p.item?.key || p.item?.name;
    if (!targetId) throw apiError('INVALID_FAVORITE_PAYLOAD', 'Favorite id is required for remove.', { status: 400 });
    s.foodFavorites = (s.foodFavorites || []).filter(f => f.id !== targetId && f.foodId !== targetId && f.key !== targetId && f.name !== targetId);
  } else {
    const item = p.item || (p.foodId ? { name: String(p.name || p.foodId), source: 'ingredient', key: p.foodId } : null);
    if (!item || typeof item !== 'object' || typeof item.name !== 'string' || !item.name.trim()) throw apiError('INVALID_FAVORITE_PAYLOAD', 'Favorite item requires a non-empty name.', { status: 400 });
    const requestedFavId = p.clientId !== undefined ? resolveClientId(p.clientId, 'clientId') : null;
    const fav = {
      id: requestedFavId || p.id || p.foodId || item.id || crypto.randomUUID(),
      foodId: p.foodId || item.key || null,
      name: item.name.trim().slice(0, 120),
      source: ['ingredient', 'recipe', 'barcode', 'manual', 'planned'].includes(item.source) ? item.source : 'manual',
      key: item.key || null,
      grams: item.grams != null ? number(item.grams, 1, 2000, 'grams') : null,
      snapshot: item.snapshot || null,
      createdAt: isoNow()
    };
    s.foodFavorites = (s.foodFavorites || []).filter(f => f.id !== fav.id);
    s.foodFavorites.unshift(fav);
    if (s.foodFavorites.length > 200) s.foodFavorites = s.foodFavorites.slice(0, 200);
  }
  return s;
}

export function handleCopyMealCommand(s, p, currDate) {
  const fromDate = dateForLog(p.fromDate, s), toDate = dateForLog(p.toDate || currDate, s);
  const slotFilter = p.slot == null ? 'all' : p.slot;
  if (!['breakfast', 'lunch', 'dinner', 'snack', 'all'].includes(slotFilter)) throw apiError('INVALID_COPY_MEAL_PAYLOAD', 'slot must be breakfast, lunch, dinner, snack, or all.', { status: 400 });
  const toSlot = p.toSlot != null ? String(p.toSlot) : null;
  const entryIdSet = Array.isArray(p.entryIds) ? new Set(p.entryIds.map(String)) : null;
  if (toSlot != null && (!['breakfast', 'lunch', 'dinner', 'snack'].includes(toSlot) || (slotFilter === 'all' && !entryIdSet))) {
    throw apiError('INVALID_COPY_MEAL_PAYLOAD', 'toSlot must be breakfast, lunch, dinner, or snack and cannot be combined with slot: all.', { status: 400 });
  }
  const existingTargetLog = (s.foodLogs || []).find(d => d.date === toDate);
  if (existingTargetLog && existingTargetLog.source === 'daily_total') {
    if (p.replaceDailyTotal !== true) throw apiError('FOOD_DAY_MODE_CONFLICT', 'Target date already has a legacy daily_total log; switch to entries or pass replaceDailyTotal: true.', { status: 409, params: { date: toDate } });
    s.history.push({ kind: 'food_diary_mode', at: isoNow(), previous: structuredClone(existingTargetLog) });
  }
  const src = (s.foodEntries || []).filter(e => e.date === fromDate && (slotFilter === 'all' || e.slot === slotFilter) && (!entryIdSet || entryIdSet.has(e.id)));
  if (!src.length) throw apiError('INVALID_COPY_MEAL_PAYLOAD', 'No food entries found on fromDate for the selected slot.', { status: 400 });
  if (p.clientIds !== undefined && (!Array.isArray(p.clientIds) || p.clientIds.length !== src.length)) {
    throw apiError('INVALID_CLIENT_ID', 'clientIds must be an array matching the number of copied entries.', { status: 400, params: { field: 'clientIds' } });
  }
  const rawCopyClientIds = Array.isArray(p.clientIds) ? p.clientIds : (p.clientId !== undefined && src.length === 1 ? [p.clientId] : null);
  const existingCopyIds = new Set((s.foodEntries || []).map(x => x.id));
  const stagedCopyIds = new Set();
  for (let idx = 0; idx < src.length; idx++) {
    const e = src[idx];
    const requestedCopyId = rawCopyClientIds ? resolveClientId(rawCopyClientIds[idx], p.clientIds !== undefined ? `clientIds[${idx}]` : 'clientId') : null;
    if (requestedCopyId && (existingCopyIds.has(requestedCopyId) || stagedCopyIds.has(requestedCopyId))) {
      throw apiError('DUPLICATE_CLIENT_ID', 'An entry with the provided clientId already exists.', { status: 409, params: { clientId: requestedCopyId } });
    }
    if (requestedCopyId) stagedCopyIds.add(requestedCopyId);
    const nextSlot = toSlot || e.slot;
    const copy = { ...structuredClone(e), id: requestedCopyId || crypto.randomUUID(), date: toDate, slot: nextSlot, mealId: null, source: e.source === 'planned' ? 'manual' : e.source, at: isoNow() };
    if (toSlot && toSlot !== e.slot) delete copy.displaySlot;
    s.foodEntries.push(copy);
  }
  const { totals } = dayTotals(s, toDate);
  const plannedEnergy = plannedEnergyForDate(s, toDate);
  const energy = totals.energy || 0;
  const adherence = plannedEnergy ? Math.max(0, Math.round(100 - Math.abs(energy - plannedEnergy) / plannedEnergy * 100)) : null;
  s.foodLogs = (s.foodLogs || []).filter(d => d.date !== toDate);
  s.foodLogs.push({ date: toDate, complete: false, energy, protein: totals.protein, plannedEnergy, adherence, source: 'entries', planId: s.active_plan_id, completionPolicy: 1, confirmedAt: null });
  return s;
}

export function handleGroceryToggleCommand(s, p) {
  const rawKey = p.ingredientKey || p.itemKey;
  if (typeof p.planId !== 'string' || !p.planId || typeof rawKey !== 'string' || !rawKey.trim() || typeof p.checked !== 'boolean') {
    throw apiError('VALIDATION_ERROR', 'planId, ingredientKey, and boolean checked are required.', { status: 400 });
  }
  const ingredientKey = canonicalGroceryKey(rawKey);
  const nowTs = isoNow();
  s.groceryChecks ||= {};
  for (const alias of groceryAliasKeysFor(ingredientKey)) {
    if (alias !== ingredientKey) delete s.groceryChecks[`${p.planId}:${alias}`];
  }
  s.groceryChecks[`${p.planId}:${ingredientKey}`] = { planId: p.planId, ingredientKey, checked: p.checked, updatedAt: nowTs };
  return s;
}

export function handleGroceryBatchToggleCommand(s, p) {
  if (typeof p.planId !== 'string' || !p.planId.trim()) throw apiError('VALIDATION_ERROR', 'planId is required for grocery_batch_toggle.', { status: 400 });
  const targetPlanId = p.planId.trim();
  const nowTs = isoNow();
  s.groceryChecks ||= {};
  if (p.uncheckAll === true) {
    const prefix = targetPlanId + ':';
    for (const [k, v] of Object.entries(s.groceryChecks)) {
      if (k.startsWith(prefix) && v?.checked) {
        const canonKey = canonicalGroceryKey(k.slice(prefix.length));
        if (canonKey && canonKey !== k.slice(prefix.length)) delete s.groceryChecks[k];
        if (canonKey) s.groceryChecks[`${targetPlanId}:${canonKey}`] = { planId: targetPlanId, ingredientKey: canonKey, checked: false, updatedAt: nowTs };
      }
    }
  } else {
    const keys = Array.isArray(p.ingredientKeys) ? p.ingredientKeys : null;
    if (!keys || keys.length < 1 || keys.length > 100 || typeof p.checked !== 'boolean') {
      throw apiError('VALIDATION_ERROR', 'grocery_batch_toggle requires uncheckAll: true or ingredientKeys (1..100) with boolean checked.', { status: 400 });
    }
    const uniqueCanon = [...new Set(keys.map(k => canonicalGroceryKey(typeof k === 'string' ? k : '')).filter(Boolean))];
    if (!uniqueCanon.length) throw apiError('VALIDATION_ERROR', 'At least one valid ingredientKey is required.', { status: 400 });
    for (const ingredientKey of uniqueCanon) {
      for (const alias of groceryAliasKeysFor(ingredientKey)) {
        if (alias !== ingredientKey) delete s.groceryChecks[`${targetPlanId}:${alias}`];
      }
      s.groceryChecks[`${targetPlanId}:${ingredientKey}`] = { planId: targetPlanId, ingredientKey, checked: p.checked, updatedAt: nowTs };
    }
  }
  return s;
}

export function handleStreakFreezeCommand(s, p, currDate) {
  const date = dateForLog(p.date || currDate, s);
  const targetMs = Date.parse(date + 'T12:00:00Z');
  const recentFreeze = (s.streakFreezes || []).some(entry => {
    const d = typeof entry === 'string' ? entry : entry?.date;
    return d && Math.abs(Date.parse(d + 'T12:00:00Z') - targetMs) < 7 * 86400000;
  });
  if (recentFreeze) throw apiError('STREAK_FREEZE_UNAVAILABLE', 'Weekly streak freeze allowance has already been used.', { status: 409 });
  const normalized = (s.streakFreezes || []).map(entry => typeof entry === 'string' ? entry : entry?.date).filter(Boolean);
  s.streakFreezes = [...new Set([...normalized, date])].sort();
  return s;
}

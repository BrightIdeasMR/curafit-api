/** @typedef {import('../types/coaching').Adaptation} Adaptation */
import { currentFeedback } from '../coaching-journey.mjs';
import { clockNow, isoNow } from './clock.mjs';
import { sumSnapshots, assessDay } from '../planner-core.mjs';
import { assertDietDay } from '../diet-patterns.mjs';
import { CLINICAL_CONSTANTS } from '../clinical-constants.mjs';
import {
  workoutSafetyIssues,
  weeklySetTotals,
  computeWeeklyVolumeBreakdown,
  estimatedSessionMinutes
} from './workouts.mjs';
import { accountRecovery, calorieReview, hasPerformanceDrop, workoutProgressionSummary } from './recovery.mjs';
import { activePlan, migratePlanGroceryChecks } from './food.mjs';
import { forkWorkout, reconcileSessions, workingSetsOf } from './training-state.mjs';
import { volumeReview } from './training-review.mjs';
import { nutritionEvidenceKey, matchingNutritionDecline } from '../nutrition-decisions.mjs';
import {
  dateOffset,
  validDate,
  needsHealthConfirmation,
  hasActiveParqRedFlag,
  needsScheduleConfirmation,
  isPregnantStatus,
  minSafeEnergyFloor,
  effectiveProfileWithLiveAge,
  buildCalibrationMetadata,
  buildSpecialistHighlights,
  resolveEffectiveWeightKg
} from '../coaching-shared.mjs';
import { computeCycleState } from './wellness-tools.mjs';
import { apiError } from '../coaching-error.mjs';
import { userTz, userToday, discardPending, resolveEffectiveNutritionContextStart } from './account-state.mjs';
import { dailyWaterTarget, resolveRestAndWorkoutWaterTargets, buildHydrationCalibrationReasons } from './hydration-targets.mjs';
import {
  syncNutritionPlanWithWorkoutSchedule,
  retargetPlan,
  validateEnergyChange,
  generateWeeklyPlanWithRoutine,
  adjustCalories
} from './plan-lifecycle.mjs';

export function review(s) {
  const tz = userTz(s), currDate = userToday(s);
  if (needsScheduleConfirmation(s)) {
    discardPending(s);
    s.lastReview = {
      at: isoNow(),
      reviewScope: 'system_generated_guidance',
      reasonCode: 'SCHEDULE_CONFIRMATION_REQUIRED',
      recovery: 'unknown',
      nutrition: { action: 'hold', reasonCode: 'SCHEDULE_CONFIRMATION_REQUIRED', reason: 'Confirm your weekly workout days before CuraFit Specialist Team training and adaptive reviews run.' },
      volume: { action: 'hold', reasonCode: 'SCHEDULE_CONFIRMATION_REQUIRED', reason: 'Confirm weekly workout days first.' },
      workout: { completed: 0, partial: 0, missed: 0 },
      message: 'Confirm your weekly workout days before CuraFit Specialist Team reviews run.'
    };
    return s;
  }
  if (hasActiveParqRedFlag(s)) {
    discardPending(s);
    s.lastReview = {
      at: isoNow(),
      reviewScope: 'system_generated_guidance',
      reasonCode: 'PARQ_CLEARANCE_REQUIRED',
      recovery: 'unknown',
      nutrition: { action: 'hold', reasonCode: 'PARQ_CLEARANCE_REQUIRED', reason: 'Physician clearance is required after a positive PAR-Q response before CuraFit Specialist Team training reviews run.' },
      volume: { action: 'hold', reasonCode: 'PARQ_CLEARANCE_REQUIRED', reason: 'Physician clearance required first.' },
      workout: { completed: 0, partial: 0, missed: 0 },
      message: 'Physician clearance is required before CuraFit Specialist Team workout reviews run.'
    };
    return s;
  }
  if (needsHealthConfirmation(s)) {
    discardPending(s);
    s.lastReview = {
      at: isoNow(),
      reviewScope: 'system_generated_guidance',
      reasonCode: 'HEALTH_CONFIRMATION_REQUIRED',
      recovery: 'unknown',
      nutrition: { action: 'hold', reasonCode: 'HEALTH_CONFIRMATION_REQUIRED', reason: 'Confirm health readiness clearance before CuraFit Specialist Team reviews run.' },
      volume: { action: 'hold', reasonCode: 'HEALTH_CONFIRMATION_REQUIRED', reason: 'Confirm health readiness first.' },
      workout: { completed: 0, partial: 0, missed: 0 },
      message: 'Confirm health readiness clearance before CuraFit Specialist Team reviews run.'
    };
    return s;
  }
  reconcileSessions(s);
  const ready = accountRecovery(s, clockNow(), tz), plan = activePlan(s), proposals = [];
  if (workoutSafetyIssues(s).length) {
    discardPending(s);
    s.lastReview = {
      at: isoNow(),
      reviewScope: 'system_generated_guidance',
      reasonCode: 'WORKOUT_SAFETY_EXCLUSION_HOLD',
      recovery: ready.status === 'stop' ? 'stop' : 'hold',
      nutrition: { action: 'hold', reasonCode: 'WORKOUT_SAFETY_EXCLUSION_HOLD', reason: 'Your current workout plan contains movements excluded for your declared injuries; swap them or regenerate your plan.' },
      message: ready.status === 'stop' ? ready.reasons.join(' ') : 'Your current workout plan contains movements excluded for your declared injuries; swap them or regenerate your plan before progressing.'
    };
    return s;
  }
  if (plan) {
    try {
      for (const d of plan.days.filter(d => d.date >= currDate)) {
        if (plan.source === 'user_hybrid_builder') {
          const dayKcal = Number(d.summary?.values?.energy ?? 0);
          const safeMin = minSafeEnergyFloor(s.profile);
          if (dayKcal > 0 && dayKcal < safeMin - 25) throw new Error(`Hybrid plan day ${d.date} falls below safe minimum energy (${safeMin} kcal).`);
        } else {
          assertDietDay(d.meals.map(m => m.snapshot), s.preferences?.diet || 'balanced', d.targets || plan.targets, s.profile);
        }
      }
    } catch (e) {
      discardPending(s);
      s.lastReview = {
        at: isoNow(),
        reviewScope: 'system_generated_guidance',
        reasonCode: 'PLAN_CONSTRAINTS_VERIFICATION_FAILED',
        recovery: ready.status,
        nutrition: { action: 'hold', reasonCode: 'PLAN_CONSTRAINTS_VERIFICATION_FAILED', reason: 'Your existing nutrition plan no longer satisfies current dietary constraints; regenerate your plan.' },
        message: e.message
      };
      return s;
    }
  }
  let nutrition = {
    action: 'hold',
    reasonCode: plan ? 'RECOVERY_NOT_READY_FOR_CALORIE_CHANGE' : 'WORKOUTS_ONLY_TRACK',
    reviewScope: 'system_generated_guidance',
    reason: plan
      ? 'Calorie adjustments are paused until sleep and recovery readiness stabilize.'
      : 'Your account is currently on the workouts-only track with no active nutrition plan.'
  };
  const needsRecoveryAdvice = ['caution', 'high'].includes(ready.status) && !!s.workoutPlan;
  const currentAdjustment = s.sessionAdjustment;
  const acceptedRecovery = needsRecoveryAdvice && currentAdjustment && (!currentAdjustment.planId || currentAdjustment.planId === s.workoutPlan.id) && Date.parse(currentAdjustment.expiresAt) > clockNow() && currentAdjustment.setFactor === ready.setFactor;
  const declinedRecovery = needsRecoveryAdvice && [...s.adaptations].reverse().find(a => a.kind === 'recovery' && a.status === 'rejected' && a.setFactor === ready.setFactor && Date.parse(a.expiresAt) > clockNow() && (a.recoveryEvidenceAt ? a.recoveryEvidenceAt === ready.asOf : Date.parse(a.at) >= Date.parse(ready.asOf)));
  if (needsRecoveryAdvice && !acceptedRecovery && !declinedRecovery) {
    proposals.push({
      kind: 'recovery',
      reasonCode: 'RECOVERY_DELOAD_PROPOSAL',
      reviewScope: 'system_generated_guidance',
      recoveryEvidenceAt: ready.asOf,
      setFactor: ready.setFactor,
      regions: Object.entries(ready.muscles).filter(([, m]) => m.status === 'caution').map(([r]) => r),
      reason: `Based on recent recovery strain (${ready.reasons.join(' ')}), we propose temporarily reducing working sets for 24 hours; applying this adjustment requires your approval.`,
      expiresAt: new Date(Math.min(clockNow() + 86400000, Date.parse(ready.asOf || s.checkins.at(-1)?.at) + 86400000)).toISOString()
    });
  }
  const profileChange = s.history.filter(h => h.kind === 'profile').at(-1)?.at;
  const contextStart = resolveEffectiveNutritionContextStart(s, currDate) || (profileChange ? localDate(Date.parse(profileChange), tz) : null);
  const flexSet = new Set(Array.isArray(s.flexDates) ? s.flexDates : []);
  const contextWeights = contextStart || s.weights.some(w => flexSet.has(w.date)) ? s.weights.filter(w => (!contextStart || w.date >= contextStart) && !flexSet.has(w.date)) : s.weights;
  const contextFood = contextStart || flexSet.size ? s.foodLogs.filter(d => (!contextStart || d.date >= contextStart) && !flexSet.has(d.date)) : s.foodLogs;
  const targetWeights = contextWeights.filter(w => w.date >= dateOffset(currDate, -6) && w.date <= currDate);
  const targetWeights14 = contextWeights.filter(w => w.date >= dateOffset(currDate, -13) && w.date <= currDate).sort((a, b) => a.date.localeCompare(b.date));
  const averageWeight = targetWeights.length ? targetWeights.reduce((n, w) => n + w.kg, 0) / targetWeights.length : (targetWeights14.length ? targetWeights14.reduce((n, w) => n + w.kg, 0) / targetWeights14.length : null);
  const spanDays14 = targetWeights14.length >= 2 ? Math.round((Date.parse(targetWeights14.at(-1).date + 'T12:00:00Z') - Date.parse(targetWeights14[0].date + 'T12:00:00Z')) / 86400000) : 0;
  const liveWeightKg = resolveEffectiveWeightKg(s);
  const liveBmi = s.profile?.height ? liveWeightKg / ((Number(s.profile.height) / 100) ** 2) : 24;
  const underweightOnLose = Boolean(plan && s.profile.goal === 'lose' && liveBmi < 18.5);
  const reachedBy7d = !s.profile.recomposition && targetWeights.length >= 3 && s.profile.targetWeight && ((s.profile.goal === 'lose' && averageWeight <= s.profile.targetWeight) || (['gain', 'muscle_gain'].includes(s.profile.goal) && averageWeight >= s.profile.targetWeight));
  const reachedBy14d = !s.profile.recomposition && targetWeights14.length >= 2 && spanDays14 >= 5 && s.profile.targetWeight && ((s.profile.goal === 'lose' && targetWeights14.every(w => w.kg <= s.profile.targetWeight)) || (['gain', 'muscle_gain'].includes(s.profile.goal) && targetWeights14.every(w => w.kg >= s.profile.targetWeight)));
  const reached = underweightOnLose || reachedBy7d || reachedBy14d;
  const minFloor = minSafeEnergyFloor(s.profile);
  const isNutritionOnly = s.onboarding?.serviceTrack === 'nutrition_only';
  const nutritionRecoveryOk = ready.status === 'ready' || (isNutritionOnly && ready.status !== 'stop' && ready.reasonCode !== 'ILLNESS_HOLD' && ready.reasonCode !== 'RED_FLAGS_STOP');
  const reachedRecoveryOk = ready.status !== 'stop' && ready.reasonCode !== 'ILLNESS_HOLD' && ready.reasonCode !== 'RED_FLAGS_STOP';
  const cycleState = computeCycleState(s, clockNow());
  const isRamadanNow = Boolean(s.ramadanMode?.enabled && !(s.ramadanMode.startDate && currDate < s.ramadanMode.startDate) && !(s.ramadanMode.endDate && currDate > s.ramadanMode.endDate));
  const isSeasonalFlexNow = Boolean(s.seasonalFlex?.enabled && (!s.seasonalFlex.endDate || currDate <= s.seasonalFlex.endDate));
  const deficitAnchor = contextStart || s.onboarding?.journeyStartedOn || null;
  const deficitDays = deficitAnchor && validDate(deficitAnchor)
    ? Math.max(0, Math.floor((Date.parse(currDate + 'T12:00:00Z') - Date.parse(deficitAnchor + 'T12:00:00Z')) / 86400000))
    : 0;
  const dietBreakSuggested = Boolean(
    plan &&
    s.profile?.goal === 'lose' &&
    !s.profile?.recomposition &&
    deficitDays >= CLINICAL_CONSTANTS.DIET_BREAK_DAYS_THRESHOLD &&
    !s.adaptations.some(a => a.kind === 'maintenance' && a.status === 'accepted' && Date.parse(a.at) >= clockNow() - CLINICAL_CONSTANTS.DIET_BREAK_DAYS_THRESHOLD * 86400000)
  );
  const dietBreakSuggestion = dietBreakSuggested
    ? {
        suggested: true,
        weeksInDeficit: Math.floor(deficitDays / 7),
        reasonCode: 'DIET_BREAK_8W_SUGGESTED',
        message: `You have sustained a fat-loss phase for ${Math.floor(deficitDays / 7)} weeks; consider a structured 1-2 week maintenance diet break to support metabolic and appetite recovery.`
      }
    : null;
  if (plan && reachedRecoveryOk && reached) {
    const maintWeight = averageWeight ?? liveWeightKg;
    const maintReasonCode = underweightOnLose ? 'UNDERWEIGHT_BMI_SAFETY_MAINTENANCE' : 'GOAL_WEIGHT_REACHED_MAINTENANCE';
    const maintReasonText = underweightOnLose
      ? `Your live BMI (${Math.round(liveBmi * 10) / 10}) is below 18.5; calorie deficits are paused and we recommend transitioning to a safe maintenance plan.`
      : `Your recent average weight (${Math.round(maintWeight * 10) / 10} kg) has reached your target weight; we propose transitioning to a maintenance plan.`;
    nutrition = { action: 'propose', reasonCode: maintReasonCode, reviewScope: 'system_generated_guidance', reason: maintReasonText };
    if (!underweightOnLose && matchingNutritionDecline(s, clockNow(), tz, 'maintenance')) {
      nutrition = { ...nutrition, action: 'hold', reasonCode: 'MAINTENANCE_ADVICE_DECLINED', reason: 'Your choice to decline the maintenance transition is saved. Your goal remains unchanged until new data arrives.' };
    } else {
      proposals.push({ kind: 'maintenance', averageWeight: maintWeight, ...nutrition, nutritionEvidence: nutritionEvidenceKey(s, clockNow(), tz), expiresAt: new Date(clockNow() + 7 * 86400000).toISOString() });
    }
  } else if (plan && nutritionRecoveryOk && s.lastVolumeChange && clockNow() - s.lastVolumeChange < 14 * 86400000) {
    nutrition = { action: 'hold', reasonCode: 'COOLDOWN_14D', reviewScope: 'system_generated_guidance', reason: 'Monitoring your response to a recent training volume adjustment; at least 14 days are required before proposing a calorie change.' };
  } else if (plan && nutritionRecoveryOk) {
    let trainingContext = null;
    const allRtLogs = (s.workoutLogs || []).filter(l => validDate(l.date) && l.date <= currDate && (l.sets || []).some(x => x?.setType !== 'warmup'));
    if (s.workoutPlan && allRtLogs.length > 0) {
      const firstRtDate = allRtLogs.reduce((min, l) => !min || l.date < min ? l.date : min, null);
      const daysSinceRtStart = firstRtDate ? Math.max(0, Math.round((Date.parse(currDate + 'T12:00:00Z') - Date.parse(firstRtDate + 'T12:00:00Z')) / 86400000)) : null;
      const prevStart = dateOffset(currDate, -13), prevEnd = dateOffset(currDate, -7), currStart = dateOffset(currDate, -6);
      let prev7Sets = 0, curr7Sets = 0;
      const prevBest1Rm = new Map(), currBest1Rm = new Map();
      for (const l of allRtLogs) {
        const ws = workingSetsOf(l.sets).filter(x => !x.pain);
        if (!ws.length) continue;
        let bestLog1Rm = 0;
        for (const set of ws) {
          const kg = Number(set.kg || 0), reps = Number(set.reps || 0);
          if (kg > 0 && reps > 0) bestLog1Rm = Math.max(bestLog1Rm, kg * (1 + reps / 30));
        }
        if (l.date >= prevStart && l.date <= prevEnd) {
          prev7Sets += ws.length;
          if (bestLog1Rm > 0) prevBest1Rm.set(l.exerciseId, Math.max(prevBest1Rm.get(l.exerciseId) || 0, bestLog1Rm));
        } else if (l.date >= currStart && l.date <= currDate) {
          curr7Sets += ws.length;
          if (bestLog1Rm > 0) currBest1Rm.set(l.exerciseId, Math.max(currBest1Rm.get(l.exerciseId) || 0, bestLog1Rm));
        }
      }
      const weeklyVolumeDeltaPct = prev7Sets > 0 ? Math.round(((curr7Sets - prev7Sets) / prev7Sets) * 100) : (curr7Sets > 0 ? 100 : 0);
      const adhDays = contextFood.filter(d => d.date >= prevStart && d.date <= currDate && d.complete && Number.isFinite(Number(d.adherence)));
      const adherenceAvg = adhDays.length ? Math.round((adhDays.reduce((n, d) => n + Number(d.adherence), 0) / adhDays.length) * 10) / 10 : 0;
      let e1RmDeltaPct = 0;
      const deltas = [];
      for (const [exId, currVal] of currBest1Rm.entries()) {
        const prevVal = prevBest1Rm.get(exId);
        if (prevVal > 0) deltas.push(((currVal - prevVal) / prevVal) * 100);
      }
      if (deltas.length) e1RmDeltaPct = Math.round((deltas.reduce((n, x) => n + x, 0) / deltas.length) * 10) / 10;
      trainingContext = { daysSinceRtStart, weeklyVolumeDeltaPct, curr7Sets, prev7Sets, adherenceAvg, e1RmDeltaPct };
    }
    const recentPhaseRevAt = (s.history || []).filter(h => h.kind === 'goal_maintenance' || h.kind === 'phase_reversal').at(-1)?.at || null;
    nutrition = calorieReview(
      contextWeights,
      contextFood,
      s.profile.recomposition ? 'recomposition' : s.profile.goal,
      Number(plan.targets.energy),
      clockNow(),
      s.lastCalorieChange || 0,
      tz,
      cycleState,
      {
        ...(trainingContext || {}),
        recentPhaseReversalAt: recentPhaseRevAt,
        recentSorenessHoldAt: (s.checkins || []).filter(c => Number(c.soreness || 0) >= 7).at(-1)?.at || null,
        recentFlexAt: (s.flexEvents || []).at(-1)?.at || null,
        seniorMode: Boolean(s.profile?.seniorMode),
        liveBmi,
        predictiveEnergy: Number(plan.targets.energy)
      }
    );
    if (contextStart) nutrition.contextStartedOn = contextStart;
    const perfDrop = hasPerformanceDrop(s.workoutLogs, clockNow(), tz);
    if (nutrition.action === 'propose' && nutrition.delta < 0 && liveBmi < 18.5) {
      nutrition = { ...nutrition, action: 'hold', reasonCode: 'UNDERWEIGHT_DEFICIT_BLOCKED', reason: 'Calorie reductions are disabled when live BMI is below 18.5.' };
    }
    if (nutrition.action === 'propose' && nutrition.delta < 0 && (s.profile?.seniorMode || Number(s.profile?.age || 0) >= 70) && liveBmi < 30) {
      nutrition = { ...nutrition, action: 'hold', reasonCode: 'SENIOR_BMI_BELOW_30_DEFICIT_BLOCKED', reason: 'Senior 70+ safety policy holds caloric deficits when BMI is below 30 to protect lean mass.' };
    }
    if (nutrition.action === 'propose' && (isRamadanNow || isSeasonalFlexNow)) {
      if (isRamadanNow || nutrition.delta < 0) {
        nutrition = { ...nutrition, action: 'hold', reasonCode: 'SEASONAL_DEFICIT_HOLD', reason: 'Calorie adaptations are held steady during Ramadan fasting or active seasonal flex windows.' };
      }
    }
    if (nutrition.action === 'propose' && nutrition.delta < 0 && isPregnantStatus(s.profile.maternalStatus)) {
      nutrition = { ...nutrition, action: 'hold', reasonCode: 'MATERNAL_CALORIE_CUT_BLOCKED', reason: 'Calorie reductions are disabled during pregnancy for maternal safety.' };
    }
    if (nutrition.action === 'propose' && nutrition.delta < 0 && perfDrop) {
      nutrition = { ...nutrition, action: 'hold', reasonCode: 'PERFORMANCE_DROP_CALORIE_CUT_HOLD', reason: 'Training performance declined recently; calories are held steady to protect lean mass and recovery instead of cutting further.' };
    }
    const feedback = currentFeedback(s, 'nutrition', currDate);
    if (nutrition.action === 'propose' && nutrition.delta < 0 && (feedback?.hunger >= 4 || (feedback?.energy <= 2 && feedback?.energy != null))) {
      nutrition = { ...nutrition, action: 'hold', reasonCode: 'APPETITE_ENERGY_REVIEW_REQUIRED', reason: 'High hunger or low energy was recently logged; calories are held steady pending follow-up instead of reducing right now.' };
    }
    if (nutrition.action === 'propose' && matchingNutritionDecline(s, clockNow(), tz, 'calories')) {
      nutrition = { ...nutrition, action: 'hold', reasonCode: 'CALORIE_ADVICE_DECLINED', reason: 'Your previous choice to decline a calorie change is saved; your plan was not modified.' };
    }
    if (nutrition.action === 'propose') {
      const requestedEnergy = Number(plan.targets.energy) + nutrition.delta;
      if (requestedEnergy < minFloor) {
        nutrition = { ...nutrition, action: 'hold', reasonCode: 'MIN_SAFE_ENERGY_FLOOR_HOLD', minEnergyFloor: minFloor, reason: `Calories were held at the safe planning floor (${minFloor} kcal) instead of reducing further.` };
      } else if (requestedEnergy > CLINICAL_CONSTANTS.MAX_ENERGY_CEILING) {
        nutrition = { ...nutrition, action: 'hold', reasonCode: 'MAX_SAFE_ENERGY_CEILING_HOLD', maxEnergyCeiling: CLINICAL_CONSTANTS.MAX_ENERGY_CEILING, reason: `Calories were held at the safe planning ceiling (${CLINICAL_CONSTANTS.MAX_ENERGY_CEILING} kcal).` };
      } else {
        try {
          validateEnergyChange(s, requestedEnergy, nutrition.delta);
          retargetPlan(structuredClone(plan), requestedEnergy, s.preferences, dateOffset(currDate, 1), s.profile);
          proposals.push({ kind: 'calories', ...nutrition, minEnergyFloor: minFloor, performanceDrop: perfDrop, nutritionEvidence: nutritionEvidenceKey(s, clockNow(), tz), expiresAt: new Date(clockNow() + 86400000).toISOString() });
        } catch (error) {
          if (error instanceof TypeError || error instanceof ReferenceError) throw error;
          nutrition = { ...nutrition, action: 'hold', reasonCode: 'PLAN_CONSTRAINTS_ADJUSTMENT_HOLD', reason: 'Current calories were kept because the proposed change could not satisfy your dietary, macro, or exclusion constraints.' };
        }
      }
    }
  }
  if (dietBreakSuggestion) {
    nutrition = { ...nutrition, dietBreakSuggestion };
  }
  const volume = volumeReview(s, ready, clockNow());
  if (!proposals.length && volume.action === 'propose') {
    proposals.push({ ...volume, expiresAt: new Date(Math.min(clockNow() + 86400000, Date.parse(ready.asOf || s.checkins.at(-1)?.at) + 86400000)).toISOString() });
  }
  discardPending(s);
  for (const p of proposals) s.adaptations.push({ ...p, id: crypto.randomUUID(), baseRevision: s.revision + 1, status: 'pending', at: isoNow() });
  const sessions = s.sessions.filter(x => x.date >= dateOffset(currDate, -13));
  const workoutInsights = workoutProgressionSummary(s.workoutPlan, s.workoutLogs, clockNow(), tz);
  const wTarget = dailyWaterTarget(s, currDate);
  const recentWater = (s.waterLogs || []).filter(x => x.date >= dateOffset(currDate, -13) && x.date <= currDate);
  const avgCups = recentWater.length ? Math.round(recentWater.reduce((sum, x) => sum + Number(x.cups || 0), 0) / recentWater.length * 10) / 10 : null;
  const hydrationReason = !recentWater.length
    ? `Log daily water intake (today's target: ${wTarget.targetCups} cups / ${wTarget.liters} L) to track hydration consistency.`
    : avgCups < wTarget.targetCups * 0.7
      ? `Average logged water (${avgCups} of ${wTarget.targetCups} cups) is below today's target; targets vary by workout day and this is a logging summary, not a hydration diagnosis.`
      : `Average logged water is ${avgCups} cups across ${recentWater.length} logged day(s).`;
  const reviewCalReasons = [
    ...(proposals.length ? proposals.map(p => p.reasonCode).filter(Boolean) : []),
    ...(nutrition?.reasonCode ? [nutrition.reasonCode] : []),
    ...(dietBreakSuggestion ? [dietBreakSuggestion.reasonCode] : []),
    ...(volume?.reasonCode ? [volume.reasonCode] : []),
    ...buildHydrationCalibrationReasons(wTarget, s.preferences?.diet || 'balanced')
  ];
  const proposedCal = proposals.find(p => p.kind === 'calories');
  const currentPlanEnergy = plan?.targets?.energy != null ? Number(plan.targets.energy) : null;
  const reviewCalibrationMetadata = buildCalibrationMetadata({
    calibrationReasons: reviewCalReasons,
    adjustedCalories: proposedCal && currentPlanEnergy != null ? currentPlanEnergy + Number(proposedCal.delta || 0) : currentPlanEnergy,
    previousCalories: currentPlanEnergy,
    adjustedMacros: plan?.targets ? { protein: plan.targets.protein, carbs: plan.targets.carbs, fat: plan.targets.fat } : null,
    injuries: s.onboarding?.serviceTrack === 'nutrition_only' ? [] : (s.onboarding?.workoutPrefs?.injuries || []),
    seniorMode: Boolean(s.profile?.seniorMode),
    maternalStatus: s.profile?.maternalStatus || 'none',
    dietType: s.preferences?.diet || 'balanced',
    diseases: s.profile?.diseases || [],
    excludedGroups: s.preferences?.excludedGroups || []
  });
  s.lastCalibrationMetadata = reviewCalibrationMetadata;
  const recoveryAdvice = {
    status: acceptedRecovery ? 'active' : declinedRecovery ? 'declined' : needsRecoveryAdvice ? 'pending' : 'not_needed',
    evidenceAt: ready.asOf || null,
    planId: s.workoutPlan?.id || null,
    expiresAt: acceptedRecovery ? currentAdjustment.expiresAt : declinedRecovery ? declinedRecovery.expiresAt : proposals.find(a => a.kind === 'recovery')?.expiresAt || null
  };
  s.lastReview = {
    at: isoNow(),
    reviewScope: 'system_generated_guidance',
    reasonCode: proposals.length
      ? proposals[0].reasonCode || 'ADAPTATION_PROPOSED'
      : acceptedRecovery
        ? 'RECOVERY_ADJUSTMENT_ACTIVE'
        : declinedRecovery
          ? 'RECOVERY_ADVICE_DECLINED'
          : nutrition.reasonCode || 'NO_CHANGE_NEEDED',
    recovery: ready.status,
    recoveryAdvice,
    nutrition,
    ...(dietBreakSuggestion ? { dietBreakSuggestion } : {}),
    volume,
    hydration: { avgCups, targetCups: wTarget.targetCups, targetLiters: wTarget.liters, loggedDays: recentWater.length, reason: hydrationReason },
    workoutInsights,
    workout: {
      partial: sessions.filter(x => x.status === 'partial').length,
      completed: sessions.filter(x => x.status === 'completed').length,
      missed: sessions.filter(x => x.status === 'missed').length
    },
    calibrationMetadata: reviewCalibrationMetadata,
    message: proposals.length
      ? 'A new CuraFit Specialist Team recommendation is ready for your review and approval.'
      : acceptedRecovery
        ? 'Your approved temporary set reduction is currently active.'
        : declinedRecovery
          ? 'Your choice to decline the set reduction is saved; your plan was not modified.'
          : 'No plan adjustment is proposed based on current evidence; review coverage and readiness details below.'
  };
  return s;
}

export function applyAdaptationCommand(s, p, tz, currDate) {
  const a = s.adaptations.find(x => x.id === p.id && x.status === 'pending');
  if (!a) throw apiError('ADAPTATION_NOT_FOUND', 'Pending adaptation proposal not found.', { status: 404 });
  if (p.accept === false) {
    a.status = 'rejected';
    a.rejectedAt = isoNow();
    return s;
  }
  if (p.accept !== true) throw apiError('ADAPTATION_ACCEPT_REQUIRED', 'Boolean accept field (true or false) is required.', { status: 400 });
  if (a.baseRevision !== s.revision) throw apiError('ADAPTATION_STALE_REVISION', 'Account data changed since this proposal was generated; run review again.', { status: 409 });
  if (a.expiresAt && (!Number.isFinite(Date.parse(a.expiresAt)) || Date.parse(a.expiresAt) <= clockNow())) {
    throw apiError('ADAPTATION_EXPIRED', 'Adaptation proposal has expired; run review again.', { status: 400 });
  }
  if ((needsHealthConfirmation(s) || needsScheduleConfirmation(s)) && a.kind !== 'schedule') {
    throw apiError('ADAPTATION_CONFIRMATION_REQUIRED', 'Confirm health clearance and schedule before accepting adaptations.', { status: 400 });
  }
  if (workoutSafetyIssues(s).length && a.kind !== 'schedule') {
    throw apiError('ADAPTATION_UNSAFE_WORKOUT', 'Resolve excluded exercises in your workout plan before accepting adaptations.', { status: 400 });
  }
  const currentRecovery = accountRecovery(s, clockNow(), tz);
  if (a.kind === 'recovery' && !['caution', 'high'].includes(currentRecovery.status)) {
    throw apiError('ADAPTATION_RECOVERY_STALE', 'Recovery check-in has expired or no longer supports this deload proposal; run review again.', { status: 400 });
  }
  const isNutritionOnlyAdapt = s.onboarding?.serviceTrack === 'nutrition_only';
  const nutritionAdaptRecoveryOk = currentRecovery.status === 'ready' || (isNutritionOnlyAdapt && currentRecovery.status !== 'stop' && currentRecovery.reasonCode !== 'ILLNESS_HOLD' && currentRecovery.reasonCode !== 'RED_FLAGS_STOP');
  const maintAdaptRecoveryOk = currentRecovery.status !== 'stop' && currentRecovery.reasonCode !== 'ILLNESS_HOLD' && currentRecovery.reasonCode !== 'RED_FLAGS_STOP';
  if (a.kind === 'weekly_volume' && currentRecovery.status !== 'ready') throw apiError('ADAPTATION_NEEDS_FRESH_RECOVERY', 'Accepting this adaptation requires a fresh ready recovery check-in.', { status: 400 });
  if (a.kind === 'calories' && !nutritionAdaptRecoveryOk) throw apiError('ADAPTATION_NEEDS_FRESH_RECOVERY', 'Accepting this adaptation requires a fresh ready recovery check-in.', { status: 400 });
  if (a.kind === 'maintenance' && !maintAdaptRecoveryOk) throw apiError('ADAPTATION_NEEDS_FRESH_RECOVERY', 'Accepting this adaptation requires a safe non-illness recovery state.', { status: 400 });
  if (a.kind === 'weekly_volume') {
    const valid = volumeReview(s, currentRecovery, clockNow());
    if (valid.action !== 'propose' || valid.exerciseId !== a.exerciseId || valid.dayIndex !== a.dayIndex) {
      throw apiError('ADAPTATION_VOLUME_NO_LONGER_SUPPORTED', 'Current recovery or performance evidence no longer supports volume progression.', { status: 400 });
    }
  }
  if (a.kind === 'recovery') {
    s.sessionAdjustment = { planId: s.workoutPlan?.id, setFactor: a.setFactor, regions: a.regions, expiresAt: a.expiresAt, reason: a.reason };
    const currPlan = activePlan(s);
    s.lastCalibrationMetadata = buildCalibrationMetadata({
      calibrationReasons: ['RECOVERY_DELOAD_APPLIED', ...(a.reasonCode ? [a.reasonCode] : [])],
      adjustedCalories: currPlan?.targets?.energy ?? null,
      previousCalories: currPlan?.targets?.energy ?? null,
      adjustedMacros: currPlan?.targets ? { protein: currPlan.targets.protein, carbs: currPlan.targets.carbs, fat: currPlan.targets.fat } : null,
      injuries: s.onboarding?.serviceTrack === 'nutrition_only' ? [] : (s.onboarding?.workoutPrefs?.injuries || []),
      seniorMode: Boolean(s.profile?.seniorMode),
      maternalStatus: s.profile?.maternalStatus || 'none',
      dietType: s.preferences?.diet || 'balanced',
      diseases: s.profile?.diseases || [],
      excludedGroups: s.preferences?.excludedGroups || []
    });
  } else if (a.kind === 'calories') {
    const f = currentFeedback(s, 'nutrition', currDate);
    if (a.delta < 0 && (f?.hunger >= 4 || (f?.energy != null && f.energy <= 2))) {
      throw apiError('ADAPTATION_CALORIE_CUT_BLOCKED', 'Recent high hunger or low energy requires review before applying a calorie cut.', { status: 400 });
    }
    if (a.delta < 0) {
      const liveW = resolveEffectiveWeightKg(s);
      const liveBmi = s.profile?.height ? liveW / ((Number(s.profile.height) / 100) ** 2) : 24;
      if (liveBmi < 18.5) throw apiError('UNDERWEIGHT_DEFICIT_BLOCKED', 'Calorie reductions are disabled when live BMI is below 18.5.', { status: 409 });
      const cyNow = computeCycleState(s, clockNow());
      const ramNow = Boolean(s.ramadanMode?.enabled && !(s.ramadanMode.startDate && currDate < s.ramadanMode.startDate) && !(s.ramadanMode.endDate && currDate > s.ramadanMode.endDate));
      const flexNow = Boolean(s.seasonalFlex?.enabled && (!s.seasonalFlex.endDate || currDate <= s.seasonalFlex.endDate));
      if (cyNow.waterRetentionLikely || ramNow || flexNow) {
        throw apiError('ADAPTATION_CALORIE_CUT_BLOCKED', 'Calorie reductions are paused during menstrual/luteal water retention, Ramadan fasting, or seasonal flex windows.', { status: 409 });
      }
    }
    adjustCalories(s, a);
  } else if (a.kind === 'maintenance') {
    const liveProfile = effectiveProfileWithLiveAge(s.profile, currDate);
    const before = activePlan(s);
    const profile = { ...liveProfile, weight: Math.round((a.averageWeight ?? resolveEffectiveWeightKg(s)) * 10) / 10, goal: 'maintain', targetWeight: null };
    const start = dateOffset(currDate, 1);
    if ((s.foodEntries || []).some(e => e.date >= start)) throw apiError('FUTURE_FOOD_ENTRIES_CONFLICT', 'Food logs already exist on or after the effective adjustment date.', { status: 400 });
    s.history.push({ kind: 'goal_maintenance', at: isoNow(), profile: s.profile, planId: before.id });
    s.profile = profile;
    const plan = generateWeeklyPlanWithRoutine(s, profile, s.preferences, start, crypto.randomUUID(), null);
    const currentDay = before.days.find(d => d.date === currDate);
    if (currentDay) {
      plan.days.pop();
      plan.days.unshift(structuredClone(currentDay));
      plan.start_date = currentDay.date;
    }
    plan.created_at = isoNow();
    plan.parent_id = before.id;
    plan.effective_from = start;
    plan.changeReason = a.reason;
    plan.warnings = plan.days.flatMap(d => {
      const messages = assessDay(d.summary, d.targets || plan.targets, { userModified: Boolean(d.userModified), diet: s.preferences?.diet, conditions: d.targets?.medical_conditions || profile?.diseases });
      return messages.length ? [{ date: d.date, messages }] : [];
    });
    const maintCalReasons = [a.reasonCode || 'GOAL_WEIGHT_REACHED_MAINTENANCE', ...(s.workoutPlan ? ['GOAL_TRANSITION_WORKOUT_REFRESH_AVAILABLE'] : []), ...(plan.targets?.noteCodes || []), ...buildHydrationCalibrationReasons(dailyWaterTarget(s, currDate), s.preferences?.diet || 'balanced')];
    const maintCalMeta = buildCalibrationMetadata({
      calibrationReasons: maintCalReasons,
      adjustedCalories: plan.targets?.energy ?? null,
      previousCalories: before.targets?.energy ?? null,
      adjustedMacros: plan.targets ? { protein: plan.targets.protein, carbs: plan.targets.carbs, fat: plan.targets.fat } : null,
      injuries: s.onboarding?.serviceTrack === 'nutrition_only' ? [] : (s.onboarding?.workoutPrefs?.injuries || []),
      seniorMode: Boolean(profile?.seniorMode),
      maternalStatus: profile?.maternalStatus || 'none',
      dietType: s.preferences?.diet || 'balanced',
      diseases: profile?.diseases || [],
      excludedGroups: s.preferences?.excludedGroups || []
    });
    const maintTrack = s.onboarding?.serviceTrack || 'nutrition_and_workouts';
    const maintTrainDays = maintTrack === 'nutrition_only' ? (profile?.externalTrainingDays?.length || 0) : (s.workoutPlan?.days?.length || profile?.workoutDays?.length || 0);
    const { restDayWaterTarget: mRestWater, workoutDayWaterTarget: mWorkoutWater } = resolveRestAndWorkoutWaterTargets(s, currDate);
    const maintHighlights = buildSpecialistHighlights({
      maternalStatus: profile?.maternalStatus || 'none',
      seniorMode: Boolean(profile?.seniorMode),
      diseases: profile?.diseases || [],
      allergies: s.preferences?.allergies || [],
      excludedGroups: s.preferences?.excludedGroups || [],
      injuries: maintTrack === 'nutrition_only' ? [] : (s.onboarding?.workoutPrefs?.injuries || []),
      protectedJoints: maintCalMeta.protectedJoints,
      goal: 'maintain',
      goalPace: profile?.goalPace || 'moderate',
      recomposition: false,
      serviceTrack: maintTrack,
      workoutDaysCount: maintTrainDays,
      region: s.preferences?.region || profile?.region || 'egypt',
      restDayWaterTarget: mRestWater,
      workoutDayWaterTarget: mWorkoutWater,
      warningCodes: plan.targets?.noteCodes || []
    });
    plan.calibrationMetadata = maintCalMeta;
    plan.specialistHighlights = maintHighlights;
    s.lastCalibrationMetadata = maintCalMeta;
    s.lastSpecialistHighlights = maintHighlights;
    migratePlanGroceryChecks(s, before.id, plan.id, plan.created_at);
    s.plans.push(plan);
    s.active_plan_id = plan.id;
    s.nutritionContextStartedOn = start;
    s.lastCalorieChange = clockNow();
    s.nutritionAdjustment = { energy: plan.targets.energy, protein: plan.targets.protein, effectiveFrom: start, reason: a.reason };
  } else if (a.kind === 'weekly_volume') {
    if (s.workoutPlan.id !== a.planId) throw apiError('ADAPTATION_WORKOUT_PLAN_CHANGED', 'Active workout plan changed since this proposal was generated; run review again.', { status: 409 });
    const before = s.workoutPlan, next = structuredClone(before);
    next.id = crypto.randomUUID();
    next.parent_id = before.id;
    next.version++;
    const exercise = next.days.find(d => d.dayIndex === a.dayIndex)?.exercises.find(e => e.id === a.exerciseId);
    if (!exercise) throw apiError('EXERCISE_NOT_IN_DAY', 'Exercise is not scheduled in the specified workout day.', { status: 404 });
    exercise.sets += a.extraSets;
    next.weeklySets = weeklySetTotals(next.days);
    next.weeklyVolumeBreakdown = computeWeeklyVolumeBreakdown(next.days);
    s.history.push({ kind: 'weekly_volume', at: isoNow(), previousId: before.id, nextId: next.id, reason: a.reason });
    const targetDay = next.days.find(d => d.dayIndex === a.dayIndex);
    targetDay.estimatedMinutes = estimatedSessionMinutes(targetDay);
    forkWorkout(s, next);
    s.lastVolumeChange = clockNow();
    const currPlan = activePlan(s);
    s.lastCalibrationMetadata = buildCalibrationMetadata({
      calibrationReasons: ['WEEKLY_VOLUME_INCREASE_PROPOSED'],
      adjustedCalories: currPlan?.targets?.energy ?? null,
      previousCalories: currPlan?.targets?.energy ?? null,
      adjustedMacros: currPlan?.targets ? { protein: currPlan.targets.protein, carbs: currPlan.targets.carbs, fat: currPlan.targets.fat } : null,
      injuries: s.onboarding?.serviceTrack === 'nutrition_only' ? [] : (s.onboarding?.workoutPrefs?.injuries || []),
      seniorMode: Boolean(s.profile?.seniorMode),
      maternalStatus: s.profile?.maternalStatus || 'none',
      dietType: s.preferences?.diet || 'balanced',
      diseases: s.profile?.diseases || [],
      excludedGroups: s.preferences?.excludedGroups || []
    });
  } else if (a.kind === 'schedule') {
    if (a.fromDate < currDate || a.toDate < currDate) throw apiError('ADAPTATION_SCHEDULE_DATE_PASSED', 'Proposed reschedule date has already passed.', { status: 400 });
    s.scheduleOverrides ||= [];
    s.scheduleOverrides = s.scheduleOverrides.filter(x => !(x.dayIndex === a.dayIndex && x.fromDate === a.fromDate));
    s.scheduleOverrides.push({ dayIndex: a.dayIndex, fromDate: a.fromDate, toDate: a.toDate, planId: s.workoutPlan.id });
    syncNutritionPlanWithWorkoutSchedule(s, currDate, 'Workout session rescheduled');
  }
  a.status = 'accepted';
  a.acceptedAt = isoNow();
  return s;
}

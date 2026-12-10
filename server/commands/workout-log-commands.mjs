import { usesKg } from '../../exercise-load.mjs';
import { clockNow, isoNow } from '../clock.mjs';
import {
  catalog,
  workoutSafetyIssues,
  exerciseSafetyConflictDetails,
  exerciseAlternatives,
  primaryRegions,
  muscleRegions,
  weeklySetTotals,
  computeWeeklyVolumeBreakdown,
  compactWorkoutExercise,
  scheduledSessions,
  estimatedSessionMinutes,
  resolveCompoundingClinicalConstraints
} from '../workouts.mjs';
import { accountRecovery, progression, computeIntraSessionAutoReg } from '../recovery.mjs';
import { activePlan, migratePlanGroceryChecks } from '../food.mjs';
import { forkWorkout, expectedExercises, sessionCompletion, reconcileSessions } from '../training-state.mjs';
import { apiError } from '../../coaching-error.mjs';
import {
  dateOffset,
  validDate,
  number,
  integer,
  boolean,
  plainRecord,
  resolveClientId,
  hasActiveParqRedFlag,
  needsHealthConfirmation,
  needsScheduleConfirmation,
  canonicalInjuries,
  effectiveProfileWithLiveAge,
  evaluateClinicalSafetyGate,
  buildCalibrationMetadata,
  buildSpecialistHighlights,
  resolveEffectiveWeightKg
} from '../../coaching-shared.mjs';
import { dateForLog, discardPending } from '../account-state.mjs';
import { dailyWaterTarget, resolveRestAndWorkoutWaterTargets, syncWaterLogTargetForDate, buildHydrationCalibrationReasons } from '../hydration-targets.mjs';
import { syncNutritionPlanWithWorkoutSchedule, generateWeeklyPlanWithRoutine } from '../plan-lifecycle.mjs';

const SET_TYPES = new Set(['normal', 'warmup', 'dropset', 'failure']);
const VALID_SET_UNITS = new Set(['kg', 'lb', 'pin']);

export function handleWorkoutLogCommand(s, p, tz, currDate) {
  let date = dateForLog(p.date || currDate, s);
  let isMidnightAnchored = false;
  if (p.sessionStartLocalDate != null && String(p.sessionStartLocalDate).trim() !== '') {
    const startDate = dateForLog(String(p.sessionStartLocalDate).trim(), s);
    if (startDate < dateOffset(currDate, -1) || startDate > currDate) {
      throw apiError('INVALID_DATE', 'sessionStartLocalDate must be today or yesterday in YYYY-MM-DD format.', { status: 400, params: { field: 'sessionStartLocalDate' } });
    }
    date = startDate;
    isMidnightAnchored = startDate === dateOffset(currDate, -1);
  }
  const override = s.todayWorkoutOverrides?.[date] || null;
  const dayIndex = integer(p.dayIndex ?? override?.dayIndex, 0, 6, 'dayIndex');
  const plannedDay = s.workoutPlan?.days.find(d => d.dayIndex === dayIndex) || null;
  const overrideExercise = override && Array.isArray(override.exercises) ? override.exercises.find(x => x.id === p.exerciseId) : null;
  const isOverrideLog = Boolean(overrideExercise && (!plannedDay || !plannedDay.exercises.some(x => x.id === p.exerciseId) || override.dayIndex === dayIndex));
  const day = isOverrideLog ? { dayIndex: override.dayIndex ?? dayIndex, exercises: override.exercises, estimatedMinutes: override.estimatedMinutes || override.durationMin || 30, duration: override.durationMin || 30 } : plannedDay;
  const exercise = isOverrideLog ? overrideExercise : plannedDay?.exercises.find(x => x.id === p.exerciseId);
  if (!exercise) throw apiError('EXERCISE_NOT_IN_DAY', 'Exercise is not scheduled in the specified workout day.', { status: 400 });
  if (!Array.isArray(p.sets) || p.sets.length < 1 || p.sets.length > 15) throw apiError('WORKOUT_SETS_REQUIRED', 'sets array must contain between 1 and 15 performed sets.', { status: 400 });
  const entryMode = p.entryMode == null ? 'pro' : (['simple', 'pro'].includes(p.entryMode) ? p.entryMode : (() => { throw apiError('INVALID_WORKOUT_UI_MODE', 'entryMode must be simple or pro.', { status: 400 }); })());
  const supersetGroupId = p.supersetGroupId != null ? String(p.supersetGroupId).slice(0, 64) : null;
  const loadedBodyweight = exercise.supportsAddedWeight === true && (p.weightedBodyweight === true || p.sets.some(x => x.addedKg != null));
  const acceptsKg = usesKg(exercise) || loadedBodyweight;
  const sets = p.sets.map(x => {
    const setType = x.setType == null ? 'normal' : (SET_TYPES.has(x.setType) ? x.setType : 'normal');
    const rawKg = loadedBodyweight && !usesKg(exercise) ? (x.addedKg ?? x.kg) : x.kg;
    let displayUnit = null;
    if (x.displayUnit != null) {
      const rawUnit = String(x.displayUnit).trim().toLowerCase();
      if (!VALID_SET_UNITS.has(rawUnit)) throw apiError('VALIDATION_ERROR', 'displayUnit must be kg, lb, or pin.', { status: 400 });
      displayUnit = rawUnit;
    }
    const pinNumber = x.pinNumber != null && x.pinNumber !== '' ? integer(x.pinNumber, 1, 40, 'pinNumber') : null;
    const tareWeightKg = x.tareWeightKg != null && x.tareWeightKg !== '' ? number(x.tareWeightKg, 0, 100, 'tareWeightKg') : null;
    let pulleyRatio = null;
    if (x.pulleyRatio != null && x.pulleyRatio !== '') {
      const pr = Number(x.pulleyRatio);
      if (![1, 2].includes(pr)) throw apiError('VALIDATION_ERROR', 'pulleyRatio must be 1 or 2.', { status: 400 });
      pulleyRatio = pr;
    }
    return {
      kg: acceptsKg ? (rawKg == null ? 0 : number(rawKg, 0, 500, 'kg')) : 0,
      reps: number(x.reps, 1, 100, 'reps'),
      rir: x.rir == null ? null : number(x.rir, 0, 10, 'rir'),
      pain: boolean(x.pain, 'pain', false),
      ...(setType !== 'normal' ? { setType } : {}),
      ...(displayUnit ? { displayUnit } : {}),
      ...(pinNumber != null ? { pinNumber } : {}),
      ...(tareWeightKg != null ? { tareWeightKg } : {}),
      ...(pulleyRatio != null ? { pulleyRatio } : {})
    };
  });
  if (sets.some(x => !Number.isInteger(x.reps))) throw apiError('WORKOUT_REPS_MUST_BE_INTEGER', 'Performed set reps must be whole integers.', { status: 400 });
  const workoutClinical = resolveCompoundingClinicalConstraints(effectiveProfileWithLiveAge(s.profile, date), s.workoutEquipmentPrefs || {});
  if (workoutClinical.blockFailureSetType && sets.some(x => x.setType === 'failure')) {
    throw apiError('FAILURE_SET_CLINICALLY_BLOCKED', 'Training to muscular failure is disabled for your clinical safety profile; keep 2 to 3 reps in reserve.', { status: 422 });
  }
  const logPlanId = isOverrideLog ? (s.workoutPlan?.id || `override:${override.id}`) : s.workoutPlan.id;
  const logProgKey = isOverrideLog ? (exercise.progressionKey || `ovr:${override.id}:${exercise.id}`) : exercise.progressionKey;
  const existing = s.workoutLogs.find(l => !l.adHoc && l.date === date && l.exerciseId === exercise.id && l.dayIndex === (day?.dayIndex ?? null) && l.planId === logPlanId);
  const requestedId = resolveClientId(p.clientId ?? p.id, p.clientId !== undefined ? 'clientId' : 'id');
  const wNotes = p.notes != null ? String(p.notes).trim().slice(0, 300) || null : null;
  const reorderedAfterFatigue = p.reorderedAfterFatigue === true || Boolean((s.todaySessionReorders?.[date]?.delayedExerciseIds || []).includes(exercise.id));
  const entry = {
    id: existing?.id || requestedId || crypto.randomUUID(),
    at: isoNow(),
    date,
    exerciseId: exercise.id,
    dayIndex: day?.dayIndex ?? null,
    planId: logPlanId,
    ...(isOverrideLog ? { overrideId: override.id } : {}),
    loadMode: exercise.loadMode,
    progressionKey: logProgKey,
    laterality: exercise.laterality,
    bothSides: boolean(p.bothSides, 'bothSides', false),
    entryMode,
    ...(reorderedAfterFatigue ? { reorderedAfterFatigue: true } : {}),
    ...(supersetGroupId ? { supersetGroupId } : {}),
    ...(wNotes ? { notes: wNotes } : {}),
    sets,
    increment: !acceptsKg || p.increment == null || p.increment === '' ? null : number(p.increment, 0.1, 20, 'increment')
  };
  if (existing) s.workoutLogs = s.workoutLogs.filter(l => l.id !== existing.id);
  s.workoutLogs.push(entry);
  if (!sets.some(set => set.pain === true)) {
    const autoReg = computeIntraSessionAutoReg(exercise, sets, { unitSystem: s.profile?.unitSystem || 'metric' });
    if (autoReg) s._lastWorkoutAutoReg = autoReg;
  }
  if (p.autoSession === true) {
    const autoSess = {
      id: crypto.randomUUID(),
      date,
      dayIndex: day.dayIndex,
      planId: logPlanId,
      programId: s.workoutPlan?.programId || logPlanId,
      ...(isOverrideLog ? { overrideId: override.id } : {}),
      status: 'completed',
      expectedExercises: expectedExercises(s, day, date)
    };
    Object.assign(autoSess, sessionCompletion(s, autoSess));
    autoSess.status = autoSess.completionRatio >= 0.8 ? 'completed' : 'partial';
    autoSess.estimatedDuration = day.estimatedMinutes || day.duration || 45;
    autoSess.duration = null;
    autoSess.rpe = null;
    autoSess.metricsSource = 'automatic_coverage';
    s.sessions = s.sessions.filter(x => !(x.date === date && x.dayIndex === day.dayIndex && x.planId === logPlanId));
    s.sessions.push(autoSess);
  }
  reconcileSessions(s);
  syncWaterLogTargetForDate(s, date);
  if (sets.some(set => set.pain === true)) {
    const affectedRegions = muscleRegions(exercise);
    const affectedSet = new Set(affectedRegions);
    for (const d of s.workoutPlan?.days || []) {
      for (const ex of d.exercises || []) {
        if (muscleRegions(ex).some(r => affectedSet.has(r))) {
          delete ex.suggestedKg;
          delete ex.suggestedRepMin;
          delete ex.suggestedRepMax;
          delete ex.progressionReason;
          delete ex.progressionReasonCode;
          delete ex.suggestionAt;
        }
      }
    }
    for (const a of s.adaptations || []) {
      if (a.status === 'pending' && a.kind === 'weekly_volume') {
        a.status = 'superseded';
        a.supersededAt = isoNow();
      }
    }
    const safeAlternatives = (!isOverrideLog && plannedDay)
      ? (() => {
          try {
            return exerciseAlternatives(s, dayIndex, exercise.id).slice(0, 3).map(a => ({ exerciseId: a.id, name: a.name, pattern: a.pattern, matchScore: a.matchScore, swapReasonCode: a.swapReasonCode }));
          } catch {
            return [];
          }
        })()
      : [];
    const remainingAffectedExerciseIds = (day?.exercises || []).filter(ex => ex.id !== exercise.id && muscleRegions(ex).some(r => affectedSet.has(r))).map(ex => ex.id);
    s._lastPainResponse = { painHoldTriggered: true, affectedRegions, safeAlternatives, remainingAffectedExerciseIds };
  }
  if (isOverrideLog) return s;
  if (workoutSafetyIssues(s).length) {
    delete exercise.suggestedKg;
    delete exercise.suggestedRepMin;
    delete exercise.suggestedRepMax;
    delete exercise.progressionReason;
    delete exercise.progressionReasonCode;
    delete exercise.suggestionAt;
    return s;
  }
  const ready = accountRecovery(s, clockNow(), tz);
  const localBlocked = muscleRegions(exercise).some(r => ['caution', 'hold'].includes(ready.muscles[r]?.status));
  const next = progression({ ...exercise, planId: s.workoutPlan.id }, s.workoutLogs, {
    ...ready,
    progressionAllowed: ready.progressionAllowed && !needsHealthConfirmation(s) && !needsScheduleConfirmation(s) && !localBlocked && (date === currDate || isMidnightAnchored)
  }, { now: clockNow(), tz, unitSystem: s.profile?.unitSystem || 'metric', equipmentPrefs: { ...(s.workoutEquipmentPrefs || {}), ...(s.exerciseEquipmentPrefs?.[exercise.id] || {}) } });
  delete exercise.suggestedKg;
  delete exercise.suggestedRepMin;
  delete exercise.suggestedRepMax;
  delete exercise.progressionReason;
  delete exercise.progressionReasonCode;
  delete exercise.suggestionAt;
  if (next.action === 'increase') {
    exercise.suggestedKg = next.kg;
    exercise.suggestedDisplayLoad = next.suggestedDisplayLoad;
    exercise.suggestedUnit = next.suggestedUnit;
    exercise.suggestedRepMin = next.nextTargetReps ?? exercise.repMin;
    exercise.progressionReason = next.reason;
    exercise.progressionReasonCode = next.reasonCode;
    exercise.suggestionAt = isoNow();
  } else if (next.action === 'extend_reps') {
    exercise.suggestedRepMax = next.nextRepMax;
    exercise.progressionReason = next.reason;
    exercise.progressionReasonCode = next.reasonCode;
    exercise.suggestionAt = isoNow();
  }
  return s;
}

export function handleAdHocExerciseCommand(s, p, tz, currDate) {
  const ex = catalog.exercises.find(e => e.id === p.exerciseId);
  if (!ex || !Array.isArray(p.sets) || p.sets.length < 1 || p.sets.length > 15) {
    throw apiError('AD_HOC_EXERCISE_INVALID', 'Ad-hoc exercise payload requires a valid catalog exerciseId and 1 to 15 performed sets.', { status: 400 });
  }
  const date = dateForLog(p.date || currDate, s);
  const liveProfile = effectiveProfileWithLiveAge(s.profile, date);
  const injuries = canonicalInjuries(s.onboarding?.workoutPrefs?.injuries || []);
  const ready = accountRecovery(s, clockNow(), tz);
  if (ready.status === 'stop' || hasActiveParqRedFlag(s)) throw apiError('RED_FLAG_STOP_ACTIVE', 'Workout logging is paused while a medical red-flag stop or PAR-Q clearance hold is active.', { status: 403 });
  if (needsHealthConfirmation(s)) throw apiError('HEALTH_CONFIRMATION_REQUIRED', 'Confirm health readiness clearance before logging workout exercises.', { status: 400 });
  if (injuries.length >= 4) throw apiError('MULTI_INJURY_REQUIRES_REVIEW', 'Four or more concurrent injuries require specialist review before workout logging.', { status: 422, params: { injuryCount: injuries.length, injuries: injuries.join(',') } });
  const safety = exerciseSafetyConflictDetails(ex, injuries, liveProfile);
  if (!safety.safe) {
    if (safety.blocked) {
      throw apiError('WORKOUT_CUSTOM_MATERNAL_BLOCKED', `Exercise ${ex.name} is contraindicated during pregnancy and cannot be logged.`, { status: 422, params: { count: 1, exerciseIds: ex.id } });
    }
    if (p.overrideInjuryWarning !== true) {
      const reasonText = safety.reasons.join(', ') || 'profile_safety_filter';
      throw apiError('AD_HOC_INJURY_WARNING', `This exercise conflicts with your declared safety constraints (${reasonText}); pass overrideInjuryWarning: true to log it anyway.`, { status: 409, params: { injuries: reasonText } });
    }
  }
  const dayIndex = p.dayIndex == null ? new Date(date + 'T12:00:00Z').getUTCDay() : integer(p.dayIndex, 0, 6, 'dayIndex');
  const acceptsKg = usesKg(ex) || ex.supportsAddedWeight === true;
  const sets = p.sets.map(x => ({
    kg: acceptsKg ? (x.kg == null ? (x.addedKg == null ? 0 : number(x.addedKg, 0, 500, 'kg')) : number(x.kg, 0, 500, 'kg')) : 0,
    reps: integer(x.reps, 1, 100, 'reps'),
    rir: x.rir == null ? null : number(x.rir, 0, 10, 'rir'),
    pain: boolean(x.pain, 'pain', false),
    ...(x.setType && SET_TYPES.has(x.setType) && x.setType !== 'normal' ? { setType: x.setType } : {})
  }));
  const adHocClinical = resolveCompoundingClinicalConstraints(liveProfile, s.workoutEquipmentPrefs || {});
  if (adHocClinical.blockFailureSetType && sets.some(x => x.setType === 'failure')) {
    throw apiError('FAILURE_SET_CLINICALLY_BLOCKED', 'Training to muscular failure is disabled for your clinical safety profile; keep 2 to 3 reps in reserve.', { status: 422 });
  }
  const requestedId = resolveClientId(p.clientId ?? p.id, p.clientId !== undefined ? 'clientId' : 'id');
  if (requestedId && (s.workoutLogs || []).some(l => l.id === requestedId)) {
    throw apiError('DUPLICATE_CLIENT_ID', 'An entry with the provided clientId already exists.', { status: 409, params: { clientId: requestedId } });
  }
  const adNotes = p.notes != null ? String(p.notes).trim().slice(0, 300) || null : null;
  const entry = {
    id: requestedId || crypto.randomUUID(),
    at: isoNow(),
    date,
    exerciseId: ex.id,
    dayIndex,
    planId: s.workoutPlan?.id || 'ad_hoc',
    adHoc: true,
    loadMode: ex.loadMode,
    laterality: ex.laterality,
    bothSides: boolean(p.bothSides, 'bothSides', false),
    entryMode: p.entryMode === 'simple' ? 'simple' : 'pro',
    ...(p.supersetGroupId ? { supersetGroupId: String(p.supersetGroupId).slice(0, 64) } : {}),
    ...(adNotes ? { notes: adNotes } : {}),
    sets
  };
  s.workoutLogs.push(entry);
  if (sets.some(set => set.pain === true)) {
    const affectedRegions = muscleRegions(ex);
    const affectedSet = new Set(affectedRegions);
    for (const d of s.workoutPlan?.days || []) {
      for (const plannedEx of d.exercises || []) {
        if (muscleRegions(plannedEx).some(r => affectedSet.has(r))) {
          delete plannedEx.suggestedKg;
          delete plannedEx.suggestedRepMin;
          delete plannedEx.progressionReason;
          delete plannedEx.suggestionAt;
        }
      }
    }
    for (const a of s.adaptations || []) {
      if (a.status === 'pending' && a.kind === 'weekly_volume') {
        a.status = 'superseded';
        a.supersededAt = isoNow();
      }
    }
    s._lastPainResponse = { painHoldTriggered: true, affectedRegions, safeAlternatives: [], remainingAffectedExerciseIds: [] };
  }
  return s;
}

export function handleSessionCommand(s, p, currDate) {
  let date = dateForLog(p.date || currDate, s);
  if (p.sessionStartLocalDate != null && String(p.sessionStartLocalDate).trim() !== '') {
    const startDate = dateForLog(String(p.sessionStartLocalDate).trim(), s);
    if (startDate < dateOffset(currDate, -1) || startDate > currDate) {
      throw apiError('INVALID_DATE', 'sessionStartLocalDate must be today or yesterday in YYYY-MM-DD format.', { status: 400, params: { field: 'sessionStartLocalDate' } });
    }
    date = startDate;
  }
  const override = s.todayWorkoutOverrides?.[date] || null;
  const dayIndex = integer(p.dayIndex ?? override?.dayIndex, 0, 6, 'dayIndex');
  const plannedDay = s.workoutPlan?.days.find(d => d.dayIndex === dayIndex) || null;
  const isOverrideDay = Boolean(override && Array.isArray(override.exercises) && override.exercises.length && (override.dayIndex === dayIndex || !plannedDay));
  const day = isOverrideDay ? { dayIndex: override.dayIndex ?? dayIndex, exercises: override.exercises, estimatedMinutes: override.estimatedMinutes || override.durationMin || 30, duration: override.durationMin || 30 } : plannedDay;
  if (!day || !['completed', 'partial', 'missed'].includes(p.status)) {
    throw apiError('INVALID_WORKOUT_SESSION', 'Workout session day or status (completed, partial, missed) is invalid.', { status: 400 });
  }
  const sessPlanId = s.workoutPlan?.id || (isOverrideDay ? `override:${override.id}` : null);
  if (p.status !== 'missed' && (s.sessions || []).some(x => x.date === date && x.dayIndex !== dayIndex && x.status !== 'missed')) {
    throw apiError('DUPLICATE_DAY_SESSION', 'Another distinct workout day session is already logged on this date.', { status: 409, params: { date, dayIndex } });
  }
  const existingSession = (s.sessions || []).find(x => x.date === date && x.dayIndex === dayIndex && x.planId === sessPlanId);
  const requestedId = resolveClientId(p.clientId ?? p.id, p.clientId !== undefined ? 'clientId' : 'id');
  const sNotes = p.notes != null ? String(p.notes).trim().slice(0, 300) || null : null;
  const session = {
    id: existingSession?.id || requestedId || crypto.randomUUID(),
    date,
    dayIndex,
    planId: sessPlanId,
    programId: s.workoutPlan?.programId || sessPlanId,
    ...(isOverrideDay ? { overrideId: override.id } : {}),
    status: p.status,
    expectedExercises: expectedExercises(s, day, date),
    ...(sNotes ? { notes: sNotes } : {})
  };
  Object.assign(session, sessionCompletion(s, session));
  if (p.status !== 'missed' && !session.actualSets) throw apiError('SESSION_REQUIRES_ACTUAL_SETS', 'Log at least one exercise set before marking a session completed or partial.', { status: 400 });
  if (session.actualSets && session.completionRatio < 0.8) session.status = 'partial';
  if (session.actualSets) {
    session.duration = p.duration == null || p.duration === '' ? null : number(p.duration, 1, 240, 'duration');
    session.rpe = p.rpe == null || p.rpe === '' ? null : number(p.rpe, 0, 10, 'rpe');
    session.metricsSource = 'user_report';
  } else {
    session.duration = null;
    session.rpe = null;
  }
  s.sessions = s.sessions.filter(x => !(x.date === date && x.dayIndex === dayIndex && x.planId === sessPlanId));
  s.sessions.push(session);
  syncWaterLogTargetForDate(s, date);
  return s;
}

export function handleComebackRestartCommand(s, p, currDate) {
  if (p.feverFree48h === false) {
    s.sessionAdjustment = {
      planId: s.workoutPlan?.id || null,
      source: 'comeback',
      tier: 'illness_fever_hold',
      setFactor: 0,
      multiDay: true,
      startsOn: currDate,
      expiresAt: new Date(clockNow() + 48 * 3600000).toISOString(),
      reason: 'Active fever requires at least 48 fever-free hours of full rest before resuming workouts.'
    };
    s.streakFreezes ||= [];
    if (!s.streakFreezes.some(x => (typeof x === 'string' ? x : x?.date) === currDate)) {
      s.streakFreezes.push(currDate);
    }
    s._lastComebackProtocol = {
      status: 'rest_required',
      reasonCode: 'COMEBACK_FEVER_REST_REQUIRED',
      actionCode: 'COMEBACK_FEVER_REST_REQUIRED',
      tier: 'illness_fever_hold',
      mode: 'fever_hold',
      applyDeload: false,
      deloadDurationDays: 2,
      feverRestRequired: true,
      setFactor: 0,
      loadFactor: 0,
      streakProtected: true,
      resumeAfterHours: 48
    };
    s.history.push({ kind: 'comeback_restart', at: isoNow(), tier: 'illness_fever_hold', feverFree48h: false, ...(p.reason != null ? { reason: String(p.reason).trim().slice(0, 200) } : {}) });
    return s;
  }
  const modeToTier = p.mode === '7d_ramp' ? 'detrained_14d_plus' : p.mode === '24h_deload' ? 'medium_7_13d' : null;
  const tier = p.tier || modeToTier || 'medium_7_13d';
  if (!['short_3_6d', 'medium_7_13d', 'detrained_14d_plus', 'detrained_28d_plus'].includes(tier)) {
    throw apiError('INVALID_COMEBACK_REQUEST', 'tier must be short_3_6d, medium_7_13d, detrained_14d_plus, or detrained_28d_plus.', { status: 400 });
  }
  const weightInput = p.updatedWeightKg ?? p.weightKg ?? p.currentWeightKg;
  if (weightInput != null) {
    const kg = number(weightInput, 35, 250, 'weightKg');
    if (s.profile?.height && s.profile.goal === 'lose' && (kg / ((Number(s.profile.height) / 100) ** 2)) < 18.5) {
      throw apiError('UNDERWEIGHT_DEFICIT_BLOCKED', 'Updated weight yields BMI below 18.5; switch goal to maintain before renewing a fat-loss plan.', { status: 409 });
    }
    s.profile.weight = kg;
    s.weights = s.weights.filter(x => x.date !== currDate);
    s.weights.push({ date: currDate, kg, source: 'manual', at: isoNow() });
  }
  const activeDeload = p.activeDeload === true;
  const shouldDeload = activeDeload || (p.applyDeload !== undefined ? p.applyDeload !== false : p.acceptDeload !== false);
  const setFactor = activeDeload ? 0.6 : tier === 'short_3_6d' ? 0.9 : tier === 'detrained_28d_plus' ? 0.5 : tier === 'detrained_14d_plus' ? 0.65 : 0.8;
  const loadFactor = tier === 'detrained_28d_plus' ? 0.75 : tier === 'detrained_14d_plus' ? 0.85 : tier === 'medium_7_13d' ? 0.95 : 1.0;
  const defaultDays = activeDeload ? 7 : tier === 'short_3_6d' ? 3 : tier === 'detrained_28d_plus' ? 14 : tier === 'detrained_14d_plus' ? 7 : (p.mode === '24h_deload' ? 1 : 5);
  const daysWindow = p.deloadDurationDays != null ? integer(p.deloadDurationDays, 1, 14, 'deloadDurationDays') : defaultDays;
  const rampApplied = Boolean(shouldDeload && s.workoutPlan);
  if (rampApplied) {
    s.sessionAdjustment = {
      planId: s.workoutPlan.id,
      source: 'comeback',
      tier,
      setFactor,
      loadFactor,
      multiDay: daysWindow > 1,
      startsOn: currDate,
      expiresAt: new Date(clockNow() + daysWindow * 86400000).toISOString(),
      reason: `Gentle comeback ramp-in is active (${setFactor}x working sets${loadFactor < 1 ? `, ${Math.round(loadFactor * 100)}% load` : ''}) to rebuild momentum safely.`
    };
  }
  const isAntiRhabdo = tier === 'detrained_14d_plus' || tier === 'detrained_28d_plus';
  s._lastComebackProtocol = {
    status: rampApplied ? 'ramp_active' : 'resumed',
    actionCode: rampApplied ? (isAntiRhabdo ? 'ANTI_RHABDO_RAMP' : 'COMEBACK_RAMP_IN') : 'PRE_SESSION_CLEAR',
    tier,
    mode: p.mode || (daysWindow >= 14 ? '14d_ramp' : daysWindow >= 7 ? '7d_ramp' : '24h_deload'),
    applyDeload: rampApplied,
    deloadDurationDays: rampApplied ? daysWindow : 0,
    feverRestRequired: false,
    activeDeload,
    setFactor: rampApplied ? setFactor : 1,
    loadFactor: rampApplied ? loadFactor : 1,
    daysWindow: rampApplied ? daysWindow : 0,
    multiDay: rampApplied && daysWindow > 1
  };
  s.history.push({ kind: 'comeback_restart', at: isoNow(), tier, ...(p.reason != null ? { reason: String(p.reason).trim().slice(0, 200) } : {}) });
  const shouldRenew = p.renewMealPlan === true || p.renewPlan === true;
  if (shouldRenew && activePlan(s)) {
    const current = activePlan(s);
    if (s.profile?.birthDate) s.profile = effectiveProfileWithLiveAge(s.profile, currDate);
    const cbProfile = { ...s.profile, weight: resolveEffectiveWeightKg(s) };
    const gate = evaluateClinicalSafetyGate({
      age: cbProfile.age,
      sex: cbProfile.sex,
      weight: cbProfile.weight,
      height: cbProfile.height,
      goal: cbProfile.goal,
      serviceTrack: s.onboarding?.serviceTrack || 'nutrition_and_workouts',
      diseases: cbProfile.diseases || [],
      injuries: canonicalInjuries(s.onboarding?.workoutPrefs?.injuries || []),
      maternalStatus: cbProfile.maternalStatus || 'none',
      parqRedFlag: s.onboarding?.workoutPrefs?.parqRedFlag ?? null,
      healthConfirmed: s.onboarding?.workoutPrefs?.healthConfirmed === true,
      dietType: s.preferences?.diet || 'balanced',
      excludedGroups: s.preferences?.excludedGroups || []
    });
    if (gate.reasons.length) {
      throw apiError(gate.reasons[0].code || 'CLINICAL_REVIEW_REQUIRED', gate.reasons[0].message, { status: 422 });
    }
    const next = generateWeeklyPlanWithRoutine(s, cbProfile, s.preferences, currDate, crypto.randomUUID(), null);
    next.created_at = isoNow();
    next.parent_id = current.id;
    next.effective_from = currDate;
    next.changeReason = 'Comeback plan renewal with updated profile weight';
    migratePlanGroceryChecks(s, current.id, next.id, next.created_at);
    const cbWater = dailyWaterTarget(s, currDate);
    const cbCalMeta = buildCalibrationMetadata({
      calibrationReasons: ['COMEBACK_RAMP_IN', ...(shouldDeload ? ['COMEBACK_DELOAD_ACTIVE'] : []), ...(next.targets?.noteCodes || []), ...buildHydrationCalibrationReasons(cbWater, s.preferences?.diet || 'balanced')],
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
    const cbTrack = s.onboarding?.serviceTrack || 'nutrition_and_workouts';
    const cbTrainDays = cbTrack === 'nutrition_only' ? (s.profile?.externalTrainingDays?.length || 0) : (s.workoutPlan?.days?.length || s.profile?.workoutDays?.length || 0);
    const { restDayWaterTarget: cbRestWater, workoutDayWaterTarget: cbWorkoutWater } = resolveRestAndWorkoutWaterTargets(s, currDate);
    const cbHighlights = buildSpecialistHighlights({
      maternalStatus: s.profile?.maternalStatus || 'none',
      seniorMode: Boolean(s.profile?.seniorMode),
      diseases: s.profile?.diseases || [],
      allergies: s.preferences?.allergies || [],
      excludedGroups: s.preferences?.excludedGroups || [],
      injuries: cbTrack === 'nutrition_only' ? [] : (s.onboarding?.workoutPrefs?.injuries || []),
      protectedJoints: cbCalMeta.protectedJoints,
      goal: s.profile?.goal || 'maintain',
      goalPace: s.profile?.goalPace || 'moderate',
      recomposition: Boolean(s.profile?.recomposition),
      serviceTrack: cbTrack,
      workoutDaysCount: cbTrainDays,
      region: s.preferences?.region || s.profile?.region || 'egypt',
      restDayWaterTarget: cbRestWater,
      workoutDayWaterTarget: cbWorkoutWater,
      warningCodes: next.targets?.noteCodes || []
    });
    next.calibrationMetadata = cbCalMeta;
    next.specialistHighlights = cbHighlights;
    s.lastCalibrationMetadata = cbCalMeta;
    s.lastSpecialistHighlights = cbHighlights;
    s.plans.push(next);
    s.active_plan_id = next.id;
    s.nutritionContextStartedOn = currDate;
  }
  return s;
}

export function handleReplaceExerciseCommand(s, p) {
  if (hasActiveParqRedFlag(s)) {
    throw apiError('PARQ_CLEARANCE_REQUIRED', 'Physician clearance is required before workout modifications after a positive PAR-Q screening response.', { status: 422 });
  }
  const alternatives = exerciseAlternatives(s, p.dayIndex, p.exerciseId);
  const choice = alternatives.find(e => e.id === p.alternativeId);
  if (!choice) throw apiError('EXERCISE_ALTERNATIVE_INVALID', 'Alternative exercise is incompatible with movement pattern, injuries, or equipment.', { status: 400 });
  const previous = s.workoutPlan, next = structuredClone(previous);
  next.id = crypto.randomUUID();
  next.parent_id = previous.id;
  next.version++;
  const day = next.days.find(d => d.dayIndex === Number(p.dayIndex));
  if (!day) throw apiError('WORKOUT_DAY_NOT_IN_PLAN', 'Requested dayIndex is not present in your active workout plan.', { status: 400 });
  const i = day.exercises.findIndex(e => e.id === p.exerciseId);
  if (i < 0) throw apiError('EXERCISE_NOT_IN_DAY', 'Exercise is not scheduled in the specified workout day.', { status: 400 });
  const old = day.exercises[i];
  day.exercises[i] = { ...compactWorkoutExercise(choice), regions: muscleRegions(choice), sets: old.sets, repMin: old.repMin, repMax: old.repMax, rir: old.rir, restSeconds: old.restSeconds };
  day.estimatedMinutes = estimatedSessionMinutes(day);
  s.history.push({ at: isoNow(), kind: 'workout_replacement', previousId: previous.id, nextId: next.id, exerciseId: old.id, alternativeId: choice.id });
  next.weeklySets = weeklySetTotals(next.days);
  next.weeklyVolumeBreakdown = computeWeeklyVolumeBreakdown(next.days);
  forkWorkout(s, next);
  discardPending(s);
  return s;
}

export function handleRescheduleCommand(s, p, currDate) {
  const date = p.toDate;
  if (!validDate(date) || date < currDate || date > dateOffset(currDate, 13)) {
    throw apiError('RESCHEDULE_DATE_OUT_OF_RANGE', 'Target reschedule date must be between today and today + 13 days.', { status: 400 });
  }
  const dayIndex = integer(p.dayIndex, 0, 6, 'dayIndex');
  if (!s.workoutPlan?.days.some(d => d.dayIndex === dayIndex)) {
    throw apiError('WORKOUT_DAY_NOT_IN_PLAN', 'Requested dayIndex is not present in your active workout plan.', { status: 400 });
  }
  const upcoming = scheduledSessions(s, currDate);
  const currentOccurrence = upcoming.find(x => x.dayIndex === dayIndex);
  const priorOverride = (s.scheduleOverrides || []).find(o => o.planId === s.workoutPlan.id && o.dayIndex === dayIndex && o.toDate === currentOccurrence?.date);
  const fromDate = priorOverride?.fromDate || currentOccurrence?.date;
  if (!fromDate) throw apiError('RESCHEDULE_DATE_UNCHANGED', "Target reschedule date must differ from the session's current date.", { status: 400 });
  if (s.sessions.some(x => (x.date === fromDate || x.date === currentOccurrence?.date) && x.dayIndex === dayIndex && x.status === 'completed')) {
    throw apiError('SESSION_ALREADY_COMPLETED', 'Completed sessions cannot be rescheduled.', { status: 409 });
  }
  if (fromDate === date || currentOccurrence?.date === date) {
    throw apiError('RESCHEDULE_DATE_UNCHANGED', "Target reschedule date must differ from the session's current date.", { status: 400 });
  }
  const existing = upcoming.find(x => x.date === date);
  if (existing || s.sessions.some(x => x.date === date && x.status === 'completed')) {
    throw apiError('RESCHEDULE_DAY_OCCUPIED', 'Another workout session already exists on the target reschedule date.', { status: 409 });
  }
  const movedDay = s.workoutPlan.days.find(d => d.dayIndex === dayIndex);
  const movedRegions = new Set((movedDay?.exercises || []).flatMap(e => primaryRegions(e)));
  const adjDates = new Set([dateOffset(date, -1), dateOffset(date, 1)]);
  const adjSharedRegions = new Set();
  for (const adj of upcoming) {
    if (!adjDates.has(adj.date) || adj.dayIndex === dayIndex) continue;
    const adjDay = s.workoutPlan.days.find(d => d.dayIndex === adj.dayIndex);
    for (const e of adjDay?.exercises || []) {
      for (const r of primaryRegions(e)) if (movedRegions.has(r)) adjSharedRegions.add(r);
    }
  }
  const clashWarning = adjSharedRegions.size > 0 ? { warningCode: 'RESCHEDULE_ADJACENT_MUSCLE_CLASH', sharedRegions: [...adjSharedRegions] } : {};
  discardPending(s);
  s.adaptations.push({
    id: crypto.randomUUID(),
    kind: 'schedule',
    reasonCode: 'WORKOUT_RESCHEDULE_PROPOSAL',
    reviewScope: 'system_generated_guidance',
    dayIndex,
    fromDate,
    toDate: date,
    ...clashWarning,
    status: 'pending',
    baseRevision: s.revision + 1,
    at: isoNow(),
    expiresAt: new Date(clockNow() + 86400000).toISOString(),
    reason: adjSharedRegions.size
      ? `Confirm moving your scheduled workout from ${fromDate} to ${date} (note: adjacent session also trains ${[...adjSharedRegions].join(', ')}; monitor recovery).`
      : `Confirm moving your scheduled workout from ${fromDate} to ${date} while keeping daily calorie targets steady.`
  });
  return s;
}

export function handleConfirmScheduleCommand(s, p, currDate) {
  if (!needsScheduleConfirmation(s)) throw apiError('SCHEDULE_ALREADY_CONFIRMED', 'Workout schedule weekday convention has already been confirmed.', { status: 400 });
  const map = plainRecord(p.dayMap, 'dayMap'), before = s.workoutPlan;
  if (Object.keys(map).length !== before.days.length || before.days.some(d => !Object.hasOwn(map, String(d.dayIndex))) || new Set(Object.values(map).map(v => integer(v, 0, 6, 'weekday'))).size !== before.days.length) {
    throw apiError('INVALID_SCHEDULE_MAPPING', 'Provide a unique weekday index (0..6) for each workout day in dayMap.', { status: 400 });
  }
  const next = structuredClone(before), reverse = {};
  next.id = crypto.randomUUID();
  next.parent_id = before.id;
  next.version++;
  for (const day of next.days) {
    const old = day.dayIndex;
    day.dayIndex = integer(map[old], 0, 6, 'weekday');
    reverse[day.dayIndex] = old;
  }
  next.days.sort((a, b) => a.dayIndex - b.dayIndex);
  forkWorkout(s, next, { oldDayIndexByNew: reverse, carryCalendar: false });
  s.history.push({
    kind: 'schedule_basis_confirmation',
    at: isoNow(),
    previousId: before.id,
    nextId: next.id,
    dayMap: structuredClone(map),
    previousOverrides: (s.scheduleOverrides || []).filter(o => o.planId === before.id)
  });
  s.onboarding ||= { serviceTrack: s.active_plan_id ? 'nutrition_and_workouts' : 'workouts_only', workoutPrefs: {} };
  s.onboarding.workoutPrefs ||= {};
  s.profile.weekdayConvention = 'js_sunday_0';
  s.profile.workoutDays = next.days.map(d => d.dayIndex);
  s.onboarding.workoutPrefs.weekdayConvention = 'js_sunday_0';
  s.onboarding.workoutPrefs.selectedWorkoutDays = s.profile.workoutDays;
  s.onboarding.workoutPrefs.dayLocations = Object.fromEntries(next.days.map(d => [d.dayIndex, d.location]));
  syncNutritionPlanWithWorkoutSchedule(s, currDate, 'Workout schedule weekdays confirmed');
  discardPending(s);
  return s;
}

export function handleConfirmHealthCommand(s, p) {
  if (s.onboarding?.workoutPrefs?.parqRedFlag === true) {
    throw apiError('PARQ_CLEARANCE_REQUIRED', 'An explicit PAR-Q red flag cannot be bypassed via confirm_health; obtain physician clearance or switch serviceTrack to nutrition_only.', { status: 422 });
  }
  if (!needsHealthConfirmation(s)) throw apiError('HEALTH_ALREADY_CONFIRMED', 'Health readiness has already been confirmed.', { status: 400 });
  if (p.healthy !== true || p.injuryFree !== true) throw apiError('HEALTH_CONFIRMATION_REQUIRED', 'Confirm health readiness clearance before creating or modifying a workout plan.', { status: 400 });
  s.onboarding.workoutPrefs.healthConfirmed = true;
  s.onboarding.workoutPrefs.healthConfirmedAt = isoNow();
  discardPending(s);
  return s;
}

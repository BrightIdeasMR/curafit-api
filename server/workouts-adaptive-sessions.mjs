// KAN-124 (US-WRK-13): 1-Tap Travel/Hotel Session Override, Freeform Open Workout & Muscle Recovery Heatmap
// Acyclic module — imports only workouts, workouts-insights, training-state, recovery, exercise-load, clock, shared, apiError.
import { clockNow, isoNow, clockTimeZone } from './clock.mjs';
import {
  localDate,
  dateOffset,
  validDate,
  dateForLog as validateLogDate,
  integer,
  number,
  boolean,
  resolveClientId,
  canonicalInjuries,
  hasActiveParqRedFlag,
  needsHealthConfirmation,
  effectiveProfileWithLiveAge,
  MUSCLE_REGIONS
} from '../coaching-shared.mjs';
import { apiError } from '../coaching-error.mjs';
import { usesKg, computeSetVolumeKg } from '../exercise-load.mjs';
import {
  catalog,
  workoutPlan,
  exerciseSafetyConflictDetails,
  isFriendlyForInjuries,
  regionForMuscle,
  muscleRegions,
  primaryRegions,
  classifyExerciseRegionCredits,
  scheduledSessions
} from './workouts.mjs';
import { enrichExercise } from './workouts-insights.mjs';
import { workingSetsOf } from './training-state.mjs';
import { accountRecovery } from './recovery.mjs';

const VALID_OVERRIDE_MODES = new Set(['bodyweight_hotel', 'dumbbell_only', 'express_gym', 'express_home', 'pre_iftar', 'no_jump_home']);
const VALID_OVERRIDE_DURATIONS = new Set([20, 30, 45, 60]);
const SET_TYPES = new Set(['normal', 'warmup', 'dropset', 'failure']);
const EXERCISE_BY_ID = new Map(catalog.exercises.map(e => [e.id, e]));

const MEV_MAV_BY_LEVEL = Object.freeze({
  beginner: { mev: 6, mav: 10 },
  intermediate: { mev: 10, mav: 14 },
  advanced: { mev: 12, mav: 18 }
});

const TAU_BASE_HOURS = Object.freeze({
  quadriceps: 56,
  hamstrings: 58,
  glutes: 52,
  back: 48,
  lower_back: 54,
  chest: 46,
  shoulders: 38,
  neck: 34,
  hips: 40,
  biceps: 30,
  triceps: 32,
  forearms: 26,
  calves: 28,
  abs: 28
});

// ---------------------------------------------------------------------------
// 1. 1-Tap Travel / Hotel / Gym-Closed Ephemeral Session Override
// ---------------------------------------------------------------------------

export function createTodaySessionOverride(s, body = {}, now = clockNow(), env = null) {
  if (!s?.profile) {
    throw apiError('PROFILE_REQUIRED', 'Complete onboarding profile generation before creating a travel session override.', { status: 400 });
  }
  const tz = s.profile.timezone || clockTimeZone() || 'Africa/Cairo';
  const today = localDate(now, tz);
  const date = body?.date ? String(body.date).trim() : today;
  if (!validDate(date) || date < today || date > dateOffset(today, 1)) {
    throw apiError('INVALID_DATE', 'Session override date must be today or tomorrow in YYYY-MM-DD format.', { status: 400, params: { field: 'date' } });
  }

  const mode = String(body?.mode || 'bodyweight_hotel').trim();
  if (!VALID_OVERRIDE_MODES.has(mode)) {
    throw apiError('VALIDATION_ERROR', 'mode must be bodyweight_hotel, dumbbell_only, express_gym, express_home, pre_iftar, or no_jump_home.', { status: 400 });
  }
  const rawDurationMin = Number(body?.durationMin ?? 30);
  if (!VALID_OVERRIDE_DURATIONS.has(rawDurationMin)) {
    throw apiError('VALIDATION_ERROR', 'durationMin must be 20, 30, 45, or 60.', { status: 400 });
  }

  // Clinical red-flag, PAR-Q, health confirmation, multi-injury & early postpartum guards (BE-P0-08, X-29)
  const ready = accountRecovery(s, now, tz);
  const liveProfile = effectiveProfileWithLiveAge(s.profile, today);
  const prefs = s.onboarding?.workoutPrefs || {};
  const injuries = canonicalInjuries(prefs.injuries || []);
  if (ready.status === 'stop' || hasActiveParqRedFlag(s)) {
    throw apiError(
      'RED_FLAG_STOP_ACTIVE',
      'Workout overrides are paused while a medical red-flag stop or PAR-Q clearance hold is active.',
      { status: 403 }
    );
  }
  if (needsHealthConfirmation(s)) {
    throw apiError('HEALTH_CONFIRMATION_REQUIRED', 'Confirm health readiness clearance before creating a workout override.', { status: 400 });
  }
  if (injuries.length >= 4) {
    throw apiError('MULTI_INJURY_REQUIRES_REVIEW', 'Four or more concurrent injuries require specialist review before workout planning.', { status: 422, params: { injuryCount: injuries.length, injuries: injuries.join(',') } });
  }
  if (liveProfile.maternalStatus === 'postpartum_early' && liveProfile.postpartumCleared !== true) {
    throw apiError('POSTPARTUM_EARLY_WORKOUT_CLEARANCE', 'Physician clearance is required before starting resistance training during early postpartum recovery.', { status: 422 });
  }

  // Reject if today's session is already completed
  const alreadyCompleted = (s.sessions || []).some(x => x.date === date && x.status === 'completed');
  if (alreadyCompleted) {
    throw apiError(
      'SESSION_ALREADY_COMPLETED_TODAY',
      'Today\'s scheduled workout session is already marked completed.',
      { status: 409, params: { date } }
    );
  }

  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  const todaySched = scheduledSessions(s, date, 1).find(x => x.date === date) || null;
  const durationMin = mode === 'pre_iftar' ? Math.min(rawDurationMin, 45) : rawDurationMin;
  const isGymMode = mode === 'express_gym' || (mode === 'pre_iftar' && prefs.workoutLocation === 'gym_only');
  const workoutLocation = isGymMode ? 'gym_only' : 'home_only';
  const homeEquipment = mode === 'dumbbell_only'
    ? ['dumbbells']
    : mode === 'bodyweight_hotel'
      ? ['none']
      : (Array.isArray(prefs.homeEquipment) && prefs.homeEquipment.length ? prefs.homeEquipment : ['none']);
  const noJumpMode = mode === 'no_jump_home' || Boolean(s?.workoutEquipmentPrefs?.noJumpMode);

  const activeShieldRegions = Object.entries(s.jointShields || {})
    .filter(([, sh]) => sh && sh.expiresAt && Date.parse(sh.expiresAt) > now)
    .map(([r]) => r);
  const painStoppedSet = new Set(Array.isArray(s.painStoppedExercises?.[date]) ? s.painStoppedExercises[date] : []);
  const scheduledDay = todaySched && s.workoutPlan?.days ? s.workoutPlan.days.find(d => d.dayIndex === todaySched.dayIndex) : null;
  const isExpressMode = mode === 'express_gym' || mode === 'express_home';
  const focusUpperLowerCheck = todaySched?.focus && ['upper', 'lower', 'push', 'pull', 'legs', 'chest', 'back', 'shoulders', 'arms'].includes(todaySched.focus);

  // Build ephemeral 1-day safe replacement without mutating permanent s.workoutPlan!
  const tempPlan = workoutPlan({
    workoutDaysCount: 1,
    selectedWorkoutDays: [weekday],
    fitnessLevel: prefs.fitnessLevel || 'beginner',
    sessionDuration: durationMin,
    workoutLocation,
    homeEquipment,
    workoutSplitPreference: isExpressMode && focusUpperLowerCheck ? (['upper', 'push', 'pull', 'chest', 'back', 'shoulders', 'arms'].includes(todaySched.focus) ? 'upper_lower' : 'upper_lower') : 'full_body',
    preferredFocusOverride: isExpressMode ? (todaySched?.focus || null) : null,
    excludeJointStressRegions: activeShieldRegions,
    excludeExerciseIds: [...painStoppedSet],
    injuries,
    diseases: liveProfile.diseases || [],
    age: liveProfile.age,
    weight: liveProfile.weight,
    height: liveProfile.height,
    glp1Medication: Boolean(liveProfile.glp1Medication),
    seniorMode: Boolean(liveProfile.seniorMode),
    maternalStatus: liveProfile.maternalStatus || 'none',
    goal: liveProfile.goal || 'maintain',
    goalPace: liveProfile.goalPace || 'moderate',
    recomposition: Boolean(liveProfile.recomposition),
    noJumpMode,
    overrideMode: mode
  });

  const day = tempPlan.days[0];
  let sourceExercises = (day.exercises || []);
  // Express 20/30-min compression: prefer scheduled day compounds matching focus & pair opposing pushes/pulls as supersets
  if (isExpressMode && scheduledDay?.exercises?.length) {
    const targetMax = durationMin <= 20 ? 4 : 5;
    const safeScheduled = scheduledDay.exercises.filter(ex =>
      !painStoppedSet.has(ex.id) &&
      !muscleRegions(ex).some(r => activeShieldRegions.includes(r)) &&
      isFriendlyForInjuries(ex, injuries, liveProfile, { noJumpMode, excludeJointStressRegions: activeShieldRegions }) &&
      (isGymMode || ex.loadMode === 'bodyweight' || (ex.equipment || []).some(q => homeEquipment.includes(q.equipment_id) || q.equipment_id === 'bodyweight'))
    );
    if (safeScheduled.length >= 2) {
      sourceExercises = safeScheduled.slice(0, targetMax).map(e => ({ ...e, restSeconds: Math.min(Number(e.restSeconds || 60), durationMin <= 20 ? 55 : 60) }));
    }
  }
  const enrichedExercises = sourceExercises.map((e, idx, arr) => {
    const supersetGroupId = isExpressMode && arr.length >= 2 ? `SS${Math.floor(idx / 2) + 1}` : null;
    return {
      ...enrichExercise(e, env),
      targetRepsRange: `${e.repMin}-${e.repMax}`,
      targetRir: e.rir,
      ...(supersetGroupId ? { supersetGroupId } : {})
    };
  });

  const override = {
    id: `ovr_${crypto.randomUUID()}`,
    date,
    dayIndex: todaySched?.dayIndex ?? weekday,
    mode,
    durationMin,
    focus: todaySched?.focus || day.focus || 'full_body',
    location: isGymMode ? 'gym' : 'home',
    isTemporaryOverride: true,
    permanentSplitPreserved: true,
    estimatedMinutes: day.estimatedMinutes || durationMin,
    exercises: enrichedExercises,
    warnings: tempPlan.warnings || [],
    warningCodes: tempPlan.warningCodes || [],
    createdAt: isoNow()
  };

  s.todayWorkoutOverrides ||= {};
  s.todayWorkoutOverrides[date] = override;
  return override;
}

// ---------------------------------------------------------------------------
// 2. Freeform Open Workout Session (`action: 'open_workout_session'`)
// ---------------------------------------------------------------------------

export function applyOpenWorkoutSession(s, p = {}, now = clockNow()) {
  const tz = s?.profile?.timezone || clockTimeZone() || 'Africa/Cairo';
  const date = validateLogDate(p?.date || localDate(now, tz), now, tz);
  const title = String(p?.title || 'Open Workout').trim().slice(0, 80) || 'Open Workout';
  if (!Array.isArray(p?.exercises) || p.exercises.length < 1 || p.exercises.length > 20) {
    throw apiError('AD_HOC_EXERCISE_INVALID', 'open_workout_session requires an exercises array with 1 to 20 exercises.', { status: 400 });
  }
  const durationMin = p?.durationMin == null || p.durationMin === '' ? null : number(p.durationMin, 1, 240, 'durationMin');
  const rpe = p?.rpe == null || p.rpe === '' ? null : number(p.rpe, 0, 10, 'rpe');
  const notes = p?.notes != null ? String(p.notes).trim().slice(0, 300) || null : null;

  const injuries = canonicalInjuries(s.onboarding?.workoutPrefs?.injuries || []);
  const liveProfile = s?.profile ? effectiveProfileWithLiveAge(s.profile, date) : {};
  const ready = accountRecovery(s, now, tz);
  if (ready.status === 'stop' || hasActiveParqRedFlag(s)) {
    throw apiError('RED_FLAG_STOP_ACTIVE', 'Workout logging is paused while a medical red-flag stop or PAR-Q clearance hold is active.', { status: 403 });
  }
  if (needsHealthConfirmation(s)) {
    throw apiError('HEALTH_CONFIRMATION_REQUIRED', 'Confirm health readiness clearance before logging workout sessions.', { status: 400 });
  }
  if (injuries.length >= 4) {
    throw apiError('MULTI_INJURY_REQUIRES_REVIEW', 'Four or more concurrent injuries require specialist review before workout logging.', { status: 422, params: { injuryCount: injuries.length, injuries: injuries.join(',') } });
  }
  const dayIndex = new Date(`${date}T12:00:00Z`).getUTCDay();
  const requestedSessionId = resolveClientId(p?.clientId ?? p?.id, p?.clientId !== undefined ? 'clientId' : 'id');
  if (requestedSessionId && (s.openWorkoutSessions || []).some(x => x.id === requestedSessionId)) {
    throw apiError('DUPLICATE_CLIENT_ID', 'An entry with the provided clientId already exists.', { status: 409, params: { clientId: requestedSessionId } });
  }
  const openSessionId = requestedSessionId || `open_${crypto.randomUUID()}`;
  const nowIso = isoNow();
  const stagedLogs = [];
  const seenStageIds = new Set((s.workoutLogs || []).map(l => l.id));

  for (const item of p.exercises) {
    const ex = EXERCISE_BY_ID.get(item?.exerciseId);
    if (!ex || !Array.isArray(item?.sets) || item.sets.length < 1 || item.sets.length > 15) {
      throw apiError('AD_HOC_EXERCISE_INVALID', 'Each exercise in open_workout_session requires a valid exerciseId and 1 to 15 sets.', { status: 400 });
    }
    const safety = exerciseSafetyConflictDetails(ex, injuries, liveProfile);
    if (!safety.safe) {
      // Maternal pregnancy blocks are strictly non-overridable (BE-P0-09)
      if (safety.blocked) {
        throw apiError(
          'WORKOUT_CUSTOM_MATERNAL_BLOCKED',
          `Exercise ${ex.name} is contraindicated during pregnancy and cannot be logged.`,
          { status: 422, params: { count: 1, exerciseIds: ex.id } }
        );
      }
      if (item.overrideInjuryWarning !== true) {
        const reasonText = safety.reasons.join(', ') || 'profile_safety_filter';
        throw apiError(
          'AD_HOC_INJURY_WARNING',
          `Exercise ${ex.name} conflicts with your declared safety constraints (${reasonText}); pass overrideInjuryWarning: true to log it anyway.`,
          { status: 409, params: { injuries: reasonText, exerciseId: ex.id } }
        );
      }
    }
    const acceptsKg = usesKg(ex) || ex.supportsAddedWeight === true;
    const sets = item.sets.map(x => ({
      kg: acceptsKg ? (x.kg == null ? (x.addedKg == null ? 0 : number(x.addedKg, 0, 500, 'kg')) : number(x.kg, 0, 500, 'kg')) : 0,
      reps: integer(x.reps, 1, 100, 'reps'),
      rir: x.rir == null ? null : number(x.rir, 0, 10, 'rir'),
      pain: boolean(x.pain, 'pain', false),
      ...(x.setType && SET_TYPES.has(x.setType) && x.setType !== 'normal' ? { setType: x.setType } : {})
    }));
    const requestedLogId = resolveClientId(item?.clientId ?? item?.id, item?.clientId !== undefined ? 'clientId' : 'id');
    if (requestedLogId && seenStageIds.has(requestedLogId)) {
      throw apiError('DUPLICATE_CLIENT_ID', 'An entry with the provided clientId already exists.', { status: 409, params: { clientId: requestedLogId } });
    }
    const logId = requestedLogId || crypto.randomUUID();
    seenStageIds.add(logId);
    stagedLogs.push({
      id: logId,
      at: nowIso,
      date,
      exerciseId: ex.id,
      dayIndex,
      planId: 'open_workout',
      openSessionId,
      adHoc: true,
      loadMode: ex.loadMode,
      laterality: ex.laterality,
      bothSides: boolean(item.bothSides, 'bothSides', false),
      entryMode: item.entryMode === 'simple' ? 'simple' : 'pro',
      ...(item.supersetGroupId ? { supersetGroupId: String(item.supersetGroupId).slice(0, 64) } : {}),
      sets
    });
  }

  s.workoutLogs ||= [];
  s.workoutLogs.push(...stagedLogs);

  // Propagate acute workout pain across planned exercises and pending volume proposals (BE-P0-19, BE-P1-42)
  const painfulRegions = new Set();
  for (const log of stagedLogs) {
    if (!(log.sets || []).some(set => set.pain === true)) continue;
    const ex = EXERCISE_BY_ID.get(log.exerciseId);
    if (ex) for (const r of muscleRegions(ex)) painfulRegions.add(r);
  }
  if (painfulRegions.size > 0) {
    for (const day of s.workoutPlan?.days || []) {
      for (const plannedEx of day.exercises || []) {
        if (muscleRegions(plannedEx).some(r => painfulRegions.has(r))) {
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
        a.supersededAt = nowIso;
      }
    }
    s._lastPainResponse = {
      painHoldTriggered: true,
      affectedRegions: [...painfulRegions],
      safeAlternatives: [],
      remainingAffectedExerciseIds: []
    };
  }

  const totalWorkingSets = stagedLogs.reduce((sum, l) => sum + workingSetsOf(l.sets).length, 0);
  const totalVolumeKg = Math.round(
    stagedLogs.reduce((sum, l) => {
      const ex = EXERCISE_BY_ID.get(l.exerciseId);
      return sum + workingSetsOf(l.sets).reduce((v, set) => v + computeSetVolumeKg(ex, l, set), 0);
    }, 0) * 10
  ) / 10;

  const openSessionRecord = {
    id: openSessionId,
    date,
    title,
    durationMin,
    rpe,
    notes,
    exerciseCount: stagedLogs.length,
    totalWorkingSets,
    totalVolumeKg,
    logIds: stagedLogs.map(l => l.id),
    prescribedSplitUntouched: true,
    createdAt: nowIso
  };
  s.openWorkoutSessions ||= [];
  s.openWorkoutSessions.push(openSessionRecord);
  return openSessionRecord;
}

// ---------------------------------------------------------------------------
// 3. Interactive Muscle Recovery Heatmap & Weekly Volume Balance (14 MUSCLE_REGIONS)
// ---------------------------------------------------------------------------

export function computeMuscleRecoveryHeatmap(s, dateParam = null, now = clockNow()) {
  const tz = s?.profile?.timezone || clockTimeZone() || 'Africa/Cairo';
  const targetDate = dateParam ? String(dateParam).trim() : localDate(now, tz);
  if (!validDate(targetDate)) {
    throw apiError('INVALID_DATE', 'Invalid calendar date format; expected YYYY-MM-DD.', { status: 400, params: { field: 'date' } });
  }
  const experienceLevel = s?.onboarding?.workoutPrefs?.fitnessLevel || 'beginner';
  const band = MEV_MAV_BY_LEVEL[experienceLevel] || MEV_MAV_BY_LEVEL.beginner;
  const weekStart = dateOffset(targetDate, -6);
  const window14Start = dateOffset(targetDate, -13);
  const todayStr = localDate(now, tz);
  const refMs = targetDate === todayStr ? now : Date.parse(`${targetDate}T23:59:59Z`);

  const liveProfile = s?.profile ? effectiveProfileWithLiveAge(s.profile, targetDate) : {};
  const recentCheckin = (s.checkins || [])
    .filter(c => validDate(c.date) && c.date >= dateOffset(targetDate, -2) && c.date <= targetDate)
    .sort((a, b) => a.date.localeCompare(b.date) || (Date.parse(a.at || '') || 0) - (Date.parse(b.at || '') || 0))
    .at(-1) || null;
  const checkinPainRegions = new Set(recentCheckin?.painRegions || []);

  const sleepHours = recentCheckin?.sleepHours;
  const sleepQuality = recentCheckin?.sleepQuality;
  const mSleep = (Number.isFinite(sleepHours) && sleepHours < 6) || (Number.isFinite(sleepQuality) && sleepQuality <= 2)
    ? 1.22
    : (Number.isFinite(sleepHours) && sleepHours >= 7.5 && (!Number.isFinite(sleepQuality) || sleepQuality >= 4))
      ? 0.90
      : 1.0;
  const mNutr = liveProfile.goal === 'lose' ? 1.12 : ['gain', 'muscle_gain'].includes(liveProfile.goal) ? 0.92 : 1.0;
  const ageNum = Number(liveProfile.age);
  const mAge = (ageNum >= 70 || liveProfile.seniorMode) ? 1.25 : ageNum >= 50 ? 1.12 : 1.0;
  const mExp = experienceLevel === 'beginner' ? 1.15 : experienceLevel === 'advanced' ? 0.92 : 1.0;

  const tauForRegion = region => (TAU_BASE_HOURS[region] || 40) * mSleep * mNutr * mAge * mExp;

  const weeklySetsByRegion = Object.fromEntries(Object.keys(MUSCLE_REGIONS).map(r => [r, 0]));
  const lastTrainedMsByRegion = Object.fromEntries(Object.keys(MUSCLE_REGIONS).map(r => [r, null]));
  const decayedFatigueByRegion = Object.fromEntries(Object.keys(MUSCLE_REGIONS).map(r => [r, 0]));
  const recentPainSetByRegion = new Set();

  for (const l of s.workoutLogs || []) {
    if (!validDate(l.date) || l.date < window14Start || l.date > targetDate) continue;
    const ex = EXERCISE_BY_ID.get(l.exerciseId);
    if (!ex) continue;
    const logMs = Number.isFinite(Date.parse(l.at || '')) ? Date.parse(l.at) : Date.parse(`${l.date}T12:00:00Z`);
    const dtHours = Math.max(0, (refMs - logMs) / 3600000);
    const within48h = (refMs - logMs) >= 0 && dtHours <= 48;
    const within7d = (refMs - logMs) >= 0 && dtHours <= 168;
    const hasPainSet = Array.isArray(l.sets) && l.sets.some(set => set.pain === true) && within48h;
    const ws = workingSetsOf(l.sets);
    if (!ws.length && !hasPainSet) continue;

    const inWeek = l.date >= weekStart && l.date <= targetDate;
    const { primary, synergist, stabilizer } = classifyExerciseRegionCredits(ex);

    let baseSetDose = 0;
    if (within7d && ws.length) {
      const mLen = ex.lengthBias === 'lengthened' ? 1.15 : ex.lengthBias === 'shortened' ? 0.90 : 1.0;
      for (const set of ws) {
        const rir = set.rir == null ? null : Number(set.rir);
        const reps = Number(set.reps || 0);
        let mRir = 0.85;
        if (set.setType === 'failure' || (rir != null && rir <= 0)) mRir = 1.35;
        else if (rir != null && rir <= 1) mRir = 1.15;
        else if (rir != null && rir <= 2) mRir = 1.0;
        else if (rir != null && rir <= 3) mRir = 0.80;
        else if (rir != null && rir <= 4) mRir = 0.45;
        else if (rir != null && rir >= 5) mRir = 0.08;
        const mRep = (reps <= 2 && rir != null && rir >= 4) ? 0.35 : (reps <= 3 && rir != null && rir >= 3) ? 0.65 : 1.0;
        baseSetDose += mRir * mRep * mLen;
      }
    }

    const applyDose = (reg, weight) => {
      if (!within7d || baseSetDose <= 0) return;
      const effDose = baseSetDose * weight;
      const f0 = Math.min(95, 100 * (1 - Math.exp(-0.23 * effDose)));
      const tau = tauForRegion(reg);
      decayedFatigueByRegion[reg] += f0 * Math.exp(-dtHours / tau);
    };

    for (const reg of primary) {
      if (!Object.hasOwn(MUSCLE_REGIONS, reg)) continue;
      if (inWeek && ws.length) weeklySetsByRegion[reg] += ws.length;
      if (ws.length && (lastTrainedMsByRegion[reg] == null || logMs > lastTrainedMsByRegion[reg])) {
        lastTrainedMsByRegion[reg] = logMs;
      }
      if (hasPainSet) recentPainSetByRegion.add(reg);
      applyDose(reg, 1.0);
    }
    for (const reg of synergist) {
      if (!Object.hasOwn(MUSCLE_REGIONS, reg)) continue;
      if (inWeek && ws.length) weeklySetsByRegion[reg] += ws.length * 0.5;
      if (hasPainSet) recentPainSetByRegion.add(reg);
      applyDose(reg, 0.5);
    }
    for (const reg of stabilizer) {
      if (!Object.hasOwn(MUSCLE_REGIONS, reg)) continue;
      if (hasPainSet) recentPainSetByRegion.add(reg);
      applyDose(reg, 0.33);
    }
  }

  // Propagate recent 48h heavy/vigorous lower-body cardio & MENA court sports fatigue into heatmap (BE-P1-28, EC-08)
  const lowerCardioMods = new Set(['running', 'hiit', 'jump_rope', 'cycling', 'stair_climber', 'football', 'basketball', 'padel']);
  const upperSportMods = new Set(['padel', 'basketball', 'rowing', 'swimming']);
  for (const c of s.cardioLogs || []) {
    if (!validDate(c.date) || c.date < dateOffset(targetDate, -2) || c.date > targetDate) continue;
    const mod = String(c.modality || '').toLowerCase();
    const durMin = Number(c.durationMinutes || 0);
    const isHeavy = c.intensity === 'vigorous' || (c.intensity === 'moderate' && durMin >= 45);
    if (!isHeavy || (!lowerCardioMods.has(mod) && !upperSportMods.has(mod))) continue;
    const cMs = Number.isFinite(Date.parse(c.at || '')) ? Date.parse(c.at) : Date.parse(`${c.date}T12:00:00Z`);
    const dtHours = (refMs - cMs) / 3600000;
    if (dtHours < 0 || dtHours > 48) continue;

    if (lowerCardioMods.has(mod)) {
      const cardioDose = (c.intensity === 'vigorous' ? 3.5 : 2.2) * Math.min(1.8, Math.max(0.5, durMin / 45));
      const f0 = Math.min(95, 100 * (1 - Math.exp(-0.23 * cardioDose)));
      for (const reg of ['quadriceps', 'hamstrings', 'glutes', 'calves']) {
        if (lastTrainedMsByRegion[reg] == null || cMs > lastTrainedMsByRegion[reg]) {
          lastTrainedMsByRegion[reg] = cMs;
        }
        decayedFatigueByRegion[reg] += f0 * Math.exp(-dtHours / tauForRegion(reg));
      }
    }
    if (upperSportMods.has(mod)) {
      const upperDose = (mod === 'swimming' || mod === 'rowing') ? 2.5 : 1.2;
      const f0Upper = Math.min(95, 100 * (1 - Math.exp(-0.23 * upperDose)));
      for (const reg of ['shoulders', 'forearms']) {
        decayedFatigueByRegion[reg] += f0Upper * Math.exp(-dtHours / tauForRegion(reg));
      }
    }
  }

  const jointShields = s?.jointShields || {};
  const calibrations = s?.muscleRecoveryCalibrations || {};
  const activeJointShields = [];

  const muscles = Object.keys(MUSCLE_REGIONS).map(region => {
    const lastMs = lastTrainedMsByRegion[region];
    const hoursSinceTrained = lastMs != null ? Math.max(0, Math.round(((refMs - lastMs) / 3600000) * 10) / 10) : null;
    const sorenessRaw = recentCheckin?.sorenessByRegion?.[region];
    const sorenessScore = sorenessRaw != null && Number.isFinite(Number(sorenessRaw)) ? Number(sorenessRaw) : null;
    const shield = jointShields[region];
    const shieldExpiresMs = shield?.expiresAt ? Date.parse(shield.expiresAt) : NaN;
    const jointShieldActive = Boolean(shield && Number.isFinite(shieldExpiresMs) && shieldExpiresMs > refMs);
    if (jointShieldActive) {
      activeJointShields.push({
        region,
        severity: shield.severity || 'red',
        expiresAt: shield.expiresAt
      });
    }

    const cal = calibrations[region];
    const calExpiresMs = cal?.expiresAt ? Date.parse(cal.expiresAt) : NaN;
    const hasFreshCal = Boolean(cal && Number.isFinite(calExpiresMs) && calExpiresMs > refMs);

    let painFlag = checkinPainRegions.has(region) || recentPainSetByRegion.has(region) || (jointShieldActive && shield.severity === 'red') || (hasFreshCal && cal.status === 'painful');

    const weeklyWorkingSets = Math.round((weeklySetsByRegion[region] || 0) * 10) / 10;
    const rawFatigue = Math.min(98, decayedFatigueByRegion[region] || 0);
    let readinessPct = Math.max(0, Math.min(100, Math.round(100 - rawFatigue)));

    if (sorenessScore != null) {
      if (sorenessScore >= 6) readinessPct = Math.min(readinessPct, 45);
      else if (sorenessScore >= 4) readinessPct = Math.min(readinessPct, 72);
    }
    if (painFlag) readinessPct = Math.min(readinessPct, 25);
    else if (jointShieldActive && shield.severity === 'amber') readinessPct = Math.min(readinessPct, 60);

    if (hasFreshCal) {
      if (cal.status === 'fresh' && !painFlag) readinessPct = Math.max(readinessPct, 85);
      else if (cal.status === 'still_sore') readinessPct = Math.min(readinessPct, 50);
      else if (cal.status === 'painful') {
        painFlag = true;
        readinessPct = Math.min(readinessPct, 25);
      }
    }

    let recoveryState = 'fresh';
    if (painFlag || readinessPct < 55) {
      recoveryState = 'fatigued';
    } else if (readinessPct < 80) {
      recoveryState = 'recovering';
    }

    const effectiveFatigue = 100 - readinessPct;
    const tau = tauForRegion(region);
    const estimatedFullRecoveryHours = effectiveFatigue <= 20
      ? 0
      : Math.ceil(tau * Math.log(effectiveFatigue / 20));

    return {
      region,
      recoveryState,
      readinessPct,
      estimatedFullRecoveryHours,
      hoursSinceTrained,
      sorenessScore,
      painFlag,
      jointShieldActive,
      ...(jointShieldActive ? { jointShieldSeverity: shield.severity || 'red' } : {}),
      weeklyWorkingSets,
      targetMev: band.mev,
      targetMav: band.mav
    };
  });

  // Additive smart swap hint when scheduled lower-body session overlaps heavily fatigued lower regions
  let recommendedSessionSwap = null;
  const muscleByRegion = new Map(muscles.map(m => [m.region, m]));
  const todaySched = s?.workoutPlan ? scheduledSessions(s, targetDate, 1).find(x => x.date === targetDate) : null;
  if (todaySched && ['lower', 'legs'].includes(todaySched.focus)) {
    const fatiguedLowerCount = ['quadriceps', 'hamstrings', 'glutes']
      .filter(r => muscleByRegion.get(r)?.recoveryState === 'fatigued')
      .length;
    if (fatiguedLowerCount >= 2) {
      const altDay = (s.workoutPlan.days || []).find(d => {
        if (!['upper', 'push', 'pull', 'chest', 'back', 'shoulders', 'arms'].includes(d.focus)) return false;
        const regs = [...new Set((d.exercises || []).flatMap(e => primaryRegions(e)))];
        if (!regs.length) return false;
        const freshCount = regs.filter(r => muscleByRegion.get(r)?.recoveryState === 'fresh').length;
        return freshCount >= Math.ceil(regs.length / 2);
      });
      if (altDay) {
        recommendedSessionSwap = {
          reasonCode: 'LOWER_BODY_FATIGUE_UPPER_SWAP_SUGGESTED',
          currentFocus: todaySched.focus,
          suggestedDayIndex: altDay.dayIndex,
          suggestedFocus: altDay.focus
        };
      }
    }
  }

  return {
    date: targetDate,
    experienceLevel,
    muscles,
    activeJointShields,
    recommendedSessionSwap
  };
}

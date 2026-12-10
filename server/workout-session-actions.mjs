// Clinical Pain Triage, T+24h Follow-Up, Mid-Session Reorder/Today Swap, Equipment Prefs, Muscle Calibration & Pre-Session Clinical Gate
// Acyclic module — imports only clock, coaching-shared, coaching-error, workouts, training-state, exercises-i18n.
import exercisesI18n from '../data/exercises-i18n.json' with { type: 'json' };
import { clockNow, isoNow, clockTimeZone } from './clock.mjs';
import {
  localDate,
  dateOffset,
  validDate,
  dateForLog as validateLogDate,
  integer,
  number,
  boolean,
  MUSCLE_REGIONS
} from '../coaching-shared.mjs';
import { apiError } from '../coaching-error.mjs';
import {
  catalog,
  muscleRegions,
  exerciseAlternatives,
  isFriendlyForInjuries,
  equipmentAllowed,
  compactWorkoutExercise
} from './workouts.mjs';
import { reconcileSessions } from './training-state.mjs';

const EXERCISE_BY_ID = new Map(catalog.exercises.map(e => [e.id, e]));
const VALID_PAIN_QUALITIES = new Set(['dull_ache', 'sharp_stabbing', 'joint_clicking', 'numbness_tingling', 'tightness']);
const VALID_FOLLOWUP_OUTCOMES = new Set(['resolved', 'mild_stiffness', 'still_painful', 'worse_or_swollen']);
const VALID_PROGRESSION_MODES = new Set(['classic_dp', 'rir_dynamic_dp', 'rep_bracket_home']);
const VALID_DISPLAY_UNITS = new Set(['kg', 'lb', 'pin']);
const VALID_CALIBRATION_STATES = new Set(['fresh', 'still_sore', 'painful']);

const JOINT_TO_REGION = Object.freeze({
  knee: 'quadriceps',
  knee_pain: 'quadriceps',
  shoulder: 'shoulders',
  shoulder_pain: 'shoulders',
  elbow: 'forearms',
  elbow_pain: 'forearms',
  wrist: 'forearms',
  wrist_pain: 'forearms',
  ankle: 'calves',
  ankle_pain: 'calves',
  hip: 'hips',
  hip_pain: 'hips',
  lower_back: 'lower_back',
  lower_back_pain: 'lower_back',
  neck: 'neck',
  neck_pain: 'neck'
});

function resolveCanonicalRegion(rawRegion) {
  const key = String(rawRegion || '').trim().toLowerCase();
  if (Object.hasOwn(MUSCLE_REGIONS, key)) return key;
  if (Object.hasOwn(JOINT_TO_REGION, key)) return JOINT_TO_REGION[key];
  return null;
}

export function applyPainTriage(s, p = {}, now = clockNow()) {
  const tz = s?.profile?.timezone || clockTimeZone() || 'Africa/Cairo';
  const currDate = localDate(now, tz);
  const date = validateLogDate(p?.date || currDate, now, tz);
  const painLevel = (p?.painLevel == null || p?.painLevel === '') ? NaN : Number(p.painLevel);
  const painQuality = typeof p?.painQuality === 'string' ? p.painQuality.trim().toLowerCase() : '';
  const region = resolveCanonicalRegion(p?.region);

  if (!Number.isInteger(painLevel) || painLevel < 0 || painLevel > 10 || !VALID_PAIN_QUALITIES.has(painQuality) || !region) {
    throw apiError(
      'INVALID_PAIN_TRIAGE',
      'pain_triage requires integer painLevel (0..10), valid painQuality, and a valid region.',
      { status: 400 }
    );
  }

  const exerciseId = p?.exerciseId != null && String(p.exerciseId).trim() ? String(p.exerciseId).trim() : null;
  if (exerciseId && !EXERCISE_BY_ID.has(exerciseId)) {
    throw apiError('EXERCISE_NOT_FOUND', 'Exercise not found in catalog.', { status: 404, params: { exerciseId } });
  }

  let resolvedDayIndex = p?.dayIndex != null ? integer(p.dayIndex, 0, 6, 'dayIndex') : null;
  if (resolvedDayIndex == null && exerciseId && s?.workoutPlan?.days) {
    const matchedDay = s.workoutPlan.days.find(d => (d.exercises || []).some(e => e.id === exerciseId));
    if (matchedDay) resolvedDayIndex = matchedDay.dayIndex;
  }

  const isRed = painLevel >= 6 || painQuality === 'sharp_stabbing' || painQuality === 'numbness_tingling';
  const isAmber = !isRed && painLevel >= 3 && painLevel <= 5;
  const severity = isRed ? 'red' : isAmber ? 'amber' : 'green';
  const nowIso = isoNow();
  const safeAlternatives = (exerciseId && resolvedDayIndex != null && s?.workoutPlan)
    ? (() => {
        try {
          return exerciseAlternatives(s, resolvedDayIndex, exerciseId, { excludeJointStressRegions: [region] })
            .slice(0, 3)
            .map(a => ({
              exerciseId: a.id,
              name: a.name,
              nameAr: a.nameAr || exercisesI18n.exercises?.[a.id]?.nameAr || null,
              pattern: a.pattern,
              matchScore: a.matchScore,
              swapReasonCode: a.swapReasonCode
            }));
        } catch {
          return [];
        }
      })()
    : [];

  if (severity === 'green') {
    s._lastPainTriage = {
      severity: 'green',
      actionCode: 'PAIN_TRIAGE_SAFE_TO_MONITOR',
      painLevel,
      painQuality,
      region,
      ...(exerciseId ? { exerciseId } : {}),
      exerciseExemptedFromPenalty: false,
      safeAlternatives
    };
    return s._lastPainTriage;
  }

  const shieldHours = isRed ? 168 : 24;
  const shieldExpiresAt = new Date(now + shieldHours * 3600000).toISOString();
  s.jointShields ||= {};
  const existingShield = s.jointShields[region];
  const mergedSeverity = (existingShield?.severity === 'red' || isRed) ? 'red' : 'amber';
  const mergedExpiresAt = existingShield?.expiresAt && existingShield.expiresAt > shieldExpiresAt ? existingShield.expiresAt : shieldExpiresAt;
  s.jointShields[region] = {
    region,
    severity: mergedSeverity,
    painLevel: Math.max(Number(existingShield?.painLevel || 0), painLevel),
    painQuality,
    shieldedAt: nowIso,
    expiresAt: mergedExpiresAt
  };

  if (isRed) {
    if (exerciseId) {
      s.painStoppedExercises ||= {};
      const list = Array.isArray(s.painStoppedExercises[date]) ? s.painStoppedExercises[date] : [];
      if (!list.includes(exerciseId)) list.push(exerciseId);
      s.painStoppedExercises[date] = list;
    }
    for (const d of s.workoutPlan?.days || []) {
      for (const ex of d.exercises || []) {
        if (ex.id === exerciseId || muscleRegions(ex).includes(region)) {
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
        a.supersededAt = nowIso;
      }
    }
    reconcileSessions(s);
  } else if (exerciseId) {
    for (const d of s.workoutPlan?.days || []) {
      const ex = (d.exercises || []).find(e => e.id === exerciseId);
      if (ex) {
        delete ex.suggestedKg;
        delete ex.suggestedRepMin;
        delete ex.progressionReason;
        delete ex.suggestionAt;
      }
    }
  }

  const followupDueAt = new Date(now + 24 * 3600000).toISOString();
  s.pendingPainFollowups ||= {};
  const prevFup = s.pendingPainFollowups[date];
  const regions = [...new Set([...(prevFup?.regions || []), region])];
  const exerciseIds = [...new Set([...(prevFup?.exerciseIds || []), ...(exerciseId ? [exerciseId] : [])])];
  const maxPainLevel = Math.max(Number(prevFup?.maxPainLevel || 0), painLevel);
  s.pendingPainFollowups[date] = {
    date,
    regions,
    exerciseIds,
    maxPainLevel,
    dueAt: followupDueAt,
    status: 'pending',
    updatedAt: nowIso
  };

  s._pendingPushSchedule = {
    trigger: 'pain_t24h_followup',
    logicalDate: date,
    nextAttemptAt: now + 24 * 3600000,
    coalescePayload: true,
    extraParams: {
      regions,
      date,
      maxPainLevel,
      deepLink: 'curafit://workouts/pain-followup'
    }
  };

  s._lastPainTriage = {
    severity,
    actionCode: isRed ? 'PAIN_TRIAGE_STOP_AND_SHIELD' : 'PAIN_TRIAGE_MODIFY_LOAD',
    ...(isAmber ? {
      suggestedLoadReductionPct: painLevel >= 4 ? null : 15,
      stopCurrentExercise: painLevel >= 4,
      requiresSwap: painLevel >= 4
    } : {}),
    painLevel,
    painQuality,
    region,
    ...(exerciseId ? { exerciseId } : {}),
    exerciseExemptedFromPenalty: Boolean((isRed || painLevel >= 4) && exerciseId),
    shieldExpiresAt: mergedExpiresAt,
    safeAlternatives,
    followupDueAt
  };
  return s._lastPainTriage;
}

export function applyPainT24hFollowup(s, p = {}, now = clockNow()) {
  const outcome = typeof p?.outcome === 'string' ? p.outcome.trim().toLowerCase() : '';
  if (!VALID_FOLLOWUP_OUTCOMES.has(outcome)) {
    throw apiError(
      'INVALID_PAIN_TRIAGE',
      'pain_t24h_followup outcome must be resolved, mild_stiffness, still_painful, or worse_or_swollen.',
      { status: 400 }
    );
  }
  const followups = s.pendingPainFollowups || {};
  let targetDate = p?.date && validDate(String(p.date).trim()) ? String(p.date).trim() : null;
  if (!targetDate) {
    targetDate = Object.keys(followups)
      .filter(d => followups[d]?.status === 'pending')
      .sort()
      .at(-1) || null;
  }
  const entry = targetDate ? followups[targetDate] : null;
  const explicitRegion = p?.region != null ? resolveCanonicalRegion(p.region) : null;
  if (p?.region != null && !explicitRegion) {
    throw apiError('INVALID_MUSCLE_REGION', `Unknown muscle region key: ${p.region}.`, { status: 400, params: { region: String(p.region) } });
  }
  if (!entry && !explicitRegion) {
    throw apiError('PAIN_FOLLOWUP_NOT_FOUND', 'No pending 24-hour pain follow-up entry was found.', { status: 404 });
  }

  const regions = explicitRegion ? [explicitRegion] : [...(entry?.regions || [])];
  const nowIso = isoNow();
  s.jointShields ||= {};
  let actionCode = 'PAIN_T24H_RESOLVED';

  if (outcome === 'resolved') {
    for (const r of regions) {
      delete s.jointShields[r];
    }
    if (entry) {
      entry.status = 'resolved';
      entry.outcome = outcome;
      entry.resolvedAt = nowIso;
    }
  } else if (outcome === 'mild_stiffness') {
    actionCode = 'PAIN_T24H_MILD_STIFFNESS_WARMUP';
    const extIso = new Date(now + 24 * 3600000).toISOString();
    for (const r of regions) {
      const existing = s.jointShields[r];
      const keptSeverity = existing?.severity === 'red' ? 'red' : 'amber';
      const keptExpiresAt = existing?.expiresAt && existing.expiresAt > extIso ? existing.expiresAt : extIso;
      s.jointShields[r] = {
        ...(existing || {}),
        region: r,
        severity: keptSeverity,
        shieldedAt: nowIso,
        expiresAt: keptExpiresAt
      };
    }
    if (entry) {
      entry.status = 'monitoring';
      entry.outcome = outcome;
      entry.updatedAt = nowIso;
    }
  } else if (outcome === 'still_painful') {
    actionCode = 'PAIN_T24H_EXTEND_SHIELD';
    const extIso = new Date(now + 7 * 86400000).toISOString();
    const loadCapExpiresAt = new Date(now + 14 * 86400000).toISOString();
    for (const r of regions) {
      const existing = s.jointShields[r];
      const keptSeverity = existing?.severity === 'red' ? 'red' : 'amber';
      const keptExpiresAt = existing?.expiresAt && existing.expiresAt > extIso ? existing.expiresAt : extIso;
      s.jointShields[r] = {
        ...(existing || {}),
        region: r,
        severity: keptSeverity,
        shieldedAt: nowIso,
        expiresAt: keptExpiresAt,
        loadCapPct: 80,
        loadCapExpiresAt
      };
    }
    if (entry) {
      entry.status = 'extended';
      entry.outcome = outcome;
      entry.updatedAt = nowIso;
    }
  } else {
    actionCode = 'PAIN_T24H_CLINICAL_REFERRAL_RECOMMENDED';
    const extIso = new Date(now + 7 * 86400000).toISOString();
    const loadCapExpiresAt = new Date(now + 14 * 86400000).toISOString();
    for (const r of regions) {
      const existing = s.jointShields[r];
      const keptExpiresAt = existing?.expiresAt && existing.expiresAt > extIso ? existing.expiresAt : extIso;
      s.jointShields[r] = {
        ...(existing || {}),
        region: r,
        severity: 'red',
        shieldedAt: nowIso,
        expiresAt: keptExpiresAt,
        loadCapPct: 80,
        loadCapExpiresAt
      };
    }
    if (entry) {
      entry.status = 'clinical_review_suggested';
      entry.outcome = outcome;
      entry.updatedAt = nowIso;
    }
  }

  s._lastPainTriage = {
    outcome,
    actionCode,
    regions,
    ...(targetDate ? { date: targetDate } : {})
  };
  return s._lastPainTriage;
}

export function applyDelayExerciseInSession(s, p = {}, now = clockNow()) {
  const tz = s?.profile?.timezone || clockTimeZone() || 'Africa/Cairo';
  const currDate = localDate(now, tz);
  const date = validateLogDate(p?.date || currDate, now, tz);
  const dayIndex = integer(p?.dayIndex ?? s.todayWorkoutOverrides?.[date]?.dayIndex, 0, 6, 'dayIndex');
  const exerciseId = String(p?.exerciseId || '').trim();
  const overrideDay = s.todayWorkoutOverrides?.[date];
  const plannedDay = s.workoutPlan?.days?.find(d => d.dayIndex === dayIndex) || null;
  const activeList = (overrideDay && Array.isArray(overrideDay.exercises) && (overrideDay.dayIndex === dayIndex || !plannedDay))
    ? overrideDay.exercises
    : (plannedDay?.exercises || []);

  if (!exerciseId || !activeList.some(e => e.id === exerciseId)) {
    throw apiError('EXERCISE_NOT_IN_DAY', 'Exercise is not scheduled in the specified workout day.', { status: 400 });
  }

  s.todaySessionReorders ||= {};
  const baseOrder = Array.isArray(s.todaySessionReorders[date]?.orderExerciseIds)
    ? [...s.todaySessionReorders[date].orderExerciseIds]
    : activeList.map(e => e.id);

  const without = baseOrder.filter(id => id !== exerciseId);
  const targetIdx = p?.moveToIndex != null
    ? Math.max(0, Math.min(without.length, integer(p.moveToIndex, 0, without.length, 'moveToIndex')))
    : without.length;
  without.splice(targetIdx, 0, exerciseId);

  const prevDelayed = Array.isArray(s.todaySessionReorders[date]?.delayedExerciseIds)
    ? s.todaySessionReorders[date].delayedExerciseIds
    : [];
  s.todaySessionReorders[date] = {
    date,
    dayIndex,
    orderExerciseIds: without,
    delayedExerciseIds: [...new Set([...prevDelayed, exerciseId])],
    updatedAt: isoNow()
  };
  return s.todaySessionReorders[date];
}

export function applyTodayOnlySwap(s, p = {}, now = clockNow()) {
  if (!s?.workoutPlan) {
    throw apiError('WORKOUT_PLAN_NOT_FOUND', 'No active workout plan exists for today-only swaps.', { status: 404 });
  }
  const tz = s.profile?.timezone || clockTimeZone() || 'Africa/Cairo';
  const today = localDate(now, tz);
  const date = p?.date ? String(p.date).trim() : today;
  if (!validDate(date) || date < today || date > dateOffset(today, 1)) {
    throw apiError('INVALID_DATE', 'Today-only swap date must be today or tomorrow in YYYY-MM-DD format.', { status: 400, params: { field: 'date' } });
  }
  const alreadyCompleted = (s.sessions || []).some(x => x.date === date && x.status === 'completed');
  if (alreadyCompleted) {
    throw apiError('SESSION_ALREADY_COMPLETED_TODAY', 'Today\'s scheduled workout session is already marked completed.', { status: 409, params: { date } });
  }
  const dayIndex = integer(p?.dayIndex ?? s.todayWorkoutOverrides?.[date]?.dayIndex, 0, 6, 'dayIndex');
  const plannedDay = s.workoutPlan.days.find(d => d.dayIndex === dayIndex);
  if (!plannedDay) {
    throw apiError('WORKOUT_DAY_NOT_IN_PLAN', 'Requested dayIndex is not present in your active workout plan.', { status: 400 });
  }
  const exerciseId = String(p?.exerciseId || '').trim();
  const alternativeId = String(p?.alternativeId || '').trim();
  const existingOverride = s.todayWorkoutOverrides?.[date];
  const baseExercises = (existingOverride && existingOverride.dayIndex === dayIndex && Array.isArray(existingOverride.exercises))
    ? existingOverride.exercises
    : plannedDay.exercises;
  const oldIdx = baseExercises.findIndex(e => e.id === exerciseId);
  if (oldIdx < 0) {
    throw apiError('EXERCISE_NOT_IN_DAY', 'Exercise is not scheduled in the specified workout day.', { status: 400 });
  }

  const oldEx = baseExercises[oldIdx];
  const activeShieldRegions = Object.entries(s.jointShields || {})
    .filter(([, sh]) => sh && sh.expiresAt && Date.parse(sh.expiresAt) > now)
    .map(([r]) => r);
  const alternatives = exerciseAlternatives(s, dayIndex, exerciseId, {
    noJumpMode: Boolean(s?.workoutEquipmentPrefs?.noJumpMode),
    excludeJointStressRegions: activeShieldRegions,
    allowCatalogFallback: true
  });
  let replacement = alternatives.find(a => a.id === alternativeId) || null;
  if (!replacement) {
    const catAlt = EXERCISE_BY_ID.get(alternativeId);
    const prefs = s.onboarding?.workoutPrefs || {};
    const injuries = prefs.injuries || [];
    const oldRegions = new Set(muscleRegions(oldEx));
    const sharesPatternOrRegion = Boolean(catAlt && (catAlt.pattern === oldEx.pattern || muscleRegions(catAlt).some(r => oldRegions.has(r))));
    const hitsShield = Boolean(catAlt && activeShieldRegions.length && muscleRegions(catAlt).some(r => activeShieldRegions.includes(r)));
    if (
      catAlt &&
      catAlt.id !== exerciseId &&
      catAlt.modality === 'strength' &&
      sharesPatternOrRegion &&
      !hitsShield &&
      isFriendlyForInjuries(catAlt, injuries, s.profile, {
        noJumpMode: Boolean(s?.workoutEquipmentPrefs?.noJumpMode),
        excludeJointStressRegions: activeShieldRegions
      }) &&
      equipmentAllowed(catAlt, prefs, plannedDay.location)
    ) {
      replacement = catAlt;
    }
  }
  if (!replacement) {
    throw apiError(
      'EXERCISE_ALTERNATIVE_INVALID',
      'Alternative exercise is incompatible with movement pattern, injuries, or equipment.',
      { status: 400 }
    );
  }

  const oldExAfterSwapCheck = oldEx;
  const nextExercises = baseExercises.map((ex, i) => i === oldIdx
    ? {
        ...compactWorkoutExercise(replacement),
        regions: muscleRegions(replacement),
        sets: oldExAfterSwapCheck.sets,
        repMin: oldExAfterSwapCheck.repMin,
        repMax: oldExAfterSwapCheck.repMax,
        rir: oldExAfterSwapCheck.rir,
        restSeconds: oldExAfterSwapCheck.restSeconds,
        swappedFromExerciseId: exerciseId
      }
    : ex
  );

  s.todayWorkoutOverrides ||= {};
  s.todayWorkoutOverrides[date] = {
    id: existingOverride?.id || `ovr_${crypto.randomUUID()}`,
    date,
    dayIndex,
    mode: existingOverride?.mode || 'today_only_swap',
    durationMin: existingOverride?.durationMin || plannedDay.duration || 45,
    focus: plannedDay.focus,
    location: plannedDay.location,
    isTemporaryOverride: true,
    permanentSplitPreserved: true,
    swapReason: typeof p?.reason === 'string' && p.reason.trim() ? p.reason.trim().slice(0, 60) : 'equipment_occupied',
    exercises: nextExercises,
    updatedAt: isoNow()
  };
  return s.todayWorkoutOverrides[date];
}

export function applyWorkoutEquipmentPrefs(s, p = {}) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) {
    throw apiError('INVALID_EQUIPMENT_PREFS', 'Workout equipment preferences payload must be a JSON object.', { status: 400 });
  }
  s.workoutEquipmentPrefs ||= {};
  if (p.minStepKg !== undefined) {
    s.workoutEquipmentPrefs.minStepKg = (p.minStepKg == null || p.minStepKg === '') ? null : number(p.minStepKg, 0.25, 20, 'minStepKg');
  }
  if (p.homeMaxDumbbellKg !== undefined) {
    s.workoutEquipmentPrefs.homeMaxDumbbellKg = (p.homeMaxDumbbellKg == null || p.homeMaxDumbbellKg === '') ? null : number(p.homeMaxDumbbellKg, 1, 150, 'homeMaxDumbbellKg');
  }
  if (p.noJumpMode !== undefined) {
    s.workoutEquipmentPrefs.noJumpMode = boolean(p.noJumpMode, 'noJumpMode');
  }
  if (p.progressionMode !== undefined) {
    const mode = String(p.progressionMode || '').trim();
    if (!VALID_PROGRESSION_MODES.has(mode)) {
      throw apiError('INVALID_EQUIPMENT_PREFS', 'progressionMode must be classic_dp, rir_dynamic_dp, or rep_bracket_home.', { status: 400 });
    }
    s.workoutEquipmentPrefs.progressionMode = mode;
  }
  if (p.preferredRestSeconds !== undefined) {
    s.workoutEquipmentPrefs.preferredRestSeconds = (p.preferredRestSeconds == null || p.preferredRestSeconds === '') ? null : integer(p.preferredRestSeconds, 30, 300, 'preferredRestSeconds');
  }
  if (p.cablePulleyRatioDefault !== undefined) {
    const ratio = Number(p.cablePulleyRatioDefault);
    if (ratio !== 1 && ratio !== 2) {
      throw apiError('INVALID_EQUIPMENT_PREFS', 'cablePulleyRatioDefault must be 1 or 2.', { status: 400 });
    }
    s.workoutEquipmentPrefs.cablePulleyRatioDefault = ratio;
  }

  if (p.exerciseId !== undefined && p.exerciseId !== null && String(p.exerciseId).trim() !== '') {
    const exId = String(p.exerciseId).trim();
    if (!EXERCISE_BY_ID.has(exId)) {
      throw apiError('EXERCISE_NOT_FOUND', 'Exercise not found in catalog.', { status: 404, params: { exerciseId: exId } });
    }
    s.exerciseEquipmentPrefs ||= {};
    const cur = { ...(s.exerciseEquipmentPrefs[exId] || {}) };
    if (p.displayUnit !== undefined) {
      const unit = String(p.displayUnit || '').trim().toLowerCase();
      if (!VALID_DISPLAY_UNITS.has(unit)) {
        throw apiError('INVALID_EQUIPMENT_PREFS', 'displayUnit must be kg, lb, or pin.', { status: 400 });
      }
      cur.displayUnit = unit;
    }
    if (p.tareWeightKg !== undefined) {
      cur.tareWeightKg = (p.tareWeightKg == null || p.tareWeightKg === '') ? null : number(p.tareWeightKg, 0, 100, 'tareWeightKg');
    }
    if (p.pulleyRatio !== undefined) {
      const ratio = Number(p.pulleyRatio);
      if (ratio !== 1 && ratio !== 2) {
        throw apiError('INVALID_EQUIPMENT_PREFS', 'pulleyRatio must be 1 or 2.', { status: 400 });
      }
      cur.pulleyRatio = ratio;
    }
    if (p.exerciseMinStepKg !== undefined) {
      cur.minStepKg = (p.exerciseMinStepKg == null || p.exerciseMinStepKg === '') ? null : number(p.exerciseMinStepKg, 0.25, 20, 'exerciseMinStepKg');
    }
    if (p.preferredHandle !== undefined) {
      cur.preferredHandle = p.preferredHandle == null ? null : String(p.preferredHandle).trim().slice(0, 60) || null;
    }
    cur.updatedAt = isoNow();
    s.exerciseEquipmentPrefs[exId] = cur;
  }
  s.workoutEquipmentPrefs.updatedAt = isoNow();
  return s.workoutEquipmentPrefs;
}

export function applyMuscleRecoveryCalibrate(s, p = {}, now = clockNow()) {
  const region = resolveCanonicalRegion(p?.region);
  if (!region) {
    throw apiError('INVALID_MUSCLE_REGION', `Unknown muscle region key: ${p?.region || ''}.`, { status: 400, params: { region: String(p?.region || '') } });
  }
  const status = typeof p?.status === 'string' ? p.status.trim().toLowerCase() : '';
  if (!VALID_CALIBRATION_STATES.has(status)) {
    throw apiError('VALIDATION_ERROR', 'Muscle calibration status must be fresh, still_sore, or painful.', { status: 400 });
  }
  s.muscleRecoveryCalibrations ||= {};
  s.muscleRecoveryCalibrations[region] = {
    status,
    calibratedAt: isoNow(),
    expiresAt: new Date(now + 24 * 3600000).toISOString()
  };
  return s.muscleRecoveryCalibrations[region];
}

export function applyPreSessionClinicalGate(s, p = {}) {
  const hasGlucose = p?.bloodGlucoseMgDl != null && p.bloodGlucoseMgDl !== '';
  const hasKetonesMmol = p?.bloodKetonesMmolL != null && p.bloodKetonesMmolL !== '';
  const glucoseSkipped = p?.glucoseMeasurementSkipped === true;
  const hasBp = (p?.systolicBp != null && p.systolicBp !== '') || (p?.diastolicBp != null && p.diastolicBp !== '');
  const warnings = Array.isArray(p?.warningSymptoms) ? p.warningSymptoms.map(x => String(x || '').trim()).filter(Boolean) : [];
  const hasFeverFlag = typeof p?.feverFree48h === 'boolean';

  if (!hasGlucose && !hasKetonesMmol && !hasBp && !warnings.length && !hasFeverFlag && !glucoseSkipped) {
    throw apiError(
      'INVALID_CLINICAL_GATE',
      'Provide bloodGlucoseMgDl, bloodKetonesMmolL, glucoseMeasurementSkipped, systolicBp/diastolicBp, warningSymptoms, or feverFree48h for pre-session clinical verification.',
      { status: 400 }
    );
  }

  const triggeredCodes = [];
  const clinicalStopCodes = [];
  const reasons = [];
  let status = 'clear';
  let code = 'PRE_SESSION_CLEAR';
  const severityRank = v => (v === 'stop' ? 2 : v === 'caution' ? 1 : 0);
  const recordGateRule = (ruleStatus, ruleCode, msg, stopAlias = null) => {
    triggeredCodes.push(ruleCode);
    if (stopAlias) clinicalStopCodes.push(stopAlias);
    reasons.push(msg);
    if (severityRank(ruleStatus) > severityRank(status)) {
      status = ruleStatus;
      code = ruleCode;
    }
  };

  if (hasBp) {
    const sys = number(p.systolicBp ?? 120, 60, 260, 'systolicBp');
    const dia = number(p.diastolicBp ?? 80, 30, 160, 'diastolicBp');
    if (sys >= 180 || dia >= 110) {
      recordGateRule('stop', 'PRE_SESSION_BP_CRISIS_STOP', `Resting blood pressure (${sys}/${dia} mmHg) exceeds safe training threshold; pause exercise and seek medical evaluation.`, 'STOP_EX_BP_180_110_URGENT');
    } else if (sys >= 160 || dia >= 100) {
      recordGateRule('caution', 'PRE_SESSION_BP_MODERATE_CAUTION', `Elevated blood pressure (${sys}/${dia} mmHg) detected; keep effort light (RIR >= 4), extend rest intervals, and avoid straining.`);
    }
  }

  const ketonesMmol = hasKetonesMmol ? number(p.bloodKetonesMmolL, 0, 20, 'bloodKetonesMmolL') : null;
  if (ketonesMmol != null && ketonesMmol >= 1.5) {
    recordGateRule('stop', 'STOP_EX_KETONES_1_5', `Blood ketones (${ketonesMmol} mmol/L) reached >= 1.5 mmol/L; exercise is contraindicated until ketones normalize.`, 'STOP_EX_KETONES_1_5');
  }

  if (hasGlucose) {
    const bg = number(p.bloodGlucoseMgDl, 20, 600, 'bloodGlucoseMgDl');
    const ketones = p?.ketonesPresent === true || (ketonesMmol != null && ketonesMmol >= 1.5);
    if (bg < 70) {
      recordGateRule('stop', 'PRE_SESSION_HYPOGLYCEMIA_STOP', `Blood glucose (${bg} mg/dL) is below 70 mg/dL; take 15g fast-acting carbs and retest in 15 minutes before exercising.`, 'STOP_EX_HYPO_70');
    } else if ((bg >= 250 && ketones) || bg >= 300) {
      recordGateRule('stop', 'PRE_SESSION_HYPERGLYCEMIA_STOP', `Blood glucose (${bg} mg/dL) with high hyperglycemia or ketones requires delaying strenuous training and following clinical care guidance.`, ketones ? 'STOP_EX_KETONES_1_5' : 'STOP_EX_HYPERGLYCEMIA');
    } else if (bg >= 250) {
      recordGateRule('caution', 'PRE_SESSION_HYPERGLYCEMIA_CAUTION', `Elevated pre-workout blood glucose (${bg} mg/dL without ketones); hydrate well, keep intensity light, and stop if symptoms arise.`);
    } else if (bg < 100) {
      recordGateRule('caution', 'PRE_SESSION_PRE_CARB_SNACK', `Pre-workout blood glucose (${bg} mg/dL) is between 70 and 99 mg/dL; have a light 15g carbohydrate snack before starting.`);
    }
  } else if (glucoseSkipped) {
    recordGateRule('caution', 'PRE_SESSION_UNMEASURED_GLUCOSE_CAUTION', 'Blood glucose was not measured before training; keep fast-acting carbs nearby, start with light intensity, and stop immediately if dizzy or shaky.');
  }

  if (hasFeverFlag && p.feverFree48h === false) {
    recordGateRule('stop', 'PRE_SESSION_FEVER_REST_REQUIRED', 'Wait at least 48 fever-free hours before starting resistance training.', 'STOP_EX_FEVER');
  }

  if (warnings.length > 0) {
    const hasAcsmsymptom = warnings.some(w => /chest|dyspnea|shortness|syncope|dizz/i.test(w));
    const hasObstetric = warnings.some(w => /vaginal|bleed|amniotic|contraction|preeclamp/i.test(w));
    recordGateRule(
      'stop',
      'PRE_SESSION_MATERNAL_RED_FLAG_STOP',
      'Declared maternal or systemic warning symptoms require rest and physician evaluation before exercise.',
      hasObstetric ? 'STOP_EX_OBSTETRIC' : (hasAcsmsymptom ? 'STOP_EX_ACSM_SYMPTOM' : 'STOP_EX_ACSM_SYMPTOM')
    );
  }

  const entry = {
    status,
    code,
    triggeredCodes: [...new Set(triggeredCodes)],
    ...(clinicalStopCodes.length ? { clinicalStopCodes: [...new Set(clinicalStopCodes)] } : {}),
    reasons,
    canStartWorkout: status !== 'stop',
    loggedAt: isoNow()
  };
  s.preSessionGateLogs ||= [];
  s.preSessionGateLogs.push(entry);
  if (s.preSessionGateLogs.length > 20) s.preSessionGateLogs = s.preSessionGateLogs.slice(-20);
  s._lastClinicalGate = entry;
  return entry;
}

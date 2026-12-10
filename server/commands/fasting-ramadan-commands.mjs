import { clockNow, isoNow } from '../clock.mjs';
import { normalizeFastingPreset } from '../../diet-patterns.mjs';
import { library, activePlan, migratePlanGroceryChecks } from '../food.mjs';
import { buildCustomHybridMealPlan, buildRoutinePayloadForState, isProForRoutine } from '../custom-meal-builder.mjs';
import { isVoluntaryFastActiveOnDate } from '../nutrition-tools.mjs';
import { computeIdfDarRiskScore } from '../clinical-precedence.mjs';
import { apiError } from '../../coaching-error.mjs';
import {
  localDate,
  dateOffset,
  validDate,
  number,
  integer,
  boolean,
  isPregnantStatus,
  effectiveProfileWithLiveAge,
  resolveEffectiveWeightKg
} from '../../coaching-shared.mjs';
import { isRamadanActiveOnDate } from '../account-state.mjs';
import { generateWeeklyPlanWithRoutine } from '../plan-lifecycle.mjs';

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const VALID_DAY_MODES = new Set(['DRY_FAST', 'WET_IF', 'STANDARD']);

export function handleFastingLogCommand(s, p, tz, currDate) {
  if (!['start', 'end', 'adjust_window', 'set_day_mode'].includes(p.op)) {
    throw apiError('INVALID_FASTING_REQUEST', 'op must be start, end, adjust_window, or set_day_mode.', { status: 400 });
  }
  if (p.op === 'set_day_mode') {
    const modeDate = validDate(p.date) ? p.date : currDate;
    const dayMode = String(p.dayMode || '').toUpperCase();
    if (!VALID_DAY_MODES.has(dayMode)) {
      throw apiError('INVALID_FASTING_REQUEST', 'dayMode must be DRY_FAST, WET_IF, or STANDARD.', { status: 400 });
    }
    s.fastingDayModes ||= {};
    s.fastingDayModes[modeDate] = dayMode;
    return s;
  }
  const atIso = p.at && Number.isFinite(Date.parse(p.at)) ? new Date(Date.parse(p.at)).toISOString() : isoNow();
  const fs = { ...(s.fastingState || { mode: 'if_16_8', phase: 'eating', windowStart: '12:00', windowEnd: '20:00', startedAt: null, targetEndAt: null, streakDays: 0 }) };
  const presetRaw = p.preset != null ? String(p.preset) : null;
  if (presetRaw && !['12_12', '14_10', '16_8', '18_6', 'ramadan', 'voluntary_fast'].includes(presetRaw)) {
    throw apiError('INVALID_FASTING_REQUEST', 'preset must be 12_12, 14_10, 16_8, 18_6, ramadan, or voluntary_fast.', { status: 400 });
  }
  const diseases = new Set(s.profile.diseases || []);
  const isMaternal = isPregnantStatus(s.profile.maternalStatus) || s.profile.maternalStatus === 'breastfeeding';
  const highRisk = isMaternal || diseases.has('diabetes') || diseases.has('diabetes_t1') || diseases.has('diabetes_t2') || diseases.has('kidney');
  const ramadanModeActiveNow = Boolean(s.ramadanMode?.enabled && !(s.ramadanMode.startDate && currDate < s.ramadanMode.startDate) && !(s.ramadanMode.endDate && currDate > s.ramadanMode.endDate));
  const voluntaryFastActiveNow = !ramadanModeActiveNow && isVoluntaryFastActiveOnDate(s.voluntaryFastMode, currDate);
  const effectivePreset = presetRaw || fs.preset || (ramadanModeActiveNow ? 'ramadan' : (voluntaryFastActiveNow ? 'voluntary_fast' : '16_8'));
  const windowHoursFor = pr => pr === '12_12' ? 12 : pr === '14_10' ? 10 : pr === '18_6' ? 6 : 8;

  if (p.op === 'adjust_window') {
    if (isMaternal) throw apiError('MEDICAL_DIET_CONFLICT', 'Intermittent fasting windows are disabled during pregnancy or breastfeeding.', { status: 400 });
    if (highRisk && p.medicalClearanceAcknowledged !== true) {
      throw apiError('RAMADAN_MEDICAL_CLEARANCE_REQUIRED', 'Confirm medical clearance before adjusting fasting windows with declared diabetes or kidney sensitivity.', { status: 400 });
    }
    const h = integer(p.ifStartHour ?? 12, 0, 23, 'ifStartHour');
    const pr = (effectivePreset === 'ramadan' || effectivePreset === 'voluntary_fast') ? '16_8' : effectivePreset;
    const wh = windowHoursFor(pr);
    fs.preset = pr;
    fs.windowHours = wh;
    fs.mode = `if_${pr}`;
    fs.windowStart = `${String(h).padStart(2, '0')}:00`;
    fs.windowEnd = `${String((h + wh) % 24).padStart(2, '0')}:00`;
    if (s.preferences) s.preferences.eatingStart = fs.windowStart;
  } else if (p.op === 'start') {
    if (effectivePreset === 'ramadan' && !ramadanModeActiveNow) {
      throw apiError('INVALID_FASTING_REQUEST', 'Enable ramadan_mode before starting a Ramadan fasting timer.', { status: 400 });
    }
    if (effectivePreset === 'voluntary_fast' && !voluntaryFastActiveNow) {
      throw apiError('INVALID_FASTING_REQUEST', 'Configure voluntary_fast_mode for today before starting a voluntary fasting timer.', { status: 400 });
    }
    const isRamadan = ramadanModeActiveNow;
    const isVoluntary = !isRamadan && (effectivePreset === 'voluntary_fast' || voluntaryFastActiveNow);
    if (!isRamadan && !isVoluntary && isMaternal) {
      throw apiError('MEDICAL_DIET_CONFLICT', 'Intermittent fasting is disabled during pregnancy or breastfeeding.', { status: 400 });
    }
    if (highRisk && p.medicalClearanceAcknowledged !== true && !(isRamadan && s.ramadanMode?.medicalClearanceAcknowledged) && !(isVoluntary && s.voluntaryFastMode?.medicalClearanceAcknowledged)) {
      throw apiError('RAMADAN_MEDICAL_CLEARANCE_REQUIRED', 'Confirm medical clearance before starting a fasting timer with declared high-risk or maternal sensitivity.', { status: 400 });
    }
    // Check in-fast break-fast blood glucose guard (< 70 or > 300 mg/dL)
    if (p.bloodGlucoseMgDl != null && (Number(p.bloodGlucoseMgDl) < 70 || Number(p.bloodGlucoseMgDl) > 300)) {
      fs.phase = 'eating';
      fs.startedAt = null;
      fs.targetEndAt = null;
      fs.lastSafetyBreakReason = 'BREAK_FAST_GLUCOSE_CRITICAL';
      s.fastingState = fs;
      throw apiError('BREAK_FAST_GLUCOSE_CRITICAL', 'Blood glucose is outside safe fasting thresholds (< 70 or > 300 mg/dL); break fast safely and seek clinical guidance.', { status: 422 });
    }
    const pr = isRamadan ? 'ramadan' : (isVoluntary ? 'voluntary_fast' : effectivePreset);
    const defaultFastHours = pr === '12_12' ? 12 : pr === '14_10' ? 14 : pr === '18_6' ? 18 : 16;
    fs.preset = pr;
    fs.windowHours = (isRamadan || isVoluntary) ? null : windowHoursFor(pr);
    fs.mode = (isRamadan || isVoluntary) ? pr : `if_${pr}`;
    fs.phase = 'fasting';
    fs.startedAt = atIso;
    fs.manuallyEndedAt = null;
    fs.manuallyEndedDate = null;
    let targetHours = p.targetHours != null ? number(p.targetHours, 8, 24, 'targetHours') : defaultFastHours;
    if ((isRamadan || isVoluntary) && p.targetHours == null) {
      const dawnCfg = isRamadan ? s.ramadanMode : s.voluntaryFastMode;
      const [sh, sm] = (dawnCfg?.suhoorCutoffTime || '04:20').split(':').map(Number);
      const [ih, im] = (dawnCfg?.iftarTime || '18:05').split(':').map(Number);
      const diffMins = ((ih * 60 + im) - (sh * 60 + sm) + 1440) % 1440;
      if (diffMins >= 480 && diffMins <= 1200) targetHours = Math.round((diffMins / 60) * 100) / 100;
    }
    fs.targetEndAt = new Date(Date.parse(atIso) + Math.round(targetHours * 3600000)).toISOString();
    s.fastingDayModes ||= {};
    s.fastingDayModes[currDate] = (isRamadan || isVoluntary) ? 'DRY_FAST' : 'WET_IF';
  } else if (p.op === 'end') {
    const elapsedHours = fs.startedAt ? (Date.parse(atIso) - Date.parse(fs.startedAt)) / 3600000 : 0;
    const endDate = localDate(Date.parse(atIso), tz);
    if (fs.phase === 'fasting' && elapsedHours >= 12 && elapsedHours <= 36 && fs.lastStreakDate !== endDate) {
      fs.streakDays = (fs.streakDays || 0) + 1;
      fs.lastStreakDate = endDate;
    }
    if (p.bloodGlucoseMgDl != null && (Number(p.bloodGlucoseMgDl) < 70 || Number(p.bloodGlucoseMgDl) > 300)) {
      fs.lastSafetyBreakReason = 'BREAK_FAST_GLUCOSE_CRITICAL';
    }
    fs.phase = 'eating';
    fs.startedAt = null;
    fs.targetEndAt = null;
    const modeStr = String(fs.mode || '');
    if (modeStr !== 'ramadan' && modeStr !== 'voluntary_fast' && modeStr !== 'voluntary') {
      fs.mode = 'off';
    }
    fs.manuallyEndedAt = atIso;
    fs.manuallyEndedDate = endDate;
  }
  s.fastingState = fs;
  return s;
}

export function handleRamadanModeCommand(s, p, currDate) {
  if (p.dismissSeasonPrompt === true) {
    const dismissedId = p.seasonId != null ? String(p.seasonId).trim().slice(0, 64) : currDate;
    s.ramadanMode = {
      ...(s.ramadanMode || { enabled: false, iftarTime: '18:05', suhoorCutoffTime: '04:20', workoutTiming: 'post_iftar', medicalClearanceAcknowledged: false, startDate: null, endDate: null }),
      promptDismissedSeasonId: dismissedId || currDate
    };
    return s;
  }
  const enabled = boolean(p.enabled, 'enabled');
  const iftarTime = p.iftarTime ?? s.ramadanMode?.iftarTime ?? '18:05';
  const suhoorCutoffTime = p.suhoorCutoffTime ?? p.suhoorTime ?? s.ramadanMode?.suhoorCutoffTime ?? '04:20';
  const workoutTiming = p.workoutTiming ?? s.ramadanMode?.workoutTiming ?? 'post_iftar';
  const endDate = p.endDate !== undefined
    ? (p.endDate === null ? null : (validDate(p.endDate) ? p.endDate : (() => { throw apiError('INVALID_RAMADAN_CONFIG', 'endDate must be YYYY-MM-DD or null.', { status: 400 }); })()))
    : (s.ramadanMode?.endDate ?? null);
  if (!HHMM_RE.test(iftarTime) || !HHMM_RE.test(suhoorCutoffTime) || !['pre_iftar', 'post_iftar', 'post_taraweeh'].includes(workoutTiming)) {
    throw apiError('INVALID_RAMADAN_CONFIG', 'Ramadan mode requires valid HH:mm iftar and suhoor times and workoutTiming.', { status: 400 });
  }
  const diseases = new Set(s.profile.diseases || []);
  const idfDar = computeIdfDarRiskScore({
    diseases: s.profile.diseases || [],
    maternalStatus: s.profile.maternalStatus || 'none',
    age: s.profile.age,
    clinicalFlags: s.profile.clinicalFlags,
    labs: p.labs || s.profile.labs
  });
  if (enabled && idfDar.hardBlocked && p.physicianOverrideVerified !== true) {
    throw apiError('BLOCK_FAST_IDFDAR_HIGH', 'IDF-DAR clinical risk score (> 6.0) indicates fasting is high-risk; fasting mode is blocked without explicit specialist medical clearance.', {
      status: 422,
      params: { idfDarScore: idfDar.score }
    });
  }
  const highRisk = isPregnantStatus(s.profile.maternalStatus) || s.profile.maternalStatus === 'breastfeeding' || diseases.has('diabetes') || diseases.has('diabetes_t1') || diseases.has('diabetes_t2') || diseases.has('kidney');
  if (enabled && highRisk && p.medicalClearanceAcknowledged !== true) {
    throw apiError('RAMADAN_MEDICAL_CLEARANCE_REQUIRED', 'Confirm medical clearance before enabling Ramadan fasting mode with declared high-risk conditions.', { status: 400 });
  }
  const prevRamadanEnabled = Boolean(s.ramadanMode?.enabled);
  const startDate = enabled ? (p.startDate && validDate(p.startDate) ? p.startDate : (s.ramadanMode?.enabled && s.ramadanMode?.startDate ? s.ramadanMode.startDate : currDate)) : null;
  const seasonId = p.seasonId != null ? String(p.seasonId).trim().slice(0, 64) : (s.ramadanMode?.seasonId || null);
  const promptDismissedSeasonId = !enabled && seasonId ? seasonId : (enabled ? null : (s.ramadanMode?.promptDismissedSeasonId || null));
  s.ramadanMode = {
    enabled,
    iftarTime,
    suhoorCutoffTime,
    workoutTiming,
    medicalClearanceAcknowledged: p.medicalClearanceAcknowledged === true,
    startDate,
    endDate,
    idfDarScore: idfDar.score,
    ...(seasonId ? { seasonId } : {}),
    ...(promptDismissedSeasonId ? { promptDismissedSeasonId } : {})
  };
  if (enabled) {
    s.fastingState = { ...(s.fastingState || {}), mode: 'ramadan', windowStart: iftarTime, windowEnd: suhoorCutoffTime };
    for (const a of s.adaptations || []) if (a.status === 'pending' && a.kind === 'calories' && a.delta < 0) a.status = 'superseded';
    // Report 3: automatic Ramadan Week-1 20-30% RT volume deload
    if (!prevRamadanEnabled && s.workoutPlan && !s.sessionAdjustment) {
      s.sessionAdjustment = {
        planId: s.workoutPlan.id,
        source: 'ramadan_week1_deload',
        setFactor: 0.75,
        loadFactor: 0.95,
        multiDay: true,
        startsOn: currDate,
        expiresAt: new Date(clockNow() + 7 * 86400000).toISOString(),
        reason: 'Ramadan Week-1 adaptation: working sets adjusted by 25% for safer energy pacing.'
      };
    }
  } else {
    const startStr = s.preferences?.eatingStart || '12:00';
    const [hh, mm] = startStr.split(':').map(Number);
    const savedIf = normalizeFastingPreset(s.preferences?.ifPreset ?? s.preferences?.fasting, '16_8');
    const wh = savedIf?.windowHours || 8;
    const endStr = `${String((hh + wh) % 24).padStart(2, '0')}:${String(mm || 0).padStart(2, '0')}`;
    s.fastingState = {
      ...(s.fastingState || {}),
      mode: s.preferences?.diet === 'intermittent_fasting' ? `if_${savedIf.preset}` : 'off',
      preset: s.preferences?.diet === 'intermittent_fasting' ? savedIf.preset : null,
      windowHours: s.preferences?.diet === 'intermittent_fasting' ? wh : null,
      phase: 'eating',
      startedAt: null,
      targetEndAt: null,
      windowStart: startStr,
      windowEnd: endStr
    };
    // Post-Eid Anti-Rhabdo Ramp when resuming after >= 14d gap
    if (prevRamadanEnabled && s.workoutPlan) {
      const lastWorkoutDate = (s.workoutLogs || []).reduce((mx, l) => !mx || l.date > mx ? l.date : mx, null);
      const layoffDays = lastWorkoutDate ? Math.round((Date.parse(currDate + 'T12:00:00Z') - Date.parse(lastWorkoutDate + 'T12:00:00Z')) / 86400000) : 0;
      if (layoffDays >= 14) {
        s.sessionAdjustment = {
          planId: s.workoutPlan.id,
          source: 'anti_rhabdo_ramp',
          code: 'ANTI_RHABDO_RAMP',
          setFactor: 0.6,
          loadFactor: 0.85,
          multiDay: true,
          startsOn: currDate,
          expiresAt: new Date(clockNow() + 7 * 86400000).toISOString(),
          reason: 'Post-layoff ramp-in (60% working sets for Week 1) protects muscle recovery after extended training pause.'
        };
      } else if (s.sessionAdjustment?.source === 'ramadan_week1_deload') {
        s.sessionAdjustment = null;
      }
    }
  }
  if (prevRamadanEnabled !== enabled && p.rebuildPlan !== false && (s.onboarding?.serviceTrack || 'nutrition_and_workouts') !== 'workouts_only' && activePlan(s)) {
    const prevPlan = activePlan(s);
    const hasLogsToday = (s.foodEntries || []).some(e => e.date === currDate);
    const effStart = hasLogsToday ? dateOffset(currDate, 1) : currDate;
    const liveProf = { ...effectiveProfileWithLiveAge(s.profile, currDate), weight: resolveEffectiveWeightKg(s) };
    let nextPlan;
    if (enabled && isRamadanActiveOnDate(s.ramadanMode, effStart)) {
      const proNow = isProForRoutine(s);
      const rpPayload = buildRoutinePayloadForState({ ...s, profile: liveProf }, { isRamadan: true, isPro: proNow, startDate: effStart }) || {
        slots: {},
        dailyDrinks: (s.routineMealProfile?.dailyDrinks || []).slice(0, proNow ? 8 : 3),
        autoFillGaps: true,
        startDate: effStart
      };
      try {
        const ramRes = buildCustomHybridMealPlan({ ...s, profile: liveProf }, { ...rpPayload, autoFillGaps: true, startDate: effStart }, { previewOnly: false, now: clockNow(), allowAutoOnly: true, recalculateTargets: true });
        if (ramRes.canCommit) {
          nextPlan = {
            id: `plan-${crypto.randomUUID()}`,
            start_date: ramRes.days[0]?.date || effStart,
            end_date: ramRes.days.at(-1)?.date || ramRes.endDate,
            source: s.routineMealProfile?.enabled ? 'user_hybrid_builder' : 'ramadan_schedule',
            autoFillGaps: true,
            profile: structuredClone(liveProf),
            preferences: structuredClone(s.preferences || {}),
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
    if (!nextPlan) {
      nextPlan = generateWeeklyPlanWithRoutine(s, liveProf, s.preferences, effStart, crypto.randomUUID(), s.nutritionAdjustment?.energy ?? null);
    }
    if (hasLogsToday && prevPlan) {
      const prevToday = prevPlan.days.find(d => d.date === currDate);
      if (prevToday) {
        nextPlan.days.pop();
        nextPlan.days.unshift(structuredClone(prevToday));
      }
    }
    nextPlan.start_date = nextPlan.days[0]?.date || effStart;
    nextPlan.effective_from = effStart;
    nextPlan.created_at = isoNow();
    nextPlan.parent_id = prevPlan.id;
    nextPlan.changeReason = enabled ? 'Ramadan meal schedule activated' : 'Standard meal schedule restored after Ramadan';
    migratePlanGroceryChecks(s, prevPlan.id, nextPlan.id, nextPlan.created_at);
    s.plans.push(nextPlan);
    s.active_plan_id = nextPlan.id;
  }
  return s;
}

export function handleVoluntaryFastModeCommand(s, p, currDate) {
  const enabled = boolean(p.enabled, 'enabled');
  const scheduleType = p.scheduleType != null ? String(p.scheduleType) : 'weekly_days';
  if (!['single_day', 'weekly_days'].includes(scheduleType)) {
    throw apiError('INVALID_FASTING_REQUEST', 'voluntary_fast_mode scheduleType must be single_day or weekly_days.', { status: 400 });
  }
  const iftarTime = p.iftarTime ?? s.voluntaryFastMode?.iftarTime ?? '18:05';
  const suhoorCutoffTime = p.suhoorCutoffTime ?? p.suhoorTime ?? s.voluntaryFastMode?.suhoorCutoffTime ?? '04:20';
  const workoutTiming = p.workoutTiming ?? s.voluntaryFastMode?.workoutTiming ?? 'post_iftar';
  if (!HHMM_RE.test(iftarTime) || !HHMM_RE.test(suhoorCutoffTime) || !['pre_iftar', 'post_iftar', 'post_taraweeh'].includes(workoutTiming)) {
    throw apiError('INVALID_RAMADAN_CONFIG', 'Voluntary fasting requires valid HH:mm iftar and suhoor times and workoutTiming.', { status: 400 });
  }
  const rawDates = Array.isArray(p.dates) ? p.dates : (scheduleType === 'single_day' && enabled ? [currDate] : []);
  if (rawDates.length > 14) throw apiError('INVALID_FASTING_REQUEST', 'Voluntary fasting dates list supports up to 14 dates.', { status: 400 });
  const cleanDates = [...new Set(rawDates.map(d => {
    if (!validDate(d)) throw apiError('INVALID_DATE', 'Invalid calendar date format; expected YYYY-MM-DD.', { status: 400, params: { field: 'dates' } });
    return d;
  }).filter(d => d >= currDate))].sort();
  const rawWeekdays = Array.isArray(p.weekdays) ? p.weekdays : [];
  const cleanWeekdays = [...new Set(rawWeekdays.map(w => integer(w, 0, 6, 'weekdays')))].sort((a, b) => a - b);
  if (enabled && scheduleType === 'single_day' && !cleanDates.length) throw apiError('INVALID_FASTING_REQUEST', 'Provide at least one upcoming date for single_day voluntary fasting.', { status: 400 });
  if (enabled && scheduleType === 'weekly_days' && !cleanWeekdays.length && !cleanDates.length) throw apiError('INVALID_FASTING_REQUEST', 'Select at least one weekday or date when enabling voluntary fasting.', { status: 400 });
  const diseases = new Set(s.profile.diseases || []);
  const idfDar = computeIdfDarRiskScore({
    diseases: s.profile.diseases || [],
    maternalStatus: s.profile.maternalStatus || 'none',
    age: s.profile.age,
    clinicalFlags: s.profile.clinicalFlags
  });
  if (enabled && idfDar.hardBlocked && p.physicianOverrideVerified !== true) {
    throw apiError('BLOCK_FAST_IDFDAR_HIGH', 'IDF-DAR clinical risk score (> 6.0) indicates dry fasting is high-risk without specialist medical clearance.', { status: 422, params: { idfDarScore: idfDar.score } });
  }
  const highRisk = isPregnantStatus(s.profile.maternalStatus) || s.profile.maternalStatus === 'breastfeeding' || diseases.has('diabetes') || diseases.has('diabetes_t1') || diseases.has('diabetes_t2') || diseases.has('kidney');
  if (enabled && highRisk && p.medicalClearanceAcknowledged !== true) {
    throw apiError('RAMADAN_MEDICAL_CLEARANCE_REQUIRED', 'Confirm medical clearance before enabling fasting mode with declared high-risk conditions.', { status: 400 });
  }
  s.voluntaryFastMode = { enabled, scheduleType, dates: cleanDates, weekdays: cleanWeekdays, iftarTime, suhoorCutoffTime, workoutTiming, medicalClearanceAcknowledged: p.medicalClearanceAcknowledged === true };
  if (!enabled && s.fastingState?.mode === 'voluntary_fast') {
    const startStr = s.preferences?.eatingStart || '12:00';
    const [hh, mm] = startStr.split(':').map(Number);
    const savedIf = normalizeFastingPreset(s.preferences?.ifPreset ?? s.preferences?.fasting, '16_8');
    const wh = savedIf?.windowHours || 8;
    const endStr = `${String((hh + wh) % 24).padStart(2, '0')}:${String(mm || 0).padStart(2, '0')}`;
    s.fastingState = {
      ...(s.fastingState || {}),
      mode: s.preferences?.diet === 'intermittent_fasting' ? `if_${savedIf.preset}` : 'off',
      preset: s.preferences?.diet === 'intermittent_fasting' ? savedIf.preset : null,
      windowHours: s.preferences?.diet === 'intermittent_fasting' ? wh : null,
      phase: 'eating',
      startedAt: null,
      targetEndAt: null,
      windowStart: startStr,
      windowEnd: endStr
    };
  }
  return s;
}

export function handleSeasonalFlexCommand(s, p, currDate) {
  const enabled = boolean(p.enabled, 'enabled');
  if (!enabled) {
    const prevFlex = s.seasonalFlex;
    if (prevFlex?.enabled && prevFlex.startDate && prevFlex.endDate && Array.isArray(s.flexDates)) {
      const postFeastDates = new Set((s.flexEvents || []).map(fe => fe.date));
      s.flexDates = s.flexDates.filter(d => !(d >= currDate && d >= prevFlex.startDate && d <= prevFlex.endDate && !postFeastDates.has(d)));
    }
    s.seasonalFlex = { enabled: false, dismissedAfterEndDate: p.dismissEidPrompt === true ? currDate : (s.seasonalFlex?.dismissedAfterEndDate || null), updatedAt: isoNow() };
  } else {
    const occasion = p.occasion != null ? String(p.occasion) : 'eid_fitr';
    if (!['eid_fitr', 'eid_adha', 'travel', 'custom'].includes(occasion)) throw apiError('VALIDATION_ERROR', 'occasion must be eid_fitr, eid_adha, travel, or custom.', { status: 400 });
    const endDate = p.endDate != null ? String(p.endDate) : dateOffset(currDate, 2);
    if (!validDate(endDate) || endDate < currDate || endDate > dateOffset(currDate, 7)) {
      throw apiError('INVALID_DATE_RANGE', 'Seasonal flex endDate must be between today and today + 7 days.', { status: 400 });
    }
    s.seasonalFlex = { enabled: true, occasion, startDate: currDate, endDate, calorieMode: 'maintenance', updatedAt: isoNow() };
    const flexSet = new Set(Array.isArray(s.flexDates) ? s.flexDates : []);
    for (let d = currDate; d <= endDate; d = dateOffset(d, 1)) flexSet.add(d);
    s.flexDates = [...flexSet].sort();
    for (const a of s.adaptations || []) if (a.status === 'pending' && a.kind === 'calories' && a.delta < 0) a.status = 'superseded';
  }
  return s;
}

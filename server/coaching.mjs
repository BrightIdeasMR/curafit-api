// Thin Cohesive Facade for CuraFit Coaching Domain Engine (SOLID Refactor)
/** @typedef {import('../types/coaching').AccountSnapshot} AccountSnapshot */
/** @typedef {import('../types/coaching').Adaptation} Adaptation */
import { settingsActions, applySettingsCommand } from './coaching-settings.mjs';
import { handleCoachingCommand } from '../coaching-journey.mjs';
import { clockNow } from './clock.mjs';
import { foodCommand, replaceMeal, replaceMealComponent, removeMealComponent } from './food.mjs';
import { reconcileSessions } from './training-state.mjs';
import { integer, number, boolean, plainRecord, MUSCLE_REGIONS } from '../coaching-shared.mjs';
import { saveCustomRecipe, deleteCustomRecipe, logCardioSession, deleteCardioSession, updateCycleSettings, logCycleEntry, computeCycleState } from './wellness-tools.mjs';
import { applyDiningOutLog, applyPostFeastRebalance } from './dining-out.mjs';
import { applyOpenWorkoutSession } from './workouts-adaptive-sessions.mjs';
import { applyPainTriage, applyPainT24hFollowup, applyDelayExerciseInSession, applyTodayOnlySwap, applyWorkoutEquipmentPrefs, applyMuscleRecoveryCalibrate, applyPreSessionClinicalGate } from './workout-session-actions.mjs';
import { applySaveCustomWorkoutPlan } from './custom-workout-builder.mjs';
import { applyCommitCustomMealPlan } from './custom-meal-builder.mjs';
import { apiError } from '../coaching-error.mjs';

import {
  number as _number,
  SUPPORTED_WELLNESS_CONDITIONS,
  SUPPORTED_MILD_INJURIES,
  today,
  empty,
  normalize,
  progressSummary,
  userTz,
  userToday,
  dateForLog,
  discardPending
} from './account-state.mjs';
import { dailyWaterTarget, resolveRestAndWorkoutWaterTargets, syncWaterLogTargetForDate } from './hydration-targets.mjs';
import { evaluateEligibility } from './clinical-eligibility.mjs';
import { previewPlan, generate, retargetPlan, previewClinicalProfile, syncNutritionPlanWithWorkoutSchedule } from './plan-lifecycle.mjs';
import { review, applyAdaptationCommand } from './adaptive-review.mjs';
import { handleProfileUpdateCommand, handleProfileClinicalUpdateCommand, handleBodyMeasurementCommand } from './commands/profile-clinical-commands.mjs';
import { handleFastingLogCommand, handleRamadanModeCommand, handleVoluntaryFastModeCommand, handleSeasonalFlexCommand } from './commands/fasting-ramadan-commands.mjs';
import {
  handleWorkoutLogCommand,
  handleAdHocExerciseCommand,
  handleSessionCommand,
  handleComebackRestartCommand,
  handleReplaceExerciseCommand,
  handleRescheduleCommand,
  handleConfirmScheduleCommand,
  handleConfirmHealthCommand
} from './commands/workout-log-commands.mjs';
import {
  handleRenewPlanCommand,
  handleWeightCommand,
  handleWaterCommand,
  handleFoodDailyTotalCommand,
  handleFoodFavoriteCommand,
  handleCopyMealCommand,
  handleGroceryToggleCommand,
  handleGroceryBatchToggleCommand,
  handleStreakFreezeCommand
} from './commands/nutrition-log-commands.mjs';

export {
  _number as number,
  SUPPORTED_WELLNESS_CONDITIONS,
  SUPPORTED_MILD_INJURIES,
  today,
  empty,
  normalize,
  dailyWaterTarget,
  resolveRestAndWorkoutWaterTargets,
  previewPlan,
  generate,
  review,
  retargetPlan,
  evaluateEligibility,
  progressSummary,
  previewClinicalProfile
};

const PRESERVE_PENDING_ACTIONS = new Set([
  'review', 'adaptation', 'timezone', 'notification_preferences', 'voice_coaching_preferences',
  'workout_ui_mode', 'profile_update', 'profile_clinical_update', 'food_favorite', 'grocery_toggle',
  'grocery_batch_toggle', 'fasting_log', 'ramadan_mode', 'voluntary_fast_mode', 'seasonal_flex',
  'cycle_gentle_session', 'body_measurement', 'streak_freeze', 'post_feast_rebalance',
  'open_workout_session', 'save_custom_workout_plan', 'commit_custom_meal_plan', 'pain_triage',
  'pain_t24h_followup', 'delay_exercise_in_session', 'today_only_swap', 'workout_equipment_prefs',
  'muscle_recovery_calibrate', 'pre_session_clinical_gate'
]);

const FOOD_COMMAND_ACTIONS = new Set([
  'food_entry', 'food_entry_batch', 'food_entry_update',
  'food_delete', 'food_complete', 'food_switch_to_entries'
]);

function handleRecoveryCheckinCommand(s, p, currDate) {
  for (const key of ['pain', 'illness', 'redFlags']) {
    if (typeof p[key] !== 'boolean') {
      throw apiError('RECOVERY_FLAGS_REQUIRED', 'Boolean flags pain, illness, and redFlags are required for recovery check-ins.', { status: 400 });
    }
  }
  const sorenessByRegion = {};
  for (const [key, v] of Object.entries(p.sorenessByRegion == null ? {} : plainRecord(p.sorenessByRegion, 'sorenessByRegion'))) {
    if (!Object.hasOwn(MUSCLE_REGIONS, key)) throw apiError('INVALID_MUSCLE_REGION', `Unknown muscle region key: ${key}.`, { status: 400, params: { region: key } });
    sorenessByRegion[key] = number(v, 0, 10, 'soreness');
  }
  const painRegions = p.painRegions || [];
  if (!Array.isArray(painRegions) || painRegions.some(r => typeof r !== 'string' || !Object.hasOwn(MUSCLE_REGIONS, r))) {
    throw apiError('INVALID_PAIN_REGIONS', 'painRegions must be an array of supported muscle region keys.', { status: 400 });
  }
  const c = {
    at: new Date(clockNow()).toISOString(),
    date: p.date ? dateForLog(p.date, s) : currDate,
    sleepHours: number(p.sleepHours, 0, 24, 'sleepHours'),
    sleepQuality: integer(p.sleepQuality, 1, 5, 'sleepQuality'),
    fatigue: integer(p.fatigue, 1, 5, 'fatigue'),
    stress: p.stress == null || p.stress === '' ? null : integer(p.stress, 1, 5, 'stress'),
    soreness: number(p.soreness ?? 0, 0, 10, 'soreness'),
    sorenessByRegion,
    painRegions,
    pain: p.pain || painRegions.length > 0,
    illness: p.illness,
    redFlags: p.redFlags
  };
  s.checkins = s.checkins.filter(x => x.date !== c.date);
  s.checkins.push(c);
  const keepGentleAdj = s.sessionAdjustment && ['comeback', 'cycle_gentle_session', 'ramadan_week1_deload', 'anti_rhabdo_ramp'].includes(s.sessionAdjustment.source) && Date.parse(s.sessionAdjustment.expiresAt) > clockNow() && !c.redFlags && !c.illness;
  if (!keepGentleAdj) s.sessionAdjustment = null;
  for (const day of s.workoutPlan?.days || []) {
    for (const exercise of day.exercises) {
      delete exercise.suggestedKg;
      delete exercise.progressionReason;
    }
  }
  return s;
}

export function command(input, action, p) {
  const s = normalize(input);
  if (action === 'generate') return generate(s, p);
  if (!s.profile) throw apiError('PROFILE_REQUIRED', 'Complete onboarding profile generation before running this command.', { status: 400 });
  if (['coaching_feedback', 'coaching_decision', 'coaching_outcome', 'coaching_ack'].includes(action)) {
    return handleCoachingCommand(s, action, p, clockNow());
  }
  const tz = userTz(s), currDate = userToday(s);
  if (settingsActions.has(action)) {
    const result = applySettingsCommand(s, action, p);
    if (['steps', 'activity'].includes(action)) syncWaterLogTargetForDate(result, p?.date || currDate);
    result.lastReview = null;
    if (['steps', 'activity'].includes(action) && p?.preservePending !== true) discardPending(result);
    return result;
  }
  if (action !== 'review') s.lastReview = null;
  if (!PRESERVE_PENDING_ACTIONS.has(action)) discardPending(s);
  if (FOOD_COMMAND_ACTIONS.has(action)) return foodCommand(s, action, p);

  switch (action) {
    case 'confirm_schedule': return handleConfirmScheduleCommand(s, p, currDate);
    case 'confirm_health': return handleConfirmHealthCommand(s, p);
    case 'replace_meal': return replaceMeal(s, p);
    case 'replace_meal_component': return replaceMealComponent(s, p);
    case 'remove_meal_component': return removeMealComponent(s, p);
    case 'renew_plan': return handleRenewPlanCommand(s, p, currDate);
    case 'weight': return handleWeightCommand(s, p, currDate);
    case 'water': return handleWaterCommand(s, p, tz);
    case 'food': return handleFoodDailyTotalCommand(s, p);
    case 'recovery': return handleRecoveryCheckinCommand(s, p, currDate);
    case 'workout': return handleWorkoutLogCommand(s, p, tz, currDate);
    case 'ad_hoc_exercise': return handleAdHocExerciseCommand(s, p, tz, currDate);
    case 'workout_delete': {
      const idx = (s.workoutLogs || []).findIndex(l => p.id ? l.id === p.id : (l.date === p.date && l.exerciseId === p.exerciseId && (p.dayIndex == null || l.dayIndex === Number(p.dayIndex))));
      if (idx < 0) throw apiError('WORKOUT_LOG_NOT_FOUND', 'The specified workout log was not found.', { status: 404, params: { logId: String(p.id || p.exerciseId || '') } });
      s.workoutLogs.splice(idx, 1);
      reconcileSessions(s);
      return s;
    }
    case 'session_delete': {
      const idx = (s.sessions || []).findIndex(x => p.id ? x.id === p.id : (x.date === p.date && x.dayIndex === Number(p.dayIndex)));
      if (idx < 0) throw apiError('SESSION_NOT_FOUND', 'The specified workout session was not found.', { status: 404, params: { sessionId: String(p.id || '') } });
      const removed = s.sessions[idx];
      s.sessions.splice(idx, 1);
      if (p.deleteWorkouts === true && removed) {
        s.workoutLogs = (s.workoutLogs || []).filter(l => !(l.date === removed.date && l.dayIndex === removed.dayIndex));
      }
      reconcileSessions(s);
      return s;
    }
    case 'workout_ui_mode': {
      if (!['simple', 'pro'].includes(p.mode)) throw apiError('INVALID_WORKOUT_UI_MODE', 'workoutUiMode must be simple or pro.', { status: 400 });
      s.profile.workoutUiMode = p.mode;
      return s;
    }
    case 'profile_update': return handleProfileUpdateCommand(s, p);
    case 'profile_clinical_update': return handleProfileClinicalUpdateCommand(s, p, currDate);
    case 'dining_out_log': { applyDiningOutLog(s, p); return s; }
    case 'post_feast_rebalance': { applyPostFeastRebalance(s, p); return s; }
    case 'open_workout_session': { applyOpenWorkoutSession(s, p, clockNow()); syncWaterLogTargetForDate(s, p?.date || currDate); return s; }
    case 'comeback_restart': return handleComebackRestartCommand(s, p, currDate);
    case 'food_favorite': return handleFoodFavoriteCommand(s, p);
    case 'copy_meal': return handleCopyMealCommand(s, p, currDate);
    case 'grocery_toggle': return handleGroceryToggleCommand(s, p);
    case 'grocery_batch_toggle': return handleGroceryBatchToggleCommand(s, p);
    case 'fasting_log': return handleFastingLogCommand(s, p, tz, currDate);
    case 'ramadan_mode': return handleRamadanModeCommand(s, p, currDate);
    case 'voluntary_fast_mode': return handleVoluntaryFastModeCommand(s, p, currDate);
    case 'body_measurement': return handleBodyMeasurementCommand(s, p, currDate);
    case 'streak_freeze': return handleStreakFreezeCommand(s, p, currDate);
    case 'recipe_save': { saveCustomRecipe(s, p); return s; }
    case 'recipe_delete': { deleteCustomRecipe(s, p); return s; }
    case 'cardio_log': { const rec = logCardioSession(s, p); syncWaterLogTargetForDate(s, rec.date); return s; }
    case 'cardio_delete': { deleteCardioSession(s, p); syncWaterLogTargetForDate(s, currDate); return s; }
    case 'cycle_settings': { updateCycleSettings(s, p); return s; }
    case 'cycle_log': {
      logCycleEntry(s, p);
      if (computeCycleState(s, clockNow()).waterRetentionLikely) {
        for (const a of s.adaptations || []) if (a.status === 'pending' && a.kind === 'calories' && a.delta < 0) a.status = 'superseded';
      }
      return s;
    }
    case 'cycle_gentle_session': {
      if (s.profile.sex !== 'female') throw apiError('CYCLE_TRACKING_UNAVAILABLE', 'Cycle-aware training adjustments are only available for female profiles.', { status: 403 });
      const enabled = boolean(p.enabled, 'enabled');
      if (enabled && s.workoutPlan) {
        s.sessionAdjustment = {
          planId: s.workoutPlan.id,
          source: 'cycle_gentle_session',
          setFactor: 0.8,
          regions: [],
          expiresAt: new Date(clockNow() + 86400000).toISOString(),
          reason: 'Cycle comfort adjustment active (0.8x working sets for 24 hours).'
        };
      } else if (!enabled && s.sessionAdjustment?.source === 'cycle_gentle_session') {
        s.sessionAdjustment = null;
      }
      return s;
    }
    case 'seasonal_flex': return handleSeasonalFlexCommand(s, p, currDate);
    case 'session': return handleSessionCommand(s, p, currDate);
    case 'save_custom_workout_plan': { applySaveCustomWorkoutPlan(s, p, clockNow()); syncNutritionPlanWithWorkoutSchedule(s, currDate, 'Custom workout schedule saved'); return s; }
    case 'commit_custom_meal_plan': { applyCommitCustomMealPlan(s, p, clockNow()); return s; }
    case 'replace_exercise': return handleReplaceExerciseCommand(s, p);
    case 'reschedule': return handleRescheduleCommand(s, p, currDate);
    case 'review': return review(s);
    case 'adaptation': return applyAdaptationCommand(s, p, tz, currDate);
    case 'pain_triage': { applyPainTriage(s, p, clockNow()); return s; }
    case 'pain_t24h_followup': { applyPainT24hFollowup(s, p, clockNow()); return s; }
    case 'delay_exercise_in_session': { applyDelayExerciseInSession(s, p, clockNow()); return s; }
    case 'today_only_swap': { applyTodayOnlySwap(s, p, clockNow()); return s; }
    case 'workout_equipment_prefs': { applyWorkoutEquipmentPrefs(s, p); return s; }
    case 'muscle_recovery_calibrate': { applyMuscleRecoveryCalibrate(s, p, clockNow()); return s; }
    case 'pre_session_clinical_gate': { applyPreSessionClinicalGate(s, p); return s; }
    default: throw apiError('UNKNOWN_COMMAND_ACTION', 'Unsupported command action.', { status: 400, params: { action } });
  }
}

/** @typedef {import('../types/coaching').AccountSnapshot} AccountSnapshot */
import { clockNow, clockDate, clockTimeZone } from './clock.mjs';
import { FREE_FEATURES } from './subscriptions.mjs';
import { workoutSafetyIssues } from './workouts.mjs';
import { hasPerformanceDrop, workoutProgressionSummary } from './recovery.mjs';
import { activePlan } from './food.mjs';
import { ensureTrainingState, reconcileSessions } from './training-state.mjs';
import { dailyWaterTarget } from './hydration-targets.mjs';
import {
  localDate,
  dateOffset,
  dateForLog as validateLogDate,
  number,
  SUPPORTED_WELLNESS_CONDITIONS,
  SUPPORTED_WORKOUT_INJURIES,
  effectiveProfileWithLiveAge,
  resolveEffectiveWeightKg
} from '../coaching-shared.mjs';

export { number, SUPPORTED_WELLNESS_CONDITIONS };
export const today = clockDate;
export const SUPPORTED_MILD_INJURIES = new Set(SUPPORTED_WORKOUT_INJURIES);

export const userTz = s => s?.profile?.timezone || clockTimeZone() || 'Africa/Cairo';
export const userToday = s => localDate(clockNow(), userTz(s));
export const dateForLog = (date, s) => validateLogDate(date, clockNow(), userTz(s));
export const isRamadanActiveOnDate = (rm, d) => Boolean(rm?.enabled && !(rm.startDate && d && d < rm.startDate) && !(rm.endDate && d && d > rm.endDate));
export const discardPending = s => {
  for (const a of s.adaptations) if (a.status === 'pending') a.status = 'superseded';
};

export const empty = () => ({
  schemaVersion: 3,
  revision: 0,
  profile: null,
  preferences: null,
  onboarding: null,
  plans: [],
  planRefs: [],
  workoutPlan: null,
  foodLogs: [],
  foodEntries: [],
  waterLogs: [],
  weights: [],
  activityLogs: [],
  workoutLogs: [],
  sessions: [],
  checkins: [],
  adaptations: [],
  history: [],
  coachingCases: [],
  coachingFeedback: [],
  foodFavorites: [],
  groceryChecks: {},
  fastingState: { mode: 'off', phase: 'eating', windowStart: '12:00', windowEnd: '20:00', startedAt: null, targetEndAt: null, streakDays: 0 },
  ramadanMode: { enabled: false, iftarTime: '18:05', suhoorCutoffTime: '04:20', workoutTiming: 'post_iftar', medicalClearanceAcknowledged: false, endDate: null },
  bodyMeasurements: [],
  streakFreezes: [],
  flexEvents: [],
  openWorkoutSessions: [],
  todayWorkoutOverrides: {},
  coachingPause: null,
  notificationPreferences: {
    dailyReminder: true,
    workoutReminder: true,
    waterReminder: true,
    weeklyReviewReminder: true,
    mealReminders: false,
    fastingReminder: false,
    ramadanSuhoorReminder: false,
    exemptSuhoorFromQuietHours: false,
    streakSaverReminder: true,
    challengeNotifications: true,
    specialistNotesReminder: true,
    preferredWorkoutReminderMinutesBefore: 30,
    quietHoursStart: '22:00',
    quietHoursEnd: '08:00',
    channels: ['in_app']
  },
  voiceCoachingPreferences: { enabled: true, dialect: 'auto' },
  entitlements: { tier: 'free', status: 'none', features: [...FREE_FEATURES], updatedAt: null }
});

export function normalize(s) {
  for (const key of [
    'plans', 'workoutPlanRefs', 'planRefs', 'foodEntries', 'waterLogs', 'weights',
    'activityLogs', 'workoutLogs', 'sessions', 'foodLogs', 'checkins', 'adaptations',
    'history', 'coachingCases', 'coachingFeedback', 'foodFavorites', 'bodyMeasurements',
    'streakFreezes', 'flexEvents', 'openWorkoutSessions', 'customRecipes', 'cardioLogs', 'cycleLogs'
  ]) {
    s[key] ||= [];
  }
  s.groceryChecks ||= {};
  s.todayWorkoutOverrides ||= {};
  if (s.coachingPause === undefined) s.coachingPause = null;
  s.fastingState ||= { mode: 'off', phase: 'eating', windowStart: '12:00', windowEnd: '20:00', startedAt: null, targetEndAt: null, streakDays: 0 };
  s.ramadanMode ||= { enabled: false, iftarTime: '18:05', suhoorCutoffTime: '04:20', workoutTiming: 'post_iftar', medicalClearanceAcknowledged: false, endDate: null };
  s.notificationPreferences = {
    dailyReminder: true,
    workoutReminder: true,
    waterReminder: true,
    weeklyReviewReminder: true,
    mealReminders: false,
    fastingReminder: false,
    ramadanSuhoorReminder: false,
    exemptSuhoorFromQuietHours: false,
    streakSaverReminder: true,
    challengeNotifications: true,
    specialistNotesReminder: true,
    preferredWorkoutReminderMinutesBefore: 30,
    quietHoursStart: '22:00',
    quietHoursEnd: '08:00',
    channels: ['in_app'],
    ...(s.notificationPreferences || {})
  };
  s.voiceCoachingPreferences = { enabled: true, dialect: 'auto', ...(s.voiceCoachingPreferences || {}) };
  s.entitlements ||= { tier: 'free', status: 'none', features: [...FREE_FEATURES], updatedAt: null };
  s.schemaVersion = 3;
  let reopened = false;
  for (const log of s.foodLogs) {
    if (log.source === 'entries' && log.completionPolicy !== 1) {
      log.legacyCompletion = !!log.complete;
      log.complete = false;
      log.completionPolicy = 1;
      log.confirmedAt = null;
      reopened = true;
    }
  }
  if (reopened) {
    for (const a of s.adaptations) if (a.status === 'pending') a.status = 'superseded';
    s.lastReview = null;
  }
  if (s.profile?.birthDate) {
    s.profile = effectiveProfileWithLiveAge(s.profile, localDate(clockNow(), s.profile.timezone || 'Africa/Cairo'));
  }
  s.workoutSafetyIssues = workoutSafetyIssues(s);
  if (s.workoutSafetyIssues.length) {
    for (const a of s.adaptations) if (a.status === 'pending') a.status = 'superseded';
    for (const day of s.workoutPlan.days) {
      for (const exercise of day.exercises) {
        delete exercise.suggestedKg;
        delete exercise.progressionReason;
        delete exercise.suggestionAt;
      }
    }
  }
  const nowMs = clockNow();
  for (const day of s.workoutPlan?.days || []) {
    for (const exercise of day.exercises || []) {
      if (exercise.suggestedKg != null && exercise.suggestionAt && Number.isFinite(Date.parse(exercise.suggestionAt)) && (nowMs - Date.parse(exercise.suggestionAt)) > 14 * 86400000) {
        delete exercise.suggestedKg;
        delete exercise.suggestedRepMin;
        delete exercise.progressionReason;
        delete exercise.suggestionAt;
      }
    }
  }
  ensureTrainingState(s);
  reconcileSessions(s);
  return s;
}

export function resolveEffectiveNutritionContextStart(s, end) {
  const raw = s?.nutritionContextStartedOn || null;
  if (!raw || raw <= end) return raw;
  if (s?.nutritionAdjustment?.effectiveFrom === raw) return raw;
  const curPlan = activePlan(s);
  if (curPlan?.effective_from === raw && curPlan.parent_id) {
    const prevPlan = (s?.plans || []).find(p => p.id === curPlan.parent_id) || null;
    if (prevPlan) {
      const prevGoal = prevPlan.targets?.goal || s?.history?.filter(h => h.kind === 'profile').at(-1)?.profile?.goal || null;
      const curGoal = curPlan.targets?.goal || s?.profile?.goal || null;
      const energyDelta = (prevPlan.targets?.energy != null && curPlan.targets?.energy != null)
        ? Math.abs(Number(curPlan.targets.energy) - Number(prevPlan.targets.energy))
        : 0;
      if ((prevGoal && curGoal && prevGoal !== curGoal) || energyDelta >= 100) {
        return raw;
      }
    }
  }
  const journeyStart = s?.onboarding?.journeyStartedOn || null;
  if (journeyStart) return journeyStart <= end ? journeyStart : end;
  return null;
}

export function progressSummary(s) {
  const tz = userTz(s), end = userToday(s), start14 = dateOffset(end, -13), mid7 = dateOffset(end, -6);
  const contextStart = resolveEffectiveNutritionContextStart(s, end);
  const w14 = [...new Map((s.weights || []).filter(x => x.date >= start14 && x.date <= end && (!contextStart || x.date >= contextStart)).map(x => [x.date, x])).values()];
  const prev7 = w14.filter(x => x.date < mid7), curr7 = w14.filter(x => x.date >= mid7);
  const avg = arr => arr.length ? Math.round(arr.reduce((sum, x) => sum + x.kg, 0) / arr.length * 100) / 100 : null;
  const prevAvg = avg(prev7), currAvg = avg(curr7);
  const weeklyChangePct = prevAvg && currAvg ? Math.round((currAvg - prevAvg) / prevAvg * 10000) / 100 : null;
  const flexSet = new Set(Array.isArray(s.flexDates) ? s.flexDates : []);
  const food14 = (s.foodLogs || []).filter(x => x.complete && x.energy > 0 && x.date >= start14 && x.date <= end && (!contextStart || x.date >= contextStart) && !flexSet.has(x.date));
  const completeFood14 = [...new Map(food14.map(x => [x.date, x])).values()].length;
  const adherentCompleteFood14 = [...new Map(food14.filter(x => x.adherence >= 80).map(x => [x.date, x])).values()].length;
  const sessions14 = (s.sessions || []).filter(x => x.date >= start14 && x.date <= end);
  const perfDrop = hasPerformanceDrop(s.workoutLogs || [], clockNow(), tz);
  const workoutInsights = workoutProgressionSummary(s.workoutPlan, s.workoutLogs || [], clockNow(), tz);
  const wTarget = dailyWaterTarget(s, end);
  const water14 = (s.waterLogs || []).filter(x => x.date >= start14 && x.date <= end);
  const todayWater = (s.waterLogs || []).find(x => x.date === end);
  return {
    windowStart: start14,
    windowEnd: end,
    timezone: tz,
    reviewScope: 'system_generated_guidance',
    weightTrend: {
      measurements14d: w14.length,
      previous7dCount: prev7.length,
      current7dCount: curr7.length,
      previous7dAvgKg: prevAvg,
      current7dAvgKg: currAvg,
      weeklyChangePct,
      note: 'Adaptive nutrition evaluates 7-day rolling averages across two weeks rather than single daily scale fluctuations.'
    },
    foodCompleteness: {
      completeDays14d: completeFood14,
      adherentCompleteDays14d: adherentCompleteFood14,
      requiredDays14d: 10,
      sufficientForCalorieReview: adherentCompleteFood14 >= 10 && prev7.length >= 3 && curr7.length >= 3,
      contextStartDate: contextStart,
      resetsTomorrow: Boolean(contextStart && contextStart > end)
    },
    hydration: {
      todayCups: todayWater?.cups || 0,
      targetCups: wTarget.targetCups,
      todayLiters: Math.round((todayWater?.cups || 0) * 0.25 * 100) / 100,
      targetLiters: wTarget.liters,
      targetMl: wTarget.targetMl,
      isWorkoutDay: wTarget.isWorkoutDay,
      boostMl: wTarget.boostMl,
      boostReason: wTarget.boostReason,
      clinicianGuided: wTarget.clinicianGuided,
      guidanceCodes: wTarget.guidanceCodes,
      bonuses: wTarget.bonuses,
      loggedDays14d: water14.length,
      adherentDays14d: water14.filter(x => x.cups >= Math.ceil((x.targetCups || wTarget.targetCups) * 0.8)).length
    },
    hydrationSummary: {
      todayCups: todayWater?.cups || 0,
      targetCups: wTarget.targetCups,
      todayLiters: Math.round((todayWater?.cups || 0) * 0.25 * 100) / 100,
      targetLiters: wTarget.liters,
      targetMl: wTarget.targetMl,
      isWorkoutDay: wTarget.isWorkoutDay,
      boostMl: wTarget.boostMl,
      boostReason: wTarget.boostReason,
      clinicianGuided: wTarget.clinicianGuided,
      guidanceCodes: wTarget.guidanceCodes,
      bonuses: wTarget.bonuses,
      loggedDays14d: water14.length,
      adherentDays14d: water14.filter(x => x.cups >= Math.ceil((x.targetCups || wTarget.targetCups) * 0.8)).length
    },
    workoutSummary: {
      completed14d: sessions14.filter(x => x.status === 'completed').length,
      partial14d: sessions14.filter(x => x.status === 'partial').length,
      missed14d: sessions14.filter(x => x.status === 'missed').length,
      performanceDrop: perfDrop,
      insights: workoutInsights
    }
  };
}

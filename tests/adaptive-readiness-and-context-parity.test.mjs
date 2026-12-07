import test from 'node:test';
import assert from 'node:assert/strict';
import {
  empty,
  generate,
  command,
  progressSummary
} from '../server/coaching.mjs';
import { activePlan, plannedEnergyForDate } from '../server/food.mjs';
import { withClock } from '../server/clock.mjs';
import { dateOffset, localDate } from '../coaching-shared.mjs';
import { personalBrief } from '../personal-brief.mjs';
import { firstWeekMessages } from '../first-week-messages.mjs';

const BASE_DRAFT = {
  name: 'Test Athlete',
  age: 29,
  sex: 'male',
  weight: 70,
  height: 178,
  goal: 'muscle_gain',
  targetWeight: 75,
  goalPace: 'moderate',
  activity: 'sedentary',
  serviceTrack: 'nutrition_and_workouts',
  workoutLocation: 'gym_only',
  workoutDays: [0, 2, 4, 6],
  fitnessLevel: 'intermediate',
  sessionDuration: 45,
  dietType: 'balanced',
  mealsCount: 4,
  budget: 'medium',
  region: 'egypt',
  diseases: [],
  injuries: ['none'],
  allergies: [],
  excludedGroups: [],
  healthConfirmed: true,
  parqRedFlag: false
};

test('preference-only update_profile_clinical preserves nutritionContextStartedOn, readiness counts, and preserved today targets', () => {
  const day1Ms = Date.parse('2026-12-01T12:00:00Z');
  const day7Ms = Date.parse('2026-12-07T12:00:00Z');

  let s = withClock(day1Ms, () => generate(empty(), BASE_DRAFT, 'ctx-parity-seed'));
  const day1 = localDate(day1Ms, s.profile.timezone);
  const origTargets = structuredClone(activePlan(s).targets);
  assert.equal(s.nutritionContextStartedOn, day1);

  withClock(day7Ms, () => {
    const day7 = localDate(day7Ms, s.profile.timezone);
    // Log 3 prior complete adherent days plus 2 weights in the last 7 days
    for (const offset of [-6, -3, -2]) {
      const d = dateOffset(day7, offset);
      s = command(s, 'food', { date: d, complete: true, energy: origTargets.energy, protein: origTargets.protein });
    }
    s = command(s, 'weight', { date: dateOffset(day7, -5), kg: 70.5 });
    s = command(s, 'weight', { date: dateOffset(day7, -1), kg: 70.7 });

    // Log every planned meal for today (day7), then confirm day7
    const todayPlanMeals = activePlan(s).days.find(d => d.date === day7)?.meals || [];
    for (const m of todayPlanMeals) {
      s = command(s, 'food_entry', { date: day7, slot: m.slot, source: 'planned', mealId: m.id, quantity: 1 });
    }
    s = command(s, 'food_complete', { date: day7, complete: true });

    // Preference-only clinical update (preserve_logged_today triggers effective_from = tomorrow)
    s = command(s, 'profile_clinical_update', {
      unitSystem: 'metric',
      region: 'levant',
      budget: 'high',
      mealsCount: 4,
      batchPrepMode: true,
      excludedGroups: ['legumes'],
      weightKg: 70.7
    });

    assert.equal(s.lastPropagationSummary.todayRefreshMode, 'preserve_logged_today');
    assert.equal(s.nutritionContextStartedOn, day1);

    const activeDay7 = activePlan(s).days.find(d => d.date === day7);
    assert.equal(activeDay7.targets.energy, origTargets.energy);
    assert.equal(activeDay7.targets.protein, origTargets.protein);
    assert.equal(plannedEnergyForDate(s, day7), origTargets.energy);

    const ps = progressSummary(s);
    assert.equal(ps.foodCompleteness.contextStartDate, day1);
    assert.equal(ps.foodCompleteness.resetsTomorrow, false);
    assert.equal(ps.foodCompleteness.completeDays14d, 4);
    assert.equal(ps.foodCompleteness.adherentCompleteDays14d, 4);
    assert.equal(ps.weightTrend.measurements14d, 3);
    assert.equal(ps.weightTrend.previous7dCount, 0);
    assert.equal(ps.weightTrend.current7dCount, 3);
  });
});

test('material regime change resets nutritionContextStartedOn and unlogged_slots_today syncs unconfirmed today plannedEnergy', () => {
  const day1Ms = Date.parse('2026-12-01T12:00:00Z');
  const day5Ms = Date.parse('2026-12-05T12:00:00Z');

  let s = withClock(day1Ms, () => generate(empty(), BASE_DRAFT, 'material-reset-seed'));
  withClock(day5Ms, () => {
    const day5 = localDate(day5Ms, s.profile.timezone);
    // Log only one manual entry so todayRefreshMode becomes unlogged_slots_today
    s = command(s, 'food_entry', {
      date: day5,
      slot: 'snack',
      source: 'manual',
      name: 'Apple Snack',
      energy: 95,
      protein: 1,
      carbs: 25,
      fat: 0
    });

    s = command(s, 'profile_clinical_update', {
      goal: 'lose',
      targetWeight: 66
    });

    const todayPlan = activePlan(s).days.find(d => d.date === day5);
    const todayLog = s.foodLogs.find(d => d.date === day5);
    assert.equal(s.lastPropagationSummary.todayRefreshMode, 'unlogged_slots_today');
    assert.equal(s.nutritionContextStartedOn, day5);
    assert.equal(todayLog.plannedEnergy, todayPlan.targets.energy);
  });
});

test('same-regime generate on existing account preserves nutritionContextStartedOn; goal change resets it', () => {
  const day1Ms = Date.parse('2026-12-01T12:00:00Z');
  const day4Ms = Date.parse('2026-12-04T12:00:00Z');

  let s = withClock(day1Ms, () => generate(empty(), BASE_DRAFT, 'regen-seed'));
  const day1 = localDate(day1Ms, s.profile.timezone);

  withClock(day4Ms, () => {
    s = generate(s, { ...BASE_DRAFT, region: 'gulf', budget: 'high', overwriteExisting: true }, 'regen-seed-2');
    assert.equal(s.nutritionContextStartedOn, day1);

    const day4 = localDate(day4Ms, s.profile.timezone);
    s = generate(s, { ...BASE_DRAFT, goal: 'lose', targetWeight: 65, overwriteExisting: true }, 'regen-seed-3');
    assert.equal(s.nutritionContextStartedOn, day4);
  });
});

test('corrupted future nutritionContextStartedOn self-heals while legitimate tomorrow calorie adaptation honors resetsTomorrow', () => {
  const day7Ms = Date.parse('2026-12-07T12:00:00Z');
  let s = withClock(day7Ms, () => {
    let state = generate(empty(), BASE_DRAFT, 'heal-seed');
    const today = localDate(day7Ms, state.profile.timezone);
    const tomorrow = dateOffset(today, 1);
    const target = activePlan(state).targets.energy;

    state.onboarding.journeyStartedOn = dateOffset(today, -6);
    state.foodLogs = [
      { date: dateOffset(today, -3), complete: true, energy: target, adherence: 100 },
      { date: today, complete: true, energy: target, adherence: 100 }
    ];
    state.weights = [
      { date: dateOffset(today, -5), kg: 70.5 },
      { date: dateOffset(today, -1), kg: 70.7 }
    ];

    // Corrupted future context date with no material regime transition
    state.nutritionContextStartedOn = tomorrow;
    const healed = progressSummary(state);
    assert.equal(healed.foodCompleteness.contextStartDate, dateOffset(today, -6));
    assert.equal(healed.foodCompleteness.resetsTomorrow, false);
    assert.equal(healed.foodCompleteness.completeDays14d, 2);
    assert.equal(healed.foodCompleteness.adherentCompleteDays14d, 2);
    assert.equal(healed.weightTrend.measurements14d, 2);

    // Genuine scheduled tomorrow-effective calorie adaptation
    state.nutritionAdjustment = { energy: target - 150, protein: 140, effectiveFrom: tomorrow, reason: 'review' };
    const futureReset = progressSummary(state);
    assert.equal(futureReset.foodCompleteness.contextStartDate, tomorrow);
    assert.equal(futureReset.foodCompleteness.resetsTomorrow, true);
    assert.equal(futureReset.foodCompleteness.completeDays14d, 0);
    return state;
  });
  assert.ok(s);
});

test('personalBrief and firstWeekMessages emit BRIEF_ACTION_VIEW_DIARY when food day is already confirmed', () => {
  const day1Ms = Date.parse('2026-12-01T12:00:00Z');
  const day6Ms = Date.parse('2026-12-06T12:00:00Z');

  withClock(day6Ms, () => {
    const start = localDate(day1Ms, 'Africa/Cairo');
    const today = localDate(day6Ms, 'Africa/Cairo');
    let s = generate(empty(), BASE_DRAFT, 'brief-confirm-seed');
    s.onboarding.journeyStartedOn = start;
    const target = activePlan(s).targets;
    s.foodLogs = [{ date: today, complete: true, energy: target.energy, protein: target.protein - 10, knownProtein: target.protein - 10, adherence: 100 }];

    const notes = firstWeekMessages(s, today, personalBrief(s, today));
    const nutritionNote = notes.find(n => n.role === 'nutrition');
    assert.ok(nutritionNote);
    assert.ok(['BRIEF_FOOD_COMPLETE', 'BRIEF_PROTEIN_STATUS'].includes(nutritionNote.code));
    assert.equal(nutritionNote.actionCode, 'BRIEF_ACTION_VIEW_DIARY');
  });
});

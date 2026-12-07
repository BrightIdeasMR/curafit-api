import test from 'node:test';
import assert from 'node:assert/strict';
import {
  empty,
  command,
  previewClinicalProfile
} from '../server/coaching.mjs';
import {
  buildCustomHybridMealPlan,
  getQuickRoutineStaples
} from '../server/custom-meal-builder.mjs';
import { resolveDailyDrink } from '../server/routine-meal-helpers.mjs';
import { getDiningOutOptions } from '../server/dining-out.mjs';
import { expandedKeys } from '../planner-exclusions.mjs';
import { activePlan } from '../server/food.mjs';

function createBaselineAccount(overrides = {}) {
  const s = empty();
  const next = command(s, 'generate', {
    name: 'Mohamed',
    age: 30,
    sex: 'male',
    weight: 85,
    height: 178,
    goal: 'lose',
    targetWeight: 78,
    goalPace: 'moderate',
    activity: 'moderate',
    serviceTrack: 'nutrition_and_workouts',
    workoutLocation: 'gym_only',
    workoutDays: [0, 2, 4],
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
    parqRedFlag: false,
    ...overrides
  });
  next.entitlements = {
    tier: 'pro',
    status: 'active',
    features: ['core_nutrition', 'custom_meal_plan_builder'],
    updatedAt: new Date().toISOString()
  };
  return next;
}

function planIngredientKeys(plan) {
  return (plan?.days || []).flatMap(day =>
    (day.meals || []).flatMap(m => (m.snapshot?.ingredients || []).map(i => i.key))
  );
}

test('Build 24 P0 repro: excluding legumes with a manual snack logged today immediately refreshes all unlogged Today planned meals', () => {
  let s = createBaselineAccount();
  const initialPlan = activePlan(s);
  const today = initialPlan.days[0].date;

  // Log a manual food entry today (no mealId)
  s = command(s, 'food_entry', {
    date: today,
    slot: 'snack',
    source: 'manual',
    name: 'Greek Yogurt Snack',
    energy: 120,
    protein: 10,
    carbs: 12,
    fat: 3
  });

  const prev = previewClinicalProfile(s, { excludedGroups: ['legumes'] });
  assert.equal(prev.preserveToday, true);
  assert.equal(prev.todayRefreshMode, 'unlogged_slots_today');
  assert.equal(prev.loggedTodaySlotsCount, 0);
  assert.equal(prev.effectiveFrom, today);

  const updated = command(s, 'profile_clinical_update', { excludedGroups: ['legumes'] });
  const newPlan = activePlan(updated);
  const newToday = newPlan.days.find(d => d.date === today);
  assert.ok(newToday);
  const todayKeys = (newToday.meals || []).flatMap(m => (m.snapshot?.ingredients || []).map(i => i.key));
  const forbiddenLegumeKeys = new Set(['fava', 'lentils', 'chickpeas', 'kidney', 'whitebeans', 'soybeans', 'peas', 'falafel']);
  for (const key of todayKeys) {
    assert.equal(forbiddenLegumeKeys.has(key), false, `Forbidden legume key '${key}' leaked into Today!`);
  }
  assert.equal(updated.lastPropagationSummary.todayRefreshMode, 'unlogged_slots_today');
  assert.equal(updated.lastPropagationSummary.preservedLoggedSlotsCount, 0);
  assert.ok(updated.lastPropagationSummary.refreshedTodaySlotsCount >= 3);
  assert.ok(updated.lastCalibrationEvents.some(e => e.code === 'TODAY_UNLOGGED_SLOTS_REFRESHED'));
});

test('Smart Slot-Level Today Refresh preserves logged planned Breakfast ID while regenerating unlogged Today slots and recomputing day.summary', () => {
  let s = createBaselineAccount();
  const initialPlan = activePlan(s);
  const todayDay = initialPlan.days[0];
  const today = todayDay.date;
  const breakfastMeal = todayDay.meals.find(m => m.slot === 'breakfast');
  assert.ok(breakfastMeal);

  // Log the planned breakfast
  s = command(s, 'food_entry', {
    date: today,
    slot: 'breakfast',
    source: 'planned',
    mealId: breakfastMeal.id,
    quantity: 1
  });

  const prev = previewClinicalProfile(s, { excludedGroups: ['legumes', 'white_flour'] });
  assert.equal(prev.loggedTodaySlotsCount, 1);
  assert.equal(prev.todayRefreshMode, 'unlogged_slots_today');

  const updated = command(s, 'profile_clinical_update', { excludedGroups: ['legumes', 'white_flour'] });
  const updatedToday = activePlan(updated).days.find(d => d.date === today);
  assert.ok(updatedToday);

  // Logged Breakfast keeps exact id
  const preservedBk = updatedToday.meals.find(m => m.id === breakfastMeal.id);
  assert.ok(preservedBk, 'Logged planned Breakfast must retain its original meal ID');

  // Unlogged Lunch/Dinner/Snack must be newly compliant (zero white flour / legumes)
  const unloggedMeals = updatedToday.meals.filter(m => m.id !== breakfastMeal.id);
  assert.ok(unloggedMeals.length >= 2);
  const unloggedKeys = unloggedMeals.flatMap(m => (m.snapshot?.ingredients || []).map(i => i.key));
  for (const k of unloggedKeys) {
    assert.ok(!['bread', 'pasta', 'fava', 'lentils', 'chickpeas', 'falafel'].includes(k), `Forbidden key '${k}' leaked into unlogged slot!`);
  }
  assert.ok(Number(updatedToday.summary?.values?.energy || 0) > 0);
  assert.equal(updated.lastPropagationSummary.preservedLoggedSlotsCount, 1);
  assert.equal(updated.lastPropagationSummary.refreshedTodaySlotsCount, unloggedMeals.length);
});

test('white_flour and baladi_bread lifestyle exclusions enforce cleanly across planner, custom builder, quick staples, and dining-out without blocking whole grains', () => {
  // expandedKeys handles both object and defensive array
  assert.ok(expandedKeys({ excludedGroups: ['white_flour'] }).includes('bread'));
  assert.ok(expandedKeys({ excludedGroups: ['white_flour'] }).includes('pasta'));
  assert.ok(!expandedKeys({ excludedGroups: ['white_flour'] }).includes('wholebread'));
  assert.deepEqual(expandedKeys(['baladi_bread']), ['bread']);

  // Planner with white_flour excludes bread & pasta while keeping wholebread/rice/oats allowed
  const noWhiteFlour = createBaselineAccount({ excludedGroups: ['white_flour'] });
  const keys = planIngredientKeys(activePlan(noWhiteFlour));
  assert.equal(keys.includes('bread'), false);
  assert.equal(keys.includes('pasta'), false);

  // Planner with baladi_bread excludes bread
  const noBaladi = createBaselineAccount({ excludedGroups: ['baladi_bread'] });
  assert.equal(planIngredientKeys(activePlan(noBaladi)).includes('bread'), false);

  // Custom meal builder blocks bread/pasta for white_flour, but allows whole-wheat toast
  const builderBlocked = buildCustomHybridMealPlan(noWhiteFlour, {
    slots: {
      breakfast: [{ title: 'Eggs & Bread', items: [{ ingredientKey: 'egg' }, { ingredientKey: 'bread' }] }]
    },
    autoFillGaps: true
  });
  assert.equal(builderBlocked.hasBlockedClinical, true);
  assert.ok(builderBlocked.clinicalWarnings.some(w => w.reasonCode === 'EXCLUDED_WHITE_FLOUR'));

  const builderWholeWheat = buildCustomHybridMealPlan(noWhiteFlour, {
    slots: {
      breakfast: [{ title: 'Cottage & Toast', items: [{ ingredientKey: 'cottage' }, { ingredientKey: 'toast' }] }]
    },
    autoFillGaps: true
  });
  assert.equal(builderWholeWheat.hasBlockedClinical, false);

  // Quick routine staples filter out Baladi bread & pasta when white_flour is excluded
  const staples = getQuickRoutineStaples(noWhiteFlour);
  for (const list of Object.values(staples.slots)) {
    for (const st of list) {
      assert.equal(st.items.some(i => i.ingredientKey === 'bread' || i.ingredientKey === 'pasta'), false);
    }
  }

  // Dining out hides pizza & baladi pita when white_flour is excluded
  const grillDining = getDiningOutOptions(noWhiteFlour, { category: 'grill', isPro: true });
  assert.equal(grillDining.options.some(d => d.id === 'grill_chicken_shish_baladi'), false);
  const pizzaDining = getDiningOutOptions(noWhiteFlour, { category: 'pizza', isPro: true });
  assert.equal(pizzaDining.options.some(d => d.id === 'pizza_light_veggie_margherita'), false);
});

test('expandedKeys bugfix in custom-meal-builder blocks specific ingredients and new lifestyle exclusions across builder, drinks & dining-out', () => {
  const noTomatoOrRedMeat = createBaselineAccount({ excludedGroups: ['tomato', 'red_meat', 'caffeine', 'added_sugar'] });

  // Specific exclusion (tomato) & red_meat must block in custom builder
  const builderRes = buildCustomHybridMealPlan(noTomatoOrRedMeat, {
    slots: {
      breakfast: [{ title: 'Cheese Tomato', items: [{ ingredientKey: 'cottage' }, { ingredientKey: 'tomato' }] }],
      lunch: [{ title: 'Beef Rice', items: [{ ingredientKey: 'beef' }, { ingredientKey: 'rice' }] }]
    },
    dailyDrinks: [{ drinkKey: 'coffee_black', cupsPerDay: 1, sugarSpoons: 1 }],
    autoFillGaps: true
  });
  assert.equal(builderRes.hasBlockedClinical, true);
  assert.ok(builderRes.clinicalWarnings.some(w => w.reasonCode === 'EXCLUDED_INGREDIENT'));
  assert.ok(builderRes.clinicalWarnings.some(w => w.reasonCode === 'EXCLUDED_RED_MEAT'));
  assert.ok(builderRes.clinicalWarnings.some(w => w.reasonCode === 'EXCLUDED_CAFFEINE'));
  assert.ok(builderRes.clinicalWarnings.some(w => w.reasonCode === 'EXCLUDED_ADDED_SUGAR'));

  // Quick staples hide caffeinated drinkPresets when caffeine is excluded
  const staples = getQuickRoutineStaples(noTomatoOrRedMeat);
  assert.equal(staples.drinkPresets.some(d => d.caffeineMgPerCup > 0), false);
  assert.ok(staples.drinkPresets.some(d => d.drinkKey === 'herbal_tea'));

  // Daily drink checks sugar & citrus exclusions
  const noCitrus = createBaselineAccount({ excludedGroups: ['citrus'] });
  const juiceCheck = resolveDailyDrink({ drinkKey: 'fresh_juice', cupsPerDay: 1 }, noCitrus);
  assert.ok(juiceCheck.warnings.some(w => w.reasonCode === 'EXCLUDED_CITRUS'));
});

test('disease auto-exclusions decouple from userExcludedGroups and stale allergies never resurrect cleared exclusions', () => {
  // Start with celiac + user-selected dairy exclusion + legacy allergies array
  let s = createBaselineAccount({
    diseases: ['celiac'],
    excludedGroups: ['dairy'],
    allergies: ['dairy']
  });
  assert.ok(s.preferences.excludedGroups.includes('gluten'));
  assert.ok(s.preferences.excludedGroups.includes('dairy'));
  assert.ok(s.preferences.userExcludedGroups.includes('dairy'));
  assert.equal(s.preferences.userExcludedGroups.includes('gluten'), false);

  // Removing celiac cleanly removes disease-derived 'gluten' while keeping user's 'dairy'
  s = command(s, 'profile_clinical_update', { diseases: [] });
  assert.equal(s.preferences.excludedGroups.includes('gluten'), false);
  assert.ok(s.preferences.excludedGroups.includes('dairy'));

  // Clearing excludedGroups to [] without passing allergies must NOT resurrect stale allergies!
  s = command(s, 'profile_clinical_update', { excludedGroups: [] });
  assert.equal(s.preferences.excludedGroups.includes('dairy'), false);
  assert.deepEqual(s.preferences.excludedGroups, []);
  assert.equal(s.preferences.allergies, undefined);
  assert.deepEqual(s.profile.allergies, []);
});

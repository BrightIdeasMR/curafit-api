import test from 'node:test';
import assert from 'node:assert/strict';
import { empty, generate, previewPlan, evaluateEligibility } from '../server/coaching.mjs';
import { library } from '../server/food.mjs';
import { alternatives, checkPlanFeasibility, makeWeek } from '../planner-core.mjs';
import { expandedKeys } from '../planner-exclusions.mjs';
import { independentPlanIssues } from './../scripts/audit/scenario-http.mjs';

const RPT_ZZJU_DRAFT = {
  name: 'Tester',
  age: 25,
  sex: 'male',
  height: 175,
  weight: 70,
  targetWeight: 78,
  goal: 'muscle_gain',
  goalPace: 'moderate',
  serviceTrack: 'nutrition_and_workouts',
  fitnessLevel: 'beginner',
  workoutLocation: 'home_only',
  selectedWorkoutDays: [0, 1, 2, 4, 5],
  homeEquipment: ['none'],
  sessionDuration: 30,
  injuries: ['hip'],
  parqRedFlag: false,
  healthConfirmed: true,
  activity: 'sedentary',
  diseases: [],
  dietType: 'high_protein',
  budget: 'low',
  region: 'egypt',
  excludedGroups: [
    'dairy',
    'eggs',
    'peanuts',
    'legumes',
    'white_flour',
    'baladi_bread',
    'fried_foods',
  ],
};

function assertNoExcludedIngredients(plan, prefs) {
  const blocked = new Set(expandedKeys(prefs));
  for (const day of plan.days) {
    for (const meal of day.meals) {
      for (const ing of meal.snapshot.ingredients || []) {
        assert.ok(
          !blocked.has(ing.key),
          `Excluded ingredient "${ing.key}" leaked into ${day.date} ${meal.slot}: ${meal.snapshot.name}`,
        );
      }
    }
  }
}

test('RPT-ZZJU repro: per-slot budget fallback unlocks starved slots while preserving low budget on non-starved slots', () => {
  const preview = previewPlan(RPT_ZZJU_DRAFT);
  assert.equal(preview.eligibility.status, 'eligible');
  assert.equal(preview.feasibility.nutritionFeasible, true);
  assert.equal(preview.feasibility.workoutFeasible, true);
  assert.ok(preview.warningCodes.includes('PLAN_BUDGET_FALLBACK_ACTIVE'));
  assert.ok(!preview.warningCodes.includes('PLAN_REGIONAL_FALLBACK_ACTIVE'));

  const eligibility = evaluateEligibility(RPT_ZZJU_DRAFT);
  assert.equal(eligibility.status, 'eligible');
  assert.ok(eligibility.warningCodes.includes('PLAN_BUDGET_FALLBACK_ACTIVE'));

  const state = generate(empty(), RPT_ZZJU_DRAFT, 'rpt-zzju-repro');
  const plan = state.plans[0];
  assert.equal(plan.days.length, 7);
  assert.deepEqual(independentPlanIssues(plan, library), []);
  assertNoExcludedIngredients(plan, plan.preferences);
  assert.ok(plan.targets.noteCodes.includes('PLAN_BUDGET_FALLBACK_ACTIVE'));
  assert.ok(!plan.targets.noteCodes.includes('PLAN_REGIONAL_FALLBACK_ACTIVE'));

  // Non-starved snack slot remains strictly low budget; breakfast also yields safe swaps
  for (const day of plan.days) {
    const snack = day.meals.find((m) => m.slot === 'snack');
    assert.equal(snack?.snapshot.budget_tier, 'low');
  }

  const day0Breakfast = plan.days[0].meals.find((m) => m.slot === 'breakfast');
  const breakfastAlts = alternatives(day0Breakfast, plan.preferences, library, 4, plan.profile);
  assert.ok(breakfastAlts.length >= 1, 'Expected at least 1 valid exclusion-safe breakfast alternative');
  const altBlocked = new Set(expandedKeys(plan.preferences));
  for (const alt of breakfastAlts) {
    for (const ing of alt.snapshot.ingredients || []) {
      assert.ok(!altBlocked.has(ing.key), `Alternative leaked excluded key "${ing.key}"`);
    }
  }
});

test('Partial starvation: excluding dairy, eggs, legumes only widens lunch while keeping breakfast, dinner, and snack low budget', () => {
  const partialDraft = {
    ...RPT_ZZJU_DRAFT,
    excludedGroups: ['dairy', 'eggs', 'legumes'],
  };
  const preview = previewPlan(partialDraft);
  assert.equal(preview.eligibility.status, 'eligible');
  assert.ok(preview.warningCodes.includes('PLAN_BUDGET_FALLBACK_ACTIVE'));

  const state = generate(empty(), partialDraft, 'partial-starvation');
  const plan = state.plans[0];
  assert.equal(plan.days.length, 7);
  assertNoExcludedIngredients(plan, plan.preferences);
  for (const day of plan.days) {
    for (const meal of day.meals) {
      if (meal.slot !== 'lunch') {
        assert.equal(
          meal.snapshot.budget_tier,
          'low',
          `Expected non-starved ${meal.slot} to stay low budget, got ${meal.snapshot.budget_tier}`,
        );
      }
    }
  }
});

test('Gulf region with RPT-ZZJU exclusions unlocks all slots via per-slot fallback with preview/generate parity', () => {
  const gulfDraft = { ...RPT_ZZJU_DRAFT, region: 'gulf' };
  const preview = previewPlan(gulfDraft);
  assert.equal(preview.eligibility.status, 'eligible');
  assert.equal(preview.feasibility.nutritionFeasible, true);
  assert.ok(preview.warningCodes.includes('PLAN_BUDGET_FALLBACK_ACTIVE'));

  const eligibility = evaluateEligibility(gulfDraft);
  assert.equal(eligibility.status, 'eligible');

  const state = generate(empty(), gulfDraft, 'gulf-fallback');
  const plan = state.plans[0];
  assert.equal(plan.days.length, 7);
  assert.deepEqual(independentPlanIssues(plan, library), []);
  assertNoExcludedIngredients(plan, plan.preferences);
  assert.ok(plan.targets.noteCodes.includes('PLAN_BUDGET_FALLBACK_ACTIVE'));
});

test('Tier-2 cross-region MENA fallback resolves a starved slot at high budget without leaking to non-starved slots', () => {
  const profile = {
    age: 28,
    weight: 74,
    height: 175,
    sex: 'male',
    goal: 'maintain',
    goalPace: 'moderate',
    activity: 'light',
    timezone: 'Africa/Cairo',
    trainingDays: 0,
    workoutDays: [],
    diseases: [],
  };
  const prefs = {
    diet: 'balanced',
    region: 'egypt',
    budget: 'high',
    meals: 3,
    proteins: ['chicken', 'fish', 'meat', 'eggs', 'dairy', 'legumes', 'nuts'],
    fasting: 'none',
    eatingStart: '12:00',
    excludedKeys: ['turkey'],
    excludedFoodIds: [],
    excludedGroups: ['dairy', 'eggs', 'legumes', 'peanuts', 'white_flour', 'baladi_bread', 'fried_foods', 'fish'],
  };

  // Egypt at high budget with these exclusions has 0 breakfasts (turkey was the last one),
  // while lunch/dinner/snack remain well stocked. Inject one compliant Levant-only breakfast template.
  const narrowedLib = {
    ...library,
    ingredients: {
      ...library.ingredients,
      levant_roast_chicken: {
        ...library.ingredients.chicken,
        key: 'levant_roast_chicken',
        regions: ['levant'],
        diet_tags: library.ingredients.chicken.diet_tags,
      },
    },
    templates: [
      ...library.templates,
      {
        id: 'levant-bfast-tier2-test',
        name: 'فطار شامي مشوي',
        meal_slots: ['breakfast'],
        regions: ['levant'],
        budget_tier: 'high',
        dish_family: 'levant-bfast-tier2',
        items: [
          { key: 'levant_roast_chicken', grams: '150', component_id: 'main' },
          { key: 'brownrice', grams: '120', component_id: 'carb' },
          { key: 'cucumber', grams: '80', component_id: 'veg' },
        ],
        component_definitions: [
          { id: 'main', name: 'دجاج مشوي', role: 'main' },
          { id: 'carb', name: 'أرز بني', role: 'carb' },
          { id: 'veg', name: 'خيار', role: 'veg' },
        ],
        notes: 'تجميعة شامية لاختبار التكامل الإقليمي.',
      },
    ],
  };

  const feas = checkPlanFeasibility(profile, prefs, narrowedLib, 'tier2-check');
  assert.equal(feas.feasible, true, JSON.stringify(feas));
  assert.ok(feas.warningCodes.includes('PLAN_REGIONAL_FALLBACK_ACTIVE'));

  const plan = makeWeek(profile, prefs, narrowedLib, '2026-12-08', 'tier2-week');
  assert.equal(plan.days.length, 7);
  assert.ok(plan.targets.noteCodes.includes('PLAN_REGIONAL_FALLBACK_ACTIVE'));
  for (const day of plan.days) {
    const bfast = day.meals.find((m) => m.slot === 'breakfast');
    const lunch = day.meals.find((m) => m.slot === 'lunch');
    assert.ok(bfast, `Expected breakfast on ${day.date}`);
    assert.ok(lunch && lunch.snapshot.template_id !== 'levant-bfast-tier2-test');
  }
});

test('Hard safety invariant: excluding all proteins still fails with PLAN_CONSTRAINTS_UNMET', () => {
  const noProteinDraft = {
    ...RPT_ZZJU_DRAFT,
    excludedGroups: [
      'poultry',
      'red_meat',
      'fish',
      'shellfish',
      'eggs',
      'dairy',
      'legumes',
      'peanuts',
      'tree_nuts',
      'soy',
    ],
  };
  const preview = previewPlan(noProteinDraft);
  assert.equal(preview.feasibility.nutritionFeasible, false);
  assert.deepEqual(preview.calibrationMetadata.activeProteinPillars, []);
  assert.ok(preview.eligibilityReasonCodes.includes('PLAN_CONSTRAINTS_UNMET'));
  assert.ok(preview.feasibility.blockingConflicts.some((c) => c.code === 'PLAN_CONSTRAINTS_UNMET'));

  assert.throws(
    () => generate(empty(), noProteinDraft, 'no-protein'),
    (err) => err.code === 'PLAN_CONSTRAINTS_UNMET',
  );
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { previewPlan } from '../server/coaching.mjs';
import { foodCommand, dayTotals, library } from '../server/food.mjs';
import { makeWeek } from '../planner-core.mjs';

test('previewPlan returns pure-English additive decisionExplanations without Arabic text', () => {
  const res = previewPlan({
    sex: 'female',
    age: 30,
    weight: 68,
    height: 165,
    goal: 'maintain',
    maternalStatus: 'pregnant_t2',
    serviceTrack: 'nutrition_only',
    activity: 'light',
    diet: 'balanced',
    region: 'egypt',
    meals: 3
  });
  assert.ok(Array.isArray(res.decisionExplanations));
  assert.ok(
    res.decisionExplanations.some((item) => item.code === 'MATERNAL_PREGNANCY_LOSE_BLOCKED'),
    'expected MATERNAL_PREGNANCY_LOSE_BLOCKED decision explanation'
  );
  const serialized = JSON.stringify(res.decisionExplanations);
  assert.equal(/[\u0600-\u06FF]/.test(serialized), false, 'decisionExplanations must stay pure English on wire');
  assert.equal(/\b(ai|algorithm|automated|engine)\b/i.test(serialized), false, 'forbidden AI/algorithm copy detected');
});

test('previewPlan includes renal hydration and senior safety decisionExplanations', () => {
  const res = previewPlan({
    sex: 'male',
    age: 72,
    weight: 78,
    height: 172,
    goal: 'maintain',
    diseases: ['kidney'],
    serviceTrack: 'nutrition_only',
    activity: 'light',
    diet: 'balanced',
    region: 'egypt',
    meals: 3
  });
  const codes = new Set((res.decisionExplanations || []).map((item) => item.code));
  assert.ok(codes.has('SENIOR_SAFETY_MODE_ACTIVE'));
  assert.ok(codes.has('HYDRATION_KIDNEY_CLINICIAN_LIMIT'));
});

test('recipe food logs preserve name_en, name_ar, and ml household units in frozen diary snapshots', () => {
  const state = {
    profile: { timezone: 'Africa/Cairo', region: 'egypt' },
    plans: [],
    foodEntries: [],
    foodLogs: [],
    customRecipes: [
      {
        id: 'recipe-koshari-1',
        name: 'كشري بيتي',
        servings: 2,
        totalGrams: 600,
        isApproximate: false,
        totals: { energy: 840, protein: 32, carbs: 140, fat: 14, fiber: 18, sodium: 420 },
        ingredients: [
          {
            foodId: 'custom_heirloom_lentil_mix',
            key: 'custom_heirloom_lentil_mix',
            name: 'عدس بجبة',
            nameEn: 'Brown Lentils',
            nameAr: 'عدس بجبة',
            grams: 200,
            state: 'cooked'
          },
          {
            foodId: 'custom_almond_broth',
            key: 'custom_almond_broth',
            name: 'حليب لوز منزلي',
            nameEn: 'Homemade Almond Milk',
            nameAr: 'حليب لوز منزلي',
            grams: 200,
            ml: 200,
            state: 'as_sold'
          }
        ]
      }
    ]
  };
  const date = new Date().toISOString().slice(0, 10);
  foodCommand(state, 'food_entry', {
    date,
    source: 'recipe',
    slot: 'lunch',
    recipeId: 'recipe-koshari-1',
    servings: 1
  });
  const day = dayTotals(state, date);
  assert.equal(day.entries.length, 1);
  const ingredients = day.entries[0].snapshot.ingredients;
  assert.equal(ingredients.length, 2);
  assert.equal(ingredients[0].name_en, 'Brown Lentils');
  assert.equal(ingredients[0].name_ar, 'عدس بجبة');
  assert.equal(ingredients[1].household_unit_key, 'ml');
  assert.equal(ingredients[1].household_unit_count, 100);
});

test('standard Egyptian 7-day plan keeps weekly eggs moderate and avoids excessive separate egg whites', () => {
  const plan = makeWeek(
    {
      sex: 'male',
      age: 30,
      weight: 82,
      height: 178,
      goal: 'lose',
      goalPace: 'moderate',
      activity: 'moderate',
      diseases: [],
      maternalStatus: 'none',
      region: 'egypt'
    },
    {
      diet: 'balanced',
      meals: 3,
      budget: 'medium',
      region: 'egypt',
      proteins: ['chicken', 'eggs', 'dairy', 'legumes', 'fish'],
      allergies: [],
      excludedGroups: []
    },
    library,
    '2026-12-06',
    'seed-egg-moderation-check'
  );

  let weeklyEggs = 0;
  let eggWhiteMealCount = 0;
  for (const day of plan.days) {
    for (const meal of day.meals) {
      let hasSeparateEggWhite = false;
      for (const ing of meal.snapshot.ingredients || []) {
        const grams = Number(ing.grams || 0);
        if (ing.key === 'egg' || ing.key === 'friedegg') weeklyEggs += grams / 50;
        if (ing.key === 'eggwhite') {
          weeklyEggs += grams / 33;
          hasSeparateEggWhite = true;
        }
      }
      if (hasSeparateEggWhite) eggWhiteMealCount += 1;
    }
  }
  assert.ok(weeklyEggs <= 18, `Expected moderate weekly eggs <= 18, got ${weeklyEggs.toFixed(1)}`);
  assert.ok(eggWhiteMealCount <= 2, `Expected separate eggwhite meals <= 2/week, got ${eggWhiteMealCount}`);
});

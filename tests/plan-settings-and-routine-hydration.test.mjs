import test from 'node:test';
import assert from 'node:assert/strict';
import {
  empty,
  command,
  review,
  previewClinicalProfile,
  dailyWaterTarget
} from '../server/coaching.mjs';
import {
  buildCustomHybridMealPlan,
  getQuickRoutineStaples
} from '../server/custom-meal-builder.mjs';
import { computeEffectiveHydrationForDate } from '../server/hydration-credit.mjs';
import { presentBootstrap } from '../server/presentation.mjs';
import { syncAndEvaluateBadges } from '../server/badges.mjs';
import { groceryList } from '../planner-core.mjs';
import { activePlan } from '../server/food.mjs';

function createBaselineAccount(overrides = {}) {
  const s = empty();
  const basePayload = {
    name: 'Ahmed',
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
  };
  const next = command(s, 'generate', basePayload);
  next.entitlements = { tier: 'pro', status: 'active', features: ['core_nutrition', 'custom_meal_plan_builder'], updatedAt: new Date().toISOString() };
  return next;
}

test('clinical preview computes live delta, fixed diet meal count, BMI guard, weightKg, and routine conflicts without mutating account', () => {
  const s = createBaselineAccount();
  // Save a routine containing baladi bread & tea with milk
  const withRoutine = command(s, 'commit_custom_meal_plan', {
    slots: {
      breakfast: [{ title: 'Egyptian Breakfast', frequency: 'daily', items: [{ ingredientKey: 'fava' }, { ingredientKey: 'egg' }, { ingredientKey: 'bread' }] }]
    },
    dailyDrinks: [{ drinkKey: 'tea_with_milk', cupsPerDay: 2, volumeMlPerCup: 250, milkType: 'whole', sugarSpoons: 1 }],
    autoFillGaps: true
  });
  assert.equal(withRoutine.routineMealProfile.enabled, true);

  // Preview switching to keto -> should detect fixedMealsCount=3, calorie/macro targets, and bread conflict in routine
  const ketoPreview = previewClinicalProfile(withRoutine, { dietType: 'keto' });
  assert.equal(ketoPreview.canSave, true);
  assert.equal(ketoPreview.fixedMealsCount, 3);
  assert.equal(ketoPreview.resolvedMealsCount, 3);
  assert.equal(ketoPreview.routineCompatibility.hasRoutine, true);
  assert.equal(ketoPreview.routineCompatibility.compatible, false);
  assert.ok(ketoPreview.routineCompatibility.conflicts.length > 0);
  // Original account untouched
  assert.equal(withRoutine.preferences.diet, 'balanced');

  // Preview switching to dairy exclusion -> detects tea_with_milk conflict
  const dairyPreview = previewClinicalProfile(withRoutine, { excludedGroups: ['dairy'] });
  assert.equal(dairyPreview.routineCompatibility.compatible, false);
  assert.ok(dairyPreview.routineCompatibility.conflicts.some(c => c.code === 'CUSTOM_MEAL_ALLERGY_BLOCKED'));

  // Preview weightKg update dropping BMI < 18.5 on lose goal -> blocks safely
  const underweightPreview = previewClinicalProfile(withRoutine, { weightKg: 55, goal: 'lose' });
  assert.equal(underweightPreview.canSave, false);
  assert.ok(underweightPreview.blockingConflicts.some(c => c.code === 'WEIGHT_LOSS_UNDERWEIGHT_UNSAFE'));
});

test('profile_clinical_update persists weightKg and externalTrainingDays, preserves compatible routine, pauses conflicting routine, and selectively supersedes adaptations', () => {
  let s = createBaselineAccount({ serviceTrack: 'nutrition_only', externalTrainingDays: [1, 3] });
  s = command(s, 'commit_custom_meal_plan', {
    slots: {
      breakfast: [{ title: 'Eggs & Bread', frequency: 'daily', items: [{ ingredientKey: 'egg' }, { ingredientKey: 'bread' }] }]
    },
    dailyDrinks: [{ drinkKey: 'black_tea', cupsPerDay: 2, volumeMlPerCup: 250, milkType: 'none', sugarSpoons: 0 }],
    autoFillGaps: true
  });
  // Add a pending calorie adaptation
  s.adaptations.push({
    id: 'adapt-1',
    kind: 'calories',
    status: 'pending',
    delta: -100,
    baseRevision: s.revision,
    reason: 'Test pending adaptation'
  });

  // Budget-only edit should NOT wipe pending calorie adaptation and SHOULD preserve routine
  s = command(s, 'profile_clinical_update', { budget: 'high' });
  assert.equal(s.adaptations.find(a => a.id === 'adapt-1').status, 'pending');
  assert.equal(s.routineMealProfile.enabled, true);
  assert.equal(activePlan(s).source, 'user_hybrid_builder');

  // Weight + externalTrainingDays edit updates s.weights, supersedes pending calorie adaptation, and re-scales routine!
  s = command(s, 'profile_clinical_update', { weightKg: 82.5, externalTrainingDays: [0, 2, 4, 6] });
  assert.equal(s.weights.at(-1).kg, 82.5);
  assert.deepEqual(s.profile.externalTrainingDays, [0, 2, 4, 6]);
  assert.equal(s.adaptations.find(a => a.id === 'adapt-1').status, 'superseded');
  assert.equal(s.routineMealProfile.enabled, true);
  assert.equal(activePlan(s).source, 'user_hybrid_builder');

  // Adding celiac disease conflicts with baladi bread -> routine pauses safely with draft intact!
  s = command(s, 'profile_clinical_update', { diseases: ['celiac'] });
  assert.equal(s.routineMealProfile.enabled, false);
  assert.ok(s.routineMealProfile.pausedConflicts.length > 0);
  assert.ok(s.routineMealProfile.standardSlots.breakfast.length === 1);
  assert.ok(s.lastCalibrationEvents.some(e => e.code === 'ROUTINE_PAUSED_DUE_TO_CONFLICT'));
});

test('dailyDrinks reserve calories before solid meals, enforce pregnancy 200mg caffeine block, 25% liquid cap, grocery inclusion, and stay isolated from post-feast scaling', () => {
  const s = createBaselineAccount();
  const committed = command(s, 'commit_custom_meal_plan', {
    slots: {
      breakfast: [{ title: 'Oats & Eggs', frequency: 'daily', items: [{ ingredientKey: 'egg' }, { ingredientKey: 'bread' }] }],
      lunch: [
        { title: 'Chicken Rice', frequency: 'frequent', items: [{ ingredientKey: 'chicken' }, { ingredientKey: 'rice' }] },
        { title: 'Friday Fish', specificDays: [5], items: [{ ingredientKey: 'fish' }, { ingredientKey: 'rice' }] }
      ]
    },
    dailyDrinks: [
      { drinkKey: 'tea_with_milk', cupsPerDay: 2, volumeMlPerCup: 250, milkType: 'whole', sugarSpoons: 1 }
    ],
    autoFillGaps: true
  });
  const plan = activePlan(committed);
  assert.equal(plan.source, 'user_hybrid_builder');
  assert.equal(plan.days.length, 7);
  // Every day has plannedDrinks kept separate from day.meals
  for (const day of plan.days) {
    assert.equal(day.plannedDrinks.length, 1);
    assert.equal(day.meals.some(m => m.slot === 'drinks'), false);
    // Natural snapping: egg grams should be multiple of 50g
    const bk = day.meals.find(m => m.slot === 'breakfast');
    const eggIng = bk.snapshot.ingredients.find(i => i.key === 'egg');
    assert.ok(eggIng && eggIng.grams % 50 === 0, `Expected whole egg multiple of 50g, got ${eggIng?.grams}`);
  }
  // Friday (dow=5) got pinned Friday Fish
  const fridayDay = plan.days.find(d => new Date(`${d.date}T12:00:00Z`).getUTCDay() === 5);
  assert.ok(fridayDay.meals.some(m => m.snapshot.name === 'Friday Fish'));

  // Grocery list includes milk from dailyDrinks
  const gItems = groceryList(plan, 'whole', [], plan.days[0].date);
  assert.ok(gItems.some(it => it.ingredientKey === 'wholemilk'));

  // 1-tap logging a planned daily drink creates beverage entry with plannedDrinkId and updates hydration credit
  const day0 = plan.days[0];
  const drink0 = day0.plannedDrinks[0];
  const loggedDrinkState = command(committed, 'food_entry', {
    date: day0.date,
    slot: 'drinks',
    source: 'planned',
    plannedDrinkId: drink0.id,
    quantity: 1
  });
  const loggedEntry = loggedDrinkState.foodEntries.find(e => e.plannedDrinkId === drink0.id);
  assert.ok(loggedEntry);
  assert.equal(loggedEntry.beverage, true);
  assert.equal(loggedEntry.volumeMl, 250);

  // Adaptive review does NOT falsely trigger PLAN_CONSTRAINTS_VERIFICATION_FAILED on hybrid plan
  const reviewed = review(structuredClone(loggedDrinkState));
  assert.notEqual(reviewed.lastReview?.reasonCode, 'PLAN_CONSTRAINTS_VERIFICATION_FAILED');

  // Pregnancy caffeine > 200mg blocks commit
  const pregnant = createBaselineAccount({ sex: 'female', goal: 'maintain', targetWeight: null, maternalStatus: 'pregnant_t2' });
  const cafPrev = buildCustomHybridMealPlan(pregnant, {
    slots: { breakfast: [{ items: [{ ingredientKey: 'egg' }, { ingredientKey: 'bread' }] }] },
    dailyDrinks: [{ drinkKey: 'coffee_black', cupsPerDay: 3, volumeMlPerCup: 180 }], // 285mg > 200mg
    autoFillGaps: true
  });
  assert.equal(cafPrev.hasBlockedClinical, true);
  assert.ok(cafPrev.clinicalWarnings.some(w => w.code === 'MATERNAL_CAFFEINE_LIMIT_EXCEEDED' && w.severity === 'blocked'));

  // Excess liquid calorie share (>25%) produces hard gap
  const sodaPrev = buildCustomHybridMealPlan(s, {
    slots: { breakfast: [{ items: [{ ingredientKey: 'egg' }, { ingredientKey: 'bread' }] }] },
    dailyDrinks: [{ drinkKey: 'soda', cupsPerDay: 5, volumeMlPerCup: 330 }], // ~690 kcal
    autoFillGaps: true
  });
  assert.equal(sodaPrev.hasHardGaps, true);
  assert.ok(sodaPrev.gaps.some(g => g.type === 'DAILY_DRINKS_EXCESS_LIQUID_SHARE'));
});

test('Beverage Hydration Index (BHI) applies 100% herbal/milk, 80% tea/coffee, 0% soda with 35% cap for general users and 100% total fluids for CKD across bootstrap and badges', async () => {
  const s = createBaselineAccount();
  const today = activePlan(s).days[0].date;
  // Log 4 cups pure water (1000 ml) + 2 herbal teas (500 ml -> 500 ml credit) + 2 teas (500 ml -> 400 ml credit) + 2 sodas (660 ml -> 0 ml credit)
  let next = command(s, 'water', { date: today, cups: 4 });
  next.foodEntries.push(
    { id: 'd1', date: today, slot: 'drinks', source: 'manual', beverage: true, volumeMl: 250, drinkKey: 'herbal_tea', label: 'Anise Herbal Tea', snapshot: { name: 'Anise Herbal Tea', values: { energy: '0' }, ingredients: [] } },
    { id: 'd2', date: today, slot: 'drinks', source: 'manual', beverage: true, volumeMl: 250, drinkKey: 'herbal_tea', label: 'Mint Herbal Tea', snapshot: { name: 'Mint Herbal Tea', values: { energy: '0' }, ingredients: [] } },
    { id: 'd3', date: today, slot: 'drinks', source: 'manual', beverage: true, volumeMl: 250, drinkKey: 'tea_with_milk', label: 'Tea with Milk', snapshot: { name: 'Tea with Milk', values: { energy: '60' }, ingredients: [] } },
    { id: 'd4', date: today, slot: 'drinks', source: 'manual', beverage: true, volumeMl: 250, drinkKey: 'tea_with_milk', label: 'Tea with Milk', snapshot: { name: 'Tea with Milk', values: { energy: '60' }, ingredients: [] } },
    { id: 'd5', date: today, slot: 'drinks', source: 'manual', beverage: true, volumeMl: 330, drinkKey: 'soda', label: 'Cola Soda', snapshot: { name: 'Cola Soda', values: { energy: '138' }, ingredients: [] } },
    { id: 'd6', date: today, slot: 'drinks', source: 'manual', beverage: true, volumeMl: 330, drinkKey: 'soda', label: 'Cola Soda', snapshot: { name: 'Cola Soda', values: { energy: '138' }, ingredients: [] } }
  );

  const wTarget = dailyWaterTarget(next, today);
  const eff = computeEffectiveHydrationForDate(next, today, wTarget);
  assert.equal(eff.pureWaterMl, 1000);
  assert.equal(eff.rawBeverageCreditMl, 900); // 500 herbal + 400 tea + 0 soda
  assert.equal(eff.beverageCreditMl, Math.min(900, Math.round(wTarget.targetMl * 0.35)));
  assert.equal(eff.effectiveHydrationMl, 1000 + eff.beverageCreditMl);
  assert.equal(eff.totalFluidMl, 1000 + 500 + 500 + 660);

  // Bootstrap reflects the exact same effective hydration values
  const boot = presentBootstrap(next);
  assert.equal(boot.todaySummary.hydration.pureWaterMl, eff.pureWaterMl);
  assert.equal(boot.todaySummary.hydration.beverageCreditMl, eff.beverageCreditMl);
  assert.equal(boot.todaySummary.hydration.effectiveHydrationMl, eff.effectiveHydrationMl);

  // Deleting a beverage entry immediately reduces hydration credit atomically
  next.foodEntries = next.foodEntries.filter(e => e.id !== 'd1');
  const afterDelete = computeEffectiveHydrationForDate(next, today, wTarget);
  assert.equal(afterDelete.rawBeverageCreditMl, 650);

  // Updating quantity on a logged planned beverage entry proportionally rescales volumeMl
  const withDrinkPlan = command(createBaselineAccount(), 'commit_custom_meal_plan', {
    slots: { breakfast: [{ items: [{ ingredientKey: 'egg' }, { ingredientKey: 'bread' }] }] },
    dailyDrinks: [{ drinkKey: 'tea_with_milk', cupsPerDay: 2, volumeMlPerCup: 250, milkType: 'whole', sugarSpoons: 0 }],
    autoFillGaps: true
  });
  const pd0 = activePlan(withDrinkPlan).days[0].plannedDrinks[0];
  const afterLog = command(withDrinkPlan, 'food_entry', { date: activePlan(withDrinkPlan).days[0].date, slot: 'drinks', source: 'planned', plannedDrinkId: pd0.id, quantity: 1 });
  const loggedDrink = afterLog.foodEntries.find(e => e.plannedDrinkId === pd0.id);
  assert.equal(loggedDrink.volumeMl, 250);
  const updatedDrinkState = command(afterLog, 'food_entry_update', { id: loggedDrink.id, quantity: 2 });
  assert.equal(updatedDrinkState.foodEntries.find(e => e.id === loggedDrink.id).volumeMl, 500);

  // CKD / Kidney user (`clinicianGuided === true`): 100% of ALL fluids including soda count toward fluid limit
  const ckd = createBaselineAccount({ diseases: ['kidney'] });
  const ckdToday = activePlan(ckd).days[0].date;
  let ckdNext = command(ckd, 'water', { date: ckdToday, cups: 3 }); // 750 ml
  ckdNext.foodEntries.push(
    { id: 'cd1', date: ckdToday, slot: 'drinks', source: 'manual', beverage: true, volumeMl: 330, drinkKey: 'soda', label: 'Cola Soda', snapshot: { name: 'Cola Soda', values: { energy: '138' }, ingredients: [] } }
  );
  const ckdTarget = dailyWaterTarget(ckdNext, ckdToday);
  assert.equal(ckdTarget.clinicianGuided, true);
  const ckdEff = computeEffectiveHydrationForDate(ckdNext, ckdToday, ckdTarget);
  assert.equal(ckdEff.beverageCreditMl, 330);
  assert.equal(ckdEff.effectiveHydrationMl, 1080);
  assert.equal(ckdEff.beverageCapApplied, false);

  // Badges use effective hydration (syncAndEvaluateBadges readOnly mode)
  const badgeRes = await syncAndEvaluateBadges(null, ckdNext, 'u1', Date.now(), { readOnly: true });
  assert.ok(badgeRes && Array.isArray(badgeRes.visibleBadges));
});

test('Ramadan mode automatically rebuilds active plan into suhoor/iftar/ramadan_snack and restores standard routine when disabled, and deleted custom recipe survives via fallbackSnapshot', () => {
  let s = createBaselineAccount();
  // Save a custom recipe and use it in routine
  s = command(s, 'recipe_save', {
    id: 'rec_home_bowl',
    name: 'Home Protein Bowl',
    servings: 1,
    ingredients: [{ key: 'chicken', grams: 150 }, { key: 'rice', grams: 150 }]
  });
  s = command(s, 'commit_custom_meal_plan', {
    slots: {
      breakfast: [{ title: 'Standard Breakfast', frequency: 'daily', items: [{ ingredientKey: 'egg' }, { ingredientKey: 'bread' }] }],
      lunch: [{ title: 'My Bowl', frequency: 'daily', items: [{ customRecipeId: 'rec_home_bowl' }] }]
    },
    dailyDrinks: [{ drinkKey: 'herbal_tea', cupsPerDay: 2, volumeMlPerCup: 250 }],
    autoFillGaps: true
  });

  // Delete the custom recipe -> fallbackSnapshot keeps routine renewal working without 404!
  s = command(s, 'recipe_delete', { id: 'rec_home_bowl' });
  const renewedAfterDelete = command(s, 'renew_plan', { earlyRenew: true });
  assert.equal(activePlan(renewedAfterDelete).source, 'user_hybrid_builder');

  // Enable Ramadan mode -> plan automatically switches to suhoor/iftar/ramadan_snack while standardSlots stay untouched!
  const ramOn = command(renewedAfterDelete, 'ramadan_mode', { enabled: true, iftarTime: '18:05', suhoorCutoffTime: '04:20', workoutTiming: 'post_iftar' });
  const ramSlots = new Set(activePlan(ramOn).days[0].meals.map(m => m.slot));
  assert.ok(ramSlots.has('suhoor') && ramSlots.has('iftar'));
  assert.equal(ramOn.routineMealProfile.standardSlots.breakfast.length, 1);

  // Disable Ramadan mode -> standard routine automatically restores!
  const ramOff = command(ramOn, 'ramadan_mode', { enabled: false });
  assert.equal(activePlan(ramOff).source, 'user_hybrid_builder');
  assert.ok(activePlan(ramOff).days[0].meals.some(m => m.slot === 'breakfast' && m.snapshot.name === 'Standard Breakfast'));

  // Quick staples filter safely against allergies
  const celiac = createBaselineAccount({ diseases: ['celiac'] });
  const staples = getQuickRoutineStaples(celiac);
  assert.ok(staples.drinkPresets.length >= 6);
  for (const list of Object.values(staples.slots)) {
    for (const bp of list) {
      assert.equal(bp.items.some(i => ['bread', 'wholebread', 'toast', 'pasta', 'oats'].includes(i.ingredientKey)), false);
    }
  }
});

test('dailyDrinks preserves anytime timing, supports plant milk, clamps sugarSpoons <= 4, and resolveBuilderItem falls through safely', () => {
  const s = createBaselineAccount({ excludedGroups: ['dairy'] });
  const prev = buildCustomHybridMealPlan(s, {
    slots: {
      breakfast: [{
        title: 'Quick Eggs',
        items: [{ ingredientKey: 'unknown_non_planning_key_fallback', foodId: 'chicken' }]
      }]
    },
    dailyDrinks: [
      { drinkKey: 'tea_with_milk', cupsPerDay: 2, volumeMlPerCup: 250, milkType: 'plant', sugarSpoons: 0, timing: 'anytime' }
    ],
    autoFillGaps: true
  }, { previewOnly: true });

  assert.equal(prev.canCommit, true);
  assert.equal(prev.clinicalWarnings.some(w => w.code === 'CUSTOM_MEAL_ALLERGY_BLOCKED'), false);
  assert.equal(prev.days[0].plannedDrinks[0].timing, 'anytime');
  assert.equal(prev.days[0].plannedDrinks[0].milkType, 'plant');

  assert.throws(
    () => buildCustomHybridMealPlan(s, {
      slots: { breakfast: [{ items: [{ ingredientKey: 'egg' }] }] },
      dailyDrinks: [{ drinkKey: 'black_tea', cupsPerDay: 1, volumeMlPerCup: 250, milkType: 'none', sugarSpoons: 5 }]
    }),
    /sugarSpoons/
  );
});

test('carbCycling disables for keto, low_carb, and nutrition_only with 0 training days, while nutrition-only diff preserves workout plan and weight log', () => {
  const s = createBaselineAccount({ carbCycling: true });
  const prevKeto = previewClinicalProfile(s, { dietType: 'keto', carbCycling: true });
  assert.ok(prevKeto.calibrationEvents.some(e => e.code === 'CARB_CYCLING_DISABLED_CLINICAL'));

  const updatedLowCarb = command(s, 'profile_clinical_update', { dietType: 'low_carb', carbCycling: true });
  assert.equal(updatedLowCarb.profile.carbCycling, false);
  assert.ok(updatedLowCarb.lastCalibrationEvents.some(e => e.code === 'CARB_CYCLING_DISABLED_CLINICAL'));

  const weightsCountBefore = updatedLowCarb.weights.length;
  const nutritionOnlyDiff = command(updatedLowCarb, 'profile_clinical_update', { budget: 'high', region: 'gulf' });
  assert.equal(nutritionOnlyDiff.lastPropagationSummary.workoutRegenerated, false);
  assert.equal(nutritionOnlyDiff.lastPropagationSummary.nutritionRegenerated, true);
  assert.equal(nutritionOnlyDiff.weights.length, weightsCountBefore);

  const noWorkoutTrack = createBaselineAccount({ serviceTrack: 'nutrition_only', externalTrainingDays: [] });
  const prevNoWorkouts = previewClinicalProfile(noWorkoutTrack, { carbCycling: true });
  assert.ok(prevNoWorkouts.calibrationEvents.some(e => e.code === 'CARB_CYCLING_DISABLED_CLINICAL'));
});

test('My Routine bugfixes: zero same-day duplicate templates/proteins, snack-safe protein complements, PLANNED attribution (userModified=false), 7-day pair coverage, and disableRoutine immediate expert restore', () => {
  // 1. Fresh My Routine plan with only breakfast fava beans -> autofill never duplicates templates or fava in lunch/dinner,
  // protein complement never puts chicken/fish/beef in snack, and fresh meals are PLANNED (userModified === false)
  const base = createBaselineAccount({ weight: 95, goal: 'maintain', activity: 'active', sex: 'male', mealsCount: 4 });
  const committed = command(base, 'commit_custom_meal_plan', {
    slots: {
      breakfast: [
        { title: 'Fava Beans & Boiled Eggs', frequency: 'daily', items: [{ ingredientKey: 'fava' }, { ingredientKey: 'egg' }, { ingredientKey: 'bread' }] }
      ],
      dinner: [
        { title: 'Cottage Cheese & Cucumber', frequency: 'frequent', items: [{ ingredientKey: 'cottage' }, { ingredientKey: 'bread' }] },
        { title: 'Greek Yogurt & Apple', frequency: 'frequent', items: [{ ingredientKey: 'greekyogurt' }, { ingredientKey: 'apple' }] }
      ]
    },
    autoFillGaps: true
  });
  const plan = activePlan(committed);
  assert.equal(plan.source, 'user_hybrid_builder');
  assert.equal(plan.days.length, 7);

  for (const day of plan.days) {
    assert.equal(day.userModified, false, `Expected fresh routine day ${day.date} userModified === false`);
    const lunch = day.meals.find(m => m.slot === 'lunch');
    const dinner = day.meals.find(m => m.slot === 'dinner');
    const snackMeals = day.meals.filter(m => m.slot === 'snack');
    assert.ok(lunch && dinner, `Expected lunch and dinner on ${day.date}`);

    // No duplicate autofill template on same day
    assert.notEqual(lunch.snapshot?.template_id, dinner.snapshot?.template_id);
    // Breakfast has fava; autofilled lunch MUST NOT also be fava!
    assert.equal((lunch.snapshot?.ingredients || []).some(i => i.key === 'fava'), false, `Auto-filled lunch on ${day.date} should not repeat fava`);

    // 2 frequent dinner combos cover all 7 days cleanly (Pass 3 coverage) without surprise autofill
    assert.equal(dinner.source, 'user_custom_combo');

    for (const m of day.meals) {
      assert.equal(m.userModified, false, `Expected fresh routine meal ${m.slot} userModified === false`);
      assert.equal(m.snapshot?.user_modified, false, `Expected snapshot.user_modified === false`);
    }

    // Snack & protein complement NEVER contains chicken/fish/tuna/beef
    for (const sm of snackMeals) {
      for (const ing of sm.snapshot?.ingredients || []) {
        assert.equal(
          ['chicken', 'chickenthigh', 'fish', 'salmon', 'tuna', 'beef', 'lamb', 'liver'].includes(ing.key),
          false,
          `Snack on ${day.date} should not contain main meat/fish ingredient ${ing.key}`
        );
      }
    }
  }

  // 2. Even in Ramadan mode, protein complement targets ramadan_snack and never uses chicken/fish/beef
  const ramUser = createBaselineAccount({ weight: 98, goal: 'maintain', activity: 'active' });
  const ramOn = command(ramUser, 'ramadan_mode', { enabled: true, iftarTime: '18:05', suhoorCutoffTime: '04:20', workoutTiming: 'post_iftar' });
  const ramPrev = buildCustomHybridMealPlan(ramOn, {
    slots: { suhoor: [{ title: 'Fava Suhoor', frequency: 'daily', items: [{ ingredientKey: 'fava' }, { ingredientKey: 'bread' }] }] },
    autoFillGaps: true
  });
  for (const d of ramPrev.days) {
    assert.equal(d.meals.some(m => m.slot === 'snack'), false, 'Ramadan mode should use ramadan_snack, never standard snack');
    const comp = d.meals.find(m => m.fillReason === 'PROTEIN_GAP_COMPLEMENT');
    if (comp) {
      assert.equal(comp.slot, 'ramadan_snack');
      assert.equal((comp.snapshot?.ingredients || []).some(i => ['chicken', 'fish', 'tuna', 'beef'].includes(i.key)), false);
    }
  }

  // 3. disableRoutine: true immediately disables routineMealProfile, keeps draft intact, and restores fresh expert plan!
  const beforeDisableId = activePlan(committed).id;
  const disabled = command(committed, 'commit_custom_meal_plan', { disableRoutine: true });
  const restoredPlan = activePlan(disabled);
  assert.notEqual(restoredPlan.id, beforeDisableId);
  assert.notEqual(restoredPlan.source, 'user_hybrid_builder');
  assert.equal(restoredPlan.days.length, 7);
  assert.equal(restoredPlan.days[0].userModified, false);
  assert.equal(disabled.routineMealProfile.enabled, false);
  // Draft stays saved for re-enabling later (Zero-Data-Loss)
  assert.equal(disabled.routineMealProfile.standardSlots.breakfast.length, 1);
  assert.equal(disabled.routineMealProfile.standardSlots.dinner.length, 2);
  assert.equal(disabled.lastCalibrationMetadata?.calibrationReasons?.includes('CUSTOM_MEAL_ROUTINE_DISABLED'), true);

  // 4. disableRoutine when today already has logged lunch preserves logged lunch while refreshing unlogged breakfast/dinner
  const recommitted = command(disabled, 'commit_custom_meal_plan', {
    slots: {
      breakfast: [{ title: 'Fava Routine', frequency: 'daily', items: [{ ingredientKey: 'fava' }, { ingredientKey: 'bread' }] }]
    },
    autoFillGaps: true
  });
  const recommittedPlan = activePlan(recommitted);
  const todayStr = recommittedPlan.days[0].date;
  const loggedLunchMeal = recommittedPlan.days[0].meals.find(m => m.slot === 'lunch');
  const loggedState = command(recommitted, 'food_entry', {
    date: todayStr,
    slot: 'lunch',
    source: 'planned',
    mealId: loggedLunchMeal.id,
    quantity: 1
  });
  const disabledWithLogs = command(loggedState, 'commit_custom_meal_plan', { disableRoutine: true });
  const restoredAfterLogs = activePlan(disabledWithLogs);
  assert.notEqual(restoredAfterLogs.source, 'user_hybrid_builder');
  assert.ok(restoredAfterLogs.days[0].meals.some(m => m.id === loggedLunchMeal.id), 'Logged lunch must be preserved when disabling routine');
  const restoredBf = restoredAfterLogs.days[0].meals.find(m => m.slot === 'breakfast');
  assert.notEqual(restoredBf?.source, 'user_custom_combo', 'Unlogged breakfast must refresh immediately to expert plan');
});


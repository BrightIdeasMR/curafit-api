import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Miniflare } from 'miniflare';
import { migrateLocal } from '../scripts/local-migrations.mjs';
import { normalize as normalizeAr } from '../core.mjs';
import { empty, generate, command } from '../server/coaching.mjs';
import { withClock } from '../server/clock.mjs';
import { searchFoodCatalog, getFoodCatalogItem, calculatePreparedBeverageOrRecipe } from '../server/food-catalog.mjs';
import { library } from '../server/food.mjs';
import { workoutPlan, catalog as workoutCatalog } from '../server/workouts.mjs';
import { createTodaySessionOverride } from '../server/workouts-adaptive-sessions.mjs';
import { lookupBarcode } from '../server/nutrition-tools.mjs';
import { getPortionRegistry, getCookingYieldsRegistry } from '../nutrition-portion-archetypes.mjs';
import { isForbiddenNonHalalItem, isValidEan13 } from '../scripts/ingest-nutrition-enrichment.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const NOW = Date.parse('2026-12-06T12:00:00Z');
const TODAY = '2026-12-06';

const BASE_USER = {
  serviceTrack: 'nutrition_and_workouts',
  name: 'Tariq Hassan',
  age: 31,
  sex: 'male',
  height: 178,
  weight: 84,
  targetWeight: 78,
  goal: 'lose',
  goalPace: 'moderate',
  dailyActivity: 'moderate',
  dietType: 'balanced',
  region: 'egypt',
  timezone: 'Africa/Cairo',
  budget: 'medium',
  mealsCount: 4,
  selectedWorkoutDays: [0, 2, 4],
  workoutDaysCount: 3,
  weekdayConvention: 'js_sunday_0',
  fitnessLevel: 'intermediate',
  sessionDuration: 45,
  workoutLocation: 'gym_only',
  homeEquipment: ['none'],
  workoutSplitPreference: 'full_body',
  injuries: ['none'],
  diseases: [],
  healthConfirmed: true,
  parqRedFlag: false,
  excludedGroups: []
};

test('BE-P0-16: Permanent Halal purge removes all pork/alcohol items from catalog index, search, and curated datasets', async () => {
  const indexData = JSON.parse(await readFile(resolve(ROOT, 'data/index.json'), 'utf8'));
  const curated = JSON.parse(await readFile(resolve(ROOT, 'data/egyptian-curated-catalog.json'), 'utf8'));
  const menaV5 = JSON.parse(await readFile(resolve(ROOT, 'data/mena-clinical-dishes-v5.json'), 'utf8'));
  const meta = JSON.parse(await readFile(resolve(ROOT, 'data/meta.json'), 'utf8'));

  assert.equal(indexData.length, 3176, 'Halal-purged data/index.json must contain 3,176 entries');
  assert.equal(meta.total_usable_count, 3176);
  assert.equal(meta.planning_tag_count, 3176);
  assert.equal(meta.name_ready_count, 3176);
  assert.equal(meta.name_pending_count, 0);

  for (const item of indexData) {
    assert.equal(isForbiddenNonHalalItem(item), false, `Forbidden non-halal item in index.json: ${item.id} (${item.english})`);
  }
  for (const item of [...(curated.buildingBlocks || []), ...(curated.iconicDishes || [])]) {
    assert.equal(isForbiddenNonHalalItem(item), false, `Forbidden non-halal item in curated catalog: ${item.id}`);
  }
  for (const dish of (menaV5.dishes || [])) {
    assert.equal(isForbiddenNonHalalItem(dish), false, `Forbidden non-halal item in MENA v5 dishes: ${dish.id}`);
  }

  for (const banned of ['pork', 'bacon', 'ham', 'lard', 'pepperoni', 'mortadella', 'beer', 'mojito', 'wine', 'rum']) {
    const res = searchFoodCatalog({ q: banned, includeEstimated: true, limit: 40 });
    const bannedWordRe = new RegExp(`\\b${banned}\\b`, 'i');
    const trueHits = res.items.filter(i => bannedWordRe.test(`${i.name_en || ''} ${i.name || ''}`));
    assert.equal(trueHits.length, 0, `Search for "${banned}" must return 0 whole-word hits, got ${trueHits.length}: ${trueHits.map(i => i.name_en || i.name).join(', ')}`);
  }
});

test('BE-P0-23 & Deep Research v5: zero null planning micros, KDIGO 2024 P speciation, 80 portions, 45 dishes, 23 yields, 50 EAN-13 barcodes, <140 KB planning-runtime.json', async () => {
  // Zero null micronutrients in planning-library.json
  for (const [key, ing] of Object.entries(library.ingredients)) {
    for (const field of ['fiber', 'sodium', 'saturated', 'sugars']) {
      assert.notEqual(ing.values?.[field], null, `planning-library ingredient ${key} must not have null ${field}`);
      assert.notEqual(ing.values?.[field], undefined, `planning-library ingredient ${key} must define ${field}`);
    }
  }
  // Backfilled staples carry KDIGO K/P/Fe evidence
  for (const key of ['bread', 'shawarma_chicken', 'shawarma_beef', 'falafel', 'tabbouleh', 'fattoush', 'babaghanouj']) {
    const ing = library.ingredients[key];
    assert.ok(ing.nutrient_evidence?.['fdc:1092']?.value != null, `${key} must carry potassium evidence`);
    assert.ok(ing.nutrient_evidence?.['fdc:1091']?.value != null, `${key} must carry phosphorus evidence`);
    assert.ok(ing.nutrient_evidence?.['fdc:1089']?.value != null, `${key} must carry iron evidence`);
    assert.ok(ing.clinical_enrichment?.phosphorus_speciation?.tot > 0, `${key} must carry KDIGO 2024 P speciation`);
  }

  // Deep Research unified artifacts
  assert.equal(getPortionRegistry().length, 80);
  assert.equal(getCookingYieldsRegistry().length, 33);

  const menaV5 = JSON.parse(await readFile(resolve(ROOT, 'data/mena-clinical-dishes-v5.json'), 'utf8'));
  assert.equal(menaV5.dishes.length, 45);
  for (const dish of menaV5.dishes) {
    assert.ok(dish.clinicalFlags?.phosphorusSpeciation?.tot != null);
    assert.ok(dish.clinicalFlags?.ironSpeciation?.tot != null);
    assert.ok(dish.clinicalFlags?.purineGroup >= 1 && dish.clinicalFlags?.purineGroup <= 4);
    assert.ok(['low', 'moderate', 'high'].includes(dish.clinicalFlags?.fodmap));
  }

  // Searchable MENA v5 dish
  const maqluba = searchFoodCatalog({ q: 'مقلوبة', region: 'levant', limit: 10 });
  assert.ok(maqluba.items.some(i => i.source === 'curafit-mena-v5'), 'MENA v5 lab/recipe dish must be searchable');

  // Master source JSON 50 Modulo-10 valid EAN-13 Halal barcodes
  const sourcePayload = JSON.parse(await readFile(resolve(ROOT, 'data/sources/mena-halal-enrichment-2026.json'), 'utf8'));
  assert.equal(sourcePayload.gap_4_halal_supermarket_barcodes.length, 50);
  for (const sku of sourcePayload.gap_4_halal_supermarket_barcodes) {
    assert.equal(isValidEan13(sku.ean13), true, `EAN-13 check digit failed for ${sku.sku}: ${sku.ean13}`);
  }

  // < 140 KB compact planning-runtime.json
  const rtStat = await stat(resolve(ROOT, 'data/planning-runtime.json'));
  assert.ok(rtStat.size < 140 * 1024, `data/planning-runtime.json is ${(rtStat.size / 1024).toFixed(2)} KB (must stay < 140 KB)`);
});

test('BE-P0-17, X-02 & Part F.1: punctuation search, modeled_portion per-100g normalization, kind filter, calculate bounds, and Arabic orthographic normalizer', () => {
  // Punctuation-only query returns clean empty set
  const punct = searchFoodCatalog({ q: '---!!!', limit: 10 });
  assert.equal(punct.total, 0);
  assert.deepEqual(punct.items, []);

  // Arabic orthographic normalization parity
  assert.equal(normalizeAr('أرز مصري'), normalizeAr('ارز مصري'));
  assert.equal(normalizeAr('طعمية'), normalizeAr('طعميه'));
  assert.equal(normalizeAr('أكتاف'), normalizeAr('اكتاف'));
  assert.equal(normalizeAr('شُورْبَة'), normalizeAr('شوربه'));

  // X-02: modeled_portion editorial recipe normalized to per-100g (0136bf63... Chicken Shawarma: 339.88 kcal / 222g = 153.1 kcal per 100g)
  const shawarmaEst = getFoodCatalogItem('0136bf63-4998-525d-9a19-57d15f1843b4');
  assert.ok(shawarmaEst, 'Modeled portion recipe estimate must resolve');
  assert.equal(shawarmaEst.basis, '100g');
  assert.equal(shawarmaEst.originalBasis, 'modeled_portion');
  assert.equal(shawarmaEst.modeledPortionGrams, 222);
  assert.ok(Math.abs(Number(shawarmaEst.values.energy) - 153.1) < 1.5, `Expected ~153.1 kcal/100g, got ${shawarmaEst.values.energy}`);

  // kind=recipe vs kind=food filter honored
  const recipesOnly = searchFoodCatalog({ q: 'فول', kind: 'recipe', includeEstimated: true, limit: 15 });
  assert.ok(recipesOnly.items.length > 0);
  assert.ok(recipesOnly.items.every(i => !i.beverage && (i.kind === 'recipe' || i.kind === 'dish')));

  // POST /v1/foods/calculate bounds (>50 ingredients rejected)
  const tooMany = Array.from({ length: 51 }, () => ({ key: 'chicken', grams: 10 }));
  assert.throws(
    () => calculatePreparedBeverageOrRecipe({ ingredients: tooMany }),
    err => err.code === 'VALIDATION_ERROR'
  );
});

test('BE-P0-24 & BE-P1-34: zero MoveKit anatomical pattern anomalies across 591 exercises and zero bodyweight/single-DB zero-pull weeks', () => {
  assert.equal(workoutCatalog.exercises.length, 591);
  for (const ex of workoutCatalog.exercises) {
    const nameLower = String(ex.name || '').toLowerCase();
    // Upper-body pressing/pushing must never be misclassified as lower-body hinge/squat
    if (/\b(?:bench press|push-?up|chest fly|overhead press|shoulder press)\b/i.test(nameLower) && !/\bno\s+overhead\s+press\b/i.test(nameLower)) {
      assert.ok(!['squat', 'hinge', 'horizontal_pull', 'vertical_pull'].includes(ex.pattern), `Anomalous pattern ${ex.pattern} for ${ex.name}`);
    }
    // Pull-ups / lat pulldowns / rows must be pulling patterns
    if (/\b(?:pull-?up|chin-?up|lat pull-?down)\b/i.test(nameLower) && !/crunch|hold|scapular/i.test(nameLower)) {
      assert.equal(ex.pattern, 'vertical_pull', `Expected vertical_pull for ${ex.name}, got ${ex.pattern}`);
    }
  }

  // Zero bodyweight / single-dumbbell zero-pull weeks across 1..6 training days
  for (const homeEquipment of [['none'], ['dumbbells']]) {
    for (const fitnessLevel of ['beginner', 'intermediate']) {
      for (let days = 1; days <= 6; days++) {
        const plan = workoutPlan({
          ...BASE_USER,
          workoutLocation: 'home_only',
          homeEquipment,
          fitnessLevel,
          workoutDaysCount: days,
          selectedWorkoutDays: Array.from({ length: days }, (_, i) => Math.floor(i * 7 / days))
        });
        const pullCount = plan.days
          .flatMap(d => d.exercises)
          .filter(e => ['horizontal_pull', 'vertical_pull'].includes(e.pattern)).length;
        assert.ok(pullCount > 0, `Zero-pull week for homeEquipment=${homeEquipment.join(',')} level=${fitnessLevel} days=${days}`);
      }
    }
  }
});

test('BE-P0-21, X-18, X-19 & X-21: pregnancy >=175g carb floor, profile_clinical_update, free goal-reached transition, and loggable travel override', () => withClock(NOW, () => {
  // BE-P0-21: Pregnancy daily carbohydrate floor >= 175g
  const preg = generate(empty(), {
    ...BASE_USER,
    sex: 'female',
    weight: 66,
    height: 164,
    goal: 'maintain',
    dietType: 'balanced',
    maternalStatus: 'pregnant_t2',
    diseases: []
  }, 'wave1-preg-1');
  assert.ok(preg.plans[0].targets.carbs >= 175, `Pregnancy carbs target must be >= 175g, got ${preg.plans[0].targets.carbs}`);

  // X-18: profile_clinical_update updates medical conditions safely and regenerates plan
  const baseState = generate(empty(), BASE_USER, 'wave1-clin-1');
  const updated = command(structuredClone(baseState), 'profile_clinical_update', {
    diseases: ['hypertension'],
    injuries: ['knee_pain'],
    healthConfirmed: true
  });
  assert.ok(updated.profile.diseases.includes('hypertension'));
  assert.ok(updated.onboarding.workoutPrefs.injuries.includes('knee_pain'));
  assert.ok(updated.plans.length >= 2, 'Clinical profile change should regenerate nutrition plan');

  // X-19: Goal-reached free maintenance transition via profile_clinical_update (and maintenance adaptation remains Free)
  const goalState = generate(empty(), { ...BASE_USER, weight: 80, targetWeight: 78, goal: 'lose', entitlement: 'free' }, 'wave1-goal-1');
  const atGoal = command(structuredClone(goalState), 'weight', { kg: 77.8, date: TODAY });
  const transitioned = command(structuredClone(atGoal), 'profile_clinical_update', { goal: 'maintain', targetWeight: 78 });
  assert.equal(transitioned.profile.goal, 'maintain');

  // X-21: Today travel workout override is loggable end-to-end
  const ovState = structuredClone(baseState);
  const override = createTodaySessionOverride(ovState, { date: TODAY, location: 'home', equipment: ['none'], durationMinutes: 30 });
  assert.ok(override?.exercises?.length >= 2);
  ovState.todayWorkoutOverrides = { [TODAY]: override };
  const firstEx = override.exercises[0];
  const logged = command(ovState, 'workout', {
    date: TODAY,
    exerciseId: firstEx.id,
    sets: [{ reps: 10, kg: 0, rir: 2 }]
  });
  assert.ok(logged.workoutLogs.some(l => l.exerciseId === firstEx.id && l.date === TODAY));
}));

test('Migration 0012 applies cleanly on Miniflare D1 with FTS5 Arabic search and all 50 Halal barcodes', async () => {
  const mf = new Miniflare({ modules: true, script: 'export default { fetch(){ return new Response("ok"); } }', d1Databases: ['DB'] });
  try {
    const db = await mf.getD1Database('DB');
    await migrateLocal(db);

    // Verify Almarai (SKU_01) and Puck processed cheese (SKU_48 with inorganicPhosphorusAdditive)
    const almarai = await lookupBarcode(db, {}, '6281007032568');
    assert.equal(almarai.brand, 'Almarai');
    assert.equal(almarai.provenance, 'seeded_reference');
    assert.equal(almarai.valuesPer100g.energy, 60);

    const puck = await lookupBarcode(db, {}, '5711953153020');
    assert.equal(puck.brand, 'Puck');
    assert.equal(puck.inorganicPhosphorusAdditive, true);

    // Verify alcohol-named OFF rows are purged
    await assert.rejects(() => lookupBarcode(db, {}, '8714800014434'), err => err.code === 'BARCODE_NOT_FOUND');

    // Verify FTS5 tables exist and support Arabic orthographic insert + MATCH
    await db.prepare(
      `INSERT INTO catalog_foods (id, name_en, name_ar, name_ar_norm, aliases, aliases_norm, category, kcal, protein, carbs, fat, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('test_rice_1', 'Egyptian Rice', 'أرز مصري مطبوخ', normalizeAr('أرز مصري مطبوخ'), 'رز', normalizeAr('رز'), 'grains', 138, 2.7, 29, 0.3, 'curafit-mena-v5').run();
    await db.prepare(`INSERT INTO catalog_foods_fts(catalog_foods_fts) VALUES('rebuild')`).run();
    const hit = await db.prepare(`SELECT count(*) AS c FROM catalog_foods_fts WHERE catalog_foods_fts MATCH ?`).bind(normalizeAr('ارز')).first();
    assert.equal(hit.c, 1);
  } finally {
    await mf.dispose();
  }
});

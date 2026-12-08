import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Miniflare } from 'miniflare';
import { migrateLocal } from '../scripts/local-migrations.mjs';
import { empty, generate, previewPlan, evaluateEligibility, dailyWaterTarget } from '../server/coaching.mjs';
import { getPlanGroceryList, lookupBarcode, lookupBarcodeIdentity } from '../server/nutrition-tools.mjs';
import { estimateRawPurchaseGrams, resolveShoppingHouseholdMeasure } from '../grocery-consolidation.mjs';
import { isValidGs1 } from '../scripts/ingest-mena-barcodes-v6.mjs';
import { getFoodCatalogItem, searchFoodCatalog, getFoodCatalogManifest } from '../server/food-catalog.mjs';
import {
  getPortionRegistry,
  getPortionArchetypes,
  getPortionArchetypeByUnitKey,
  getRegionalPortionOverrides,
  getCookingYieldsRegistry,
  resolveCookingYieldByPlanningKey,
  resolveDensityGramsForUnit,
  getUnitKeyLabels
} from '../nutrition-portion-archetypes.mjs';
import {
  CLINICAL_MATRIX_VERSION,
  CLINICAL_MATRIX_CONDITIONS,
  NEW_V6_CLINICAL_CONDITIONS,
  getClinicalConditionRule,
  getLifeStageModifier,
  getHighAcuityTriggers,
  resolveClinicalNutritionProfile
} from '../clinical-nutrition-matrix.mjs';
import { SUPPORTED_WELLNESS_CONDITIONS } from '../coaching-shared.mjs';
import { medicalContraindicatedKeys, isDietUnsafeForProfile } from '../diet-patterns.mjs';
import { isForbiddenNonHalalItem } from '../scripts/ingest-nutrition-enrichment.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const FORBIDDEN_VOICE_RE = /\b(AI|AI Coach|Smart Coach|automated|automatic|automatically|algorithm|algorithmic|engine|bot|LLM)\b|\u0622\u0644\u064A|\u0627\u0644\u0630\u0643\u064A|\u0645\u062D\u0631\u0643/i;
const RESIDUAL_FOOTNOTE_RE = /(?:\)\d{1,3}(?=[\s.,;:!?]|$)|[a-z]{4,}\d{1,3}(?=[.,;)\s]|$))/i;

const BASE_DRAFT = {
  name: 'V6 Persona',
  birthDate: '1993-05-12',
  sex: 'male',
  weight: 80,
  height: 175,
  goal: 'maintain',
  goalPace: 'moderate',
  activity: 'light',
  serviceTrack: 'nutrition_only',
  dietType: 'balanced',
  region: 'egypt',
  budget: 'medium',
  mealsCount: 4,
  diseases: [],
  injuries: [],
  excludedGroups: [],
  maternalStatus: 'none',
  healthConfirmed: true
};

test('Doc 1 v6: 55 portion archetypes, 4 regional overrides, 33 cooking yields, density resolver, and zero footnote leaks', () => {
  assert.equal(getPortionRegistry().length, 80);
  const archetypes = getPortionArchetypes();
  assert.equal(archetypes.length, 55);
  assert.equal(getCookingYieldsRegistry().length, 33);

  const unitLabels = getUnitKeyLabels();
  for (const arch of archetypes) {
    assert.ok(arch.unitKey && Object.hasOwn(unitLabels, arch.unitKey), `Archetype ${arch.id} unitKey missing from UNIT_KEY_LABELS`);
    assert.ok(arch.labelArSingular && arch.labelArDual && arch.labelArPlural && arch.labelEn, `Archetype ${arch.id} missing bilingual singular/dual/plural labels`);
    assert.ok(arch.regionGrams && arch.regionGrams.egypt > 0 && arch.regionGrams.gulf > 0 && arch.regionGrams.levant > 0 && arch.regionGrams.maghreb > 0, `Archetype ${arch.id} incomplete regionGrams`);
    if (arch.notes) {
      const m = arch.notes.match(RESIDUAL_FOOTNOTE_RE);
      assert.equal(m, null, `Footnote leak in ${arch.id} notes: ${m?.[0]}`);
    }
  }

  for (const region of ['egypt', 'gulf', 'levant', 'maghreb']) {
    const ov = getRegionalPortionOverrides(region);
    assert.ok(ov && ov.localeNameEn && ov.defaultBreadUnitKey && ov.defaultRiceYieldId, `Missing regional override fields for ${region}`);
  }

  // Regional weight calibration & density resolution
  assert.equal(resolveDensityGramsForUnit('baladi_loaf', null, 'egypt'), 90);
  assert.equal(resolveDensityGramsForUnit('yogurt_tub', null, 'egypt'), 105);
  assert.equal(resolveDensityGramsForUnit('yogurt_tub', null, 'gulf'), 170);
  assert.equal(resolveDensityGramsForUnit('yogurt_tub', null, 'levant'), 150);
  assert.equal(resolveDensityGramsForUnit('yogurt_tub', null, 'maghreb'), 110);
  const tbOil = getPortionArchetypeByUnitKey('tbsp_oil', 'egypt');
  assert.ok(tbOil && tbOil.resolvedGrams === 13.5);

  // 33 cooking yields (YLD_07 rolled oats porridge 5.3x, YLD_25 whole tilapia 0.35x)
  const oatsYield = resolveCookingYieldByPlanningKey('oats');
  assert.equal(oatsYield?.yieldId, 'YLD_07');
  assert.equal(oatsYield?.yieldFactor, 5.3);
  const riceYield = resolveCookingYieldByPlanningKey('rice');
  assert.equal(riceYield?.yieldId, 'YLD_01');
  assert.equal(riceYield?.yieldFactor, 2.8);
  const wholeBolti = resolveCookingYieldByPlanningKey('whole_tilapia');
  assert.equal(wholeBolti?.yieldId, 'YLD_25');
  assert.equal(wholeBolti?.yieldFactor, 0.35);
});

test('Doc 2 v6: 22 conditions, 3 life stages, 15 high-acuity triggers, deterministic merge precedence, and all 6 new conditions generate feasible plans', () => {
  assert.equal(CLINICAL_MATRIX_VERSION, '2026.12-clinical-matrix-v6');
  assert.equal(CLINICAL_MATRIX_CONDITIONS.length, 22);
  assert.equal(NEW_V6_CLINICAL_CONDITIONS.length, 6);
  assert.equal(getHighAcuityTriggers().length, 15);
  assert.ok(getLifeStageModifier('pregnancy'));
  assert.ok(getLifeStageModifier('lactation'));
  assert.ok(getLifeStageModifier('senior_70_plus'));

  for (const cond of CLINICAL_MATRIX_CONDITIONS) {
    assert.ok(SUPPORTED_WELLNESS_CONDITIONS.has(cond), `SUPPORTED_WELLNESS_CONDITIONS missing ${cond}`);
    assert.ok(getClinicalConditionRule(cond), `Condition rule missing for ${cond}`);
  }

  // Deterministic merge precedence: hard > soft > preferred, water_cap_ml overrides water_bonus_ml, blocked_diets = union
  const ckdGout = resolveClinicalNutritionProfile({
    diseases: ['kidney', 'gout'],
    age: 50,
    sex: 'male',
    dietType: 'balanced'
  });
  assert.equal(ckdGout.mergedBounds.water_cap_ml, 1500);
  assert.equal(ckdGout.mergedBounds.effective_water_bonus_ml, 0);
  assert.ok(ckdGout.conflictEscalations.includes('HYDRATION_BOUND_CONFLICT'));
  assert.ok(ckdGout.requiresSpecialistReview);
  assert.ok(ckdGout.triggeredHighAcuity.some(t => t.triggerId === 'ckd_plus_kidney_stones_or_gout_hydration_conflict'));

  // Calcium CKD conflict (kidney + osteoporosis -> calcium min 1200 > 1000)
  const ckdOsteo = resolveClinicalNutritionProfile({
    diseases: ['kidney', 'osteoporosis'],
    age: 62,
    sex: 'female'
  });
  assert.ok(ckdOsteo.conflictEscalations.includes('CALCIUM_CKD_CONFLICT'));
  assert.ok(ckdOsteo.requiresSpecialistReview);

  // Protein bound conflict (kidney max 0.8 < hyperthyroid min 1.2)
  const ckdHyper = resolveClinicalNutritionProfile({
    diseases: ['kidney', 'hyperthyroid'],
    age: 45,
    sex: 'female'
  });
  assert.ok(ckdHyper.conflictEscalations.includes('PROTEIN_BOUND_CONFLICT'));
  assert.ok(ckdHyper.triggeredHighAcuity.some(t => t.triggerId === 'ckd_plus_hyperthyroid_catabolic_conflict'));

  // Lab & medication high-acuity triggers in evaluateEligibility
  const highTgElig = evaluateEligibility({
    ...BASE_DRAFT,
    diseases: ['cholesterol'],
    labs: { triglycerides_mg_dl: 620 }
  });
  assert.equal(highTgElig.status, 'requires_review');
  assert.ok(highTgElig.clinicalMatrix.triggeredHighAcuity.some(t => t.triggerId === 'severe_hypertriglyceridemia'));
  assert.ok(!FORBIDDEN_VOICE_RE.test(JSON.stringify(highTgElig)));
  assert.ok(!/[\u0600-\u06FF]/.test(JSON.stringify(highTgElig)));

  const sglt2Keto = evaluateEligibility({
    ...BASE_DRAFT,
    diseases: ['diabetes_t2'],
    dietType: 'keto',
    clinicalFlags: { taking_sglt2_inhibitor: true }
  });
  assert.equal(sglt2Keto.status, 'requires_review');
  assert.ok(sglt2Keto.clinicalMatrix.triggeredHighAcuity.some(t => t.triggerId === 'diabetes_medicated_fasting_or_ketogenic_request'));

  // Unmanageable single condition escalation
  const dialysisElig = evaluateEligibility({ ...BASE_DRAFT, diseases: ['dialysis'] });
  assert.equal(dialysisElig.status, 'requires_review');
  assert.ok(dialysisElig.clinicalMatrix.triggeredHighAcuity.some(t => t.triggerId === 'dialysis'));

  // All 6 new v6 conditions: blocked diets enforced, hydration bonuses calibrated, 7-day plan feasible across all 4 regions
  for (const cond of NEW_V6_CLINICAL_CONDITIONS) {
    assert.equal(isDietUnsafeForProfile('keto', { diseases: [cond] }), true, `keto must be unsafe for ${cond}`);
    assert.equal(isDietUnsafeForProfile('intermittent_fasting', { diseases: [cond] }), true, `IF must be unsafe for ${cond}`);
    assert.throws(() => previewPlan({ ...BASE_DRAFT, diseases: [cond], dietType: 'keto' }), err => err.code === 'MEDICAL_DIET_CONFLICT');
    assert.throws(() => previewPlan({ ...BASE_DRAFT, diseases: [cond], dietType: 'intermittent_fasting' }), err => err.code === 'MEDICAL_DIET_CONFLICT');

    if (cond === 'kidney_stones') {
      assert.throws(() => previewPlan({ ...BASE_DRAFT, diseases: [cond], dietType: 'high_protein' }), err => err.code === 'MEDICAL_DIET_CONFLICT');
    }
    if (cond === 'gallbladder') {
      assert.throws(() => previewPlan({ ...BASE_DRAFT, diseases: [cond], dietType: 'low_carb' }), err => err.code === 'MEDICAL_DIET_CONFLICT');
    }

    const blockedSet = medicalContraindicatedKeys({ diseases: [cond] });
    for (const region of ['egypt', 'gulf', 'levant', 'maghreb']) {
      const draft = { ...BASE_DRAFT, diseases: [cond], region, budget: region === 'gulf' ? 'low' : 'medium' };
      const elig = evaluateEligibility(draft);
      assert.equal(elig.status, 'eligible', `Expected eligible for ${cond} in ${region}, got ${JSON.stringify(elig.reasons)}`);
      assert.ok(elig.clinicalMatrix.activeConditions.includes(cond));

      const prev = previewPlan(draft);
      assert.equal(prev.feasibility.nutritionFeasible, true, `Expected nutritionFeasible for ${cond} in ${region}: ${JSON.stringify(prev.feasibility.blockingConflicts)}`);
      const gen = generate(empty(), draft, `v6-${cond}-${region}`);
      const plan = gen.plans[0];
      assert.equal(plan.days.length, 7);

      // Verify zero contraindicated planning keys served in any day
      for (const day of plan.days) {
        for (const meal of day.meals) {
          for (const ing of meal.snapshot.ingredients || []) {
            assert.ok(!blockedSet.has(ing.key), `${cond}/${region}: served contraindicated key ${ing.key}`);
          }
        }
      }
    }
  }

  // Hydration bonuses for stone/hyperthyroid/gallbladder + CKD cap override
  const baseWater = dailyWaterTarget({ profile: { weight: 80, height: 175, sex: 'male', age: 30, activity: 'light', region: 'levant', diseases: [] }, preferences: { diet: 'balanced', region: 'levant' } }, '2026-12-07');
  const stonesWater = dailyWaterTarget({ profile: { weight: 80, height: 175, sex: 'male', age: 30, activity: 'light', region: 'levant', diseases: ['kidney_stones'] }, preferences: { diet: 'balanced', region: 'levant' } }, '2026-12-07');
  assert.equal(stonesWater.bonuses.clinicalMl - baseWater.bonuses.clinicalMl, 1000);
  const ckdStonesWater = dailyWaterTarget({ profile: { weight: 80, height: 175, sex: 'male', age: 30, activity: 'light', region: 'levant', diseases: ['kidney', 'kidney_stones'] }, preferences: { diet: 'balanced', region: 'levant' } }, '2026-12-07');
  assert.ok(ckdStonesWater.liters <= 2.5, 'CKD + kidney_stones must still enforce 2.5 L hard renal cap');
});

test('Doc 3 v6: 100 MENA adaptive meals normalized, Halal-safe, 11-nutrient complete, planning-linked, and searchable across all 4 regions', () => {
  const pl = JSON.parse(readFileSync(resolve(ROOT, 'data/planning-library.json'), 'utf8'));
  const plKeys = new Set(Object.keys(pl.ingredients || {}));
  const rawV6 = JSON.parse(readFileSync(resolve(ROOT, 'data/mena-adaptive-meals-v6.json'), 'utf8'));
  const unitLabels = getUnitKeyLabels();

  assert.equal(rawV6.schema_version, '2026.12-adaptive-meals-v6');
  assert.equal(rawV6.meals.length, 100);

  const regionCounts = { egypt: 0, gulf: 0, levant: 0, maghreb: 0 };
  for (const meal of rawV6.meals) {
    assert.equal(isForbiddenNonHalalItem(meal), false, `Non-Halal meal in v6: ${meal.id}`);
    assert.ok(Object.hasOwn(unitLabels, meal.unit_key), `Missing UNIT_KEY_LABELS entry for ${meal.unit_key}`);
    assert.ok(!meal.regions.includes('saudi_gulf'), `Unnormalized saudi_gulf region in ${meal.id}`);
    for (const r of meal.regions) {
      assert.ok(Object.hasOwn(regionCounts, r), `Unexpected region ${r} in ${meal.id}`);
      regionCounts[r]++;
    }
    for (const nk of ['energy', 'protein', 'carbs', 'fat', 'fiber', 'saturated', 'sugars', 'sodium', 'potassium', 'phosphorus', 'iron']) {
      assert.ok(Number.isFinite(Number(meal.nutrition_per_100g_cooked[nk])), `${meal.id} missing per-100g ${nk}`);
      assert.ok(Number.isFinite(Number(meal.nutrition_per_serving[nk])), `${meal.id} missing per-serving ${nk}`);
    }
    for (const ing of meal.ingredients) {
      if (ing.planning_key !== null) {
        assert.ok(plKeys.has(ing.planning_key), `${meal.id} ingredient ${ing.ingredient_key} mapped to unknown planning_key ${ing.planning_key}`);
      }
    }

    // O(1) lookup via server/food-catalog.mjs
    const catItem = getFoodCatalogItem(meal.id);
    assert.ok(catItem, `getFoodCatalogItem failed for ${meal.id}`);
    assert.equal(catItem.source, 'curafit-mena-v6');
    assert.equal(catItem.status, 'approved');
    assert.ok(Array.isArray(catItem.portions) && catItem.portions.length >= 2);
  }

  assert.ok(regionCounts.egypt > 0 && regionCounts.gulf > 0 && regionCounts.levant > 0 && regionCounts.maghreb > 0);

  // Manifest version & counts
  const manifest = getFoodCatalogManifest();
  assert.equal(manifest.version, '0.6.0-data.5+mena-v6');
  assert.equal(manifest.counts.menaV6AdaptiveMeals, 100);
  assert.equal(manifest.counts.portionArchetypes, 55);
  assert.equal(manifest.counts.cookingYields, 33);
  assert.equal(manifest.counts.clinicalMatrixConditions, 22);
  assert.equal(manifest.counts.clinicalMatrixVersion, '2026.12-clinical-matrix-v6');

  // Searchable MENA v6 dish via Arabic query
  const koshariV6 = searchFoodCatalog({ q: 'كشري مصري بيتي متوازن', region: 'egypt', limit: 10 });
  assert.ok(koshariV6.items.some(i => i.id === 'eg_meal_koshary_light' && i.source === 'curafit-mena-v6'));
  const koshariById = getFoodCatalogItem('eg_meal_foul_olive_lemon');
  assert.equal(koshariById?.source, 'curafit-mena-v6');
  const kabsaSearch = searchFoodCatalog({ q: mealNameSample(rawV6.meals, 'gulf'), region: 'gulf', limit: 20 });
  assert.ok(kabsaSearch.items.some(i => i.source === 'curafit-mena-v6'), 'Gulf v6 meal must be searchable in food catalog');
});

function mealNameSample(meals, region) {
  const hit = meals.find(m => m.regions.includes(region));
  return hit.name_ar.split(' ').slice(0, 3).join(' ');
}

test('OpenFoodFacts + Doc 4 MENA v6 barcodes & Migration 0014: >=2000 Halal GS1/Atwater-valid SKUs, 868 Doc 4 identities, preserves seeded_reference, serves live D1 lookup & clinical micros', async () => {
  const barcodesArtifact = JSON.parse(readFileSync(resolve(ROOT, 'data/barcodes-mena-v6.json'), 'utf8'));
  assert.equal(barcodesArtifact.schema_version, '2026.12-barcodes-mena-v6');
  assert.ok(barcodesArtifact.barcodes.length >= 2050, `Expected >= 2050 v6 barcodes, got ${barcodesArtifact.barcodes.length}`);
  assert.equal(barcodesArtifact.counts.seeded_reference, 50);
  assert.ok(barcodesArtifact.counts.curated_label_v6 >= 73, `Expected >= 73 curated_label_v6 rows after 0016+0017 enrichment, got ${barcodesArtifact.counts.curated_label_v6}`);
  assert.ok(barcodesArtifact.counts.openfoodfacts >= 2000, `Expected >= 2000 openfoodfacts SKUs, got ${barcodesArtifact.counts.openfoodfacts}`);
  assert.equal(barcodesArtifact.identities.length, 868, 'Expected all 868 Doc 4 verified barcode identities');
  for (const r of ['egypt', 'gulf', 'levant', 'maghreb']) {
    assert.ok(barcodesArtifact.counts.by_region[r] > 100, `Expected > 100 barcodes for ${r}, got ${barcodesArtifact.counts.by_region[r]}`);
  }

  for (const b of barcodesArtifact.barcodes) {
    assert.equal(isValidGs1(b.barcode), true, `Invalid GS1 checksum: ${b.barcode}`);
    assert.equal(isForbiddenNonHalalItem({ ...b, aliases: b.brand ? [b.brand] : [] }), false, `Non-Halal barcode: ${b.barcode} ${b.name_en}`);
    const v = b.values_per_100g || {};
    assert.ok(Number.isFinite(Number(v.energy)) && Number(v.energy) >= 0 && Number(v.energy) <= 900);
    assert.ok(Number.isFinite(Number(v.protein)) && Number(v.protein) >= 0 && Number(v.protein) <= 100);
    assert.ok(Number.isFinite(Number(v.carbs)) && Number(v.carbs) >= 0 && Number(v.carbs) <= 100);
    assert.ok(Number.isFinite(Number(v.fat)) && Number(v.fat) >= 0 && Number(v.fat) <= 100);
  }

  for (const idRow of barcodesArtifact.identities) {
    assert.equal(isValidGs1(idRow.barcode), true, `Invalid Doc 4 identity GS1 checksum: ${idRow.barcode}`);
    assert.equal(isForbiddenNonHalalItem({ ...idRow, aliases: idRow.brand ? [idRow.brand] : [] }), false, `Non-Halal Doc 4 identity: ${idRow.barcode} ${idRow.name_en}`);
  }

  const mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } }',
    d1Databases: ['DB']
  });
  try {
    const db = await mf.getD1Database('DB');
    await migrateLocal(db);

    const badVerified = await db.prepare("SELECT COUNT(*) AS c FROM food_barcodes WHERE provenance='verified_brand' AND submitted_by_user_id IS NULL").first();
    const seededCount = await db.prepare("SELECT COUNT(*) AS c FROM food_barcodes WHERE provenance='seeded_reference'").first();
    const curatedCount = await db.prepare("SELECT COUNT(*) AS c FROM food_barcodes WHERE provenance='curated_label_v6'").first();
    const offCount = await db.prepare("SELECT COUNT(*) AS c FROM food_barcodes WHERE provenance='openfoodfacts'").first();
    assert.equal(Number(badVerified?.c || 0), 0, 'Must never store unsubmitted rows as verified_brand');
    assert.ok(Number(seededCount?.c || 0) >= 600, `Migration 0014 must preserve >= 600 seeded_reference rows, got ${seededCount?.c}`);
    assert.ok(Number(curatedCount?.c || 0) >= 20, `Expected >= 20 curated_label_v6 Doc 4 Tier-1 rows after 0014, got ${curatedCount?.c}`);
    assert.ok(Number(offCount?.c || 0) >= 1500, `Expected >= 1500 openfoodfacts MENA rows after 0014, got ${offCount?.c}`);

    // Curated Almarai SKU stays seeded_reference
    const almarai = await lookupBarcode(db, { ENABLE_OPENFOODFACTS: 'false' }, '6281007032568');
    assert.equal(almarai.provenance, 'seeded_reference');

    // Doc 4 Tier-1 Egyptian clinical SKU resolves with exact potassium/phosphorus and null sodium NOT turned into 0
    const juhaynaGreek = await lookupBarcode(db, { ENABLE_OPENFOODFACTS: 'false' }, '6222014352065');
    assert.equal(juhaynaGreek.barcode, '6222014352065');
    assert.equal(juhaynaGreek.provenance, 'curated_label_v6');
    assert.equal(juhaynaGreek.isApproximate, false);
    assert.equal(juhaynaGreek.valuesPer100g.potassium, 141);
    assert.equal(juhaynaGreek.valuesPer100g.phosphorus, 137);
    assert.equal(juhaynaGreek.valuesPer100g.sodium, undefined);

    // Doc 4 Tier-1 Atyab SKU preserves inorganicPhosphorusAdditive flag for CKD safety
    const atyab = await lookupBarcode(db, { ENABLE_OPENFOODFACTS: 'false' }, '6224001184468');
    assert.equal(atyab.isApproximate, false);
    assert.equal(atyab.inorganicPhosphorusAdditive, true);

    // Migration 0016 enriched sibling SKU resolves with exact nutrition and has_verified_nutrition = 1
    const enrichedJuhayna = await lookupBarcode(db, { ENABLE_OPENFOODFACTS: 'false' }, '6223000350003');
    assert.equal(enrichedJuhayna.barcode, '6223000350003');
    assert.equal(enrichedJuhayna.provenance, 'curated_label_v6');
    assert.equal(enrichedJuhayna.valuesPer100g.energy, 57);
    const enrichedIdRow = await db.prepare('SELECT has_verified_nutrition FROM barcode_identities WHERE barcode=?').bind('6223000350003').first();
    assert.equal(Number(enrichedIdRow?.has_verified_nutrition || 0), 1);

    // Migration 0017 OFF brand bulk & normalized sibling SKUs resolve cleanly in D1
    const spiro330 = await lookupBarcode(db, { ENABLE_OPENFOODFACTS: 'false' }, '6225000381629');
    assert.equal(spiro330.barcode, '6225000381629');
    assert.equal(spiro330.valuesPer100g.energy, 47);
    const nescafe190 = await lookupBarcode(db, { ENABLE_OPENFOODFACTS: 'false' }, '6221007041818');
    assert.equal(nescafe190.valuesPer100g.energy, 0);

    // Newly harvested Egypt/MENA OpenFoodFacts SKU resolves instantly from D1 without external network
    const sampleOff = barcodesArtifact.barcodes.find(x => x.provenance === 'openfoodfacts' && x.regions.includes('egypt'));
    assert.ok(sampleOff);
    const offHit = await lookupBarcode(db, { ENABLE_OPENFOODFACTS: 'false' }, sampleOff.barcode);
    assert.equal(offHit.barcode, sampleOff.barcode);
    assert.equal(offHit.provenance, 'openfoodfacts');
    assert.equal(offHit.isApproximate, false);

    // Migration 0015 seeds all 868 Doc 4 identities and serves zero-quota lookupBarcodeIdentity
    const idCount = await db.prepare('SELECT COUNT(*) AS c FROM barcode_identities').first();
    assert.equal(Number(idCount?.c || 0), 868);
    const juhaynaIdentity = await lookupBarcodeIdentity(db, '6223000350003');
    assert.equal(juhaynaIdentity.barcode, '6223000350003');
    assert.match(juhaynaIdentity.nameEn, /Juhayna/i);
    assert.equal(juhaynaIdentity.unitBasis, '100ml');
    assert.equal(juhaynaIdentity.inorganicPhosphorusAdditive, false);

    const pPlusIdentity = barcodesArtifact.identities.find(x => x.inorganic_phosphorus_additive === true);
    assert.ok(pPlusIdentity);
    const pPlusResolved = await lookupBarcodeIdentity(db, pPlusIdentity.barcode);
    assert.equal(pPlusResolved.inorganicPhosphorusAdditive, true);

    await assert.rejects(() => lookupBarcodeIdentity(db, '9999999999999'), err => err.code === 'BARCODE_NOT_FOUND');
  } finally {
    await mf.dispose();
  }
});

test('Grocery consolidation v6: uses Doc 1 cooking yields and region-aware MENA household measures', () => {
  // Doc 1 scientific cooking yields take precedence over legacy constants
  assert.equal(estimateRawPurchaseGrams('rice', 280, 'cooked'), 100);
  assert.equal(estimateRawPurchaseGrams('pasta', 235, 'cooked'), 100);
  assert.equal(estimateRawPurchaseGrams('chicken', 730, 'cooked'), 1000);

  // Region-aware household measures across all 4 regions
  assert.equal(resolveShoppingHouseholdMeasure('bread', 180, null, 'egypt')?.unitKey, 'baladi_loaf');
  assert.equal(resolveShoppingHouseholdMeasure('bread', 130, null, 'gulf')?.unitKey, 'arabic_loaf');
  assert.equal(resolveShoppingHouseholdMeasure('bread', 130, null, 'levant')?.unitKey, 'pita_loaf');
  assert.equal(resolveShoppingHouseholdMeasure('bread', 140, null, 'maghreb')?.unitKey, 'khobz_piece');

  assert.equal(resolveShoppingHouseholdMeasure('yogurt', 340, null, 'gulf')?.unitCount, 2);
  assert.equal(resolveShoppingHouseholdMeasure('yogurt', 300, null, 'levant')?.unitCount, 2);
  assert.equal(resolveShoppingHouseholdMeasure('yogurt', 220, null, 'maghreb')?.unitCount, 2);

  const syntheticPlan = {
    id: 'plan-region-grocery-v6',
    start_date: '2026-12-07',
    days: [{
      date: '2026-12-07',
      meals: [{
        id: 'm-gulf-1',
        slot: 'breakfast',
        snapshot: {
          ingredients: [
            { key: 'bread', name: 'خبز', grams: '130' },
            { key: 'yogurt', name: 'زبادي', grams: '340' },
            { key: 'chicken', name: 'صدور دجاج', grams: '730', state: 'cooked' }
          ]
        }
      }]
    }]
  };

  const gulfGroc = getPlanGroceryList({ preferences: { region: 'gulf', budget: 'medium' }, foodEntries: [], groceryChecks: {} }, syntheticPlan, 'all', '2026-12-07');
  const gulfItems = gulfGroc.categories.flatMap(c => c.items);
  const gulfBread = gulfItems.find(i => i.ingredientKey === 'bread');
  const gulfYogurt = gulfItems.find(i => i.ingredientKey === 'yogurt');
  const gulfChicken = gulfItems.find(i => i.ingredientKey === 'chicken');
  assert.equal(gulfBread?.householdUnitKey, 'arabic_loaf');
  assert.equal(gulfBread?.householdUnitCount, 2);
  assert.equal(gulfYogurt?.householdUnitCount, 2);
  assert.equal(gulfChicken?.estimatedRawGrams, 1000);
  assert.equal(gulfChicken?.marketQuantityAr, '1 كجم');
});

test('lookupBarcodeIdentity falls back to Open Food Facts name-only products and caches identity hint', async () => {
  const mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("ok"); } }', d1Databases: { DB: 'test-off-id' } });
  const origFetch = globalThis.fetch;
  try {
    const db = await mf.getD1Database('DB');
    const rawDdl = readFileSync(resolve('drizzle/0015_barcode_identities_v6.sql'), 'utf8').split('--> statement-breakpoint')[0];
    const ddl = rawDdl.split('\n').filter(line => !line.trim().startsWith('--')).join(' ').trim();
    await db.prepare(ddl).run();

    let offCalls = 0;
    globalThis.fetch = async (url) => {
      if (String(url).includes('world.openfoodfacts.org/api/v2/product/6221333001784.json')) {
        offCalls += 1;
        return new Response(JSON.stringify({
          status: 1,
          product: {
            product_name: 'شبتوس فشار طماطم ملهلبه',
            brands: null,
            categories_tags: ['en:snacks'],
            additives_tags: ['en:e450']
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const hint = await lookupBarcodeIdentity(db, '6221333001784', { ENABLE_OPENFOODFACTS: 'true' });
    assert.equal(offCalls, 1);
    assert.equal(hint.nameAr, 'شبتوس فشار طماطم ملهلبه');
    assert.equal(hint.nameEn, 'شبتوس فشار طماطم ملهلبه');
    assert.equal(hint.inorganicPhosphorusAdditive, true);
    assert.equal(hint.hasVerifiedNutrition, false);

    // Second lookup reads cached row from barcode_identities without hitting Open Food Facts again
    const cached = await lookupBarcodeIdentity(db, '6221333001784', { ENABLE_OPENFOODFACTS: 'true' });
    assert.equal(offCalls, 1);
    assert.equal(cached.nameAr, 'شبتوس فشار طماطم ملهلبه');
  } finally {
    globalThis.fetch = origFetch;
    await mf.dispose();
  }
});

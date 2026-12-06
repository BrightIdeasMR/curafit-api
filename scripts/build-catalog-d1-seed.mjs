#!/usr/bin/env node
/**
 * CuraFit D1 Catalog v5 FTS5 & Halal Barcodes Migration + Seed Builder (BRI-8)
 *
 * Generates:
 * 1. `drizzle/0012_catalog_v5_fts5_and_barcodes.sql` — relational catalog & FTS5 tables
 *    (`catalog_foods`, `catalog_foods_fts`, `food_portions`, `catalog_exercises`,
 *    `catalog_exercises_fts`, `food_portions_registry`, `cooking_yields`) plus all 50
 *    Modulo-10 verified EAN-13 Halal MENA supermarket SKUs (`SKU_01..SKU_50`).
 * 2. `build-artifacts/d1-catalog-v5-seed.sql` — deterministic batched D1 seed file for
 *    loading the full Halal food/portion/exercise catalog into Cloudflare D1.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalize as normalizeAr } from '../core.mjs';
import { enrichExercise, enrichMuscleCatalog } from '../server/workouts-insights.mjs';
import { catalog, primaryRegions, muscleRegions } from '../server/workouts.mjs';
import { EGYPTIAN_SYNONYMS } from '../server/food-catalog.mjs';
import {
  buildCuratedPortions,
  buildArchetypePortions,
  resolveCuratedClinicalValues,
  resolveYieldMetadata,
  resolveStructuredAllergens,
  classifyFoodArchetype,
  getCuratedMenaDishes
} from '../nutrition-portion-archetypes.mjs';
import { isValidEan13 } from './ingest-nutrition-enrichment.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
}

function sqlStr(val) {
  if (val == null) return 'NULL';
  return `'${String(val).replace(/'/g, "''")}'`;
}

function sqlNum(val) {
  if (val == null || !Number.isFinite(Number(val))) return 'NULL';
  return String(Number(val));
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function buildMigration0012(sourcePayload) {
  const skus = sourcePayload.gap_4_halal_supermarket_barcodes || [];
  if (skus.length !== 50) throw new Error(`Expected 50 Halal barcode SKUs, got ${skus.length}`);
  for (const s of skus) {
    if (!isValidEan13(s.ean13)) throw new Error(`Invalid EAN-13 check digit on ${s.sku}: ${s.ean13}`);
  }

  const statements = [];

  statements.push(`-- CuraFit Migration 0012: Catalog v5 D1 FTS5 Schema, Relational Portions & 50 Verified Halal MENA Supermarket Barcodes (BRI-8)
CREATE TABLE IF NOT EXISTS catalog_foods (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT UNIQUE NOT NULL,
  name_en TEXT NOT NULL,
  name_ar TEXT NOT NULL,
  name_ar_norm TEXT NOT NULL DEFAULT '',
  aliases TEXT NOT NULL DEFAULT '',
  aliases_norm TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL,
  categories_text TEXT NOT NULL DEFAULT '',
  regions_json TEXT NOT NULL DEFAULT '[]',
  serving_unit TEXT,
  serving_grams REAL,
  kcal REAL NOT NULL,
  protein REAL NOT NULL,
  carbs REAL NOT NULL,
  fat REAL NOT NULL,
  fiber REAL,
  sodium_mg REAL,
  potassium_mg REAL,
  phosphorus_mg REAL,
  saturated_g REAL,
  sugars_g REAL,
  iron_mg REAL,
  state TEXT NOT NULL DEFAULT 'ready_to_eat',
  archetype TEXT NOT NULL DEFAULT 'general_food',
  cooked_yield_ratio REAL NOT NULL DEFAULT 1.0,
  raw_to_cooked_available INTEGER NOT NULL DEFAULT 0,
  default_portion_id TEXT,
  allergens_json TEXT NOT NULL DEFAULT '[]',
  clinical_flags_json TEXT,
  is_recipe INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL
);`);

  statements.push(`CREATE VIRTUAL TABLE IF NOT EXISTS catalog_foods_fts USING fts5(
  id UNINDEXED,
  name_en,
  name_ar,
  name_ar_norm,
  aliases,
  aliases_norm,
  category,
  content='catalog_foods',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);`);

  statements.push(`CREATE TABLE IF NOT EXISTS food_portions (
  id TEXT PRIMARY KEY,
  food_id TEXT NOT NULL,
  unit_key TEXT NOT NULL,
  label_ar TEXT NOT NULL,
  label_en TEXT NOT NULL,
  grams REAL NOT NULL,
  unit TEXT NOT NULL DEFAULT 'g',
  is_default INTEGER NOT NULL DEFAULT 0,
  is_gram_option INTEGER NOT NULL DEFAULT 0,
  hand_cue_ar TEXT,
  hand_cue_en TEXT,
  quick_multipliers_json TEXT NOT NULL DEFAULT '[]'
);`);

  statements.push(`CREATE INDEX IF NOT EXISTS idx_food_portions_food_id ON food_portions(food_id);`);

  statements.push(`CREATE TABLE IF NOT EXISTS catalog_exercises (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT UNIQUE NOT NULL,
  slug TEXT NOT NULL,
  name_en TEXT NOT NULL,
  name_ar TEXT NOT NULL,
  name_ar_norm TEXT NOT NULL DEFAULT '',
  aliases TEXT NOT NULL DEFAULT '',
  aliases_norm TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  modality TEXT NOT NULL,
  pattern TEXT NOT NULL,
  difficulty TEXT NOT NULL,
  tracking TEXT NOT NULL,
  load_mode TEXT NOT NULL,
  laterality TEXT NOT NULL,
  mechanic TEXT NOT NULL,
  primary_regions_json TEXT NOT NULL DEFAULT '[]',
  all_regions_json TEXT NOT NULL DEFAULT '[]',
  equipment_text TEXT NOT NULL DEFAULT '',
  muscles_text TEXT NOT NULL DEFAULT '',
  media_url TEXT NOT NULL DEFAULT '',
  thumbnail_url TEXT NOT NULL DEFAULT ''
);`);

  statements.push(`CREATE VIRTUAL TABLE IF NOT EXISTS catalog_exercises_fts USING fts5(
  id UNINDEXED,
  name_en,
  name_ar,
  name_ar_norm,
  aliases,
  aliases_norm,
  tags,
  muscles_text,
  equipment_text,
  content='catalog_exercises',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);`);

  statements.push(`CREATE TABLE IF NOT EXISTS food_portions_registry (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  name_en TEXT NOT NULL,
  name_ar TEXT NOT NULL,
  region TEXT NOT NULL,
  small_grams REAL NOT NULL,
  medium_grams REAL NOT NULL,
  large_grams REAL NOT NULL,
  steps_json TEXT NOT NULL,
  hand_cue TEXT NOT NULL,
  source TEXT NOT NULL
);`);

  statements.push(`CREATE TABLE IF NOT EXISTS cooking_yields (
  id TEXT PRIMARY KEY,
  name_en TEXT NOT NULL,
  name_ar TEXT NOT NULL,
  method TEXT NOT NULL,
  yield_factor REAL NOT NULL,
  range_json TEXT NOT NULL,
  raw_kcal REAL NOT NULL,
  cooked_kcal REAL NOT NULL,
  source TEXT NOT NULL
);`);

  // Idempotent cleanup of alcohol-named OFF rows
  statements.push(`DELETE FROM food_barcodes WHERE barcode IN ('8714800014434', '5410228313854', '5206542010698', '8714800025706', '8714800017473', '8714800027878', '8714800018289', '8714800025775');`);

  // Upsert all 50 Modulo-10 verified EAN-13 Halal MENA supermarket SKUs (batched in groups of 10)
  for (const batch of chunk(skus, 10)) {
    const rows = batch.map(sku => {
      const p100 = sku.per_100 || {};
      const srv = sku.serving || {};
      const servingGrams = Number(srv.drained_g ?? srv.size ?? 100);
      const servingLabel = srv.drained_g != null
        ? `${srv.drained_g} ${srv.unit || 'g'} drained (${srv.net_g}g net)`
        : `${servingGrams} ${srv.unit || 'g'}`;
      const valuesJson = JSON.stringify({
        energy: Number(p100.kcal ?? 0),
        protein: Number(p100.prot ?? 0),
        carbs: Number(p100.carb ?? 0),
        fat: Number(p100.fat ?? 0),
        fiber: Number(p100.fib ?? 0),
        saturated: Number(p100.sfa ?? 0),
        sodium: Number(p100.na_mg ?? 0),
        sugars: Number(p100.sug ?? 0),
        ...(sku.inorg_p_add ? { inorganicPhosphorusAdditive: true } : {})
      });
      return `  (${sqlStr(sku.ean13)}, ${sqlStr(sku.ar)}, ${sqlStr(sku.en)}, ${sqlStr(sku.brand_en)}, ${sqlNum(servingGrams)}, ${sqlStr(servingLabel)}, ${sqlStr(valuesJson)}, 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z')`;
    });
    statements.push(
      `INSERT OR REPLACE INTO food_barcodes (barcode, name_ar, name_en, brand, serving_size_grams, serving_label, values_per_100g_json, provenance, submitted_by_user_id, created_at) VALUES\n${rows.join(',\n')};`
    );
  }

  return statements.join('\n--> statement-breakpoint\n') + '\n';
}

function buildD1CatalogSeed() {
  const foodsIndex = loadJson('data/index.json');
  const egyptianCurated = loadJson('data/egyptian-curated-catalog.json');
  const menaClinicalV5 = loadJson('data/mena-clinical-dishes-v5.json');
  const recipeEstimates = loadJson('data/recipe_estimates.json');
  const portionsRegistry = loadJson('data/food-portions-registry.json');
  const planningLibrary = loadJson('data/planning-library.json');
  const estimateById = new Map(recipeEstimates.map(e => [e.id, e]));
  const planningByFoodId = new Map();
  for (const ing of Object.values(planningLibrary.ingredients || {})) {
    if (ing.food_id) planningByFoodId.set(ing.food_id, ing);
  }
  const muscleCatalog = enrichMuscleCatalog();
  const regions = muscleCatalog.regions || [];

  const statements = [];
  statements.push('-- CuraFit Catalog v5 Full D1 Seed (Generated by scripts/build-catalog-d1-seed.mjs)');
  statements.push('DELETE FROM food_portions;');
  statements.push('DELETE FROM catalog_foods;');
  statements.push('DELETE FROM catalog_exercises;');
  statements.push('DELETE FROM food_portions_registry;');
  statements.push('DELETE FROM cooking_yields;');

  // 1. Portion registry (80) & cooking yields (23)
  for (const batch of chunk(portionsRegistry.portionRegistry || [], 20)) {
    const vals = batch.map(p =>
      `  (${sqlStr(p.id)}, ${sqlStr(p.category)}, ${sqlStr(p.nameEn)}, ${sqlStr(p.nameAr)}, ${sqlStr(p.region)}, ${sqlNum(p.smallGrams)}, ${sqlNum(p.mediumGrams)}, ${sqlNum(p.largeGrams)}, ${sqlStr(JSON.stringify(p.steps || []))}, ${sqlStr(p.handCue)}, ${sqlStr(p.source)})`
    );
    statements.push(`INSERT INTO food_portions_registry (id, category, name_en, name_ar, region, small_grams, medium_grams, large_grams, steps_json, hand_cue, source) VALUES\n${vals.join(',\n')};`);
  }
  for (const batch of chunk(portionsRegistry.cookingYields || [], 20)) {
    const vals = batch.map(y =>
      `  (${sqlStr(y.id)}, ${sqlStr(y.nameEn)}, ${sqlStr(y.nameAr)}, ${sqlStr(y.method)}, ${sqlNum(y.yieldFactor)}, ${sqlStr(JSON.stringify(y.range || []))}, ${sqlNum(y.rawKcal)}, ${sqlNum(y.cookedKcal)}, ${sqlStr(y.source)})`
    );
    statements.push(`INSERT INTO cooking_yields (id, name_en, name_ar, method, yield_factor, range_json, raw_kcal, cooked_kcal, source) VALUES\n${vals.join(',\n')};`);
  }

  // 2. Exercises (591)
  const exRows = catalog.exercises.map(ex => {
    const en = enrichExercise(ex);
    const primRegs = primaryRegions(ex);
    const allRegs = muscleRegions(ex);
    const equipText = (ex.equipment || []).map(e => e.equipment_id).join(' ');
    const musclesText = [...new Set([...allRegs, ...(ex.muscles || []).map(m => m.muscle_id)])].join(' ');
    const exNameAr = en?.nameAr || ex.name;
    const regionArTerms = allRegs.map(rid => regions.find(r => (r.regionId || r.id) === rid)?.nameAr).filter(Boolean);
    const exAliasesText = [...new Set([...(ex.aliases || []), ...regionArTerms])].join(' | ');
    return `  (${sqlStr(ex.id)}, ${sqlStr(ex.slug)}, ${sqlStr(ex.name)}, ${sqlStr(exNameAr)}, ${sqlStr(normalizeAr(exNameAr))}, ${sqlStr(exAliasesText)}, ${sqlStr(normalizeAr(exAliasesText))}, ${sqlStr((ex.tags || []).join(' | '))}, ${sqlStr(ex.modality || 'strength')}, ${sqlStr(ex.pattern || 'other')}, ${sqlStr(ex.difficulty || 'intermediate')}, ${sqlStr(ex.tracking || 'weight_reps')}, ${sqlStr(ex.loadMode || 'external')}, ${sqlStr(ex.laterality || 'bilateral')}, ${sqlStr(ex.mechanic || 'compound')}, ${sqlStr(JSON.stringify(primRegs))}, ${sqlStr(JSON.stringify(allRegs))}, ${sqlStr(equipText)}, ${sqlStr(musclesText)}, ${sqlStr(en?.mediaUrl || ex.mediaUrl || '')}, ${sqlStr(en?.thumbnailUrl || ex.thumbnailUrl || '')})`;
  });
  for (const batch of chunk(exRows, 25)) {
    statements.push(`INSERT INTO catalog_exercises (id, slug, name_en, name_ar, name_ar_norm, aliases, aliases_norm, tags, modality, pattern, difficulty, tracking, load_mode, laterality, mechanic, primary_regions_json, all_regions_json, equipment_text, muscles_text, media_url, thumbnail_url) VALUES\n${batch.join(',\n')};`);
  }

  // 3. Foods + Relational Portions
  const seenNormNames = new Set();
  const foodSqlRows = [];
  const portionSqlRows = [];
  const synKeys = Object.keys(EGYPTIAN_SYNONYMS || {});

  const curatedEntries = [
    ...(egyptianCurated.buildingBlocks || []),
    ...(egyptianCurated.iconicDishes || []),
    ...(menaClinicalV5.dishes || []),
    ...getCuratedMenaDishes()
  ];
  for (const item of curatedEntries) {
    const foodId = String(item.id || '').trim();
    const displayAr = String(item.name_ar || foodId).trim();
    const displayEn = String(item.name_en || displayAr).trim();
    if (!foodId || !displayAr) continue;
    const normAr = normalizeAr(displayAr);
    if (normAr && seenNormNames.has(normAr) && !item.recordId) continue;
    const isMenaV5 = Boolean(item.recordId);
    const isMenaDeep = isMenaV5 || Boolean(item.sourceTitle);
    const cv = isMenaDeep ? (item.values || {}) : resolveCuratedClinicalValues(item);
    const portions = buildCuratedPortions(item, isMenaDeep ? (item.regions?.[0] || 'gulf') : 'egypt');
    const defP = portions.find(p => p.isDefault) || portions[0] || null;
    const yieldMeta = resolveYieldMetadata(item);
    const allergens = Array.isArray(item.allergens) ? item.allergens : resolveStructuredAllergens(item);
    const categoriesText = [item.category, item.beverage ? 'beverages' : '', item.role === 'protein' ? 'protein' : ''].filter(Boolean).join(' ');
    const archetype = classifyFoodArchetype({ ...item, categories: categoriesText.split(' ') });
    const aliasesText = [...new Set([...(item.aliases || []), ...(synKeys.includes(normAr) ? EGYPTIAN_SYNONYMS[normAr] : [])])].join(' | ');

    foodSqlRows.push(
      `  (${sqlStr(foodId)}, ${sqlStr(displayEn)}, ${sqlStr(displayAr)}, ${sqlStr(normAr)}, ${sqlStr(aliasesText)}, ${sqlStr(normalizeAr(aliasesText))}, ${sqlStr(String(item.category || 'general'))}, ${sqlStr(categoriesText)}, ${sqlStr(JSON.stringify(item.regions || ['egypt']))}, ${sqlStr(defP?.unitKey || 'serving')}, ${sqlNum(defP?.grams || 100)}, ${sqlNum(cv.energy ?? 0)}, ${sqlNum(cv.protein ?? 0)}, ${sqlNum(cv.carbs ?? 0)}, ${sqlNum(cv.fat ?? 0)}, ${sqlNum(cv.fiber)}, ${sqlNum(cv.sodium)}, ${sqlNum(cv.potassium)}, ${sqlNum(cv.phosphorus)}, ${sqlNum(cv.saturated)}, ${sqlNum(cv.sugars)}, ${sqlNum(cv.iron)}, ${sqlStr(yieldMeta.state)}, ${sqlStr(archetype)}, ${sqlNum(yieldMeta.cookedYieldRatio)}, ${yieldMeta.rawToCookedAvailable ? 1 : 0}, ${sqlStr(defP?.id || null)}, ${sqlStr(JSON.stringify(allergens))}, ${sqlStr(item.clinicalFlags ? JSON.stringify(item.clinicalFlags) : null)}, ${item.role === 'one_pot_dish' ? 1 : 0}, ${sqlStr(isMenaV5 ? 'curafit-mena-v5' : (isMenaDeep ? 'curafit-mena-v4' : 'curafit-egypt-v2'))})`
    );
    for (const p of portions) {
      portionSqlRows.push(
        `  (${sqlStr(p.id)}, ${sqlStr(foodId)}, ${sqlStr(p.unitKey)}, ${sqlStr(p.labelAr || p.label)}, ${sqlStr(p.labelEn || p.label)}, ${sqlNum(p.grams)}, ${sqlStr(p.unit || 'g')}, ${p.isDefault ? 1 : 0}, ${p.isGramOption ? 1 : 0}, ${sqlStr(p.handCueAr || null)}, ${sqlStr(p.handCueEn || null)}, ${sqlStr(JSON.stringify(p.quickMultipliers || []))})`
      );
    }
    seenNormNames.add(normAr);
  }

  for (const f of foodsIndex) {
    const foodId = String(f.id || '').trim();
    if (!foodId || Boolean(f.is_noisy_usda)) continue;
    const displayAr = String(f.name_presentation?.display_name || f.name || foodId).trim();
    const displayEn = String(f.english || f.name_presentation?.source_title || f.name || foodId).trim();
    const normAr = normalizeAr(displayAr);
    if (!normAr || seenNormNames.has(normAr)) continue;
    const estModel = estimateById.get(foodId) || null;
    let scaleTo100g = 1;
    let modeledServingGrams = null;
    if (f.basis === 'modeled_portion' && estModel) {
      const inputMassG = Number(estModel.calculation?.quantity_basis?.input_mass_g || 0) ||
        (Array.isArray(estModel.ingredients)
          ? estModel.ingredients.reduce((sum, ing) => sum + (Number(ing.grams) || 0), 0) / Math.max(1, Number(estModel.servings) || 1)
          : 0);
      if (Number.isFinite(inputMassG) && inputMassG > 0) {
        scaleTo100g = 100 / inputMassG;
        modeledServingGrams = Math.round(inputMassG);
      }
    }
    const [e0, p0, f0, c0] = Array.isArray(f.macros) ? f.macros : [0, 0, 0, 0];
    const kcal = Number(e0 ?? 0) * scaleTo100g;
    if (!f.beverage && (!Number.isFinite(kcal) || kcal <= 0)) continue;
    const planIng = planningByFoodId.get(foodId) || null;
    const primaryCat = f.beverage ? 'beverages' : String(f.consumer_categories?.[0] || f.categories?.[0] || 'general');
    const categoriesText = [...new Set([primaryCat, ...(f.categories || []), ...(f.consumer_categories || [])])].join(' ');
    const seed = {
      id: foodId,
      key: planIng?.key || foodId,
      planningKey: planIng?.key || null,
      name_en: displayEn,
      categories: categoriesText.split(' '),
      beverage: Boolean(f.beverage),
      kind: f.kind,
      state: f.state,
      ...(modeledServingGrams ? { servingGrams: modeledServingGrams } : {})
    };
    const portions = buildArchetypePortions(seed, 'egypt');
    const defP = portions.find(p => p.isDefault) || portions[0] || null;
    const yieldMeta = resolveYieldMetadata(seed);
    const allergens = resolveStructuredAllergens(seed);
    const archetype = classifyFoodArchetype(seed);
    const aliasesText = (f.names || []).filter(Boolean).join(' | ');
    const pv = planIng?.values || {};
    const pev = planIng?.nutrient_evidence || {};
    const sc = v => (v != null && Number.isFinite(Number(v)) ? Number((Number(v) * scaleTo100g).toFixed(2)) : null);

    foodSqlRows.push(
      `  (${sqlStr(foodId)}, ${sqlStr(displayEn)}, ${sqlStr(displayAr)}, ${sqlStr(normAr)}, ${sqlStr(aliasesText)}, ${sqlStr(normalizeAr(aliasesText))}, ${sqlStr(primaryCat)}, ${sqlStr(categoriesText)}, '[]', ${sqlStr(defP?.unitKey || 'serving')}, ${sqlNum(defP?.grams || modeledServingGrams || 100)}, ${sqlNum(Number(kcal.toFixed(2)))}, ${sqlNum(Number((Number(p0 ?? 0) * scaleTo100g).toFixed(2)))}, ${sqlNum(Number((Number(c0 ?? 0) * scaleTo100g).toFixed(2)))}, ${sqlNum(Number((Number(f0 ?? 0) * scaleTo100g).toFixed(2)))}, ${sqlNum(sc(pv.fiber ?? estModel?.calculation?.nutrients?.['fdc:1079']))}, ${sqlNum(sc(pv.sodium ?? estModel?.calculation?.nutrients?.['fdc:1093']))}, ${sqlNum(pev['fdc:1092']?.value)}, ${sqlNum(pev['fdc:1091']?.value)}, ${sqlNum(sc(pv.saturated ?? estModel?.calculation?.nutrients?.['fdc:1258']))}, ${sqlNum(sc(pv.sugars ?? estModel?.calculation?.nutrients?.['fdc:2000']))}, ${sqlNum(pev['fdc:1089']?.value)}, ${sqlStr(yieldMeta.state)}, ${sqlStr(archetype)}, ${sqlNum(yieldMeta.cookedYieldRatio)}, ${yieldMeta.rawToCookedAvailable ? 1 : 0}, ${sqlStr(defP?.id || null)}, ${sqlStr(JSON.stringify(allergens))}, ${sqlStr(planIng?.clinical_enrichment ? JSON.stringify(planIng.clinical_enrichment) : null)}, ${f.source === 'editorial-estimates' ? 1 : 0}, ${sqlStr(f.source || 'reference')})`
    );
    for (const p of portions) {
      portionSqlRows.push(
        `  (${sqlStr(p.id)}, ${sqlStr(foodId)}, ${sqlStr(p.unitKey)}, ${sqlStr(p.labelAr || p.label)}, ${sqlStr(p.labelEn || p.label)}, ${sqlNum(p.grams)}, ${sqlStr(p.unit || 'g')}, ${p.isDefault ? 1 : 0}, ${p.isGramOption ? 1 : 0}, ${sqlStr(p.handCueAr || null)}, ${sqlStr(p.handCueEn || null)}, ${sqlStr(JSON.stringify(p.quickMultipliers || []))})`
      );
    }
    seenNormNames.add(normAr);
  }

  for (const batch of chunk(foodSqlRows, 25)) {
    statements.push(`INSERT INTO catalog_foods (id, name_en, name_ar, name_ar_norm, aliases, aliases_norm, category, categories_text, regions_json, serving_unit, serving_grams, kcal, protein, carbs, fat, fiber, sodium_mg, potassium_mg, phosphorus_mg, saturated_g, sugars_g, iron_mg, state, archetype, cooked_yield_ratio, raw_to_cooked_available, default_portion_id, allergens_json, clinical_flags_json, is_recipe, source) VALUES\n${batch.join(',\n')};`);
  }
  for (const batch of chunk(portionSqlRows, 50)) {
    statements.push(`INSERT OR REPLACE INTO food_portions (id, food_id, unit_key, label_ar, label_en, grams, unit, is_default, is_gram_option, hand_cue_ar, hand_cue_en, quick_multipliers_json) VALUES\n${batch.join(',\n')};`);
  }

  statements.push(`INSERT INTO catalog_foods_fts(catalog_foods_fts) VALUES('rebuild');`);
  statements.push(`INSERT INTO catalog_exercises_fts(catalog_exercises_fts) VALUES('rebuild');`);

  return {
    sql: statements.join('\n--> statement-breakpoint\n') + '\n',
    counts: {
      exercises: exRows.length,
      foods: foodSqlRows.length,
      portions: portionSqlRows.length,
      portionRegistry: (portionsRegistry.portionRegistry || []).length,
      cookingYields: (portionsRegistry.cookingYields || []).length
    }
  };
}

function main() {
  const sourcePayload = loadJson('data/sources/mena-halal-enrichment-2026.json');
  const migrationSql = buildMigration0012(sourcePayload);
  const migrationPath = path.join(ROOT, 'drizzle/0012_catalog_v5_fts5_and_barcodes.sql');
  fs.writeFileSync(migrationPath, migrationSql, 'utf8');

  const seed = buildD1CatalogSeed();
  const seedOutDir = path.join(ROOT, 'build-artifacts');
  fs.mkdirSync(seedOutDir, { recursive: true });
  const seedPath = path.join(seedOutDir, 'd1-catalog-v5-seed.sql');
  fs.writeFileSync(seedPath, seed.sql, 'utf8');

  console.log(JSON.stringify({
    migrationPath,
    migrationBytes: Buffer.byteLength(migrationSql, 'utf8'),
    seedPath,
    seedBytes: Buffer.byteLength(seed.sql, 'utf8'),
    barcodesUpserted: sourcePayload.gap_4_halal_supermarket_barcodes.length,
    seedCounts: seed.counts
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}

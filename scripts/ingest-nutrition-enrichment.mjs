#!/usr/bin/env node
/**
 * CuraFit Nutrition Catalog v5 Enrichment & Halal Compliance Pipeline (BRI-8)
 *
 * Permanent, idempotent ingestion script that:
 * 1. Extracts and validates the Deep Research Master JSON payload
 *    (`schema_version: "2026.12.0-halal-mena"`) into `data/sources/mena-halal-enrichment-2026.json`.
 * 2. Permanently purges non-halal (pork/alcohol) items across `data/index.json`,
 *    `data/details/*.json`, `data/planning-tags.json`, and recomputes `data/meta.json` (BE-P0-16).
 * 3. Backfills lab-verified per-100g micronutrients + KDIGO 2024 phosphorus speciation,
 *    heme/non-heme iron, purine group, and FODMAP tier onto `data/planning-library.json` (BE-P0-23).
 * 4. Writes `data/mena-clinical-dishes-v5.json` (45 lab/recipe MENA dishes) and
 *    unified `data/food-portions-registry.json` (80 MENA portions + 23 cooking yields).
 * 5. Generates `<140 KB` runtime planning artifact `data/planning-runtime.json`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_JSON_PATH = path.join(ROOT, 'data/sources/mena-halal-enrichment-2026.json');
const RUNTIME_EVIDENCE_IDS = ['fdc:1092', 'fdc:1091', 'fdc:1089'];

// Locked Halal compliance predicate (BE-P0-16)
export const HALAL_SAFE_EXPLICIT_RE = /\b(?:(?:beef|turkey|chicken|lamb|veal|halal)[\s,/-]+(?:[\w-]+\s+){0,3}(?:bacon|ham|pepperoni|mortadella|salami|sausage|frankfurter|bologna|hot\s*dog|pastrami)|(?:bacon|ham|pepperoni|mortadella|salami|sausage|frankfurter|bologna|hot\s*dog)[\s,/-]+(?:[\w-]+\s+){0,3}(?:beef|turkey|chicken|lamb|veal|halal)|non[\s-]?alcoholic|alcohol[\s-]?free|root\s+beer|ginger\s+beer|ginger\s+ale|champagne\s+vinegar|wine\s+vinegar|red\s+wine\s+vinegar|white\s+wine\s+vinegar|apple\s+cider\s+vinegar|cider\s+vinegar|malt\s+vinegar|balsamic\s+vinegar|beer\s+bread|vanilla\s+extract|almond\s+extract|hamburger|cheeseburger|graham|birmingham|champagne\s+grape|sweet\s+cider|apple\s+cider(?!\s+hard)|cocktail\s+(?:juice|nectar|drink|premium\s+nectar)|(?:fruit|guava|pineapple|mango|berry|tropical)\s+cocktail|cocktail\s+(?:beef|chicken|turkey|halal)\s+sausages?)\b/i;

export const EXPLICIT_HARAM_OVERRIDE_RE = /\b(?:pork|swine|boar|lard|prosciutto|pancetta|guanciale|gammon|chitterlings|cracklings|whiskey|whisky|vodka|tequila|brandy|cognac|liqueur|bourbon|scotch|sake|vermouth|absinthe|martini|mojito|margarita|daiquiri|sangria|mimosa|rum(?!\s*extract)|gin(?!\s*ginger)|wine(?!\s*vinegar)|beer(?!\s*bread))\b|(?:^|[\s،,()\-/])(?:لحم\s*الخنزير|الخنزير|خنزير|دهن\s*الخنزير|شحم\s*الخنزير|خمر|نبيذ|بيرة|ويسكي|فودكا|كونياك|كحول|شمبانيا|موهيتو)(?:$|[\s،,()\-/])/iu;

export const FORBIDDEN_NON_HALAL_RE = /\b(?:pork|bacon|ham|prosciutto|pancetta|guanciale|chorizo|lard|salami|pepperoni|mortadella|bologna|bratwurst|kielbasa|andouille|frankfurter|hot\s*dog|swine|boar|pig|pigs|gammon|chitterlings|wine|beer|lager|ale|stout|whiskey|whisky|vodka|rum|gin|tequila|brandy|cognac|liqueur|champagne|prosecco|bourbon|scotch|sake|vermouth|absinthe|martini|mojito|margarita|daiquiri|sangria|mimosa|cocktail|alcoholic|alcohol|hard\s+cider|port\s+wine|sherry|marsala|amaretto|baileys|kahlua|schnapps|ouzo|arak)\b|(?:^|[\s،,()\-/])(?:لحم\s*الخنزير|الخنزير|خنزير|بيكون|دهن\s*الخنزير|شحم\s*الخنزير|ببروني|بيبروني|سلامي|مورتاديلا|مرتديلا|خمر|نبيذ|بيرة|ويسكي|فودكا|كونياك|كحول|شمبانيا|موهيتو)(?:$|[\s،,()\-/])/iu;

export function isForbiddenNonHalalText(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (HALAL_SAFE_EXPLICIT_RE.test(s)) {
    if (EXPLICIT_HARAM_OVERRIDE_RE.test(s)) {
      if (!/\b(?:non[\s-]?alcoholic|alcohol[\s-]?free|root\s+beer|ginger\s+beer|ginger\s+ale|wine\s+vinegar|cider\s+vinegar|beer\s+bread)\b/i.test(s)) {
        return true;
      }
    }
    return false;
  }
  return FORBIDDEN_NON_HALAL_RE.test(s);
}

export function isForbiddenNonHalalItem(item, detailObj = null) {
  if (!item || typeof item !== 'object') return false;
  const alcoholVal = Number(
    detailObj?.nutrients?.['fdc:1018']?.value ??
    detailObj?.values?.['fdc:1018'] ??
    item?.nutrients?.['fdc:1018'] ??
    item?.alcohol ??
    0
  );
  if (Number.isFinite(alcoholVal) && alcoholVal > 0.05) return true;
  const fields = [
    item.english,
    item.name_en,
    item.name,
    item.name_ar,
    item.name_presentation?.source_title,
    item.name_presentation?.display_name,
    ...(Array.isArray(item.names) ? item.names : []),
    ...(Array.isArray(item.aliases) ? item.aliases : [])
  ].filter(Boolean);
  return fields.some(f => isForbiddenNonHalalText(f));
}

export function isValidEan13(code) {
  const digits = String(code || '').trim();
  if (!/^\d{13}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += Number(digits[i]) * (i % 2 === 0 ? 1 : 3);
  }
  const check = (10 - (sum % 10)) % 10;
  return check === Number(digits[12]);
}

function extractMasterJsonFromMarkdown(mdPath) {
  const raw = fs.readFileSync(mdPath, 'utf8');
  const markerIdx = raw.indexOf('"schema_version": "2026.12.0-halal-mena"');
  if (markerIdx < 0) {
    throw new Error(`Could not locate schema_version "2026.12.0-halal-mena" in ${mdPath}`);
  }
  const startBrace = raw.lastIndexOf('{', markerIdx);
  if (startBrace < 0) throw new Error('Could not locate opening brace of Master JSON payload');
  let depth = 0;
  let inStr = false;
  let escaped = false;
  let endBrace = -1;
  for (let i = startBrace; i < raw.length; i++) {
    const ch = raw[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
    } else {
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          endBrace = i;
          break;
        }
      }
    }
  }
  if (endBrace < 0) throw new Error('Unterminated Master JSON payload in markdown source');
  const jsonText = raw
    .slice(startBrace, endBrace + 1)
    .replace(/[\u000B\u000C\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, '');
  return JSON.parse(jsonText);
}

function validatePayload(payload) {
  if (payload.schema_version !== '2026.12.0-halal-mena') {
    throw new Error(`Unexpected schema_version: ${payload.schema_version}`);
  }
  const g1 = payload.gap_1_portion_registry || [];
  const g2 = payload.gap_2_micronutrient_backfill || [];
  const g3 = payload.gap_3_cooking_yield_factors || [];
  const g4 = payload.gap_4_halal_supermarket_barcodes || [];
  if (g1.length !== 80) throw new Error(`Expected 80 Gap 1 portion records, got ${g1.length}`);
  if (g2.length !== 45) throw new Error(`Expected 45 Gap 2 micronutrient records, got ${g2.length}`);
  if (g3.length !== 23) throw new Error(`Expected 23 Gap 3 yield records, got ${g3.length}`);
  if (g4.length !== 50) throw new Error(`Expected 50 Gap 4 barcode records, got ${g4.length}`);

  for (const sku of g4) {
    if (!isValidEan13(sku.ean13)) {
      throw new Error(`Invalid EAN-13 check digit on ${sku.sku}: ${sku.ean13}`);
    }
    if (isForbiddenNonHalalText(sku.en) || isForbiddenNonHalalText(sku.ar)) {
      throw new Error(`Non-halal barcode detected in payload: ${sku.sku} ${sku.en}`);
    }
  }
  for (const d of g2) {
    if (isForbiddenNonHalalText(d.en) || isForbiddenNonHalalText(d.ar)) {
      throw new Error(`Non-halal clinical dish detected in payload: ${d.id} ${d.en}`);
    }
    const atwater = (Number(d.prot) * 4) + (Number(d.carb) * 4) + (Number(d.fat) * 9);
    const kcal = Number(d.kcal);
    if (!Number.isFinite(kcal) || kcal <= 0 || Math.abs(kcal - atwater) > Math.max(45, kcal * 0.35)) {
      throw new Error(`Macro/kcal mismatch on ${d.id} (${d.en}): kcal=${kcal}, atwater=${atwater.toFixed(1)}`);
    }
  }
  for (const y of g3) {
    if (!(Number(y.yf) > 0 && Number(y.yf) <= 6)) {
      throw new Error(`Out-of-bounds cooking yield on ${y.id}: ${y.yf}`);
    }
  }
}

function loadDetailAlcoholMap() {
  const detailsDir = path.join(ROOT, 'data/details');
  const alcoholIds = new Set();
  if (!fs.existsSync(detailsDir)) return { alcoholIds, files: [] };
  const files = fs.readdirSync(detailsDir).filter(f => f.endsWith('.json')).sort();
  for (const file of files) {
    const parsed = JSON.parse(fs.readFileSync(path.join(detailsDir, file), 'utf8'));
    const entries = Array.isArray(parsed) ? parsed : Object.values(parsed);
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const id = entry.id || entry.food_id;
      const nutrients = entry.nutrients || entry.nutrient_rows || [];
      let alc = 0;
      if (Array.isArray(nutrients)) {
        const hit = nutrients.find(n => n?.nutrient_id === 'fdc:1018' || n?.id === 'fdc:1018');
        alc = Number(hit?.value ?? hit?.amount ?? 0);
      } else if (nutrients && typeof nutrients === 'object') {
        alc = Number(nutrients['fdc:1018']?.value ?? nutrients['fdc:1018'] ?? 0);
      }
      if (id && Number.isFinite(alc) && alc > 0.05) alcoholIds.add(id);
    }
  }
  return { alcoholIds, files };
}

function purgeNonHalalCatalog(planLib) {
  const indexPath = path.join(ROOT, 'data/index.json');
  const tagsPath = path.join(ROOT, 'data/planning-tags.json');
  const metaPath = path.join(ROOT, 'data/meta.json');
  const detailsDir = path.join(ROOT, 'data/details');

  const indexData = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const tagsData = JSON.parse(fs.readFileSync(tagsPath, 'utf8'));
  const metaData = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  const { alcoholIds, files: detailFiles } = loadDetailAlcoholMap();

  const planningFoodIds = new Set(
    Object.values(planLib.ingredients || {}).map(i => i.food_id).filter(Boolean)
  );

  const purgedIds = new Set();
  const keptIndex = [];
  for (const item of indexData) {
    if (alcoholIds.has(item.id) || isForbiddenNonHalalItem(item)) {
      if (planningFoodIds.has(item.id)) {
        throw new Error(`Safety abort: planning ingredient food_id flagged as non-halal: ${item.id} (${item.english})`);
      }
      purgedIds.add(item.id);
    } else {
      keptIndex.push(item);
    }
  }

  let detailEntriesRemoved = 0;
  let totalPortionsRemaining = 0;
  for (const file of detailFiles) {
    const abs = path.join(detailsDir, file);
    const shard = JSON.parse(fs.readFileSync(abs, 'utf8'));
    let changed = false;
    if (!Array.isArray(shard) && shard && typeof shard === 'object') {
      for (const id of Object.keys(shard)) {
        if (purgedIds.has(id)) {
          delete shard[id];
          detailEntriesRemoved++;
          changed = true;
        }
      }
      for (const entry of Object.values(shard)) {
        if (Array.isArray(entry?.portions)) totalPortionsRemaining += entry.portions.length;
      }
    }
    if (changed) {
      fs.writeFileSync(abs, JSON.stringify(shard), 'utf8');
    }
  }

  const keptTags = Array.isArray(tagsData.items)
    ? tagsData.items.filter(t => !purgedIds.has(t.id))
    : [];

  if (purgedIds.size > 0) {
    fs.writeFileSync(indexPath, JSON.stringify(keptIndex), 'utf8');
    fs.writeFileSync(tagsPath, JSON.stringify({ ...tagsData, items: keptTags }), 'utf8');
  }

  const nonEst = keptIndex.filter(f => f.source !== 'editorial-estimates');
  const est = keptIndex.filter(f => f.source === 'editorial-estimates');
  const updatedMeta = {
    ...metaData,
    version: '0.6.0-data.5',
    food_count: nonEst.length,
    estimated_recipe_count: est.length,
    total_usable_count: keptIndex.length,
    dish_count: nonEst.filter(f => f.kind === 'dish').length,
    beverage_count: nonEst.filter(f => Boolean(f.beverage)).length,
    estimated_beverage_count: est.filter(f => Boolean(f.beverage)).length,
    portion_count: totalPortionsRemaining,
    mass_food_count: nonEst.filter(f => f.quantity_basis?.grams_available !== false && f.basis !== 'reference_serving').length,
    serving_food_count: nonEst.filter(f => f.basis === 'reference_serving').length,
    foods_with_household_units: keptIndex.filter(f => Array.isArray(f.portion_units) && f.portion_units.length > 0).length,
    planning_tag_count: keptTags.length,
    name_ready_count: keptIndex.filter(f => f.name_presentation?.consumer_name_ready !== false).length,
    name_pending_count: keptIndex.filter(f => f.name_presentation?.consumer_name_ready === false).length
  };
  fs.writeFileSync(metaPath, JSON.stringify(updatedMeta), 'utf8');

  return {
    purgedCount: purgedIds.size,
    detailEntriesRemoved,
    remainingTotal: keptIndex.length,
    remainingNonEst: nonEst.length,
    remainingEst: est.length,
    remainingTags: keptTags.length,
    remainingPortions: totalPortionsRemaining
  };
}

function backfillPlanningLibrary(planLib, payload) {
  const g2ById = new Map((payload.gap_2_micronutrient_backfill || []).map(x => [x.id, x]));
  const mapKeyToG2 = {
    bread: 'G2A_01',
    shawarma_chicken: 'G2A_02',
    shawarma_beef: 'G2A_04',
    falafel: 'G2A_06',
    tabbouleh: 'G2A_08',
    fattoush: 'G2A_09',
    babaghanouj: 'G2A_10'
  };

  let backfilledStaples = 0;
  for (const [key, g2Id] of Object.entries(mapKeyToG2)) {
    const ing = planLib.ingredients?.[key];
    const rec = g2ById.get(g2Id);
    if (!ing || !rec) throw new Error(`Missing planning ingredient (${key}) or Gap 2A record (${g2Id})`);
    ing.values = ing.values || {};
    if (ing.values.fiber == null) ing.values.fiber = String(rec.fib);
    if (ing.values.sodium == null) ing.values.sodium = String(rec.na_mg);
    if (ing.values.saturated == null) ing.values.saturated = String(rec.sfa);
    if (ing.values.sugars == null) ing.values.sugars = String(rec.sug);

    ing.nutrient_evidence = ing.nutrient_evidence || {};
    if (ing.nutrient_evidence['fdc:1092']?.value == null) {
      ing.nutrient_evidence['fdc:1092'] = { value: String(rec.k_mg), unit: 'mg', source: rec.src, tier: rec.tier };
    }
    if (ing.nutrient_evidence['fdc:1091']?.value == null) {
      ing.nutrient_evidence['fdc:1091'] = { value: String(rec.p_mg.tot), unit: 'mg', source: rec.src, tier: rec.tier };
    }
    if (ing.nutrient_evidence['fdc:1089']?.value == null) {
      ing.nutrient_evidence['fdc:1089'] = { value: String(rec.fe_mg.tot), unit: 'mg', source: rec.src, tier: rec.tier };
    }
    ing.clinical_enrichment = {
      source_record_id: rec.id,
      phosphorus_speciation: rec.p_mg,
      iron_speciation: rec.fe_mg,
      purine_group: rec.purine_grp,
      fodmap_level: rec.fodmap,
      evidence_tier: rec.tier,
      source: rec.src
    };
    backfilledStaples++;
  }

  for (const zeroCarbProtein of ['seabass', 'salmon', 'lamb']) {
    const ing = planLib.ingredients?.[zeroCarbProtein];
    if (ing && ing.values && ing.values.sugars == null && Number(ing.values.carbs ?? 0) === 0) {
      ing.values.sugars = '0';
    }
  }

  // Assert zero null micros remain across ALL planning ingredients
  const remainingNulls = [];
  for (const [key, ing] of Object.entries(planLib.ingredients || {})) {
    for (const field of ['fiber', 'sodium', 'saturated', 'sugars']) {
      if (ing.values?.[field] == null) remainingNulls.push(`${key}.${field}`);
    }
  }
  if (remainingNulls.length > 0) {
    throw new Error(`Remaining null micronutrients in planning-library.json: ${remainingNulls.join(', ')}`);
  }

  fs.writeFileSync(path.join(ROOT, 'data/planning-library.json'), JSON.stringify(planLib, null, 2) + '\n', 'utf8');
  return { backfilledStaples, remainingNullCount: 0 };
}

function mapRegions(regionText) {
  const s = String(regionText || '').toLowerCase();
  const out = new Set();
  if (s.includes('all mena')) return ['egypt', 'levant', 'gulf', 'maghreb'];
  if (s.includes('egypt')) out.add('egypt');
  if (s.includes('levant')) out.add('levant');
  if (s.includes('gulf') || s.includes('ksa') || s.includes('uae')) out.add('gulf');
  if (s.includes('maghreb')) out.add('maghreb');
  return out.size ? [...out] : ['egypt', 'levant', 'gulf'];
}

function resolveRegionCode(regionText) {
  const s = String(regionText || '').toLowerCase();
  if (s === 'egypt') return 'EG';
  if (s.includes('ksa')) return 'SA';
  if (s.includes('gulf')) return 'SA';
  if (s.includes('levant')) return 'LB';
  if (s.includes('maghreb')) return 'MA';
  return 'MENA';
}

function buildMenaClinicalDishesV5(payload) {
  const g1 = payload.gap_1_portion_registry || [];
  const pById = new Map(g1.map(p => [p.id, p]));
  const dishPortionLink = {
    G2A_01: { pId: 'P01', unitKey: 'baladi_loaf', category: 'carbs', role: 'carb', state: 'ready_to_eat' },
    G2A_02: { pId: 'P48', unitKey: 'meat_piece', category: 'protein', role: 'protein', state: 'cooked' },
    G2A_03: { pId: 'P49', unitKey: 'sandwich', category: 'dishes', role: 'one_pot_dish', state: 'ready_to_eat' },
    G2A_04: { pId: 'P50', unitKey: 'meat_piece', category: 'protein', role: 'protein', state: 'cooked' },
    G2A_05: { pId: 'P51', unitKey: 'sandwich', category: 'dishes', role: 'one_pot_dish', state: 'ready_to_eat' },
    G2A_06: { pId: 'P13', unitKey: 'taameya_patty', category: 'breakfast', role: 'protein', state: 'ready_to_eat' },
    G2A_07: { pId: 'P13', unitKey: 'taameya_patty', category: 'breakfast', role: 'protein', state: 'ready_to_eat' },
    G2A_08: { pId: 'P67', unitKey: 'small_plate', category: 'vegetables', role: 'veg_side', state: 'ready_to_eat' },
    G2A_09: { pId: 'P67', unitKey: 'small_plate', category: 'vegetables', role: 'veg_side', state: 'ready_to_eat' },
    G2A_10: { pId: 'P66', unitKey: 'small_plate', category: 'vegetables', role: 'veg_side', state: 'ready_to_eat' },
    G2B_01: { pId: 'P20', unitKey: 'medium_plate', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_02: { pId: null, grams: 260, unitKey: 'medium_plate', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_03: { pId: null, grams: 220, unitKey: 'ladle', category: 'dishes', role: 'veg_side', state: 'cooked' },
    G2B_04: { pId: 'P46', unitKey: 'chicken_piece', category: 'protein', role: 'protein', state: 'cooked' },
    G2B_05: { pId: null, grams: 220, unitKey: 'medium_plate', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_06: { pId: null, grams: 160, unitKey: 'casserole_piece', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_07: { pId: 'P62', unitKey: 'medium_item', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_08: { pId: 'P63', unitKey: 'flatbread', category: 'breakfast', role: 'carb', state: 'ready_to_eat' },
    G2B_09: { pId: 'P63', unitKey: 'flatbread', category: 'breakfast', role: 'carb', state: 'ready_to_eat' },
    G2B_10: { pId: 'P66', unitKey: 'small_plate', category: 'vegetables', role: 'veg_side', state: 'ready_to_eat' },
    G2B_11: { pId: null, grams: 240, unitKey: 'medium_plate', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_12: { pId: null, grams: 260, unitKey: 'medium_plate', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_13: { pId: null, grams: 260, unitKey: 'medium_plate', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_14: { pId: null, grams: 160, unitKey: 'casserole_piece', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_15: { pId: 'P61', unitKey: 'medium_item', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_16: { pId: 'P61', unitKey: 'medium_item', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_17: { pId: null, grams: 90, unitKey: 'serving', category: 'desserts', role: 'one_pot_dish', state: 'ready_to_eat' },
    G2B_18: { pId: 'P27', unitKey: 'ladle', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_19: { pId: 'P24', unitKey: 'medium_plate', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_20: { pId: 'P24', unitKey: 'medium_plate', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_21: { pId: null, grams: 250, unitKey: 'medium_plate', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_22: { pId: null, grams: 250, unitKey: 'medium_plate', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_23: { pId: null, grams: 200, unitKey: 'small_plate', category: 'breakfast', role: 'one_pot_dish', state: 'cooked' },
    G2B_24: { pId: 'P16', unitKey: 'ladle', category: 'breakfast', role: 'protein', state: 'cooked' },
    G2B_25: { pId: 'P16', unitKey: 'ladle', category: 'breakfast', role: 'protein', state: 'cooked' },
    G2B_26: { pId: null, grams: 300, unitKey: 'medium_plate', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_27: { pId: 'P64', unitKey: 'six_mahshi', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_28: { pId: 'P64', unitKey: 'six_mahshi', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_29: { pId: 'P65', unitKey: 'medium_item', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_30: { pId: null, grams: 240, unitKey: 'casserole_piece', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_31: { pId: null, grams: 220, unitKey: 'sandwich', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_32: { pId: null, grams: 120, unitKey: 'casserole_piece', category: 'dishes', role: 'carb', state: 'ready_to_eat' },
    G2B_33: { pId: null, grams: 150, unitKey: 'small_plate', category: 'dishes', role: 'one_pot_dish', state: 'ready_to_eat' },
    G2B_34: { pId: null, grams: 280, unitKey: 'medium_plate', category: 'dishes', role: 'one_pot_dish', state: 'cooked' },
    G2B_35: { pId: 'P27', unitKey: 'ladle', category: 'dishes', role: 'one_pot_dish', state: 'cooked' }
  };

  const dishes = (payload.gap_2_micronutrient_backfill || []).map(rec => {
    const meta = dishPortionLink[rec.id] || { unitKey: 'medium_plate', grams: 200, category: 'dishes', role: 'one_pot_dish', state: 'cooked' };
    const pRec = meta.pId ? pById.get(meta.pId) : null;
    const uKey = meta.unitKey === 'flatbread' ? 'arabic_loaf' : meta.unitKey;
    const portions = pRec
      ? [
          { unit_key: uKey, label_ar: `حصة صغيرة (${pRec.s_g} جم)`, grams: pRec.s_g },
          { unit_key: uKey, label_ar: `حصة متوسطة (${pRec.m_g} جم)`, grams: pRec.m_g },
          { unit_key: uKey, label_ar: `حصة كبيرة (${pRec.l_g} جم)`, grams: pRec.l_g }
        ]
      : [
          { unit_key: uKey, label_ar: `حصة صغيرة (${Math.round(meta.grams * 0.65)} جم)`, grams: Math.round(meta.grams * 0.65) },
          { unit_key: uKey, label_ar: `حصة متوسطة (${meta.grams} جم)`, grams: meta.grams },
          { unit_key: uKey, label_ar: `حصة كبيرة (${Math.round(meta.grams * 1.4)} جم)`, grams: Math.round(meta.grams * 1.4) }
        ];
    const defPortion = portions[1];
    const slug = rec.en.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 48);
    const dataTier = rec.tier.startsWith('AOAC') ? 'T1' : (rec.tier.includes('Recipe') || rec.tier.includes('ESHA') ? 'T2' : 'T3');

    return {
      id: `mena_v5_${rec.id.toLowerCase()}`,
      recordId: rec.id,
      set: rec.set,
      slug: `v5_${slug}`,
      name_ar: rec.ar,
      name_en: rec.en,
      aliases: [rec.ar, rec.en],
      region: resolveRegionCode(rec.region),
      regions: mapRegions(rec.region),
      category: meta.category,
      role: meta.role,
      state: meta.state,
      dataTier,
      evidenceTier: rec.tier,
      sourceTitle: rec.src,
      values: {
        energy: String(rec.kcal),
        protein: String(rec.prot),
        carbs: String(rec.carb),
        fat: String(rec.fat),
        fiber: String(rec.fib),
        saturated: String(rec.sfa),
        sugars: String(rec.sug),
        sodium: String(rec.na_mg),
        potassium: String(rec.k_mg),
        phosphorus: String(rec.p_mg.tot),
        iron: String(rec.fe_mg.tot)
      },
      portions,
      default_portion: defPortion,
      handCueEn: pRec?.hand_cue || null,
      portionRegistryId: pRec?.id || null,
      clinicalFlags: {
        phosphorusSpeciation: rec.p_mg,
        ironSpeciation: rec.fe_mg,
        pSource: rec.p_mg.inorg_add > 0 ? 'inorganic_additive' : (rec.p_mg.animal >= rec.p_mg.plant ? 'organic_animal' : 'organic_plant'),
        ironType: rec.fe_mg.heme > 0 ? 'mixed_heme' : 'non_heme',
        purineGroup: rec.purine_grp,
        fodmap: String(rec.fodmap || 'Moderate').toLowerCase(),
        evidenceTier: rec.tier,
        source: rec.src
      }
    };
  });

  const out = {
    version: payload.schema_version,
    source: 'curafit-mena-v5',
    clinicalStandards: payload.clinical_standards,
    count: dishes.length,
    dishes
  };
  fs.writeFileSync(path.join(ROOT, 'data/mena-clinical-dishes-v5.json'), JSON.stringify(out, null, 2) + '\n', 'utf8');
  return out;
}

function buildUnifiedPortionsRegistry(payload) {
  const g1 = (payload.gap_1_portion_registry || []).map(p => ({
    id: p.id,
    category: p.cat,
    nameEn: p.en,
    nameAr: p.ar,
    region: p.region,
    regions: mapRegions(p.region),
    smallGrams: p.s_g,
    mediumGrams: p.m_g,
    largeGrams: p.l_g,
    steps: p.steps,
    handCue: p.hand_cue,
    source: p.src,
    ...(p.tbsp_g != null ? { tbspGrams: p.tbsp_g } : {}),
    ...(p.tbsp5_g != null ? { fiveTbspGrams: p.tbsp5_g } : {}),
    ...(p.cup_g != null ? { cupGrams: p.cup_g } : {}),
    ...(p.plate_g != null ? { plateGrams: p.plate_g } : {}),
    ...(p.unit_pitted_g != null ? { unitGrams: p.unit_pitted_g } : {}),
    ...(p.unit_g != null ? { unitGrams: p.unit_g } : {}),
    ...(Array.isArray(p.unit_range_g) ? { unitRangeGrams: p.unit_range_g } : {})
  }));

  const g3 = (payload.gap_3_cooking_yield_factors || []).map(y => ({
    id: y.id,
    nameEn: y.en,
    nameAr: y.ar,
    method: y.method,
    yieldFactor: y.yf,
    range: y.range,
    rawKcal: y.raw_kcal,
    cookedKcal: y.cooked_kcal,
    source: y.src
  }));

  const yById = new Map(g3.map(y => [y.id, y.yieldFactor]));
  const yieldByPlanningKey = {
    rice: yById.get('YLD_01') ?? 2.6,
    basmati: yById.get('YLD_02') ?? 2.85,
    brownrice: yById.get('YLD_03') ?? 2.65,
    pasta: yById.get('YLD_04') ?? 2.35,
    oats: yById.get('YLD_05') ?? 4.5,
    bulgur: yById.get('YLD_06') ?? 2.7,
    couscous: yById.get('YLD_07') ?? 2.45,
    freekeh: yById.get('YLD_08') ?? 2.55,
    quinoa: 2.6,
    fava: yById.get('YLD_09') ?? 2.55,
    lentils: yById.get('YLD_10') ?? 2.65,
    chickpeas: yById.get('YLD_12') ?? 2.3,
    whitebeans: yById.get('YLD_13') ?? 2.4,
    kidney: yById.get('YLD_13') ?? 2.4,
    soybeans: 2.3,
    chicken: yById.get('YLD_14') ?? 0.72,
    chickenthigh: yById.get('YLD_15') ?? 0.73,
    beef: yById.get('YLD_16') ?? 0.72,
    lamb: yById.get('YLD_17') ?? 0.70,
    turkey: yById.get('YLD_14') ?? 0.72,
    liver: yById.get('YLD_19') ?? 0.75,
    fish: yById.get('YLD_20') ?? 0.78,
    seabass: yById.get('YLD_20') ?? 0.78,
    salmon: yById.get('YLD_21') ?? 0.80,
    shrimp: yById.get('YLD_22') ?? 0.75,
    potato: 0.9,
    sweetpotato: 0.88,
    zucchini: 0.9,
    okra: 0.9,
    peas: 0.92,
    greenbeans: 0.9,
    spinach: 0.85,
    eggplant: 0.85,
    broccoli: 0.92,
    cauliflower: 0.92,
    taro: 0.9,
    beetroot: 0.9,
    pumpkin: 0.88,
    mushrooms: 0.8
  };

  const pById = new Map(g1.map(p => [p.id, p]));
  const portionByPlanningKey = {
    bread: { registryId: 'P01', unitKey: 'baladi_loaf', unitGrams: pById.get('P01').mediumGrams, step: 0.5 },
    wholebread: { registryId: 'P07', unitKey: 'baladi_loaf', unitGrams: 90, step: 0.5 },
    rice: { registryId: 'P18', unitKey: 'tbsp', unitGrams: 20, step: 1, cupGrams: pById.get('P18').cupGrams },
    basmati: { registryId: 'P19', unitKey: 'tbsp', unitGrams: 20, step: 1, cupGrams: pById.get('P19').cupGrams },
    brownrice: { registryId: 'P21', unitKey: 'tbsp', unitGrams: 20, step: 1, cupGrams: pById.get('P21').cupGrams },
    pasta: { registryId: 'P22', unitKey: 'tbsp', unitGrams: 20, step: 1, cupGrams: pById.get('P22').cupGrams },
    bulgur: { registryId: 'P23', unitKey: 'tbsp', unitGrams: 20, step: 1, cupGrams: pById.get('P23').cupGrams },
    couscous: { registryId: 'P24', unitKey: 'tbsp', unitGrams: 20, step: 1, cupGrams: pById.get('P24').cupGrams },
    falafel: { registryId: 'P13', unitKey: 'taameya_patty', unitGrams: pById.get('P13').mediumGrams, step: 1 },
    fava: { registryId: 'P16', unitKey: 'tbsp', unitGrams: 25, step: 1, bowlGrams: pById.get('P16').mediumGrams },
    egg: { registryId: 'P44', unitKey: 'egg', unitGrams: pById.get('P44').mediumGrams, step: 1 },
    yogurt: { registryId: 'P42', unitKey: 'yogurt_tub', unitGrams: pById.get('P42').smallGrams, step: 1 },
    greekyogurt: { registryId: 'P43', unitKey: 'greek_yogurt_tub', unitGrams: 170, step: 0.5 },
    cottage: { registryId: 'P34', unitKey: 'cheese_piece', unitGrams: pById.get('P34').mediumGrams, step: 0.5 },
    feta: { registryId: 'P35', unitKey: 'cheese_piece', unitGrams: pById.get('P35').mediumGrams, step: 0.5 },
    tuna: { registryId: 'P56', unitKey: 'tuna_can', unitGrams: pById.get('P56').largeGrams, step: 0.5 },
    tahini: { registryId: 'P68', unitKey: 'tbsp', unitGrams: pById.get('P68').mediumGrams, step: 0.5 },
    olive: { registryId: 'P69', unitKey: 'tsp', unitGrams: pById.get('P69').smallGrams, step: 0.5 },
    dates: { registryId: 'P31', unitKey: 'date_piece', unitGrams: 10, step: 1 },
    shawarma_chicken: { registryId: 'P48', unitKey: 'meat_piece', unitGrams: pById.get('P48').mediumGrams, step: 0.5 },
    shawarma_beef: { registryId: 'P50', unitKey: 'meat_piece', unitGrams: pById.get('P50').mediumGrams, step: 0.5 },
    tabbouleh: { registryId: 'P67', unitKey: 'small_plate', unitGrams: pById.get('P67').mediumGrams, step: 0.5 },
    fattoush: { registryId: 'P67', unitKey: 'small_plate', unitGrams: pById.get('P67').mediumGrams, step: 0.5 },
    babaghanouj: { registryId: 'P66', unitKey: 'small_plate', unitGrams: pById.get('P66').mediumGrams, step: 0.5 }
  };

  const registry = {
    version: payload.schema_version,
    portionCount: g1.length,
    yieldCount: g3.length,
    barcodeReferenceCount: (payload.gap_4_halal_supermarket_barcodes || []).length,
    portionRegistry: g1,
    cookingYields: g3,
    yieldByPlanningKey,
    portionByPlanningKey
  };
  fs.writeFileSync(path.join(ROOT, 'data/food-portions-registry.json'), JSON.stringify(registry, null, 2) + '\n', 'utf8');
  return registry;
}

function buildCompactPlanningRuntime(planLib) {
  const slimIngredients = {};
  for (const [key, ing] of Object.entries(planLib.ingredients || {})) {
    const slimEv = {};
    for (const id of RUNTIME_EVIDENCE_IDS) {
      if (ing.nutrient_evidence?.[id]?.value != null) {
        slimEv[id] = { value: ing.nutrient_evidence[id].value };
      }
    }
    slimIngredients[key] = {
      key: ing.key,
      food_id: ing.food_id,
      label: ing.label,
      role: ing.role,
      budget: ing.budget,
      groups: ing.groups,
      min_g: ing.min_g,
      max_g: ing.max_g,
      carb_id: ing.carb_id,
      energy_id: ing.energy_id,
      values: ing.values,
      nutrient_evidence: slimEv,
      portions: Array.isArray(ing.portions)
        ? ing.portions.slice(0, 4).map(p => ({ id: p.id, label: p.label, grams: p.grams }))
        : []
    };
  }
  const slimTemplates = (planLib.templates || []).map(t => ({
    id: t.id,
    slot: t.slot,
    name: t.name,
    regions: t.regions,
    budgets: t.budgets,
    diets: t.diets,
    items: t.items
  }));
  const runtimeObj = {
    version: planLib.version || 'weekly-planner-0.5.0',
    source_edition: '0.6.0-data.5',
    ingredients: slimIngredients,
    templates: slimTemplates
  };
  const serialized = JSON.stringify(runtimeObj);
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes >= 143360) {
    throw new Error(`data/planning-runtime.json exceeds 140 KB budget: ${bytes} bytes`);
  }
  fs.writeFileSync(path.join(ROOT, 'data/planning-runtime.json'), serialized, 'utf8');
  return { bytes, kb: Number((bytes / 1024).toFixed(2)) };
}

function main() {
  const args = process.argv.slice(2);
  const mdIdx = args.indexOf('--from-markdown');
  const extractOnly = args.includes('--extract-only');
  let payload;
  if (mdIdx >= 0 && args[mdIdx + 1]) {
    payload = extractMasterJsonFromMarkdown(args[mdIdx + 1]);
    fs.mkdirSync(path.dirname(SOURCE_JSON_PATH), { recursive: true });
    fs.writeFileSync(SOURCE_JSON_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  } else {
    payload = JSON.parse(fs.readFileSync(SOURCE_JSON_PATH, 'utf8'));
  }

  validatePayload(payload);

  if (extractOnly) {
    console.log(JSON.stringify({
      schema_version: payload.schema_version,
      validated: true,
      counts: {
        gap1Portions: payload.gap_1_portion_registry.length,
        gap2Micros: payload.gap_2_micronutrient_backfill.length,
        gap3Yields: payload.gap_3_cooking_yield_factors.length,
        gap4Barcodes: payload.gap_4_halal_supermarket_barcodes.length
      }
    }, null, 2));
    return;
  }

  const planLib = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/planning-library.json'), 'utf8'));
  const purgeReport = purgeNonHalalCatalog(planLib);
  const backfillReport = backfillPlanningLibrary(planLib, payload);
  const menaV5 = buildMenaClinicalDishesV5(payload);
  const registry = buildUnifiedPortionsRegistry(payload);
  const runtimeReport = buildCompactPlanningRuntime(planLib);

  // Clean up any temporary raw markdown export if present
  const tempRawMd = path.join(ROOT, 'data/mena-halal-enrichment-2026-raw.md');
  if (fs.existsSync(tempRawMd)) fs.unlinkSync(tempRawMd);

  console.log(JSON.stringify({
    schema_version: payload.schema_version,
    purgeReport,
    backfillReport,
    menaClinicalDishesV5Count: menaV5.count,
    unifiedPortionsRegistry: {
      portions: registry.portionCount,
      yields: registry.yieldCount,
      barcodesReferenceCount: registry.barcodeReferenceCount
    },
    planningRuntime: runtimeReport
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}

#!/usr/bin/env node
/**
 * CuraFit Deep Research v6 Ingestion & Normalization Pipeline
 *
 * Reads the 3 Deep Research v6 payloads:
 *  1. MENA Food Portions and Yields (`2026.12-portions-yields-v6`)
 *  2. CuraFit Clinical Nutrition Rule Matrix (`2026.12-clinical-matrix-v6`)
 *  3. MENA Adaptive Meals Database (`2026.12-adaptive-meals-v6`)
 *
 * Archives clean JSON snapshots into `data/sources/`, upgrades
 * `data/food-portions-registry.json` (preserving all 80 legacy portionRegistry
 * records while upgrading to 55 portionArchetypes, 4 regionalOverrides, and 33 cookingYields),
 * emits compact runtime `data/clinical-nutrition-matrix-v6.json`,
 * and emits normalized runtime `data/mena-adaptive-meals-v6.json`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isForbiddenNonHalalItem } from './ingest-nutrition-enrichment.mjs';
import { REGIONAL_RECIPES } from '../regional-foods.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRATCH_DIR = 'C:/Users/rabee/.gemini/antigravity/brain/0a6175ee-7957-4eb8-aa5a-fe51caf710a3/scratch';

const DEFAULT_INPUTS = Object.freeze({
  portions: [
    path.join(ROOT, 'data/sources/mena-portions-yields-v6.json'),
    path.join(SCRATCH_DIR, 'doc1_portions_yields.txt')
  ],
  clinical: [
    path.join(ROOT, 'data/sources/clinical-nutrition-matrix-v6.json'),
    path.join(SCRATCH_DIR, 'doc2_clinical_matrix.txt')
  ],
  meals: [
    path.join(ROOT, 'data/sources/mena-adaptive-meals-v6.json'),
    path.join(SCRATCH_DIR, 'doc3_mena_meals.txt')
  ]
});

const CANONICAL_REGIONS = new Set(['egypt', 'gulf', 'levant', 'maghreb']);
const REGION_ALIAS_MAP = Object.freeze({
  egypt: 'egypt',
  gulf: 'gulf',
  saudi_gulf: 'gulf',
  levant: 'levant',
  maghreb: 'maghreb'
});

const FORBIDDEN_VOICE_RE = /\b(AI|AI Coach|Smart Coach|automated|automatic|automatically|algorithm|algorithmic|engine|bot|LLM)\b/i;

const NUTRIENT_KEYS_11 = Object.freeze([
  'energy', 'protein', 'carbs', 'fat', 'fiber', 'saturated',
  'sugars', 'sodium', 'potassium', 'phosphorus', 'iron'
]);

const PROTECTED_ALPHA_DIGIT_RE = /^(?:B12|B6|D3|K2|T1|T2|T3|P\d+|YLD_\d+|G6PD|LT4|SGLT2|Omega3|N3|H2|O2|CO2|No\.?\s*5)$/i;

/**
 * Strips flattened Google Docs superscript footnote numbers from English/mixed prose strings
 * without mutating real measurements, years, IDs, vitamin names, or clinical thresholds.
 */
export function sanitizeGoogleDocsFootnotes(text) {
  if (typeof text !== 'string' || !text) return text;
  let s = text;

  // 1. Closing parenthesis or bracket followed by 1-3 footnote digits before punctuation/space/end
  s = s.replace(/([\)\]])(\d{1,3})(?=[\s.,;:!?)]|$)/g, '$1');

  // 2. Unit/multiplier tokens followed directly by footnote digits (e.g., 100g151; 3.0x154. 1 EGP7))
  s = s.replace(/(\b\d+(?:\.\d+)?(?:g|mg|mcg|ml|kcal|cm|mm|x|EGP|SAR|AED|JOD|MAD))(\d{1,3})(?=[\s.,;:!?)]|$)/g, '$1');

  // 3. 4-digit year glued to 1-3 footnote digits (e.g. 20205, 20263.) -> year only
  s = s.replace(/\b((?:19|20)\d{2})(\d{1,3})(?=[\s.,;:!?)\]]|$)/g, '$1');

  // 4. Alphabetic word glued to 1-3 footnote digits before punctuation/space/end (e.g., carbs1., moisture153), piece13)
  s = s.replace(/([A-Za-z]{2,})(\d{1,3})(?=[\s.,;:!?)\]\-\/]|$)/g, (full, word, digits) => {
    if (PROTECTED_ALPHA_DIGIT_RE.test(word + digits) || PROTECTED_ALPHA_DIGIT_RE.test(word)) {
      return full;
    }
    return word;
  });

  // 5. Quote mark glued to footnote digits (e.g. "phrase"12.)
  s = s.replace(/(["'\u201d\u2019])(\d{1,3})(?=[\s.,;:!?)]|$)/g, '$1');

  return s.replace(/[ \t]{2,}/g, ' ').trim();
}

export function sanitizeClinicalVoice(text) {
  if (typeof text !== 'string' || !text) return text;
  return text
    .replace(/\bautomated\s+meal\s+filtering\b/gi, 'structured meal filtering')
    .replace(/\bautomated\s+meal\s+plan(?:s|ning)?\b/gi, 'self-guided meal planning')
    .replace(/\bautomatically\b/gi, 'deterministically')
    .replace(/\bautomated\b/gi, 'self-guided')
    .replace(/\bautomatic\b/gi, 'deterministic')
    .replace(/\balgorithmic\b/gi, 'clinical rule-based')
    .replace(/\balgorithm\b/gi, 'clinical rule set')
    .replace(/\bAI\s+Coach\b|\bSmart\s+Coach\b/gi, 'CuraFit Specialist Team')
    .replace(/\bengine\b/gi, 'system')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function resolveInputPath(candidates, cliFlag) {
  const cliArg = process.argv.find(a => a.startsWith(`${cliFlag}=`));
  if (cliArg) {
    const p = path.resolve(cliArg.slice(cliFlag.length + 1));
    if (!fs.existsSync(p)) throw new Error(`Missing input for ${cliFlag}: ${p}`);
    return p;
  }
  // Prefer scratch file if present so fresh exports overwrite archived sources idempotently
  for (const candidate of [...candidates].reverse()) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`No input file found for ${cliFlag} in: ${candidates.join(', ')}`);
}

function parseDocJson(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8')
    .replace(/^\uFEFF/, '')
    .replace(/[\u00A0\u200B-\u200D]/g, m => (m === '\u00A0' ? ' ' : ''));
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error(`Invalid JSON payload boundaries in ${filePath}`);
  }
  return JSON.parse(raw.slice(start, end + 1));
}

function deepSanitizeProseStrings(value, cleanVoice = false, keyName = '') {
  if (typeof value === 'string') {
    const noFoot = sanitizeGoogleDocsFootnotes(value);
    return cleanVoice ? sanitizeClinicalVoice(noFoot) : noFoot;
  }
  if (Array.isArray(value)) {
    return value.map(item => deepSanitizeProseStrings(item, cleanVoice, keyName));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      // Never touch IDs, unit keys, condition keys, or Arabic display names
      if (['id', 'unit_key', 'unitKey', 'category', 'unit_type', 'source', 'schema_version', 'label_ar_singular', 'label_ar_dual', 'label_ar_plural', 'label_en', 'locale_name_ar', 'locale_name_en', 'name_ar', 'name_en'].includes(k)) {
        out[k] = v;
      } else {
        out[k] = deepSanitizeProseStrings(v, cleanVoice, k);
      }
    }
    return out;
  }
  return value;
}

const RESIDUAL_FOOTNOTE_RE = /(?:\)\d{1,3}(?=[\s.,;:!?]|$)|[a-z]{4,}\d{1,3}(?=[.,;)\s]|$))/i;

function assertZeroFootnoteLeaks(obj, label) {
  const leaks = [];
  const walk = (val, p) => {
    if (typeof val === 'string') {
      const m = val.match(RESIDUAL_FOOTNOTE_RE);
      if (m && !PROTECTED_ALPHA_DIGIT_RE.test(m[0]) && !/^(?:omega3|sglt2i|stage[45]|step[123]|phase[123]|level[123])$/i.test(m[0])) {
        leaks.push({ path: p, match: m[0], snippet: val.slice(0, 120) });
      }
    } else if (Array.isArray(val)) {
      val.forEach((x, i) => walk(x, `${p}[${i}]`));
    } else if (val && typeof val === 'object') {
      for (const [k, v] of Object.entries(val)) {
        if (['id', 'unit_key', 'unitKey', 'planning_keys', 'planningKeys', 'default_rice_yield_id'].includes(k)) continue;
        walk(v, `${p}.${k}`);
      }
    }
  };
  walk(obj, label);
  if (leaks.length > 0) {
    throw new Error(`Residual footnote leaks in ${label}: ${JSON.stringify(leaks.slice(0, 5))}`);
  }
}

/**
 * Explicit canonical mapping of all 99 Doc 3 ingredient_keys -> CuraFit 94 planning-library.json keys
 * (null strictly for zero-cal/broth/spice seasonings).
 */
export const ADAPTIVE_INGREDIENT_TO_PLANNING_KEY = Object.freeze({
  almonds: 'almonds',
  apple: 'apple',
  arabic_coffee: null,
  avocado: 'avocado',
  baba_ghanoush: 'babaghanouj',
  baladi_bread: 'bread',
  banana: 'banana',
  basturma: 'beef',
  beef_liver: 'liver',
  bell_pepper: 'pepper',
  boiled_egg: 'egg',
  breadcrumbs_whole: 'wholebread',
  broccoli: 'broccoli',
  cabbage_cooked: 'cabbage',
  carrots_cooked: 'carrotcooked',
  carrots_raw: 'carrot',
  cauliflower_cooked: 'cauliflower',
  chia_seeds: 'walnuts',
  chicken_breast: 'chicken',
  chicken_broth: null,
  chicken_thigh: 'chickenthigh',
  chickpeas: 'chickpeas',
  chickpeas_roasted: 'chickpeas',
  cooked_egg: 'egg',
  cucumber: 'cucumber',
  dakos_sauce: 'tomatocooked',
  dates: 'dates',
  eggplant: 'eggplant',
  eggplant_cooked: 'eggplant',
  falafel: 'falafel',
  fava: 'fava',
  feta: 'feta',
  fig: 'fig',
  freekeh: 'bulgur',
  fresh_herbs: 'parsley',
  garlic: 'garlic',
  ghee: 'olive',
  grape_leaves: 'spinach',
  greek_yogurt: 'greekyogurt',
  green_peas: 'peas',
  halloumi: 'feta',
  hot_pepper: 'pepper',
  hummus_dip: 'chickpeas',
  jareesh: 'bulgur',
  labneh: 'greekyogurt',
  leafy_greens: 'lettuce',
  lean_beef: 'beef',
  lean_minced_beef: 'beef',
  lemon_juice: 'lemon',
  light_garlic_yogurt: 'yogurt',
  lupini: 'chickpeas',
  mixed_salad: 'lettuce',
  mixed_veg_cooked: 'zucchini',
  molokhia: 'spinach',
  mozzarella_light: 'mozzarella',
  oat_flour: 'oats',
  oats_cooked: 'oats',
  oats_dry: 'oats',
  okra_cooked: 'okra',
  olives: 'olive',
  onion_cooked: 'onion',
  orzo: 'pasta',
  peanut_butter: 'peanutbutter',
  plain_yogurt: 'yogurt',
  popcorn_plain: 'corn',
  quraish: 'cottage',
  red_lentils: 'lentils',
  sayadeya_rice: 'rice',
  scallion_kurrat: 'onion',
  skim_milk: 'milk',
  spinach_cooked: 'spinach',
  sweet_corn: 'corn',
  sweet_potato: 'sweetpotato',
  taameya_baked: 'falafel',
  tahini_sauce: 'tahini',
  tilapia: 'fish',
  toasted_whole_pita: 'wholebread',
  tomato_fresh: 'tomato',
  tuna_water: 'tuna',
  veg_broth: null,
  vermicelli: 'pasta',
  vermicelli_rice: 'rice',
  wheat_berries: 'bulgur',
  white_beans: 'whitebeans',
  white_fish_fillet: 'seabass',
  whole_wheat_flatbread: 'wholebread',
  whole_wheat_pita: 'wholebread',
  whole_wheat_toast: 'toast',
  zaatar_mix: null,
  zucchini_cooked: 'zucchini',
  // Direct verbatim matches in the 23 already matching keys
  babaghanouj: 'babaghanouj',
  basmati: 'basmati',
  beef: 'beef',
  bread: 'bread',
  brownrice: 'brownrice',
  bulgur: 'bulgur',
  cabbage: 'cabbage',
  carrot: 'carrot',
  cashews: 'cashews',
  cauliflower: 'cauliflower',
  chicken: 'chicken',
  corn: 'corn',
  cottage: 'cottage',
  couscous: 'couscous',
  egg: 'egg',
  eggwhite: 'eggwhite',
  fattoush: 'fattoush',
  fish: 'fish',
  friedegg: 'friedegg',
  grape: 'grape',
  greekyogurt: 'greekyogurt',
  greenbeans: 'greenbeans',
  guava: 'guava',
  honey: 'honey',
  kidney: 'kidney',
  lamb: 'lamb',
  lemon: 'lemon',
  lentils: 'lentils',
  lettuce: 'lettuce',
  liver: 'liver',
  mango: 'mango',
  melon: 'melon',
  milk: 'milk',
  mozzarella: 'mozzarella',
  mushrooms: 'mushrooms',
  oats: 'oats',
  okra: 'okra',
  olive: 'olive',
  onion: 'onion',
  orange: 'orange',
  parsley: 'parsley',
  pasta: 'pasta',
  peanutbutter: 'peanutbutter',
  peanuts: 'peanuts',
  pear: 'pear',
  peas: 'peas',
  pepper: 'pepper',
  potato: 'potato',
  pumpkin: 'pumpkin',
  quinoa: 'quinoa',
  rice: 'rice',
  salmon: 'salmon',
  seabass: 'seabass',
  shrimp: 'shrimp',
  soybeans: 'soybeans',
  spinach: 'spinach',
  strawberry: 'strawberry',
  sunfloweroil: 'sunfloweroil',
  tabbouleh: 'tabbouleh',
  tahini: 'tahini',
  taro: 'taro',
  toast: 'toast',
  tomato: 'tomato',
  tomatocooked: 'tomatocooked',
  tuna: 'tuna',
  turkey: 'turkey',
  walnuts: 'walnuts',
  watermelon: 'watermelon',
  whitebeans: 'whitebeans',
  wholebread: 'wholebread',
  wholemilk: 'wholemilk',
  yogurt: 'yogurt',
  zucchini: 'zucchini'
});

const PLANNING_KEY_CANONICAL_YIELD_MAP = Object.freeze({
  rice: 'YLD_01',
  basmati: 'YLD_02',
  brownrice: 'YLD_03',
  pasta: 'YLD_04',
  bulgur: 'YLD_05',
  freekeh: 'YLD_06',
  oats: 'YLD_07',
  couscous: 'YLD_08',
  fava: 'YLD_09',
  lentils: 'YLD_11',
  chickpeas: 'YLD_12',
  whitebeans: 'YLD_13',
  kidney: 'YLD_14',
  chicken: 'YLD_15',
  chickenboiled: 'YLD_16',
  chickenthigh: 'YLD_17',
  beef: 'YLD_18',
  lamb: 'YLD_21',
  liver: 'YLD_23',
  fish: 'YLD_24',
  seabass: 'YLD_24',
  turkey: 'YLD_15',
  shrimp: 'YLD_26',
  potato: 'YLD_28',
  sweetpotato: 'YLD_30',
  zucchini: 'YLD_33',
  eggplant: 'YLD_33',
  pepper: 'YLD_33'
});

/**
 * Deterministic mapping of clinical condition keys -> planning-library.json exclusions,
 * calibrated directly against CuraFit's 94 planning ingredients and Doc 2's hard_contraindicated_food_keys.
 */
const CONDITION_PLANNING_EXCLUSIONS = Object.freeze({
  gout: ['liver', 'shrimp', 'lamb', 'beef', 'shawarma_beef', 'fava', 'tuna', 'salmon'],
  ibs: [
    'fava', 'kidney', 'whitebeans', 'chickpeas', 'lentils', 'falafel',
    'cabbage', 'onion', 'garlic', 'mushrooms', 'cauliflower',
    'apple', 'pear', 'watermelon', 'mango', 'honey',
    'milk', 'wholemilk', 'yogurt', 'greekyogurt',
    'bread', 'wholebread', 'toast', 'pasta', 'bulgur', 'couscous', 'tabbouleh', 'fattoush'
  ],
  hypertension: ['feta', 'bread', 'shawarma_chicken', 'shawarma_beef', 'tabbouleh', 'fattoush', 'babaghanouj'],
  kidney: [
    'feta', 'mozzarella', 'shrimp', 'liver', 'tuna', 'salmon',
    'tahini', 'peanutbutter', 'peanuts', 'almonds', 'cashews', 'walnuts',
    'dates', 'spinach', 'avocado', 'whitebeans', 'falafel',
    'bread', 'shawarma_chicken', 'shawarma_beef', 'tabbouleh', 'fattoush', 'babaghanouj'
  ],
  lactose_intolerance: ['milk', 'wholemilk', 'yogurt', 'greekyogurt', 'cottage', 'feta', 'mozzarella'],
  favism: ['fava', 'falafel'],
  cholesterol: ['lamb', 'liver', 'wholemilk', 'shawarma_beef', 'mozzarella', 'feta'],
  diabetes: ['honey', 'dates'],
  diabetes_t1: ['honey', 'dates'],
  diabetes_t2: ['honey', 'dates'],
  insulin_resistance: ['honey', 'dates'],
  pcos: ['honey', 'dates'],
  fatty_liver: ['honey', 'dates'],
  celiac: ['bread', 'wholebread', 'toast', 'pasta', 'bulgur', 'couscous', 'tabbouleh', 'fattoush'],
  anemia: [],
  vitamin_d_deficiency: [],
  hypothyroid: ['soybeans'],
  h_pylori_gastritis: ['tomato', 'tomatocooked', 'orange', 'pepper', 'garlic', 'onion', 'falafel', 'shawarma_beef', 'shawarma_chicken', 'feta'],
  gerd: ['tomato', 'tomatocooked', 'orange', 'falafel', 'garlic', 'onion', 'lamb', 'shawarma_beef', 'feta'],
  kidney_stones: ['spinach', 'beetroot', 'okra', 'tahini', 'almonds', 'peanuts', 'peanutbutter', 'cashews', 'liver', 'feta'],
  gallbladder: ['falafel', 'lamb', 'shawarma_beef', 'shawarma_chicken', 'mozzarella', 'feta', 'wholemilk', 'friedegg', 'peanutbutter', 'tahini', 'cashews', 'walnuts', 'almonds', 'peanuts', 'avocado'],
  hyperthyroid: ['shrimp'],
  osteoporosis: ['feta']
});

const LIFESTAGE_PLANNING_EXCLUSIONS = Object.freeze({
  pregnancy: ['liver'],
  lactation: [],
  senior_70_plus: []
});

function r1(v) {
  return Math.round(Number(v) * 10) / 10;
}

function normalizeAllergenList(rawAllergens = []) {
  const out = new Set();
  for (const raw of rawAllergens) {
    const k = String(raw || '').trim().toLowerCase();
    if (!k) continue;
    if (k === 'tree_nuts') {
      out.add('tree_nuts');
      out.add('nuts');
    } else if (k === 'peanuts') {
      out.add('peanuts');
      out.add('nuts');
    } else if (k === 'baladi_bread') {
      out.add('gluten');
    } else if (['gluten', 'dairy', 'eggs', 'fish', 'shellfish', 'nuts', 'peanuts', 'sesame', 'legumes', 'fava', 'soy', 'offal', 'red_meat', 'poultry', 'tomato', 'onion', 'garlic', 'oats'].includes(k)) {
      out.add(k);
    }
  }
  return [...out].sort();
}

function inferDefaultUnitKeyForMeal(meal, archetypeMap) {
  const grams = Number(meal.serving_grams_cooked || 0);
  const labelEn = String(meal.portion_label_en || '').toLowerCase();
  const pick = (candidate) => (archetypeMap.has(candidate) ? candidate : 'medium_plate');
  if (labelEn.includes('cup') || labelEn.includes('mug')) return pick('cup');
  if (labelEn.includes('tortilla') || labelEn.includes('wrap')) return pick('tortilla_wrap');
  if (labelEn.includes('baladi')) return pick('baladi_loaf');
  if (labelEn.includes('toast')) return pick('whole_wheat_toast_slice');
  if (labelEn.includes('pita')) return pick('levant_pita_small');
  if (labelEn.includes('skewer') || labelEn.includes('kofta')) return pick('kofta_finger');
  if (labelEn.includes('egg')) return pick('egg');
  if (grams > 0 && grams <= 180) return pick('small_plate');
  if (grams >= 400) return pick('large_plate');
  return pick('medium_plate');
}

function buildDoc1Outputs(rawDoc1, existingRegistry) {
  const cleanDoc1 = deepSanitizeProseStrings(rawDoc1, false);
  assertZeroFootnoteLeaks(cleanDoc1, 'doc1_portions_yields');

  const rawArchetypes = cleanDoc1.portion_archetypes || [];
  if (rawArchetypes.length !== 55) {
    throw new Error(`Expected 55 portion_archetypes in Doc 1, got ${rawArchetypes.length}`);
  }
  const portionArchetypes = rawArchetypes.map(a => ({
    id: a.id,
    unitKey: a.unit_key,
    category: a.category,
    unitType: a.unit_type,
    quickMultipliers: Array.isArray(a.quick_multipliers) ? a.quick_multipliers : [0.25, 0.5, 0.75, 1, 1.5, 2],
    labelArSingular: a.label_ar_singular,
    labelArDual: a.label_ar_dual,
    labelArPlural: a.label_ar_plural,
    labelEn: a.label_en,
    regionGrams: a.region_grams,
    handCueAr: a.hand_cue_ar || null,
    handCueEn: a.hand_cue_en || null,
    ...(a.food_grams_map ? { foodGramsMap: a.food_grams_map } : {}),
    ...(a.size_grams_map ? { sizeGramsMap: a.size_grams_map } : {}),
    source: a.source || null,
    notes: a.notes || null
  }));

  const archetypeByUnitKey = {};
  for (const arch of portionArchetypes) {
    if (!arch.unitKey) throw new Error(`Portion archetype ${arch.id} missing unitKey`);
    archetypeByUnitKey[arch.unitKey] = arch;
  }

  const regionalOverrides = {};
  for (const regKey of ['egypt', 'gulf', 'levant', 'maghreb']) {
    const r = cleanDoc1.regional_overrides?.[regKey];
    if (!r) throw new Error(`Missing regional_overrides.${regKey} in Doc 1`);
    regionalOverrides[regKey] = {
      localeNameAr: r.locale_name_ar,
      localeNameEn: r.locale_name_en,
      primaryReferenceSources: r.primary_reference_sources || [],
      defaultBreadUnitKey: r.default_bread_unit_key,
      defaultRiceYieldId: r.default_rice_yield_id,
      terminologyAliasesAr: r.terminology_aliases_ar || {},
      unitWeightOverrides: r.unit_weight_overrides || {},
      notes: r.notes || null
    };
  }

  const rawYields = cleanDoc1.cooking_yields || [];
  if (rawYields.length !== 33) {
    throw new Error(`Expected 33 cooking_yields in Doc 1, got ${rawYields.length}`);
  }
  const yieldById = new Map();
  const cookingYields = rawYields.map(y => {
    const item = {
      id: y.id,
      nameEn: y.name_en,
      nameAr: y.name_ar,
      method: y.method,
      yieldFactor: Number(y.yield_factor),
      range: [Number(y.range_min), Number(y.range_max)],
      rawKcal: Number(y.raw_kcal_per_100g),
      cookedKcal: Number(y.cooked_kcal_per_100g),
      planningKeys: Array.isArray(y.planning_keys) ? y.planning_keys : [],
      source: y.source || null,
      notes: y.notes || null
    };
    yieldById.set(item.id, item);
    return item;
  });

  // Preserve numeric yieldByPlanningKey for grocery-consolidation compatibility AND add rich yieldDetailsByPlanningKey
  const yieldByPlanningKey = { ...(existingRegistry.yieldByPlanningKey || {}) };
  const yieldDetailsByPlanningKey = {};
  const attachYield = (planningKey, yItem) => {
    if (!planningKey || !yItem) return;
    yieldByPlanningKey[planningKey] = yItem.yieldFactor;
    yieldDetailsByPlanningKey[planningKey] = {
      yieldId: yItem.id,
      yieldFactor: yItem.yieldFactor,
      range: yItem.range,
      method: yItem.method,
      rawKcal: yItem.rawKcal,
      cookedKcal: yItem.cookedKcal
    };
  };
  for (const yItem of cookingYields) {
    for (const pk of yItem.planningKeys) {
      if (!Object.hasOwn(yieldDetailsByPlanningKey, pk)) {
        attachYield(pk, yItem);
      }
    }
  }
  for (const [canonicalKey, yId] of Object.entries(PLANNING_KEY_CANONICAL_YIELD_MAP)) {
    attachYield(canonicalKey, yieldById.get(yId));
  }

  const upgradedRegistry = {
    version: cleanDoc1.schema_version,
    portionCount: existingRegistry.portionRegistry.length,
    archetypeCount: portionArchetypes.length,
    yieldCount: cookingYields.length,
    barcodeReferenceCount: existingRegistry.barcodeReferenceCount || 50,
    portionRegistry: existingRegistry.portionRegistry,
    portionArchetypes,
    archetypeByUnitKey,
    regionalOverrides,
    cookingYields,
    yieldByPlanningKey,
    yieldDetailsByPlanningKey,
    portionByPlanningKey: existingRegistry.portionByPlanningKey
  };

  return { cleanDoc1, upgradedRegistry, archetypeByUnitKey };
}

function buildDoc2Outputs(rawDoc2, plKeys) {
  const cleanDoc2 = deepSanitizeProseStrings(rawDoc2, true);
  assertZeroFootnoteLeaks(cleanDoc2, 'doc2_clinical_matrix');

  const conditionKeys = Object.keys(cleanDoc2.conditions || {});
  if (conditionKeys.length !== 22) {
    throw new Error(`Expected 22 clinical conditions in Doc 2, got ${conditionKeys.length}`);
  }
  const lifeStageKeys = Object.keys(cleanDoc2.life_stage_modifiers || {});
  if (lifeStageKeys.length !== 3) {
    throw new Error(`Expected 3 life_stage_modifiers in Doc 2, got ${lifeStageKeys.length}`);
  }
  const triggers = cleanDoc2.high_acuity_triggers || [];
  if (triggers.length !== 15) {
    throw new Error(`Expected 15 high_acuity_triggers in Doc 2, got ${triggers.length}`);
  }

  const conditions = {};
  for (const [condKey, c] of Object.entries(cleanDoc2.conditions)) {
    const planKeys = CONDITION_PLANNING_EXCLUSIONS[condKey] || [];
    for (const pk of planKeys) {
      if (!plKeys.has(pk)) throw new Error(`Unknown planning key "${pk}" in CONDITION_PLANNING_EXCLUSIONS.${condKey}`);
    }
    conditions[condKey] = {
      key: condKey,
      displayName: c.display_name,
      category: c.category,
      hardContraindicatedFoodKeys: c.hard_contraindicated_food_keys || [],
      softLimitFoodKeys: c.soft_limit_food_keys || [],
      preferredFoodKeys: c.preferred_food_keys || [],
      planningContraindicatedKeys: planKeys,
      dailyNutrientBounds: c.daily_nutrient_bounds || {},
      additionalClinicalTargets: c.additional_clinical_targets || {},
      blockedDiets: c.blocked_diets || [],
      cautionDiets: c.caution_diets || [],
      recommendedDiets: c.recommended_diets || [],
      mealFrequencyRule: c.meal_frequency_rule || null,
      timingAlerts: c.timing_alerts || [],
      lifeStageInteractions: c.life_stage_interactions || {},
      evidenceNuancesAndCaveats: c.evidence_nuances_and_caveats || null,
      scopeAndThresholdFixes: c.scope_and_threshold_fixes || null
    };
  }

  const lifeStageModifiers = {};
  for (const [lsKey, ls] of Object.entries(cleanDoc2.life_stage_modifiers)) {
    const planKeys = LIFESTAGE_PLANNING_EXCLUSIONS[lsKey] || [];
    lifeStageModifiers[lsKey] = {
      key: lsKey,
      displayName: ls.display_name,
      blockedDiets: ls.blocked_diets || [],
      recommendedDiets: ls.recommended_diets || [],
      hardContraindicatedFoodKeys: ls.hard_contraindicated_food_keys || [],
      planningContraindicatedKeys: planKeys,
      nutrientBoundOverrides: ls.nutrient_bound_overrides || {},
      energyAndMealRule: ls.energy_and_meal_rule || {},
      ...(ls.high_acuity_condition_pairings ? { highAcuityConditionPairings: ls.high_acuity_condition_pairings } : {}),
      ...(ls.critical_safety_alerts ? { criticalSafetyAlerts: ls.critical_safety_alerts } : {}),
      ...(ls.condition_interaction_overrides ? { conditionInteractionOverrides: ls.condition_interaction_overrides } : {})
    };
  }

  const highAcuityTriggers = triggers.map(t => ({
    triggerId: t.trigger_id,
    triggerType: t.trigger_type,
    triggerConditions: t.trigger_conditions || [],
    requiresSpecialistReview: Boolean(t.requires_specialist_review),
    selfGuidedPlanAllowed: Boolean(t.automated_meal_plan_allowed),
    specialistReferral: t.specialist_referral,
    clinicalRationale: t.clinical_rationale,
    immediateSafetyGuardrails: t.immediate_safety_guardrails || []
  }));

  const runtimeMatrix = {
    schemaVersion: cleanDoc2.schema_version,
    metadata: {
      asOfDate: cleanDoc2.metadata?.as_of_date || '2026-12-07',
      platform: cleanDoc2.metadata?.platform || 'CuraFit',
      clinicalScope: cleanDoc2.metadata?.clinical_scope,
      curafitDietTaxonomy: cleanDoc2.metadata?.curafit_diet_taxonomy || [],
      deterministicMergeRules: cleanDoc2.metadata?.deterministic_merge_rules || {},
      clinicalGovernanceNotice: cleanDoc2.metadata?.clinical_governance_notice || ''
    },
    conditions,
    lifeStageModifiers,
    highAcuityTriggers
  };

  // Validate zero Arabic and zero forbidden voice copy across entire runtime clinical matrix
  const serialized = JSON.stringify(runtimeMatrix);
  if (/[\u0600-\u06FF]/.test(serialized)) {
    throw new Error('Clinical nutrition matrix runtime JSON contains Arabic text (must be pure English)');
  }
  const voiceHit = serialized.match(FORBIDDEN_VOICE_RE);
  if (voiceHit) {
    throw new Error(`Clinical nutrition matrix contains forbidden voice word "${voiceHit[0]}"`);
  }

  return { cleanDoc2, runtimeMatrix };
}

function buildDoc3Outputs(rawDoc3, { plKeys, existingIds, archetypeByUnitKey }) {
  const archetypeMap = new Map(Object.entries(archetypeByUnitKey));
  const rawMeals = rawDoc3.meals || [];
  if (rawMeals.length !== 100) {
    throw new Error(`Expected 100 meals in Doc 3, got ${rawMeals.length}`);
  }

  const seenIds = new Set();
  const seenNamesAr = new Set();
  const normalizedMeals = rawMeals.map((m, idx) => {
    const id = String(m.id || '').trim();
    if (!id) throw new Error(`Meal[${idx}] missing id`);
    if (seenIds.has(id) || existingIds.has(id)) {
      throw new Error(`Duplicate or colliding meal id "${id}"`);
    }
    seenIds.add(id);

    const regions = [...new Set(
      (m.regions || []).map(r => {
        const mapped = REGION_ALIAS_MAP[String(r || '').trim().toLowerCase()];
        if (!mapped || !CANONICAL_REGIONS.has(mapped)) {
          throw new Error(`Unsupported region "${r}" in meal ${id}`);
        }
        return mapped;
      })
    )];
    if (!regions.length) throw new Error(`Meal ${id} has no canonical regions`);

    const halalCheckItem = {
      id,
      name_en: m.name_en,
      name_ar: m.name_ar
    };
    if (isForbiddenNonHalalItem(halalCheckItem)) {
      throw new Error(`Non-Halal meal detected in Doc 3: ${id} (${m.name_en})`);
    }

    const per100g = {};
    for (const nk of NUTRIENT_KEYS_11) {
      const val = Number(m.nutrition_per_100g_cooked?.[nk]);
      if (!Number.isFinite(val) || val < 0) {
        throw new Error(`Invalid nutrient "${nk}" on meal ${id}: ${m.nutrition_per_100g_cooked?.[nk]}`);
      }
      per100g[nk] = val;
    }

    const servingGrams = Number(m.serving_grams_cooked);
    if (!Number.isFinite(servingGrams) || servingGrams <= 0) {
      throw new Error(`Invalid serving_grams_cooked on meal ${id}: ${servingGrams}`);
    }

    const perServing = {};
    for (const nk of NUTRIENT_KEYS_11) {
      perServing[nk] = r1((per100g[nk] * servingGrams) / 100);
    }

    const mappedIngredients = (m.ingredients || []).map(ing => {
      const ingKey = String(ing.ingredient_key || '').trim();
      if (!Object.hasOwn(ADAPTIVE_INGREDIENT_TO_PLANNING_KEY, ingKey)) {
        throw new Error(`Unmapped ingredient_key "${ingKey}" in meal ${id}`);
      }
      const planningKey = ADAPTIVE_INGREDIENT_TO_PLANNING_KEY[ingKey];
      if (planningKey !== null && !plKeys.has(planningKey)) {
        throw new Error(`Invalid planningKey "${planningKey}" for "${ingKey}" in meal ${id}`);
      }
      const ingItem = { id: `${id}_${ingKey}`, name_en: ing.name_en, name_ar: ing.name_ar };
      if (isForbiddenNonHalalItem(ingItem)) {
        throw new Error(`Non-Halal ingredient detected in meal ${id}: ${ingKey} (${ing.name_en})`);
      }
      return {
        ingredient_key: ingKey,
        planning_key: planningKey,
        name_ar: ing.name_ar,
        name_en: ing.name_en,
        grams_per_serving: Number(ing.grams_per_serving),
        state_basis: ing.state_basis || 'cooked',
        role: ing.role || 'core',
        substitute_group: ing.substitute_group || null,
        allowed_substitutes: Array.isArray(ing.allowed_substitutes) ? ing.allowed_substitutes : [],
        cooking_yield_factor: Number(ing.cooking_yield_factor || 1),
        is_title_mention: Boolean(ing.is_title_mention),
        allergens: Array.isArray(ing.allergens) ? ing.allergens : [],
        clinical_cautions: Array.isArray(ing.clinical_cautions) ? ing.clinical_cautions : []
      };
    });

    const unitKey = m.unit_key && archetypeMap.has(m.unit_key)
      ? m.unit_key
      : inferDefaultUnitKeyForMeal(m, archetypeMap);

    const arch = archetypeMap.get(unitKey);
    const portions = [
      {
        id: `${id}_p0`,
        unit_key: unitKey,
        unitKey,
        label_ar: m.portion_label_ar,
        label_en: m.portion_label_en,
        labelAr: m.portion_label_ar,
        labelEn: m.portion_label_en,
        grams: servingGrams,
        unit: 'g',
        isDefault: true,
        is_default: true,
        handCueAr: m.hand_cue_ar || arch?.handCueAr || null,
        handCueEn: m.hand_cue_en || arch?.handCueEn || null
      },
      {
        id: `${id}_p1_half`,
        unit_key: 'half_serving',
        unitKey: 'half_serving',
        label_ar: `نصف حصة (${Math.round(servingGrams / 2)} جم)`,
        label_en: `Half serving (${Math.round(servingGrams / 2)} g)`,
        labelAr: `نصف حصة (${Math.round(servingGrams / 2)} جم)`,
        labelEn: `Half serving (${Math.round(servingGrams / 2)} g)`,
        grams: Math.round(servingGrams / 2),
        unit: 'g',
        isDefault: false,
        is_default: false,
        handCueAr: 'نصف الكمية الموضحة للحصة الكاملة',
        handCueEn: 'Half of the standard serving shown'
      },
      {
        id: `${id}_100g`,
        unit_key: 'g_100',
        unitKey: 'g_100',
        label_ar: '100 جم (بالميزان)',
        label_en: '100 g (Kitchen Scale)',
        labelAr: '100 جم (بالميزان)',
        labelEn: '100 g (Kitchen Scale)',
        grams: 100,
        unit: 'g',
        isDefault: false,
        is_default: true && false,
        isGramOption: true
      }
    ];

    seenNamesAr.add(m.name_ar);
    return {
      id,
      name_ar: m.name_ar,
      name_en: m.name_en,
      meal_slots: Array.isArray(m.meal_slots) ? m.meal_slots : [],
      regions,
      budget_tier: m.budget_tier || 'medium',
      prep_minutes: Number(m.prep_minutes || 15),
      serving_grams_cooked: servingGrams,
      unit_key: unitKey,
      portion_label_ar: m.portion_label_ar,
      portion_label_en: m.portion_label_en,
      hand_cue_ar: m.hand_cue_ar || null,
      hand_cue_en: m.hand_cue_en || null,
      allergens: Array.isArray(m.allergens) ? m.allergens : [],
      standard_allergens: normalizeAllergenList(m.allergens || []),
      clinical_cautions: Array.isArray(m.clinical_cautions) ? m.clinical_cautions : [],
      nutrition_per_100g_cooked: per100g,
      nutrition_per_serving: perServing,
      portions,
      ingredients: mappedIngredients
    };
  });

  const cleanArchive = {
    schema_version: rawDoc3.schema_version,
    meals: normalizedMeals
  };

  return { cleanArchive, runtimeMeals: cleanArchive };
}

export function runIngestion() {
  const portionsPath = resolveInputPath(DEFAULT_INPUTS.portions, '--portions');
  const clinicalPath = resolveInputPath(DEFAULT_INPUTS.clinical, '--clinical');
  const mealsPath = resolveInputPath(DEFAULT_INPUTS.meals, '--meals');

  const rawDoc1 = parseDocJson(portionsPath);
  const rawDoc2 = parseDocJson(clinicalPath);
  const rawDoc3 = parseDocJson(mealsPath);

  const pl = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/planning-library.json'), 'utf8'));
  const plKeys = new Set(Object.keys(pl.ingredients || {}));
  const existingRegistry = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/food-portions-registry.json'), 'utf8'));

  const existingIds = new Set();
  for (const item of JSON.parse(fs.readFileSync(path.join(ROOT, 'data/index.json'), 'utf8'))) existingIds.add(item.id);
  for (const item of JSON.parse(fs.readFileSync(path.join(ROOT, 'data/mena-clinical-dishes-v5.json'), 'utf8')).dishes || []) existingIds.add(item.id);
  for (const item of REGIONAL_RECIPES) existingIds.add(item.id);

  const { cleanDoc1, upgradedRegistry, archetypeByUnitKey } = buildDoc1Outputs(rawDoc1, existingRegistry);
  const { cleanDoc2, runtimeMatrix } = buildDoc2Outputs(rawDoc2, plKeys);
  const { cleanArchive, runtimeMeals } = buildDoc3Outputs(rawDoc3, { plKeys, existingIds, archetypeByUnitKey });

  fs.mkdirSync(path.join(ROOT, 'data/sources'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data/sources/mena-portions-yields-v6.json'), JSON.stringify(cleanDoc1, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(ROOT, 'data/sources/clinical-nutrition-matrix-v6.json'), JSON.stringify(cleanDoc2, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(ROOT, 'data/sources/mena-adaptive-meals-v6.json'), JSON.stringify(cleanArchive, null, 2) + '\n', 'utf8');

  fs.writeFileSync(path.join(ROOT, 'data/food-portions-registry.json'), JSON.stringify(upgradedRegistry, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(ROOT, 'data/clinical-nutrition-matrix-v6.json'), JSON.stringify(runtimeMatrix, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(ROOT, 'data/mena-adaptive-meals-v6.json'), JSON.stringify(runtimeMeals, null, 2) + '\n', 'utf8');

  console.log(JSON.stringify({
    ok: true,
    portionRegistryLegacyCount: upgradedRegistry.portionRegistry.length,
    portionArchetypeCount: upgradedRegistry.portionArchetypes.length,
    regionalOverrideCount: Object.keys(upgradedRegistry.regionalOverrides).length,
    cookingYieldCount: upgradedRegistry.cookingYields.length,
    clinicalConditionCount: Object.keys(runtimeMatrix.conditions).length,
    lifeStageModifierCount: Object.keys(runtimeMatrix.lifeStageModifiers).length,
    highAcuityTriggerCount: runtimeMatrix.highAcuityTriggers.length,
    menaAdaptiveMealCount: runtimeMeals.meals.length
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runIngestion();
}

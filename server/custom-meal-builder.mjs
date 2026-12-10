// KAN-128 (US-NUT-14): "My Routine" Hybrid Weekly Meal Plan Builder
// Mathematical Auto-Portioning Solver + Smart Gap-Filler + Real-Time Clinical & Allergy Guard ($0 marginal AI cost)
// Acyclic module — imports only clock, coaching-shared, coaching-error, clinical-constants, diet-patterns, planner-core, planner-household, food, food-catalog.
import { clockNow, isoNow, clockTimeZone } from './clock.mjs';
import {
  localDate,
  validDate,
  number,
  isPregnantStatus,
  minSafeEnergyFloor,
  resolveEffectiveWeightKg,
  effectiveProfileWithLiveAge,
  buildCalibrationMetadata
} from '../coaching-shared.mjs';
import { apiError } from '../coaching-error.mjs';
import { CLINICAL_CONSTANTS } from '../clinical-constants.mjs';
import { medicalContraindicatedKeys } from '../diet-patterns.mjs';
import { expandedKeys } from '../planner-exclusions.mjs';
import {
  ENGINE_VERSION,
  makeWeek,
  estimateNeeds,
  applyDietMacroTargets,
  ingredientAllowed,
  planningTemplates,
  fitMeal,
  sumSnapshots,
  daySlots,
  addDays
} from '../planner-core.mjs';
import { formatPracticalServingSummary } from '../planner-household.mjs';
import { resolveStructuredAllergens } from '../nutrition-portion-archetypes.mjs';
import { resolveComponentRole } from '../egyptian-component-swaps.mjs';
import { library, activePlan, migratePlanGroceryChecks } from './food.mjs';
import { getFoodCatalogItem } from './food-catalog.mjs';
import {
  resolveDailyDrink,
  buildPlannedDrinkRecord,
  snapDiscretePortionGrams,
  scheduleSlotCombosAcrossWeek,
  getQuickRoutineStaples
} from './routine-meal-helpers.mjs';

const STANDARD_SLOT_SHARES = Object.freeze({
  breakfast: 0.25,
  lunch: 0.35,
  dinner: 0.25,
  snack: 0.15,
  suhoor: 0.30,
  iftar: 0.50,
  iftar_opener: 0.12,
  main_iftar: 0.38,
  post_taraweeh: 0.20,
  ramadan_snack: 0.20
});

const VALID_SLOTS = new Set(Object.keys(STANDARD_SLOT_SHARES));

function isRamadanActiveOnDate(ramadanMode, date) {
  if (!ramadanMode?.enabled) return false;
  if (ramadanMode.startDate && date && date < ramadanMode.startDate) return false;
  if (ramadanMode.endDate && date && date > ramadanMode.endDate) return false;
  return true;
}

const ALLERGEN_REGEX = Object.freeze({
  fava: /\b(fava|foul|ful|falafel|taameya|bessara|ful\s*nabet|broad\s*bean)\b|فول|فول نابت|بصارة|طعمية|فلافل/i,
  gluten: /\b(wheat|gluten|pasta|macaroni|bechamel|bread|toast|pita|baladi|bulgur|couscous|freekeh|jareesh|keshk|kishk|belila|harira|sobia|oat|oats|lasagna|noodle|flour|biscuit|cake|koshari|koshary|hawawshi|feteer)\b|مكرونة|بشاميل|عيش|خبز|قمح|شوفان|توست|برغل|كسكسي|فريك|جريش|كشك|بليلة|حريرة|سوبيا|كشري|حواوشي|فطير/i,
  dairy: /\b(milk|yogurt|cheese|feta|cottage|mozzarella|butter|cream|bechamel|laban|labneh|ghee|whey|qishta|rayeb|jameed)\b|لبن|حليب|زبادي|جبن|جبنة|بشاميل|قشطة|زبدة|سمن|رايب|جميد/i,
  eggs: /\b(egg|eggs|omelette|shakshuka)\b|بيض|أومليت|شكشوكة/i,
  fish: /\b(fish|tuna|salmon|tilapia|seabass|sardine|mackerel|shrimp|prawn|seafood|calamari|fesikh|ringa)\b|سمك|تونة|سلمون|بلطي|جمبري|سردين|ماكريل|فسيخ|رنجة/i,
  nuts: /\b(almond|walnut|cashew|peanut|pistachio|hazelnut|nut|nuts|tahini|sesame)\b|لوز|عين\s*جمل|كاجو|سوداني|فستق|مكسرات|طحينة|سمسم/i,
  legumes: /\b(fava|lentil|chickpea|hummus|kidney\s*bean|white\s*bean|soy|falafel|lupin|koshari|bessara)\b|فول|عدس|حمص|فاصوليا|لوبيا|صويا|طعمية|فلافل|كشري|بصارة/i,
  soy: /\b(soy|tofu|edamame|tempeh|sujuk|soujouk)\b|صويا|توفو/i,
  meat: /\b(beef|lamb|veal|kofta|steak|burger|shawarma\s*beef|liver|sausage|hawawshi|minced\s*meat|pastrami|sujuk)\b|لحم|لحمة|كفتة|كبدة|برجر|سجق|بسطرمة|ضاني/i,
  chicken: /\b(chicken|poultry|turkey|duck|pane|shish\s*tawook)\b|فراخ|دجاج|ديك\s*رومي|بانيه|شيش\s*طاووق/i
});

// Report 3 Gout anti-myth: ban high-purine organs, sardines/seafood, red meat, fructose — DO NOT ban plant legumes/fava in maintenance
const GOUT_PURINE_RE = /\b(liver|kidney|organ|shrimp|sardine|anchovy|mackerel|tuna|salmon|lamb|beef|kofta|shawarma\s*beef)\b|كبدة|جمبري|سردين|تونة|سلمون|ضاني|لحم|لحمة|كفتة/i;
const IBS_FODMAP_RE = /\b(fava|lentil|chickpea|kidney\s*bean|white\s*bean|falafel|bessara|cabbage|onion|garlic|mushroom|cauliflower|apple|pear|watermelon|mango|honey|milk|yogurt|bechamel|pasta|bread|bulgur|couscous|koshari)\b|فول|عدس|حمص|فاصوليا|طعمية|بصارة|كرنب|بصل|ثوم|مشروم|قرنبيط|تفاح|مانجو|عسل|لبن|زبادي|بشاميل|مكرونة|عيش|كشري/i;
const MATERNAL_BLOCKED_RE = /\b(liver|swordfish|shark|king\s*mackerel|tilefish|raw\s*fish|sushi|unpasteurized|erk\s*sous|licorice|fesikh|ringa)\b|كبدة|نيئ|سوشي|عرق سوس|فسيخ|رنجة/i;
const GLYCEMIC_SPIKE_RE = /\b(honey|dates|sugar|syrup|kunafa|konafa|basbousa|baklava|halawa|cake|candy|soda|juice|jallab|vimto|rooh\s*afza|qamar)\b|عسل|تمر|بلح|سكر|كنافة|بسبوسة|بقلاوة|حلاوة|عصير|جلاب|فيمتو|قمر الدين/i;

function r1(v) {
  return v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 10) / 10;
}

function roundPortionGrams(g, minBound = 10) {
  const n = Number(g);
  if (minBound < 10 || n <= 15) return Math.max(Math.min(5, minBound), Math.round(n));
  return Math.max(10, Math.round(n / 5) * 5);
}

function isCookingPrepItem(catItem, ing) {
  if (ing) {
    if (resolveComponentRole(ing) === 'cooking_prep') return true;
    if (ing.role === 'fat' && Number(ing.max_g ?? ing.max_grams ?? 100) <= 35) return true;
  }
  const slug = String(catItem?.id || catItem?.key || catItem?.name_en || '').toLowerCase();
  if (/\b(oil|ghee|butter|samna|tahini|vinegar|lemon_juice|garlic|spice|salt)\b/.test(slug)) return true;
  return false;
}

function defaultGramsForCatalogItem(catItem, ing) {
  if (ing) {
    const lo = Number(ing.min_g ?? ing.min_grams ?? 60);
    const hi = Number(ing.max_g ?? ing.max_grams ?? 200);
    if (isCookingPrepItem(catItem, ing)) {
      return Math.max(5, Math.min(20, Math.round((lo + hi) / 2)));
    }
    const mid = Math.round(((lo + hi) / 2) / 5) * 5;
    return Math.max(Math.max(15, lo), Math.min(300, mid));
  }
  if (isCookingPrepItem(catItem, null)) return 10;
  const e = Number(catItem?.values?.energy || 150);
  if (e >= 450) return 45;
  if (e >= 250) return 120;
  if (e >= 120) return 180;
  return 200;
}

function resolveBuilderItem(rawItem, s) {
  if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
    throw apiError('CUSTOM_MEAL_INVALID', 'Each meal item must be an object specifying foodId, ingredientKey, or customRecipeId.', { status: 400 });
  }
  const preferredGrams = rawItem.preferredGrams == null ? null : number(rawItem.preferredGrams, 10, 1500, 'preferredGrams');

  if (rawItem.customRecipeId) {
    const rid = String(rawItem.customRecipeId).trim();
    const rec = (s?.customRecipes || []).find(r => r.id === rid);
    if (!rec) {
      const fb = rawItem.fallbackSnapshot;
      if (fb && typeof fb === 'object' && fb.values && Number(fb.values.energy || 0) > 0) {
        const baseGrams = preferredGrams || Number(fb.baseGrams || 250);
        return {
          sourceType: 'custom_recipe_fallback',
          deletedRecipeFallback: true,
          id: rid,
          key: `recipe:${rid}`,
          foodId: rid,
          planningKey: null,
          subIngredientKeys: Array.isArray(fb.subIngredientKeys) ? fb.subIngredientKeys : [],
          nameEn: String(fb.nameEn || fb.name || 'Saved Recipe'),
          nameAr: String(fb.nameAr || fb.name || 'وصفة محفوظة'),
          state: 'cooked',
          searchBlob: String(fb.searchBlob || fb.nameEn || fb.nameAr || ''),
          proteinGroup: null,
          values: {
            energy: r1(fb.values.energy) ?? 0,
            protein: r1(fb.values.protein) ?? 0,
            carbs: r1(fb.values.carbs) ?? 0,
            fat: r1(fb.values.fat) ?? 0,
            fiber: fb.values.fiber == null ? null : r1(fb.values.fiber),
            saturated: fb.values.saturated == null ? null : r1(fb.values.saturated),
            sodium: fb.values.sodium == null ? null : Math.round(Number(fb.values.sodium)),
            sugars: fb.values.sugars == null ? null : r1(fb.values.sugars)
          },
          baseGrams,
          minGrams: Math.max(25, Math.round(baseGrams * 0.5)),
          maxGrams: Math.min(600, Math.round(baseGrams * 2.2)),
          planningIng: null
        };
      }
      throw apiError('CUSTOM_RECIPE_NOT_FOUND', `Custom recipe ${rid} was not found.`, { status: 404, params: { customRecipeId: rid } });
    }
    const perServingG = Math.max(50, Math.round(Number(rec.totalGrams || 250) / Math.max(1, Number(rec.servings || 1))));
    const scale100 = 100 / perServingG;
    const ps = rec.perServing || {};
    const ingKeys = (rec.ingredients || []).map(i => i.key || i.ingredientKey || i.foodId).filter(Boolean);
    const searchBlob = [rec.name, ...(rec.ingredients || []).map(i => i.name || i.key || i.ingredientKey || '')].join(' ');
    const baseGrams = preferredGrams || perServingG;
    return {
      sourceType: 'custom_recipe',
      id: rec.id,
      key: `recipe:${rec.id}`,
      foodId: rec.id,
      planningKey: null,
      subIngredientKeys: ingKeys,
      nameEn: rec.name,
      nameAr: rec.name,
      state: 'cooked',
      searchBlob,
      proteinGroup: null,
      values: {
        energy: r1(Number(ps.energy || 0) * scale100) ?? 0,
        protein: r1(Number(ps.protein || 0) * scale100) ?? 0,
        carbs: r1(Number(ps.carbs || 0) * scale100) ?? 0,
        fat: r1(Number(ps.fat || 0) * scale100) ?? 0,
        fiber: ps.fiber == null ? null : r1(Number(ps.fiber) * scale100),
        saturated: ps.saturated == null ? null : r1(Number(ps.saturated) * scale100),
        sodium: ps.sodium == null ? null : Math.round(Number(ps.sodium) * scale100),
        sugars: ps.sugars == null ? null : r1(Number(ps.sugars) * scale100)
      },
      baseGrams,
      minGrams: Math.max(25, Math.round(baseGrams * 0.5)),
      maxGrams: Math.min(600, Math.round(baseGrams * 2.2)),
      planningIng: null
    };
  }

  if (rawItem.ingredientKey) {
    const k = String(rawItem.ingredientKey).trim();
    const ing = library.ingredients[k];
    if (!ing && !rawItem.foodId) {
      throw apiError('FOOD_NOT_FOUND', `Ingredient ${k} was not found in the planning library.`, { status: 404, params: { ingredientKey: k } });
    }
    if (ing) {
      const baseGrams = preferredGrams || defaultGramsForCatalogItem(null, ing);
      const v = ing.values || {};
      const prep = isCookingPrepItem(null, ing);
      const ingMin = Number(ing.min_g ?? ing.min_grams ?? (prep ? 5 : Math.round(baseGrams * 0.5)));
      const ingMax = Number(ing.max_g ?? ing.max_grams ?? (prep ? 20 : Math.round(baseGrams * 2.2)));
      return {
        sourceType: 'ingredient',
        id: ing.food_id || ing.key,
        key: ing.key,
        foodId: ing.food_id || ing.key,
        planningKey: ing.key,
        subIngredientKeys: [ing.key],
        nameEn: ing.english || ing.label || ing.key,
        nameAr: ing.label || ing.english || ing.key,
        state: ing.state || 'cooked',
        searchBlob: [ing.key, ing.label, ing.english, ...(ing.aliases || [])].filter(Boolean).join(' '),
        proteinGroup: ing.protein_group || null,
        allergens: resolveStructuredAllergens({ id: ing.food_id || ing.key, slug: ing.key, planningKey: ing.key, name_en: ing.english || ing.source_name || ing.key }),
        values: {
          energy: r1(v.energy) ?? 0,
          protein: r1(v.protein) ?? 0,
          carbs: r1(v.carbs) ?? 0,
          fat: r1(v.fat) ?? 0,
          fiber: r1(v.fiber),
          saturated: r1(v.saturated),
          sodium: v.sodium == null ? null : Math.round(Number(v.sodium)),
          sugars: r1(v.sugars)
        },
        baseGrams,
        minGrams: prep ? Math.max(5, Math.min(15, ingMin)) : Math.max(15, ingMin),
        maxGrams: prep ? Math.min(25, Math.max(ingMax, baseGrams)) : Math.min(600, Math.max(ingMax, baseGrams)),
        planningIng: ing
      };
    }
  }

  if (rawItem.foodId) {
    const fid = String(rawItem.foodId).trim();
    const cat = getFoodCatalogItem(fid);
    if (!cat) {
      throw apiError('FOOD_NOT_FOUND', `Food item ${fid} was not found in the catalog.`, { status: 404, params: { foodId: fid } });
    }
    const planIng = cat.planningKey ? library.ingredients[cat.planningKey] : null;
    const v = planIng?.values || cat.values || {};
    const est = cat.clinicalEstimatedValues || {};
    const resolvedSodium = v.sodium ?? est.sodium ?? null;
    const resolvedSat = v.saturated ?? est.saturated ?? null;
    const resolvedSugars = v.sugars ?? est.sugars ?? null;
    const subKeys = [
      ...(cat.planningKey ? [cat.planningKey] : []),
      ...((cat.recipeEstimateModel?.ingredients || []).map(i => i.key).filter(Boolean))
    ];
    const prep = isCookingPrepItem(cat, planIng);
    const baseGrams = preferredGrams || defaultGramsForCatalogItem(cat, planIng);
    const ingMin = Number(planIng?.min_g ?? planIng?.min_grams ?? (prep ? 5 : Math.round(baseGrams * 0.5)));
    const ingMax = Number(planIng?.max_g ?? planIng?.max_grams ?? (prep ? 20 : Math.round(baseGrams * 2.2)));
    const searchBlob = [
      cat.id,
      cat.key,
      cat.name,
      cat.name_ar,
      cat.name_en,
      ...(cat.aliases || []),
      ...((cat.recipeEstimateModel?.ingredients || []).map(i => `${i.key || ''} ${i.name_ar || ''}`))
    ].filter(Boolean).join(' ');
    return {
      sourceType: 'catalog_food',
      id: cat.id,
      key: cat.planningKey || cat.id,
      foodId: cat.id,
      planningKey: cat.planningKey || null,
      subIngredientKeys: subKeys,
      nameEn: cat.name_en || cat.name || cat.id,
      nameAr: cat.name_ar || cat.name || cat.id,
      state: cat.state || 'cooked',
      searchBlob,
      proteinGroup: planIng?.protein_group || null,
      allergens: Array.isArray(cat.allergens) && cat.allergens.length ? cat.allergens : resolveStructuredAllergens(cat),
      values: {
        energy: r1(v.energy) ?? 0,
        protein: r1(v.protein) ?? 0,
        carbs: r1(v.carbs) ?? 0,
        fat: r1(v.fat) ?? 0,
        fiber: r1(v.fiber),
        saturated: r1(resolvedSat),
        sodium: resolvedSodium == null ? null : Math.round(Number(resolvedSodium)),
        sugars: r1(resolvedSugars)
      },
      baseGrams,
      minGrams: prep ? Math.max(5, Math.min(15, ingMin)) : Math.max(20, ingMin),
      maxGrams: prep ? Math.min(25, Math.max(ingMax, baseGrams)) : Math.min(600, Math.max(ingMax, baseGrams)),
      planningIng: planIng
    };
  }

  throw apiError('CUSTOM_MEAL_INVALID', 'Each meal item must provide foodId, ingredientKey, or customRecipeId.', { status: 400 });
}

function pickSafeFoodAlternatives(resolvedItem, s, limit = 3) {
  const profile = s?.profile || {};
  const prefs = s?.preferences || { diet: 'balanced', region: 'egypt', budget: 'medium', meals: 4, excludedGroups: [] };
  const contraindicated = medicalContraindicatedKeys(profile);
  const wantProtein = Number(resolvedItem.values?.protein || 0) >= 12;
  const wantCarb = !wantProtein && Number(resolvedItem.values?.carbs || 0) >= 18;
  const candidates = Object.values(library.ingredients).filter(ing => {
    if (ing.key === resolvedItem.planningKey) return false;
    if (contraindicated.has(ing.key)) return false;
    if (!ingredientAllowed(ing, prefs, profile)) return false;
    if (wantProtein) return Number(ing.values?.protein || 0) >= 12;
    if (wantCarb) return Number(ing.values?.carbs || 0) >= 15;
    return true;
  });
  return candidates.slice(0, limit).map(ing => ({
    ingredientKey: ing.key,
    foodId: ing.food_id || ing.key,
    nameEn: ing.english || ing.label || ing.key,
    nameAr: ing.label || ing.english || ing.key
  }));
}

function evaluateItemClinicalSafety(item, s) {
  const profile = s?.profile || {};
  const diseases = new Set(Array.isArray(profile.diseases) ? profile.diseases : []);
  const rawExcluded = [
    ...(Array.isArray(s?.preferences?.excludedGroups) ? s.preferences.excludedGroups : []),
    ...(Array.isArray(profile.allergies) ? profile.allergies : [])
  ].map(x => String(x || '').trim().toLowerCase()).filter(Boolean);
  const excluded = new Set(rawExcluded);
  const excludedItemKeys = new Set([
    ...expandedKeys({ excludedGroups: rawExcluded, excludedKeys: s?.preferences?.excludedKeys || [] }),
    ...(Array.isArray(s?.preferences?.excludedKeys) ? s.preferences.excludedKeys : [])
  ]);
  const contraindicated = medicalContraindicatedKeys(profile);
  const keys = new Set([...(item.subIngredientKeys || []), ...(item.planningKey ? [item.planningKey] : [])]);
  const blob = item.searchBlob || '';
  const warnings = [];
  const add = (code, severity, reasonCode, message) => {
    warnings.push({
      itemId: item.id,
      itemNameEn: item.nameEn,
      itemNameAr: item.nameAr,
      code,
      severity,
      reasonCode,
      message,
      suggestedAlternatives: pickSafeFoodAlternatives(item, s, 3)
    });
  };

  // 1. Hard medical & allergy blocks (structured allergen tags prevent false positives on peanuts, soy, almond milk, gluten-free)
  const structuredTags = new Set([
    ...(Array.isArray(item.allergens) ? item.allergens : resolveStructuredAllergens({ id: item.id, slug: item.key, planningKey: item.planningKey, name_en: item.nameEn })),
    ...[...keys].flatMap(k => {
      const sub = library.ingredients[k];
      return sub ? resolveStructuredAllergens({ id: sub.food_id || k, slug: k, planningKey: k, name_en: sub.english || sub.source_name || k }) : [];
    })
  ]);
  const isPlantMilk = /almond.?milk|oat.?milk|soy.?milk|coconut.?milk|حليب\s*(?:لوز|شوفان|صويا|جوز)/i.test(blob);
  const isLactoseFree = /lactose.?free|خالي\s*من\s*اللاكتوز/i.test(blob);
  const isPlantMilkOrLactoseFree = isPlantMilk || isLactoseFree;
  const isGlutenFreeText = /gluten.?free|خالي\s*من\s*الجلوتين/i.test(blob);
  const isPeanutOrSoyNotFava = /peanut|soy|سوداني|صويا/i.test(blob) && !/\b(fava|foul|taameya|falafel|broad\s*bean)\b/i.test(blob);

  if ((diseases.has('favism') || excluded.has('fava')) && (keys.has('fava') || keys.has('falafel') || structuredTags.has('fava') || (!isPeanutOrSoyNotFava && ALLERGEN_REGEX.fava.test(blob)))) {
    add('CUSTOM_MEAL_FAVISM_BLOCKED', 'blocked', 'FAVISM_CONTRAINDICATED', `${item.nameEn} contains fava or broad beans and is strictly blocked for favism safety.`);
  }
  if ((diseases.has('celiac') || excluded.has('gluten')) && !isGlutenFreeText && ([...keys].some(k => ['bread', 'wholebread', 'toast', 'pasta', 'bulgur', 'couscous', 'oats', 'tabbouleh', 'fattoush'].includes(k)) || structuredTags.has('gluten') || ALLERGEN_REGEX.gluten.test(blob))) {
    add('CUSTOM_MEAL_CELIAC_BLOCKED', 'blocked', 'CELIAC_GLUTEN_CONTRAINDICATED', `${item.nameEn} contains wheat, gluten, or unverified oats and is blocked for celiac safety.`);
  }
  const isWholeGrainText = /whole.?wheat|wholemeal|brown.?bread|brown.?rice|قمح\s*كامل|عيش\s*أسمر|عيش\s*اسمر|\bسن\b/i.test(blob);
  const isDecafOrHerbalText = /decaf|herbal|mint|anise|chamomile|hibiscus|أعشاب|اعشاب|ينسون|نعناع|بابونج|كركديه|خالي\s*من\s*الكافيين/i.test(blob);
  const extraExclusionChecks = [
    ['peanuts', () => structuredTags.has('peanuts') || [...keys].some(k => k === 'peanuts' || k === 'peanutbutter') || /\b(peanut|peanuts|peanut.?butter|groundnut)\b|فول\s*سوداني|زبدة\s*سوداني/i.test(blob)],
    ['tree_nuts', () => structuredTags.has('tree_nuts') || [...keys].some(k => ['almonds', 'walnuts', 'cashews'].includes(k)) || /\b(almond|walnut|cashew|pistachio|hazelnut|pecan|macadamia)\b|لوز|عين\s*جمل|كاجو|فستق|بندق/i.test(blob)],
    ['shellfish', () => structuredTags.has('shellfish') || keys.has('shrimp') || /\b(shrimp|prawn|crab|lobster|calamari|squid|mussel|oyster|shellfish)\b|جمبري|كابوريا|سبيط|كاليماري/i.test(blob)],
    ['sesame', () => structuredTags.has('sesame') || keys.has('tahini') || keys.has('babaghanouj') || /\b(sesame|tahini|halawa|hummus|dukkah)\b|سمسم|طحينة|حلاوة/i.test(blob)],
    ['offal', () => keys.has('liver') || /\b(liver|kidney|organ|gizzard|spleen|offal)\b|كبدة|كلاوي|قوانص/i.test(blob)],
    ['red_meat', () => item.proteinGroup === 'meat' || [...keys].some(k => ['beef', 'lamb', 'shawarma_beef', 'liver'].includes(k)) || ALLERGEN_REGEX.meat.test(blob)],
    ['poultry', () => item.proteinGroup === 'chicken' || [...keys].some(k => ['chicken', 'chickenthigh', 'chickenboiled', 'turkey', 'shawarma_chicken'].includes(k)) || ALLERGEN_REGEX.chicken.test(blob)],
    ['oats', () => keys.has('oats') || /\b(oats?|oatmeal|porridge)\b|شوفان/i.test(blob)],
    ['white_flour', () => [...keys].some(k => ['bread', 'pasta'].includes(k)) || (!isWholeGrainText && /\b(white.?flour|refined.?flour|fino|white.?bread|baguette|croissant|pastry|bechamel|macaroni|spaghetti|pasta|baladi)\b|دقيق\s*أبيض|دقيق\s*ابيض|فينو|عيش\s*بلدي|مكرون[ةه]|بشاميل|معجنات/i.test(blob))],
    ['baladi_bread', () => keys.has('bread') || (!isWholeGrainText && /\bbaladi\b|عيش\s*بلدي|خبز\s*بلدي/i.test(blob))],
    ['bread', () => [...keys].some(k => ['bread', 'wholebread', 'toast'].includes(k)) || /\b(bread|pita|toast|fino|baladi|baguette)\b|عيش|خبز|توست|فينو/i.test(blob)],
    ['added_sugar', () => keys.has('honey') || /\b(sugar|honey|syrup|soda|cola|candy|pastry|halawa|jam|nutella)\b|سكر|عسل|شربات|مرب[ىي]|حلاو[ةه]|بيبسي|كولا/i.test(blob)],
    ['sugar', () => keys.has('honey') || /\b(sugar|honey|syrup|soda|cola|candy|pastry|halawa|jam|nutella)\b|سكر|عسل|شربات|مرب[ىي]|حلاو[ةه]|بيبسي|كولا/i.test(blob)],
    ['fried_foods', () => [...keys].some(k => ['falafel', 'friedegg'].includes(k)) || /\b(fried|deep.?fried|falafel|taameya|chips|fries|pane)\b|مقل[يية]|طعمي[ةه]|فلافل|بانيه\s*مقل|بطاطس\s*مقل/i.test(blob)],
    ['caffeine', () => !isDecafOrHerbalText && /\b(coffee|espresso|latte|cappuccino|nescafe|black.?tea|green.?tea|tea|cola|pepsi|energy.?drink|caffeine)\b|قهوة|شاي|نسكافيه|كابتشينو|لاتيه|اسبريسو|بيبسي|كولا|كافيين/i.test(blob)],
    ['spicy', () => /\b(spicy|chili|chilli|hot.?sauce|harissa|jalapeno)\b|حار|شطة|شطه|هريسة|فلفل\s*حار/i.test(blob)],
    ['butter', () => /\b(butter|ghee|samna)\b|زبد[ةه]|سمن[ةه]?/i.test(blob)],
    ['coconut', () => /\bcoconut\b|جوز\s*(?:ال)?هند/i.test(blob)],
    ['molokhia', () => /\bmolokhia\b|ملوخي[ةه]/i.test(blob)]
  ];
  for (const [grp, matcher] of extraExclusionChecks) {
    if (excluded.has(grp) && matcher()) {
      add('CUSTOM_MEAL_ALLERGY_BLOCKED', 'blocked', `EXCLUDED_${grp.toUpperCase()}`, `${item.nameEn} conflicts with your declared ${grp} allergy or exclusion.`);
    }
  }
  for (const grp of ['dairy', 'eggs', 'fish', 'nuts', 'legumes', 'soy', 'meat', 'chicken']) {
    if (!excluded.has(grp)) continue;
    // Cow's milk protein allergy still reacts to lactose-free dairy; only exempt plant milks (BE-P0-10/15)
    if (grp === 'dairy' && isPlantMilk) continue;
    const tagHit = structuredTags.has(grp) || (grp === 'fish' && structuredTags.has('shellfish')) || (grp === 'nuts' && (structuredTags.has('peanuts') || structuredTags.has('tree_nuts') || structuredTags.has('sesame')));
    const regexHit = (grp === 'meat' || grp === 'chicken')
      ? ALLERGEN_REGEX[grp].test(blob)
      : (grp === 'dairy' ? (!isPlantMilk && ALLERGEN_REGEX.dairy.test(blob)) : (!structuredTags.size && ALLERGEN_REGEX[grp].test(blob)));
    if (item.proteinGroup === grp || tagHit || regexHit) {
      add('CUSTOM_MEAL_ALLERGY_BLOCKED', 'blocked', `EXCLUDED_${grp.toUpperCase()}`, `${item.nameEn} conflicts with your declared ${grp} allergy or exclusion.`);
    }
  }
  if ([...keys].some(k => excludedItemKeys.has(k)) && !warnings.some(w => w.severity === 'blocked')) {
    add('CUSTOM_MEAL_ALLERGY_BLOCKED', 'blocked', 'EXCLUDED_INGREDIENT', `${item.nameEn} conflicts with your declared ingredient exclusions.`);
  }
  if (isPregnantStatus(profile.maternalStatus) && (keys.has('liver') || MATERNAL_BLOCKED_RE.test(blob))) {
    add('CUSTOM_MEAL_MATERNAL_BLOCKED', 'blocked', 'PREGNANCY_CONTRAINDICATED', `${item.nameEn} is contraindicated during pregnancy (high retinol liver, licorice/erk sous, unpasteurized/raw fish, or high-mercury seafood).`);
  }
  if ((diseases.has('hypertension') || diseases.has('kidney') || profile.maternalStatus === 'breastfeeding') && /\b(erk\s*sous|licorice)\b|عرق\s*سوس/i.test(blob)) {
    add('CUSTOM_MEAL_CLINICAL_BLOCKED', 'blocked', 'ERK_SOUS_CONTRAINDICATED', `${item.nameEn} contains licorice (Erk Sous), which is contraindicated in hypertension, kidney disease, pregnancy, and lactation.`);
  }
  if ((diseases.has('hypertension') || diseases.has('kidney')) && item.values.sodium == null) {
    add('UNVERIFIED_SODIUM', 'blocked', 'SODIUM_UNVERIFIED_FOR_CONDITION', `${item.nameEn} lacks verified sodium data and cannot be used for a hypertension or kidney plan.`);
  }

  // 2. Dose-dependent / advisory warnings (with safe alternatives)
  if (diseases.has('gout') && ([...keys].some(k => contraindicated.has(k)) || GOUT_PURINE_RE.test(blob))) {
    add('CUSTOM_MEAL_GOUT_WARNING', 'warning', 'GOUT_HIGH_PURINE', `${item.nameEn} is high in purines; limit frequency or swap with a lower-purine protein for gout management.`);
  }
  if (diseases.has('cholesterol') && ([...keys].some(k => ['lamb', 'liver', 'wholemilk', 'shawarma_beef', 'mozzarella', 'feta'].includes(k)) || (item.values.saturated != null && item.values.saturated >= 5) || /bechamel|بشاميل/i.test(blob))) {
    add('CUSTOM_MEAL_CHOLESTEROL_WARNING', 'warning', 'CHOLESTEROL_SATURATED_FAT', `${item.nameEn} is high in saturated fat; keep portions small or swap with a leaner option for cholesterol control.`);
  }
  if (diseases.has('ibs') && ([...keys].some(k => contraindicated.has(k)) || IBS_FODMAP_RE.test(blob))) {
    add('CUSTOM_MEAL_IBS_WARNING', 'warning', 'IBS_HIGH_FODMAP', `${item.nameEn} may contain high-FODMAP ingredients that can trigger IBS symptoms.`);
  }
  if (diseases.has('lactose_intolerance') && !excluded.has('dairy') && !isPlantMilkOrLactoseFree && (item.proteinGroup === 'dairy' || structuredTags.has('dairy') || ALLERGEN_REGEX.dairy.test(blob))) {
    add('CUSTOM_MEAL_LACTOSE_WARNING', 'warning', 'LACTOSE_DAIRY_ALERT', `${item.nameEn} contains dairy; use a lactose-free preparation or choose a non-dairy alternative.`);
  }
  if ((diseases.has('hypertension') || diseases.has('kidney')) && item.values.sodium != null && (item.values.sodium >= 500 || [...keys].some(k => contraindicated.has(k)))) {
    add('CUSTOM_MEAL_SODIUM_WARNING', 'warning', 'HIGH_SODIUM_DISH', `${item.nameEn} has elevated sodium (${item.values.sodium} mg/100g); keep portions modest to stay under your daily sodium limit.`);
  }
  const hasGlycemic = ['diabetes', 'diabetes_t1', 'diabetes_t2', 'insulin_resistance', 'pcos'].some(d => diseases.has(d));
  if (hasGlycemic && (keys.has('honey') || keys.has('dates') || (item.values.sugars != null && item.values.sugars >= 18) || GLYCEMIC_SPIKE_RE.test(blob))) {
    add('CUSTOM_MEAL_GLYCEMIC_WARNING', 'warning', 'HIGH_GLYCEMIC_LOAD', `${item.nameEn} has a high glycemic load; pair with fiber and lean protein or swap with a lower-glycemic carbohydrate.`);
  }
  const v6ClinicalChecks = [
    ['h_pylori_gastritis', 'CUSTOM_MEAL_GASTRITIS_WARNING', 'GASTRITIS_IRRITANT_CAUTION', 'may irritate gastric mucosa (acidic/spicy/fried); choose a gentler option.'],
    ['gerd', 'CUSTOM_MEAL_GERD_WARNING', 'GERD_REFLUX_CAUTION', 'may trigger acid reflux; keep portions moderate and avoid lying down soon after eating.'],
    ['kidney_stones', 'CUSTOM_MEAL_KIDNEY_STONES_WARNING', 'OXALATE_PURINE_STONE_CAUTION', 'is elevated in oxalates or stone-forming compounds; pair with calcium and steady hydration.'],
    ['gallbladder', 'CUSTOM_MEAL_GALLBLADDER_WARNING', 'GALLBLADDER_HIGH_FAT_CAUTION', 'is higher in fat or fried; prefer leaner preparation for biliary comfort.'],
    ['hyperthyroid', 'CUSTOM_MEAL_HYPERTHYROID_WARNING', 'HYPERTHYROID_IODINE_CAUTION', 'is high in marine iodine or stimulants; moderate intake under thyroid care.'],
    ['osteoporosis', 'CUSTOM_MEAL_OSTEOPOROSIS_WARNING', 'OSTEOPOROSIS_SODIUM_CAUTION', 'is high in sodium, which can increase calcium loss; balance with calcium-rich foods.']
  ];
  for (const [cond, warnCode, reasonCode, msgSuffix] of v6ClinicalChecks) {
    if (!diseases.has(cond)) continue;
    const hitCondKey = [...keys].some(k => contraindicated.has(k));
    const extraHit = (cond === 'gallbladder' && item.values.fat != null && item.values.fat >= 15)
      || (cond === 'osteoporosis' && item.values.sodium != null && item.values.sodium >= 500);
    if (hitCondKey || extraHit) {
      add(warnCode, 'warning', reasonCode, `${item.nameEn} ${msgSuffix}`);
    }
  }

  return warnings;
}

function solveComboMeal(combo, slot, targetEnergy, targetProtein, mealId, region = 'egypt') {
  const items = combo.resolvedItems;
  const grams = items.map(it => it.baseGrams);

  const calcTotals = arr => {
    let energy = 0, protein = 0, carbs = 0, fat = 0, fiber = 0, saturated = 0, sodium = 0;
    let hasFiber = true, hasSat = true, hasSodium = true;
    for (let i = 0; i < items.length; i++) {
      const f = arr[i] / 100;
      const v = items[i].values;
      energy += Number(v.energy || 0) * f;
      protein += Number(v.protein || 0) * f;
      carbs += Number(v.carbs || 0) * f;
      fat += Number(v.fat || 0) * f;
      if (v.fiber == null) hasFiber = false; else fiber += Number(v.fiber) * f;
      if (v.saturated == null) hasSat = false; else saturated += Number(v.saturated) * f;
      if (v.sodium == null) hasSodium = false; else sodium += Number(v.sodium) * f;
    }
    return {
      energy,
      protein,
      carbs,
      fat,
      fiber: hasFiber ? fiber : null,
      saturated: hasSat ? saturated : null,
      sodium: hasSodium ? sodium : null
    };
  };

  // Step 1: Uniform bounded energy scaling (clamped to realistic human portions)
  const baseTotals = calcTotals(grams);
  if (baseTotals.energy > 0 && targetEnergy > 0) {
    const ratio = targetEnergy / baseTotals.energy;
    for (let i = 0; i < items.length; i++) {
      grams[i] = Math.max(items[i].minGrams, Math.min(items[i].maxGrams, grams[i] * ratio));
    }
  }

  // Step 2: Protein-balancing pass when combo mixes protein-dense and carb/fat-dense items
  if (items.length >= 2) {
    const proteinIdxs = items.map((it, idx) => (Number(it.values.protein || 0) >= 12 ? idx : -1)).filter(i => i >= 0);
    const otherIdxs = items.map((_, idx) => (!proteinIdxs.includes(idx) ? idx : -1)).filter(i => i >= 0);
    if (proteinIdxs.length > 0 && otherIdxs.length > 0) {
      for (let iter = 0; iter < 6; iter++) {
        const cur = calcTotals(grams);
        if (cur.protein >= targetProtein * 0.95) break;
        for (const pi of proteinIdxs) {
          grams[pi] = Math.min(items[pi].maxGrams, grams[pi] * 1.12);
        }
        const afterBoost = calcTotals(grams);
        if (afterBoost.energy > targetEnergy * 1.05) {
          const excessKcal = afterBoost.energy - targetEnergy;
          const otherKcal = otherIdxs.reduce((sum, oi) => sum + Number(items[oi].values.energy || 0) * (grams[oi] / 100), 0);
          if (otherKcal > 0) {
            const trimFactor = Math.max(0.55, 1 - excessKcal / otherKcal);
            for (const oi of otherIdxs) {
              grams[oi] = Math.max(items[oi].minGrams, grams[oi] * trimFactor);
            }
          }
        }
      }
    }
  }

  const finalGrams = grams.map((val, idx) => snapDiscretePortionGrams(items[idx].planningKey || items[idx].key, val, items[idx].minGrams, items[idx].maxGrams));
  const totals = calcTotals(finalGrams);
  const ingredients = items.map((it, idx) => {
    const g = finalGrams[idx];
    const servingLabel = formatPracticalServingSummary(it.planningKey || it.key, g, { region }) || `${g} g`;
    const isSwappable = Boolean(it.planningKey && Object.hasOwn(library.ingredients, it.planningKey));
    return {
      key: it.planningKey || it.key,
      food_id: it.foodId,
      name: it.nameEn,
      name_ar: it.nameAr,
      state: it.state || 'cooked',
      grams: g,
      serving_label: servingLabel,
      swappable: isSwappable
    };
  });

  const displayName = combo.title || items.map(i => i.nameEn).join(' + ');
  const displayNameAr = combo.title || items.map(i => i.nameAr).join(' + ');

  return {
    id: mealId,
    slot,
    target_energy: Math.round(targetEnergy),
    source: 'user_custom_combo',
    autoFilled: false,
    fillReason: null,
    snapshot: {
      template_id: `custom_${slot}_${mealId.slice(0, 8)}`,
      name: displayName,
      name_ar: displayNameAr,
      slot,
      source: 'user_custom_combo',
      values: {
        energy: String(Math.round(totals.energy)),
        protein: String(r1(totals.protein) ?? 0),
        carbs: String(r1(totals.carbs) ?? 0),
        fat: String(r1(totals.fat) ?? 0),
        ...(totals.fiber != null ? { fiber: String(r1(totals.fiber)) } : {}),
        ...(totals.saturated != null ? { saturated: String(r1(totals.saturated)) } : {}),
        ...(totals.sodium != null ? { sodium: String(Math.round(totals.sodium)) } : {})
      },
      ingredients
    }
  };
}

const PRIMARY_PROTEIN_KEYS = new Set([
  'fava', 'falafel', 'chicken', 'chickenthigh', 'chickenboiled', 'shawarma_chicken',
  'beef', 'shawarma_beef', 'lamb', 'liver', 'fish', 'salmon', 'tuna', 'seabass',
  'egg', 'eggwhite', 'friedegg', 'cottage', 'greekyogurt', 'feta', 'halloumi',
  'mozzarella', 'lentils', 'whitebeans', 'chickpeas', 'soybeans', 'shrimp', 'turkey', 'tofu'
]);

const LUNCH_MAIN_PROTEIN_KEYS = new Set([
  'chicken', 'chickenthigh', 'chickenboiled', 'shawarma_chicken', 'fish', 'salmon', 'seabass',
  'beef', 'shawarma_beef', 'lamb', 'liver', 'tuna', 'lentils',
  'whitebeans', 'soybeans', 'shrimp', 'turkey', 'tofu'
]);

const PROTEIN_FAMILY_MAP = Object.freeze({
  chicken: 'poultry',
  chickenthigh: 'poultry',
  chickenboiled: 'poultry',
  shawarma_chicken: 'poultry',
  turkey: 'poultry',
  egg: 'eggs',
  eggwhite: 'eggs',
  friedegg: 'eggs',
  beef: 'red_meat',
  shawarma_beef: 'red_meat',
  lamb: 'red_meat',
  liver: 'red_meat',
  fish: 'seafood',
  salmon: 'seafood',
  tuna: 'seafood',
  seabass: 'seafood',
  shrimp: 'seafood',
  fava: 'legumes',
  falafel: 'legumes',
  lentils: 'legumes',
  whitebeans: 'legumes',
  chickpeas: 'legumes',
  soybeans: 'legumes',
  tofu: 'legumes',
  cottage: 'dairy',
  greekyogurt: 'dairy',
  feta: 'dairy',
  halloumi: 'dairy',
  mozzarella: 'dairy'
});

const SLOT_ROTATION_OFFSETS = Object.freeze({
  breakfast: 0,
  suhoor: 0,
  lunch: 3,
  iftar: 3,
  dinner: 7,
  snack: 11,
  ramadan_snack: 11
});

function extractPrimaryProteinKeys(items) {
  const keys = new Set();
  for (const item of items || []) {
    const k = item?.key || item?.planningKey;
    if (k && PRIMARY_PROTEIN_KEYS.has(k)) {
      keys.add(PROTEIN_FAMILY_MAP[k] || k);
    }
  }
  return keys;
}

function isLunchMainIngredientKey(k) {
  return Boolean(k && LUNCH_MAIN_PROTEIN_KEYS.has(k));
}

function buildAutoFillMealForSlot(slot, targetEnergy, targetProtein, prefs, profile, templates, dayIdx, mealId, ctx = {}) {
  const canonicalSlot = slot === 'suhoor' ? 'breakfast' : (slot === 'iftar' ? 'lunch' : (slot === 'ramadan_snack' ? 'snack' : slot));
  const pool = templates.filter(t => Array.isArray(t.meal_slots) ? t.meal_slots.includes(canonicalSlot) : t.slot === canonicalSlot);
  const fallbackPool = pool.length ? pool : templates;
  if (!fallbackPool.length) return null;

  const {
    usedTemplateIds = new Set(),
    usedPrimaryProteins = new Set(),
    prevDaySlotTemplateId = null
  } = ctx;

  const diseases = new Set(Array.isArray(profile?.diseases) ? profile.diseases : []);
  const fitOpts = {
    capProtein: diseases.has('kidney') || diseases.has('gout'),
    reduceCarbs: diseases.has('diabetes') || diseases.has('diabetes_t1') || diseases.has('diabetes_t2') || diseases.has('insulin_resistance') || diseases.has('pcos') || prefs?.diet === 'low_carb'
  };

  const offsetStart = (dayIdx + (SLOT_ROTATION_OFFSETS[slot] ?? 0)) % fallbackPool.length;
  const rotated = Array.from({ length: fallbackPool.length }, (_, i) => fallbackPool[(offsetStart + i) % fallbackPool.length]);
  const hasLunchMains = canonicalSlot === 'lunch' && rotated.some(t =>
    (t.items || t.ingredients || []).some(it => isLunchMainIngredientKey(it?.key || it?.planningKey))
  );

  const passes = [
    t => {
      if (usedTemplateIds.has(t.id) || (prevDaySlotTemplateId && t.id === prevDaySlotTemplateId)) return false;
      const protKeys = extractPrimaryProteinKeys(t.items || t.ingredients);
      if ([...protKeys].some(k => usedPrimaryProteins.has(k))) return false;
      if (hasLunchMains && !(t.items || t.ingredients || []).some(it => isLunchMainIngredientKey(it?.key || it?.planningKey))) return false;
      return true;
    },
    t => {
      if (usedTemplateIds.has(t.id)) return false;
      const protKeys = extractPrimaryProteinKeys(t.items || t.ingredients);
      return ![...protKeys].some(k => usedPrimaryProteins.has(k));
    },
    t => !usedTemplateIds.has(t.id),
    () => true
  ];

  const tried = new Set();
  for (const pred of passes) {
    for (const picked of rotated) {
      if (tried.has(picked.id) || !pred(picked)) continue;
      tried.add(picked.id);
      try {
        const snapshot = fitMeal(picked, targetEnergy, targetProtein, library, fitOpts);
        if (snapshot?.values) {
          return {
            id: mealId,
            slot,
            target_energy: Math.round(targetEnergy),
            source: 'curafit_autofill',
            autoFilled: true,
            fillReason: 'MISSING_SLOT_FILL',
            snapshot: { ...snapshot, slot, source: 'curafit_autofill' }
          };
        }
      } catch {}
    }
  }
  return null;
}

function buildProteinComplementMeal(proteinGapG, maxKcalBudget, s, mealId, { slot = 'snack', usedPrimaryProteins = new Set() } = {}) {
  const profile = s?.profile || {};
  const prefs = s?.preferences || { diet: 'balanced', region: 'egypt', budget: 'medium', excludedGroups: [] };
  const contraindicated = medicalContraindicatedKeys(profile);
  // Keep auto protein complements strictly snack-appropriate (never grilled chicken/fish/beef in a snack)
  const baseKeys = ['greekyogurt', 'cottage', 'egg', 'eggwhite', 'chickpeas', 'milk', 'yogurt'];
  const priorityKeys = [
    ...baseKeys.filter(k => !usedPrimaryProteins.has(k)),
    ...baseKeys.filter(k => usedPrimaryProteins.has(k))
  ];
  for (const k of priorityKeys) {
    const ing = library.ingredients[k];
    if (!ing) continue;
    if (contraindicated.has(k)) continue;
    if (!ingredientAllowed(ing, prefs, profile)) continue;
    const p100 = Number(ing.values?.protein || 0);
    const e100 = Number(ing.values?.energy || 0);
    if (p100 < 4 || e100 <= 0) continue;
    let g = roundPortionGrams((proteinGapG / p100) * 100, 30);
    const maxByKcal = maxKcalBudget > 50 ? roundPortionGrams((maxKcalBudget / e100) * 100, 30) : 200;
    g = Math.max(Number(ing.min_g ?? ing.min_grams ?? 60), Math.min(Number(ing.max_g ?? ing.max_grams ?? 220), maxByKcal, g));
    const f = g / 100;
    const servingLabel = formatPracticalServingSummary(k, g, { region: prefs.region || 'egypt' }) || `${g} g`;
    return {
      id: mealId,
      slot,
      target_energy: Math.round(e100 * f),
      source: 'curafit_autofill',
      autoFilled: true,
      fillReason: 'PROTEIN_GAP_COMPLEMENT',
      snapshot: {
        template_id: `autofill_protein_${k}`,
        name: `Protein Boost: ${ing.english || ing.label || k}`,
        name_ar: `إضافة بروتين: ${ing.label || k}`,
        slot,
        source: 'curafit_autofill',
        values: {
          energy: String(Math.round(e100 * f)),
          protein: String(r1(p100 * f) ?? 0),
          carbs: String(r1(Number(ing.values?.carbs || 0) * f) ?? 0),
          fat: String(r1(Number(ing.values?.fat || 0) * f) ?? 0),
          ...(ing.values?.fiber != null ? { fiber: String(r1(Number(ing.values.fiber) * f)) } : {}),
          ...(ing.values?.saturated != null ? { saturated: String(r1(Number(ing.values.saturated) * f)) } : {}),
          ...(ing.values?.sodium != null ? { sodium: String(Math.round(Number(ing.values.sodium) * f)) } : {})
        },
        ingredients: [{
          key: k,
          food_id: ing.food_id || k,
          name: ing.english || ing.label || k,
          name_ar: ing.label || k,
          state: ing.state || 'cooked',
          grams: g,
          serving_label: servingLabel
        }]
      }
    };
  }
  return null;
}

export function buildCustomHybridMealPlan(s, body = {}, { previewOnly = false, now = clockNow(), allowAutoOnly = false, recalculateTargets = false } = {}) {
  if (!s?.profile) {
    throw apiError('PROFILE_REQUIRED', 'Complete onboarding profile generation before using the custom meal plan builder.', { status: 400 });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw apiError('INVALID_REQUEST_BODY', 'Custom meal builder payload must be a JSON object.', { status: 400 });
  }
  const rawSlots = body.slots ?? {};
  if (!rawSlots || typeof rawSlots !== 'object' || Array.isArray(rawSlots)) {
    throw apiError('CUSTOM_MEAL_INVALID', 'Provide a slots object mapping meal slots to your preferred dishes.', { status: 400 });
  }
  const rawDrinks = body.dailyDrinks == null ? [] : body.dailyDrinks;
  if (!Array.isArray(rawDrinks) || rawDrinks.length > 8) {
    throw apiError('CUSTOM_MEAL_INVALID', 'dailyDrinks must be an array of 0 to 8 daily beverage selections.', { status: 400 });
  }

  const tz = s.profile.timezone || clockTimeZone() || 'Africa/Cairo';
  const today = localDate(now, tz);
  const startDate = body.startDate ? String(body.startDate).trim() : today;
  if (!validDate(startDate)) {
    throw apiError('INVALID_DATE', 'startDate must be a valid YYYY-MM-DD calendar date.', { status: 400 });
  }

  const autoFillGaps = body.autoFillGaps === true;
  const prefs = s.preferences || { diet: 'balanced', region: 'egypt', budget: 'medium', meals: 4, excludedGroups: [] };
  const isRamadan = isRamadanActiveOnDate(s.ramadanMode, startDate);
  const activeSlotDefs = isRamadan
    ? [
        { id: 'suhoor', slot: 'suhoor', share: 0.35 },
        { id: 'iftar', slot: 'iftar', share: 0.50 },
        { id: 'ramadan_snack', slot: 'ramadan_snack', share: 0.15 }
      ]
    : (daySlots(prefs.meals || 4, prefs.diet || 'balanced') || [
        { id: 'breakfast', slot: 'breakfast', share: 0.25 },
        { id: 'lunch', slot: 'lunch', share: 0.35 },
        { id: 'dinner', slot: 'dinner', share: 0.25 },
        { id: 'snack', slot: 'snack', share: 0.15 }
      ]);

  // Parse and validate every user-supplied slot combo & fixed-budget daily drink
  const userSlots = new Map();
  const clinicalWarnings = [];
  const seenWarningKey = new Set();
  const pushUniqueWarning = (w) => {
    const wk = `${w.itemId || w.slot || 'day'}:${w.code}:${w.reasonCode || ''}`;
    if (!seenWarningKey.has(wk)) {
      seenWarningKey.add(wk);
      clinicalWarnings.push(w);
    }
  };
  let totalUserCombos = 0;

  const resolvedDrinks = rawDrinks.map((dr, idx) => resolveDailyDrink(dr, s, idx));
  for (const rd of resolvedDrinks) {
    for (const w of rd.warnings) pushUniqueWarning(w);
  }

  const VALID_FREQS = new Set(['daily', 'frequent', 'occasional']);
  for (const [slotName, combos] of Object.entries(rawSlots)) {
    if (!VALID_SLOTS.has(slotName)) {
      throw apiError('CUSTOM_MEAL_INVALID', `Unsupported meal slot ${slotName}.`, { status: 400, params: { slot: slotName } });
    }
    if (!Array.isArray(combos) || combos.length > 7) {
      throw apiError('CUSTOM_MEAL_INVALID', `Slot ${slotName} must be an array of 0 to 7 meal choices.`, { status: 400, params: { slot: slotName } });
    }
    const parsedCombos = [];
    for (const combo of combos) {
      if (!combo || typeof combo !== 'object' || !Array.isArray(combo.items) || combo.items.length < 1 || combo.items.length > 8) {
        throw apiError('CUSTOM_MEAL_INVALID', `Each meal choice in ${slotName} must contain between 1 and 8 items.`, { status: 400, params: { slot: slotName } });
      }
      const frequency = combo.frequency && VALID_FREQS.has(String(combo.frequency)) ? String(combo.frequency) : null;
      const maxDaysPerWeek = combo.maxDaysPerWeek != null ? Math.max(1, Math.min(7, Math.round(Number(combo.maxDaysPerWeek)))) : null;
      const specificDays = Array.isArray(combo.specificDays)
        ? [...new Set(combo.specificDays.map(d => Number(d)).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))]
        : [];
      const resolvedItems = combo.items.map(it => resolveBuilderItem(it, s));
      for (const item of resolvedItems) {
        if (item.deletedRecipeFallback) {
          pushUniqueWarning({
            itemId: item.id,
            itemNameEn: item.nameEn,
            itemNameAr: item.nameAr,
            slot: slotName,
            code: 'ROUTINE_RECIPE_DELETED_FALLBACK',
            severity: 'warning',
            reasonCode: 'DELETED_CUSTOM_RECIPE',
            message: `${item.nameEn} was deleted from My Recipes; using its saved nutrition snapshot until you replace it.`,
            suggestedAlternatives: []
          });
        }
        for (const w of evaluateItemClinicalSafety(item, s)) {
          pushUniqueWarning({ ...w, slot: slotName });
        }
      }
      parsedCombos.push({
        title: combo.title ? String(combo.title).trim().slice(0, 100) : null,
        frequency,
        maxDaysPerWeek,
        specificDays,
        resolvedItems
      });
      totalUserCombos++;
    }
    if (parsedCombos.length > 0) userSlots.set(slotName, parsedCombos);
  }

  if (totalUserCombos === 0 && resolvedDrinks.length === 0 && !allowAutoOnly) {
    throw apiError('CUSTOM_MEAL_INVALID', 'Select at least one household dish or daily drink.', { status: 400 });
  }
  if (totalUserCombos === 0 && !autoFillGaps && !allowAutoOnly) {
    throw apiError('CUSTOM_MEAL_INVALID', 'Select at least one meal combo or enable autoFillGaps when configuring daily drinks alone.', { status: 400 });
  }

  // Resolve daily calorie & macro targets (recalculate fresh when profile/diet drifted or explicitly requested)
  const prevPlan = activePlan(s);
  const prevProf = prevPlan?.profile || null;
  const prevPrefs = prevPlan?.preferences || null;
  const profileOrDietDrifted = Boolean(
    recalculateTargets ||
    !prevPlan?.targets ||
    (prevProf && (
      prevProf.goal !== s.profile.goal ||
      Number(prevProf.weight) !== Number(s.profile.weight) ||
      Boolean(prevProf.seniorMode) !== Boolean(s.profile.seniorMode) ||
      (prevProf.maternalStatus || 'none') !== (s.profile.maternalStatus || 'none') ||
      JSON.stringify([...(prevProf.diseases || [])].sort()) !== JSON.stringify([...(s.profile.diseases || [])].sort())
    )) ||
    (prevPrefs && (prevPrefs.diet || 'balanced') !== (prefs.diet || 'balanced'))
  );
  const baseTargets = (!profileOrDietDrifted && prevPlan?.targets)
    ? structuredClone(prevPlan.targets)
    : applyDietMacroTargets(estimateNeeds(s.profile), prefs.diet || 'balanced', s.profile);
  if (s.nutritionAdjustment?.energy != null && Number.isFinite(Number(s.nutritionAdjustment.energy))) {
    baseTargets.energy = Number(s.nutritionAdjustment.energy);
  }
  const safeFloor = minSafeEnergyFloor(s.profile);
  const diseases = new Set(Array.isArray(s.profile.diseases) ? s.profile.diseases : []);
  const hasGlycemic = ['diabetes', 'diabetes_t1', 'diabetes_t2', 'insulin_resistance', 'pcos'].some(d => diseases.has(d));
  const isPregnant = isPregnantStatus(s.profile.maternalStatus);
  const effectiveWeight = resolveEffectiveWeightKg(s);
  const sodiumCeiling = diseases.has('kidney')
    ? CLINICAL_CONSTANTS.CKD_SODIUM_LIMIT_MG
    : (diseases.has('hypertension') || prefs.diet === 'dash' ? CLINICAL_CONSTANTS.HYPERTENSION_SODIUM_LIMIT_MG : null);
  const minSafeProteinG = Math.round(Math.max(45, effectiveWeight * 0.8));
  const maxClinicalProteinG = diseases.has('kidney')
    ? Math.round(effectiveWeight * CLINICAL_CONSTANTS.PROTEIN_CAP_KIDNEY * 1.15)
    : (diseases.has('gout') ? Math.round(effectiveWeight * CLINICAL_CONSTANTS.PROTEIN_CAP_GOUT * 1.15) : null);
  const carbCyclingAllowed = Boolean(
    prefs.carbCycling === true &&
    baseTargets.energy &&
    !isPregnant &&
    !hasGlycemic &&
    !['keto', 'low_carb'].includes(prefs.diet)
  );

  const contraindicated = medicalContraindicatedKeys(s.profile);
  const templates = autoFillGaps
    ? planningTemplates(library, prefs, true, s.profile).filter(t =>
        Array.isArray(t.items) && t.items.length > 0 && t.items.every(it => {
          const ing = library.ingredients[it.key];
          return ing && !contraindicated.has(it.key) && ingredientAllowed(ing, prefs, s.profile);
        })
      )
    : [];
  const workoutDays = new Set(Array.isArray(s.profile.workoutDays) ? s.profile.workoutDays : []);
  const dayCount = previewOnly ? 1 : 7;
  const days = [];
  const gaps = [];
  const dayWarnings = [];

  // Fixed-budget Daily Drinks reservation & clinical caffeine/liquid-calorie checks
  const drinksDailyEnergy = Math.round(resolvedDrinks.reduce((acc, d) => acc + Number(d.daily.energy || 0), 0));
  const drinksDailyProtein = r1(resolvedDrinks.reduce((acc, d) => acc + Number(d.daily.protein || 0), 0)) ?? 0;
  const drinksDailyCarbs = r1(resolvedDrinks.reduce((acc, d) => acc + Number(d.daily.carbs || 0), 0)) ?? 0;
  const drinksDailyFat = r1(resolvedDrinks.reduce((acc, d) => acc + Number(d.daily.fat || 0), 0)) ?? 0;
  const drinksDailyCaffeineMg = Math.round(resolvedDrinks.reduce((acc, d) => acc + Number(d.caffeineMg || 0), 0));
  const drinksTotalVolumeMl = Math.round(resolvedDrinks.reduce((acc, d) => acc + Number(d.totalVolumeMl || 0), 0));
  const baseEnergyNum = Number(baseTargets.energy || 2000);
  const liquidEnergyShare = baseEnergyNum > 0 ? drinksDailyEnergy / baseEnergyNum : 0;

  if (liquidEnergyShare > 0.25) {
    gaps.push({
      date: startDate,
      slot: 'drinks',
      type: 'DAILY_DRINKS_EXCESS_LIQUID_SHARE',
      severity: 'hard',
      deficitOrExcess: Math.round(drinksDailyEnergy - baseEnergyNum * 0.25),
      message: `Daily drinks reserve ${drinksDailyEnergy} kcal (${Math.round(liquidEnergyShare * 100)}% of your daily budget), above the 25% satiety ceiling; reduce sugar spoons or cup count.`
    });
  } else if (liquidEnergyShare > 0.15) {
    pushUniqueWarning({
      itemId: 'daily_drinks_budget',
      itemNameEn: 'Daily Drinks Budget',
      itemNameAr: 'ميزانية المشروبات اليومية',
      slot: 'drinks',
      code: 'DAILY_DRINKS_HIGH_LIQUID_SHARE',
      severity: 'warning',
      reasonCode: 'HIGH_LIQUID_CALORIE_SHARE',
      message: `Daily drinks use ${drinksDailyEnergy} kcal (${Math.round(liquidEnergyShare * 100)}% of your daily target); reducing sugar or using lighter milk preserves more solid food satiety.`,
      suggestedAlternatives: []
    });
  }
  if (isPregnant && drinksDailyCaffeineMg > 200) {
    pushUniqueWarning({
      itemId: 'daily_drinks_caffeine',
      itemNameEn: 'Daily Caffeine Intake',
      itemNameAr: 'الكافيين اليومي',
      slot: 'drinks',
      code: 'MATERNAL_CAFFEINE_LIMIT_EXCEEDED',
      severity: 'blocked',
      reasonCode: 'PREGNANCY_CAFFEINE_CAP',
      message: `Daily drinks provide ${drinksDailyCaffeineMg} mg caffeine, exceeding the 200 mg/day maternal safety limit during pregnancy.`,
      suggestedAlternatives: [{ ingredientKey: 'herbal_tea', foodId: 'herbal_tea', nameEn: 'Caffeine-Free Herbal Tea', nameAr: 'أعشاب دافئة بدون كافيين' }]
    });
  } else if (isPregnant && drinksDailyCaffeineMg > 150) {
    pushUniqueWarning({
      itemId: 'daily_drinks_caffeine',
      itemNameEn: 'Daily Caffeine Intake',
      itemNameAr: 'الكافيين اليومي',
      slot: 'drinks',
      code: 'MATERNAL_CAFFEINE_ADVISORY',
      severity: 'warning',
      reasonCode: 'PREGNANCY_CAFFEINE_NEAR_CAP',
      message: `Daily drinks provide ${drinksDailyCaffeineMg} mg caffeine, approaching the 200 mg/day maternal safety ceiling.`,
      suggestedAlternatives: []
    });
  } else if (!isPregnant && drinksDailyCaffeineMg > 400) {
    pushUniqueWarning({
      itemId: 'daily_drinks_caffeine',
      itemNameEn: 'Daily Caffeine Intake',
      itemNameAr: 'الكافيين اليومي',
      slot: 'drinks',
      code: 'HIGH_CAFFEINE_INTAKE',
      severity: 'warning',
      reasonCode: 'CAFFEINE_OVER_400MG',
      message: `Daily drinks provide ${drinksDailyCaffeineMg} mg caffeine; staying below 400 mg/day supports sleep quality and iron absorption.`,
      suggestedAlternatives: []
    });
  }

  // Pre-schedule every slot's combos across the week honoring frequency & specificDays
  const slotSchedules = new Map();
  for (const [slotKey, choices] of userSlots.entries()) {
    slotSchedules.set(slotKey, scheduleSlotCombosAcrossWeek(choices, startDate, dayCount, isPregnant));
  }

  let prevDayAutoTemplateBySlot = new Map();

  for (let dIdx = 0; dIdx < dayCount; dIdx++) {
    const date = addDays(startDate, dIdx);
    const dow = new Date(`${date}T12:00:00Z`).getUTCDay();
    const isWorkoutDay = workoutDays.has(dow);
    const dayTargets = structuredClone(baseTargets);
    if (carbCyclingAllowed) {
      const mult = isWorkoutDay ? CLINICAL_CONSTANTS.CARB_CYCLING_WORKOUT_MULTIPLIER : CLINICAL_CONSTANTS.CARB_CYCLING_REST_MULTIPLIER;
      dayTargets.energy = Math.max(safeFloor, Math.round((Number(baseTargets.energy) * mult) / 10) * 10);
    }

    const plannedDrinks = resolvedDrinks.map(rd => buildPlannedDrinkRecord(rd, date));
    const solidEnergyTarget = Math.max(Math.round(safeFloor * 0.72), Number(dayTargets.energy || 2000) - drinksDailyEnergy);
    const solidProteinTarget = Math.max(20, Number(dayTargets.protein || 120) - drinksDailyProtein);

    const totalShare = activeSlotDefs.reduce((sum, sd) => sum + Number(sd.share || STANDARD_SLOT_SHARES[sd.slot] || 0.25), 0) || 1;
    const meals = [];
    const slotRepeat = new Map();
    const usedTemplateIds = new Set();
    const usedPrimaryProteins = new Set();
    const todayAutoTemplateBySlot = new Map();
    const recordDayMealUsage = (meal) => {
      if (meal?.snapshot?.template_id) usedTemplateIds.add(meal.snapshot.template_id);
      for (const pk of extractPrimaryProteinKeys(meal?.snapshot?.ingredients)) usedPrimaryProteins.add(pk);
    };

    for (let sIdx = 0; sIdx < activeSlotDefs.length; sIdx++) {
      const slotDef = activeSlotDefs[sIdx];
      const slot = slotDef.slot;
      const repIdx = slotRepeat.get(slot) || 0;
      slotRepeat.set(slot, repIdx + 1);
      const share = Number(slotDef.share || STANDARD_SLOT_SHARES[slot] || 0.25) / totalShare;
      const slotKcal = solidEnergyTarget * share;
      const slotProt = solidProteinTarget * share;
      const scheduledChoices = slotSchedules.get(slot);
      const choices = userSlots.get(slot);
      const scheduled = scheduledChoices ? scheduledChoices[dIdx] : null;
      let chosen = null;
      if (repIdx === 0) {
        chosen = scheduled;
      } else if (choices && choices.length > 1) {
        const dowNum = new Date(`${date}T12:00:00Z`).getUTCDay();
        const eligibleAlt = choices.filter(c => {
          if (c === scheduled) return false;
          if (c.frequency === 'occasional') return false;
          if (Array.isArray(c.specificDays) && c.specificDays.length > 0 && !c.specificDays.includes(dowNum)) return false;
          if (isPregnant && (c.resolvedItems || []).some(it => it.planningKey === 'tuna' || it.key === 'tuna')) return false;
          return true;
        });
        if (eligibleAlt.length > 0) {
          chosen = eligibleAlt[(dIdx + repIdx) % eligibleAlt.length];
        }
      }
      const mealId = `cm_${dIdx}_${slotDef.id || slot}_${crypto.randomUUID().slice(0, 8)}`;

      if (chosen) {
        const comboMeal = solveComboMeal(chosen, slot, slotKcal, slotProt, mealId, prefs.region || 'egypt');
        meals.push(comboMeal);
        recordDayMealUsage(comboMeal);
      } else if (autoFillGaps) {
        const autoMeal = buildAutoFillMealForSlot(slot, slotKcal, slotProt, prefs, s.profile, templates, dIdx + repIdx, mealId, {
          usedTemplateIds,
          usedPrimaryProteins,
          prevDaySlotTemplateId: prevDayAutoTemplateBySlot.get(slot) || null
        });
        if (autoMeal) {
          meals.push(autoMeal);
          recordDayMealUsage(autoMeal);
          if (autoMeal.snapshot?.template_id) todayAutoTemplateBySlot.set(slot, autoMeal.snapshot.template_id);
        } else {
          gaps.push({ date, slot, type: 'MISSING_SLOT', severity: 'hard', message: `No compatible template available to auto-fill ${slot} on ${date}.` });
        }
      } else {
        gaps.push({ date, slot, type: 'MISSING_SLOT', severity: 'advisory', message: `No dishes selected for ${slot} on ${date}; enable autoFillGaps or add a meal choice.` });
      }
    }
    prevDayAutoTemplateBySlot = todayAutoTemplateBySlot;

    let summary = sumSnapshots([...meals.map(m => m.snapshot), ...plannedDrinks.map(pd => pd.snapshot)]);
    const currentProt = Number(summary?.values?.protein || 0);
    const currentKcal = Number(summary?.values?.energy || 0);
    const targetProt = Number(dayTargets.protein || 110);
    const targetKcal = Number(dayTargets.energy || 2000);

    // Smart Protein Complement when user's home dishes leave a meaningful protein gap
    if (autoFillGaps && currentProt < targetProt * 0.85) {
      const protShortfall = Math.max(15, targetProt - currentProt);
      const kcalHeadroom = Math.max(180, (targetKcal * 1.12) - currentKcal);
      const compSlot = isRamadanActiveOnDate(s?.ramadanMode, date) ? 'ramadan_snack' : 'snack';
      const comp = buildProteinComplementMeal(protShortfall, kcalHeadroom, s, `cm_${dIdx}_comp_${crypto.randomUUID().slice(0, 8)}`, {
        slot: compSlot,
        usedPrimaryProteins
      });
      if (comp) {
        meals.push(comp);
        recordDayMealUsage(comp);
        summary = sumSnapshots([...meals.map(m => m.snapshot), ...plannedDrinks.map(pd => pd.snapshot)]);
      }
    }

    const finalKcal = Number(summary?.values?.energy || 0);
    const finalProt = Number(summary?.values?.protein || 0);
    const finalSat = summary?.values?.saturated != null ? Number(summary.values.saturated) : null;
    const finalSodium = summary?.values?.sodium != null ? Number(summary.values.sodium) : null;

    if (finalKcal < safeFloor) {
      gaps.push({
        date,
        type: 'ENERGY_BELOW_SAFE_FLOOR',
        severity: 'hard',
        deficitOrExcess: Math.round(safeFloor - finalKcal),
        message: `Day ${date} provides ${Math.round(finalKcal)} kcal, below the safe minimum (${safeFloor} kcal). Enable autoFillGaps or add more meals.`
      });
    } else if (finalKcal > CLINICAL_CONSTANTS.MAX_ENERGY_CEILING) {
      gaps.push({
        date,
        type: 'ENERGY_OUT_OF_BOUNDS',
        severity: 'hard',
        deficitOrExcess: Math.round(finalKcal - CLINICAL_CONSTANTS.MAX_ENERGY_CEILING),
        message: `Day ${date} exceeds the maximum daily energy ceiling (${CLINICAL_CONSTANTS.MAX_ENERGY_CEILING} kcal).`
      });
    }

    if (finalProt < minSafeProteinG) {
      gaps.push({
        date,
        type: 'PROTEIN_BELOW_TARGET',
        severity: 'hard',
        deficitOrExcess: Math.round(minSafeProteinG - finalProt),
        message: `Day ${date} provides ${Math.round(finalProt)} g protein, below the safe baseline (${minSafeProteinG} g). Enable autoFillGaps or add a protein dish.`
      });
    } else if (finalProt < targetProt * 0.85) {
      gaps.push({
        date,
        type: 'PROTEIN_BELOW_TARGET',
        severity: 'advisory',
        deficitOrExcess: Math.round(targetProt - finalProt),
        message: `Day ${date} is ${Math.round(targetProt - finalProt)} g below your ideal protein target (${Math.round(targetProt)} g).`
      });
    }

    if (sodiumCeiling != null) {
      if (finalSodium == null) {
        gaps.push({
          date,
          type: 'UNVERIFIED_SODIUM',
          severity: 'hard',
          message: `Day ${date} contains items without verified sodium values required for hypertension or kidney plans.`
        });
      } else if (finalSodium > sodiumCeiling) {
        gaps.push({
          date,
          type: 'SODIUM_LIMIT_EXCEEDED',
          severity: 'hard',
          deficitOrExcess: Math.round(finalSodium - sodiumCeiling),
          message: `Day ${date} sodium (${Math.round(finalSodium)} mg) exceeds your clinical ceiling (${sodiumCeiling} mg).`
        });
      }
    }

    if (maxClinicalProteinG != null && finalProt > maxClinicalProteinG) {
      gaps.push({
        date,
        type: 'PROTEIN_EXCEEDS_CLINICAL_CEILING',
        severity: 'hard',
        deficitOrExcess: Math.round(finalProt - maxClinicalProteinG),
        message: `Day ${date} provides ${Math.round(finalProt)} g protein, exceeding your clinical ceiling (${maxClinicalProteinG} g) for ${diseases.has('kidney') ? 'kidney' : 'gout'} safety.`
      });
    }
    const finalCarbs = summary?.values?.carbs != null ? Number(summary.values.carbs) : null;
    if (isPregnant && finalCarbs != null && finalCarbs + 0.5 < CLINICAL_CONSTANTS.PREGNANCY_MIN_CARBS_G) {
      gaps.push({
        date,
        type: 'MATERNAL_MIN_CARBS_UNMET',
        severity: 'hard',
        deficitOrExcess: Math.round(CLINICAL_CONSTANTS.PREGNANCY_MIN_CARBS_G - finalCarbs),
        message: `Day ${date} provides ${Math.round(finalCarbs)} g carbs, below the ${CLINICAL_CONSTANTS.PREGNANCY_MIN_CARBS_G} g minimum required during pregnancy.`
      });
    }
    if (isPregnant) {
      const dailyTunaG = meals.flatMap(m => m.snapshot?.ingredients || []).filter(i => i.key === 'tuna').reduce((acc, i) => acc + Number(i.grams || 0), 0);
      if (dailyTunaG > CLINICAL_CONSTANTS.PREGNANCY_TUNA_MAX_DAILY_G) {
        gaps.push({
          date,
          type: 'PREGNANCY_TUNA_CAP_EXCEEDED',
          severity: 'hard',
          deficitOrExcess: Math.round(dailyTunaG - CLINICAL_CONSTANTS.PREGNANCY_TUNA_MAX_DAILY_G),
          message: `Day ${date} tuna portion (${Math.round(dailyTunaG)} g) exceeds the pregnancy daily mercury safety cap (${CLINICAL_CONSTANTS.PREGNANCY_TUNA_MAX_DAILY_G} g).`
        });
      }
    }
    if (['keto', 'low_carb'].includes(prefs.diet) && finalCarbs != null) {
      const carbMax = prefs.diet === 'keto' ? 50 : 130;
      if (finalCarbs > carbMax) {
        gaps.push({
          date,
          type: 'CARB_LIMIT_EXCEEDED',
          severity: 'hard',
          deficitOrExcess: Math.round(finalCarbs - carbMax),
          message: `Day ${date} provides ${Math.round(finalCarbs)} g carbs, exceeding your ${prefs.diet} daily limit (${carbMax} g).`
        });
      }
    }

    if (diseases.has('cholesterol') && finalSat != null && finalKcal > 0 && (finalSat * 9) / finalKcal > CLINICAL_CONSTANTS.CHOLESTEROL_MAX_SAT_FAT_SHARE) {
      dayWarnings.push({ date, messages: ['Saturated fat exceeds 8% of daily calories; consider lighter dairy or lean protein swaps.'] });
    }

    days.push({
      date,
      is_workout_day: isWorkoutDay,
      userModified: false,
      targets: dayTargets,
      meals: meals.map(m => ({
        ...m,
        userModified: false,
        snapshot: m.snapshot ? { ...m.snapshot, user_modified: false } : m.snapshot
      })),
      ...(plannedDrinks.length ? { plannedDrinks } : {}),
      summary
    });
  }
  if (isPregnant) {
    let weeklyTunaMeals = 0;
    for (const d of days) {
      for (const m of d.meals || []) {
        if ((m.snapshot?.ingredients || []).some(i => i.key === 'tuna')) weeklyTunaMeals++;
      }
    }
    if (weeklyTunaMeals > CLINICAL_CONSTANTS.PREGNANCY_TUNA_MAX_WEEKLY_SERVINGS) {
      gaps.push({
        date: startDate,
        type: 'PREGNANCY_TUNA_CAP_EXCEEDED',
        severity: 'hard',
        deficitOrExcess: weeklyTunaMeals - CLINICAL_CONSTANTS.PREGNANCY_TUNA_MAX_WEEKLY_SERVINGS,
        message: `Weekly tuna servings (${weeklyTunaMeals}) exceed the pregnancy mercury safety cap (${CLINICAL_CONSTANTS.PREGNANCY_TUNA_MAX_WEEKLY_SERVINGS} servings/week).`
      });
    }
  }

  const hasBlockedClinical = clinicalWarnings.some(w => w.severity === 'blocked');
  const hasHardGaps = gaps.some(g => g.severity === 'hard');
  const avgEnergy = Math.round(days.reduce((s0, d) => s0 + Number(d.summary?.values?.energy || 0), 0) / Math.max(1, days.length));
  const avgProtein = Math.round((days.reduce((s0, d) => s0 + Number(d.summary?.values?.protein || 0), 0) / Math.max(1, days.length)) * 10) / 10;
  const allMealNames = days.flatMap(d => (d.meals || []).map(m => m.snapshot?.name || m.id));
  const uniqueDishRatio = allMealNames.length ? (new Set(allMealNames).size / Math.min(allMealNames.length, 14)) : 0;
  const diversityScore = Math.max(15, Math.min(100, Math.round(uniqueDishRatio * 100)));
  const autoFixHints = [];
  if (!autoFillGaps && gaps.some(g => g.type === 'MISSING_SLOT' || g.type === 'PROTEIN_BELOW_TARGET' || g.type === 'ENERGY_BELOW_SAFE_FLOOR')) {
    autoFixHints.push('ENABLE_AUTOFILL_GAPS');
  }
  if (gaps.some(g => g.type === 'DAILY_DRINKS_EXCESS_LIQUID_SHARE') || clinicalWarnings.some(w => w.code === 'DAILY_DRINKS_HIGH_LIQUID_SHARE')) {
    autoFixHints.push('REDUCE_LIQUID_CALORIES');
  }
  if (hasBlockedClinical) autoFixHints.push('REPLACE_BLOCKED_ITEM');
  if (gaps.some(g => g.type === 'PREGNANCY_TUNA_CAP_EXCEEDED')) autoFixHints.push('CAP_TUNA_FREQUENCY');

  return {
    previewOnly: Boolean(previewOnly),
    autoFillGaps,
    canCommit: !hasBlockedClinical && !hasHardGaps,
    hasBlockedClinical,
    hasHardGaps,
    startDate,
    endDate: days.at(-1)?.date || startDate,
    targets: baseTargets,
    dailyTotalsSummary: {
      targetEnergy: Math.round(Number(baseTargets.energy || 2000)),
      targetProtein: Math.round(Number(baseTargets.protein || 120)),
      averagePlannedEnergy: avgEnergy,
      averagePlannedProtein: avgProtein
    },
    drinksSummary: {
      count: resolvedDrinks.length,
      reservedEnergy: drinksDailyEnergy,
      reservedProtein: drinksDailyProtein,
      reservedCarbs: drinksDailyCarbs,
      reservedFat: drinksDailyFat,
      totalCaffeineMg: drinksDailyCaffeineMg,
      totalVolumeMl: drinksTotalVolumeMl,
      liquidEnergySharePct: Math.round(liquidEnergyShare * 100)
    },
    diversityScore,
    autoFixHints,
    ...(body.includeStaples === true ? { quickStaples: getQuickRoutineStaples(s) } : {}),
    clinicalWarnings,
    gaps,
    warnings: dayWarnings,
    days,
    _resolvedDrinksConfigs: resolvedDrinks.map(rd => rd.rawConfig)
  };
}

function serializeSlotsForPersistence(rawSlots, s) {
  const out = {};
  for (const [slotName, combos] of Object.entries(rawSlots || {})) {
    if (!VALID_SLOTS.has(slotName) || !Array.isArray(combos) || combos.length === 0) continue;
    out[slotName] = combos.map(combo => ({
      ...(combo.title ? { title: String(combo.title).trim().slice(0, 100) } : {}),
      ...(combo.frequency ? { frequency: String(combo.frequency) } : {}),
      ...(combo.maxDaysPerWeek != null ? { maxDaysPerWeek: Math.max(1, Math.min(7, Math.round(Number(combo.maxDaysPerWeek)))) } : {}),
      ...(Array.isArray(combo.specificDays) && combo.specificDays.length ? { specificDays: combo.specificDays } : {}),
      items: (combo.items || []).map(it => {
        const cleanItem = {
          ...(it.foodId ? { foodId: String(it.foodId).trim() } : {}),
          ...(it.ingredientKey ? { ingredientKey: String(it.ingredientKey).trim() } : {}),
          ...(it.customRecipeId ? { customRecipeId: String(it.customRecipeId).trim() } : {}),
          ...(it.preferredGrams != null ? { preferredGrams: Number(it.preferredGrams) } : {})
        };
        if (it.customRecipeId) {
          const rec = (s?.customRecipes || []).find(r => r.id === String(it.customRecipeId).trim());
          if (rec) {
            const perServingG = Math.max(50, Math.round(Number(rec.totalGrams || 250) / Math.max(1, Number(rec.servings || 1))));
            const scale100 = 100 / perServingG;
            const ps = rec.perServing || {};
            cleanItem.fallbackSnapshot = {
              nameEn: rec.name,
              nameAr: rec.name,
              baseGrams: perServingG,
              subIngredientKeys: (rec.ingredients || []).map(i => i.key || i.ingredientKey || i.foodId).filter(Boolean),
              values: {
                energy: r1(Number(ps.energy || 0) * scale100) ?? 0,
                protein: r1(Number(ps.protein || 0) * scale100) ?? 0,
                carbs: r1(Number(ps.carbs || 0) * scale100) ?? 0,
                fat: r1(Number(ps.fat || 0) * scale100) ?? 0,
                fiber: ps.fiber == null ? null : r1(Number(ps.fiber) * scale100),
                saturated: ps.saturated == null ? null : r1(Number(ps.saturated) * scale100),
                sodium: ps.sodium == null ? null : Math.round(Number(ps.sodium) * scale100),
                sugars: ps.sugars == null ? null : r1(Number(ps.sugars) * scale100)
              }
            };
          } else if (it.fallbackSnapshot) {
            cleanItem.fallbackSnapshot = it.fallbackSnapshot;
          }
        }
        return cleanItem;
      })
    }));
  }
  return out;
}

export function isProForRoutine(s) {
  if (typeof s?._resolvedProTier === 'boolean') return s._resolvedProTier;
  const tier = String(s?.entitlements?.tier || '').toLowerCase();
  return tier === 'pro' || tier === 'premium';
}

/**
 * Builds an active routine request payload for the user's persisted `routineMealProfile`,
 * applying Zero-Data-Loss Free-tier limits (1 routine meal + up to 3 daily drinks) on Pro downgrade.
 */
export function buildRoutinePayloadForState(s, { isRamadan = null, isPro = isProForRoutine(s), startDate = null } = {}) {
  const rp = s?.routineMealProfile;
  if (!rp || rp.enabled !== true) return null;
  const effectiveRamadan = isRamadan != null ? Boolean(isRamadan) : isRamadanActiveOnDate(s?.ramadanMode, startDate);
  const sourceSlots = effectiveRamadan ? (rp.ramadanSlots || {}) : (rp.standardSlots || {});
  const rawDrinks = Array.isArray(rp.dailyDrinks) ? rp.dailyDrinks : [];
  let effectiveSlots = structuredClone(sourceSlots);
  let effectiveDrinks = structuredClone(rawDrinks);
  let frozenForDowngrade = false;
  if (!isPro) {
    // Zero-Data-Loss downgrade: keep first routine meal combo + first 3 daily drinks active; preserve full draft untouched.
    const limited = {};
    let kept = 0;
    for (const [slotName, arr] of Object.entries(effectiveSlots)) {
      if (!Array.isArray(arr) || !arr.length) continue;
      if (kept < 1) {
        limited[slotName] = [arr[0]];
        kept++;
        if (arr.length > 1) frozenForDowngrade = true;
      } else {
        frozenForDowngrade = true;
      }
    }
    effectiveSlots = limited;
    if (effectiveDrinks.length > 3) {
      effectiveDrinks = effectiveDrinks.slice(0, 3);
      frozenForDowngrade = true;
    }
  }
  const hasAnySlots = Object.values(effectiveSlots).some(a => Array.isArray(a) && a.length > 0);
  if (!hasAnySlots && effectiveDrinks.length === 0) return null;
  return {
    slots: effectiveSlots,
    dailyDrinks: effectiveDrinks,
    autoFillGaps: rp.autoFillGaps !== false,
    ...(startDate ? { startDate } : {}),
    _frozenForDowngrade: frozenForDowngrade
  };
}

/**
 * Evaluates whether the user's persisted `routineMealProfile` remains compatible under
 * proposed clinical/diet/ramadan changes without mutating account state.
 */
export function evaluateRoutineCompatibility(s, { profile = s?.profile, preferences = s?.preferences, ramadanMode = s?.ramadanMode, now = clockNow() } = {}) {
  const rp = s?.routineMealProfile;
  if (!rp) return { hasRoutine: false, enabled: false, compatible: true, conflicts: [], warningsCount: 0 };
  const isRamadan = Boolean(ramadanMode?.enabled);
  const testState = { ...s, profile, preferences, ramadanMode };
  const payload = buildRoutinePayloadForState(testState, { isRamadan, isPro: isProForRoutine(testState) });
  if (!payload) {
    return {
      hasRoutine: true,
      enabled: Boolean(rp.enabled),
      compatible: true,
      modeHasConfiguredMeals: false,
      conflicts: [],
      warningsCount: 0
    };
  }
  try {
    const res = buildCustomHybridMealPlan(testState, payload, { previewOnly: false, now, recalculateTargets: true });
    const blocked = (res.clinicalWarnings || []).filter(w => w.severity === 'blocked').map(w => ({
      code: w.code,
      slot: w.slot || null,
      itemNameEn: w.itemNameEn,
      itemNameAr: w.itemNameAr,
      message: w.message
    }));
    const hardGaps = (res.gaps || []).filter(g => g.severity === 'hard').map(g => ({
      code: g.type,
      slot: g.slot || null,
      message: g.message
    }));
    const conflicts = [...blocked, ...hardGaps];
    return {
      hasRoutine: true,
      enabled: Boolean(rp.enabled),
      compatible: conflicts.length === 0,
      modeHasConfiguredMeals: true,
      frozenForDowngrade: Boolean(payload._frozenForDowngrade),
      conflicts,
      warningsCount: (res.clinicalWarnings || []).filter(w => w.severity === 'warning').length
    };
  } catch (err) {
    return {
      hasRoutine: true,
      enabled: Boolean(rp.enabled),
      compatible: false,
      modeHasConfiguredMeals: true,
      conflicts: [{ code: err?.code || 'ROUTINE_INCOMPATIBLE', message: err?.message || 'Saved routine conflicts with updated settings.' }],
      warningsCount: 0
    };
  }
}

export { getQuickRoutineStaples };

function mergeTodayPreservingLoggedSlotsForDisable(prevToday, newToday, todayEntries = []) {
  if (!prevToday || !newToday) return newToday;
  const loggedMealIds = new Set(todayEntries.filter(e => e.mealId).map(e => String(e.mealId)));
  const prevMeals = Array.isArray(prevToday.meals) ? prevToday.meals : [];
  for (const entry of todayEntries) {
    if (entry?.source === 'planned' && !entry.mealId && entry.slot) {
      const matched = prevMeals.find(m => m.slot === entry.slot && !loggedMealIds.has(String(m.id)));
      if (matched) loggedMealIds.add(String(matched.id));
    }
  }
  const loggedBySlot = new Map();
  for (const pm of prevMeals) {
    if (!loggedMealIds.has(String(pm.id))) continue;
    const arr = loggedBySlot.get(pm.slot) || [];
    arr.push(pm);
    loggedBySlot.set(pm.slot, arr);
  }
  const mergedMeals = [];
  for (const nm of (newToday.meals || [])) {
    const queue = loggedBySlot.get(nm.slot);
    if (queue && queue.length) {
      mergedMeals.push(structuredClone(queue.shift()));
    } else {
      mergedMeals.push(nm);
    }
  }
  for (const rem of loggedBySlot.values()) {
    for (const pm of rem) mergedMeals.push(structuredClone(pm));
  }
  const summary = sumSnapshots(mergedMeals.map(m => m.snapshot));
  return { ...newToday, meals: mergedMeals, summary };
}

export function applyCommitCustomMealPlan(s, p = {}, now = clockNow()) {
  if (p?.disableRoutine === true) {
    if (s.routineMealProfile) {
      s.routineMealProfile = { ...s.routineMealProfile, enabled: false, pausedConflicts: [], updatedAt: isoNow() };
    }
    if (!s?.profile || s.onboarding?.serviceTrack === 'workouts_only') {
      return activePlan(s);
    }
    const tz = s.profile.timezone || clockTimeZone() || 'Africa/Cairo';
    const today = localDate(now, tz);
    const prev = activePlan(s);
    const baseProf = s.profile?.birthDate ? effectiveProfileWithLiveAge(s.profile, today) : s.profile;
    const measurements = Array.isArray(s?.bodyMeasurements) ? s.bodyMeasurements : [];
    const recentBf = [...measurements].filter(m => m && m.bodyFatPct != null && Number.isFinite(Number(m.bodyFatPct)) && m.date && m.date <= today).sort((a, b) => String(a.date).localeCompare(String(b.date))).at(-1);
    const liveProf = {
      ...baseProf,
      weight: resolveEffectiveWeightKg(s),
      ...(recentBf ? { bodyFatPct: Number(recentBf.bodyFatPct), bodyFatPctRecordedAt: recentBf.date, referenceDate: today } : {})
    };
    s.profile = { ...s.profile, ...(baseProf?.seniorMode != null ? { seniorMode: baseProf.seniorMode, age: baseProf.age } : {}) };
    const prefs = s.preferences || {};
    let next = null;
    if (isRamadanActiveOnDate(s.ramadanMode, today)) {
      try {
        const ramRes = buildCustomHybridMealPlan(
          { ...s, profile: liveProf },
          { slots: {}, dailyDrinks: [], autoFillGaps: true, startDate: today },
          { previewOnly: false, now, allowAutoOnly: true, recalculateTargets: true }
        );
        if (ramRes.canCommit) {
          next = {
            id: `plan-${crypto.randomUUID()}`,
            start_date: ramRes.days[0]?.date || today,
            end_date: ramRes.days.at(-1)?.date || ramRes.endDate,
            source: 'ramadan_schedule',
            autoFillGaps: true,
            profile: structuredClone(liveProf),
            preferences: structuredClone(prefs),
            targets: structuredClone(ramRes.targets),
            days: ramRes.days,
            warnings: ramRes.warnings,
            clinicalWarnings: ramRes.clinicalWarnings,
            engine_version: ENGINE_VERSION,
            data_version: library.data_version
          };
        }
      } catch {}
    }
    if (!next) {
      next = makeWeek(liveProf, prefs, library, today, crypto.randomUUID(), null);
      next.end_date ||= next.days?.at(-1)?.date || today;
    }
    const todayEntries = (s.foodEntries || []).filter(e => e.date === today);
    if (prev && next.days?.[0]?.date === today) {
      const prevToday = (prev.days || []).find(d => d.date === today);
      if (p?.preserveToday === true && prevToday) {
        next.days[0] = structuredClone(prevToday);
      } else if (todayEntries.length > 0 && prevToday) {
        next.days[0] = mergeTodayPreservingLoggedSlotsForDisable(prevToday, next.days[0], todayEntries);
      }
    }
    next.parent_id = prev?.id || null;
    next.created_at = isoNow();
    next.changeReason = 'Custom meal routine disabled; CuraFit expert plan restored';
    s.plans ||= [];
    if (prev?.id) migratePlanGroceryChecks(s, prev.id, next.id, next.created_at);
    s.plans.push(next);
    s.active_plan_id = next.id;
    s.nutritionAdjustment = null;
    s.lastCalibrationMetadata = buildCalibrationMetadata({
      calibrationReasons: ['CUSTOM_MEAL_ROUTINE_DISABLED'],
      adjustedCalories: next.targets?.energy,
      previousCalories: prev?.targets?.energy ?? null,
      adjustedMacros: next.targets,
      injuries: s.onboarding?.serviceTrack === 'nutrition_only' ? [] : (s.onboarding?.workoutPrefs?.injuries || s.profile?.injuries || []),
      seniorMode: Boolean(s.profile?.seniorMode),
      maternalStatus: s.profile?.maternalStatus || 'none',
      dietType: s.preferences?.diet || 'balanced',
      diseases: s.profile?.diseases || [],
      excludedGroups: s.preferences?.excludedGroups || []
    });
    s.history ||= [];
    s.history.push({
      at: isoNow(),
      kind: 'custom_meal_routine_disabled',
      previousId: prev?.id || null,
      nextId: next.id
    });
    for (const a of s.adaptations || []) {
      if (a.status === 'pending' && ['calories', 'maintenance'].includes(a.kind)) {
        a.status = 'superseded';
        a.supersededAt = isoNow();
      }
    }
    return next;
  }
  const result = buildCustomHybridMealPlan(s, p, { previewOnly: false, now });
  if (result.hasBlockedClinical) {
    const blocked = result.clinicalWarnings.filter(w => w.severity === 'blocked');
    throw apiError(
      'CUSTOM_MEAL_CLINICAL_BLOCKED',
      'One or more chosen foods conflict with your declared medical conditions or allergies and must be replaced before saving.',
      {
        status: 422,
        params: { count: blocked.length },
        details: { clinicalWarnings: blocked }
      }
    );
  }
  if (result.hasHardGaps) {
    const hardGaps = result.gaps.filter(g => g.severity === 'hard');
    throw apiError(
      'CUSTOM_MEAL_PLAN_INFEASIBLE',
      'Your selected dishes do not meet minimum safe calorie, protein, or sodium limits. Enable autoFillGaps or add balanced dishes.',
      {
        status: 422,
        params: { count: hardGaps.length },
        details: { gaps: hardGaps }
      }
    );
  }

  const prev = activePlan(s);
  const tz = s.profile.timezone || clockTimeZone() || 'Africa/Cairo';
  const today = localDate(now, tz);
  const days = structuredClone(result.days);
  const todayEntries = (s.foodEntries || []).filter(e => e.date === today);
  if (prev && days[0]?.date === today) {
    const prevToday = (prev.days || []).find(d => d.date === today);
    if (p?.preserveToday === true && prevToday) {
      days[0] = structuredClone(prevToday);
    } else if (p?.preserveToday !== false && todayEntries.length > 0 && prevToday) {
      days[0] = mergeTodayPreservingLoggedSlotsForDisable(prevToday, days[0], todayEntries);
    }
  }

  // Persist durable routineMealProfile separating standardSlots and ramadanSlots
  const isRamadan = isRamadanActiveOnDate(s.ramadanMode, result.startDate);
  const persistedSlots = serializeSlotsForPersistence(p?.slots || {}, s);
  const prevRoutine = s.routineMealProfile || { version: 1, standardSlots: {}, ramadanSlots: {}, dailyDrinks: [] };
  s.routineMealProfile = {
    version: 1,
    enabled: p?.saveRoutine !== false,
    autoFillGaps: result.autoFillGaps,
    standardSlots: isRamadan ? (prevRoutine.standardSlots || {}) : persistedSlots,
    ramadanSlots: isRamadan ? persistedSlots : (prevRoutine.ramadanSlots || {}),
    dailyDrinks: Array.isArray(result._resolvedDrinksConfigs) ? result._resolvedDrinksConfigs : [],
    pausedConflicts: [],
    updatedAt: isoNow()
  };

  const next = {
    id: `plan-${crypto.randomUUID()}`,
    parent_id: prev?.id || null,
    start_date: days[0]?.date || result.startDate,
    end_date: days.at(-1)?.date || result.endDate,
    source: 'user_hybrid_builder',
    autoFillGaps: result.autoFillGaps,
    profile: structuredClone(s.profile),
    preferences: structuredClone(s.preferences || {}),
    targets: structuredClone(result.targets),
    days,
    warnings: result.warnings,
    clinicalWarnings: result.clinicalWarnings,
    changeReason: 'Custom household hybrid meal plan created',
    engine_version: ENGINE_VERSION,
    data_version: library.data_version,
    created_at: isoNow()
  };

  s.plans ||= [];
  if (prev?.id) migratePlanGroceryChecks(s, prev.id, next.id, next.created_at);
  s.plans.push(next);
  s.active_plan_id = next.id;
  s.nutritionAdjustment = null;
  s.lastCalibrationMetadata = buildCalibrationMetadata({
    calibrationReasons: ['CUSTOM_MEAL_PLAN_COMMITTED'],
    adjustedCalories: next.targets?.energy,
    previousCalories: prev?.targets?.energy ?? null,
    adjustedMacros: next.targets,
    injuries: s.onboarding?.serviceTrack === 'nutrition_only' ? [] : (s.onboarding?.workoutPrefs?.injuries || s.profile?.injuries || []),
    seniorMode: Boolean(s.profile?.seniorMode),
    maternalStatus: s.profile?.maternalStatus || 'none',
    dietType: s.preferences?.diet || 'balanced',
    diseases: s.profile?.diseases || [],
    excludedGroups: s.preferences?.excludedGroups || []
  });
  s.history ||= [];
  s.history.push({
    at: isoNow(),
    kind: 'custom_meal_plan_committed',
    previousId: prev?.id || null,
    nextId: next.id,
    autoFillGaps: result.autoFillGaps
  });
  for (const a of s.adaptations || []) {
    if (a.status === 'pending' && ['calories', 'maintenance'].includes(a.kind)) {
      a.status = 'superseded';
      a.supersededAt = isoNow();
    }
  }
  return next;
}

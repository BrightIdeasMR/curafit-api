// Routine Meal Helpers: Daily Drinks Reservation Engine, Natural Unit Snapping,
// Weekly Frequency/Weekday Scheduler & Clinically-Filtered Quick Staples (BRI-101)
import { number, integer, isPregnantStatus } from '../coaching-shared.mjs';
import { apiError } from '../coaching-error.mjs';
import { medicalContraindicatedKeys } from '../diet-patterns.mjs';
import { ingredientAllowed, addDays } from '../planner-core.mjs';
import { library } from './food.mjs';
import { getFoodCatalogItem } from './food-catalog.mjs';

const r1 = v => (v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 10) / 10);

export const DAILY_DRINK_PRESETS = Object.freeze({
  tea_with_milk: {
    drinkKey: 'tea_with_milk',
    nameEn: 'Tea with Milk',
    nameAr: 'شاي بلبن',
    defaultVolumeMl: 250,
    defaultMilkType: 'whole',
    milkShare: 0.3,
    basePer100Ml: { energy: 1, protein: 0, carbs: 0.2, fat: 0, saturated: 0, sodium: 3, sugars: 0 },
    caffeineMgPerCup: 45,
    hydrationFactor: 0.8,
    zeroCalWhenPlain: false
  },
  black_tea: {
    drinkKey: 'black_tea',
    nameEn: 'Plain Black Tea',
    nameAr: 'شاي سادة',
    defaultVolumeMl: 250,
    defaultMilkType: 'none',
    milkShare: 0,
    basePer100Ml: { energy: 1, protein: 0, carbs: 0.2, fat: 0, saturated: 0, sodium: 3, sugars: 0 },
    caffeineMgPerCup: 45,
    hydrationFactor: 0.8,
    zeroCalWhenPlain: true
  },
  coffee_black: {
    drinkKey: 'coffee_black',
    nameEn: 'Black / Turkish Coffee',
    nameAr: 'قهوة سادة',
    defaultVolumeMl: 180,
    defaultMilkType: 'none',
    milkShare: 0,
    basePer100Ml: { energy: 1, protein: 0.1, carbs: 0, fat: 0, saturated: 0, sodium: 2, sugars: 0 },
    caffeineMgPerCup: 95,
    hydrationFactor: 0.8,
    zeroCalWhenPlain: true
  },
  coffee_with_milk: {
    drinkKey: 'coffee_with_milk',
    nameEn: 'Coffee with Milk / Latte',
    nameAr: 'قهوة بحليب / لاتيه',
    defaultVolumeMl: 250,
    defaultMilkType: 'whole',
    milkShare: 0.6,
    basePer100Ml: { energy: 1, protein: 0.1, carbs: 0, fat: 0, saturated: 0, sodium: 2, sugars: 0 },
    caffeineMgPerCup: 85,
    hydrationFactor: 0.8,
    zeroCalWhenPlain: false
  },
  nescafe_3in1: {
    drinkKey: 'nescafe_3in1',
    nameEn: 'Instant Coffee Mix (3-in-1)',
    nameAr: 'نسكافيه 3 في 1',
    defaultVolumeMl: 220,
    defaultMilkType: 'none',
    milkShare: 0,
    basePer100Ml: { energy: 38.6, protein: 0.6, carbs: 6.0, fat: 1.2, saturated: 0.9, sodium: 25, sugars: 4.1 },
    caffeineMgPerCup: 65,
    hydrationFactor: 0.8,
    hasBuiltInDairy: true,
    zeroCalWhenPlain: false
  },
  herbal_tea: {
    drinkKey: 'herbal_tea',
    nameEn: 'Herbal Tea (Mint / Anise / Chamomile)',
    nameAr: 'مشروب أعشاب (ينسون / نعناع / بابونج)',
    defaultVolumeMl: 250,
    defaultMilkType: 'none',
    milkShare: 0,
    basePer100Ml: { energy: 0, protein: 0, carbs: 0, fat: 0, saturated: 0, sodium: 1, sugars: 0 },
    caffeineMgPerCup: 0,
    hydrationFactor: 1.0,
    zeroCalWhenPlain: true
  },
  milk_glass: {
    drinkKey: 'milk_glass',
    nameEn: 'Glass of Milk / Laban',
    nameAr: 'كوب لبن / رايب',
    defaultVolumeMl: 250,
    defaultMilkType: 'whole',
    milkShare: 1.0,
    basePer100Ml: { energy: 0, protein: 0, carbs: 0, fat: 0, saturated: 0, sodium: 0, sugars: 0 },
    caffeineMgPerCup: 0,
    hydrationFactor: 1.0,
    zeroCalWhenPlain: false
  },
  fresh_juice: {
    drinkKey: 'fresh_juice',
    nameEn: 'Fresh Fruit Juice',
    nameAr: 'عصير طبيعي طازج',
    defaultVolumeMl: 250,
    defaultMilkType: 'none',
    milkShare: 0,
    basePer100Ml: { energy: 45, protein: 0.7, carbs: 10.4, fat: 0.2, saturated: 0, sodium: 2, sugars: 8.4 },
    caffeineMgPerCup: 0,
    hydrationFactor: 0.8,
    zeroCalWhenPlain: false
  },
  soda: {
    drinkKey: 'soda',
    nameEn: 'Regular Soda / Soft Drink',
    nameAr: 'مشروب غازي',
    defaultVolumeMl: 330,
    defaultMilkType: 'none',
    milkShare: 0,
    basePer100Ml: { energy: 42, protein: 0, carbs: 10.6, fat: 0, saturated: 0, sodium: 10, sugars: 10.6 },
    caffeineMgPerCup: 35,
    hydrationFactor: 0.0,
    zeroCalWhenPlain: false
  }
});

const MILK_PER_100ML = Object.freeze({
  none: { energy: 0, protein: 0, carbs: 0, fat: 0, saturated: 0, sodium: 0, sugars: 0, isDairy: false, key: null },
  skim: { energy: 35, protein: 3.4, carbs: 5.0, fat: 0.2, saturated: 0.1, sodium: 42, sugars: 5.0, isDairy: true, key: 'milk' },
  whole: { energy: 61, protein: 3.2, carbs: 4.8, fat: 3.3, saturated: 1.9, sodium: 43, sugars: 4.8, isDairy: true, key: 'wholemilk' },
  plant: { energy: 25, protein: 0.8, carbs: 2.5, fat: 1.2, saturated: 0.1, sodium: 45, sugars: 1.2, isDairy: false, key: null }
});

const VALID_MILK_TYPES = new Set(Object.keys(MILK_PER_100ML));
const VALID_TIMINGS = new Set(['anytime', 'morning', 'afternoon', 'evening', 'eating_window']);

/**
 * Resolves a single fixed-budget daily drink specification into exact nutrition, caffeine,
 * hydration factor, grocery ingredients, and clinical safety warnings.
 */
export function resolveDailyDrink(rawDrink, s, index = 0) {
  if (!rawDrink || typeof rawDrink !== 'object' || Array.isArray(rawDrink)) {
    throw apiError('CUSTOM_MEAL_INVALID', 'Each daily drink must be a JSON object.', { status: 400 });
  }
  const cupsPerDay = integer(rawDrink.cupsPerDay ?? 1, 1, 8, 'cupsPerDay');
  const sugarSpoons = number(rawDrink.sugarSpoons ?? 0, 0, 4, 'sugarSpoons');
  const timing = rawDrink.timing && VALID_TIMINGS.has(String(rawDrink.timing)) ? String(rawDrink.timing) : 'anytime';
  const preset = rawDrink.drinkKey && Object.hasOwn(DAILY_DRINK_PRESETS, String(rawDrink.drinkKey).trim())
    ? DAILY_DRINK_PRESETS[String(rawDrink.drinkKey).trim()]
    : null;
  const catItem = !preset && rawDrink.foodId ? getFoodCatalogItem(String(rawDrink.foodId).trim()) : null;
  if (!preset && !catItem) {
    throw apiError('CUSTOM_MEAL_INVALID', 'Each daily drink must provide a valid drinkKey or catalog foodId.', { status: 400 });
  }

  const volumeMlPerCup = integer(rawDrink.volumeMlPerCup ?? preset?.defaultVolumeMl ?? 250, 50, 600, 'volumeMlPerCup');
  const rawMilk = rawDrink.milkType != null ? String(rawDrink.milkType).trim().toLowerCase() : (preset?.defaultMilkType ?? 'none');
  const requestedMilk = (preset?.drinkKey === 'milk_glass' && rawMilk === 'none') ? 'skim' : rawMilk;
  if (!VALID_MILK_TYPES.has(requestedMilk)) {
    throw apiError('CUSTOM_MEAL_INVALID', 'milkType must be one of none, skim, whole, or plant.', { status: 400 });
  }
  const milkSpec = MILK_PER_100ML[requestedMilk];
  const milkMlPerCup = preset
    ? (requestedMilk === 'none' ? 0 : Math.round(volumeMlPerCup * (preset.milkShare || 0.3)))
    : (requestedMilk === 'none' ? 0 : Math.round(volumeMlPerCup * 0.25));
  const baseMlPerCup = Math.max(0, volumeMlPerCup - milkMlPerCup);

  const baseVals = preset ? preset.basePer100Ml : (catItem.values || {});
  const sugarGramsPerCup = sugarSpoons * 5;
  const sugarKcalPerCup = sugarGramsPerCup * 4;

  const perCup = {
    energy: (Number(baseVals.energy || 0) * baseMlPerCup / 100) + (milkSpec.energy * milkMlPerCup / 100) + sugarKcalPerCup,
    protein: (Number(baseVals.protein || 0) * baseMlPerCup / 100) + (milkSpec.protein * milkMlPerCup / 100),
    carbs: (Number(baseVals.carbs || 0) * baseMlPerCup / 100) + (milkSpec.carbs * milkMlPerCup / 100) + sugarGramsPerCup,
    fat: (Number(baseVals.fat || 0) * baseMlPerCup / 100) + (milkSpec.fat * milkMlPerCup / 100),
    saturated: (Number(baseVals.saturated || 0) * baseMlPerCup / 100) + (milkSpec.saturated * milkMlPerCup / 100),
    sodium: (Number(baseVals.sodium || 0) * baseMlPerCup / 100) + (milkSpec.sodium * milkMlPerCup / 100),
    sugars: (Number(baseVals.sugars || 0) * baseMlPerCup / 100) + (milkSpec.sugars * milkMlPerCup / 100) + sugarGramsPerCup
  };

  const daily = Object.fromEntries(Object.entries(perCup).map(([k, v]) => [k, v * cupsPerDay]));
  const caffeinePerCup = preset
    ? preset.caffeineMgPerCup
    : (/coffee|espresso|latte|nescafe|قهوة|نسكافيه|لاتيه/i.test(`${catItem?.name_en || ''} ${catItem?.name_ar || ''}`) ? 85 : (/tea|شاي/i.test(`${catItem?.name_en || ''} ${catItem?.name_ar || ''}`) ? 45 : 0));
  const totalCaffeineMg = Math.round(caffeinePerCup * cupsPerDay);
  const hydrationFactor = preset
    ? preset.hydrationFactor
    : (/soda|cola|energy|بيبسي|كولا|غاز/i.test(`${catItem?.name_en || ''} ${catItem?.name_ar || ''}`) ? 0.0 : (/herbal|mint|anise|milk|ينسون|نعناع|لبن/i.test(`${catItem?.name_en || ''} ${catItem?.name_ar || ''}`) ? 1.0 : 0.8));

  const nameEn = rawDrink.title ? String(rawDrink.title).trim().slice(0, 80) : (preset?.nameEn || catItem?.name_en || catItem?.name || 'Daily Drink');
  const nameAr = rawDrink.title ? String(rawDrink.title).trim().slice(0, 80) : (preset?.nameAr || catItem?.name_ar || catItem?.name || 'مشروب يومي');
  const drinkId = (typeof rawDrink.id === 'string' && rawDrink.id.trim()) ? rawDrink.id.trim().slice(0, 64) : `drink_${preset?.drinkKey || catItem?.id || index}`;

  const ingredients = [];
  if (milkMlPerCup > 0 && milkSpec.key && library.ingredients[milkSpec.key]) {
    const mlIng = library.ingredients[milkSpec.key];
    ingredients.push({
      key: mlIng.key,
      food_id: mlIng.food_id || mlIng.key,
      name: mlIng.english || mlIng.label || 'Milk',
      name_ar: mlIng.label || 'لبن',
      state: 'ready_to_eat',
      grams: Math.round(milkMlPerCup * cupsPerDay),
      serving_label: `${Math.round(milkMlPerCup * cupsPerDay)} ml`
    });
  } else if (catItem) {
    ingredients.push({
      key: catItem.planningKey || catItem.id,
      food_id: catItem.id,
      name: catItem.name_en || catItem.name || nameEn,
      name_ar: catItem.name_ar || catItem.name || nameAr,
      state: 'ready_to_eat',
      grams: Math.round(volumeMlPerCup * cupsPerDay),
      serving_label: `${cupsPerDay} x ${volumeMlPerCup} ml`
    });
  }

  // Clinical safety warnings for this drink
  const profile = s?.profile || {};
  const diseases = new Set(Array.isArray(profile.diseases) ? profile.diseases : []);
  const rawExcluded = [
    ...(Array.isArray(s?.preferences?.excludedGroups) ? s.preferences.excludedGroups : []),
    ...(Array.isArray(profile.allergies) ? profile.allergies : [])
  ].map(x => String(x || '').trim().toLowerCase());
  const excluded = new Set(rawExcluded);
  const containsDairy = Boolean(milkSpec.isDairy || preset?.hasBuiltInDairy);
  const warnings = [];
  if ((excluded.has('dairy') || excluded.has('milk')) && containsDairy) {
    warnings.push({
      itemId: drinkId,
      itemNameEn: nameEn,
      itemNameAr: nameAr,
      slot: 'drinks',
      code: 'CUSTOM_MEAL_ALLERGY_BLOCKED',
      severity: 'blocked',
      reasonCode: 'EXCLUDED_DAIRY',
      message: `${nameEn} contains dairy milk which conflicts with your declared dairy exclusion; switch to plant milk or plain.`,
      suggestedAlternatives: [{ ingredientKey: 'plant_milk', foodId: 'plant_milk', nameEn: 'Plant Milk / Plain', nameAr: 'حليب نباتي أو سادة' }]
    });
  } else if (diseases.has('lactose_intolerance') && containsDairy) {
    warnings.push({
      itemId: drinkId,
      itemNameEn: nameEn,
      itemNameAr: nameAr,
      slot: 'drinks',
      code: 'CUSTOM_MEAL_LACTOSE_WARNING',
      severity: 'warning',
      reasonCode: 'LACTOSE_DAIRY_ALERT',
      message: `${nameEn} contains dairy; switch to lactose-free or plant milk for digestive comfort.`,
      suggestedAlternatives: []
    });
  }
  if (excluded.has('caffeine') && totalCaffeineMg > 0) {
    warnings.push({
      itemId: drinkId,
      itemNameEn: nameEn,
      itemNameAr: nameAr,
      slot: 'drinks',
      code: 'CUSTOM_MEAL_ALLERGY_BLOCKED',
      severity: 'blocked',
      reasonCode: 'EXCLUDED_CAFFEINE',
      message: `${nameEn} contains caffeine (${totalCaffeineMg} mg/day), which conflicts with your caffeine exclusion; switch to herbal tea.`,
      suggestedAlternatives: [{ ingredientKey: 'herbal_tea', foodId: 'herbal_tea', nameEn: 'Herbal Tea (Caffeine-Free)', nameAr: 'مشروب أعشاب خالي من الكافيين' }]
    });
  }
  if ((excluded.has('added_sugar') || excluded.has('sugar')) && (sugarSpoons > 0 || preset?.drinkKey === 'soda' || preset?.drinkKey === 'nescafe_3in1')) {
    warnings.push({
      itemId: drinkId,
      itemNameEn: nameEn,
      itemNameAr: nameAr,
      slot: 'drinks',
      code: 'CUSTOM_MEAL_ALLERGY_BLOCKED',
      severity: 'blocked',
      reasonCode: 'EXCLUDED_ADDED_SUGAR',
      message: `${nameEn} includes added sugar, which conflicts with your added-sugar exclusion; remove sugar spoons or choose an unsweetened drink.`,
      suggestedAlternatives: [{ ingredientKey: 'herbal_tea', foodId: 'herbal_tea', nameEn: 'Unsweetened Herbal Tea', nameAr: 'مشروب أعشاب بدون سكر' }]
    });
  }
  if ((excluded.has('citrus') || excluded.has('orange')) && preset?.drinkKey === 'fresh_juice') {
    warnings.push({
      itemId: drinkId,
      itemNameEn: nameEn,
      itemNameAr: nameAr,
      slot: 'drinks',
      code: 'CUSTOM_MEAL_ALLERGY_BLOCKED',
      severity: 'warning',
      reasonCode: 'EXCLUDED_CITRUS',
      message: `${nameEn} may include citrus or orange; confirm a safe fruit base or choose herbal tea instead.`,
      suggestedAlternatives: []
    });
  }
  const hasGlycemic = ['diabetes', 'diabetes_t1', 'diabetes_t2', 'insulin_resistance', 'pcos'].some(d => diseases.has(d));
  if (hasGlycemic && (perCup.sugars >= 8 || sugarSpoons > 0 || preset?.drinkKey === 'soda' || preset?.drinkKey === 'fresh_juice')) {
    warnings.push({
      itemId: drinkId,
      itemNameEn: nameEn,
      itemNameAr: nameAr,
      slot: 'drinks',
      code: 'CUSTOM_DRINK_GLYCEMIC_WARNING',
      severity: 'warning',
      reasonCode: 'HIGH_GLYCEMIC_DRINK',
      message: `${nameEn} adds quick liquid sugars (${Math.round(daily.sugars)} g/day); reduce sugar spoons or choose an unsweetened drink for steadier glucose.`,
      suggestedAlternatives: []
    });
  }
  if (preset?.drinkKey === 'soda' || hydrationFactor === 0) {
    warnings.push({
      itemId: drinkId,
      itemNameEn: nameEn,
      itemNameAr: nameAr,
      slot: 'drinks',
      code: 'DRINK_SODA_ZERO_HYDRATION',
      severity: 'warning',
      reasonCode: 'SODA_NOT_COUNTED_AS_HYDRATION',
      message: `${nameEn} counts toward your daily calories but does not count toward your daily hydration goal.`,
      suggestedAlternatives: []
    });
  }
  if ((diseases.has('h_pylori_gastritis') || diseases.has('gerd')) && (totalCaffeineMg > 0 || preset?.drinkKey === 'fresh_juice' || preset?.drinkKey === 'soda')) {
    warnings.push({
      itemId: drinkId,
      itemNameEn: nameEn,
      itemNameAr: nameAr,
      slot: 'drinks',
      code: 'CUSTOM_DRINK_REFLUX_WARNING',
      severity: 'warning',
      reasonCode: 'GASTRIC_REFLUX_DRINK_CAUTION',
      message: `${nameEn} may trigger acid reflux or gastric irritation; opt for soothing caffeine-free herbal infusions.`,
      suggestedAlternatives: [{ ingredientKey: 'herbal_tea', foodId: 'herbal_tea', nameEn: 'Unsweetened Herbal Tea', nameAr: 'مشروب أعشاب هادئ' }]
    });
  }
  if (diseases.has('kidney_stones') && (preset?.drinkKey === 'black_tea' || preset?.drinkKey === 'soda')) {
    warnings.push({
      itemId: drinkId,
      itemNameEn: nameEn,
      itemNameAr: nameAr,
      slot: 'drinks',
      code: 'CUSTOM_DRINK_KIDNEY_STONES_WARNING',
      severity: 'warning',
      reasonCode: 'OXALATE_STONE_DRINK_CAUTION',
      message: `${nameEn} may increase oxalate or stone risk; pair with plain water and avoid sugary sodas.`,
      suggestedAlternatives: []
    });
  }
  if (diseases.has('gallbladder') && containsDairy && requestedMilk === 'whole') {
    warnings.push({
      itemId: drinkId,
      itemNameEn: nameEn,
      itemNameAr: nameAr,
      slot: 'drinks',
      code: 'CUSTOM_DRINK_GALLBLADDER_WARNING',
      severity: 'warning',
      reasonCode: 'GALLBLADDER_DAIRY_FAT_CAUTION',
      message: `${nameEn} with whole milk is higher in fat; switch to skim or plant milk for biliary comfort.`,
      suggestedAlternatives: [{ ingredientKey: 'plant_milk', foodId: 'plant_milk', nameEn: 'Skim or Plant Milk', nameAr: 'حليب خالي الدسم أو نباتي' }]
    });
  }
  if (diseases.has('osteoporosis') && totalCaffeineMg >= 200) {
    warnings.push({
      itemId: drinkId,
      itemNameEn: nameEn,
      itemNameAr: nameAr,
      slot: 'drinks',
      code: 'CUSTOM_DRINK_OSTEOPOROSIS_WARNING',
      severity: 'warning',
      reasonCode: 'CAFFEINE_CALCIUM_CAUTION',
      message: `${nameEn} adds ${totalCaffeineMg} mg caffeine; keep caffeine modest and pair with calcium-rich meals.`,
      suggestedAlternatives: []
    });
  }

  return {
    id: drinkId,
    drinkKey: preset?.drinkKey || null,
    foodId: catItem?.id || null,
    nameEn,
    nameAr,
    cupsPerDay,
    volumeMlPerCup,
    totalVolumeMl: volumeMlPerCup * cupsPerDay,
    milkType: requestedMilk,
    sugarSpoons,
    timing,
    caffeineMg: totalCaffeineMg,
    hydrationFactor,
    eatingWindowOnly: daily.energy > 5,
    daily,
    perCup,
    ingredients,
    warnings,
    rawConfig: {
      id: drinkId,
      ...(preset ? { drinkKey: preset.drinkKey } : { foodId: catItem.id }),
      ...(rawDrink.title ? { title: nameEn } : {}),
      cupsPerDay,
      volumeMlPerCup,
      milkType: requestedMilk,
      sugarSpoons,
      timing
    }
  };
}

/**
 * Builds a canonical planned drink record for a plan day (kept separate from `day.meals`).
 */
export function buildPlannedDrinkRecord(resolvedDrink, date) {
  const d = resolvedDrink.daily;
  return {
    id: `pd_${date}_${resolvedDrink.id}`,
    drinkId: resolvedDrink.id,
    drinkKey: resolvedDrink.drinkKey,
    foodId: resolvedDrink.foodId,
    slot: 'drinks',
    title: resolvedDrink.nameEn,
    titleAr: resolvedDrink.nameAr,
    cupsPerDay: resolvedDrink.cupsPerDay,
    volumeMlPerCup: resolvedDrink.volumeMlPerCup,
    totalVolumeMl: resolvedDrink.totalVolumeMl,
    milkType: resolvedDrink.milkType,
    sugarSpoons: resolvedDrink.sugarSpoons,
    timing: resolvedDrink.timing,
    caffeineMg: resolvedDrink.caffeineMg,
    hydrationFactor: resolvedDrink.hydrationFactor,
    eatingWindowOnly: resolvedDrink.eatingWindowOnly,
    fixedBudget: true,
    snapshot: {
      template_id: `daily_drink_${resolvedDrink.id}`,
      name: resolvedDrink.nameEn,
      name_ar: resolvedDrink.nameAr,
      slot: 'drinks',
      source: 'user_daily_drink',
      values: {
        energy: String(Math.round(d.energy)),
        protein: String(r1(d.protein) ?? 0),
        carbs: String(r1(d.carbs) ?? 0),
        fat: String(r1(d.fat) ?? 0),
        saturated: String(r1(d.saturated) ?? 0),
        sodium: String(Math.round(d.sodium)),
        sugars: String(r1(d.sugars) ?? 0)
      },
      ingredients: resolvedDrink.ingredients
    }
  };
}

/**
 * Snaps discrete household ingredients to natural serving multiples (whole eggs, quarter/half
 * baladi loaves, whole toast slices, half tuna cans) so generated portions look natural.
 */
export function snapDiscretePortionGrams(key, rawGrams, minBound = 10, maxBound = 600) {
  const n = Number(rawGrams);
  const k = String(key || '').toLowerCase();
  const snapStep = (step, minStepVal) => {
    const snapped = Math.max(minStepVal, Math.round(n / step) * step);
    return Math.round(Math.max(minBound, Math.min(maxBound, snapped)));
  };
  if (k === 'egg' || k === 'friedegg') return snapStep(50, 50);
  if (k === 'eggwhite') return snapStep(33, 33);
  if (k === 'bread' || k === 'wholebread') {
    const quarters = Math.max(1, Math.round(n / 22.5));
    return Math.round(Math.max(minBound, Math.min(maxBound, quarters * 22.5)));
  }
  if (k === 'toast') return snapStep(30, 30);
  if (k === 'yogurt') return snapStep(105, 105);
  if (k === 'tuna') return snapStep(65, 65);
  if (minBound < 10 || n <= 15) return Math.max(Math.min(5, minBound), Math.round(n));
  return Math.max(10, Math.round(n / 5) * 5);
}

/**
 * Resolves frequency/maxDaysPerWeek/specificDays for a combo and schedules choices across
 * the week without back-to-back repeats when multiple choices exist, honoring tuna safety caps.
 */
export function scheduleSlotCombosAcrossWeek(choices, startDate, dayCount, isPregnant = false) {
  if (!Array.isArray(choices) || choices.length === 0) {
    return Array.from({ length: dayCount }, () => null);
  }
  const hasTuna = combo => (combo.resolvedItems || []).some(it => it.planningKey === 'tuna' || /\btuna\b|تونة/i.test(it.searchBlob || ''));
  const defaultCapFor = (combo) => {
    if (combo.maxDaysPerWeek != null) return combo.maxDaysPerWeek;
    if (combo.frequency === 'occasional') return 2;
    if (combo.frequency === 'frequent') return 3;
    if (combo.frequency === 'daily') return 7;
    return hasTuna(combo) ? (isPregnant ? 2 : 3) : 7;
  };

  const caps = choices.map(c => {
    let cap = defaultCapFor(c);
    if (hasTuna(c)) cap = Math.min(cap, isPregnant ? 2 : 3);
    return Math.max(1, Math.min(7, cap));
  });
  const used = choices.map(() => 0);
  const schedule = Array.from({ length: dayCount }, () => null);
  const dows = Array.from({ length: dayCount }, (_, i) => new Date(`${addDays(startDate, i)}T12:00:00Z`).getUTCDay());

  // Pass 1: Place explicit specificDays pins first
  for (let dIdx = 0; dIdx < dayCount; dIdx++) {
    const dow = dows[dIdx];
    const pinnedIdx = choices.findIndex((c, ci) => Array.isArray(c.specificDays) && c.specificDays.includes(dow) && used[ci] < caps[ci]);
    if (pinnedIdx >= 0) {
      schedule[dIdx] = choices[pinnedIdx];
      used[pinnedIdx]++;
    }
  }

  // Pass 2: Fill remaining days from non-pinned (or remaining-quota) combos avoiding consecutive repeats
  let cursor = 0;
  for (let dIdx = 0; dIdx < dayCount; dIdx++) {
    if (schedule[dIdx]) continue;
    const prevChoice = dIdx > 0 ? schedule[dIdx - 1] : null;
    let pickedIdx = -1;
    // Prefer a choice that differs from yesterday and does not have explicit specificDays exclusively elsewhere
    for (let pass = 0; pass < 2 && pickedIdx < 0; pass++) {
      for (let step = 0; step < choices.length; step++) {
        const idx = (cursor + step) % choices.length;
        const c = choices[idx];
        if (used[idx] >= caps[idx]) continue;
        if (Array.isArray(c.specificDays) && c.specificDays.length > 0) continue;
        if (pass === 0 && choices.length > 1 && c === prevChoice) continue;
        pickedIdx = idx;
        break;
      }
    }
    if (pickedIdx >= 0) {
      schedule[dIdx] = choices[pickedIdx];
      used[pickedIdx]++;
      cursor = (pickedIdx + 1) % choices.length;
    }
  }

  // Pass 3: Gently cover remaining unpinned days (+1 day/combo max) when user supplied >=2 flexible non-tuna choices
  const flexibleIndices = choices
    .map((c, idx) => ({ c, idx }))
    .filter(({ c }) =>
      !hasTuna(c) &&
      c.maxDaysPerWeek == null &&
      c.frequency !== 'occasional' &&
      !(Array.isArray(c.specificDays) && c.specificDays.length > 0)
    );
  if (flexibleIndices.length >= 2) {
    for (let dIdx = 0; dIdx < dayCount; dIdx++) {
      if (schedule[dIdx]) continue;
      const prevChoice = dIdx > 0 ? schedule[dIdx - 1] : null;
      let pickedIdx = -1;
      for (let pass = 0; pass < 2 && pickedIdx < 0; pass++) {
        for (let step = 0; step < choices.length; step++) {
          const idx = (cursor + step) % choices.length;
          const c = choices[idx];
          if (!flexibleIndices.some(f => f.idx === idx)) continue;
          if (used[idx] >= Math.min(7, caps[idx] + 1)) continue;
          if (pass === 0 && c === prevChoice) continue;
          pickedIdx = idx;
          break;
        }
      }
      if (pickedIdx >= 0) {
        schedule[dIdx] = choices[pickedIdx];
        used[pickedIdx]++;
        cursor = (pickedIdx + 1) % choices.length;
      }
    }
  }

  return schedule;
}

const RAW_QUICK_STAPLES = Object.freeze({
  breakfast: [
    { id: 'bp_fava_egg', titleEn: 'Fava Beans, Boiled Eggs & Baladi Bread', titleAr: 'فول مدمس وبيض مسلوق وعيش بلدي', items: ['fava', 'egg', 'bread', 'cucumber'] },
    { id: 'bp_cottage_toast', titleEn: 'Cottage Cheese, Tomato & Whole Toast', titleAr: 'جبنة قريش وطماطم وتوست', items: ['cottage', 'tomato', 'toast', 'olive'] },
    { id: 'bp_oats_milk', titleEn: 'Oats with Milk & Banana', titleAr: 'شوفان باللبن والموز', items: ['oats', 'milk', 'banana'] },
    { id: 'bp_eggs_feta', titleEn: 'Eggs, Feta Cheese & Baladi Bread', titleAr: 'بيض وجبنة فيتا وعيش بلدي', items: ['egg', 'feta', 'bread', 'cucumber'] },
    { id: 'bp_greek_yogurt', titleEn: 'Greek Yogurt, Oats & Almonds', titleAr: 'زبادي يوناني بالشوفان واللوز', items: ['greekyogurt', 'oats', 'almonds'] },
    { id: 'bp_fava_tahini', titleEn: 'Fava Beans with Tahini & Salad', titleAr: 'فول بالطحينة وسلطة وعيش بلدي', items: ['fava', 'tahini', 'bread', 'tomato'] }
  ],
  lunch: [
    { id: 'lp_chicken_rice', titleEn: 'Grilled Chicken, White Rice & Salad', titleAr: 'فراخ مشوية وأرز أبيض وسلطة', items: ['chicken', 'rice', 'tomato', 'cucumber'] },
    { id: 'lp_beef_basmati', titleEn: 'Lean Beef, Basmati Rice & Zucchini', titleAr: 'لحم مشوي وأرز بسمتي وكوسة', items: ['beef', 'basmati', 'zucchini'] },
    { id: 'lp_fish_rice', titleEn: 'Grilled Tilapia, Rice & Green Salad', titleAr: 'سمك بلطي مشوي وأرز وسلطة', items: ['fish', 'rice', 'lettuce', 'tomato'] },
    { id: 'lp_chicken_pasta', titleEn: 'Chicken Breast & Pasta', titleAr: 'صدور فراخ ومكرونة', items: ['chicken', 'pasta', 'tomato'] },
    { id: 'lp_tuna_bread', titleEn: 'Drained Tuna, Baladi Bread & Salad', titleAr: 'تونة مصفاة وعيش بلدي وسلطة', items: ['tuna', 'bread', 'cucumber', 'tomato'], frequency: 'occasional' },
    { id: 'lp_lentils_rice', titleEn: 'Lentils, Rice & Salad', titleAr: 'عدس وأرز وسلطة خضراء', items: ['lentils', 'rice', 'tomato', 'cucumber'] }
  ],
  dinner: [
    { id: 'dp_cottage_salad', titleEn: 'Cottage Cheese, Cucumber & Baladi Bread', titleAr: 'جبنة قريش وخيار وعيش بلدي', items: ['cottage', 'cucumber', 'bread'] },
    { id: 'dp_yogurt_fruit', titleEn: 'Greek Yogurt & Apple', titleAr: 'زبادي يوناني وتفاح', items: ['greekyogurt', 'apple', 'almonds'] },
    { id: 'dp_eggs_veg', titleEn: 'Boiled Eggs & Green Salad', titleAr: 'بيض مسلوق وسلطة خضراء وتوست', items: ['egg', 'tomato', 'cucumber', 'toast'] },
    { id: 'dp_tuna_salad', titleEn: 'Tuna Salad with Olive Oil', titleAr: 'سلطة تونة بزيت الزيتون', items: ['tuna', 'lettuce', 'tomato', 'olive'], frequency: 'occasional' }
  ],
  snack: [
    { id: 'sp_yogurt_banana', titleEn: 'Greek Yogurt & Banana', titleAr: 'زبادي يوناني وموز', items: ['greekyogurt', 'banana'] },
    { id: 'sp_apple_almonds', titleEn: 'Apple & Almonds', titleAr: 'تفاح ولوز', items: ['apple', 'almonds'] },
    { id: 'sp_cottage_dates', titleEn: 'Cottage Cheese & Dates', titleAr: 'جبنة قريش وتمر', items: ['cottage', 'dates'] },
    { id: 'sp_peanuts_orange', titleEn: 'Orange & Peanuts', titleAr: 'برتقال وسوداني', items: ['orange', 'peanuts'] }
  ]
});

/**
 * Returns clinically-filtered decomposable quick-pick staples per slot plus daily drink presets.
 */
export function getQuickRoutineStaples(s) {
  const profile = s?.profile || {};
  const prefs = s?.preferences || { diet: 'balanced', region: 'egypt', budget: 'medium', meals: 4, excludedGroups: [] };
  const contraindicated = medicalContraindicatedKeys(profile);
  const diseases = new Set(Array.isArray(profile.diseases) ? profile.diseases : []);
  const excluded = new Set([...(prefs.excludedGroups || []), ...(profile.allergies || [])].map(x => String(x || '').toLowerCase()));
  const mergedPrefs = {
    ...prefs,
    excludedGroups: [...new Set([...(prefs.excludedGroups || []), ...(profile.allergies || [])])]
  };
  const blockGluten = diseases.has('celiac') || excluded.has('gluten');
  const glutenKeys = new Set(['bread', 'wholebread', 'toast', 'pasta', 'bulgur', 'couscous', 'oats']);

  const filterSlot = (list) => list
    .filter(item => item.items.every(k => {
      if (blockGluten && glutenKeys.has(k)) return false;
      const ing = library.ingredients[k];
      return ing && !contraindicated.has(k) && ingredientAllowed(ing, mergedPrefs, profile);
    }))
    .map(item => ({
      id: item.id,
      titleEn: item.titleEn,
      titleAr: item.titleAr,
      frequency: item.frequency || 'frequent',
      items: item.items.map(k => {
        const ing = library.ingredients[k];
        return {
          ingredientKey: k,
          foodId: ing.food_id || k,
          nameEn: ing.english || ing.label || k,
          nameAr: ing.label || ing.english || k
        };
      })
    }));

  const breakfast = filterSlot(RAW_QUICK_STAPLES.breakfast);
  const lunch = filterSlot(RAW_QUICK_STAPLES.lunch);
  const dinner = filterSlot(RAW_QUICK_STAPLES.dinner);
  const snack = filterSlot(RAW_QUICK_STAPLES.snack);

  const excludeCaffeine = excluded.has('caffeine');
  const excludeAddedSugar = excluded.has('added_sugar') || excluded.has('sugar');
  const excludeDairy = excluded.has('dairy') || excluded.has('milk');

  return {
    slots: {
      breakfast,
      lunch,
      dinner,
      snack,
      suhoor: breakfast,
      iftar: lunch,
      ramadan_snack: snack
    },
    drinkPresets: Object.values(DAILY_DRINK_PRESETS)
      .filter(d => {
        if (excludeCaffeine && d.caffeineMgPerCup > 0) return false;
        if (excludeAddedSugar && (d.drinkKey === 'soda' || d.drinkKey === 'nescafe_3in1')) return false;
        if (excludeDairy && (d.hasBuiltInDairy || d.drinkKey === 'milk_glass')) return false;
        return true;
      })
      .map(d => ({
        drinkKey: d.drinkKey,
        nameEn: d.nameEn,
        nameAr: d.nameAr,
        defaultVolumeMl: d.defaultVolumeMl,
        defaultMilkType: (excludeDairy && d.defaultMilkType === 'whole') ? 'plant' : d.defaultMilkType,
        caffeineMgPerCup: d.caffeineMgPerCup,
        hydrationFactor: d.hydrationFactor
      }))
  };
}

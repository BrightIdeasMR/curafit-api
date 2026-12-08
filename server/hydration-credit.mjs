// Unified Beverage Hydration Index (BHI) & Effective Daily Hydration Calculator
// Acyclic domain module: depends only on food-catalog.mjs.
import { getFoodCatalogItem } from './food-catalog.mjs';

const PURE_WATER_RE = /\b(water|mineral\s*water|sparkling\s*water|plain\s*water)\b|(^|\s)(ماء|مياه|مية)(\s|$)/i;
const HERBAL_UNSWEETENED_RE = /\b(anise|mint\s*tea|chamomile|hibiscus|herbal\s*tea|green\s*tea|ginger\s*tea|cinnamon\s*tea|fenugreek)\b|ينسون|يانسون|نعناع|بابونج|كركديه|شاي\s*أخضر|زنجبيل|قرفة|حلبة/i;
const MILK_DAIRY_DRINK_RE = /\b(milk|laban|rayeb|kefir|buttermilk|drinking\s*yogurt|almond\s*milk|oat\s*milk|soy\s*milk)\b|لبن|حليب|رايب|زبادي\s*شراب/i;
const SODA_ENERGY_RE = /\b(soda|cola|pepsi|coca|sprite|7up|fanta|mirinda|energy\s*drink|red\s*bull|monster|soft\s*drink|fizz)\b|بيبسي|كولا|سبرايت|سفن|فانتا|ميرندا|صودا|مشروب\s*غاز|مشروب\s*طاقة|ريد\s*بول/i;
const COFFEE_TEA_RE = /\b(tea|coffee|espresso|latte|cappuccino|americano|nescafe|mocha|macchiato|turkish\s*coffee|flat\s*white)\b|شاي|قهوة|نسكافيه|لاتيه|كابتشينو|إسبريسو|اسبريسو|موكا|أمريكانو/i;
const JUICE_SMOOTHIE_RE = /\b(juice|smoothie|lemonade|mango\s*drink|guava\s*drink|orange\s*drink|shake)\b|عصير|سموذي|ليموناضة|تمر\s*هندي|قمر\s*الدين|سوبيا|خروب/i;

export const BEVERAGE_HYDRATION_CAP_SHARE = 0.35;

/**
 * Classifies a single food diary entry for hydration credit under Beverage Hydration Index (BHI) rules.
 * - Pure water: 1.0x (counts as pure water)
 * - Unsweetened herbal tea & milk/laban: 1.0x beverage credit
 * - Moderate tea, coffee, and natural juices: 0.8x beverage credit
 * - Sugary soda & energy drinks: 0.0x for general users (1.0x totalFluidMl for CKD clinicianGuided safety)
 */
export function classifyBeverageHydration(entry) {
  if (!entry || typeof entry !== 'object') {
    return { isBeverage: false, isPureWater: false, category: 'food', factor: 0, volumeMl: 0, creditMl: 0, totalFluidMl: 0 };
  }
  const firstIng = Array.isArray(entry.snapshot?.ingredients) ? entry.snapshot.ingredients[0] : null;
  const resolvedFoodId = entry.foodId || firstIng?.food_id || null;
  const cat = resolvedFoodId ? getFoodCatalogItem(resolvedFoodId) : null;
  const label = [
    entry.label,
    entry.name,
    entry.nameAr,
    entry.nameEn,
    entry.snapshot?.name,
    entry.snapshot?.name_en,
    entry.snapshot?.name_ar,
    firstIng?.name,
    firstIng?.name_en,
    cat?.name_en,
    cat?.name_ar,
    entry.drinkKey
  ].filter(Boolean).join(' ');
  const explicitBeverage = Boolean(
    entry.beverage === true ||
    entry.slot === 'drinks' ||
    entry.plannedDrinkId ||
    entry.drinkKey ||
    cat?.beverage === true ||
    cat?.kind === 'beverage'
  );

  // Detect obvious beverage entries logged manually by name even when catalog flag is absent,
  // while never misclassifying solid meals that merely contain milk/tea words (like oats with milk).
  const isSolidComposite = Boolean(
    entry.mealId && !entry.plannedDrinkId && entry.slot !== 'drinks'
  );
  const nameLooksPureBeverage = !isSolidComposite && (
    PURE_WATER_RE.test(label) ||
    SODA_ENERGY_RE.test(label) ||
    COFFEE_TEA_RE.test(label) ||
    HERBAL_UNSWEETENED_RE.test(label) ||
    JUICE_SMOOTHIE_RE.test(label) ||
    (MILK_DAIRY_DRINK_RE.test(label) && !/\b(oats|oatmeal|cheese|cake|pudding|bechamel|rice)\b|شوفان|جبن|بشاميل|أرز\s*بلبن/i.test(label))
  );

  if (!explicitBeverage && !nameLooksPureBeverage) {
    return { isBeverage: false, isPureWater: false, category: 'food', factor: 0, volumeMl: 0, creditMl: 0, totalFluidMl: 0 };
  }

  const quantityBasedMl = (entry.source === 'ingredient' || entry.source === 'barcode') && entry.quantity != null && Number(entry.quantity) >= 15
    ? Number(entry.quantity)
    : null;
  const rawVolume = Number(entry.volumeMl ?? entry.ml ?? entry.grams ?? quantityBasedMl ?? 250);
  const volumeMl = Number.isFinite(rawVolume) && rawVolume > 0 ? Math.min(2000, Math.round(rawVolume)) : 250;
  const hasAddedSugar = Number(entry.sugarSpoons || 0) > 0 || Number(entry.sugars ?? entry.values?.sugars ?? entry.snapshot?.values?.sugars ?? 0) >= 12;

  if (PURE_WATER_RE.test(label) && !COFFEE_TEA_RE.test(label) && !JUICE_SMOOTHIE_RE.test(label) && !SODA_ENERGY_RE.test(label)) {
    return { isBeverage: true, isPureWater: true, category: 'pure_water', factor: 1.0, volumeMl, creditMl: volumeMl, totalFluidMl: volumeMl };
  }
  if (SODA_ENERGY_RE.test(label)) {
    return { isBeverage: true, isPureWater: false, category: 'soda_energy', factor: 0.0, volumeMl, creditMl: 0, totalFluidMl: volumeMl };
  }
  if (HERBAL_UNSWEETENED_RE.test(label) && !hasAddedSugar && !/\b(coffee|espresso|latte|nescafe|black\s*tea)\b|قهوة|نسكافيه|لاتيه|شاي\s*(?:أحمر|أسود|بلبن)/i.test(label)) {
    return { isBeverage: true, isPureWater: false, category: 'herbal_unsweetened', factor: 1.0, volumeMl, creditMl: volumeMl, totalFluidMl: volumeMl };
  }
  if (MILK_DAIRY_DRINK_RE.test(label) && !COFFEE_TEA_RE.test(label)) {
    return { isBeverage: true, isPureWater: false, category: 'milk_dairy', factor: 1.0, volumeMl, creditMl: volumeMl, totalFluidMl: volumeMl };
  }
  if (COFFEE_TEA_RE.test(label)) {
    const creditMl = Math.round(volumeMl * 0.8);
    return { isBeverage: true, isPureWater: false, category: 'tea_coffee', factor: 0.8, volumeMl, creditMl, totalFluidMl: volumeMl };
  }
  if (JUICE_SMOOTHIE_RE.test(label)) {
    const factor = hasAddedSugar ? 0.6 : 0.8;
    return { isBeverage: true, isPureWater: false, category: 'juice', factor, volumeMl, creditMl: Math.round(volumeMl * factor), totalFluidMl: volumeMl };
  }
  // Generic catalog beverage fallback
  const factor = hasAddedSugar ? 0.6 : 0.8;
  return { isBeverage: true, isPureWater: false, category: 'other_beverage', factor, volumeMl, creditMl: Math.round(volumeMl * factor), totalFluidMl: volumeMl };
}

/**
 * Computes effective daily hydration for a date combining pure water logs (`s.waterLogs`)
 * and beverage food diary entries (`s.foodEntries`) with BHI weighting, 35% beverage cap
 * for general users, and 100% total-fluid accounting for CKD (`clinicianGuided`) users.
 */
export function computeEffectiveHydrationForDate(s, date, waterTarget) {
  const waterLog = (s?.waterLogs || []).find(w => w.date === date) || null;
  const loggedCups = Math.max(0, Number(waterLog?.cups || 0));
  const loggedPureWaterMl = Math.round(loggedCups * 250);
  const targetMl = Math.max(250, Number(waterTarget?.targetMl || Math.round((waterTarget?.targetCups || 8) * 250)));
  const targetCups = Number(waterTarget?.targetCups || Math.round(targetMl / 250));
  const targetLiters = Number(waterTarget?.liters || Math.round((targetMl / 1000) * 100) / 100);
  const clinicianGuided = Boolean(waterTarget?.clinicianGuided);

  let extraPureWaterMl = 0;
  let rawBeverageCreditMl = 0;
  let rawBeverageFluidMl = 0;
  const beverageEntries = [];

  for (const entry of (s?.foodEntries || [])) {
    if (!entry || entry.date !== date) continue;
    const cls = classifyBeverageHydration(entry);
    if (!cls.isBeverage) continue;
    if (cls.isPureWater) {
      extraPureWaterMl += cls.volumeMl;
    } else {
      rawBeverageCreditMl += cls.creditMl;
      rawBeverageFluidMl += cls.totalFluidMl;
      beverageEntries.push({
        entryId: entry.id || null,
        label: entry.label || entry.nameAr || entry.nameEn || entry.snapshot?.name || entry.snapshot?.name_en || 'Beverage',
        category: cls.category,
        volumeMl: cls.volumeMl,
        creditMl: clinicianGuided ? cls.totalFluidMl : cls.creditMl,
        factor: clinicianGuided ? 1.0 : cls.factor
      });
    }
  }

  const pureWaterMl = loggedPureWaterMl + extraPureWaterMl;
  const totalFluidMl = pureWaterMl + rawBeverageFluidMl;

  let beverageCreditMl;
  let beverageCapApplied = false;
  if (clinicianGuided) {
    // CKD / renal safety: 100% of all consumed fluids count toward the physician fluid ceiling.
    beverageCreditMl = rawBeverageFluidMl;
  } else {
    const capMl = Math.round(targetMl * BEVERAGE_HYDRATION_CAP_SHARE);
    beverageCapApplied = rawBeverageCreditMl > capMl;
    beverageCreditMl = Math.min(rawBeverageCreditMl, capMl);
  }

  const effectiveHydrationMl = pureWaterMl + beverageCreditMl;
  const effectiveLiters = Math.round((effectiveHydrationMl / 1000) * 100) / 100;
  const effectiveCups = Math.round((effectiveHydrationMl / 250) * 10) / 10;
  const pureWaterCups = Math.round((pureWaterMl / 250) * 10) / 10;
  const liters = Math.round((loggedCups * 0.25) * 100) / 100;

  return {
    date,
    cups: loggedCups,
    liters,
    pureWaterMl,
    pureWaterCups,
    beverageCreditMl,
    rawBeverageCreditMl,
    totalFluidMl,
    effectiveHydrationMl,
    effectiveLiters,
    effectiveCups,
    beverageCapApplied,
    beverageCount: beverageEntries.length,
    beverageBreakdown: beverageEntries,
    targetCups,
    targetLiters,
    targetMl,
    clinicianGuided
  };
}

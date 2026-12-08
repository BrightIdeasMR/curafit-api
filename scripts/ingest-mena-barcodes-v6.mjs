#!/usr/bin/env node
/**
 * CuraFit Open Food Facts MENA Clean Barcode Harvester & Validator (v6)
 *
 * Fetches real scanned MENA supermarket SKUs from Open Food Facts API v2
 * (https://world.openfoodfacts.org — ODbL) across Egypt, Gulf, Levant, and Maghreb
 * plus flagship Halal MENA supermarket brands.
 *
 * Enforces strict quality gates:
 *  1. GS1 Mod-10 checksum (8, 12, 13, 14 digits) & non-trivial digit patterns.
 *  2. Strict Halal compliance (name, brand, ingredients, categories, alcohol_100g <= 0.05).
 *  3. Complete non-negative macro panel + Atwater energy consistency.
 *  4. Sanitized micronutrients (fiber, saturated, sugars, sodium, potassium, iron).
 *
 * Outputs:
 *  - `data/barcodes-mena-v6.json` (curated 50 seeded_reference + clean top MENA OpenFoodFacts SKUs)
 *  - `drizzle/0014_mena_barcodes_v6.sql` (batched `INSERT OR IGNORE` into `food_barcodes`)
 *  - Updated `drizzle/meta/_journal.json` registering `0014_mena_barcodes_v6`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isForbiddenNonHalalItem,
  isForbiddenNonHalalText,
  isValidEan13
} from './ingest-nutrition-enrichment.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEED_0007_PATH = path.join(ROOT, 'drizzle/0007_wave2_production.sql');
const SEED_0009_PATH = path.join(ROOT, 'drizzle/0009_real_mena_barcodes.sql');
const SEED_0012_PATH = path.join(ROOT, 'drizzle/0012_catalog_v5_fts5_and_barcodes.sql');
const V5_SOURCES_PATH = path.join(ROOT, 'data/sources/mena-halal-enrichment-2026.json');
const DOC4_ARCHIVE_PATH = path.join(ROOT, 'data/sources/curafit-barcodes-doc4-v6.json');
const DEFAULT_DOC4_TXT_PATH = 'C:\\Users\\rabee\\.gemini\\antigravity\\brain\\0a6175ee-7957-4eb8-aa5a-fe51caf710a3\\scratch\\doc4_barcodes.txt';
const OUT_JSON_PATH = path.join(ROOT, 'data/barcodes-mena-v6.json');
const OUT_SQL_PATH = path.join(ROOT, 'drizzle/0014_mena_barcodes_v6.sql');
const OUT_IDENTITIES_SQL_PATH = path.join(ROOT, 'drizzle/0015_barcode_identities_v6.sql');
const JOURNAL_PATH = path.join(ROOT, 'drizzle/meta/_journal.json');

const DOC4_TIER2_CATEGORIES = Object.freeze({
  1: 'dairy',
  2: 'cheese',
  3: 'protein',
  4: 'grains_bakery',
  5: 'spreads_oils_nuts',
  6: 'snacks',
  7: 'beverages',
  8: 'sauces_pantry'
});

const DOC4_OFF_ANOMALY_DENYLIST = new Set([
  '8850124085917', // OFF 4 kcal vs 416 kcal Atwater error
  '8445291259331', // OFF 214 kcal vs 435 kcal Atwater error
  '6223000495742', // OFF zeroed sugars for filled sponge cake
  '6223011431135', // MyNetDiary 388 vs 308 kcal Atwater mismatch + 0 sodium
  '6223000758908', // Unverified estimated range rather than pack label
  '032894022240'   // Missing serving gram weight on retailer page
]);

const USER_AGENT = 'CuraFit-MENA-CatalogBuilder/1.0 (https://curafit-api.bright-ideas.workers.dev)';
const FIELDS = [
  'code',
  'product_name',
  'product_name_en',
  'product_name_ar',
  'brands',
  'countries_tags',
  'categories_tags',
  'labels_tags',
  'ingredients_text',
  'ingredients_text_en',
  'ingredients_text_ar',
  'serving_size',
  'serving_quantity',
  'unique_scans_n',
  'nutriments'
].join(',');

const BANNED_CATEGORY_RE = /(?:^|,|\s)(?:en:alcoholic-beverages|en:beers|en:wines|en:spirits|en:pork|en:hams|en:bacons|en:pork-products)(?:$|,|\s)/i;
const SAUSAGE_CATEGORY_RE = /(?:^|,|\s)en:sausages(?:$|,|\s)/i;
const SAFE_HALAL_MEAT_RE = /\b(?:beef|chicken|turkey|lamb|veal|halal|بقر|بقري|دجاج|فراخ|رومي|ضاني|حلال)\b/i;
const UNSAFE_ADDITIVE_RE = /\b(?:pork\s*gelatin|porcine|lard|carmine|cochineal|e120)\b|جيلاتين\s*خنزير/i;
const GENERIC_GELATIN_RE = /\bgelatin(?:e)?\b|جيلاتين/i;
const SAFE_GELATIN_RE = /\b(?:beef|bovine|fish|marine|halal)\s*gelatin(?:e)?\b|جيلاتين\s*(?:بقري|نباتي|سمكي|حلال)/i;

const COUNTRY_TAG_TO_REGION = Object.freeze({
  'en:egypt': 'egypt',
  'en:saudi-arabia': 'gulf',
  'en:united-arab-emirates': 'gulf',
  'en:kuwait': 'gulf',
  'en:qatar': 'gulf',
  'en:bahrain': 'gulf',
  'en:oman': 'gulf',
  'en:jordan': 'levant',
  'en:lebanon': 'levant',
  'en:palestine': 'levant',
  'en:state-of-palestine': 'levant',
  'en:syria': 'levant',
  'en:iraq': 'levant',
  'en:morocco': 'maghreb',
  'en:algeria': 'maghreb',
  'en:tunisia': 'maghreb',
  'en:libya': 'maghreb'
});

const GS1_PREFIX_TO_REGION = Object.freeze({
  '622': 'egypt',
  '628': 'gulf',
  '629': 'gulf',
  '627': 'gulf',
  '608': 'gulf',
  '625': 'levant',
  '528': 'levant',
  '621': 'levant',
  '611': 'maghreb',
  '613': 'maghreb',
  '619': 'maghreb'
});

const sleep = ms => new Promise(r => setTimeout(r, ms));

export function isValidGs1(rawCode) {
  const code = String(rawCode || '').trim();
  if (!/^\d{8,14}$/.test(code) || ![8, 12, 13, 14].includes(code.length)) return false;
  if (/^(\d)\1+$/.test(code)) return false;
  if (code.length === 13) return isValidEan13(code);
  const digits = code.split('').map(Number);
  const check = digits.pop();
  let sum = 0;
  for (let i = digits.length - 1, pos = 0; i >= 0; i--, pos++) {
    sum += digits[i] * (pos % 2 === 0 ? 3 : 1);
  }
  return check === (10 - (sum % 10)) % 10;
}

function cleanText(s, maxLen = 140) {
  if (!s || typeof s !== 'string') return null;
  const t = s.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (t.length < 2) return null;
  if (/^(test|unknown|n\/a|none|null|xxx+|product|\d+)$/i.test(t)) return null;
  return t.slice(0, maxLen);
}

const hasArabic = s => /[\u0600-\u06FF]/.test(String(s || ''));
const hasLatin = s => /[A-Za-z]/.test(String(s || ''));
const optNum = v => (v === null || v === undefined || v === '' ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
const r1 = v => Math.round(Number(v) * 10) / 10;
const sqlStr = v => (v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);

function inferRegions(code, countriesTags = [], fallbackRegion = null) {
  const out = new Set();
  for (const tag of (Array.isArray(countriesTags) ? countriesTags : [])) {
    const r = COUNTRY_TAG_TO_REGION[String(tag || '').trim().toLowerCase()];
    if (r) out.add(r);
  }
  const prefix3 = String(code || '').slice(0, 3);
  if (Object.hasOwn(GS1_PREFIX_TO_REGION, prefix3)) {
    out.add(GS1_PREFIX_TO_REGION[prefix3]);
  }
  if (!out.size && fallbackRegion) out.add(fallbackRegion);
  return [...out];
}

export function passesStrictHalalGate(p, nameAr, nameEn, brand) {
  const fakeItem = {
    name_ar: nameAr,
    name_en: nameEn,
    english: nameEn,
    name: nameEn,
    aliases: brand ? [brand] : [],
    nutrients: p?.nutriments
  };
  if (isForbiddenNonHalalItem(fakeItem)) return false;

  const alc = optNum(p?.nutriments?.alcohol_100g ?? p?.nutriments?.alcohol);
  if (alc !== null && alc > 0.05) return false;

  const catsStr = Array.isArray(p?.categories_tags) ? p.categories_tags.join(',') : '';
  const labelsStr = Array.isArray(p?.labels_tags) ? p.labels_tags.join(',') : '';
  if (BANNED_CATEGORY_RE.test(catsStr)) return false;
  if (SAUSAGE_CATEGORY_RE.test(catsStr) && !SAFE_HALAL_MEAT_RE.test(`${nameEn} ${nameAr} ${p?.ingredients_text || ''}`)) {
    return false;
  }

  const extraFields = [
    p?.ingredients_text,
    p?.ingredients_text_en,
    p?.ingredients_text_ar,
    catsStr,
    labelsStr
  ].filter(Boolean);

  for (const txt of extraFields) {
    if (isForbiddenNonHalalText(txt)) return false;
    if (UNSAFE_ADDITIVE_RE.test(txt)) return false;
    if (GENERIC_GELATIN_RE.test(txt) && !SAFE_GELATIN_RE.test(txt)) return false;
  }
  return true;
}

export function normalizeOpenFoodFactsProduct(p, fallbackRegion = null) {
  const code = String(p?.code || '').trim();
  if (!isValidGs1(code)) return null;

  const rawEn = cleanText(p.product_name_en, 150);
  const rawAr = cleanText(p.product_name_ar, 150);
  const rawGeneric = cleanText(p.product_name, 150);

  let nameEn = rawEn || (rawGeneric && hasLatin(rawGeneric) ? rawGeneric : null);
  let nameAr = rawAr || (rawGeneric && hasArabic(rawGeneric) ? rawGeneric : null);
  if (!nameEn && !nameAr) return null;
  if (!nameEn) nameEn = nameAr;
  if (!hasArabic(nameEn) && nameEn.length < 4) return null;

  const brand = cleanText(String(p.brands || '').split(',')[0], 100);
  if (!passesStrictHalalGate(p, nameAr, nameEn, brand)) return null;

  const n = p?.nutriments;
  if (!n || typeof n !== 'object') return null;

  let energy = optNum(n['energy-kcal_100g']);
  if (energy === null) {
    const kj = optNum(n['energy-kj_100g'] ?? n['energy_100g']);
    if (kj !== null && kj >= 0 && kj <= 4000) energy = kj / 4.184;
  }
  const protein = optNum(n['proteins_100g']);
  const carbs = optNum(n['carbohydrates_100g']);
  const fat = optNum(n['fat_100g']);

  if (energy === null || protein === null || carbs === null || fat === null) return null;
  if (energy < 0 || energy > 900) return null;
  if (protein < 0 || protein > 100 || carbs < 0 || carbs > 100 || fat < 0 || fat > 100) return null;
  if (protein + carbs + fat > 105) return null;

  const atwater = protein * 4 + carbs * 4 + fat * 9;
  if (energy === 0 && (protein > 1 || carbs > 1 || fat > 1)) return null;
  if (energy > 25 && (atwater <= 0 || Math.abs(energy - atwater) > Math.max(45, energy * 0.25))) return null;

  const fiberRaw = optNum(n['fiber_100g']);
  const satRaw = optNum(n['saturated-fat_100g']);
  const sugarsRaw = optNum(n['sugars_100g']);
  const sodiumRaw = optNum(n['sodium_100g']);
  const saltRaw = optNum(n['salt_100g']);
  const potRaw = optNum(n['potassium_100g']);
  const ironRaw = optNum(n['iron_100g']);

  const fiber = fiberRaw !== null && fiberRaw >= 0 && fiberRaw <= 100 ? r1(fiberRaw) : null;
  const saturated = satRaw !== null && satRaw >= 0 && satRaw <= fat + 1 && satRaw <= 100 ? r1(satRaw) : null;
  const sugars = sugarsRaw !== null && sugarsRaw >= 0 && sugarsRaw <= carbs + 1 && sugarsRaw <= 100 ? r1(sugarsRaw) : null;
  let sodiumMg = null;
  if (sodiumRaw !== null && sodiumRaw >= 0 && sodiumRaw <= 15) sodiumMg = Math.round(sodiumRaw * 1000);
  else if (saltRaw !== null && saltRaw >= 0 && saltRaw <= 37.5) sodiumMg = Math.round((saltRaw / 2.5) * 1000);
  const potassiumMg = potRaw !== null && potRaw >= 0 && potRaw <= 5 ? Math.round(potRaw * 1000) : null;
  const ironMg = ironRaw !== null && ironRaw >= 0 && ironRaw <= 0.1 ? r1(ironRaw * 1000) : null;

  const sq = optNum(p.serving_quantity);
  const servingSizeGrams = sq !== null && sq >= 5 && sq <= 2000 ? Math.round(sq) : 100;
  const servingLabel = cleanText(p.serving_size, 70) || `${servingSizeGrams} g`;

  const valuesPer100g = {
    energy: Math.round(energy),
    protein: r1(protein),
    carbs: r1(carbs),
    fat: r1(fat),
    ...(fiber !== null ? { fiber } : {}),
    ...(saturated !== null ? { saturated } : {}),
    ...(sodiumMg !== null ? { sodium: sodiumMg } : {}),
    ...(sugars !== null ? { sugars } : {}),
    ...(potassiumMg !== null ? { potassium: potassiumMg } : {}),
    ...(ironMg !== null ? { iron: ironMg } : {})
  };

  const regions = inferRegions(code, p.countries_tags, fallbackRegion);
  if (!regions.length) return null;

  const scans = Math.max(0, Math.round(Number(p.unique_scans_n || 0)));
  const hasMicros = fiber !== null && saturated !== null && sodiumMg !== null && sugars !== null;
  const qualityScore = (nameAr ? 1000 : 0) + (brand ? 200 : 0) + (hasMicros ? 150 : 0) + Math.min(500, scans);

  return {
    barcode: code,
    name_ar: nameAr,
    name_en: nameEn,
    brand,
    regions,
    serving_size_grams: servingSizeGrams,
    serving_label: servingLabel,
    values_per_100g: valuesPer100g,
    provenance: 'openfoodfacts',
    scans,
    quality_score: qualityScore
  };
}

async function fetchOffPage(params) {
  const qs = new URLSearchParams({
    fields: FIELDS,
    sort_by: 'unique_scans_n',
    page_size: '100',
    ...params
  });
  const url = `https://world.openfoodfacts.org/api/v2/search?${qs.toString()}`;
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: AbortSignal.timeout(20000)
      });
      const ct = res.headers.get('content-type') || '';
      if (res.ok && ct.includes('json')) {
        const data = await res.json();
        return Array.isArray(data?.products) ? data.products : [];
      }
      lastErr = new Error(`HTTP ${res.status} (${ct})`);
    } catch (err) {
      lastErr = err;
    }
    if (attempt < 3) await sleep(1500 * attempt);
  }
  throw lastErr;
}

function buildQueries() {
  const q = [];
  const addPages = (country, pages, region) => {
    for (let p = 1; p <= pages; p++) {
      q.push({ label: `${country}-p${p}`, region, params: { countries_tags_en: country, page: String(p) } });
    }
  };
  addPages('egypt', 8, 'egypt');
  addPages('saudi-arabia', 8, 'gulf');
  addPages('united-arab-emirates', 5, 'gulf');
  addPages('kuwait', 2, 'gulf');
  addPages('qatar', 2, 'gulf');
  addPages('bahrain', 1, 'gulf');
  addPages('oman', 1, 'gulf');
  addPages('jordan', 3, 'levant');
  addPages('lebanon', 3, 'levant');
  addPages('palestine', 1, 'levant');
  addPages('morocco', 5, 'maghreb');
  addPages('algeria', 3, 'maghreb');
  addPages('tunisia', 2, 'maghreb');

  const brandTargets = [
    ['egypt', ['juhayna', 'domty', 'obour-land', 'beyti', 'lamar', 'rich-bake', 'panda', 'bisco-misr', 'corona', 'abu-auf', 'el-rashidi-el-mizan', 'halwani-bros', 'americana', 'sunshine', 'farm-frites', 'dobella']],
    ['gulf', ['almarai', 'nadec', 'al-safi', 'nada', 'lusine', 'goody', 'saudia', 'sadafco', 'al-rawabi', 'al-ain', 'baladna', 'kdd', 'alokozay', 'puck', 'kiri', 'indomie', 'nabil']],
    ['levant', ['taanayel', 'al-youm', 'kasih']],
    ['maghreb', ['centrale-danone', 'jaouda', 'delice', 'sidi-ali']]
  ];
  for (const [region, brands] of brandTargets) {
    for (const brand of brands) {
      q.push({ label: `brand-${brand}`, region, params: { brands_tags: brand, page: '1' } });
    }
  }
  q.push({ label: 'brand-danone-eg', region: 'egypt', params: { brands_tags: 'danone', countries_tags_en: 'egypt', page: '1' } });
  return q;
}

function loadMigrationBarcodes(include0009 = false) {
  const out = new Set();
  const paths = include0009 ? [SEED_0007_PATH, SEED_0009_PATH, SEED_0012_PATH] : [SEED_0007_PATH, SEED_0012_PATH];
  for (const p of paths) {
    if (!fs.existsSync(p)) continue;
    const txt = fs.readFileSync(p, 'utf8');
    for (const m of txt.matchAll(/\('(\d{8,14})'/g)) out.add(m[1]);
  }
  return out;
}

function loadProtectedSeededBarcodes() {
  return loadMigrationBarcodes(false);
}

function selectBalancedTopSkus(allCandidates, maxTotal = 2000) {
  if (allCandidates.length <= maxTotal) {
    return allCandidates.sort((a, b) => b.quality_score - a.quality_score || a.barcode.localeCompare(b.barcode));
  }
  const byRegion = { egypt: [], gulf: [], levant: [], maghreb: [] };
  for (const item of allCandidates) {
    for (const r of item.regions) {
      if (byRegion[r]) byRegion[r].push(item);
    }
  }
  for (const r of Object.keys(byRegion)) {
    byRegion[r].sort((a, b) => b.quality_score - a.quality_score || a.barcode.localeCompare(b.barcode));
  }
  // Guarantee proportional regional floors before filling remaining slots globally
  const pickedMap = new Map();
  const quotas = { egypt: 550, gulf: 700, levant: 250, maghreb: 500 };
  for (const [reg, quota] of Object.entries(quotas)) {
    let added = 0;
    for (const item of byRegion[reg]) {
      if (added >= quota || pickedMap.size >= maxTotal) break;
      if (!pickedMap.has(item.barcode)) {
        pickedMap.set(item.barcode, item);
        added++;
      }
    }
  }
  const sortedAll = [...allCandidates].sort((a, b) => b.quality_score - a.quality_score || a.barcode.localeCompare(b.barcode));
  for (const item of sortedAll) {
    if (pickedMap.size >= maxTotal) break;
    if (!pickedMap.has(item.barcode)) pickedMap.set(item.barcode, item);
  }
  return [...pickedMap.values()].sort((a, b) => b.quality_score - a.quality_score || a.barcode.localeCompare(b.barcode));
}

function buildCuratedSeededEntries() {
  if (!fs.existsSync(V5_SOURCES_PATH)) return [];
  const src = JSON.parse(fs.readFileSync(V5_SOURCES_PATH, 'utf8'));
  return (src.gap_4_halal_supermarket_barcodes || []).map(s => {
    const mkt = String(s.market || '').toLowerCase();
    const regions = mkt.includes('egypt')
      ? ['egypt']
      : (mkt.includes('ksa') || mkt.includes('uae') || mkt.includes('gcc'))
        ? ['gulf']
        : ['egypt', 'gulf'];
    return {
      barcode: s.ean13,
      name_ar: s.ar || null,
      name_en: s.en,
      brand: s.brand_en || s.brand_ar || null,
      regions,
      serving_size_grams: Number(s.serving?.size || 100),
      serving_label: `${s.serving?.size || 100} ${s.serving?.unit || 'g'}`,
      values_per_100g: {
        energy: Number(s.per_100?.kcal || 0),
        protein: Number(s.per_100?.prot || 0),
        carbs: Number(s.per_100?.carb || 0),
        fat: Number(s.per_100?.fat || 0),
        fiber: s.per_100?.fib ?? 0,
        saturated: s.per_100?.sfa ?? 0,
        sodium: s.per_100?.na_mg ?? 0,
        sugars: s.per_100?.sug ?? 0,
        ...(s.inorg_p_add ? { inorganicPhosphorusAdditive: true } : {})
      },
      provenance: 'seeded_reference'
    };
  });
}

function writeMigration0014(sqlItems) {
  const header = [
    '-- CuraFit Migration 0014: Curated Label v6 & Atwater-Validated Open Food Facts MENA Supermarket Barcodes (ODbL)',
    '-- Uses INSERT OR IGNORE so existing lab-verified seeded_reference rows from 0007/0012 remain untouched.'
  ].join('\n');
  const stmts = [];
  const batchSize = 150;
  for (let i = 0; i < sqlItems.length; i += batchSize) {
    const batch = sqlItems.slice(i, i + batchSize);
    const valuesRows = batch.map(item => {
      const jsonVals = JSON.stringify(item.values_per_100g);
      const prov = item.provenance || 'openfoodfacts';
      return `  (${sqlStr(item.barcode)}, ${sqlStr(item.name_ar)}, ${sqlStr(item.name_en)}, ${sqlStr(item.brand)}, ${Number(item.serving_size_grams)}, ${sqlStr(item.serving_label)}, ${sqlStr(jsonVals)}, ${sqlStr(prov)}, NULL, '2026-12-07T00:00:00.000Z')`;
    }).join(',\n');
    const stmt = `INSERT OR IGNORE INTO food_barcodes (barcode, name_ar, name_en, brand, serving_size_grams, serving_label, values_per_100g_json, provenance, submitted_by_user_id, created_at) VALUES\n${valuesRows};`;
    stmts.push(i === 0 ? `${header}\n${stmt}` : stmt);
  }
  fs.writeFileSync(OUT_SQL_PATH, stmts.join('\n--> statement-breakpoint\n') + '\n', 'utf8');

  const journal = JSON.parse(fs.readFileSync(JOURNAL_PATH, 'utf8'));
  const entries = Array.isArray(journal.entries) ? journal.entries : [];
  if (!entries.some(e => e.tag === '0014_mena_barcodes_v6')) {
    entries.push({
      idx: entries.length,
      version: '6',
      when: Date.now(),
      tag: '0014_mena_barcodes_v6',
      breakpoints: true
    });
    journal.entries = entries;
    fs.writeFileSync(JOURNAL_PATH, JSON.stringify(journal, null, 2) + '\n', 'utf8');
  }
}

function writeMigration0015(identities) {
  const createStmt = [
    '-- CuraFit Migration 0015: Verified Egypt/MENA Barcode Shelf Identities & Phosphate Flags (868 SKUs)',
    'CREATE TABLE IF NOT EXISTS barcode_identities (barcode TEXT PRIMARY KEY, name_ar TEXT NOT NULL, name_en TEXT NOT NULL, brand TEXT, category TEXT NOT NULL, regions_json TEXT NOT NULL DEFAULT \'[]\', unit_basis TEXT NOT NULL DEFAULT \'100g\', inorganic_phosphorus_additive INTEGER NOT NULL DEFAULT 0, inorganic_phosphorus_suspected INTEGER NOT NULL DEFAULT 0, has_verified_nutrition INTEGER NOT NULL DEFAULT 0);'
  ].join('\n');
  const stmts = [createStmt];
  const batchSize = 150;
  for (let i = 0; i < identities.length; i += batchSize) {
    const batch = identities.slice(i, i + batchSize);
    const valuesRows = batch.map(item => {
      const regJson = JSON.stringify(Array.isArray(item.regions) ? item.regions : []);
      return `  (${sqlStr(item.barcode)}, ${sqlStr(item.name_ar)}, ${sqlStr(item.name_en)}, ${sqlStr(item.brand)}, ${sqlStr(item.category || 'general')}, ${sqlStr(regJson)}, ${sqlStr(item.unit_basis || '100g')}, ${item.inorganic_phosphorus_additive ? 1 : 0}, ${item.inorganic_phosphorus_suspected ? 1 : 0}, ${item.has_verified_nutrition ? 1 : 0})`;
    }).join(',\n');
    stmts.push(`INSERT OR IGNORE INTO barcode_identities (barcode, name_ar, name_en, brand, category, regions_json, unit_basis, inorganic_phosphorus_additive, inorganic_phosphorus_suspected, has_verified_nutrition) VALUES\n${valuesRows};`);
  }
  fs.writeFileSync(OUT_IDENTITIES_SQL_PATH, stmts.join('\n--> statement-breakpoint\n') + '\n', 'utf8');

  const journal = JSON.parse(fs.readFileSync(JOURNAL_PATH, 'utf8'));
  const entries = Array.isArray(journal.entries) ? journal.entries : [];
  if (!entries.some(e => e.tag === '0015_barcode_identities_v6')) {
    entries.push({
      idx: entries.length,
      version: '6',
      when: Date.now(),
      tag: '0015_barcode_identities_v6',
      breakpoints: true
    });
    journal.entries = entries;
    fs.writeFileSync(JOURNAL_PATH, JSON.stringify(journal, null, 2) + '\n', 'utf8');
  }
}

export function parseDoc4BarcodesText(rawTxt) {
  const jsonMatch = rawTxt.match(/\{\s*"schema_version":\s*"2026\.12-barcodes-v6"[\s\S]*?\n\}/);
  if (!jsonMatch) {
    throw new Error('Doc 4 missing schema_version "2026.12-barcodes-v6" Tier-1 JSON block');
  }
  const tier1Payload = JSON.parse(jsonMatch[0]);
  const tier1Items = Array.isArray(tier1Payload.items) ? tier1Payload.items : [];
  if (tier1Items.length !== 29) {
    throw new Error(`Expected exactly 29 Tier-1 items in Doc 4, got ${tier1Items.length}`);
  }

  const seenBarcodes = new Set();
  for (const item of tier1Items) {
    const code = String(item.barcode || '').trim();
    if (!isValidGs1(code)) throw new Error(`Invalid GS1 checksum in Doc 4 Tier-1: ${code}`);
    if (seenBarcodes.has(code)) throw new Error(`Duplicate barcode in Doc 4 Tier-1: ${code}`);
    if (isForbiddenNonHalalItem({ ...item, aliases: item.brand ? [item.brand] : [] })) {
      throw new Error(`Non-Halal item in Doc 4 Tier-1: ${code} ${item.name_en}`);
    }
    seenBarcodes.add(code);
  }

  const afterJson = rawTxt.slice(jsonMatch.index + jsonMatch[0].length);
  const lines = afterJson.split(/\r?\n/);
  const tier2Items = [];
  let curCatNum = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (/^توصيات هندسة البيانات/.test(line)) break;
    const catMatch = line.match(/^الفئة\s+(\d+):/);
    if (catMatch) {
      curCatNum = Number(catMatch[1]);
      continue;
    }
    if (curCatNum && /^\d{8,14}$/.test(line)) {
      const code = line;
      const nameAr = cleanText(lines[i + 1] || '', 160);
      const rawNameEn = (lines[i + 2] || '').trim();
      i += 2;
      if (!isValidGs1(code)) throw new Error(`Invalid GS1 checksum in Doc 4 Tier-2: ${code}`);
      if (seenBarcodes.has(code)) throw new Error(`Duplicate barcode in Doc 4 Tier-2: ${code}`);
      seenBarcodes.add(code);

      const category = DOC4_TIER2_CATEGORIES[curCatNum] || 'general';
      let unitBasis = (curCatNum === 1 || curCatNum === 7) ? '100ml' : '100g';
      if (/\[100g\]/i.test(rawNameEn)) unitBasis = '100g';
      else if (/\[100ml\]/i.test(rawNameEn)) unitBasis = '100ml';

      const inorganicPhosphorusAdditive = /\[P\+\]/.test(rawNameEn);
      const inorganicPhosphorusSuspected = /\[P\?\]/.test(rawNameEn);
      const nameEn = cleanText(
        rawNameEn
          .replace(/\[P\+\]/g, ' ')
          .replace(/\[P\?\]/g, ' ')
          .replace(/\[100g\]/gi, ' ')
          .replace(/\[100ml\]/gi, ' '),
        160
      );
      if (!nameAr || !nameEn) {
        throw new Error(`Missing bilingual name for Doc 4 Tier-2 barcode ${code}`);
      }
      if (isForbiddenNonHalalItem({ name_ar: nameAr, name_en: nameEn })) {
        throw new Error(`Non-Halal item in Doc 4 Tier-2: ${code} ${nameEn}`);
      }
      tier2Items.push({
        barcode: code,
        name_ar: nameAr,
        name_en: nameEn,
        category,
        regions: inferRegions(code, [], 'egypt'),
        unit_basis: unitBasis,
        inorganic_phosphorus_additive: inorganicPhosphorusAdditive,
        inorganic_phosphorus_suspected: inorganicPhosphorusSuspected
      });
    }
  }

  if (tier2Items.length !== 839) {
    throw new Error(`Expected exactly 839 Tier-2 items in Doc 4, got ${tier2Items.length}`);
  }
  return { tier1Items, tier2Items };
}

async function fetchOffByCodesBatch(codes) {
  const qs = new URLSearchParams({
    code: codes.join(','),
    fields: FIELDS,
    page_size: '50'
  });
  const url = `https://world.openfoodfacts.org/api/v2/search?${qs.toString()}`;
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: AbortSignal.timeout(15000)
      });
      const ct = res.headers.get('content-type') || '';
      if (res.ok && ct.includes('json')) {
        const data = await res.json();
        return Array.isArray(data?.products) ? data.products : [];
      }
      lastErr = new Error(`HTTP ${res.status} (${ct})`);
    } catch (err) {
      lastErr = err;
    }
    if (attempt < 3) await sleep(1000 * attempt);
  }
  throw lastErr;
}

function normalizeDoc4Tier1Record(item, provenance, extraRegions = []) {
  const rawV = item.values_per_100g || {};
  const valuesPer100g = {
    energy: Math.round(Number(rawV.energy)),
    protein: r1(rawV.protein),
    carbs: r1(rawV.carbs),
    fat: r1(rawV.fat)
  };
  for (const k of ['fiber', 'saturated', 'sugars', 'iron']) {
    if (rawV[k] != null && Number.isFinite(Number(rawV[k])) && Number(rawV[k]) >= 0) {
      valuesPer100g[k] = r1(rawV[k]);
    }
  }
  for (const k of ['sodium', 'potassium', 'phosphorus']) {
    if (rawV[k] != null && Number.isFinite(Number(rawV[k])) && Number(rawV[k]) >= 0) {
      valuesPer100g[k] = Math.round(Number(rawV[k]));
    }
  }
  if (item.inorganicPhosphorusAdditive === true) {
    valuesPer100g.inorganicPhosphorusAdditive = true;
  }

  const regions = [...new Set([...inferRegions(item.barcode, [], 'egypt'), ...extraRegions])];
  const servingSizeGrams = Number(item.serving_size_grams) > 0 ? Number(item.serving_size_grams) : 100;
  return {
    barcode: String(item.barcode).trim(),
    name_ar: item.name_ar,
    name_en: item.name_en,
    brand: item.brand || null,
    regions,
    serving_size_grams: servingSizeGrams,
    serving_label: item.serving_label_en || item.serving_label_ar || `${servingSizeGrams} g`,
    serving_label_ar: item.serving_label_ar || null,
    serving_label_en: item.serving_label_en || null,
    unit_basis: item.unit_basis || '100g',
    allergens: Array.isArray(item.allergens) ? item.allergens : [],
    confidence: item.confidence || 'high',
    values_per_100g: valuesPer100g,
    provenance
  };
}

export async function runDoc4Merge(doc4TxtPath = DEFAULT_DOC4_TXT_PATH) {
  if (!fs.existsSync(OUT_JSON_PATH)) {
    throw new Error(`Missing existing ${OUT_JSON_PATH}; run full OFF harvest first.`);
  }
  const existingArtifact = JSON.parse(fs.readFileSync(OUT_JSON_PATH, 'utf8'));
  const rawTxt = fs.readFileSync(doc4TxtPath, 'utf8');
  const { tier1Items, tier2Items } = parseDoc4BarcodesText(rawTxt);

  const archivePayload = {
    schema_version: '2026.12-barcodes-doc4-v6',
    generated_at: new Date().toISOString(),
    source_document: 'https://docs.google.com/document/d/1gLMkhWD0Fl-qmaTrZ15mZXx58Y7AcwlyzAtnobamRqY/edit?usp=drivesdk',
    counts: {
      total: tier1Items.length + tier2Items.length,
      tier1_nutrition_verified: tier1Items.length,
      tier2_identities: tier2Items.length
    },
    tier1_items: tier1Items,
    tier2_items: tier2Items
  };
  fs.mkdirSync(path.dirname(DOC4_ARCHIVE_PATH), { recursive: true });
  fs.writeFileSync(DOC4_ARCHIVE_PATH, JSON.stringify(archivePayload, null, 2) + '\n', 'utf8');

  const protectedSeeded = loadProtectedSeededBarcodes();
  const dbExistingBarcodes = loadMigrationBarcodes(true);
  const byBarcode = new Map();
  for (const b of (existingArtifact.barcodes || [])) {
    if (b.provenance !== 'seeded_reference' && DOC4_OFF_ANOMALY_DENYLIST.has(b.barcode)) continue;
    byBarcode.set(b.barcode, b);
  }

  // Enrich overlapping Tier-2 barcodes already present in barcodes-mena-v6.json
  const tier2ByCode = new Map(tier2Items.map(x => [x.barcode, x]));
  let tier2ExistingEnriched = 0;
  const missingTier2 = [];
  for (const t2 of tier2Items) {
    const existing = byBarcode.get(t2.barcode);
    if (existing) {
      existing.name_ar = t2.name_ar;
      if (t2.name_en) existing.name_en = t2.name_en;
      if (t2.inorganic_phosphorus_additive) {
        existing.values_per_100g = { ...existing.values_per_100g, inorganicPhosphorusAdditive: true };
      }
      if (!existing.regions.includes('egypt') && t2.regions.includes('egypt')) {
        existing.regions = [...new Set([...existing.regions, 'egypt'])];
      }
      tier2ExistingEnriched++;
    } else if (!protectedSeeded.has(t2.barcode) && !DOC4_OFF_ANOMALY_DENYLIST.has(t2.barcode)) {
      missingTier2.push(t2);
    }
  }

  // Targeted OFF v2 bulk lookup (?code= singular) for remaining Tier-2 barcodes
  let tier2OffPromoted = 0;
  const batchSize = 25;
  const totalBatches = Math.ceil(missingTier2.length / batchSize);
  for (let i = 0; i < missingTier2.length; i += batchSize) {
    const batch = missingTier2.slice(i, i + batchSize);
    try {
      const products = await fetchOffByCodesBatch(batch.map(b => b.barcode));
      for (const raw of products) {
        const code = String(raw?.code || '').trim();
        const t2 = tier2ByCode.get(code);
        if (!t2 || DOC4_OFF_ANOMALY_DENYLIST.has(code) || protectedSeeded.has(code)) continue;
        const normalized = normalizeOpenFoodFactsProduct(raw, t2.regions[0] || 'egypt');
        if (!normalized) continue;
        normalized.name_ar = t2.name_ar;
        normalized.name_en = t2.name_en;
        normalized.regions = [...new Set([...normalized.regions, ...t2.regions])];
        if (t2.inorganic_phosphorus_additive) {
          normalized.values_per_100g.inorganicPhosphorusAdditive = true;
        }
        if (!byBarcode.has(code)) {
          byBarcode.set(code, {
            barcode: normalized.barcode,
            name_ar: normalized.name_ar,
            name_en: normalized.name_en,
            brand: normalized.brand,
            regions: normalized.regions,
            serving_size_grams: normalized.serving_size_grams,
            serving_label: normalized.serving_label,
            values_per_100g: normalized.values_per_100g,
            provenance: 'openfoodfacts'
          });
          tier2OffPromoted++;
        }
      }
    } catch (err) {
      console.warn(`[doc4-off batch ${Math.floor(i / batchSize) + 1}/${totalBatches}] skipped (${err.message})`);
    }
    if (i + batchSize < missingTier2.length) await sleep(300);
  }
  console.log(`Doc 4 Tier-2 enrichment: ${tier2ExistingEnriched} existing enriched, ${tier2OffPromoted} promoted via OpenFoodFacts bulk ?code= lookup.`);

  // Merge all 29 Doc 4 Tier-1 clinical SKUs at highest precedence
  for (const item of tier1Items) {
    const prev = byBarcode.get(item.barcode);
    const provenance = protectedSeeded.has(item.barcode) ? 'seeded_reference' : 'curated_label_v6';
    const merged = normalizeDoc4Tier1Record(item, provenance, prev?.regions || []);
    byBarcode.set(item.barcode, merged);
  }

  const allBarcodes = [...byBarcode.values()];
  const seededCount = allBarcodes.filter(b => b.provenance === 'seeded_reference').length;
  const curatedV6Count = allBarcodes.filter(b => b.provenance === 'curated_label_v6').length;
  const offItems = allBarcodes.filter(b => b.provenance === 'openfoodfacts');
  const sqlItems = allBarcodes.filter(b => b.provenance === 'curated_label_v6' || b.provenance === 'openfoodfacts');

  const countsByRegion = { egypt: 0, gulf: 0, levant: 0, maghreb: 0 };
  for (const b of allBarcodes) {
    for (const r of (b.regions || [])) {
      if (Object.hasOwn(countsByRegion, r)) countsByRegion[r]++;
    }
  }

  const identities = [
    ...tier1Items.map(item => {
      const rec = byBarcode.get(item.barcode);
      return {
        barcode: item.barcode,
        name_ar: item.name_ar,
        name_en: item.name_en,
        brand: item.brand || rec?.brand || null,
        category: item.category || 'general',
        regions: rec?.regions || inferRegions(item.barcode, [], 'egypt'),
        unit_basis: item.unit_basis || '100g',
        inorganic_phosphorus_additive: item.inorganicPhosphorusAdditive === true,
        inorganic_phosphorus_suspected: false,
        has_verified_nutrition: true
      };
    }),
    ...tier2Items.map(item => {
      const rec = byBarcode.get(item.barcode);
      return {
        barcode: item.barcode,
        name_ar: item.name_ar,
        name_en: item.name_en,
        brand: rec?.brand || null,
        category: item.category,
        regions: rec?.regions || item.regions,
        unit_basis: item.unit_basis,
        inorganic_phosphorus_additive: item.inorganic_phosphorus_additive,
        inorganic_phosphorus_suspected: item.inorganic_phosphorus_suspected,
        has_verified_nutrition: byBarcode.has(item.barcode) || dbExistingBarcodes.has(item.barcode)
      };
    })
  ];

  const artifact = {
    schema_version: '2026.12-barcodes-mena-v6',
    generated_at: new Date().toISOString(),
    attribution: 'Product nutrition data includes entries sourced from Open Food Facts (ODbL) and CuraFit MENA clinical label audits.',
    counts: {
      total: allBarcodes.length,
      seeded_reference: seededCount,
      curated_label_v6: curatedV6Count,
      openfoodfacts: offItems.length,
      doc4_tier1_merged: tier1Items.length,
      doc4_tier2_existing_enriched: tier2ExistingEnriched,
      doc4_tier2_off_promoted: tier2OffPromoted,
      doc4_identities_total: identities.length,
      by_region: countsByRegion
    },
    barcodes: allBarcodes,
    identities
  };

  fs.writeFileSync(OUT_JSON_PATH, JSON.stringify(artifact, null, 2) + '\n', 'utf8');
  writeMigration0014(sqlItems);
  writeMigration0015(identities);
  console.log(JSON.stringify(artifact.counts, null, 2));
}

export async function runHarvester() {
  const protectedSeeded = loadProtectedSeededBarcodes();
  const queries = buildQueries();
  const byCode = new Map();
  let failedQueries = 0;

  for (let qi = 0; qi < queries.length; qi++) {
    const q = queries[qi];
    try {
      const products = await fetchOffPage(q.params);
      let added = 0;
      for (const raw of products) {
        const rec = normalizeOpenFoodFactsProduct(raw, q.region);
        if (!rec || protectedSeeded.has(rec.barcode)) continue;
        const prev = byCode.get(rec.barcode);
        if (!prev) {
          byCode.set(rec.barcode, rec);
          added++;
        } else {
          prev.regions = [...new Set([...prev.regions, ...rec.regions])];
          if (!prev.name_ar && rec.name_ar) prev.name_ar = rec.name_ar;
          if (!hasLatin(prev.name_en) && hasLatin(rec.name_en)) prev.name_en = rec.name_en;
          if (!prev.brand && rec.brand) prev.brand = rec.brand;
          prev.quality_score = Math.max(prev.quality_score, rec.quality_score);
        }
      }
      if ((qi + 1) % 10 === 0 || added > 0) {
        console.log(`[${qi + 1}/${queries.length}] ${q.label}: +${added} clean (unique so far: ${byCode.size})`);
      }
    } catch (err) {
      failedQueries++;
      console.warn(`[${qi + 1}/${queries.length}] ${q.label} skipped (${err.message})`);
    }
    await sleep(400);
  }

  const selectedOff = selectBalancedTopSkus([...byCode.values()], 2000).map(item => ({
    barcode: item.barcode,
    name_ar: item.name_ar,
    name_en: item.name_en,
    brand: item.brand,
    regions: item.regions,
    serving_size_grams: item.serving_size_grams,
    serving_label: item.serving_label,
    values_per_100g: item.values_per_100g,
    provenance: 'openfoodfacts'
  }));

  const curatedSeeded = buildCuratedSeededEntries();
  const combinedMap = new Map();
  for (const item of curatedSeeded) combinedMap.set(item.barcode, item);
  for (const item of selectedOff) {
    if (!combinedMap.has(item.barcode)) combinedMap.set(item.barcode, item);
  }
  const allBarcodes = [...combinedMap.values()];

  const countsByRegion = { egypt: 0, gulf: 0, levant: 0, maghreb: 0 };
  for (const b of allBarcodes) {
    for (const r of b.regions) {
      if (Object.hasOwn(countsByRegion, r)) countsByRegion[r]++;
    }
  }

  const artifact = {
    schema_version: '2026.12-barcodes-mena-v6',
    generated_at: new Date().toISOString(),
    attribution: 'Product nutrition data includes entries sourced from Open Food Facts (ODbL).',
    counts: {
      total: allBarcodes.length,
      seeded_reference: curatedSeeded.length,
      openfoodfacts: selectedOff.length,
      failed_queries: failedQueries,
      by_region: countsByRegion
    },
    barcodes: allBarcodes
  };

  fs.writeFileSync(OUT_JSON_PATH, JSON.stringify(artifact, null, 2) + '\n', 'utf8');
  writeMigration0014(selectedOff);

  console.log(JSON.stringify(artifact.counts, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--merge-doc4')) {
    const idx = process.argv.indexOf('--merge-doc4');
    const customPath = process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')
      ? process.argv[idx + 1]
      : DEFAULT_DOC4_TXT_PATH;
    runDoc4Merge(customPath);
  } else if (process.argv.includes('--write-identities-sql') && fs.existsSync(OUT_JSON_PATH)) {
    const existing = JSON.parse(fs.readFileSync(OUT_JSON_PATH, 'utf8'));
    const idList = existing.identities || [];
    writeMigration0015(idList);
    console.log(`Wrote drizzle/0015_barcode_identities_v6.sql with ${idList.length} barcode identities.`);
  } else if (process.argv.includes('--rewrite-sql-only') && fs.existsSync(OUT_JSON_PATH)) {
    const existing = JSON.parse(fs.readFileSync(OUT_JSON_PATH, 'utf8'));
    const sqlItems = (existing.barcodes || []).filter(b => b.provenance === 'curated_label_v6' || b.provenance === 'openfoodfacts');
    writeMigration0014(sqlItems);
    console.log(`Rewrote drizzle/0014_mena_barcodes_v6.sql with ${sqlItems.length} barcodes.`);
  } else {
    runHarvester();
  }
}

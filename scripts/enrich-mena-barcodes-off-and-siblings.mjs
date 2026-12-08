import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isValidGs1, passesStrictHalalGate } from './ingest-mena-barcodes-v6.mjs';

const DATA_PATH = resolve('data/barcodes-mena-v6.json');
const MIGRATION_TAG = '0017_mena_barcodes_off_brand_and_sibling_enrichment';
const MIGRATION_PATH = resolve(`drizzle/${MIGRATION_TAG}.sql`);
const JOURNAL_PATH = resolve('drizzle/meta/_journal.json');
const UA = 'CuraFitCatalogResearch/1.0 (contact@curafit.app)';

const r1 = (n) => Math.round(Number(n) * 10) / 10;
const sqlStr = (v) => (v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);

function isAtwaterSane(energy, protein, carbs, fat) {
  if ([energy, protein, carbs, fat].some((v) => v === null || !Number.isFinite(v))) return false;
  if (energy < 0 || energy > 900) return false;
  if (protein < 0 || protein > 100 || carbs < 0 || carbs > 100 || fat < 0 || fat > 100) return false;
  if (protein + carbs + fat > 105) return false;
  if (energy === 0 && (protein > 1 || carbs > 1 || fat > 1)) return false;
  const atwater = protein * 4 + carbs * 4 + fat * 9;
  if (energy > 25 && (atwater <= 0 || Math.abs(energy - atwater) > Math.max(45, energy * 0.25))) return false;
  return true;
}

function parseServingFromName(nameEn) {
  const m = String(nameEn || '').match(/(\d+(?:\.\d+)?)\s*(ml|g|l|kg)\b/i);
  if (!m) return { grams: 100, label: '100 g' };
  const val = Number(m[1]);
  const unit = m[2].toLowerCase();
  let grams = unit === 'l' || unit === 'kg' ? Math.round(val * 1000) : Math.round(val);
  if (grams < 5 || grams > 2000) grams = 100;
  return { grams, label: `${m[1]} ${unit}` };
}

const KNOWN_BRANDS = [
  ['el maleka', ['el-maleka', 'el maleka', 'al-maleka']],
  ['al maleka', ['el-maleka', 'al-maleka']],
  ['el bawadi', ['el-bawadi', 'el bawadi', 'al-bawadi']],
  ['al bawadi', ['el-bawadi', 'al-bawadi']],
  ['el rashidi', ['el-rashidi', 'rashidi-el-mizan']],
  ['el doha', ['el-doha', 'al-doha']],
  ['el arosa', ['el-arosa']],
  ['el shamadan', ['el-shamadan']],
  ['el shamy', ['el-shamy']],
  ['abu auf', ['abu-auf']],
  ['abu el sid', ['abu-el-sid']],
  ['wadi food', ['wadi-food']],
  ['obour land', ['obour-land', 'obourland']],
  ['obourland', ['obourland', 'obour-land']],
  ['dina farms', ['dina-farms']],
  ['al shifa', ['al-shifa', 'alshifa']],
  ['alshifa', ['al-shifa', 'alshifa']],
  ['halwani bros', ['halwani-bros', 'halwani']],
  ['green land', ['greenland', 'green-land']],
  ['greenland', ['greenland', 'green-land']],
  ['big chips', ['big-chips']],
  ['al marai', ['almarai']],
  ['almarai', ['almarai']],
  ['la vache qui rit', ['la-vache-qui-rit']],
  ['bisco misr', ['bisco-misr']],
  ['spiro spathis', ['spiro-spathis']],
  ['ahmad tea', ['ahmad-tea']],
  ['rio mare', ['rio-mare']],
  ['coca cola', ['coca-cola']],
  ['kiri', ['kiri']],
  ['puck', ['puck']],
  ['lurpak', ['lurpak']],
  ['nescafe', ['nescafe']],
  ['lipton', ['lipton']],
  ['heinz', ['heinz']],
  ['americana', ['americana']],
  ['atyab', ['atyab']],
  ['juhayna', ['juhayna']],
  ['beyti', ['beyti']],
  ['lamar', ['lamar']],
  ['domty', ['domty']],
  ['vitrac', ['vitrac']],
  ['hero', ['hero']],
  ['isis', ['isis']],
  ['imtenan', ['imtenan']],
  ['crystal', ['crystal']],
  ['afya', ['afya']],
  ['rawabi', ['rawabi']],
  ['fern', ['fern']],
  ['corona', ['corona']],
  ['cadbury', ['cadbury']],
  ['galaxy', ['galaxy']],
  ['oreo', ['oreo']],
  ['tiffany', ['tiffany']],
  ['ulker', ['ulker']],
  ['indomie', ['indomie']],
  ['knorr', ['knorr']],
  ['maggi', ['maggi']],
  ['kellogg', ['kellogg-s', 'kelloggs']],
  ['quaker', ['quaker']],
  ['dobella', ['dobella']],
  ['fayrouz', ['fayrouz']],
  ['schweppes', ['schweppes']],
  ['pepsi', ['pepsi']],
  ['chipsy', ['chipsy']],
  ['lays', ['lays']],
  ['doritos', ['doritos']],
  ['cheetos', ['cheetos']],
  ['molto', ['molto']],
  ['todo', ['todo']],
  ['harvest', ['harvest']],
  ['faragello', ['faragello']],
  ['panda', ['panda']],
  ['president', ['president']],
  ['danone', ['danone']],
  ['activia', ['activia']],
  ['nada', ['nada']],
  ['nadec', ['nadec']],
  ['saudia', ['saudia']],
  ['goody', ['goody']],
  ['suntop', ['suntop']],
  ['rani', ['rani']],
  ['barbican', ['barbican']],
  ['alokozay', ['alokozay']],
  ['twinings', ['twinings']],
  ['nestle', ['nestle']],
  ['nutella', ['nutella']],
  ['ferrero', ['ferrero']],
  ['barilla', ['barilla']],
  ['regina', ['regina']],
  ['italiano', ['italiano']],
  ['star', ['star']],
  ['hawa', ['hawa']],
  ['dolphin', ['dolphin']],
  ['sunshine', ['sunshine']],
  ['bekhero', ['juhayna', 'bekhero']]
];

const GENERIC_BRAND_STOP = new Set(['el', 'al', 'the', 'la', 'le', 'abu', 'unknown', 'generic', 'brand']);

function canonicalBrandInfo(item) {
  const bClean = String(item.brand || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const nClean = String(item.name_en || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const combined = `${bClean} ${nClean}`.trim();

  for (const [canon, slugs] of KNOWN_BRANDS) {
    if (bClean === canon || bClean.startsWith(`${canon} `) || nClean.startsWith(`${canon} `) || ` ${combined} `.includes(` ${canon} `)) {
      return { canonical: canon.replace(/\s+/g, '_'), slugs };
    }
  }
  if (bClean && !GENERIC_BRAND_STOP.has(bClean) && bClean.length >= 3) {
    const slug = bClean.replace(/\s+/g, '-');
    return { canonical: bClean.replace(/\s+/g, '_'), slugs: [slug] };
  }
  const tokens = nClean.split(' ').filter(Boolean);
  if (tokens.length >= 2 && (tokens[0] === 'el' || tokens[0] === 'al' || tokens[0] === 'abu')) {
    const two = `${tokens[0]} ${tokens[1]}`;
    return { canonical: two.replace(/\s+/g, '_'), slugs: [two.replace(/\s+/g, '-')] };
  }
  const first = tokens[0] || '';
  if (first && !GENERIC_BRAND_STOP.has(first) && first.length >= 3) {
    return { canonical: first, slugs: [first] };
  }
  return { canonical: 'other', slugs: [] };
}

const FLAVOR_LIST = [
  'mango', 'strawberry', 'banana', 'chocolate', 'cocoa', 'vanilla', 'peach', 'guava', 'apple', 'orange',
  'pineapple', 'cocktail', 'berry', 'blueberry', 'raspberry', 'pomegranate', 'lemon', 'lime', 'mint',
  'cheese', 'kebab', 'tomato', 'chili', 'spicy', 'hot', 'salt', 'vinegar', 'bbq', 'olive', 'zaatar',
  'garlic', 'honey', 'caramel', 'hazelnut', 'pistachio', 'coconut', 'coffee', 'mocha', 'latte',
  'cappuccino', 'espresso', 'cinnamon', 'dates', 'fig', 'apricot', 'almond', 'peanut', 'sesame',
  'lentil', 'fava', 'chickpea', 'tuna', 'chicken', 'beef', 'sausage', 'shrimp', 'smoked', 'barbecue',
  'cream cheese', 'cheddar', 'feta', 'istanbuli', 'baramili', 'basterma', 'mix fruit', 'tropical'
];

const QUALIFIER_LIST = [
  '3 in 1', '3in1', '2 in 1', '2in1', 'mix', 'instant', 'decaf', 'extra', 'dark', 'white',
  'creamy', 'spread', 'cubes', 'triangle', 'triangles', 'sliced', 'shredded', 'solid',
  'greek', 'rayeb', 'zabado', 'bekhero', 'cooking', 'drinking', 'whipping', 'jumbo', 'mini',
  'king', 'kids', 'plus', 'gold', 'light', 'zero', 'diet', 'spicy', 'chili', 'hot',
  'roasted', 'salted', 'unsalted', 'smoked', 'stuffed', 'breaded', 'crispy', 'strips',
  'nuggets', 'burger', 'kofta', 'fava', 'olive', 'olives', 'croissant', 'croissants', 'nectar',
  'juice', 'drink', 'cocktail'
];

const PACK_STOPWORDS = new Set([
  'uht', 'long', 'life', 'pack', 'packs', 'carton', 'family', 'bottle', 'cup', 'tub', 'can', 'jar',
  'pouch', 'tetra', 'box', 'bag', 'pcs', 'piece', 'pieces', 'portions', 'egypt', 'ksa', 'variant',
  'regional', 'with', 'and', 'in', 'the', 'of', 'for', 'style', 'by', 'net', 'weight', 'one'
]);

function normalizeEnString(raw) {
  let s = String(raw || '').toLowerCase();
  s = s.replace(/\b(\d+)\s+in\s+(\d+)\b/gi, '$1in$2');
  s = s.replace(/\b\d+(?:\.\d+)?\s*(ml|l|g|gm|kg|oz|pcs|pc|pack|packs|liter|litre|ltr|sachet|sachets|bags?|pieces|portions)\b/gi, ' ');
  s = s.replace(/\bx\s*\d+\b/gi, ' ');
  s = s.replace(/\b1\s*\+\s*1\b/gi, ' ');
  s = s.replace(/\([^)]*\)/g, ' ');
  s = s
    .replace(/\bhalf[\s-]*(cream|fat)\b/g, ' semi_skimmed ')
    .replace(/\bsemi[\s-]*skimmed?\b/g, ' semi_skimmed ')
    .replace(/\bfull[\s-]*(cream|fat)\b/g, ' full_cream ')
    .replace(/\bwhole[\s-]*milk\b/g, ' full_cream milk ')
    .replace(/\b(fat[\s-]*free|zero[\s-]*fat|skimmed|skim|0%)\b/g, ' skimmed ')
    .replace(/\b(low[\s-]*fat|lite)\b/g, ' low_fat ')
    .replace(/\b(sugar[\s-]*free|no[\s-]*added[\s-]*sugar|no[\s-]*sugar|zero[\s-]*sugar)\b/g, ' zero_sugar ')
    .replace(/\b(natural|classic|original|regular)\b/g, ' plain ')
    .replace(/\bextra[\s-]*virgin\b/g, ' extra_virgin ')
    .replace(/\byoghurt\b/g, ' yogurt ');
  return s.replace(/[^a-z0-9_%\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function normalizeArString(raw) {
  let s = String(raw || '');
  s = s.replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي');
  s = s.replace(/\d+(?:\.\d+)?\s*(مل|لتر|جم|كجم|كيلو|جرام|عبوة|عبوات|باكيت|علبة|زجاجة|كيس|قطعة|قطع)/g, ' ');
  s = s.replace(/[×xX]\s*\d+/g, ' ');
  s = s.replace(/\([^)]*\)/g, ' ');
  s = s.replace(/نصف\s*الدسم/g, 'نصف_دسم').replace(/كامل\s*الدسم/g, 'كامل_دسم').replace(/خالي\s*(?:من\s*)?الدسم/g, 'خالي_دسم');
  s = s.replace(/طبيعي|سادة|كلاسيك/g, 'سادة');
  return s.replace(/[^\u0621-\u064Aa-zA-Z0-9_%\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function buildProductSignature(nameEn, nameAr, brandObj) {
  const enNorm = normalizeEnString(nameEn);
  const arNorm = normalizeArString(nameAr);

  const pctMatch = enNorm.match(/\b(\d+(?:\.\d+)?)\s*%/);
  const fatPct = pctMatch ? Number(pctMatch[1]) : null;

  let fatTier = null;
  if (/\bskimmed\b/.test(enNorm) || /خالي_دسم/.test(arNorm)) fatTier = 'skimmed';
  else if (/\bsemi_skimmed\b/.test(enNorm) || /نصف_دسم/.test(arNorm)) fatTier = 'semi';
  else if (/\blow_fat\b/.test(enNorm) || /قليل\s*الدسم|لايت/.test(arNorm)) fatTier = 'low';
  else if (/\bfull_cream\b/.test(enNorm) || /كامل_دسم/.test(arNorm)) fatTier = 'full';

  let sugarTier = null;
  if (/\bzero_sugar\b/.test(enNorm) || /\bdiet\b/.test(enNorm) || /بدون\s*سكر|دايت|زيرو/.test(arNorm)) sugarTier = 'zero_sugar';

  const flavors = new Set();
  for (const fl of FLAVOR_LIST) {
    if (` ${enNorm} `.includes(` ${fl} `)) flavors.add(fl);
  }
  const qualifiers = new Set();
  for (const q of QUALIFIER_LIST) {
    if (` ${enNorm} `.includes(` ${q} `)) qualifiers.add(q);
  }

  const brandWords = new Set(brandObj.canonical.split('_').filter(Boolean));
  const rawTokens = enNorm.replace(/%/g, ' ').split(' ').filter(Boolean);
  const coreTokens = new Set(
    rawTokens.filter((t) => !brandWords.has(t) && !PACK_STOPWORDS.has(t) && !/^\d+$/.test(t) && t.length >= 2)
  );
  const enKey = [...coreTokens].sort().join(' ');
  const arTokens = new Set(arNorm.replace(/%/g, ' ').split(' ').filter((t) => t.length >= 2));

  return {
    brand: brandObj.canonical,
    fatPct,
    fatTier,
    sugarTier,
    flavors,
    qualifiers,
    coreTokens,
    enKey,
    arTokens
  };
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

function isSafeProductMatch(targetSig, candSig) {
  if (targetSig.brand === 'other' || candSig.brand === 'other') return false;
  if (targetSig.brand !== candSig.brand) return false;
  if ((targetSig.fatPct != null || candSig.fatPct != null) && targetSig.fatPct !== candSig.fatPct) return false;
  if ((targetSig.fatTier || candSig.fatTier) && targetSig.fatTier !== candSig.fatTier) return false;
  if ((targetSig.sugarTier || candSig.sugarTier) && targetSig.sugarTier !== candSig.sugarTier) return false;
  if (!setsEqual(targetSig.flavors, candSig.flavors)) return false;
  if (!setsEqual(targetSig.qualifiers, candSig.qualifiers)) return false;

  if (targetSig.enKey && candSig.enKey && targetSig.enKey === candSig.enKey && targetSig.coreTokens.size >= 2) {
    return true;
  }
  const sim = jaccard(targetSig.coreTokens, candSig.coreTokens);
  let shared = 0;
  for (const t of targetSig.coreTokens) if (candSig.coreTokens.has(t)) shared++;
  if (shared >= 2 && sim >= 0.80) return true;

  if (targetSig.arTokens.size >= 3 && candSig.arTokens.size >= 3 && jaccard(targetSig.arTokens, candSig.arTokens) >= 0.85) {
    return true;
  }
  return false;
}

function extractOffNutrition(product) {
  const n = product?.nutriments;
  if (!n) return null;
  const num = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  let energy = num(n['energy-kcal_100g']);
  if (energy === null && num(n['energy-kj_100g']) !== null) energy = num(n['energy-kj_100g']) / 4.184;
  let protein = num(n.proteins_100g);
  let carbs = num(n.carbohydrates_100g);
  let fat = num(n.fat_100g);
  let scale = 1;
  let mode = '100g';

  if (energy === null || protein === null || carbs === null || fat === null) {
    const sq = num(product.serving_quantity);
    if (sq !== null && sq >= 10 && sq <= 1000) {
      let sKcal = num(n['energy-kcal_serving']);
      if (sKcal === null && num(n['energy-kj_serving']) !== null) sKcal = num(n['energy-kj_serving']) / 4.184;
      const sProt = num(n.proteins_serving);
      const sCarb = num(n.carbohydrates_serving);
      const sFat = num(n.fat_serving);
      if (sKcal !== null && sProt !== null && sCarb !== null && sFat !== null) {
        scale = 100 / sq;
        energy = sKcal * scale;
        protein = sProt * scale;
        carbs = sCarb * scale;
        fat = sFat * scale;
        mode = 'serving';
      }
    }
  }
  if (energy === null || protein === null || carbs === null || fat === null) return null;
  energy = Math.round(energy);
  protein = r1(protein);
  carbs = r1(carbs);
  fat = r1(fat);
  if (!isAtwaterSane(energy, protein, carbs, fat)) return null;

  const values = { energy, protein, carbs, fat };
  const sf = mode === 'serving' ? '_serving' : '_100g';
  const fiber = num(n['fiber' + sf]);
  const sat = num(n['saturated-fat' + sf]);
  const sugars = num(n['sugars' + sf]);
  const sodiumG = num(n['sodium' + sf]);
  if (fiber !== null && fiber >= 0 && fiber * scale <= 100) values.fiber = r1(fiber * scale);
  if (sat !== null && sat >= 0 && sat * scale <= fat + 0.5) values.saturated = r1(sat * scale);
  if (sugars !== null && sugars >= 0 && sugars * scale <= carbs + 0.5) values.sugars = r1(sugars * scale);
  if (sodiumG !== null && sodiumG >= 0 && sodiumG * scale * 1000 <= 30000) values.sodium = Math.round(sodiumG * scale * 1000);
  return values;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchOffBrandProducts(slug) {
  const fields = 'code,product_name,product_name_en,product_name_ar,brands,nutriments,serving_quantity,ingredients_text,categories_tags,labels_tags';
  const url = `https://world.openfoodfacts.org/api/v2/search?brands_tags=${encodeURIComponent(slug)}&page_size=100&fields=${fields}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(9000),
        headers: { 'User-Agent': UA }
      });
      if ((res.status === 503 || res.status === 429) && attempt === 0) {
        await sleep(2500);
        continue;
      }
      if (!res.ok) return { ok: false, status: res.status, items: [] };
      const data = await res.json();
      return { ok: true, status: 200, items: Array.isArray(data?.products) ? data.products : [] };
    } catch (err) {
      if (attempt === 0) {
        await sleep(1500);
        continue;
      }
      return { ok: false, status: err?.name || 'err', items: [] };
    }
  }
  return { ok: false, status: 'retry-exhausted', items: [] };
}

async function runPool(items, concurrency, fn) {
  let idx = 0;
  const results = new Array(items.length);
  async function worker() {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await fn(items[current], current);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

function buildSqlChunks(newBarcodes, enrichedEans) {
  const chunks = [];
  const header = '-- CuraFit Migration 0017: Normalized Sibling & Open Food Facts v2 Brand Bulk Barcode Enrichment\n';
  const rows = newBarcodes.map((b) =>
    `(${sqlStr(b.barcode)}, ${sqlStr(b.name_ar)}, ${sqlStr(b.name_en)}, ${sqlStr(b.brand)}, ${Number(b.serving_size_grams) || 100}, ${sqlStr(b.serving_label)}, ${sqlStr(JSON.stringify(b.values_per_100g))}, ${sqlStr(b.provenance)}, NULL, '2026-12-08T00:00:00.000Z')`
  );
  let cur = [];
  let curBytes = 0;
  for (const row of rows) {
    const rowBytes = Buffer.byteLength(row, 'utf8') + 4;
    if (cur.length > 0 && curBytes + rowBytes > 32000) {
      chunks.push(`INSERT OR IGNORE INTO food_barcodes (barcode, name_ar, name_en, brand, serving_size_grams, serving_label, values_per_100g_json, provenance, submitted_by_user_id, created_at) VALUES\n  ${cur.join(',\n  ')};`);
      cur = [];
      curBytes = 0;
    }
    cur.push(row);
    curBytes += rowBytes;
  }
  if (cur.length > 0) {
    chunks.push(`INSERT OR IGNORE INTO food_barcodes (barcode, name_ar, name_en, brand, serving_size_grams, serving_label, values_per_100g_json, provenance, submitted_by_user_id, created_at) VALUES\n  ${cur.join(',\n  ')};`);
  }
  for (let i = 0; i < enrichedEans.length; i += 200) {
    const slice = enrichedEans.slice(i, i + 200).map(sqlStr).join(', ');
    chunks.push(`UPDATE barcode_identities SET has_verified_nutrition = 1 WHERE barcode IN (${slice});`);
  }
  return header + chunks.join('\n--> statement-breakpoint\n') + '\n';
}

function registerJournalMigration(tag) {
  const journal = JSON.parse(readFileSync(JOURNAL_PATH, 'utf8'));
  if (!journal.entries.some((e) => e.tag === tag)) {
    const nextIdx = Math.max(-1, ...journal.entries.map((e) => e.idx)) + 1;
    journal.entries.push({ idx: nextIdx, version: '6', when: Date.now(), tag, breakpoints: true });
    writeFileSync(JOURNAL_PATH, JSON.stringify(journal, null, 2) + '\n', 'utf8');
  }
}

async function main() {
  const dataset = JSON.parse(readFileSync(DATA_PATH, 'utf8'));
  const existingMap = new Map(dataset.barcodes.map((b) => [b.barcode, b]));
  const missing = dataset.identities.filter((id) => !id.has_verified_nutrition && !existingMap.has(id.barcode) && isValidGs1(id.barcode));
  console.log(`Missing nutrition identities to enrich: ${missing.length}`);

  const knownEntries = dataset.barcodes.map((b) => {
    const brandObj = canonicalBrandInfo(b);
    return { record: b, sig: buildProductSignature(b.name_en, b.name_ar, brandObj) };
  });

  const newlyEnriched = [];
  const enrichedSet = new Set();
  let siblingPass1Hits = 0;
  let offBrandHits = 0;
  let siblingPass2Hits = 0;

  // Pass A: Normalized internal sibling matching against all 2,266 verified barcodes
  for (const item of missing) {
    const brandObj = canonicalBrandInfo(item);
    const targetSig = buildProductSignature(item.name_en, item.name_ar, brandObj);
    const match = knownEntries.find((k) => isSafeProductMatch(targetSig, k.sig));
    if (!match) continue;
    const srv = parseServingFromName(item.name_en);
    const rec = {
      barcode: item.barcode,
      name_ar: item.name_ar,
      name_en: item.name_en,
      brand: item.brand || match.record.brand || null,
      regions: Array.isArray(item.regions) && item.regions.length ? item.regions : (match.record.regions || ['egypt']),
      serving_size_grams: srv.grams,
      serving_label: srv.label,
      values_per_100g: { ...match.record.values_per_100g },
      provenance: 'curated_label_v6'
    };
    newlyEnriched.push(rec);
    enrichedSet.add(item.barcode);
    siblingPass1Hits++;
    console.log(`[hit-sibling-1] ${item.barcode} "${item.name_en}" <= "${match.record.name_en}"`);
  }
  console.log(`[pass-a-done] siblingPass1Hits=${siblingPass1Hits}`);

  // Pass B: Open Food Facts v2 Brand Bulk Search across remaining missing identities
  const stillMissing = missing.filter((m) => !enrichedSet.has(m.barcode));
  const slugToTargets = new Map();
  for (const item of stillMissing) {
    const bInfo = canonicalBrandInfo(item);
    for (const slug of bInfo.slugs) {
      if (!slug || slug.length < 3 || GENERIC_BRAND_STOP.has(slug)) continue;
      if (!slugToTargets.has(slug)) slugToTargets.set(slug, []);
      slugToTargets.get(slug).push({ item, brandObj: bInfo });
    }
  }
  const uniqueSlugs = [...slugToTargets.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([slug]) => slug)
    .slice(0, 60);
  console.log(`[off-brand-search] querying top ${uniqueSlugs.length} brand slugs sequentially (polite 650ms spacing) for ${stillMissing.length} remaining items`);

  const offCandidatesByCanonBrand = new Map();
  let completedSlugs = 0;
  let offRateStreak = 0;
  let offAborted = false;
  const tStart = Date.now();

  await runPool(uniqueSlugs, 1, async (slug) => {
    if (offAborted) {
      completedSlugs++;
      return;
    }
    const res = await fetchOffBrandProducts(slug);
    if (!res.ok) {
      offRateStreak++;
      if (offRateStreak >= 8) {
        offAborted = true;
        console.log(`[off-circuit-breaker] aborted remaining OFF brand queries after ${offRateStreak} consecutive failures (last=${res.status})`);
      }
    } else {
      offRateStreak = 0;
      for (const p of res.items) {
        const vals = extractOffNutrition(p);
        if (!vals) continue;
        const pNameEn = p.product_name_en || p.product_name || '';
        const pNameAr = p.product_name_ar || '';
        const pBrand = p.brands || slug.replace(/-/g, ' ');
        if (!passesStrictHalalGate(p, pNameAr, pNameEn, pBrand)) continue;
        const bInfo = canonicalBrandInfo({ brand: pBrand, name_en: pNameEn });
        const sig = buildProductSignature(pNameEn, pNameAr, bInfo);
        if (!offCandidatesByCanonBrand.has(bInfo.canonical)) offCandidatesByCanonBrand.set(bInfo.canonical, []);
        offCandidatesByCanonBrand.get(bInfo.canonical).push({
          code: p.code ? String(p.code).trim() : null,
          nameEn: pNameEn,
          nameAr: pNameAr,
          brand: pBrand,
          values: vals,
          sig
        });
      }
    }
    completedSlugs++;
    if (completedSlugs % 10 === 0 || completedSlugs === uniqueSlugs.length) {
      const pct = Math.round((completedSlugs / Math.max(1, uniqueSlugs.length)) * 100);
      console.log(`[progress-off] ${completedSlugs}/${uniqueSlugs.length} brands (${pct}%) | cachedOffBrands=${offCandidatesByCanonBrand.size} | elapsed=${Math.round((Date.now() - tStart) / 1000)}s`);
    }
    if (!offAborted) await sleep(650);
  });

  // Match remaining missing items against harvested OFF brand pools
  for (const item of stillMissing) {
    if (enrichedSet.has(item.barcode)) continue;
    const bInfo = canonicalBrandInfo(item);
    const pool = offCandidatesByCanonBrand.get(bInfo.canonical) || [];
    if (!pool.length) continue;

    // 1. Direct barcode match first
    let picked = pool.find((c) => c.code === item.barcode);
    let matchMode = 'off-direct-code';
    if (!picked) {
      const targetSig = buildProductSignature(item.name_en, item.name_ar, bInfo);
      picked = pool.find((c) => isSafeProductMatch(targetSig, c.sig));
      matchMode = 'off-brand-sig';
    }
    if (!picked) continue;

    const srv = parseServingFromName(item.name_en);
    const rec = {
      barcode: item.barcode,
      name_ar: item.name_ar,
      name_en: item.name_en,
      brand: item.brand || picked.brand || null,
      regions: Array.isArray(item.regions) && item.regions.length ? item.regions : ['egypt'],
      serving_size_grams: srv.grams,
      serving_label: srv.label,
      values_per_100g: picked.values,
      provenance: 'openfoodfacts'
    };
    newlyEnriched.push(rec);
    enrichedSet.add(item.barcode);
    offBrandHits++;
    knownEntries.push({ record: rec, sig: buildProductSignature(rec.name_en, rec.name_ar, bInfo) });
    console.log(`[hit-${matchMode}] ${item.barcode} "${item.name_en}" <= "${picked.nameEn}"`);
  }

  // Pass C: Propagate any newly discovered OFF brand hits to remaining pack-size siblings
  for (const item of missing) {
    if (enrichedSet.has(item.barcode)) continue;
    const bInfo = canonicalBrandInfo(item);
    const targetSig = buildProductSignature(item.name_en, item.name_ar, bInfo);
    const match = knownEntries.find((k) => isSafeProductMatch(targetSig, k.sig));
    if (!match) continue;
    const srv = parseServingFromName(item.name_en);
    const rec = {
      barcode: item.barcode,
      name_ar: item.name_ar,
      name_en: item.name_en,
      brand: item.brand || match.record.brand || null,
      regions: Array.isArray(item.regions) && item.regions.length ? item.regions : (match.record.regions || ['egypt']),
      serving_size_grams: srv.grams,
      serving_label: srv.label,
      values_per_100g: { ...match.record.values_per_100g },
      provenance: match.record.provenance || 'openfoodfacts'
    };
    newlyEnriched.push(rec);
    enrichedSet.add(item.barcode);
    siblingPass2Hits++;
    console.log(`[hit-sibling-2] ${item.barcode} "${item.name_en}" <= "${match.record.name_en}"`);
  }

  const remainingUnenriched = missing.length - newlyEnriched.length;
  console.log({
    probed: missing.length,
    brandsQueried: completedSlugs,
    siblingPass1Hits,
    offBrandHits,
    siblingPass2Hits,
    totalNewEnriched: newlyEnriched.length,
    remainingUnenriched
  });

  if (newlyEnriched.length === 0) {
    console.log('No new enrichments found; dataset untouched.');
    return;
  }

  dataset.barcodes.push(...newlyEnriched);
  const enrichedEans = newlyEnriched.map((b) => b.barcode);
  for (const id of dataset.identities) {
    if (enrichedSet.has(id.barcode)) id.has_verified_nutrition = true;
  }
  dataset.generated_at = new Date().toISOString();
  dataset.counts.total = dataset.barcodes.length;
  dataset.counts.curated_label_v6 = dataset.barcodes.filter((b) => b.provenance === 'curated_label_v6').length;
  dataset.counts.openfoodfacts = dataset.barcodes.filter((b) => b.provenance === 'openfoodfacts').length;
  dataset.counts.seeded_reference = dataset.barcodes.filter((b) => b.provenance === 'seeded_reference').length;

  writeFileSync(DATA_PATH, JSON.stringify(dataset, null, 2) + '\n', 'utf8');
  writeFileSync(MIGRATION_PATH, buildSqlChunks(newlyEnriched, enrichedEans), 'utf8');
  registerJournalMigration(MIGRATION_TAG);
  console.log(`Updated ${DATA_PATH} (total=${dataset.counts.total}) and wrote ${MIGRATION_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

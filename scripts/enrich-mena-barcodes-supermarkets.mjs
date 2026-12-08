import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isValidGs1, passesStrictHalalGate } from './ingest-mena-barcodes-v6.mjs';

const DATA_PATH = resolve('data/barcodes-mena-v6.json');
const MIGRATION_PATH = resolve('drizzle/0016_mena_barcodes_supermarket_enrichment.sql');
const JOURNAL_PATH = resolve('drizzle/meta/_journal.json');
const UA = 'CuraFitCatalogResearch/1.0 (contact@curafit.app)';

const r1 = (n) => Math.round(Number(n) * 10) / 10;
const sqlStr = (v) => (v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
const decodeText = (v) => (v == null ? null : String(v).replace(/\s+/g, ' ').trim() || null);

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

function extractNextFText(html) {
  let out = '';
  const re = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    try {
      out += JSON.parse('"' + m[1] + '"');
    } catch {}
  }
  return out;
}

function parseNumUnit(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (/^less than\s*<?\s*1/i.test(s) || /^trace/i.test(s)) return { value: 0, unit: 'g' };
  const m = s.match(/(\d+(?:\.\d+)?)\s*(kcal|kj|mg|mcg|ug|g|ml|l)?/i);
  if (!m) return null;
  return { value: Number(m[1]), unit: (m[2] || '').toLowerCase() };
}

function parsePortionBaseGrams(portionStr) {
  if (!portionStr) return 100;
  const s = String(portionStr).trim();
  if (/\b100\s*(g|gm|ml)\b/i.test(s) || /per\s*100\s*(g|gm|ml)?\b/i.test(s)) return 100;
  const m = s.match(/(\d+(?:\.\d+)?)\s*(g|gm|ml)\b/i);
  if (!m) return null;
  const val = Number(m[1]);
  return val >= 10 && val <= 500 ? val : null;
}

function extractCarrefourProductPath(host, text) {
  const prefix = host.includes('carrefourksa') ? '/mafsau/en/' : '/mafegy/en/';
  const re = new RegExp(`${prefix.replace(/\//g, '\\/')}[^\\s"'<>\\\\]+\\/p\\/\\d+`);
  const m = text.match(re);
  return m ? m[0] : null;
}

function extractCarrefourNutrition(html, barcode) {
  const nextText = extractNextFText(html);
  const full = nextText + '\n' + html;
  if (!full.includes(barcode)) return null;

  const map = new Map();
  const fre = /\{"featureKey":"([^"]+)","featureValue":"([^"]*)"\}|\{"[^"]+":"[^"]*","featureKey":"([^"]+)","featureValue":"([^"]*)"\}/g;
  let fm;
  while ((fm = fre.exec(nextText)) !== null) {
    const key = fm[1] || fm[3];
    const val = fm[2] ?? fm[4];
    if (key && val != null && !map.has(key.toLowerCase())) {
      map.set(key.toLowerCase(), String(val).trim());
    }
  }
  if (map.size === 0) return null;

  const portionRaw = map.get('per100portiontype') || map.get('portiontype') || map.get('servingsize') || '100 g';
  const baseGrams = parsePortionBaseGrams(portionRaw);
  if (!baseGrams) return null;
  const scale = 100 / baseGrams;

  const getScaled = (keys, targetUnit = 'g') => {
    for (const k of keys) {
      const parsed = parseNumUnit(map.get(k));
      if (!parsed || !Number.isFinite(parsed.value)) continue;
      if (parsed === 0) return 0;
      let v = parsed.value;
      if (targetUnit === 'mg' && parsed.unit === 'g') v *= 1000;
      if (targetUnit === 'kcal' && parsed.unit === 'kj') v /= 4.184;
      return r1(v * scale);
    }
    return null;
  };

  let energy = getScaled(['per100energyinkcal', 'per100calories', 'energyinkcal'], 'kcal');
  if (energy === null) {
    const kj = getScaled(['per100energyinkj', 'energyinkj'], 'kj');
    if (kj !== null) energy = Math.round(kj / 4.184);
  } else {
    energy = Math.round(energy);
  }
  const protein = getScaled(['per100protein', 'protein']);
  const carbs = getScaled(['per100carbohydrates', 'per100carbohydrate', 'per100carb', 'carbohydrates']);
  const fat = getScaled(['per100fat', 'per100totalfat', 'fat']);
  if (!isAtwaterSane(energy, protein, carbs, fat)) return null;

  const values = { energy, protein, carbs, fat };
  const fiber = getScaled(['per100dietaryfiber', 'per100fiber', 'fiber']);
  const saturated = getScaled(['per100saturatedfat', 'per100saturates', 'saturatedfat']);
  const sugars = getScaled(['per100sugars', 'per100sugar', 'sugars']);
  let sodium = getScaled(['per100sodium', 'sodium'], 'mg');
  if (sodium === null) {
    const saltG = getScaled(['per100salt', 'salt'], 'g');
    if (saltG !== null && saltG >= 0) sodium = Math.round(saltG * 400);
  } else {
    sodium = Math.round(sodium);
  }
  if (fiber !== null && fiber >= 0 && fiber <= 100) values.fiber = fiber;
  if (saturated !== null && saturated >= 0 && saturated <= 100) values.saturated = saturated;
  if (sugars !== null && sugars >= 0 && sugars <= 100) values.sugars = sugars;
  if (sodium !== null && sodium >= 0 && sodium <= 30000) values.sodium = sodium;
  return values;
}

const blockedHosts = new Set();
const hostFailStreak = new Map();
const hostSuccessCount = new Map();
const MAX_HOST_CONSECUTIVE_FAILS = 8;

function markHostBlockOrFail(host, reason, status = null) {
  if (status === 403 || status === 429) {
    if (!blockedHosts.has(host)) {
      blockedHosts.add(host);
      console.log(`[host-blocked] ${host} status=${status} (${reason})`);
    }
    return;
  }
  const streak = (hostFailStreak.get(host) || 0) + 1;
  hostFailStreak.set(host, streak);
  if (streak >= MAX_HOST_CONSECUTIVE_FAILS && (hostSuccessCount.get(host) || 0) === 0 && !blockedHosts.has(host)) {
    blockedHosts.add(host);
    console.log(`[host-timeout-skip] ${host} reached ${MAX_HOST_CONSECUTIVE_FAILS} consecutive timeouts/errors — skipping remaining probes for this host`);
  }
}

function markHostSuccess(host) {
  hostFailStreak.set(host, 0);
  hostSuccessCount.set(host, (hostSuccessCount.get(host) || 0) + 1);
}

async function probeCarrefourHost(host, item) {
  if (blockedHosts.has(host)) return null;
  const searchBase = host.includes('carrefourksa') ? 'https://www.carrefourksa.com/mafsau/en/v4/search' : 'https://www.carrefouregypt.com/mafegy/en/v4/search';
  const searchUrl = `${searchBase}?keyword=${encodeURIComponent(item.barcode)}`;
  let res;
  try {
    res = await fetch(searchUrl, { signal: AbortSignal.timeout(5000), headers: { 'User-Agent': UA } });
  } catch (err) {
    markHostBlockOrFail(host, err?.name || 'fetch-error');
    return null;
  }
  if (res.status === 403 || res.status === 429) {
    markHostBlockOrFail(host, 'search-rate-limit', res.status);
    return null;
  }
  if (!res.ok) {
    if (res.status >= 500) markHostBlockOrFail(host, `http-${res.status}`);
    else hostFailStreak.set(host, 0);
    return null;
  }
  markHostSuccess(host);
  const sHtml = await res.text();
  const sNext = extractNextFText(sHtml);
  const prodPath = extractCarrefourProductPath(host, sNext + '\n' + sHtml);
  if (!prodPath) return null;

  let pRes;
  try {
    pRes = await fetch(`https://${host}${prodPath}`, { signal: AbortSignal.timeout(5000), headers: { 'User-Agent': UA } });
  } catch (err) {
    markHostBlockOrFail(host, err?.name || 'product-fetch-error');
    return null;
  }
  if (pRes.status === 403 || pRes.status === 429) {
    markHostBlockOrFail(host, 'product-rate-limit', pRes.status);
    return null;
  }
  if (!pRes.ok) {
    if (pRes.status >= 500) markHostBlockOrFail(host, `product-http-${pRes.status}`);
    else hostFailStreak.set(host, 0);
    return null;
  }
  markHostSuccess(host);
  const pHtml = await pRes.text();
  const values = extractCarrefourNutrition(pHtml, item.barcode);
  if (!values) return null;
  if (!passesStrictHalalGate({ product_name: item.name_en }, item.name_ar, item.name_en, item.brand)) return null;
  return { values, sourceHost: host, provenance: 'curated_label_v6' };
}

async function probeOpenFoodFactsServing(item) {
  const fields = 'product_name,product_name_ar,product_name_en,brands,nutriments,serving_quantity,serving_size,ingredients_text,categories_tags,labels_tags';
  const res = await fetch(`https://world.openfoodfacts.org/api/v2/product/${item.barcode}.json?fields=${fields}`, {
    signal: AbortSignal.timeout(5000),
    headers: { 'User-Agent': UA }
  });
  if (!res.ok) return null;
  const payload = await res.json();
  const p = payload?.product;
  const n = p?.nutriments;
  if (payload?.status !== 1 || !p || !n) return null;
  if (!passesStrictHalalGate(p, item.name_ar, item.name_en, item.brand)) return null;

  const num = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  let energy = num(n['energy-kcal_100g']);
  if (energy === null && num(n['energy-kj_100g']) !== null) energy = num(n['energy-kj_100g']) / 4.184;
  let protein = num(n.proteins_100g);
  let carbs = num(n.carbohydrates_100g);
  let fat = num(n.fat_100g);
  let scale = 1;
  let mode = '100g';

  if (energy === null || protein === null || carbs === null || fat === null) {
    const sq = num(p.serving_quantity);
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
  if (fiber !== null && fiber >= 0) values.fiber = r1(fiber * scale);
  if (sat !== null && sat >= 0) values.saturated = r1(sat * scale);
  if (sugars !== null && sugars >= 0) values.sugars = r1(sugars * scale);
  if (sodiumG !== null && sodiumG >= 0) values.sodium = Math.round(sodiumG * scale * 1000);
  return { values, provenance: 'openfoodfacts' };
}

function stripSizeKey(nameEn) {
  return String(nameEn || '').toLowerCase()
    .replace(/\b\d+(?:\.\d+)?\s*(ml|l|g|gm|kg|oz|pcs|pack|packs|liter|litre)\b/gi, ' ')
    .replace(/\bx\s*\d+\b/gi, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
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
  const header = '-- CuraFit Migration 0016: Zero-Token Supermarket (Carrefour EG/KSA), OFF Serving & Sibling Barcode Nutrition Enrichment\n';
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
  console.log(`Missing nutrition identities to probe: ${missing.length}`);

  let cfEgHits = 0, cfKsaHits = 0, offHits = 0, siblingHits = 0;
  let completed = 0;
  const startedAt = Date.now();
  const newlyEnriched = [];

  const logProgress = (force = false) => {
    if (!force && completed % 20 !== 0 && completed !== missing.length) return;
    const pct = missing.length ? Math.round((completed / missing.length) * 100) : 100;
    const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
    console.log(
      `[progress] ${completed}/${missing.length} (${pct}%) | cfEg=${cfEgHits} cfKsa=${cfKsaHits} off=${offHits} | blocked=[${[...blockedHosts].join(',')}] | elapsed=${elapsedSec}s`
    );
  };

  await runPool(missing, 10, async (item) => {
    const regions = Array.isArray(item.regions) ? item.regions : [];
    const primaryHost = item.barcode.startsWith('628') || item.barcode.startsWith('629') || (regions.includes('gulf') && !regions.includes('egypt'))
      ? 'www.carrefourksa.com'
      : 'www.carrefouregypt.com';
    const secondaryHost = primaryHost === 'www.carrefourksa.com' ? 'www.carrefouregypt.com' : 'www.carrefourksa.com';

    let hit = null;
    try { hit = await probeCarrefourHost(primaryHost, item); } catch {}
    if (!hit) {
      try { hit = await probeCarrefourHost(secondaryHost, item); } catch {}
    }
    if (hit) {
      if (hit.sourceHost.includes('carrefouregypt')) cfEgHits++;
      else cfKsaHits++;
      const srv = parseServingFromName(item.name_en);
      console.log(`[hit] ${hit.sourceHost} ${item.barcode} ${item.name_en}`);
      newlyEnriched.push({
        barcode: item.barcode,
        name_ar: item.name_ar,
        name_en: item.name_en,
        brand: item.brand || String(item.name_en || '').split(/\s+/)[0] || null,
        regions: regions.length ? regions : ['egypt'],
        serving_size_grams: srv.grams,
        serving_label: srv.label,
        values_per_100g: hit.values,
        provenance: hit.provenance
      });
      completed++;
      logProgress();
      return;
    }
    try {
      const off = await probeOpenFoodFactsServing(item);
      if (off) {
        offHits++;
        const srv = parseServingFromName(item.name_en);
        console.log(`[hit] openfoodfacts ${item.barcode} ${item.name_en}`);
        newlyEnriched.push({
          barcode: item.barcode,
          name_ar: item.name_ar,
          name_en: item.name_en,
          brand: item.brand || String(item.name_en || '').split(/\s+/)[0] || null,
          regions: regions.length ? regions : ['egypt'],
          serving_size_grams: srv.grams,
          serving_label: srv.label,
          values_per_100g: off.values,
          provenance: off.provenance
        });
      }
    } catch {}
    completed++;
    logProgress();
  });

  const enrichedSet = new Set(newlyEnriched.map((b) => b.barcode));
  const allVerified = [...dataset.barcodes, ...newlyEnriched];
  const byKey = new Map();
  for (const b of allVerified) {
    const k = stripSizeKey(b.name_en);
    const toks = k.split(' ').filter(Boolean);
    if (k.length >= 6 && toks.length >= 2 && !byKey.has(k)) byKey.set(k, b);
  }

  for (const item of missing) {
    if (enrichedSet.has(item.barcode)) continue;
    const k = stripSizeKey(item.name_en);
    const toks = k.split(' ').filter(Boolean);
    if (k.length < 6 || toks.length < 2) continue;
    const sibling = byKey.get(k);
    if (!sibling) continue;
    const sibToks = stripSizeKey(sibling.name_en).split(' ').filter(Boolean);
    if (toks[0] !== sibToks[0]) continue;
    const srv = parseServingFromName(item.name_en);
    siblingHits++;
    enrichedSet.add(item.barcode);
    newlyEnriched.push({
      barcode: item.barcode,
      name_ar: item.name_ar,
      name_en: item.name_en,
      brand: item.brand || sibling.brand || toks[0],
      regions: Array.isArray(item.regions) && item.regions.length ? item.regions : (sibling.regions || ['egypt']),
      serving_size_grams: srv.grams,
      serving_label: srv.label,
      values_per_100g: { ...sibling.values_per_100g },
      provenance: 'curated_label_v6'
    });
  }

  console.log({
    probed: missing.length,
    cfEgHits,
    cfKsaHits,
    offHits,
    siblingHits,
    totalNewEnriched: newlyEnriched.length,
    blockedHosts: [...blockedHosts]
  });

  if (newlyEnriched.length === 0) {
    console.log('No new enrichments found; leaving dataset untouched.');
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
  registerJournalMigration('0016_mena_barcodes_supermarket_enrichment');
  console.log(`Updated ${DATA_PATH} (total=${dataset.counts.total}) and wrote ${MIGRATION_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

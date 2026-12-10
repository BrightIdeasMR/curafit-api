#!/usr/bin/env node
/**
 * Runtime Hygiene & Clean Catalog Guard
 *
 * Enforces two permanent engineering invariants on the CuraFit API server:
 * 1. Zero Arabic or human-language regexes in runtime nutrition/catalog modules
 *    (clean data at the source and drive logic strictly from structured English keys/roles).
 * 2. Zero academic/USDA dataset noise suffixes in active catalog/planning source datasets,
 *    and explicit English `unit_key` on every curated Egyptian food portion.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isForbiddenNonHalalItem, isValidEan13 } from '../ingest-nutrition-enrichment.mjs';
import { getUnitKeyLabels } from '../../nutrition-portion-archetypes.mjs';

function isValidGs1Code(rawCode) {
  const code = String(rawCode || '').trim();
  if (!/^\d{8,14}$/.test(code) || ![8, 12, 13, 14].includes(code.length)) return false;
  if (code.length === 13) return isValidEan13(code);
  const digits = code.split('').map(Number);
  const check = digits.pop();
  let sum = 0;
  for (let i = digits.length - 1, pos = 0; i >= 0; i--, pos++) {
    sum += digits[i] * (pos % 2 === 0 ? 3 : 1);
  }
  return check === (10 - (sum % 10)) % 10;
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const AR_RE = /[\u0600-\u06FF]/;
const REGEX_LITERAL_RE = /\/(?:\\.|[^/\\\r\n])+\/[gimsuy]*/g;
const NEW_REGEXP_RE = /new\s+RegExp\s*\(([^)]+)\)/g;

const RUNTIME_GUARDED_MODULES = [
  'egyptian-component-swaps.mjs',
  'grocery-consolidation.mjs',
  'planner-household.mjs',
  'server/food.mjs',
  'server/food-catalog.mjs',
  'server/nutrition-tools.mjs',
  'scripts/build-catalog-sqlite.mjs'
];

const FORBIDDEN_DATASET_NOISE_RE = /عينة المرجع|عينة الدراسة|الجزء المأكول|المأكول فقط|بالحرارة الجافة|قبل النقع|دون دهون مضافة|من سمسم محمص|ناضج مسلوق بدون ملح|محمص بلا ملح/u;

export function runRuntimeHygieneAudit() {
  const issues = [];

  for (const rel of RUNTIME_GUARDED_MODULES) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) return;
      const matches = [
        ...(line.match(REGEX_LITERAL_RE) || []),
        ...(line.match(NEW_REGEXP_RE) || [])
      ].filter(m => AR_RE.test(m));
      if (matches.length > 0) {
        issues.push(`[ARABIC_RUNTIME_REGEX] ${rel}:${idx + 1} -> ${matches.join(', ')}`);
      }
    });
  }

  const planLib = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/planning-library.json'), 'utf8'));
  for (const ing of Object.values(planLib.ingredients || {})) {
    if (FORBIDDEN_DATASET_NOISE_RE.test(ing.label || '')) {
      issues.push(`[NOISY_LIBRARY_LABEL] data/planning-library.json key=${ing.key} label="${ing.label}"`);
    }
    for (const microKey of ['fiber', 'sodium', 'saturated', 'sugars']) {
      if (ing.values?.[microKey] == null) {
        issues.push(`[NULL_PLANNING_MICRO] data/planning-library.json key=${ing.key} missing ${microKey}`);
      }
    }
  }

  const rawIndex = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/index.json'), 'utf8'));
  for (const item of rawIndex) {
    const display = item.name_presentation?.display_name || item.name || '';
    if (FORBIDDEN_DATASET_NOISE_RE.test(display) || FORBIDDEN_DATASET_NOISE_RE.test(item.name || '')) {
      issues.push(`[NOISY_INDEX_NAME] data/index.json id=${item.id} name="${display}"`);
    }
    if (isForbiddenNonHalalItem(item)) {
      issues.push(`[NON_HALAL_CATALOG_ITEM] data/index.json id=${item.id} name="${item.english || display}"`);
    }
  }

  const curated = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/egyptian-curated-catalog.json'), 'utf8'));
  const curatedAll = [...(curated.buildingBlocks || []), ...(curated.iconicDishes || [])];
  for (const entry of curatedAll) {
    if (FORBIDDEN_DATASET_NOISE_RE.test(entry.name_ar || '')) {
      issues.push(`[NOISY_CURATED_NAME] data/egyptian-curated-catalog.json id=${entry.id} name="${entry.name_ar}"`);
    }
    if (isForbiddenNonHalalItem(entry)) {
      issues.push(`[NON_HALAL_CATALOG_ITEM] data/egyptian-curated-catalog.json id=${entry.id} name="${entry.name_en || entry.name_ar}"`);
    }
    if (!entry.default_portion?.unit_key) {
      issues.push(`[MISSING_UNIT_KEY] data/egyptian-curated-catalog.json id=${entry.id} default_portion missing unit_key`);
    }
    for (const [pIdx, portion] of (entry.portions || []).entries()) {
      if (!portion.unit_key) {
        issues.push(`[MISSING_UNIT_KEY] data/egyptian-curated-catalog.json id=${entry.id} portions[${pIdx}] missing unit_key`);
      }
    }
  }

  const menaV5Path = path.join(ROOT, 'data/mena-clinical-dishes-v5.json');
  if (fs.existsSync(menaV5Path)) {
    const menaV5 = JSON.parse(fs.readFileSync(menaV5Path, 'utf8'));
    for (const dish of (menaV5.dishes || [])) {
      if (isForbiddenNonHalalItem(dish)) {
        issues.push(`[NON_HALAL_CATALOG_ITEM] data/mena-clinical-dishes-v5.json id=${dish.id} name="${dish.name_en || dish.name_ar}"`);
      }
    }
  }

  const unitLabels = getUnitKeyLabels();
  const portionsRegPath = path.join(ROOT, 'data/food-portions-registry.json');
  if (fs.existsSync(portionsRegPath)) {
    const portionsReg = JSON.parse(fs.readFileSync(portionsRegPath, 'utf8'));
    for (const arch of (portionsReg.portionArchetypes || [])) {
      if (!arch.unitKey || !Object.hasOwn(unitLabels, arch.unitKey)) {
        issues.push(`[UNREGISTERED_UNIT_KEY] portionArchetypes id=${arch.id} unitKey="${arch.unitKey}"`);
      }
    }
  }

  const menaV6Path = path.join(ROOT, 'data/mena-adaptive-meals-v6.json');
  if (fs.existsSync(menaV6Path)) {
    const menaV6 = JSON.parse(fs.readFileSync(menaV6Path, 'utf8'));
    for (const meal of (menaV6.meals || [])) {
      if (isForbiddenNonHalalItem(meal)) {
        issues.push(`[NON_HALAL_CATALOG_ITEM] data/mena-adaptive-meals-v6.json id=${meal.id} name="${meal.name_en || meal.name_ar}"`);
      }
      if ((meal.regions || []).includes('saudi_gulf')) {
        issues.push(`[NON_CANONICAL_REGION] data/mena-adaptive-meals-v6.json id=${meal.id} contains saudi_gulf`);
      }
      if (!meal.unit_key || !Object.hasOwn(unitLabels, meal.unit_key)) {
        issues.push(`[MISSING_UNIT_KEY] data/mena-adaptive-meals-v6.json id=${meal.id} unit_key="${meal.unit_key}"`);
      }
    }
  }

  const barcodesV6Path = path.join(ROOT, 'data/barcodes-mena-v6.json');
  if (fs.existsSync(barcodesV6Path)) {
    const barcodesV6 = JSON.parse(fs.readFileSync(barcodesV6Path, 'utf8'));
    for (const bc of (barcodesV6.barcodes || [])) {
      if (!isValidGs1Code(bc.barcode)) {
        issues.push(`[INVALID_BARCODE_GS1] data/barcodes-mena-v6.json barcode=${bc.barcode}`);
      }
      if (isForbiddenNonHalalItem({ ...bc, aliases: bc.brand ? [bc.brand] : [] })) {
        issues.push(`[NON_HALAL_BARCODE] data/barcodes-mena-v6.json barcode=${bc.barcode} name="${bc.name_en || bc.name_ar}"`);
      }
      const v = bc.values_per_100g || {};
      for (const mk of ['energy', 'protein', 'carbs', 'fat']) {
        if (!Number.isFinite(Number(v[mk])) || Number(v[mk]) < 0) {
          issues.push(`[INVALID_BARCODE_MACRO] data/barcodes-mena-v6.json barcode=${bc.barcode} invalid ${mk}`);
        }
      }
    }
    for (const idRow of (barcodesV6.identities || [])) {
      if (!isValidGs1Code(idRow.barcode)) {
        issues.push(`[INVALID_IDENTITY_GS1] data/barcodes-mena-v6.json identity barcode=${idRow.barcode}`);
      }
      if (isForbiddenNonHalalItem({ ...idRow, aliases: idRow.brand ? [idRow.brand] : [] })) {
        issues.push(`[NON_HALAL_IDENTITY] data/barcodes-mena-v6.json identity barcode=${idRow.barcode} name="${idRow.name_en || idRow.name_ar}"`);
      }
    }
  }

  const doc4SourcePath = path.join(ROOT, 'data/sources/curafit-barcodes-doc4-v6.json');
  if (fs.existsSync(doc4SourcePath)) {
    const doc4 = JSON.parse(fs.readFileSync(doc4SourcePath, 'utf8'));
    const t1 = doc4.tier1_items || [];
    const t2 = doc4.tier2_items || [];
    if (t1.length !== 29 || t2.length !== 839) {
      issues.push(`[DOC4_COUNT_MISMATCH] expected 29 tier1 + 839 tier2, got ${t1.length} + ${t2.length}`);
    }
  }

  // Guard active rules and operational docs against retired legacy worker/DB/package identifiers
  const LEGACY_TOKENS = [
    'egypt-nutrition-coach.workers.dev',
    '90fa62f1-7866-4156-ac29-f0aec4814bab',
    '0a6b8bf6-8491-4ca1-95fd-e1c00430e3d0',
    'com.curafit.app'
  ];
  const guardedDocPaths = [
    path.join(ROOT, 'AGENTS.md'),
    path.join(ROOT, '.agent/rules/unified-cloudflare-hosting.md'),
    path.join(ROOT, '.agent/rules/curafit-specialist-and-clinical-contracts.md'),
    path.join(ROOT, 'docs/DEVELOPMENT_WORKFLOW.md'),
    path.join(ROOT, 'docs/DB_MIGRATION_AND_RECOVERY.md'),
    path.join(ROOT, 'docs/MANUAL_SETUP_AND_DEPLOY_CHECKLIST.md'),
    path.join(ROOT, 'docs/KMM_BACKEND_INTEGRATION.md'),
    path.join(ROOT, 'docs/API_REFERENCE.md')
  ];
  for (const docPath of guardedDocPaths) {
    if (!fs.existsSync(docPath)) continue;
    const text = fs.readFileSync(docPath, 'utf8');
    for (const tok of LEGACY_TOKENS) {
      if (text.includes(tok)) {
        issues.push(`[STALE_LEGACY_IDENTIFIER] ${path.relative(ROOT, docPath)} contains retired token "${tok}"`);
      }
    }
  }

  // Guard server/**/*.mjs against hardcoded *.r2.dev origin literals (must resolve via server/catalog-cdn.mjs & env)
  const serverDir = path.join(ROOT, 'server');
  const walkMjs = dir => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walkMjs(full));
      else if (ent.name.endsWith('.mjs')) out.push(full);
    }
    return out;
  };
  for (const abs of walkMjs(serverDir)) {
    const rel = path.relative(ROOT, abs);
    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) return;
      if (/https?:\/\/[^\s'"]*\.r2\.dev/i.test(line)) {
        issues.push(`[HARDCODED_R2_DEV_LITERAL] ${rel}:${idx + 1} contains hardcoded .r2.dev URL; use server/catalog-cdn.mjs`);
      }
    });
  }

  // Guard db/schema.ts table parity against all CREATE TABLE statements in drizzle/*.sql
  const schemaPath = path.join(ROOT, 'db/schema.ts');
  const drizzleDir = path.join(ROOT, 'drizzle');
  if (fs.existsSync(schemaPath) && fs.existsSync(drizzleDir)) {
    const schemaText = fs.readFileSync(schemaPath, 'utf8');
    const sqlFiles = fs.readdirSync(drizzleDir).filter(f => f.endsWith('.sql')).sort();
    const expectedTables = new Set();
    for (const f of sqlFiles) {
      const sql = fs.readFileSync(path.join(drizzleDir, f), 'utf8');
      for (const m of sql.matchAll(/CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"]?([a-zA-Z0-9_]+)[`"]?/gi)) {
        const tbl = m[1];
        if (!tbl.endsWith('_fts') && !tbl.startsWith('__')) expectedTables.add(tbl);
      }
    }
    for (const tbl of expectedTables) {
      if (!schemaText.includes(`'${tbl}'`) && !schemaText.includes(`"${tbl}"`)) {
        issues.push(`[DRIZZLE_SCHEMA_PARITY_MISSING] Table "${tbl}" from drizzle/*.sql is missing in db/schema.ts`);
      }
    }
  }

  // Guard wrangler.jsonc prod/dev catalog bundle consistency
  const wranglerPath = path.join(ROOT, 'wrangler.jsonc');
  if (fs.existsSync(wranglerPath)) {
    const wText = fs.readFileSync(wranglerPath, 'utf8');
    if (wText.includes('catalog-v5.sqlite.gz')) {
      issues.push('[STALE_CATALOG_BUNDLE] wrangler.jsonc still references retired catalog-v5.sqlite.gz');
    }
  }

  return issues;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const issues = runRuntimeHygieneAudit();
  if (issues.length > 0) {
    console.error(`Runtime hygiene check failed with ${issues.length} issue(s):`);
    for (const msg of issues.slice(0, 60)) console.error(`  - ${msg}`);
    if (issues.length > 60) console.error(`  ... and ${issues.length - 60} more.`);
    process.exit(1);
  }
  console.log('Runtime hygiene check passed: 0 Arabic runtime regexes, 0 noisy catalog labels, 100% structured unit_key coverage.');
}

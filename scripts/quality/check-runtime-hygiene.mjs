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
import { isForbiddenNonHalalItem } from '../ingest-nutrition-enrichment.mjs';
import { getUnitKeyLabels } from '../../nutrition-portion-archetypes.mjs';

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

// Deterministic 4-Layer Clinical Rule-Precedence Engine + IDF-DAR Risk Calculator (Report 3 QA-01..QA-25)

/** @type {Readonly<{ CRITICAL: 1, HIGH: 2, MODERATE: 3, STANDARD: 4 }>} */
export const CLINICAL_SEVERITY = Object.freeze({
  CRITICAL: 1,
  HIGH: 2,
  MODERATE: 3,
  STANDARD: 4
});

/** @type {Readonly<Record<number, string>>} */
export const CLINICAL_SEVERITY_LABELS = Object.freeze({
  1: 'SEVERITY_CRITICAL',
  2: 'SEVERITY_HIGH',
  3: 'SEVERITY_MODERATE',
  4: 'SEVERITY_STANDARD'
});

/**
 * @typedef {Object} ClinicalDecision
 * @property {string} code
 * @property {1|2|3|4} severity
 * @property {string} [domain]
 * @property {string} [action]
 * @property {string} [message]
 * @property {Record<string, unknown>} [params]
 */

/**
 * Sorts and resolves clinical decisions under the 4-layer deterministic precedence hierarchy.
 * Lower severity layers (STANDARD=4) can never suppress or override higher layers (CRITICAL=1).
 * @param {ClinicalDecision[]} decisions
 * @returns {{
 *   highestSeverity: number,
 *   highestSeverityLabel: string,
 *   hardStopped: boolean,
 *   ordered: Array<ClinicalDecision & { severityLabel: string }>,
 *   codes: string[]
 * }}
 */
export function evaluateClinicalPrecedence(decisions = []) {
  const deduped = new Map();
  for (const item of decisions) {
    if (!item || !item.code) continue;
    const sev = Number(item.severity);
    const normalizedSev = sev >= 1 && sev <= 4 ? sev : CLINICAL_SEVERITY.STANDARD;
    const existing = deduped.get(item.code);
    if (!existing || normalizedSev < existing.severity) {
      deduped.set(item.code, {
        ...item,
        severity: normalizedSev,
        severityLabel: CLINICAL_SEVERITY_LABELS[normalizedSev] || 'SEVERITY_STANDARD'
      });
    }
  }
  const ordered = [...deduped.values()].sort((a, b) => a.severity - b.severity || String(a.code).localeCompare(String(b.code)));
  const highestSeverity = ordered.length ? ordered[0].severity : CLINICAL_SEVERITY.STANDARD;
  return {
    highestSeverity,
    highestSeverityLabel: CLINICAL_SEVERITY_LABELS[highestSeverity] || 'SEVERITY_STANDARD',
    hardStopped: highestSeverity === CLINICAL_SEVERITY.CRITICAL,
    ordered,
    codes: ordered.map(d => d.code)
  };
}

/**
 * Evaluates Layer-1 acute pre-session clinical hard stops (hypoglycemia, euglycemic/hyperglycemic DKA ketones,
 * hypertensive urgency/crisis, ACSM cardiopulmonary red flags, and obstetric absolute contraindications).
 * @param {{
 *   bloodGlucoseMgDl?: number | null,
 *   bloodKetonesMmolL?: number | null,
 *   ketonesPresent?: boolean,
 *   systolicBp?: number | null,
 *   diastolicBp?: number | null,
 *   acsmSymptoms?: string[],
 *   obstetricContraindications?: string[],
 *   warningSymptoms?: string[],
 *   maternalStatus?: string
 * }} input
 * @returns {{
 *   status: 'clear' | 'caution' | 'stop',
 *   code: string,
 *   reasonCodes: string[],
 *   decisions: Array<ClinicalDecision & { severityLabel: string }>
 * }}
 */
export function evaluatePreSessionAcuteStop(input = {}) {
  /** @type {ClinicalDecision[]} */
  const raw = [];
  const bg = input.bloodGlucoseMgDl != null && String(input.bloodGlucoseMgDl).trim() !== '' ? Number(input.bloodGlucoseMgDl) : null;
  const ketonesMmol = input.bloodKetonesMmolL != null && String(input.bloodKetonesMmolL).trim() !== '' ? Number(input.bloodKetonesMmolL) : null;
  const sys = input.systolicBp != null && String(input.systolicBp).trim() !== '' ? Number(input.systolicBp) : null;
  const dia = input.diastolicBp != null && String(input.diastolicBp).trim() !== '' ? Number(input.diastolicBp) : null;
  const acsm = Array.isArray(input.acsmSymptoms) ? input.acsmSymptoms.filter(Boolean) : [];
  const obstetric = Array.isArray(input.obstetricContraindications) ? input.obstetricContraindications.filter(Boolean) : [];
  const warnSyms = Array.isArray(input.warningSymptoms) ? input.warningSymptoms.filter(Boolean) : [];

  if (sys != null && dia != null && (sys >= 180 || dia >= 110)) {
    raw.push({
      code: 'STOP_EX_BP_180_110_URGENT',
      severity: CLINICAL_SEVERITY.CRITICAL,
      domain: 'cardiovascular',
      action: 'stop_and_seek_care',
      message: 'Resting blood pressure is in the urgent range (>= 180/110 mmHg); pause exercise and seek prompt medical evaluation.'
    });
  }
  if (bg != null && bg < 70) {
    raw.push({
      code: 'STOP_EX_HYPO_70',
      severity: CLINICAL_SEVERITY.CRITICAL,
      domain: 'glycemic',
      action: 'stop_and_treat_hypo',
      message: 'Pre-session blood glucose is below 70 mg/dL; pause training and treat hypoglycemia before rechecking.'
    });
  }
  // Report 3 Layer 1: blood ketones >= 1.5 mmol/L triggers STOP_EX_KETONES_1_5 regardless of glucose (catches euglycemic DKA on SGLT2i)
  if ((ketonesMmol != null && Number.isFinite(ketonesMmol) && ketonesMmol >= 1.5) || (input.ketonesPresent === true && bg != null && bg >= 250)) {
    raw.push({
      code: 'STOP_EX_KETONES_1_5',
      severity: CLINICAL_SEVERITY.CRITICAL,
      domain: 'glycemic',
      action: 'stop_and_seek_care',
      message: 'Elevated blood ketones (>= 1.5 mmol/L) require an immediate workout stop and urgent clinical evaluation for ketoacidosis.'
    });
  }
  if (acsm.length > 0) {
    raw.push({
      code: 'STOP_EX_ACSM_SYMPTOM',
      severity: CLINICAL_SEVERITY.CRITICAL,
      domain: 'cardiopulmonary',
      action: 'stop_and_seek_care',
      message: 'Cardiopulmonary red-flag symptoms require immediate cessation of training and medical clearance.',
      params: { symptoms: acsm }
    });
  }
  if (obstetric.length > 0 || (warnSyms.length > 0 && String(input.maternalStatus || '').startsWith('pregnant'))) {
    raw.push({
      code: 'STOP_EX_OBSTETRIC',
      severity: CLINICAL_SEVERITY.CRITICAL,
      domain: 'obstetric',
      action: 'stop_and_seek_care',
      message: 'Obstetric warning signs require an immediate exercise pause and obstetric clinician clearance.'
    });
  } else if (warnSyms.length > 0) {
    raw.push({
      code: 'STOP_EX_ACSM_SYMPTOM',
      severity: CLINICAL_SEVERITY.CRITICAL,
      domain: 'cardiopulmonary',
      action: 'stop_and_seek_care',
      message: 'Acute warning symptoms require immediate cessation of training and medical evaluation.'
    });
  }

  const resolved = evaluateClinicalPrecedence(raw);
  const status = resolved.hardStopped ? 'stop' : 'clear';
  return {
    status,
    code: resolved.codes[0] || 'PRE_SESSION_CLEAR',
    reasonCodes: resolved.codes,
    decisions: resolved.ordered
  };
}

/**
 * IDF-DAR 2021 + 2026 practical Ramadan fasting risk score calculator for metabolic/renal/maternal profiles.
 * Score <= 3.0 = low/moderate-low; 3.5..6.0 = moderate (requires clinician clearance); > 6.0 = high/very-high (HARD BLOCK).
 * @param {{
 *   diseases?: string[],
 *   maternalStatus?: string,
 *   age?: number | null,
 *   clinicalFlags?: Record<string, unknown>,
 *   labs?: Record<string, unknown>
 * }} input
 * @returns {{
 *   score: number,
 *   riskCategory: 'low' | 'moderate' | 'high',
 *   hardBlocked: boolean,
 *   requiresClearance: boolean,
 *   code: string | null,
 *   factors: Array<{ factor: string, points: number }>
 * }}
 */
export function computeIdfDarRiskScore(input = {}) {
  const diseases = new Set(Array.isArray(input.diseases) ? input.diseases : []);
  const flags = input.clinicalFlags && typeof input.clinicalFlags === 'object' ? input.clinicalFlags : {};
  const labs = input.labs && typeof input.labs === 'object' ? input.labs : {};
  const maternal = String(input.maternalStatus || 'none');
  /** @type {Array<{ factor: string, points: number }>} */
  const factors = [];

  if (diseases.has('diabetes_t1')) factors.push({ factor: 'diabetes_t1', points: 4.5 });
  else if (diseases.has('diabetes_t2') || diseases.has('diabetes')) factors.push({ factor: 'diabetes_t2', points: 1.5 });

  if (flags.insulinTherapy === true || flags.multipleDailyInsulin === true) factors.push({ factor: 'insulin_therapy', points: 3.0 });
  if (flags.sulfonylurea === true) factors.push({ factor: 'sulfonylurea', points: 1.0 });
  if (flags.taking_sglt2_inhibitor === true) factors.push({ factor: 'sglt2_inhibitor', points: 1.0 });
  if (flags.hypoglycemiaUnawareness === true || flags.recentSevereHypo === true || flags.recentDka === true) {
    factors.push({ factor: 'acute_glycemic_history', points: 6.5 });
  }

  const hba1c = labs.hba1cPct != null ? Number(labs.hba1cPct) : null;
  if (hba1c != null && Number.isFinite(hba1c)) {
    if (hba1c > 9.0) factors.push({ factor: 'hba1c_gt_9', points: 2.0 });
    else if (hba1c >= 7.5) factors.push({ factor: 'hba1c_7_5_to_9', points: 1.0 });
  }

  const egfr = labs.egfrMlMin != null ? Number(labs.egfrMlMin) : null;
  const ckdStage = String(flags.ckdStage || '');
  if (ckdStage === 'stage_5d_dialysis' || (egfr != null && egfr < 30)) {
    factors.push({ factor: 'ckd_stage_4_5', points: 6.5 });
  } else if (ckdStage === 'g4_g5' || (egfr != null && egfr < 45)) {
    factors.push({ factor: 'ckd_stage_3b_4', points: 4.0 });
  } else if (diseases.has('kidney')) {
    factors.push({ factor: 'kidney_disease', points: 2.5 });
  }

  if (maternal.startsWith('pregnant')) {
    factors.push({
      factor: 'pregnancy',
      points: (diseases.has('diabetes_t1') || diseases.has('diabetes_t2') || diseases.has('diabetes')) ? 6.5 : 3.5
    });
  } else if (maternal === 'breastfeeding') {
    factors.push({ factor: 'breastfeeding', points: 2.0 });
  }

  if (Number.isFinite(Number(input.age)) && Number(input.age) >= 75) {
    factors.push({ factor: 'advanced_age_75_plus', points: 1.0 });
  }
  if (flags.heavyPhysicalLabor === true) {
    factors.push({ factor: 'heavy_physical_labor', points: 2.0 });
  }

  const score = Math.round(factors.reduce((sum, f) => sum + f.points, 0) * 10) / 10;
  const hardBlocked = score > 6.0;
  const riskCategory = hardBlocked ? 'high' : score >= 3.5 ? 'moderate' : 'low';
  const requiresClearance = hardBlocked || score >= 3.5 || diseases.has('diabetes') || diseases.has('diabetes_t1') || diseases.has('diabetes_t2') || diseases.has('kidney') || maternal !== 'none';
  return {
    score,
    riskCategory,
    hardBlocked,
    requiresClearance,
    code: hardBlocked ? 'BLOCK_FAST_IDFDAR_HIGH' : null,
    factors
  };
}

/**
 * Computes Layer-3 medication-nutrient spacing rules (iron vs tannin tea/coffee >= 2h;
 * levothyroxine vs iron/calcium/soy >= 4h).
 * @param {Record<string, unknown> | null | undefined} profile
 * @returns {Array<{ code: string, minSpacingHours: number, message: string }>}
 */
export function evaluateMedNutrientTiming(profile) {
  const diseases = new Set(Array.isArray(profile?.diseases) ? profile.diseases : []);
  const meds = new Set(Array.isArray(profile?.medications) ? profile.medications.map(m => String(m).toLowerCase()) : []);
  const flags = /** @type {Record<string, unknown>} */ (profile?.clinicalFlags && typeof profile.clinicalFlags === 'object' ? profile.clinicalFlags : {});
  /** @type {Array<{ code: string, minSpacingHours: number, message: string }>} */
  const rules = [];
  const hasIron = meds.has('iron_supplement') || flags.ironSupplement === true || diseases.has('anemia');
  const hasLt4 = meds.has('levothyroxine') || flags.levothyroxine === true || diseases.has('hypothyroid');

  if (hasIron) {
    rules.push({
      code: 'IRON_TANNIN_SPACING_2H',
      minSpacingHours: 2,
      message: 'Separate tea, coffee, or high-calcium dairy by at least 2 hours from iron-rich meals or iron supplements for optimal absorption.'
    });
  }
  if (hasLt4) {
    rules.push({
      code: 'IRON_LEVOTHYROXINE_SPACING_4H',
      minSpacingHours: 4,
      message: 'Take levothyroxine on an empty stomach and separate iron, calcium, or soy-heavy meals by at least 4 hours.'
    });
  }
  return rules;
}

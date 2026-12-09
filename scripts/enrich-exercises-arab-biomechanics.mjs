#!/usr/bin/env node
/**
 * Deterministic 591-Exercise MENA & Biomechanics Enricher (EPIC-05 / BRI-117 / BRI-119)
 *
 * Adds 5 structured attributes to every exercise in data/exercises.json:
 * - panArabSynonyms: Egyptian, Gulf, Levantine & Maghreb Francophone gym search terms
 * - lengthBias: 'lengthened' | 'mid' | 'shortened'
 * - stabilityTier: 'high_machine' | 'medium_supported' | 'low_free'
 * - impactTier: 'low' | 'moderate' | 'high_impact'
 * - loadInputBasis: 'barbell_total' | 'per_hand_dual' | 'unilateral_single' | 'machine_plate_loaded' | 'cable_pulley' | 'stack_pin' | 'assisted_bw' | 'bodyweight'
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveLoadInputBasis } from '../exercise-load.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXERCISES_PATH = path.join(ROOT, 'data/exercises.json');

const PATTERN_LEXICON = {
  horizontal_push: ['بنش', 'بنش مسطح', 'ضغط صدر', 'دفع صدر', 'تفتيح', 'فراشة', 'ضغط', 'بنش برس', 'développé couché', 'écarté', 'pompes', 'pectoraux'],
  vertical_push: ['ضغط كتف', 'أكتاف عالي', 'دفع كتف', 'أرنولد', 'دمبل كتف', 'développé épaules', 'développé militaire', 'épaules'],
  horizontal_pull: ['سحب أرضي', 'تجديف', 'سحب ظهر أفقي', 'منشار ظهر', 'طرمبة ظهر', 'tirage horizontal', 'rowing', 'dos'],
  vertical_pull: ['سحب عالي', 'لات بول داون', 'عقلة', 'سحب ظهر علوي', 'tirage poitrine', 'tirage vertical', 'tractions', 'dorsaux'],
  squat: ['سكوات', 'قرفصاء', 'دفع رجل', 'ليج برس', 'هاك سكوات', 'مقص أمامي', 'squat', 'presse à cuisses', 'quadriceps'],
  lunge: ['لانجز', 'طعن', 'رجل فردي', 'بلغاري', 'خطوة للأمام', 'fentes', 'fente bulgare', 'jambes'],
  hinge: ['ديدليفت', 'رفعة مميتة', 'روماني', 'قطنية', 'سحب خلفي', 'soulevé de terre', 'ischios', 'lombaires'],
  shoulder_abduction: ['رفرفة جانبي', 'جانبي كتف', 'أكتاف جانبي', 'élévations latérales'],
  shoulder_flexion: ['رفرفة أمامي', 'أكتاف أمامي', 'élévations frontales'],
  elbow_flexion: ['باي', 'بايسبس', 'تبادل دمبل', 'همر', 'مطرقة', 'هامر', 'بار زجزاج', 'ارتكاز باي', 'curl biceps', 'curl marteau', 'biceps'],
  elbow_extension: ['تراي', 'ترايسبس', 'حبل تراي', 'مسطرة تراي', 'فرنساوي', 'تراي خلف الرأس', 'غاطس تراي', 'extension triceps', 'barre au front', 'triceps'],
  knee_extension: ['رفرفة أمامي رجل', 'امتداد ركبة', 'أمامي جهاز', 'leg extension', 'quadriceps'],
  knee_flexion: ['خلفي رجل', 'مرجحة خلفي', 'ثني ركبة', 'leg curl', 'ischios'],
  hip_extension: ['هيب ثراست', 'دفع حوض', 'أرداف', 'جلوتس', 'كوبري حوض', 'hip thrust', 'fessiers', 'pont fessier'],
  hip_abduction: ['فتح حوض', 'أرداف جانبي', 'جهاز فتح', 'abduction hanche', 'moyen fessier'],
  hip_adduction: ['ضامة', 'جهاز ضامة', 'تقريب فخذ', 'adduction hanche', 'adducteurs'],
  plantar_flexion: ['سمانة', 'بطات', 'بطة رجل', 'رفع كعب', 'كالفس', 'mollets'],
  scapular_elevation: ['ترابيس', 'رفع كتف', 'شراجز', 'haussements épaules', 'trapèzes'],
  anti_extension: ['بلانك', 'بطن ثابت', 'عجلة بطن', 'رول أوت', 'gainage', 'planche', 'abdos'],
  anti_rotation: ['بالوف بريس', 'تثبيت جذع', 'مائل بطن', 'anti-rotation', 'abdos obliques'],
  anti_lateral_flexion: ['بلانك جانبي', 'حمل حقيبة', 'مقوي خصر', 'gainage latéral'],
  spinal_flexion: ['كرانش', 'طحن بطن', 'بطن', 'توريسو', 'crunch', 'abdos'],
  spinal_extension: ['قطنية', 'تمديد ظهر', 'بانك قطنية', 'سوبرمان', 'lombaires', 'extension dos'],
  rotation: ['تدوير جذع', 'روسيان تويست', 'لف جذع', 'منشار مائل', 'rotation buste', 'obliques'],
  wrist_flexion: ['معصم', 'ريست', 'ساعد أمامي', 'تثبيت قبضة', 'poignets', 'avant-bras'],
  wrist_extension: ['ساعد عكسي', 'بسط معصم', 'avant-bras'],
  hip_flexion: ['رفع ركبة', 'رفع أرجل', 'سفلي بطن', 'relevé de jambes', 'abdos bas'],
  neck_flexion: ['رقبة', 'مقوي رقبة', 'cou'],
  dorsiflexion: ['كاحل', 'قصبة أمامية', 'تشبيك قدم', 'cheville'],
  carry: ['مشية الفلاح', 'حمل أوزان', 'فلاحين', 'marche du fermier'],
  gait: ['مشي', 'جري', 'كارديو', 'سير', 'عجلة', 'إليبتيكال', 'تريد ميل', 'cardio', 'tapis de course', 'vélo'],
  other: ['حركة شاملة', 'إحماء', 'إطالة', 'استشفاء', 'mobilité', 'étirement']
};

const EQUIPMENT_LEXICON = {
  dumbbell: ['دمبل', 'أوزان حرة', 'haltères'],
  barbell: ['بار', 'بار حديد', 'شريط', 'barre'],
  ez_bar: ['بار زجزاج', 'زجزاج', 'زيجزاج', 'barre ez'],
  cable: ['كابل', 'كيبل', 'بكرة', 'واير', 'سلك', 'poulie'],
  machine: ['جهاز', 'ماكينة', 'سحب جهاز', 'machine'],
  smith_machine: ['سميث', 'بار ثابت', 'بار سميث', 'smith'],
  kettlebell: ['كيتل بيل', 'جرس حديد', 'kettlebell'],
  resistance_band: ['أستيك', 'باند', 'مطاط مقاومة', 'élastique'],
  pullup_bar: ['عقلة', 'بار عقلة', 'barre de traction'],
  dip_bars: ['متوازي', 'دبس', 'غاطس', 'barres parallèles'],
  flat_bench: ['بنش', 'بنش مسطح', 'تخت', 'banc'],
  bodyweight: ['وزن الجسم', 'منزلي', 'بدون أدوات', 'poids du corps', 'sans matériel'],
  mat: ['مرتبة', 'فرشة يوجا', 'بساط', 'tapis'],
  foam_roller: ['فوم رولر', 'رولر استشفاء', 'rouleau'],
  swiss_ball: ['كرة سويسرية', 'كرة ثبات', 'ballon']
};

const NAME_RULES = [
  [/incline/i, ['بنش مائل', 'علوي مائل', 'incliné']],
  [/decline/i, ['بنش مقلوب', 'سفلي مائل', 'décliné']],
  [/fly|pec deck/i, ['تفتيح', 'فراشة صدر', 'écarté', 'pec deck']],
  [/pullover/i, ['بلوفر', 'سحب علوي ممدود', 'pull-over']],
  [/lateral raise/i, ['رفرفة جانبي', 'أكتاف جانبي', 'élévation latérale']],
  [/front raise/i, ['رفرفة أمامي', 'أكتاف أمامي', 'élévation frontale']],
  [/face pull/i, ['فيس بول', 'كتف خلفي بالحبل', 'face pull']],
  [/rear delt|reverse fly/i, ['كتف خلفي', 'فراشة خلفي', 'دالية خلفية', 'deltoïde postérieur']],
  [/lat pulldown|pulldown/i, ['سحب عالي أمامي', 'سحب ماكينة', 'tirage poitrine']],
  [/deadlift|rdl/i, ['ديدليفت', 'قطنية خلفي', 'رفعة مميتة', 'soulevé de terre']],
  [/hip thrust/i, ['هيب ثراست', 'دفع حوض بالبار', 'hip thrust']],
  [/bulgarian/i, ['سكوات بلغاري', 'طعن بلغاري', 'squat bulgare']],
  [/calf/i, ['سمانة', 'بطات', 'بطة رجل', 'mollets']],
  [/hammer/i, ['باي همر', 'باي مطرقة', 'هامر', 'curl marteau']],
  [/preacher/i, ['باي ارتكاز', 'لاري سكوت', 'pupitre']],
  [/skull crusher/i, ['سكل كراشر', 'فرنساوي بار', 'تراي نايم', 'barre au front']],
  [/pushdown|pressdown/i, ['تراي كابل', 'تراي حبل', 'تراي مسطرة', 'extension poulie']],
  [/plank/i, ['بلانك', 'تثبيت بطن', 'gainage']],
  [/crunch|sit-up|sit up/i, ['كرانش', 'بطن', 'طحن بطن', 'abdos', 'crunch']]
];

function resolveLengthBias(e) {
  const text = `${e.name || ''} ${e.slug || ''} ${(e.aliases || []).join(' ')} ${(e.tags || []).join(' ')}`.toLowerCase();
  if (/incline|overhead.*extension|french press|skull|romanian|\brdl\b|stiff.leg|good morning|pullover|preacher|behind.back|cable.*fly|dumbbell fly|pec.*stretch|deep squat|hack squat|sissy|bulgarian|nordic|seated leg curl|calf.*deficit|stretch/.test(text)) {
    return 'lengthened';
  }
  if (/lateral raise|reverse fly|rear delt|pec deck|leg extension|kickback|concentration curl|spider curl|hip thrust|glute bridge|peak|squeeze|short|wrist|shrug|plank|crunch/.test(text)) {
    return 'shortened';
  }
  return 'mid';
}

function resolveStabilityTier(e) {
  const eq = new Set((e.equipment || []).map(q => q.equipment_id));
  const text = `${e.name || ''} ${(e.tags || []).join(' ')}`.toLowerCase();
  if (e.modality === 'plyometric') return 'low_free';
  if (eq.has('machine') || eq.has('smith_machine') || eq.has('sled') || eq.has('cardio_machine') || eq.has('cable')) {
    return 'high_machine';
  }
  if (eq.has('flat_bench') || /chest-supported|seated|bench|supported|wall|mat|ball/.test(text)) {
    return 'medium_supported';
  }
  if (e.laterality === 'unilateral' || eq.has('suspension_trainer') || eq.has('kettlebell')) {
    return 'low_free';
  }
  return e.modality === 'mobility' || e.modality === 'stretch' ? 'medium_supported' : 'low_free';
}

function resolveImpactTier(e) {
  const eq = new Set((e.equipment || []).map(q => q.equipment_id));
  const text = `${e.name || ''} ${e.slug || ''} ${(e.aliases || []).join(' ')} ${(e.tags || []).join(' ')}`.toLowerCase();
  const hasPlyoWord = /\b(jump|jumping|jumps|hop|hopping|hops|plyo|plyometric|plyometrics|burpee|burpees|sprint|sprinting|sprints|bound|bounding|skater|skaters|tuck[\s_-]+jump|box[\s_-]+jump|jump[\s_-]+rope|skipping|double[\s_-]+under|star[\s_-]+jump)\b/i.test(text);
  const plyoBoxImpact = eq.has('plyo_box') && !/\b(box[\s_-]+squats?|step[\s_-]+ups?|deficit|elevated[\s_-]+push[\s_-]+ups?|dip)\b/i.test(text);
  if (e.modality === 'plyometric' || hasPlyoWord || plyoBoxImpact) {
    return 'high_impact';
  }
  if (e.modality === 'cardio' && !/\b(walk|walking|elliptical|cycle|cycling|bike|biking|arc|row|rowing|swim|swimming)\b/i.test(text)) {
    return /\b(run|running|intervals|hiit|treadmill[\s_-]+run)\b/i.test(text) ? 'high_impact' : 'moderate';
  }
  if (/\b(swing|snatch|clean|thruster|battle[\s_-]+ropes?|mountain[\s_-]+climbers?|high[\s_-]+knees?)\b/i.test(text)) {
    return 'moderate';
  }
  return 'low';
}

function resolvePanArabSynonyms(e) {
  const out = new Set();
  const isWarmupOrStretch = e.modality === 'mobility' || e.modality === 'stretch';
  const patternTerms = isWarmupOrStretch
    ? PATTERN_LEXICON.other
    : (PATTERN_LEXICON[e.pattern] || PATTERN_LEXICON.other);
  for (const term of patternTerms) out.add(term);
  for (const q of e.equipment || []) {
    for (const term of EQUIPMENT_LEXICON[q.equipment_id] || []) out.add(term);
  }
  if (!isWarmupOrStretch) {
    const text = `${e.name || ''} ${(e.aliases || []).join(' ')}`;
    for (const [re, terms] of NAME_RULES) {
      if (re.test(text)) for (const t of terms) out.add(t);
    }
  }
  if (e.modality === 'mobility') {
    out.add('إحماء');
    out.add('مرونة');
    out.add('تفكيك مفاصل');
    out.add('échauffement');
  } else if (e.modality === 'stretch') {
    out.add('إطالة');
    out.add('تمدد');
    out.add('تهدئة');
    out.add('étirement');
  }
  return [...out];
}

function main() {
  const data = JSON.parse(fs.readFileSync(EXERCISES_PATH, 'utf8'));
  let enrichedCount = 0;
  const dist = { lengthBias: {}, stabilityTier: {}, impactTier: {}, loadInputBasis: {} };

  data.exercises = data.exercises.map(ex => {
    const lengthBias = resolveLengthBias(ex);
    const stabilityTier = resolveStabilityTier(ex);
    const impactTier = resolveImpactTier(ex);
    const loadInputBasis = resolveLoadInputBasis({ ...ex, loadInputBasis: undefined });
    const panArabSynonyms = resolvePanArabSynonyms(ex);

    dist.lengthBias[lengthBias] = (dist.lengthBias[lengthBias] || 0) + 1;
    dist.stabilityTier[stabilityTier] = (dist.stabilityTier[stabilityTier] || 0) + 1;
    dist.impactTier[impactTier] = (dist.impactTier[impactTier] || 0) + 1;
    dist.loadInputBasis[loadInputBasis] = (dist.loadInputBasis[loadInputBasis] || 0) + 1;
    enrichedCount++;

    return {
      ...ex,
      lengthBias,
      stabilityTier,
      impactTier,
      loadInputBasis,
      panArabSynonyms
    };
  });

  data.manifest.schemaEnrichedVersion = '20261208-mena-wave2';
  fs.writeFileSync(EXERCISES_PATH, JSON.stringify(data, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({ enrichedCount, distributions: dist }, null, 2));
}

main();

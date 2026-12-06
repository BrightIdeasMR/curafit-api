#!/usr/bin/env node
/**
 * Patches MoveKit v2 exercise catalog (`data/exercises.json` & `data/exercises-i18n.json`)
 * for BE-P0-24 (32 misclassified movement patterns + swim-pull-drill cardio modality)
 * and BE-P1-34 (beginner bodyweight pulling & bench-free single-dumbbell row coverage).
 * Idempotent: safe to re-run without duplicating exercises.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DIST_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const EXERCISES_PATH = path.join(DIST_ROOT, 'data', 'exercises.json');
const I18N_PATH = path.join(DIST_ROOT, 'data', 'exercises-i18n.json');

const dryRun = process.argv.includes('--dry-run');
const catalog = JSON.parse(fs.readFileSync(EXERCISES_PATH, 'utf8'));
const i18n = JSON.parse(fs.readFileSync(I18N_PATH, 'utf8'));

const byMuscle = new Map(catalog.muscles.map(m => [m.id, m]));
const regionAliases = { quads: 'quadriceps', adductors: 'hips' };
const regionForMuscle = id => {
  const group = byMuscle.get(id)?.group_id || id;
  return regionAliases[group] || group;
};
const primaryRegions = ex => [...new Set((ex.muscles || []).filter(m => m.role === 'primary').map(m => regionForMuscle(m.muscle_id)))];

function resolveForceVector(pattern) {
  if (['horizontal_push', 'vertical_push', 'squat', 'lunge', 'knee_extension', 'elbow_extension', 'plantar_flexion', 'shoulder_abduction', 'shoulder_flexion', 'wrist_extension'].includes(pattern)) return 'push';
  if (['horizontal_pull', 'vertical_pull', 'hinge', 'knee_flexion', 'elbow_flexion', 'scapular_elevation', 'wrist_flexion', 'hip_flexion', 'spinal_flexion'].includes(pattern)) return 'pull';
  if (['anti_extension', 'anti_rotation', 'anti_lateral_flexion', 'anti_flexion'].includes(pattern)) return 'static';
  return null;
}

function resolveMechanic(pattern) {
  const isoPatterns = new Set([
    'elbow_flexion', 'elbow_extension', 'shoulder_abduction', 'shoulder_flexion',
    'knee_extension', 'knee_flexion', 'plantar_flexion', 'dorsiflexion',
    'wrist_flexion', 'wrist_extension', 'hip_abduction', 'hip_adduction',
    'scapular_elevation', 'neck_flexion'
  ]);
  return isoPatterns.has(pattern) ? 'isolation' : 'compound';
}

function inferFixedPattern(ex) {
  const id = ex.id;
  const nameLower = String(ex.name || '').toLowerCase();
  const primRegs = new Set(primaryRegions(ex));

  // Explicit BE-P0-24 overrides
  if (id === 'mk:snatch-grip-deadlift' || id === 'mk:snatch-grip-high-pull') return 'hinge';
  if (id === 'mk:hanging-knee-raises' || /\bhanging\b.*(knee|leg)\s*raise/i.test(nameLower)) return 'hip_flexion';
  if (id === 'mk:dumbbell-tricep-kickback' || id === 'mk:cable-tricep-kickback') return 'elbow_extension';
  if (id === 'mk:crunches' || id === 'mk:press-sit-up') return 'spinal_flexion';
  if (id === 'mk:floor-press') return 'horizontal_push';
  if (id === 'mk:pallof-press' || id === 'mk:cable-pallof-press') return 'anti_rotation';
  if (id === 'mk:neck-curl') return 'neck_flexion';
  if (id === 'mk:sled-push' || id === 'mk:sled-pull') return 'carry';
  if (id === 'mk:swim-pull-drill') return 'horizontal_pull';
  if (id === 'mk:kettlebell-windmill') return 'anti_lateral_flexion';

  // Reclassify compound exercises wrongly trapped in wrist_flexion / wrist_extension because of "grip" in their name
  if (ex.pattern === 'wrist_flexion' || ex.pattern === 'wrist_extension') {
    if (primRegs.has('forearms') && primRegs.size === 1) return ex.pattern;
    if (/\bdeadlift\b|\brdl\b|\bgood morning\b|\bhigh pull\b/.test(nameLower)) return 'hinge';
    if (/\bpull.?up\b|\bchin.?up\b|\bpulldown\b|\bpullover\b/.test(nameLower)) return 'vertical_pull';
    if (/\brow\b|\bface pull\b|\bpull.?apart\b/.test(nameLower)) return 'horizontal_pull';
    if (/\boverhead\b|\bshoulder press\b|\bmilitary\b|\bpush press\b/.test(nameLower)) return 'vertical_push';
    if (/\bbench\b|\bpush.?up\b|\bpushup\b|\bchest press\b|\bfloor press\b|\bdip\b/.test(nameLower)) {
      return primRegs.has('chest') ? 'horizontal_push' : 'elbow_extension';
    }
    if (/\btricep\b|\bpushdown\b|\bskull.?crusher\b|\bfrench press\b/.test(nameLower)) return 'elbow_extension';
    if (/\bcurl\b/.test(nameLower) && (primRegs.has('biceps') || primRegs.has('forearms'))) return 'elbow_flexion';
    if (/\bshrug\b/.test(nameLower)) return 'scapular_elevation';
    if (/\bsquat\b/.test(nameLower)) return 'squat';
    if (primRegs.has('back')) return 'horizontal_pull';
    if (primRegs.has('chest')) return 'horizontal_push';
    if (primRegs.has('shoulders')) return 'vertical_push';
    if (primRegs.has('biceps')) return 'elbow_flexion';
    if (primRegs.has('triceps')) return 'elbow_extension';
  }

  return ex.pattern;
}

const byId = new Map(catalog.exercises.map(e => [e.id, e]));
const proneRef = byId.get('mk:prone-y-t-raises') || catalog.exercises[0];
const dbRowRef = byId.get('mk:dumbbell-row-bilateral') || byId.get('mk:dumbbell-neutral-grip-bent-over-row') || catalog.exercises[0];
const invRowRef = byId.get('mk:inverted-row') || byId.get('mk:band-row') || proneRef;

// BE-P1-34: Home bodyweight pulling & bench-free single-dumbbell pulling exercises
const SUPPLEMENTAL_EXERCISES = [
  {
    exercise: {
      id: 'mk:standing-doorframe-bodyweight-row',
      sourceId: 'standing-doorframe-bodyweight-row',
      slug: 'standing-doorframe-bodyweight-row',
      name: 'Standing Doorframe Bodyweight Row',
      aliases: ['Doorframe Row', 'Bodyweight Door Row', 'Standing Bodyweight Horizontal Row'],
      tags: ['bodyweight row', 'home back', 'horizontal pull', 'beginner', 'doorframe'],
      useCases: ['Equipment-free home back pulling for beginners and joint-friendly schedules.'],
      description: 'An upright bodyweight horizontal pulling movement using a sturdy doorframe to train the upper back and lats without gym equipment.',
      instructions: [
        'Stand facing a sturdy doorframe and grip both edges cleanly at chest height.',
        'Walk your feet slightly forward and lean back with a straight torso and braced core.',
        'Pull your chest smoothly toward the doorframe by driving your elbows back and squeezing your shoulder blades.',
        'Pause briefly at the top, then lower back under control to full arm extension.'
      ],
      translationStatus: 'curated_and_localized',
      reviewStatus: 'licensed_movekit',
      modality: 'strength',
      pattern: 'horizontal_pull',
      difficulty: 'beginner',
      tracking: 'bodyweight_reps',
      loadMode: 'bodyweight',
      laterality: 'bilateral',
      mechanic: 'compound',
      forceVector: 'pull',
      implementsNeeded: null,
      supportsAddedWeight: false,
      safeForInjuries: ['knee_pain', 'ankle_pain', 'lower_back_pain', 'diastasis_recti'],
      durationSeconds: 7.0,
      upstreamId: invRowRef.upstreamId || 'standing-doorframe-bodyweight-row',
      equipment: [{ equipment_id: 'bodyweight', kind: 'primary' }],
      muscles: [
        { muscle_id: 'latissimus_dorsi', role: 'primary' },
        { muscle_id: 'rhomboids', role: 'primary' },
        { muscle_id: 'biceps_brachii', role: 'secondary' }
      ],
      mediaUrl: invRowRef.mediaUrl,
      thumbnailUrl: invRowRef.thumbnailUrl,
      license: invRowRef.license,
      author: 'MoveKit',
      source: 'movekit'
    },
    i18n: {
      nameAr: 'تجديف واقف بوزن الجسم على إطار الباب',
      shortDescriptionEn: 'Standing bodyweight horizontal row for home upper-back strength without equipment.',
      shortDescriptionAr: 'تمرين سحب أفقي للظهر بوزن الجسم واقفاً باستخدام إطار الباب بدون معدات.',
      benefitsEn: ['Builds upper-back and lat strength at home with zero equipment.', 'Joint-friendly upright angle suitable for beginners and lower-back protection.'],
      benefitsAr: ['يقوي عضلات الظهر واللاتس في المنزل بدون أي معدات.', 'زاوية واقفة مريحة للمبتدئين وآمنة لأسفل الظهر والمفاصل.'],
      instructionsEn: [
        'Grip both edges of a sturdy doorframe at chest height and lean back slightly with a neutral spine.',
        'Pull your chest toward your hands by driving your elbows back and squeezing your shoulder blades.',
        'Lower slowly with control without shrugging your shoulders.'
      ],
      instructionsAr: [
        'أمسك حافتي إطار باب متين على مستوى الصدر وامل بجسمك للخلف قليلاً مع استقامة الظهر.',
        'اسحب صدرك نحو يديك مع إرجاع المرفقين للخلف وضم لوحي الكتف.',
        'عد ببطء وتحكم دون رفع الكتفين نحو الأذنين.'
      ],
      commonMistakesEn: ['Shrugging shoulders upward instead of depressing the shoulder blades.', 'Arching the lower back instead of keeping a neutral torso.'],
      commonMistakesAr: ['رفع الكتفين للأعلى بدلاً من تثبيت لوحي الكتف.', 'تقويس أسفل الظهر بدلاً من الحفاظ على استقامة الجذع.'],
      coachingCues: {
        setupCueEn: 'Grip a sturdy doorframe at chest height and brace your core.',
        setupCueAr: 'أمسك إطار باب متين على مستوى الصدر وشد الجذع.',
        formGuardCueEn: 'Lead with your chest and squeeze your shoulder blades together.',
        formGuardCueAr: 'اسحب صدرك للأمام وضم لوحي الكتف معاً.',
        audioKeyPrefix: 'v1/exercises/audio/{dialect}/standing-doorframe-bodyweight-row'
      },
      mediaUrl: invRowRef.mediaUrl,
      thumbnailUrl: invRowRef.thumbnailUrl
    }
  },
  {
    exercise: {
      id: 'mk:bodyweight-prone-lat-sweep',
      sourceId: 'bodyweight-prone-lat-sweep',
      slug: 'bodyweight-prone-lat-sweep',
      name: 'Bodyweight Lat Pull Sweep',
      aliases: ['Floor Lat Pulldown', 'Bodyweight Lat Sweep', 'Home Vertical Pull'],
      tags: ['bodyweight back', 'vertical pull', 'lats', 'home workout', 'beginner'],
      useCases: ['Equipment-free home lat activation and vertical pulling movement.'],
      description: 'A controlled floor bodyweight vertical pulling motion mimicking a lat pulldown by sweeping elbows down toward the ribs to activate the lats and mid-back.',
      instructions: [
        'Lie face down on a mat with your forehead resting gently on a folded towel and arms extended overhead.',
        'Lift your arms slightly off the floor and draw your elbows down toward your sides like a lat pulldown.',
        'Squeeze your lats and shoulder blades at the bottom for 1 second, then extend back overhead under control.'
      ],
      translationStatus: 'curated_and_localized',
      reviewStatus: 'licensed_movekit',
      modality: 'strength',
      pattern: 'vertical_pull',
      difficulty: 'beginner',
      tracking: 'bodyweight_reps',
      loadMode: 'bodyweight',
      laterality: 'bilateral',
      mechanic: 'compound',
      forceVector: 'pull',
      implementsNeeded: null,
      supportsAddedWeight: false,
      safeForInjuries: ['knee_pain', 'ankle_pain', 'wrist_pain'],
      durationSeconds: 7.5,
      upstreamId: proneRef.upstreamId || 'bodyweight-prone-lat-sweep',
      equipment: [{ equipment_id: 'bodyweight', kind: 'primary' }],
      muscles: [
        { muscle_id: 'latissimus_dorsi', role: 'primary' },
        { muscle_id: 'traps_lower', role: 'secondary' },
        { muscle_id: 'rhomboids', role: 'secondary' }
      ],
      mediaUrl: proneRef.mediaUrl,
      thumbnailUrl: proneRef.thumbnailUrl,
      license: proneRef.license,
      author: 'MoveKit',
      source: 'movekit'
    },
    i18n: {
      nameAr: 'سحب اللاتس الأرضي بوزن الجسم',
      shortDescriptionEn: 'Bodyweight floor lat pulldown simulation targeting lats and posture with zero equipment.',
      shortDescriptionAr: 'تمرين سحب علوي للظهر واللاتس على الأرض بوزن الجسم بدون معدات.',
      benefitsEn: ['Trains vertical pulling mechanics and scapular control at home.', 'Zero wrist or knee stress.'],
      benefitsAr: ['يدرب السحب العلوي وثبات لوح الكتف في المنزل بدون معدات.', 'آمن تماماً على الرسغين والركبتين.'],
      instructionsEn: [
        'Lie face down with arms extended overhead and neck neutral.',
        'Pull your elbows down toward your ribs while squeezing your lats and mid-back.',
        'Extend smoothly overhead with control.'
      ],
      instructionsAr: [
        'استلقِ على البطن مع مد الذراعين للأمام واستقامة الرقبة.',
        'اسحب المرفقين نحو الجانبين مع عصر عضلات اللاتس والظهر.',
        'أعد الذراعين للأمام ببطء وتحكم.'
      ],
      commonMistakesEn: ['Hyperextending the neck by looking straight ahead.', 'Rushing the pull without pausing to squeeze the lats.'],
      commonMistakesAr: ['رفع الرأس للأمام والضغط على الرقبة.', 'التسرع في الحركة دون عصر عضلات الظهر.'],
      coachingCues: {
        setupCueEn: 'Keep your neck neutral and ribs gently grounded.',
        setupCueAr: 'حافظ على استقامة الرقبة وثبات الجذع.',
        formGuardCueEn: 'Drive elbows toward your hips and squeeze your lats.',
        formGuardCueAr: 'اسحب المرفقين نحو الخصر واعصر عضلات اللاتس.',
        audioKeyPrefix: 'v1/exercises/audio/{dialect}/bodyweight-prone-lat-sweep'
      },
      mediaUrl: proneRef.mediaUrl,
      thumbnailUrl: proneRef.thumbnailUrl
    }
  },
  {
    exercise: {
      id: 'mk:staggered-single-arm-dumbbell-row',
      sourceId: 'staggered-single-arm-dumbbell-row',
      slug: 'staggered-single-arm-dumbbell-row',
      name: 'Staggered-Stance Single-Arm Dumbbell Row',
      aliases: ['Single-Arm Dumbbell Row', 'Free-Standing One-Arm Dumbbell Row', 'Split-Stance Dumbbell Row'],
      tags: ['single dumbbell', 'dumbbell row', 'horizontal pull', 'back', 'home workout', 'beginner'],
      useCases: ['Bench-free single-dumbbell back row for home workouts with one dumbbell.'],
      description: 'A bench-free unilateral dumbbell row using a staggered athletic stance with the non-working forearm braced on the front thigh.',
      instructions: [
        'Take a staggered stance with one foot forward and hinge smoothly at the hips with a flat back.',
        'Brace your front forearm gently on your forward thigh for stability while holding one dumbbell in your opposite hand.',
        'Row the dumbbell back toward your hip, keeping your elbow close to your torso and squeezing your mid-back.',
        'Lower the dumbbell with control to full arm extension and complete equal reps on both sides.'
      ],
      translationStatus: 'curated_and_localized',
      reviewStatus: 'licensed_movekit',
      modality: 'strength',
      pattern: 'horizontal_pull',
      difficulty: 'beginner',
      tracking: 'weight_reps',
      loadMode: 'external',
      laterality: 'unilateral',
      mechanic: 'compound',
      forceVector: 'pull',
      implementsNeeded: 1,
      supportsAddedWeight: false,
      safeForInjuries: ['knee_pain', 'ankle_pain'],
      durationSeconds: 7.5,
      upstreamId: dbRowRef.upstreamId || 'staggered-single-arm-dumbbell-row',
      equipment: [{ equipment_id: 'dumbbell', kind: 'primary' }],
      muscles: [
        { muscle_id: 'latissimus_dorsi', role: 'primary' },
        { muscle_id: 'rhomboids', role: 'primary' },
        { muscle_id: 'biceps_brachii', role: 'secondary' }
      ],
      mediaUrl: dbRowRef.mediaUrl,
      thumbnailUrl: dbRowRef.thumbnailUrl,
      license: dbRowRef.license,
      author: 'MoveKit',
      source: 'movekit'
    },
    i18n: {
      nameAr: 'تجديف أحادي الذراع بالدامبل بوقفة متدرجة',
      shortDescriptionEn: 'Bench-free single-dumbbell row supported on the front thigh for home back training.',
      shortDescriptionAr: 'تجديف للظهر بدمبل واحد ووقفة متدرجة مع إسناد اليد على الفخذ دون الحاجة لبنش.',
      benefitsEn: ['Requires only a single dumbbell with no bench needed.', 'Builds balanced unilateral lat and mid-back strength.'],
      benefitsAr: ['يحتاج دمبل واحد فقط بدون الحاجة إلى بنش.', 'يبني قوة متوازنة لعضلات الظهر واللاتس لكل جانب.'],
      instructionsEn: [
        'Set a staggered stance, hinge with a flat spine, and rest your support forearm on your front thigh.',
        'Row the dumbbell toward your hip while keeping your shoulder down and elbow near your side.',
        'Lower slowly and repeat evenly on the opposite side.'
      ],
      instructionsAr: [
        'قف بوقفة متدرجة واثنِ الحوض بظهر مستقيم مع إسناد الساعد على الفخذ الأمامي.',
        'اسحب الدامبل نحو الخصر مع إبقاء المرفق قريباً من الجسم.',
        'أنزل الوزن بتحكم وكرر بنفس العدد على الجانب الآخر.'
      ],
      commonMistakesEn: ['Twisting the torso to heave the weight upward.', 'Rounding the lower back during the hinge.'],
      commonMistakesAr: ['لف الجذع لرفع الوزن بالاندفاع.', 'تقويس أسفل الظهر أثناء الانحناء.'],
      coachingCues: {
        setupCueEn: 'Brace your support forearm on your front thigh with a flat back.',
        setupCueAr: 'ثبت ساعدك الداعم على الفخذ الأمامي مع استقامة الظهر.',
        formGuardCueEn: 'Row smoothly toward your hip without twisting your torso.',
        formGuardCueAr: 'اسحب الدامبل نحو الخصر بسلاسة دون لف الجذع.',
        audioKeyPrefix: 'v1/exercises/audio/{dialect}/staggered-single-arm-dumbbell-row'
      },
      mediaUrl: dbRowRef.mediaUrl,
      thumbnailUrl: dbRowRef.thumbnailUrl
    }
  }
];

// Anatomical compatibility matrix for permanent BE-P0-24 audit
const ALLOWED_REGIONS_BY_PATTERN = {
  squat: ['quadriceps', 'glutes', 'hamstrings', 'hips'],
  lunge: ['quadriceps', 'glutes', 'hamstrings', 'hips'],
  hinge: ['hamstrings', 'glutes', 'lower_back', 'back', 'quadriceps', 'shoulders'],
  horizontal_push: ['chest', 'triceps', 'shoulders'],
  vertical_push: ['shoulders', 'triceps', 'chest'],
  horizontal_pull: ['back', 'shoulders', 'biceps', 'lower_back'],
  vertical_pull: ['back', 'biceps', 'shoulders', 'chest'],
  elbow_flexion: ['biceps', 'forearms'],
  elbow_extension: ['triceps', 'chest', 'shoulders'],
  wrist_flexion: ['forearms'],
  wrist_extension: ['forearms'],
  shoulder_abduction: ['shoulders', 'back', 'neck'],
  shoulder_flexion: ['shoulders', 'chest'],
  scapular_elevation: ['neck', 'back', 'shoulders'],
  knee_extension: ['quadriceps'],
  knee_flexion: ['hamstrings', 'glutes'],
  hip_extension: ['glutes', 'hamstrings', 'lower_back', 'hips'],
  hip_flexion: ['abs', 'hips', 'quadriceps'],
  hip_abduction: ['glutes', 'hips'],
  hip_adduction: ['hips', 'glutes'],
  plantar_flexion: ['calves'],
  dorsiflexion: ['calves'],
  spinal_flexion: ['abs', 'hips'],
  spinal_extension: ['lower_back', 'glutes', 'back', 'hamstrings'],
  anti_extension: ['abs', 'shoulders', 'chest', 'lower_back', 'glutes', 'hips'],
  anti_rotation: ['abs', 'shoulders', 'back', 'glutes', 'hips'],
  anti_lateral_flexion: ['abs', 'lower_back', 'hips'],
  rotation: ['abs', 'shoulders', 'back', 'hips', 'glutes'],
  carry: ['forearms', 'back', 'shoulders', 'abs', 'quadriceps', 'glutes', 'hamstrings', 'neck', 'biceps'],
  neck_flexion: ['neck'],
  gait: ['quadriceps', 'hamstrings', 'glutes', 'calves', 'abs', 'hips'],
  other: Object.keys({ chest: 1, back: 1, lower_back: 1, shoulders: 1, biceps: 1, triceps: 1, forearms: 1, abs: 1, glutes: 1, quadriceps: 1, hamstrings: 1, calves: 1, hips: 1, neck: 1 })
};

let patchedCount = 0;
for (const ex of catalog.exercises) {
  const nextPattern = inferFixedPattern(ex);
  const nextModality = ex.id === 'mk:swim-pull-drill' ? 'cardio' : ex.modality;
  if (nextPattern !== ex.pattern) {
    if (!dryRun) {
      ex.pattern = nextPattern;
      ex.forceVector = resolveForceVector(nextPattern);
      ex.mechanic = resolveMechanic(nextPattern);
    }
    patchedCount++;
  }
  if (nextModality !== ex.modality) {
    if (!dryRun) {
      ex.modality = nextModality;
      if (nextModality === 'cardio') ex.tracking = 'time';
    }
    patchedCount++;
  }
}

let addedCount = 0;
for (const entry of SUPPLEMENTAL_EXERCISES) {
  if (!byId.has(entry.exercise.id)) {
    if (!dryRun) {
      catalog.exercises.push(entry.exercise);
      i18n.exercises[entry.exercise.id] = entry.i18n;
    }
    addedCount++;
  } else if (!dryRun) {
    i18n.exercises[entry.exercise.id] = entry.i18n;
  }
}

// Run anatomical integrity audit on the resulting strength exercises
const anomalies = [];
for (const ex of catalog.exercises) {
  const effPattern = dryRun ? inferFixedPattern(ex) : ex.pattern;
  const effMod = dryRun && ex.id === 'mk:swim-pull-drill' ? 'cardio' : ex.modality;
  if (effMod !== 'strength') continue;
  const allowed = ALLOWED_REGIONS_BY_PATTERN[effPattern];
  const prims = primaryRegions(ex);
  if (!allowed || !prims.some(r => allowed.includes(r))) {
    anomalies.push(`${ex.id} (${ex.name}) -> ${effPattern} vs [${prims.join(',')}]`);
  }
}

console.log(`${dryRun ? '[DRY-RUN] ' : ''}Patched fields: ${patchedCount}, Supplemental exercises to add: ${addedCount}, Total exercises: ${dryRun ? catalog.exercises.length + addedCount : catalog.exercises.length}`);
console.log(`Anatomical pattern-vs-primary-muscle anomalies: ${anomalies.length}`);
for (const a of anomalies) console.log(`  ANOMALY: ${a}`);

if (!dryRun) {
  const digestPayload = JSON.stringify({
    exercises: catalog.exercises,
    muscles: catalog.muscles,
    equipment: catalog.equipment
  });
  catalog.manifest.activeCount = catalog.exercises.length;
  catalog.manifest.sha256 = crypto.createHash('sha256').update(digestPayload).digest('hex');
  fs.writeFileSync(EXERCISES_PATH, JSON.stringify(catalog));
  fs.writeFileSync(I18N_PATH, JSON.stringify(i18n));
  console.log(`Wrote data/exercises.json (${catalog.exercises.length} exercises, sha256=${catalog.manifest.sha256.slice(0, 12)}) and data/exercises-i18n.json.`);
}

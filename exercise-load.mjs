// Bands have no reliable kg setting; assisted machines do. Pure-English load basis & volume helpers (BE-P1-41).
export function usesKg(exercise) {
  if (!exercise) return false;
  if (['bodyweight', 'variable'].includes(exercise.loadMode)) return false;
  if (exercise.loadMode === 'assisted' && exercise.equipment?.some(e => e.equipment_id === 'resistance_band')) return false;
  return true;
}

export function resolveLoadInputBasis(exercise) {
  if (!exercise) return 'barbell_total';
  if (exercise.loadInputBasis && typeof exercise.loadInputBasis === 'string') return exercise.loadInputBasis;
  if (exercise.loadMode === 'assisted') return 'assisted_bw';
  if (exercise.loadMode === 'bodyweight' || exercise.loadMode === 'variable') {
    return 'bodyweight';
  }
  const eqIds = new Set((exercise.equipment || []).map(e => e.equipment_id));
  const isUnilateral = ['unilateral', 'alternating'].includes(exercise.laterality);
  const text = `${exercise.name || ''} ${exercise.slug || ''} ${(exercise.aliases || []).join(' ')}`.toLowerCase();
  if (eqIds.has('dumbbell') || eqIds.has('kettlebell')) {
    if (!isUnilateral && Number(exercise.implementsNeeded) === 2) return 'per_hand_dual';
    return isUnilateral ? 'unilateral_single' : 'total_load';
  }
  if (eqIds.has('cable')) return 'cable_pulley';
  if (eqIds.has('smith_machine') || ((eqIds.has('machine') || eqIds.has('sled')) && /plate.?loaded|hammer strength|lever|leg press|hack squat|belt squat|t-bar|t bar|sled|pendulum|smith/.test(text))) {
    return 'machine_plate_loaded';
  }
  if (eqIds.has('machine')) return 'stack_pin';
  if (isUnilateral) return 'unilateral_single';
  return 'barbell_total';
}

export function resolveLoadBasis(exercise) {
  if (!exercise) return 'total_bar_or_stack';
  if (exercise.loadMode === 'assisted') return 'assistance_counterweight';
  if (exercise.loadMode === 'bodyweight' || exercise.loadMode === 'variable') {
    return exercise.supportsAddedWeight ? 'added_weight' : 'bodyweight';
  }
  const eqIds = new Set((exercise.equipment || []).map(e => e.equipment_id));
  const isUnilateral = ['unilateral', 'alternating'].includes(exercise.laterality);
  if (eqIds.has('dumbbell') || eqIds.has('kettlebell')) {
    return isUnilateral ? 'per_side' : 'per_dumbbell';
  }
  if (isUnilateral) return 'per_side';
  return 'total_bar_or_stack';
}

export function computeSetVolumeKg(exercise, log, set, opts = {}) {
  if (!set || set.pain === true || set.setType === 'warmup') return 0;
  const loadMode = log?.loadMode || exercise?.loadMode || 'external';
  const reps = Number(set.reps || 0);
  if (!Number.isFinite(reps) || reps <= 0) return 0;
  const rawKg = Number(set.kg ?? set.addedKg ?? 0);
  // Stack Pin # sets without explicit kg log zero weight tonnage (tracked by pinNumber progression).
  if (set.displayUnit === 'pin' || (set.pinNumber != null && !(Number.isFinite(rawKg) && rawKg > 0))) {
    return 0;
  }
  // Assisted machine volume computes net lifted load max(5, bw - assistance) when bodyWeightKg is supplied.
  if (loadMode === 'assisted') {
    const bw = Number(opts?.bodyWeightKg ?? log?.bodyWeightKg);
    if (!Number.isFinite(bw) || bw <= 0 || !Number.isFinite(rawKg) || rawKg < 0) return 0;
    return Math.round(Math.max(5, bw - rawKg) * reps * 10) / 10;
  }
  if (!Number.isFinite(rawKg) || rawKg <= 0) return 0;
  const isWeighted = usesKg({ loadMode, equipment: exercise?.equipment }) || exercise?.supportsAddedWeight === true;
  if (!isWeighted) return 0;
  const basis = exercise?.loadInputBasis || resolveLoadInputBasis(exercise);
  const pulleyRatio = Number(set.pulleyRatio ?? log?.pulleyRatio ?? 1);
  const tareWeightKg = Number(set.tareWeightKg ?? log?.tareWeightKg ?? 0);
  let effectiveKg = rawKg;
  if (basis === 'cable_pulley' && pulleyRatio === 2) {
    effectiveKg = effectiveKg / 2;
  } else if (basis === 'machine_plate_loaded' && Number.isFinite(tareWeightKg) && tareWeightKg > 0) {
    effectiveKg = effectiveKg + tareWeightKg;
  }
  const laterality = log?.laterality || exercise?.laterality;
  const isEachSide = ['unilateral', 'alternating'].includes(laterality);
  const eqIds = new Set((exercise?.equipment || []).map(e => e.equipment_id));
  const implementsNeeded = exercise?.implementsNeeded == null ? null : Number(exercise.implementsNeeded);
  const isDualDumbbell = !isEachSide && implementsNeeded !== 1 && (
    (basis === 'per_hand_dual' && implementsNeeded === 2) ||
    (implementsNeeded === 2 && (eqIds.has('dumbbell') || eqIds.has('kettlebell')))
  );
  const sideMultiplier = isDualDumbbell ? 2 : (isEachSide && log?.bothSides === true ? 2 : 1);
  return Math.round(effectiveKg * reps * sideMultiplier * 10) / 10;
}

export const loadLabel = e => (e?.loadMode === 'assisted' ? 'Assistance Weight (kg)' : 'Weight (kg)');
export const setSummary = (e, sets) =>
  (sets || []).map(s => (usesKg(e) ? `${s.kg} kg x ${s.reps} reps` : `${s.reps} reps`)).join(', ');


// Bands have no reliable kg setting; assisted machines do. Pure-English load basis & volume helpers (BE-P1-41).
export function usesKg(exercise) {
  if (!exercise) return false;
  if (['bodyweight', 'variable'].includes(exercise.loadMode)) return false;
  if (exercise.loadMode === 'assisted' && exercise.equipment?.some(e => e.equipment_id === 'resistance_band')) return false;
  return true;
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

export function computeSetVolumeKg(exercise, log, set) {
  if (!set || set.pain === true || set.setType === 'warmup') return 0;
  const loadMode = log?.loadMode || exercise?.loadMode || 'external';
  // Never add assistance counterweight kg into lifted tonnage (BE-P1-17)
  if (loadMode === 'assisted') return 0;
  const kg = Number(set.kg || 0);
  const reps = Number(set.reps || 0);
  if (!Number.isFinite(kg) || !Number.isFinite(reps) || kg <= 0 || reps <= 0) return 0;
  const isWeighted = usesKg({ loadMode, equipment: exercise?.equipment }) || exercise?.supportsAddedWeight === true;
  if (!isWeighted) return 0;
  const laterality = log?.laterality || exercise?.laterality;
  const isEachSide = ['unilateral', 'alternating'].includes(laterality);
  const sideMultiplier = isEachSide && log?.bothSides === true ? 2 : 1;
  return kg * reps * sideMultiplier;
}

export const loadLabel = e => (e?.loadMode === 'assisted' ? 'Assistance Weight (kg)' : 'Weight (kg)');
export const setSummary = (e, sets) =>
  (sets || []).map(s => (usesKg(e) ? `${s.kg} kg x ${s.reps} reps` : `${s.reps} reps`)).join(', ');

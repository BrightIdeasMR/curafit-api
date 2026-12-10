import {clockNow,isoNow,clockDate} from './clock.mjs';
import {localDate,dateOffset,integer,stringList,plainRecord,canonicalInjuries,isPregnantStatus,effectiveProfileWithLiveAge} from '../coaching-shared.mjs';
import {apiError} from '../coaching-error.mjs';
import catalog from '../data/exercises.json' with {type:'json'};
export {catalog};
const equipmentMap={
 single_dumbbell:['dumbbell'],
 dumbbells:['dumbbell'],
 resistance_bands:['resistance_band'],
 bands:['resistance_band'],
 bench:['flat_bench'],
 chair:['flat_bench'],
 yoga_mat:['mat'],
 pullup_bar:['pullup_bar'],
 barbell:['barbell','ez_bar','weight_plate'],
 kettlebell:['kettlebell'],
 dip_bars:['dip_bars'],
 suspension_trainer:['suspension_trainer'],
 stability_ball:['swiss_ball'],
 foam_roller:['foam_roller'],
 medicine_ball:['medicine_ball'],
 weight_plate:['weight_plate'],
 sliders:['sliders'],
 jump_rope:['jump_rope'],
 cardio_machine:['cardio_machine']
};
export const SUPPORTED_HOME_EQUIPMENT=Object.freeze([
 'none','single_dumbbell','dumbbells','resistance_bands','pullup_bar','bench',
 'kettlebell','barbell','dip_bars','suspension_trainer','stability_ball',
 'foam_roller','yoga_mat','medicine_ball','weight_plate','sliders','jump_rope','cardio_machine'
]);
export function normalizeHomeEquipment(list){
 const mapped=(Array.isArray(list)?list:['none']).map(e=>e==='bands'?'resistance_bands':e==='chair'?'bench':e);
 return [...new Set(mapped)];
}
const byMuscle=new Map(catalog.muscles.map(m=>[m.id,m]));
const byCatalogExerciseId=new Map(catalog.exercises.map(e=>[e.id,e]));
const regionAliases={quads:'quadriceps',adductors:'hips'};
export const PATTERN_SYNERGIST_REGIONS=Object.freeze({
 squat:['glutes','quadriceps','hamstrings','hips','lower_back'],
 lunge:['glutes','quadriceps','hamstrings','hips','calves'],
 hinge:['hamstrings','glutes','lower_back','back','forearms'],
 horizontal_push:['chest','shoulders','triceps'],
 vertical_push:['shoulders','triceps','chest','back'],
 horizontal_pull:['back','biceps','shoulders','forearms','lower_back'],
 vertical_pull:['back','biceps','forearms','shoulders'],
 hip_extension:['glutes','hamstrings','lower_back'],
 hip_abduction:['glutes','hips']
});
export function regionForMuscle(id){const group=byMuscle.get(id)?.group_id||id;return regionAliases[group]||group;}
export function primaryRegions(exercise){return [...new Set(exercise.muscles.filter(m=>m.role==='primary').map(m=>regionForMuscle(m.muscle_id)))];}
export function muscleRegions(exercise){return [...new Set(exercise.muscles.map(m=>regionForMuscle(m.muscle_id)))];}
export function secondaryRegions(exercise){
 const prim=new Set(primaryRegions(exercise));
 return [...new Set(exercise.muscles.filter(m=>m.role!=='primary').map(m=>regionForMuscle(m.muscle_id)).filter(r=>!prim.has(r)))];
}
export function classifyExerciseRegionCredits(exercise){
 const catalogEx=exercise?.id?byCatalogExerciseId.get(exercise.id):null;
 const muscles=Array.isArray(exercise?.muscles)&&exercise.muscles.length?exercise.muscles:(catalogEx?.muscles||[]);
 const mechanic=exercise?.mechanic||catalogEx?.mechanic;
 const pattern=exercise?.pattern||catalogEx?.pattern;
 const primary=new Set();
 const synergist=new Set();
 const stabilizer=new Set();
 for(const m of muscles){
  const reg=regionForMuscle(m.muscle_id);
  if(m.role==='primary')primary.add(reg);
 }
 const compoundSynergists=mechanic==='compound'&&Object.hasOwn(PATTERN_SYNERGIST_REGIONS,pattern)
  ?new Set(PATTERN_SYNERGIST_REGIONS[pattern])
  :null;
 for(const m of muscles){
  if(m.role==='primary')continue;
  const reg=regionForMuscle(m.muscle_id);
  if(primary.has(reg))continue;
  if(compoundSynergists){
   if(compoundSynergists.has(reg)){
    synergist.add(reg);
    stabilizer.delete(reg);
   }else if(!synergist.has(reg)){
    stabilizer.add(reg);
   }
  }else{
   synergist.add(reg);
  }
 }
 return {primary,synergist,stabilizer};
}
const schemes={
 full_body:['squat','horizontal_push','horizontal_pull','hinge','vertical_push','anti_extension','plantar_flexion','elbow_flexion'],
 upper:['horizontal_push','horizontal_pull','vertical_push','vertical_pull','shoulder_abduction','elbow_flexion','elbow_extension','scapular_elevation'],
 lower:['squat','hinge','lunge','knee_flexion','hip_extension','plantar_flexion','anti_extension','hip_abduction'],
 push:['horizontal_push','vertical_push','horizontal_push','shoulder_abduction','elbow_extension','shoulder_flexion','elbow_extension','anti_extension'],
 pull:['horizontal_pull','vertical_pull','horizontal_pull','vertical_pull','elbow_flexion','scapular_elevation','elbow_flexion','anti_rotation'],
 legs:['squat','hinge','lunge','knee_flexion','hip_extension','plantar_flexion','knee_extension','anti_extension'],
 chest:['horizontal_push','horizontal_push','horizontal_push','vertical_push','shoulder_flexion','elbow_extension','anti_extension','horizontal_push'],
 back:['horizontal_pull','vertical_pull','horizontal_pull','vertical_pull','scapular_elevation','hinge','elbow_flexion','anti_rotation'],
 shoulders:['vertical_push','shoulder_abduction','horizontal_pull','shoulder_flexion','scapular_elevation','rotation','anti_rotation','vertical_push'],
 arms:['elbow_flexion','elbow_extension','elbow_flexion','elbow_extension','wrist_flexion','wrist_extension','elbow_flexion','elbow_extension'],
 core:['anti_extension','anti_rotation','spinal_flexion','anti_lateral_flexion','rotation','hip_extension','anti_extension','anti_rotation'],
 chest_tri:['horizontal_push','horizontal_push','vertical_push','elbow_extension','elbow_extension','shoulder_abduction','anti_extension','horizontal_push'],
 back_bi:['horizontal_pull','vertical_pull','horizontal_pull','elbow_flexion','scapular_elevation','elbow_flexion','anti_rotation','vertical_pull'],
 shoulders_core:['vertical_push','shoulder_abduction','horizontal_pull','anti_extension','anti_rotation','shoulder_flexion','anti_lateral_flexion','rotation']
};
const DURATION_TARGET_COUNTS={20:4,30:5,45:6,60:7,90:8};
const COMPOUND_PATTERNS=new Set(['squat','hinge','horizontal_push','horizontal_pull','vertical_push','vertical_pull','lunge']);
const HEAVY_COMPOUND_PATTERNS=new Set(['squat','hinge','horizontal_push','horizontal_pull','vertical_push','vertical_pull']);
// Conservative exclusion policy, not a clinical clearance or rehabilitation prescription.
export const INJURY_POLICY_VERSION=3;
const INJURY_PATTERNS={
 knee_pain:['squat','lunge','knee_extension'], lower_back_pain:['hinge'],
 shoulder_pain:['vertical_push','shoulder_abduction'], wrist_pain:['elbow_flexion','wrist_flexion','wrist_extension'],
 ankle_pain:['plantar_flexion','lunge'], neck_pain:['scapular_elevation'],
 hip_pain:['squat','lunge','hinge'], elbow_pain:[], diastasis_recti:['spinal_flexion','hip_flexion','anti_extension']
};
const INJURY_NAMES={
 knee_pain:/jump|plyo|pistol|sissy|lunge|split squat|step.?up|leg press|hack squat|burpee|box jump|sled|sprint/i,
 lower_back_pain:/good morning|deadlift|back squat|barbell.*squat|box squat|zercher|rack pull|snatch.?grip|turkish get.?up|sit.?up|bent.?over row|barbell.*row|pendlay|front squat|hack squat|overhead press|military press|hyperextension|back extension|superman|russian twist|crunch|\brdl\b|romanian|clean|snatch|swing|rollout|ab wheel/i,
 shoulder_pain:/upright row|behind.*neck|bradford|dip|overhead|incline.*bench|barbell.*bench|dumbbell bench press|chest fly|fly with|pec deck|butterfly|pull.?up|chin.?up|muscle.?up|snatch|clean|jerk|handstand|push press/i,
 wrist_pain:/barbell.*curl|wrist curl|close.grip bench|handstand|push.?up|pushup/i,
 ankle_pain:/jump|hop|sprint|plyo|calf raise/i,
 neck_pain:/neck|shrug/i, hip_pain:/sumo|wide.stance|split squat|lunge/i,
 elbow_pain:/skull.?crusher|french press|preacher curl|close.grip|dip|behind.*head/i,
 diastasis_recti:/crunch|sit.?up|v.?up|leg raise|knee raise|plank|rollout|ab wheel|russian twist|hanging|dragon.?flag|flutter|scissor|lying leg|push.?up|pushup|superman|deadlift|barbell.*squat|rack pull|good morning|wood.?chop|bear crawl|mountain climber|burpee/i
};
const SENIOR_UNSAFE_RE=/jump|plyo|box jump|barbell.*squat|barbell.*deadlift|box squat|zercher|hack squat|overhead squat|front squat|deadlift|\brdl\b|rack pull|turkish get.?up|frog pump|good morning|sprint|sled|decline|bradford|snatch|clean|jerk|swing|behind.*neck|pistol|dragon|handstand|muscle.?up|rollout|ab wheel|barbell.*overhead|military press|\bdips?\b|valsalva|heavy.*barbell.*row|pendlay/i;
const PREGNANCY_ALL_TRIMESTERS_UNSAFE_RE=/crunch|sit.?up|v.?up|leg raise|knee raise|toe.?to.?bar|hanging|jump|plyo|box jump|deadlift|\brdl\b|romanian|rack pull|turkish get.?up|frog pump|good morning|sprint|sled|clean|snatch|jerk|swing|dragon|pistol|handstand|muscle.?up|rollout|ab wheel|plank|russian twist|scissor|flutter|burpee|bear crawl|mountain climber/i;
const PREGNANCY_POST_T1_SUPINE_RE=/supine|flat bench|barbell bench|bench press|floor press|chest fly|fly with dumbbells|lying|laying|prone|superman|decline|skull.?crusher|hip thrust|bridge|frog pump|turkish get.?up|push.?up|pushup/i;
const HYPERTENSION_UNSAFE_RE=/handstand|headstand|decline|barbell.*squat|barbell.*deadlift|back squat|front squat|overhead squat|zercher|box squat|conventional deadlift|rack pull|turkish get.?up|snatch|clean|jerk|dragon.?flag/i;
const REGION_TO_JOINT_INJURY=Object.freeze({
 quadriceps:'knee_pain',knee_pain:'knee_pain',
 shoulders:'shoulder_pain',shoulder_pain:'shoulder_pain',
 lower_back:'lower_back_pain',lower_back_pain:'lower_back_pain',
 hips:'hip_pain',glutes:'hip_pain',hip_pain:'hip_pain',
 forearms:'wrist_pain',wrist_pain:'wrist_pain',
 calves:'ankle_pain',ankle_pain:'ankle_pain',
 elbows:'elbow_pain',elbow_pain:'elbow_pain',
 neck:'neck_pain',neck_pain:'neck_pain',
 abs:'diastasis_recti',diastasis_recti:'diastasis_recti'
});

export function resolveCompoundingClinicalConstraints(profile={},prefs={},opts={}){
 const w=Number(profile?.weight);
 const h=Number(profile?.height);
 const bmi=(Number.isFinite(w)&&Number.isFinite(h)&&h>=120)?(w/((h/100)**2)):null;
 const isSenior=Boolean(profile?.seniorMode||Number(profile?.age)>=70);
 const isPregnant=isPregnantStatus(profile?.maternalStatus);
 const isPostpartumRebuilding=profile?.maternalStatus==='postpartum_rebuilding';
 const diseases=Array.isArray(profile?.diseases)?profile.diseases:[];
 const hasHypertension=diseases.includes('hypertension');
 const hasDiabetes=diseases.some(d=>['diabetes','diabetes_t1','diabetes_t2'].includes(d));
 const hasKidney=diseases.includes('kidney')||diseases.includes('kidney_disease');
 const hasHeart=diseases.includes('heart_disease')||Boolean(profile?.heartDisease);
 const hasGout=diseases.includes('gout');
 const hasOsteoporosis=diseases.includes('osteoporosis');
 const hasGlp1=Boolean(profile?.glp1Medication===true||diseases.includes('glp1'));
 const isHighBmi=Number.isFinite(bmi)&&bmi>=35;
 const noJumpMode=Boolean(opts?.noJumpMode||prefs?.noJumpMode);
 const isPreIftar=opts?.mode==='pre_iftar'||opts?.ramadanPreIftar===true;

 const minRestSec=Math.max(45,hasHypertension?90:0,isSenior?120:0,isPregnant?90:0);
 const minRirFloor=Math.max(0,hasHypertension?3:0,isSenior?3:0,isPregnant?3:0,isPostpartumRebuilding?3:0,hasGlp1?2:0,isPreIftar?3:0);
 const maxSessionMin=Math.min(90,isPregnant?45:90,isPreIftar?45:90);
 const maxImpactTier=(isSenior||isPregnant||hasOsteoporosis||hasHypertension)?'low':(isHighBmi||noJumpMode)?'moderate':'high_impact';
 const mrvMultiplier=hasGlp1?0.70:(hasKidney||hasGout||isSenior||isPregnant)?0.75:1.0;
 const mandatoryCooldownMin=(hasHypertension||isSenior||isPregnant)?5:0;
 const resistanceBeforeCardio=hasDiabetes;
 const blockFailureSetType=Boolean(hasHypertension||isSenior||isPregnant||isPostpartumRebuilding||hasGlp1);
 const sodiumGuidanceBlocked=Boolean(hasHypertension||hasKidney||hasHeart);

 return {
  minRestSec,
  minRirFloor,
  maxSessionMin,
  maxImpactTier,
  mrvMultiplier,
  mandatoryCooldownMin,
  resistanceBeforeCardio,
  blockFailureSetType,
  sodiumGuidanceBlocked,
  isSenior,
  isPregnant,
  isPostpartumRebuilding,
  isHighBmi,
  hasGlp1,
  hasHypertension,
  hasDiabetes,
  hasKidney,
  hasHeart,
  hasGout,
  hasOsteoporosis,
  noJumpMode
 };
}

export function exerciseSafetyConflictDetails(e,injuries=[],profile={},opts={}){
 const reasons=[];
 let blocked=false;
 const catEx=e?.id?byCatalogExerciseId.get(e.id):null;
 const mergedEx=catEx?{...catEx,...e}:e;
 const text=[mergedEx.name||'',...(Array.isArray(mergedEx.aliases)?mergedEx.aliases:[])].join(' ');
 const hasBarbell=Array.isArray(mergedEx.equipment)&&mergedEx.equipment.some(q=>q.equipment_id==='barbell');
 const isPlyo=mergedEx.modality==='plyometric';
 const impactTier=mergedEx.impactTier||(isPlyo?'high_impact':'low');
 const isHighImpact=isPlyo||impactTier==='high_impact';
 const isSenior=Boolean(profile?.seniorMode||Number(profile?.age)>=70);
 const stressRegions=Array.isArray(opts?.excludeJointStressRegions)?opts.excludeJointStressRegions:[];
 const extraInjuries=stressRegions.map(r=>REGION_TO_JOINT_INJURY[r]).filter(Boolean);
 const directStressRegions=stressRegions.filter(r=>!Object.hasOwn(REGION_TO_JOINT_INJURY,r));
 const effectiveInjuries=[...new Set([...canonicalInjuries(injuries),...extraInjuries,...(profile?.maternalStatus==='postpartum_rebuilding'?['diastasis_recti']:[])])];
 for(const injury of effectiveInjuries){
  if(!Object.hasOwn(INJURY_PATTERNS,injury)){reasons.push(injury);continue;}
  if(Array.isArray(mergedEx.safeForInjuries)&&mergedEx.safeForInjuries.includes(injury))continue;
  const barbellLowerBack=injury==='lower_back_pain'&&hasBarbell&&/\bsquat\b|\bdeadlift\b|\brow\b/i.test(text);
  const barbellDiastasis=injury==='diastasis_recti'&&hasBarbell&&/\bsquat\b|\bdeadlift\b/i.test(text);
  const plyoJoint=['knee_pain','ankle_pain','hip_pain','lower_back_pain','diastasis_recti'].includes(injury)&&isHighImpact;
  if(INJURY_PATTERNS[injury].includes(mergedEx.pattern)||INJURY_NAMES[injury].test(text)||barbellLowerBack||barbellDiastasis||plyoJoint)reasons.push(injury);
 }
 if(directStressRegions.length){
  const exRegs=muscleRegions(mergedEx);
  for(const sr of directStressRegions){
   if(exRegs.includes(sr))reasons.push(`joint_stress_${sr}`);
  }
 }
 if(isSenior&&(isHighImpact||SENIOR_UNSAFE_RE.test(text)||(hasBarbell&&/\bsquat\b|\bdeadlift\b/i.test(text))))reasons.push('senior_mode');
 if(Array.isArray(profile?.diseases)&&profile.diseases.includes('hypertension')&&(isHighImpact||HYPERTENSION_UNSAFE_RE.test(text)||(hasBarbell&&/\bsquat\b|\bdeadlift\b/i.test(text))))reasons.push('hypertension');
 if(Array.isArray(profile?.diseases)&&profile.diseases.includes('osteoporosis')&&(mergedEx.pattern==='spinal_flexion'||isHighImpact))reasons.push('osteoporosis');
 const w=Number(profile?.weight),h=Number(profile?.height);
 const bmi=(Number.isFinite(w)&&Number.isFinite(h)&&h>=120)?(w/((h/100)**2)):null;
 if(Number.isFinite(bmi)&&bmi>=35&&isHighImpact)reasons.push('high_bmi_joint_protection');
 if(opts?.noJumpMode===true&&isHighImpact)reasons.push('no_jump_mode');
 if(isPregnantStatus(profile?.maternalStatus)){
  const maternalHit=isHighImpact||['spinal_flexion','hip_flexion'].includes(mergedEx.pattern)||PREGNANCY_ALL_TRIMESTERS_UNSAFE_RE.test(text)||(hasBarbell&&/\bdeadlift\b/i.test(text))||(profile.maternalStatus!=='pregnant_t1'&&PREGNANCY_POST_T1_SUPINE_RE.test(text));
  if(maternalHit){reasons.push('maternal_pregnancy');blocked=true;}
 }
 return {safe:reasons.length===0,blocked,severity:blocked?'blocked':(reasons.length?'warning':'none'),reasons:[...new Set(reasons)]};
}
export function isFriendlyForInjuries(e,injuries=[],profile={},opts={}){
 return exerciseSafetyConflictDetails(e,injuries,profile,opts).safe;
}
export function workoutSafetyIssues(s){
 const injuries=s.onboarding?.workoutPrefs?.injuries||[];
 const tz=s.profile?.timezone||'Africa/Cairo';
 const liveProfile=s.profile?effectiveProfileWithLiveAge(s.profile,localDate(clockNow(),tz)):{};
 const opts={noJumpMode:Boolean(s?.workoutEquipmentPrefs?.noJumpMode)};
 const scopedAckMap=new Map();
 if(Array.isArray(s.workoutPlan?.acknowledgedConflicts)){
  for(const item of s.workoutPlan.acknowledgedConflicts){
   if(item&&typeof item.exerciseId==='string'&&Array.isArray(item.reasons)){
    scopedAckMap.set(item.exerciseId,new Set(item.reasons.map(String)));
   }
  }
 }
 const legacyAck=new Set(Array.isArray(s.workoutPlan?.acknowledgedConflictExerciseIds)?s.workoutPlan.acknowledgedConflictExerciseIds:[]);
 return (s.workoutPlan?.days||[]).flatMap(d=>d.exercises.filter(e=>{
  const detail=exerciseSafetyConflictDetails(e,injuries,liveProfile,opts);
  if(detail.safe)return false;
  if(detail.blocked)return true;
  const scopedReasons=scopedAckMap.get(e.id);
  if(scopedReasons){
   return detail.reasons.some(r=>!scopedReasons.has(r));
  }
  if(legacyAck.has(e.id))return false;
  return true;
 }).map(e=>({dayIndex:d.dayIndex,exerciseId:e.id,name:e.name})));
}
export function equipmentAllowed(exercise,prefs,location){
 if(!exercise.equipment.length||exercise.equipment.some(e=>e.equipment_id==='other'))return false;
 if(location==='gym')return true;
 const rawHome=Array.isArray(prefs?.homeEquipment)?prefs.homeEquipment:[];
 const allowed=new Set(['bodyweight',...rawHome.flatMap(x=>equipmentMap[x]||[])]);
 if(!exercise.equipment.every(q=>allowed.has(q.equipment_id)))return false;
 // Enforce single_dumbbell implement limit (implementsNeeded <= 1) when user owns only one dumbbell
 const hasPairDumbbells=rawHome.includes('dumbbells');
 const hasSingleDumbbellOnly=rawHome.includes('single_dumbbell')&&!hasPairDumbbells;
 if(hasSingleDumbbellOnly&&exercise.equipment.some(q=>q.equipment_id==='dumbbell')){
  if((exercise.implementsNeeded??1)>1)return false;
 }
 return true;
}
function score(e,location){return (/\b(squat|push-up|push up|bench press|row|lat pulldown|deadlift|curl|calf raise)\b/i.test(e.name)?-20:0)+(eachSide(e)?15:0)+(e.loadMode==='assisted'?10:0)+e.equipment.length+(location==='gym'&&e.loadMode==='external'?-12:0);}
// Immutable catalog index; user equipment, level and injury filters stay request-local.
const patternIndex=new Map();
for(const exercise of catalog.exercises){
 if(!patternIndex.has(exercise.pattern))patternIndex.set(exercise.pattern,[]);
 patternIndex.get(exercise.pattern).push(exercise);
}
function candidates(pattern,prefs,location,exclude=[],profile={},safetyOpts={}){
 const excluded=new Set(exclude);
 const base=(patternIndex.get(pattern)||[]).filter(e=>e.modality==='strength'&&e.pattern===pattern&&['weight_reps','bodyweight_reps'].includes(e.tracking)&&(prefs.fitnessLevel==='advanced'||e.difficulty!=='advanced')&&(prefs.fitnessLevel!=='beginner'||e.difficulty==='beginner')&&!excluded.has(e.id)&&equipmentAllowed(e,prefs,location)).sort((a,b)=>score(a,location)-score(b,location)||a.id.localeCompare(b.id));
 const injuries=Array.isArray(prefs.injuries)?canonicalInjuries(prefs.injuries):[];
 return base.filter(e=>isFriendlyForInjuries(e,injuries,profile,safetyOpts));
}
export const eachSide=e=>['unilateral','alternating'].includes(e.laterality);
export const repetitionSeconds=e=>e.repMax*3*(eachSide(e)?2:1);
export function estimatedSessionMinutes(day){return Math.ceil((300+day.exercises.reduce((sum,e)=>sum+e.sets*repetitionSeconds(e)+(e.sets-1)*e.restSeconds+60,0))/60);}
export function compactWorkoutExercise(e){
 return {
  id:e.id,
  slug:e.slug,
  name:e.name,
  modality:e.modality,
  pattern:e.pattern,
  difficulty:e.difficulty,
  tracking:e.tracking,
  loadMode:e.loadMode,
  laterality:e.laterality,
  mechanic:e.mechanic,
  ...(e.implementsNeeded!=null?{implementsNeeded:e.implementsNeeded}:{}),
  supportsAddedWeight:Boolean(e.supportsAddedWeight),
  equipment:e.equipment,
  muscles:e.muscles,
  ...(Array.isArray(e.safeForInjuries)&&e.safeForInjuries.length?{safeForInjuries:e.safeForInjuries}:{})
 };
}
export function weeklySetTotals(days){const totals={};for(const d of days)for(const e of d.exercises)for(const r of new Set(e.muscles.filter(m=>m.role==='primary').map(m=>regionForMuscle(m.muscle_id))))totals[r]=(totals[r]||0)+e.sets;return totals;}
export function computeWeeklyVolumeBreakdown(days){
 const breakdown={};
 for(const d of days||[]){
  for(const e of d.exercises||[]){
   const sets=Number(e.sets||0);
   if(!sets)continue;
   const {primary,synergist,stabilizer}=classifyExerciseRegionCredits(e);
   for(const r of primary){
    breakdown[r]||={directSets:0,indirectSets:0,effectiveSets:0};
    breakdown[r].directSets+=sets;
   }
   for(const r of synergist){
    breakdown[r]||={directSets:0,indirectSets:0,effectiveSets:0};
    breakdown[r].indirectSets+=sets*0.5;
   }
   for(const r of stabilizer){
    breakdown[r]||={directSets:0,indirectSets:0,effectiveSets:0};
    breakdown[r].stabilizerFatigueSets=(breakdown[r].stabilizerFatigueSets||0)+sets*0.33;
   }
  }
 }
 for(const r of Object.keys(breakdown)){
  const directSets=Math.round(breakdown[r].directSets*10)/10;
  const indirectSets=Math.round(breakdown[r].indirectSets*10)/10;
  const stabilizerFatigueSets=Math.round((breakdown[r].stabilizerFatigueSets||0)*10)/10;
  breakdown[r]={
   directSets,
   indirectSets,
   effectiveSets:Math.round((directSets+indirectSets)*10)/10,
   ...(stabilizerFatigueSets>0?{stabilizerFatigueSets}:{})
  };
 }
 return breakdown;
}
export function workoutPlan(draft){
 const count=integer(draft.workoutDaysCount??3,1,7,'workoutDaysCount');
 if(draft.selectedWorkoutDays!=null&&(!Array.isArray(draft.selectedWorkoutDays)||draft.selectedWorkoutDays.length>7))throw apiError('INVALID_WORKOUT_DAYS','Selected training days list is invalid (max 7 days).',{status:400});
 const selected=draft.selectedWorkoutDays?.length?draft.selectedWorkoutDays:Array.from({length:count},(_,i)=>Math.floor(i*7/count));
 const days=[...new Set(selected.map(d=>integer(d,0,6,'dayIndex')))].sort();
 const level=draft.fitnessLevel??'beginner',duration=integer(draft.sessionDuration??45,20,90,'sessionDuration');
 if(!['beginner','intermediate','advanced'].includes(level)||![20,30,45,60,90].includes(duration))throw apiError('INVALID_WORKOUT_SETTINGS','fitnessLevel must be beginner/intermediate/advanced and sessionDuration must be 20, 30, 45, 60, or 90.',{status:400});
 const workoutLocation=draft.workoutLocation??'gym_only';
 if(!['gym_only','home_only','home_and_gym'].includes(workoutLocation))throw apiError('INVALID_WORKOUT_LOCATION','workoutLocation must be gym_only, home_only, or home_and_gym.',{status:400});
 const rawEquipment=draft.homeEquipment==null?['none']:stringList(draft.homeEquipment,'homeEquipment',20);
 const homeEquipment=normalizeHomeEquipment(rawEquipment);
 if(homeEquipment.some(e=>e!=='none'&&!Object.hasOwn(equipmentMap,e)))throw apiError('UNKNOWN_EQUIPMENT','homeEquipment contains one or more unknown equipment IDs.',{status:400});
 const dayLocations=draft.dayLocations==null?{}:plainRecord(draft.dayLocations,'dayLocations');
 if(Object.entries(dayLocations).some(([key,value])=>!/^\d$/.test(key)||Number(key)>6||!['home','gym','home_only','gym_only'].includes(value)))throw apiError('INVALID_DAY_LOCATIONS','dayLocations keys must be weekday indices 0..6 with valid location values.',{status:400});
 const injuries=Array.isArray(draft.injuries)?canonicalInjuries(draft.injuries):[];
 const diseases=Array.isArray(draft.diseases)?draft.diseases.filter(x=>x&&x!=='none'):[];
 const goal=draft.goal||'maintain';
 const safetyProfile={
  seniorMode:Boolean(draft.seniorMode||(Number(draft.age)>=70)),
  maternalStatus:draft.maternalStatus||'none',
  diseases,
  ...(draft.weight!=null?{weight:draft.weight}:{}),
  ...(draft.height!=null?{height:draft.height}:{}),
  ...(draft.glp1Medication===true?{glp1Medication:true}:{})
 };
 const safetyOpts={
  noJumpMode:Boolean(draft.noJumpMode),
  ...(Array.isArray(draft.excludeJointStressRegions)&&draft.excludeJointStressRegions.length?{excludeJointStressRegions:draft.excludeJointStressRegions}:{})
 };
 const constraints=resolveCompoundingClinicalConstraints(safetyProfile,draft,{noJumpMode:safetyOpts.noJumpMode,mode:draft.overrideMode});
 const hasHypertension=diseases.includes('hypertension');
 const hasDiabetes=diseases.includes('diabetes')||diseases.includes('diabetes_t1')||diseases.includes('diabetes_t2');
 const hasRenalOrGout=diseases.includes('kidney')||diseases.includes('gout');
 const isPregnant=isPregnantStatus(safetyProfile.maternalStatus);
 const isPostpartumRebuilding=safetyProfile.maternalStatus==='postpartum_rebuilding';
 draft={...draft,workoutLocation,homeEquipment,dayLocations,fitnessLevel:level,injuries,goal};
 let split=draft.workoutSplitPreference==='auto'||!draft.workoutSplitPreference?(days.length<=3?'full_body':days.length>=5?'ppl':'upper_lower'):draft.workoutSplitPreference;
 if(!['full_body','upper_lower','ppl','bro_split'].includes(split))throw apiError('INVALID_WORKOUT_SPLIT','workoutSplitPreference must be auto, full_body, upper_lower, ppl, or bro_split.',{status:400});
 const warnings=[];
 const warningCodes=[];
 const addWarning=(code,msg)=>{warnings.push(msg);if(code&&!warningCodes.includes(code))warningCodes.push(code);};
 if(injuries.length)addWarning('WORKOUT_INJURY_EXCLUSIONS_ACTIVE','Movements contraindicated for declared injuries were excluded precautionarily; remaining selections are not medical clearance. Stop any painful movement.');
 if(safetyProfile.seniorMode)addWarning('WORKOUT_SENIOR_SAFETY_ACTIVE','Senior safety mode (70+): high-impact plyometrics and heavy spinal loading were excluded.');
 if(isPregnant)addWarning('WORKOUT_PREGNANCY_SAFETY_ACTIVE','Pregnancy safety filters active: high-impact, crunches, and post-first-trimester supine movements were excluded.');
 if(isPostpartumRebuilding)addWarning('POSTPARTUM_REBUILDING_SAFETY_ACTIVE','Postpartum rebuilding safeguards active: working sets are capped conservatively and diastasis-safe movements are prioritized.');
 if(hasHypertension)addWarning('WORKOUT_HYPERTENSION_GUIDANCE','Hypertension guidance active: breathe smoothly through each repetition, avoid breath-holding (Valsalva), and keep intensity moderate (RIR >= 3).');
 if(hasDiabetes)addWarning('WORKOUT_DIABETES_GUIDANCE','Diabetes training guidance active: monitor blood glucose around sessions, stay hydrated, and avoid exhaustive fasted workouts.');
 if(hasRenalOrGout){
  const renalOnlyMsg=diseases.includes('kidney')
   ?'Renal safety guidance active: training volume is capped conservatively; follow your physician\'s personalized daily fluid guidance.'
   :'Gout guidance active: training volume is capped conservatively and extra workout-day hydration is enabled.';
  addWarning('WORKOUT_RENAL_GOUT_GUIDANCE',renalOnlyMsg);
 }
 if(constraints.hasGlp1)addWarning('WORKOUT_GLP1_LEAN_MASS_PROTECTION','GLP-1 lean-mass protection active: weekly sets are capped conservatively (MRV 0.70x) with RIR >= 2 and failure training disabled.');
 if(constraints.isHighBmi)addWarning('WORKOUT_HIGH_BMI_LOW_IMPACT_ACTIVE','High-BMI joint protection active: high-impact plyometrics are replaced with joint-friendly strength variations.');
 if(constraints.noJumpMode)addWarning('WORKOUT_NO_JUMP_MODE_ACTIVE','Low-noise no-jump home filter active: jumping and high-impact plyometrics are excluded.');
 if(days.length===7)addWarning('WORKOUT_SEVEN_DAY_RECOVERY_CAUTION','7-day schedule detected: monitor daily recovery closely and keep intensity moderate on back-to-back sessions.');
 if(split==='upper_lower'&&days.length<2){addWarning('WORKOUT_SPLIT_FALLBACK_FULL_BODY','Upper/Lower split requires at least 2 days; switched to Full Body for balanced muscle coverage.');split='full_body';}
 if(split==='bro_split'&&days.length<4){addWarning('WORKOUT_SPLIT_FALLBACK_FULL_BODY','Bro Split requires at least 4 days; switched to Full Body for balanced muscle coverage.');split='full_body';}
 if(split==='ppl'&&days.length<3){addWarning('WORKOUT_SPLIT_FALLBACK_FULL_BODY','Push/Pull/Legs split requires at least 3 days; switched to Full Body for balanced muscle coverage.');split='full_body';}
 const goalNote=goal==='lose'
  ?'Resistance plan designed to preserve lean muscle mass during fat loss (pair with light walking when feasible).'
  :goal==='muscle_gain'
   ?(draft.recomposition?'Body recomposition resistance plan paired with maintenance calories and progressive overload.':'Hypertrophy-focused resistance plan emphasizing full range of motion and progressive overload.')
   :goal==='gain'
    ?'Strength and hypertrophy resistance plan aligned with your calorie surplus for steady healthy weight gain.'
    :'Balanced strength and mobility plan calibrated with maintenance calories for weight stability, joint health, and recovery.';
 // Track used exercises per focus/pattern across the week so multi-day full_body or repeated focus days rotate variations deterministically
 const focusOccurrenceCount=new Map();
 const sessions=days.map((dayIndex,i)=>{
  const rawLocation=draft.workoutLocation==='home_only'?'home':draft.workoutLocation==='home_and_gym'?(draft.dayLocations?.[dayIndex]||'home'):'gym';
  const location=['gym','gym_only'].includes(rawLocation)?'gym':'home';
  const focus=split==='upper_lower'?(i%2?'lower':'upper'):split==='ppl'?(days.length===4?['push','pull','legs','full_body'][i]:days.length===5?['push','pull','legs','upper','lower'][i]:['push','pull','legs'][i%3]):split==='bro_split'?(days.length===4?['chest_tri','back_bi','shoulders_core','legs'][i]:['chest','back','legs','shoulders','arms','core'][i%6]):'full_body';
  const focusOccurrence=focusOccurrenceCount.get(focus)||0;
  focusOccurrenceCount.set(focus,focusOccurrence+1);
  const excludedByOverride=new Set(Array.isArray(draft.excludeExerciseIds)?draft.excludeExerciseIds:[]);
  const used=[...excludedByOverride],missing=[];let seconds=300;
  // Reserve 2 min for compound warmup sets on >= 30 min sessions so enriched totalEstimatedMinutes <= duration (BE-P1-35)
  const budgetSeconds=duration*60-(duration>=30?120:0);
  const exercises=[];
  const fullBodyOrders=[
   ['squat','horizontal_push','horizontal_pull','hinge','vertical_push','plantar_flexion','anti_extension','elbow_flexion'],
   ['hinge','vertical_pull','horizontal_pull','horizontal_push','squat','shoulder_abduction','elbow_extension','hip_extension'],
   ['squat','horizontal_pull','vertical_push','hip_extension','horizontal_push','plantar_flexion','anti_extension','shoulder_abduction']
  ];
  const resolvedFocus=draft.preferredFocusOverride&&Object.hasOwn(schemes,draft.preferredFocusOverride)?draft.preferredFocusOverride:focus;
  const fullPatternList=resolvedFocus==='full_body'
   ?fullBodyOrders[focusOccurrence%fullBodyOrders.length]
   :schemes[resolvedFocus];
  const targetCount=DURATION_TARGET_COUNTS[duration]||6;
  const allowRepeatPattern=split==='bro_split'||split==='ppl';
  const tryAddPattern=(pattern,recordMissing)=>{
   if(exercises.length>=targetCount||(!allowRepeatPattern&&exercises.some(e=>e.pattern===pattern)))return false;
   let pool=candidates(pattern,{...draft,fitnessLevel:level},location,used,safetyProfile,safetyOpts);
   if(!pool.length&&pattern==='vertical_pull'){
    pool=candidates('horizontal_pull',{...draft,fitnessLevel:level},location,used,safetyProfile,safetyOpts);
   }
   if(!pool.length){if(recordMissing)missing.push(pattern);return false;}
   const compound=COMPOUND_PATTERNS.has(pattern);
   const heavyCompound=HEAVY_COMPOUND_PATTERNS.has(pattern);
   let sets=level==='beginner'
    ?(days.length<=2&&compound&&duration>=30?3:2)
    :(level==='advanced'&&compound&&duration>=45&&goal!=='maintain'&&!(goal==='lose'&&draft.goalPace==='fast')?4:3);
   if(safetyProfile.seniorMode||isPregnant||isPostpartumRebuilding||hasHypertension||hasRenalOrGout||constraints.hasGlp1)sets=Math.min(sets,3);
   let rir=level==='beginner'?3:(goal==='maintain'?3:2);
   rir=Math.max(rir,constraints.minRirFloor);
   const baseRestSeconds=duration<=20
    ?(compound?60:45)
    :duration<=30
     ?(compound?75:55)
     :(compound?(goal==='lose'&&duration>=45?90:105):(goal==='lose'&&duration>=45?60:75));
   const restSeconds=Math.max(baseRestSeconds,constraints.minRestSec);
   const isStrengthHypertrophy=['muscle_gain','gain'].includes(goal)&&level!=='beginner'&&!safetyProfile.seniorMode&&!isPregnant&&!isPostpartumRebuilding;
   const repMin=(safetyProfile.seniorMode||isPregnant||isPostpartumRebuilding)?10:(heavyCompound&&isStrengthHypertrophy?6:(compound?8:10));
   const repMax=(safetyProfile.seniorMode||isPregnant||isPostpartumRebuilding)?15:(heavyCompound&&isStrengthHypertrophy?10:(compound?12:15));
   const calcCost=(cand,sCount)=>sCount*repMax*3*(eachSide(cand)?2:1)+(sCount-1)*restSeconds+60;
   let fitting=pool.filter(cand=>seconds+calcCost(cand,sets)<=budgetSeconds);
   if(!fitting.length&&sets===4){
    sets=3;
    fitting=pool.filter(cand=>seconds+calcCost(cand,sets)<=budgetSeconds);
   }
   if(!fitting.length&&sets===3&&(duration<=30||constraints.minRestSec>=90)){
    sets=2;
    fitting=pool.filter(cand=>seconds+calcCost(cand,sets)<=budgetSeconds);
   }
   if(!fitting.length&&sets===2&&constraints.minRestSec>=90){
    sets=1;
    fitting=pool.filter(cand=>seconds+calcCost(cand,sets)<=budgetSeconds);
   }
   if(!fitting.length){if(recordMissing)missing.push(pattern);return false;}
   let poolPick=fitting;
   if(constraints.isSenior){
    const supportedPool=poolPick.filter(x=>x.stabilityTier==='high_machine'||x.stabilityTier==='medium_supported');
    if(supportedPool.length)poolPick=supportedPool;
   }
   if(location==='gym'&&HEAVY_COMPOUND_PATTERNS.has(pattern)){
    const externalPool=poolPick.filter(x=>x.loadMode==='external');
    if(externalPool.length)poolPick=externalPool;
   }
   const bilateralPool=poolPick.filter(x=>!eachSide(x));
   if(bilateralPool.length)poolPick=bilateralPool;
   const e=poolPick[focusOccurrence%poolPick.length];
   const cost=calcCost(e,sets);
   seconds+=cost;used.push(e.id);exercises.push({...compactWorkoutExercise(e),regions:muscleRegions(e),sets,repMin,repMax,rir,restSeconds});
   return true;
  };
  for(const pattern of fullPatternList){
   if(exercises.length>=targetCount)break;
   tryAddPattern(pattern,true);
  }
  if(focus==='full_body'&&exercises.length<Math.min(2,targetCount)){
   for(const fallbackPattern of ['horizontal_push','horizontal_pull','vertical_push','plantar_flexion','hip_extension','anti_extension','elbow_flexion','elbow_extension']){
    if(exercises.length>=targetCount)break;
    tryAddPattern(fallbackPattern,false);
   }
  }
  if(constraints.resistanceBeforeCardio&&exercises.some(x=>x.pattern==='gait'||x.modality==='cardio')){
   const resEx=exercises.filter(x=>x.pattern!=='gait'&&x.modality!=='cardio');
   const carEx=exercises.filter(x=>x.pattern==='gait'||x.modality==='cardio');
   exercises.splice(0,exercises.length,...resEx,...carEx);
  }
  return {dayIndex,location,focus:resolvedFocus,goalNote,exercises,missing,duration,estimatedMinutes:Math.ceil(seconds/60),mandatoryCooldownMin:constraints.mandatoryCooldownMin,resistanceBeforeCardio:constraints.resistanceBeforeCardio,isTrainingDay:true};
 });
 if(sessions.some(s=>s.exercises.length<2)){
  if(split!=='full_body'){
   const fallback=workoutPlan({...draft,workoutSplitPreference:'full_body'});
   fallback.warnings.unshift('Requested split required unavailable equipment; switched to Full Body matching your equipment and time budget.');
   fallback.warningCodes=['WORKOUT_EQUIPMENT_FALLBACK_FULL_BODY',...(fallback.warningCodes||[]).filter(c=>c!=='WORKOUT_EQUIPMENT_FALLBACK_FULL_BODY')];
   return fallback;
  }
  throw apiError('WORKOUT_INFEASIBLE','Current equipment, injury exclusions, and duration cannot build a valid workout session.',{status:400});
 }
 if(sessions.some(s=>s.missing.length))addWarning('WORKOUT_MISSING_PATTERNS_NOTED','Some movement patterns did not fit current equipment, injuries, or session duration; gaps are noted per day.');
 if(split==='full_body'&&days.some((d,i)=>days.length>1&&(days[(i+1)%days.length]-d+7)%7===1))addWarning('WORKOUT_CONSECUTIVE_FULL_BODY_CAUTION','Consecutive Full Body training days detected; monitor recovery and prefer a rest day between sessions when possible.');
 const weeklySets=weeklySetTotals(sessions);
 const weeklyVolumeBreakdown=computeWeeklyVolumeBreakdown(sessions);
 const totalPatternsRequested=sessions.reduce((sum,s)=>sum+s.exercises.length+s.missing.length,0);
 const totalPatternsCovered=sessions.reduce((sum,s)=>sum+s.exercises.length,0);
 return {
  injuryPolicyVersion:INJURY_POLICY_VERSION,
  id:crypto.randomUUID(),
  version:1,
  split,
  goalNote,
  days:sessions,
  warnings,
  warningCodes,
  weeklySets,
  weeklyVolumeBreakdown,
  coverage:{
   requestedPatterns:totalPatternsRequested,
   coveredPatterns:totalPatternsCovered,
   missingPatternsCount:totalPatternsRequested-totalPatternsCovered,
   complete:totalPatternsRequested===totalPatternsCovered,
   reviewScope:'system_generated_heuristic_not_clinical_clearance'
  },
  sourceVersion:catalog.manifest.version
 };
}
function scoreAlternativeBiomechanics(source,cand,isSafetySwap){
 const srcCat=source?.id?byCatalogExerciseId.get(source.id):null;
 const candCat=cand?.id?byCatalogExerciseId.get(cand.id):null;
 const srcPrim=primaryRegions(source);
 const candPrim=primaryRegions(cand);
 const primOverlap=srcPrim.filter(r=>candPrim.includes(r)).length;
 const patternMatch=cand.pattern===source.pattern;
 // 35% Movement Pattern + Primary Muscle match
 const patternMuscleScore=(srcPrim.length?Math.round((20*primOverlap)/srcPrim.length):0)+(patternMatch?15:0);
 // 25% Length-Bias match
 const srcLen=source.lengthBias||srcCat?.lengthBias||'mid';
 const candLen=cand.lengthBias||candCat?.lengthBias||'mid';
 const lengthScore=srcLen===candLen?25:10;
 // 15% Stability Tier match
 const srcStab=source.stabilityTier||srcCat?.stabilityTier||'low_free';
 const candStab=cand.stabilityTier||candCat?.stabilityTier||'low_free';
 const stabilityScore=srcStab===candStab?15:8;
 // 25% Setup & Equipment friction match
 const srcEquipIds=new Set((source.equipment||[]).map(q=>q.equipment_id));
 const candEquipIds=(cand.equipment||[]).map(q=>q.equipment_id);
 const sameEquip=candEquipIds.some(id=>srcEquipIds.has(id));
 const equipScore=sameEquip?25:cand.loadMode==='bodyweight'?18:12;
 const matchScore=Math.min(100,Math.max(0,patternMuscleScore+lengthScore+stabilityScore+equipScore));
 const swapReasonCode=isSafetySwap
  ?'SAME_MUSCLE_JOINT_SAFE'
  :(patternMatch&&matchScore>=80)
   ?'EXACT_BIOMECHANIC_MATCH'
   :(cand.loadMode==='bodyweight'&&source.loadMode!=='bodyweight')
    ?'SAME_MUSCLE_BODYWEIGHT_FALLBACK'
    :'SAME_MUSCLE_EQUIPMENT_MATCH';
 return {matchScore,swapReasonCode};
}
export function exerciseAlternatives(s,dayIndex,exerciseId,opts={}){
 const index=integer(dayIndex,0,6,'dayIndex');
 const plannedDay=s.workoutPlan?.days.find(d=>d.dayIndex===index)||null;
 const tz=s.profile?.timezone||'Africa/Cairo';
 const todayIso=localDate(clockNow(),tz);
 const overrides=s.todayWorkoutOverrides||{};
 const allowCatalogFallback=Boolean(opts?.allowCatalogFallback);
 const overrideDay=allowCatalogFallback
  ?(overrides[todayIso]?.exercises?.some(e=>e.id===exerciseId)
   ?overrides[todayIso]
   :Object.values(overrides).find(ov=>Array.isArray(ov?.exercises)&&ov.exercises.some(e=>e.id===exerciseId))||null)
  :null;
 const prefs=s.onboarding?.workoutPrefs||{};
 const plannedExercise=plannedDay?.exercises.find(e=>e.id===exerciseId)||null;
 const overrideExercise=allowCatalogFallback?(overrideDay?.exercises?.find(e=>e.id===exerciseId)||null):null;
 const catalogExercise=allowCatalogFallback?(byCatalogExerciseId.get(exerciseId)||null):null;
 const rawExercise=plannedExercise||overrideExercise||catalogExercise;
 if(!rawExercise)throw apiError('EXERCISE_NOT_IN_DAY','Exercise is not scheduled in the specified workout day.',{status:400});
 const baseSets=Number(rawExercise.sets)||3;
 const baseRepMax=Number(rawExercise.repMax)||12;
 const baseRest=Number(rawExercise.restSeconds)||90;
 const exercise=rawExercise===catalogExercise?{...rawExercise,sets:baseSets,repMax:baseRepMax,restSeconds:baseRest}:rawExercise;
 const day=plannedExercise&&plannedDay
  ?plannedDay
  :{
   dayIndex:index,
   location:overrideDay?.location||plannedDay?.location||prefs.location||'gym',
   duration:overrideDay?.durationMin||plannedDay?.duration||prefs.sessionDuration||45,
   exercises:overrideDay?.exercises?.length?overrideDay.exercises:[exercise]
  };
 const primary=primaryRegions(exercise);
 const injuries=prefs.injuries||[];
 const liveProfile=s.profile?effectiveProfileWithLiveAge(s.profile,todayIso):{};
 const safetyOpts={
  noJumpMode:Boolean(opts?.noJumpMode??s?.workoutEquipmentPrefs?.noJumpMode),
  ...(Array.isArray(opts?.excludeJointStressRegions)&&opts.excludeJointStressRegions.length?{excludeJointStressRegions:opts.excludeJointStressRegions}:{})
 };
 const originalUnsafe=!isFriendlyForInjuries(exercise,injuries,liveProfile,safetyOpts);
 const usedIds=day.exercises.map(e=>e.id);
 const excluded=new Set(usedIds);
 const maxMin=day.duration??prefs.sessionDuration??45;
 const fitsTime=(e,allowUnilateralTol=false)=>{
  const next={...day,exercises:day.exercises.map(x=>x===exercise||x.id===exercise.id?{...e,sets:baseSets,repMax:baseRepMax,restSeconds:baseRest}:x)};
  const tolerance=allowUnilateralTol&&eachSide(e)&&!eachSide(exercise)?2:0;
  return estimatedSessionMinutes(next)<=maxMin+tolerance;
 };
 const rankAndFormat=(list,isSafety)=>list
  .map(cand=>{
   const {matchScore,swapReasonCode}=scoreAlternativeBiomechanics(exercise,cand,isSafety);
   return {...cand,matchScore,swapReasonCode};
  })
  .sort((a,b)=>b.matchScore-a.matchScore||score(a,day.location)-score(b,day.location)||a.id.localeCompare(b.id))
  .slice(0,6);
 const searchWaterfall=allowTol=>{
  const samePatternPool=candidates(exercise.pattern,prefs,day.location,usedIds,liveProfile,safetyOpts).filter(e=>fitsTime(e,allowTol));
  const tier1=samePatternPool.filter(e=>primary.length>0&&primary.every(r=>primaryRegions(e).includes(r)));
  if(tier1.length>0)return rankAndFormat(tier1,originalUnsafe);
  const tier2=samePatternPool.filter(e=>primary.some(r=>primaryRegions(e).includes(r)));
  if(tier2.length>0)return rankAndFormat(tier2,originalUnsafe);
  const tier3=catalog.exercises
   .filter(e=>e.modality==='strength'&&['weight_reps','bodyweight_reps'].includes(e.tracking)&&(prefs.fitnessLevel==='advanced'||e.difficulty!=='advanced')&&(prefs.fitnessLevel!=='beginner'||e.difficulty==='beginner')&&!excluded.has(e.id)&&equipmentAllowed(e,prefs,day.location)&&isFriendlyForInjuries(e,injuries,liveProfile,safetyOpts))
   .filter(e=>primary.some(r=>primaryRegions(e).includes(r)))
   .filter(e=>fitsTime(e,allowTol));
  return rankAndFormat(tier3,originalUnsafe);
 };
 // 3-tier safety-preserving waterfall (BE-P1-37): strict time budget first (AUD-35), +2m unilateral tolerance only if strict pool is empty
 const strictRes=searchWaterfall(false);
 return strictRes.length>0?strictRes:searchWaterfall(true);
}

export function scheduledSessions(s,from=clockDate(),count=14){
 const plan=s.workoutPlan;if(!plan)return [];
 const overrides=(s.scheduleOverrides||[]).filter(o=>o.planId===plan.id);
 const baseProfile=s?.profile?effectiveProfileWithLiveAge(s.profile,from):{};
 const injuries=s?.onboarding?.workoutPrefs?.injuries||[];
 const safetyOpts={noJumpMode:Boolean(s?.workoutEquipmentPrefs?.noJumpMode)};
 const sessions=[];
 for(let i=0;i<count;i++){
  const date=dateOffset(from,i),dayIndex=new Date(date+'T12:00:00Z').getUTCDay();
  let dayProfile=s?.profile?effectiveProfileWithLiveAge(s.profile,date):baseProfile;
  if(dayProfile?.maternalStatus==='pregnant_t1'&&dayProfile?.pregnancyTransitionToT2Date&&date>=dayProfile.pregnancyTransitionToT2Date){
   dayProfile={...dayProfile,maternalStatus:'pregnant_t2'};
  }
  let clinicalTransitionApplied=null;
  if(!baseProfile?.seniorMode&&dayProfile?.seniorMode){
   clinicalTransitionApplied='senior_70_transition';
  }else if(baseProfile?.maternalStatus==='pregnant_t1'&&dayProfile?.maternalStatus==='pregnant_t2'){
   clinicalTransitionApplied='pregnancy_t2_supine_transition';
  }
  const transitionMetaFor=day=>{
   if(!clinicalTransitionApplied)return {};
   const excludedExerciseIdsForDate=(day.exercises||[])
    .filter(e=>!isFriendlyForInjuries(e,injuries,dayProfile,safetyOpts))
    .map(e=>e.id);
   return {clinicalTransitionApplied,excludedExerciseIdsForDate};
  };
  for(const day of plan.days){
   const baseMeta={dayIndex:day.dayIndex,focus:day.focus,location:day.location,exerciseCount:(day.exercises||[]).length,estimatedMinutes:day.estimatedMinutes||day.duration||45,...transitionMetaFor(day)};
   if(day.dayIndex===dayIndex&&!overrides.some(o=>o.dayIndex===day.dayIndex&&o.fromDate===date))sessions.push({date,...baseMeta,moved:false,fromDate:null});
   const movedOverride=overrides.find(o=>o.dayIndex===day.dayIndex&&o.toDate===date);
   if(movedOverride)sessions.push({date,...baseMeta,moved:true,fromDate:movedOverride.fromDate});
  }
 }
 return sessions.sort((a,b)=>a.date.localeCompare(b.date));
}

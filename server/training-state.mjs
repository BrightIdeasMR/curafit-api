import {clockNow,isoNow,clockDate,clockTimeZone} from './clock.mjs';
import {catalog,eachSide,estimatedSessionMinutes} from './workouts.mjs';
import {localDate,effectiveSets} from '../coaching-shared.mjs';
export const prescriptionSignature=e=>[e.id,e.loadMode,e.tracking,e.laterality,e.sets,e.repMin,e.repMax,e.rir,e.restSeconds].join('|');
export const workingSetsOf=sets=>(Array.isArray(sets)?sets:[]).filter(x=>x.setType!=='warmup');
export function ensureTrainingState(s){
 const p=s.workoutPlan;if(!p)return s;
 p.programId||=p.id;
 for(const d of p.days)for(const e of d.exercises){
  const source=catalog.exercises.find(x=>x.id===e.id);
  if(source&&p.sourceVersion===catalog.manifest.version){e.laterality??=source.laterality;e.supportsAddedWeight??=source.supportsAddedWeight;}
  e.progressionKey||=p.programId+'|'+prescriptionSignature(e);
 }
 for(const day of p.days){
  day.estimatedMinutes=estimatedSessionMinutes(day);
  if(day.estimatedMinutes>(day.duration??s.onboarding?.workoutPrefs?.sessionDuration??45)){
   const warning='Estimated session duration including unilateral sides exceeds your selected time budget; regenerate your plan to apply the current budget.';
   p.warnings||=[];if(!p.warnings.includes(warning))p.warnings.push(warning);
  }
 }
 for(const log of s.workoutLogs||[]){
  if(log.planId!==p.id)continue;
  const day=p.days.find(d=>d.dayIndex===log.dayIndex),exercise=(day?.exercises||p.days.flatMap(d=>d.exercises)).find(e=>e.id===log.exerciseId);
  if(exercise&&!log.progressionKey)log.progressionKey=exercise.progressionKey;
 }
 for(const session of s.sessions||[]){
  if(session.planId===p.id&&!session.expectedExercises){
   const day=p.days.find(d=>d.dayIndex===session.dayIndex);if(day)session.expectedExercises=day.exercises.map(e=>({exerciseId:e.id,sets:e.sets,progressionKey:e.progressionKey,requiresBothSides:eachSide(e)}));
   session.programId||=p.programId;
  }
 }
 return s;
}
export function expectedExercises(s,day,date){
 const override=date&&s?.todayWorkoutOverrides?.[date];
 if(override&&Array.isArray(override.exercises)&&override.exercises.length){
  return override.exercises.map(e=>({exerciseId:e.id,sets:effectiveSets(s,e,date,clockNow()),progressionKey:e.progressionKey||`ovr:${override.id}:${e.id}`,requiresBothSides:eachSide(e),overrideId:override.id}));
 }
 return day.exercises.map(e=>({exerciseId:e.id,sets:effectiveSets(s,e,date,clockNow()),progressionKey:e.progressionKey,requiresBothSides:eachSide(e)}));
}
export function sessionCompletion(s,session){
 const plan=s.workoutPlan;
 const override=session.date&&s?.todayWorkoutOverrides?.[session.date];
 const expected=session.expectedExercises||(override?.exercises?.length?override.exercises.map(e=>({exerciseId:e.id,sets:e.sets,progressionKey:e.progressionKey||`ovr:${override.id}:${e.id}`,requiresBothSides:eachSide(e),overrideId:override.id})):(session.planId===plan?.id?plan.days.find(d=>d.dayIndex===session.dayIndex)?.exercises.map(e=>({exerciseId:e.id,sets:e.sets,progressionKey:e.progressionKey,requiresBothSides:eachSide(e)})):null));
 if(!expected?.length)return {completionRatio:0,expectedSets:0,actualSets:0,completedSets:0,unilateralIncompleteExerciseIds:[]};
 const painStopped=new Set(Array.isArray(s?.painStoppedExercises?.[session.date])?s.painStoppedExercises[session.date]:[]);
 const painExemptedExerciseIds=[];
 let actualSets=0,completedSets=0,total=0;
 const unilateralIncompleteExerciseIds=[];
 for(const e of expected){
  if(painStopped.has(e.exerciseId)){
   painExemptedExerciseIds.push(e.exerciseId);
   continue;
  }
  total+=e.sets;
  // Match exact planId, overrideId, OR shared progressionKey on same date/dayIndex so mid-session replace_exercise & travel overrides stay linked (X-21)
  const log=(s.workoutLogs||[]).filter(l=>!l.adHoc&&l.date===session.date&&l.dayIndex===session.dayIndex&&l.exerciseId===e.exerciseId&&(l.planId===session.planId||(e.overrideId&&l.overrideId===e.overrideId)||(e.progressionKey&&l.progressionKey===e.progressionKey))).sort((a,b)=>Date.parse(a.at)-Date.parse(b.at)).at(-1);
  const performed=Math.min(e.sets,workingSetsOf(log?.sets).length);actualSets+=performed;
  if(!e.requiresBothSides||log?.bothSides===true){completedSets+=performed;}
  else if(performed>0){unilateralIncompleteExerciseIds.push(e.exerciseId);}
 }
 return {completionRatio:total?completedSets/total:(painExemptedExerciseIds.length?1:0),expectedSets:total,actualSets,completedSets,unilateralIncompleteExerciseIds,...(painExemptedExerciseIds.length?{painExemptedExerciseIds}:{})};
}
export function reconcileSessions(s){
 for(const session of s.sessions||[]){
  const coverage=sessionCompletion(s,session);Object.assign(session,coverage);
  if(session.status==='completed'&&coverage.completionRatio<.8){session.declaredStatus||='completed';session.status=coverage.actualSets?'partial':'missed';}
  else if(session.status==='partial'&&coverage.completionRatio>=.8){session.status='completed';}
 }
}
export function forkWorkout(s,next,{oldDayIndexByNew={},carryCalendar=true}={}){
 const previous=s.workoutPlan;next.programId=previous.programId||previous.id;
 for(const day of next.days)for(const e of day.exercises){
  const old=previous.days.find(d=>d.dayIndex===(oldDayIndexByNew[day.dayIndex]??day.dayIndex))?.exercises.find(x=>x.id===e.id&&prescriptionSignature(x)===prescriptionSignature(e));
  e.progressionKey=old?.progressionKey||next.id+'|'+prescriptionSignature(e);
  delete e.suggestedKg;delete e.progressionReason;delete e.suggestionAt;
 }
 // Use user's local timezone date so schedule overrides never drop at UTC/Cairo midnight boundaries (BE-P1-22)
 const currDate=localDate(clockNow(),s?.profile?.timezone||clockTimeZone());
 const moved=carryCalendar?(s.scheduleOverrides||[]).filter(o=>o.planId===previous.id&&(o.fromDate>=currDate||o.toDate>=currDate)):[];
 s.scheduleOverrides=[...(s.scheduleOverrides||[]),...moved.map(o=>({...o,planId:next.id}))];
 s.workoutArchives||=[];s.workoutArchives.push(previous);
 s.workoutPlan=next;
 if(s.sessionAdjustment&&(!s.sessionAdjustment.expiresAt||Date.parse(s.sessionAdjustment.expiresAt)>clockNow())){
  s.sessionAdjustment={...s.sessionAdjustment,planId:next.id};
 }else{
  s.sessionAdjustment=null;
 }
 return s;
}

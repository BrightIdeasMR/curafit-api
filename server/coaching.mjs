/** @typedef {import('../types/coaching').AccountSnapshot} AccountSnapshot */
/** @typedef {import('../types/coaching').Adaptation} Adaptation */
import {settingsActions,applySettingsCommand,applyVoiceCoachingUpdate} from './coaching-settings.mjs';
import {handleCoachingCommand,currentFeedback} from '../coaching-journey.mjs';
import {usesKg} from '../exercise-load.mjs';
import {clockNow,isoNow,clockDate,clockTimeZone} from './clock.mjs';
import {makeWeek,estimateNeeds,applyDietMacroTargets,fitMeal,planningTemplates,scaleSnapshot,sumSnapshots,assessDay,validatePreferences,nutritionQualityIssues,checkPlanFeasibility,mealAvailability,mealAvailabilityWithFallback} from '../planner-core.mjs';
import {DIETS,FIXED_DIET_MEALS,assertDietDay,isDietUnsafeForProfile,normalizeFastingPreset} from '../diet-patterns.mjs';
import {CLINICAL_CONSTANTS} from '../clinical-constants.mjs';
import {EXCLUSIONS} from '../planner-exclusions.mjs';
import {catalog,workoutPlan,workoutSafetyIssues,exerciseSafetyConflictDetails,exerciseAlternatives,primaryRegions,muscleRegions,weeklySetTotals,computeWeeklyVolumeBreakdown,compactWorkoutExercise,normalizeHomeEquipment,scheduledSessions,estimatedSessionMinutes,isFriendlyForInjuries,resolveCompoundingClinicalConstraints} from './workouts.mjs';
import {recovery,accountRecovery,calorieReview,progression,hasPerformanceDrop,workoutProgressionSummary,computeIntraSessionAutoReg} from './recovery.mjs';
import {library,activePlan,foodCommand,replaceMeal,replaceMealComponent,removeMealComponent,plannedEnergyForDate,dayTotals,migratePlanGroceryChecks} from './food.mjs';
import {ensureTrainingState,forkWorkout,expectedExercises,sessionCompletion,reconcileSessions,workingSetsOf} from './training-state.mjs';
import {volumeReview} from './training-review.mjs';
import {nutritionEvidenceKey,matchingNutritionDecline} from '../nutrition-decisions.mjs';
import {localDate,dateOffset,dateForLog as validateLogDate,validDate,validTimeZone,number,integer,boolean,stringList,plainRecord,resolveClientId,MUSCLE_REGIONS,SUPPORTED_LOCALES,normalizeLocale,SUPPORTED_WELLNESS_CONDITIONS,MATERNAL_STATUSES,needsHealthConfirmation,hasActiveParqRedFlag,needsScheduleConfirmation,normalizeWeekdayDraft,canonicalInjuries,SUPPORTED_WORKOUT_INJURIES,isPregnantStatus,isPostpartumStatus,minSafeEnergyFloor,computeAgeFromBirthDate,resolveProfileBirthDateAndAge,effectiveProfileWithLiveAge,hasConflictingDiabetesConditions,hasMultiConditionClinicalReview,assertNoConflictingDiabetes,resolveUnitSystemInput,resolveRegionInput,computeActiveProteinPillars,evaluateClinicalSafetyGate,buildCalibrationMetadata,buildSpecialistHighlights,resolveEffectiveWeightKg,resolveLogicalEatingDate} from '../coaching-shared.mjs';
import {saveCustomRecipe,deleteCustomRecipe,logCardioSession,deleteCardioSession,dailyCardioMinutes,updateCycleSettings,logCycleEntry,computeCycleState} from './wellness-tools.mjs';
import {applyDiningOutLog,applyPostFeastRebalance} from './dining-out.mjs';
import {applyOpenWorkoutSession} from './workouts-adaptive-sessions.mjs';
import {applyPainTriage,applyPainT24hFollowup,applyDelayExerciseInSession,applyTodayOnlySwap,applyWorkoutEquipmentPrefs,applyMuscleRecoveryCalibrate,applyPreSessionClinicalGate} from './workout-session-actions.mjs';
import {applySaveCustomWorkoutPlan} from './custom-workout-builder.mjs';
import {applyCommitCustomMealPlan,buildCustomHybridMealPlan,buildRoutinePayloadForState,evaluateRoutineCompatibility,isProForRoutine} from './custom-meal-builder.mjs';
import {isVoluntaryFastActiveOnDate} from './nutrition-tools.mjs';
import {canonicalGroceryKey,groceryAliasKeysFor} from '../grocery-consolidation.mjs';
import {resolveClinicalNutritionProfile} from '../clinical-nutrition-matrix.mjs';
import {apiError} from '../coaching-error.mjs';

const userTz=s=>s?.profile?.timezone||clockTimeZone()||'Africa/Cairo';
const userToday=s=>localDate(clockNow(),userTz(s));
const dateForLog=(date,s)=>validateLogDate(date,clockNow(),userTz(s));
const isRamadanActiveOnDate=(rm,d)=>Boolean(rm?.enabled&&!(rm.startDate&&d&&d<rm.startDate)&&!(rm.endDate&&d&&d>rm.endDate));
export {number,SUPPORTED_WELLNESS_CONDITIONS};export const today=clockDate;
export const SUPPORTED_MILD_INJURIES=new Set(SUPPORTED_WORKOUT_INJURIES);
const SET_TYPES=new Set(['normal','warmup','dropset','failure']);
const VALID_SET_UNITS=new Set(['kg','lb','pin']);
const HHMM_RE=/^([01]\d|2[0-3]):[0-5]\d$/;
const DEFAULT_FREE_FEATURES=['core_nutrition','core_workouts','offline_sync','arabic_food_search','pantry_finder','ramadan_fasting'];

export const empty=()=>({
 schemaVersion:3,revision:0,profile:null,preferences:null,onboarding:null,
 plans:[],planRefs:[],workoutPlan:null,
 foodLogs:[],foodEntries:[],waterLogs:[],weights:[],activityLogs:[],workoutLogs:[],sessions:[],checkins:[],
 adaptations:[],history:[],coachingCases:[],coachingFeedback:[],
 foodFavorites:[],groceryChecks:{},fastingState:{mode:'off',phase:'eating',windowStart:'12:00',windowEnd:'20:00',startedAt:null,targetEndAt:null,streakDays:0},
 ramadanMode:{enabled:false,iftarTime:'18:05',suhoorCutoffTime:'04:20',workoutTiming:'post_iftar',medicalClearanceAcknowledged:false,endDate:null},
 bodyMeasurements:[],streakFreezes:[],flexEvents:[],openWorkoutSessions:[],todayWorkoutOverrides:{},coachingPause:null,
 notificationPreferences:{dailyReminder:true,workoutReminder:true,waterReminder:true,weeklyReviewReminder:true,mealReminders:false,fastingReminder:false,ramadanSuhoorReminder:false,exemptSuhoorFromQuietHours:false,streakSaverReminder:true,challengeNotifications:true,specialistNotesReminder:true,preferredWorkoutReminderMinutesBefore:30,quietHoursStart:'22:00',quietHoursEnd:'08:00',channels:['in_app']},
 voiceCoachingPreferences:{enabled:true,dialect:'auto'},
 entitlements:{tier:'free',status:'none',features:[...DEFAULT_FREE_FEATURES],updatedAt:null}
});
const clean=a=>a==null?[]:stringList(a,'selections').filter(x=>x!=='none');
export function normalize(s){
 for(const key of ['plans','workoutPlanRefs','planRefs','foodEntries','waterLogs','weights','activityLogs','workoutLogs','sessions','foodLogs','checkins','adaptations','history','coachingCases','coachingFeedback','foodFavorites','bodyMeasurements','streakFreezes','flexEvents','openWorkoutSessions','customRecipes','cardioLogs','cycleLogs'])s[key]||=[];
 s.groceryChecks||={};
 s.todayWorkoutOverrides||={};
 if(s.coachingPause===undefined)s.coachingPause=null;
 s.fastingState||={mode:'off',phase:'eating',windowStart:'12:00',windowEnd:'20:00',startedAt:null,targetEndAt:null,streakDays:0};
 s.ramadanMode||={enabled:false,iftarTime:'18:05',suhoorCutoffTime:'04:20',workoutTiming:'post_iftar',medicalClearanceAcknowledged:false,endDate:null};
 s.notificationPreferences={dailyReminder:true,workoutReminder:true,waterReminder:true,weeklyReviewReminder:true,mealReminders:false,fastingReminder:false,ramadanSuhoorReminder:false,exemptSuhoorFromQuietHours:false,streakSaverReminder:true,challengeNotifications:true,specialistNotesReminder:true,preferredWorkoutReminderMinutesBefore:30,quietHoursStart:'22:00',quietHoursEnd:'08:00',channels:['in_app'],...(s.notificationPreferences||{})};
 s.voiceCoachingPreferences={enabled:true,dialect:'auto',...(s.voiceCoachingPreferences||{})};
 s.entitlements||={tier:'free',status:'none',features:[...DEFAULT_FREE_FEATURES],updatedAt:null};
 s.schemaVersion=3;
 let reopened=false;
 for(const log of s.foodLogs)if(log.source==='entries'&&log.completionPolicy!==1){log.legacyCompletion=!!log.complete;log.complete=false;log.completionPolicy=1;log.confirmedAt=null;reopened=true;}
 if(reopened){for(const a of s.adaptations)if(a.status==='pending')a.status='superseded';s.lastReview=null;}
 if(s.profile?.birthDate)s.profile=effectiveProfileWithLiveAge(s.profile,localDate(clockNow(),s.profile.timezone||'Africa/Cairo'));
 s.workoutSafetyIssues=workoutSafetyIssues(s);
 if(s.workoutSafetyIssues.length){for(const a of s.adaptations)if(a.status==='pending')a.status='superseded';for(const day of s.workoutPlan.days)for(const exercise of day.exercises){delete exercise.suggestedKg;delete exercise.progressionReason;delete exercise.suggestionAt;}}
 const nowMs=clockNow();
 for(const day of s.workoutPlan?.days||[])for(const exercise of day.exercises||[]){
  if(exercise.suggestedKg!=null&&exercise.suggestionAt&&Number.isFinite(Date.parse(exercise.suggestionAt))&&(nowMs-Date.parse(exercise.suggestionAt))>14*86400000){
   delete exercise.suggestedKg;delete exercise.suggestedRepMin;delete exercise.progressionReason;delete exercise.suggestionAt;
  }
 }
 ensureTrainingState(s);reconcileSessions(s);return s;
}
export function dailyWaterTarget(s,date=userToday(s)){
 const w=resolveEffectiveWeightKg(s);
 const h=Number(s?.profile?.height);
 const hasHeight=Number.isFinite(h)&&h>=120&&h<=230;
 const bmi=hasHeight?w/((h/100)**2):null;
 const effectiveWeight=(hasHeight&&bmi>30)?(24*((h/100)**2)+0.35*(w-24*((h/100)**2))):w;
 const age=Number(s?.profile?.age);
 const seniorMode=Boolean(s?.profile?.seniorMode||(Number.isFinite(age)&&age>=70));
 const diseases=Array.isArray(s?.profile?.diseases)?s.profile.diseases:[];
 const isKidney=diseases.includes('kidney')||diseases.includes('kidney_disease');
 const hasGout=diseases.includes('gout');
 const hasDiabetes=diseases.some(d=>['diabetes','diabetes_t1','diabetes_t2'].includes(d));
 const hasIbs=diseases.includes('ibs');
 const hasKidneyStones=diseases.includes('kidney_stones');
 const hasHyperthyroid=diseases.includes('hyperthyroid');
 const hasGallbladder=diseases.includes('gallbladder');
 const baseMlPerKg=(isKidney||seniorMode)?30:(s?.profile?.sex==='female'?33:35);
 const baseMl=Math.round(effectiveWeight*baseMlPerKg);
 const activityMl=isKidney?0:(s?.profile?.activity==='moderate'?350:s?.profile?.activity==='active'?500:0);
 const weekday=new Date(date+'T12:00:00Z').getUTCDay();
 const externalDays=Array.isArray(s?.profile?.externalTrainingDays)?s.profile.externalTrainingDays:[];
 const schedMatch=scheduledSessions(s,date,1).find(x=>x.date===date)||null;
 const loggedSess=(s?.sessions||[]).find(x=>x.date===date&&x.status!=='missed')||null;
 const openSess=(s?.openWorkoutSessions||[]).find(x=>x.date===date)||null;
 const overrideSess=s?.todayWorkoutOverrides?.[date]||null;
 const isWorkoutDay=Boolean(schedMatch||loggedSess||openSess||overrideSess||externalDays.includes(weekday));
 const sessionMins=Number(loggedSess?.duration||openSess?.durationMin||overrideSess?.durationMin||schedMatch?.estimatedMinutes||s?.onboarding?.workoutPrefs?.sessionDuration||s?.profile?.sessionDuration||45);
 const rawTrainingMl=!isWorkoutDay?0:isKidney?250:sessionMins<=30?350:sessionMins>=61?700:500;
 const dayCardio=(s?.cardioLogs||[]).filter(c=>c.date===date);
 const totalCardioMins=dayCardio.reduce((sum,c)=>sum+Number(c.durationMinutes||0),0);
 const cardioWeightedMl=Math.round(dayCardio.reduce((sum,c)=>{
  const rate=c.intensity==='vigorous'?11:c.intensity==='low'?5:8;
  return sum+Number(c.durationMinutes||0)*rate;
 },0)/50)*50;
 const rawCardioMl=totalCardioMins<15?0:isKidney?Math.min(250,cardioWeightedMl):(!isWorkoutDay&&totalCardioMins>=30?Math.max(500,Math.min(900,cardioWeightedMl)):Math.min(900,cardioWeightedMl));
 const exerciseCap=isKidney?250:1200;
 const trainingMl=Math.min(rawTrainingMl,exerciseCap);
 const cardioMl=Math.min(rawCardioMl,Math.max(0,exerciseCap-trainingMl));
 const daySteps=(s?.activityLogs||[]).filter(a=>a.date===date).reduce((mx,a)=>Math.max(mx,Number(a.steps||0)),0);
 const stepsMl=(!isKidney&&cardioMl===0&&daySteps>=10000)?250:0;
 const diet=String(s?.preferences?.diet||s?.profile?.dietType||'balanced').toLowerCase();
 const dietMl=isKidney?0:(diet==='keto'?500:diet==='high_protein'?300:diet==='low_carb'?250:['vegan','vegetarian','mediterranean','dash'].includes(diet)?150:0);
 const maternal=s?.profile?.maternalStatus||'none';
 const maternalMl=isKidney?0:(isPregnantStatus(maternal)?300:maternal==='breastfeeding'?600:0);
 const goutMl=(!isKidney&&hasGout)?500:0;
 const clinicalMl=isKidney?0:((hasDiabetes?250:0)+(hasIbs?150:0)+(hasKidneyStones?1000:0)+(hasHyperthyroid?500:0)+(hasGallbladder?250:0));
 const region=s?.preferences?.region||s?.profile?.region||s?.profile?.region_id||'egypt';
 const warmClimateMl=(!isKidney&&['egypt','gulf'].includes(region))?200:0;
 const isRamadanActive=Boolean(s?.ramadanMode?.enabled&&!(s.ramadanMode.startDate&&date<s.ramadanMode.startDate)&&!(s.ramadanMode.endDate&&date>s.ramadanMode.endDate));
 const isFastingActive=diet==='intermittent_fasting'||Boolean(s?.fastingState?.mode&&!['off','none'].includes(s.fastingState.mode));
 const totalBonusMl=activityMl+trainingMl+cardioMl+stepsMl+dietMl+clinicalMl+maternalMl+goutMl+warmClimateMl;
 const ml=baseMl+totalBonusMl;
 const maxLiters=isKidney?2.5:seniorMode?3.5:5.0;
 const liters=Math.max(2.0,Math.min(maxLiters,Math.round((ml/1000)*10)/10));
 const targetMl=Math.round(liters*1000);
 const targetCups=Math.round(targetMl/250);
 const boostMl=trainingMl+cardioMl+stepsMl;
 const boostReason=(trainingMl>0&&cardioMl>0)?'workout_and_cardio':trainingMl>0?'workout':cardioMl>0?'cardio':stepsMl>0?'steps':'none';
 const guidanceCodes=[];
 if(isKidney)guidanceCodes.push('HYDRATION_KIDNEY_CLINICIAN_LIMIT');
 if(seniorMode)guidanceCodes.push('HYDRATION_SENIOR_SAFETY_CAP');
 if(maternalMl>0)guidanceCodes.push('MATERNAL_HYDRATION_BONUS');
 if(goutMl>0)guidanceCodes.push('GOUT_HYDRATION_BONUS');
 if(!isKidney&&hasDiabetes)guidanceCodes.push('DIABETES_HYDRATION_BONUS');
 if(!isKidney&&hasIbs)guidanceCodes.push('IBS_HYDRATION_BONUS');
 if(!isKidney&&hasKidneyStones)guidanceCodes.push('KIDNEY_STONES_HYDRATION_BONUS');
 if(!isKidney&&hasHyperthyroid)guidanceCodes.push('HYPERTHYROID_HYDRATION_BONUS');
 if(!isKidney&&hasGallbladder)guidanceCodes.push('GALLBLADDER_HYDRATION_BONUS');
 if(dietMl>0){
  if(diet==='keto')guidanceCodes.push('KETO_HYDRATION_BONUS');
  else if(diet==='high_protein')guidanceCodes.push('HIGH_PROTEIN_HYDRATION_BONUS');
  else if(diet==='low_carb')guidanceCodes.push('LOW_CARB_HYDRATION_BONUS');
  else guidanceCodes.push('HIGH_FIBER_HYDRATION_BONUS');
 }
 if(warmClimateMl>0)guidanceCodes.push('WARM_CLIMATE_HYDRATION_BONUS');
 if(trainingMl>0)guidanceCodes.push('HIGHLIGHT_TRAINING_HYDRATION_BOOST');
 if(cardioMl>0)guidanceCodes.push('CARDIO_HYDRATION_BONUS');
 if(stepsMl>0)guidanceCodes.push('HIGH_STEPS_HYDRATION_BONUS');
 if(isRamadanActive)guidanceCodes.push('HYDRATION_RAMADAN_PACING');
 else if(isFastingActive)guidanceCodes.push('HYDRATION_FASTING_PACING');
 const clinicalHydrationConstraints=resolveCompoundingClinicalConstraints(s?.profile||{},s?.onboarding?.workoutPrefs||{});
 if(clinicalHydrationConstraints.sodiumGuidanceBlocked)guidanceCodes.push('HYDRATION_SODIUM_RESTRICTED');
 return {
  liters,
  targetMl,
  targetCups,
  isWorkoutDay,
  isCardioDay:cardioMl>0,
  boostMl,
  boostReason,
  clinicianGuided:isKidney,
  ...(clinicalHydrationConstraints.sodiumGuidanceBlocked?{sodiumGuidanceBlocked:true}:{}),
  region,
  region_id:region,
  guidanceCodes,
  bonuses:{baseMl,activityMl,trainingMl,cardioMl,stepsMl,dietMl,clinicalMl,maternalMl,goutMl,warmClimateMl,totalBonusMl}
 };
}
export function resolveRestAndWorkoutWaterTargets(state,date=userToday(state)){
 const weekday=new Date(date+'T12:00:00Z').getUTCDay();
 const baseProfile={...(state?.profile||{})};
 const restDayWaterTarget=dailyWaterTarget({
  ...state,
  profile:{...baseProfile,externalTrainingDays:[]},
  workoutPlan:null,
  sessions:[],
  cardioLogs:[],
  activityLogs:[],
  openWorkoutSessions:[],
  todayWorkoutOverrides:{}
 },date);
 const workoutDayWaterTarget=dailyWaterTarget({
  ...state,
  profile:{...baseProfile,externalTrainingDays:[weekday]},
  workoutPlan:null,
  sessions:[],
  cardioLogs:[],
  activityLogs:[],
  openWorkoutSessions:[],
  todayWorkoutOverrides:{}
 },date);
 return {restDayWaterTarget,workoutDayWaterTarget};
}
function syncWaterLogTargetForDate(s,date){
 if(!date||!Array.isArray(s?.waterLogs))return;
 const existing=s.waterLogs.find(x=>x.date===date);
 if(!existing)return;
 const target=dailyWaterTarget(s,date);
 existing.targetCups=target.targetCups;
 existing.targetLiters=target.liters;
 existing.targetMl=target.targetMl;
 existing.clinicianGuided=Boolean(target.clinicianGuided);
}
function syncNutritionPlanWithWorkoutSchedule(s,currDate,reason='Workout schedule updated'){
 const current=activePlan(s);
 if(!current||!Array.isArray(current.days))return;
 const workoutDaySet=new Set(Array.isArray(s.profile?.workoutDays)?s.profile.workoutDays:[]);
 const overrides=(s.scheduleOverrides||[]).filter(o=>!s.workoutPlan?.id||o.planId===s.workoutPlan.id);
 const isWorkoutOnDate=(dStr)=>{
  if(overrides.some(o=>o.toDate===dStr))return true;
  if(overrides.some(o=>o.fromDate===dStr))return false;
  return workoutDaySet.has(new Date(dStr+'T12:00:00Z').getUTCDay());
 };
 const plan=structuredClone(current);
 plan.id='plan-'+crypto.randomUUID();
 plan.parent_id=current.id;
 plan.created_at=isoNow();
 plan.changeReason=reason;
 plan.profile=structuredClone(s.profile);
 const ccActive=Boolean(plan.targets?.carb_cycling&&plan.targets?.carb_cycling_workout_multiplier&&plan.targets?.carb_cycling_rest_multiplier);
 const floor=minSafeEnergyFloor(s.profile);
 for(const day of plan.days){
  if(day.date<currDate)continue;
  const nextIsWorkout=isWorkoutOnDate(day.date);
  const changedFlag=Boolean(day.is_workout_day)!==nextIsWorkout;
  day.is_workout_day=nextIsWorkout;
  if(ccActive&&changedFlag&&day.targets&&!(s.foodEntries||[]).some(e=>e.date===day.date)){
   const mult=nextIsWorkout?Number(plan.targets.carb_cycling_workout_multiplier):Number(plan.targets.carb_cycling_rest_multiplier);
   const baseE=Number(plan.targets.energy||day.targets.energy||2000);
   const nextE=Math.max(floor,Math.min(CLINICAL_CONSTANTS.MAX_ENERGY_CEILING,Math.round((baseE*mult)/10)*10));
   day.targets={
    ...day.targets,
    energy:nextE,
    carbs:Math.round(Math.max(0,nextE-Number(day.targets.protein||0)*4-Number(day.targets.fat||0)*9)/4*10)/10,
    carb_cycling_day_type:nextIsWorkout?'high_carb_training':'lower_carb_rest'
   };
  }
 }
 migratePlanGroceryChecks(s,current.id,plan.id,plan.created_at);
 s.plans.push(plan);
 s.active_plan_id=plan.id;
}
function discardPending(s){for(const a of s.adaptations)if(a.status==='pending')a.status='superseded';}

function defaultTimezoneForRegion(region){
 return ({egypt:'Africa/Cairo',gulf:'Asia/Riyadh',levant:'Asia/Amman',maghreb:'Africa/Casablanca'})[region]||'Africa/Cairo';
}
function defaultLocaleForRegion(region){
 return normalizeLocale(({gulf:'ar-SA',levant:'ar-JO',maghreb:'ar-MA'})[region]||'ar-EG','ar')||'ar';
}
function resolveEatingStart(d){
 if(d.ifStartHour!=null){
  const h=integer(d.ifStartHour,0,23,'ifStartHour');
  return `${String(h).padStart(2,'0')}:00`;
 }
 return d.eatingStart||'12:00';
}
function profileWithRecentBodyFat(s,baseProfile,referenceDate){
 const measurements=Array.isArray(s?.bodyMeasurements)?s.bodyMeasurements:[];
 const latestBf=[...measurements]
  .filter(m=>m&&m.bodyFatPct!=null&&Number.isFinite(Number(m.bodyFatPct))&&m.date&&m.date<=referenceDate&&m.date>=dateOffset(referenceDate,-60))
  .sort((a,b)=>String(a.date).localeCompare(String(b.date)))
  .at(-1);
 if(latestBf){
  return {...baseProfile,bodyFatPct:Number(latestBf.bodyFatPct),bodyFatPctRecordedAt:latestBf.date,referenceDate};
 }
 if(baseProfile?.bodyFatPct!=null&&Number.isFinite(Number(baseProfile.bodyFatPct))){
  return {...baseProfile,referenceDate};
 }
 return baseProfile;
}
function applyDietMacroPreview(targets,dietType,profileOrWeight){
 const prof=profileOrWeight&&typeof profileOrWeight==='object'?profileOrWeight:{weight:profileOrWeight};
 return applyDietMacroTargets(targets,dietType,prof);
}

function parseOptionalParqRedFlag(d){
 if(d?.parqRedFlag===undefined||d?.parqRedFlag===null)return null;
 return boolean(d.parqRedFlag,'parqRedFlag');
}
function assertNoConflictingConditions(diseases){
 assertNoConflictingDiabetes(diseases);
}
function clinicalAutoExcludedForDiseases(declaredDiseases=[]){
 return [...new Set([
  ...(declaredDiseases.includes('favism')?['fava']:[]),
  ...(declaredDiseases.includes('lactose_intolerance')?['dairy','milk','yogurt','cheese']:[]),
  ...(declaredDiseases.includes('celiac')?['gluten']:[])
 ])];
}
function shouldResetNutritionContext(prevProfile,nextProfile,prevPlan,nextPlan,prevTrack,nextTrack){
 if(!prevProfile||!prevPlan)return true;
 if(prevTrack!==nextTrack)return true;
 if(prevProfile.goal!==nextProfile.goal)return true;
 if(Boolean(prevProfile.recomposition)!==Boolean(nextProfile.recomposition))return true;
 if((prevProfile.goalPace||'moderate')!==(nextProfile.goalPace||'moderate'))return true;
 if((prevProfile.activity||'sedentary')!==(nextProfile.activity||'sedentary'))return true;
 if((prevProfile.maternalStatus||'none')!==(nextProfile.maternalStatus||'none'))return true;
 if(prevPlan?.targets?.energy!=null&&nextPlan?.targets?.energy!=null&&Math.abs(Number(nextPlan.targets.energy)-Number(prevPlan.targets.energy))>=100)return true;
 return false;
}
function mergeTodayPreservingLoggedSlots(prevToday,newToday,todayEntries=[]){
 if(!prevToday||!newToday){
  return {mergedToday:newToday,preservedLoggedSlotsCount:0,refreshedTodaySlotsCount:newToday?.meals?.length||0};
 }
 const loggedMealIds=new Set(todayEntries.filter(e=>e.mealId).map(e=>String(e.mealId)));
 const prevMeals=Array.isArray(prevToday.meals)?prevToday.meals:[];
 for(const entry of todayEntries){
  if(entry?.source==='planned'&&!entry.mealId&&entry.slot){
   const matched=prevMeals.find(m=>m.slot===entry.slot&&!loggedMealIds.has(String(m.id)));
   if(matched)loggedMealIds.add(String(matched.id));
  }
 }
 const loggedBySlot=new Map();
 const leftoverLogged=[];
 for(const pm of prevMeals){
  if(!loggedMealIds.has(String(pm.id)))continue;
  const arr=loggedBySlot.get(pm.slot)||[];
  arr.push(pm);
  loggedBySlot.set(pm.slot,arr);
 }
 const mergedMeals=[];
 let preservedLoggedSlotsCount=0;
 let refreshedTodaySlotsCount=0;
 for(const nm of (newToday.meals||[])){
  const slotQueue=loggedBySlot.get(nm.slot);
  if(slotQueue&&slotQueue.length){
   mergedMeals.push(structuredClone(slotQueue.shift()));
   preservedLoggedSlotsCount++;
  }else{
   mergedMeals.push(nm);
   refreshedTodaySlotsCount++;
  }
 }
 for(const rem of loggedBySlot.values()){
  for(const pm of rem){
   leftoverLogged.push(structuredClone(pm));
   preservedLoggedSlotsCount++;
  }
 }
 if(leftoverLogged.length)mergedMeals.push(...leftoverLogged);
 const loggedDrinkIds=new Set(todayEntries.filter(e=>e.plannedDrinkId).map(e=>String(e.plannedDrinkId)));
 const preservedDrinks=(Array.isArray(prevToday.plannedDrinks)?prevToday.plannedDrinks:[])
  .filter(pd=>loggedDrinkIds.has(String(pd.id)))
  .map(pd=>structuredClone(pd));
 const preservedDrinkKeys=new Set(preservedDrinks.map(pd=>String(pd.drinkId||pd.id)));
 const refreshedDrinks=(Array.isArray(newToday.plannedDrinks)?newToday.plannedDrinks:[])
  .filter(pd=>!preservedDrinkKeys.has(String(pd.drinkId||pd.id)));
 const mergedDrinks=[...preservedDrinks,...refreshedDrinks];
 const summary=sumSnapshots([...mergedMeals.map(m=>m.snapshot),...mergedDrinks.map(pd=>pd.snapshot)]);
 return {
  mergedToday:{
   ...newToday,
   ...(refreshedTodaySlotsCount===0&&prevToday.targets?{targets:structuredClone(prevToday.targets)}:{}),
   meals:mergedMeals,
   ...(mergedDrinks.length?{plannedDrinks:mergedDrinks}:{}),
   summary
  },
  preservedLoggedSlotsCount,
  refreshedTodaySlotsCount
 };
}
function buildNutritionPrefs(d,declaredDiseases,region,unitSystem='metric'){
 const dietType=d.dietType||'balanced';
 if(!Object.hasOwn(DIETS,dietType)){
  throw apiError('INVALID_DIET_TYPE','Selected dietType is not supported.',{
   status:400,
   params:{dietType},
   fieldErrors:[{field:'dietType',code:'INVALID_DIET_TYPE',message:'Selected dietType is not supported.'}]
  });
 }
 const ALLERGY_ALIAS_MAP={nut_allergy:'nuts',lactose:'dairy',lactose_intolerance:'dairy',wheat:'gluten',celiac:'gluten',seafood:'fish',fava_beans:'fava',favism:'fava'};
 const rawAllergies=clean(d.allergies).map(x=>String(x).toLowerCase());
 const mappedAllergies=rawAllergies.map(x=>ALLERGY_ALIAS_MAP[x]||x).filter(id=>EXCLUSIONS.some(g=>g.id===id));
 const rawExcluded=clean(d.excludedGroups).map(x=>x.toLowerCase());
 if(rawExcluded.some(id=>!EXCLUSIONS.some(g=>g.id===id))){
  throw apiError('INVALID_EXCLUDED_INGREDIENTS','excludedKeys or excludedGroups contains an unknown entry.',{
   status:400,
   fieldErrors:[{field:'excludedGroups',code:'INVALID_EXCLUDED_INGREDIENTS',message:'excludedGroups contains an unknown entry.'}]
  });
 }
 const fixed=FIXED_DIET_MEALS[dietType];
 const userExcludedGroups=[...new Set([...rawExcluded,...mappedAllergies])];
 const clinicalAutoExcludedGroups=clinicalAutoExcludedForDiseases(declaredDiseases);
 const excludedGroups=[...new Set([
  ...userExcludedGroups,
  ...clinicalAutoExcludedGroups
 ])];
 const baseProteins=dietType==='vegan'?['legumes','nuts']:dietType==='vegetarian'?['legumes','eggs','dairy','nuts']:['legumes','eggs','dairy','chicken','fish','meat','nuts'];
 const proteins=declaredDiseases.includes('lactose_intolerance')?baseProteins.filter(p=>p!=='dairy'):baseProteins;
 const eatingStart=resolveEatingStart(d);
 const rawIfPreset=d.ifPreset??d.fastingPreset??d.fasting;
 let resolvedFasting=fixed?.fasting||'none';
 let resolvedIfPreset=null;
 if(dietType==='intermittent_fasting'){
  const parsed=normalizeFastingPreset(rawIfPreset,'16_8');
  if(!parsed){
   throw apiError('FASTING_WINDOW_INVALID','ifPreset must be one of 12_12, 14_10, 16_8, or 18_6.',{
    status:400,
    fieldErrors:[{field:'ifPreset',code:'FASTING_WINDOW_INVALID',message:'Invalid intermittent fasting preset.'}]
   });
  }
  resolvedFasting=parsed.fasting;
  resolvedIfPreset=parsed.preset;
 }else if(rawIfPreset!=null&&rawIfPreset!==''&&rawIfPreset!=='none'&&rawIfPreset!=='off'){
  const parsed=normalizeFastingPreset(rawIfPreset,null);
  if(!parsed){
   throw apiError('FASTING_WINDOW_INVALID','ifPreset must be one of 12_12, 14_10, 16_8, or 18_6.',{
    status:400,
    fieldErrors:[{field:'ifPreset',code:'FASTING_WINDOW_INVALID',message:'Invalid intermittent fasting preset.'}]
   });
  }
  resolvedFasting=parsed.fasting;
  resolvedIfPreset=parsed.preset;
 }
 return {
  diet:dietType,
  fasting:resolvedFasting,
  ...(resolvedIfPreset?{ifPreset:resolvedIfPreset}:{}),
  eatingStart,
  carbCycling:d.carbCycling===true,
  batchPrepMode:d.batchPrepMode===true,
  dashboardDensity:['simple','pro'].includes(d.dashboardDensity)?d.dashboardDensity:'simple',
  region,
  region_id:region,
  unitSystem,
  unit_system:unitSystem,
  budget:d.budget||'medium',
  meals:fixed?.meals||integer(d.mealsCount??4,2,5,'mealsCount'),
  proteins,
  excludedKeys:[],
  excludedFoodIds:[],
  ...(userExcludedGroups.length?{userExcludedGroups}:{}),
  ...(clinicalAutoExcludedGroups.length?{clinicalAutoExcludedGroups}:{}),
  excludedGroups,
  ...(rawAllergies.length?{allergies:rawAllergies}:{})
 };
}

function buildHydrationCalibrationReasons(waterTarget,dietType){
 const reasons=[...(waterTarget?.guidanceCodes||[])];
 if(waterTarget?.bonuses?.warmClimateMl>0&&!reasons.includes('WARM_CLIMATE_HYDRATION_BONUS'))reasons.push('WARM_CLIMATE_HYDRATION_BONUS');
 if(waterTarget?.bonuses?.goutMl>0&&!reasons.includes('GOUT_HYDRATION_BONUS'))reasons.push('GOUT_HYDRATION_BONUS');
 if(waterTarget?.bonuses?.maternalMl>0&&!reasons.includes('MATERNAL_HYDRATION_BONUS'))reasons.push('MATERNAL_HYDRATION_BONUS');
 if(dietType==='dash')reasons.push('DASH_SODIUM_CEILING');
 return [...new Set(reasons)];
}

export function previewPlan(d={}){
 const normalized=normalizeWeekdayDraft(d);
 const parqRedFlag=parseOptionalParqRedFlag(normalized);
 const rawDiseases=normalized.diseases??normalized.conditions;
 const region=resolveRegionInput(normalized,'egypt');
 const unitSystem=resolveUnitSystemInput(normalized,'metric');
 const elig=evaluateEligibility({...normalized,region,unitSystem,diseases:rawDiseases});
 const tz=normalized.timezone&&validTimeZone(normalized.timezone)?normalized.timezone:defaultTimezoneForRegion(region);
 const currDate=localDate(clockNow(),tz);
 const {birthDate,age}=resolveProfileBirthDateAndAge(normalized,currDate);
 const weight=number(normalized.weight,35,250,'weight'),height=number(normalized.height,120,230,'height');
 if(!['male','female'].includes(normalized.sex))throw apiError('INVALID_SEX','sex must be male or female.',{status:400});
 const goal=normalized.goal||'maintain';
 if(!['lose','maintain','gain','muscle_gain'].includes(goal))throw apiError('INVALID_GOAL','goal must be one of lose, maintain, gain, or muscle_gain.',{status:400});
 const maternalStatus=normalized.maternalStatus||'none';
 if(!MATERNAL_STATUSES.has(maternalStatus))throw apiError('CLINICAL_REVIEW_REQUIRED','Unsupported maternalStatus value.',{status:400});
 if(maternalStatus!=='none'&&(normalized.sex!=='female'||age>50))throw apiError('INVALID_MATERNAL_PROFILE','Maternal status is only applicable to female profiles aged 18 to 50.',{status:400});
 if(isPregnantStatus(maternalStatus)&&goal==='lose')throw apiError('MATERNAL_CALORIE_CUT_BLOCKED','Calorie reductions are disabled during pregnancy for maternal safety.',{status:422});
 const bmi=weight/((height/100)**2);
 if(bmi<12.5||bmi>65)throw apiError('BMI_OUT_OF_RANGE','Calculated BMI is outside the standard CuraFit Specialist Team planning range (12.5..65).',{status:400});
 if(bmi<18.5&&goal==='lose')throw apiError('WEIGHT_LOSS_UNDERWEIGHT_UNSAFE','Weight loss plans are not suitable when current BMI is below 18.5.',{status:400});
 const targetWeight=(goal==='maintain'||normalized.targetWeight==null||normalized.targetWeight==='')?null:number(normalized.targetWeight,35,250,'targetWeight');
 const bmiWarningOverride=normalized.bmiWarningOverride===true;
 if(targetWeight&&goal==='lose'&&(targetWeight>=weight||(!bmiWarningOverride&&targetWeight/(height/100)**2<18.5))){
  throw apiError('INVALID_TARGET_WEIGHT','targetWeight is inconsistent with your goal and safe BMI floor (18.5).',{status:400});
 }
 if(targetWeight&&((goal==='gain'&&targetWeight<=weight)||(goal==='muscle_gain'&&targetWeight<weight))){
  throw apiError('INVALID_TARGET_WEIGHT','targetWeight for weight gain must be greater than current weight.',{status:400});
 }
 const declaredDiseases=clean(rawDiseases);
 assertNoConflictingConditions(declaredDiseases);
 const prefs=buildNutritionPrefs(normalized,declaredDiseases,region,unitSystem);
 const dietType=prefs.diet;
 if(normalized.serviceTrack!=='workouts_only'&&isDietUnsafeForProfile(dietType,{diseases:declaredDiseases,maternalStatus,goal})){
  throw apiError('MEDICAL_DIET_CONFLICT','The selected diet pattern is contraindicated for your declared medical conditions, maternal status, or goal.',{status:400,params:{dietType}});
 }
 if(normalized.serviceTrack!=='workouts_only'&&prefs.fasting&&prefs.fasting!=='none'&&isDietUnsafeForProfile('intermittent_fasting',{diseases:declaredDiseases,maternalStatus,goal})){
  throw apiError('MEDICAL_DIET_CONFLICT','Intermittent fasting windows are contraindicated for your declared medical conditions, maternal status, or goal.',{status:400,params:{dietType:'intermittent_fasting'}});
 }
 if(normalized.serviceTrack!=='workouts_only')validatePreferences(prefs,library);
 const extDays=Array.isArray(normalized.externalTrainingDays)?normalized.externalTrainingDays:[];
 const workoutDaysCount=normalized.serviceTrack==='nutrition_only'?extDays.length:(normalized.selectedWorkoutDays?.length?normalized.selectedWorkoutDays.length:(normalized.workoutDaysCount??3));
 const seniorMode=age>=70||normalized.seniorMode===true;
 const recomposition=goal==='muscle_gain'&&targetWeight!=null&&Math.abs(targetWeight-weight)<0.5;
 const effectiveGoalPace=(maternalStatus==='breastfeeding'&&goal==='lose')?'slow':(normalized.goalPace||'moderate');
 const previewProfile={
  age,weight,height,sex:normalized.sex,goal,
  targetWeight,goalPace:effectiveGoalPace,
  activity:normalized.activity||normalized.dailyActivity||'light',
  trainingDays:workoutDaysCount,diseases:declaredDiseases,maternalStatus,
  seniorMode,
  allowZeroExternalTraining:normalized.serviceTrack==='nutrition_only',
  recomposition,
  ketoAcknowledged:dietType==='keto',
  fastingAcknowledged:dietType==='intermittent_fasting'
 };
 const baseTargets=estimateNeeds(previewProfile);
 const targets=applyDietMacroPreview(baseTargets,dietType,previewProfile);
 const currWeekday=new Date(currDate+'T12:00:00Z').getUTCDay();
 const injuries=Array.isArray(normalized.injuries)?canonicalInjuries(clean(normalized.injuries)):[];
 const level=normalized.fitnessLevel||'beginner',loc=normalized.workoutLocation||'gym_only';
 const workoutUiModeDefault=(level==='beginner'||loc==='home_only'||seniorMode===true)?'simple':'pro';
 const reqSplit=normalized.workoutSplitPreference||'auto';
 const recommendedSplit=normalized.serviceTrack==='nutrition_only'?null:(reqSplit==='auto'?(workoutDaysCount<=3?'full_body':workoutDaysCount>=5?'ppl':'upper_lower'):((reqSplit==='upper_lower'&&workoutDaysCount<2)||(reqSplit==='ppl'&&workoutDaysCount<3)||(reqSplit==='bro_split'&&workoutDaysCount<4))?'full_body':reqSplit);
 let estimatedExercisesPerSession=null;
 const wpWarnings=[];
 const wpWarningCodes=[];
 let nutritionFeasible=true;
 let workoutFeasible=true;
 const blockingConflicts=[];
 const pushConflict=(code,field,message)=>{
  if(!blockingConflicts.some(c=>c.code===code&&c.field===field))blockingConflicts.push({code,field,message});
 };
 const multiCondReason=elig.reasons.find(r=>r.code==='MULTI_CONDITION_CLINICAL_REVIEW');
 if(multiCondReason){
  pushConflict('MULTI_CONDITION_CLINICAL_REVIEW','diseases',multiCondReason.message);
 }
 let previewWp=null;
 let resolvedWorkoutDays=normalized.serviceTrack==='nutrition_only'?extDays:(Array.isArray(normalized.selectedWorkoutDays)?normalized.selectedWorkoutDays:[]);
 if(normalized.serviceTrack!=='nutrition_only'){
  if(parqRedFlag===true){
   workoutFeasible=false;
   pushConflict('PARQ_CLEARANCE_REQUIRED','parqRedFlag','Physician clearance is required before workout planning after a positive PAR-Q screening response.');
  }
  try{
   const wp=workoutPlan({...normalized,age,seniorMode,maternalStatus,injuries,goal,diseases:declaredDiseases,goalPace:effectiveGoalPace,recomposition});
   previewWp=wp;
   if(wp?.days?.length)resolvedWorkoutDays=wp.days.map(day=>day.dayIndex);
   estimatedExercisesPerSession=wp?.days?.length?Math.round(wp.days.reduce((sum,day)=>sum+(day.exercises?.length||0),0)/wp.days.length):null;
   if(wp?.warnings?.length)wpWarnings.push(...wp.warnings);
   if(wp?.warningCodes?.length)wpWarningCodes.push(...wp.warningCodes);
   if(injuries.length>=4){
    workoutFeasible=false;
    pushConflict('MULTI_INJURY_REQUIRES_REVIEW','injuries','Four or more concurrent injuries require specialist review before workout planning; switch to nutrition_only or seek clinical clearance.');
   }
  }catch(err){
   if(err?.code==='WORKOUT_INFEASIBLE'){
    workoutFeasible=false;
    estimatedExercisesPerSession=0;
    const msg='Current injury exclusions and equipment leave no safe exercises for at least one scheduled workout day; switch to nutrition_only or seek specialist review.';
    if(!elig.reasons.some(r=>r.code==='MULTI_INJURY_REQUIRES_REVIEW')){
     elig.reasons.push({code:'MULTI_INJURY_REQUIRES_REVIEW',severity:'requires_review',message:msg});
     elig.eligibilityReasons=[...new Set([...(elig.eligibilityReasons||[]),msg])];
     elig.eligibilityReasonCodes=[...new Set([...(elig.eligibilityReasonCodes||[]),'MULTI_INJURY_REQUIRES_REVIEW'])];
     elig.status='requires_review';
     elig.permittedFunctions=['browse_food_catalog','browse_exercise_catalog','export_clinical_summary'];
     if(!elig.clinicalSummary){
      elig.clinicalSummary={generatedAt:isoNow(),...(birthDate?{birthDate}:{}),age,weightKg:weight,heightCm:height,declaredDiseases,declaredInjuries:injuries,maternalStatus,parqRedFlag:parqRedFlag??null,note:'CuraFit Specialist Team screening summary suitable for sharing with a physician, registered dietitian, or physical therapist.'};
     }
    }
    pushConflict('MULTI_INJURY_REQUIRES_REVIEW','injuries',msg);
   }else{
    throw err;
   }
  }
 }
 const baseWaterProfile={weight,height,sex:normalized.sex,age,seniorMode,activity:normalized.activity||normalized.dailyActivity||'light',maternalStatus,diseases:declaredDiseases,sessionDuration:normalized.sessionDuration??45};
 const waterPrefs={region,diet:dietType};
 const waterOnboarding={workoutPrefs:{sessionDuration:normalized.sessionDuration??45}};
 const mockState={profile:{...baseWaterProfile,externalTrainingDays:resolvedWorkoutDays,region},preferences:waterPrefs,onboarding:waterOnboarding,sessions:[],workoutPlan:null};
 const waterTarget=dailyWaterTarget(mockState,currDate);
 const {restDayWaterTarget,workoutDayWaterTarget}=resolveRestAndWorkoutWaterTargets(mockState,currDate);
 const activeProteinPillars=computeActiveProteinPillars(dietType,declaredDiseases,prefs.excludedGroups);
 const slotFallbackWarnings=[];
 const slotFallbackWarningCodes=[];
 if(normalized.serviceTrack!=='workouts_only'){
  if(activeProteinPillars.length===0){
   nutritionFeasible=false;
   pushConflict('PLAN_CONSTRAINTS_UNMET','excludedGroups','At least one protein source must remain available to build a safe nutrition plan.');
  }else{
   const nutrFeas=checkPlanFeasibility(previewProfile,prefs,library);
   if(!nutrFeas.feasible){
    nutritionFeasible=false;
    pushConflict(nutrFeas.code||'PLAN_CONSTRAINTS_UNMET',nutrFeas.field||'excludedGroups',nutrFeas.message);
   }else{
    if(Array.isArray(nutrFeas.warnings))slotFallbackWarnings.push(...nutrFeas.warnings);
    if(Array.isArray(nutrFeas.warningCodes))slotFallbackWarningCodes.push(...nutrFeas.warningCodes);
   }
  }
 }
 const extraPreviewWarnings=[...slotFallbackWarnings];
 const extraPreviewWarningCodes=[...slotFallbackWarningCodes];
 if(normalized.serviceTrack!=='workouts_only'&&Number(targets.energy)>=3000&&prefs.meals===2){
  extraPreviewWarnings.push('High daily energy target (>= 3000 kcal) split across 2 meals creates very large meal portions; consider 3-4 meals for comfort and absorption.');
  extraPreviewWarningCodes.push('HIGH_ENERGY_LOW_MEAL_COUNT_WARNING');
 }
 if(normalized.serviceTrack!=='workouts_only'&&declaredDiseases.includes('kidney')&&['vegan','vegetarian'].includes(dietType)){
  extraPreviewWarnings.push('Plant-based renal plans require close potassium and phosphorus review with your nephrologist or registered dietitian.');
  extraPreviewWarningCodes.push('CLINICAL_RENAL_MICRO_REVIEW');
 }
 const warnings=[...(targets.notes||[]),...(elig.notes||[]).map(n=>n.message),...wpWarnings,...extraPreviewWarnings];
 const warningCodes=[...new Set([...(targets.noteCodes||[]),...(elig.notes||[]).map(n=>n.code).filter(Boolean),...wpWarningCodes,...extraPreviewWarningCodes])];
 const eligibilityReasons=[...new Set([...(elig.reasons||[]).map(r=>r.message),...blockingConflicts.map(c=>c.message)])];
 const eligibilityReasonCodes=[...new Set([...(elig.reasons||[]).map(r=>r.code),...blockingConflicts.map(c=>c.code)])];
 const calibrationMetadata=buildCalibrationMetadata({
  calibrationReasons:[...warningCodes,...buildHydrationCalibrationReasons(waterTarget,dietType)],
  adjustedCalories:targets.energy,
  previousCalories:null,
  adjustedMacros:{protein:targets.protein,carbs:targets.carbs,fat:targets.fat},
  injuries:normalized.serviceTrack==='nutrition_only'?[]:injuries,
  seniorMode,
  maternalStatus,
  dietType,
  diseases:declaredDiseases,
  excludedGroups:prefs.excludedGroups,
  activeProteinPillars
 });
 const specialistHighlights=buildSpecialistHighlights({
  maternalStatus,
  seniorMode,
  diseases:declaredDiseases,
  allergies:prefs.allergies||[],
  excludedGroups:prefs.excludedGroups||[],
  injuries:normalized.serviceTrack==='nutrition_only'?[]:injuries,
  protectedJoints:calibrationMetadata.protectedJoints,
  goal,
  goalPace:effectiveGoalPace,
  recomposition,
  serviceTrack:normalized.serviceTrack,
  workoutDaysCount:normalized.serviceTrack==='nutrition_only'?extDays.length:(previewWp?.days?.length||workoutDaysCount),
  region,
  restDayWaterTarget,
  workoutDayWaterTarget,
  warningCodes
 });
 const decisionExplanations=[];
 const seenDecisionCodes=new Set();
 const pushDecisionExplanation=(entry)=>{
  if(!entry?.code||seenDecisionCodes.has(entry.code))return;
  seenDecisionCodes.add(entry.code);
  decisionExplanations.push(entry);
 };
 for(const block of [...(elig.reasons||[]),...blockingConflicts]){
  if(block?.code&&block?.message){
   pushDecisionExplanation({
    code:block.code,
    domain:'clinical_safety',
    severity:'blocking',
    ...(block.field?{recoveryField:block.field}:{}),
    message:block.message
   });
  }
 }
 if(isPregnantStatus(maternalStatus)){
  pushDecisionExplanation({
   code:'MATERNAL_PREGNANCY_LOSE_BLOCKED',
   domain:'maternal_safety',
   severity:'guardrail',
   recoveryField:'maternalStatus',
   message:'Calorie deficits and ketogenic or low-carbohydrate dieting stay paused during pregnancy to protect maternal nourishment.'
  });
 }else if(maternalStatus==='breastfeeding'){
  pushDecisionExplanation({
   code:'BREASTFEEDING_FAST_PACE_BLOCKED',
   domain:'maternal_safety',
   severity:'guardrail',
   recoveryField:'maternalStatus',
   message:'Fast weight-loss pace, ketogenic dieting, and intermittent fasting stay paused during breastfeeding to safeguard energy and milk supply.'
  });
 }
 if(seniorMode){
  pushDecisionExplanation({
   code:'SENIOR_SAFETY_MODE_ACTIVE',
   domain:'senior_safety',
   severity:'guardrail',
   recoveryField:'birthDate',
   message:'Senior 70+ comfort mode keeps calorie pacing steady, protects daily protein floors, and emphasizes joint-friendly training.'
  });
 }
 if(waterTarget?.clinicianGuided){
  pushDecisionExplanation({
   code:'HYDRATION_KIDNEY_CLINICIAN_LIMIT',
   domain:'hydration',
   severity:'guardrail',
   recoveryField:'diseases',
   message:'Daily hydration follows a conservative renal ceiling; confirm your exact fluid target with your treating clinician.'
  });
 }
 return {
  eligibility:elig,
  feasibility:{nutritionFeasible,workoutFeasible,blockingConflicts},
  targets:{...targets,kcal:targets.energy,seniorMode},
  dailyCalories:targets.energy,
  macros:{protein:targets.protein,carbs:targets.carbs,fat:targets.fat},
  waterTarget,
  restDayWaterTarget,
  workoutDayWaterTarget,
  waterTargetLiters:waterTarget.liters,
  estimatedExercisesPerSession,
  forecast:targets.forecast||null,
  estimatedWeeksMin:targets.forecast?.estimated_weeks_min??0,
  estimatedWeeksMax:targets.forecast?.estimated_weeks_max??0,
  recommendedSplit,
  seniorMode,
  computedAge:age,
  ...(birthDate?{birthDate}:{}),
  unitSystem,
  unit_system:unitSystem,
  region,
  region_id:region,
  warnings,
  warningCodes,
  eligibilityReasons,
  eligibilityReasonCodes,
  decisionExplanations,
  clinicalBlocks:elig.reasons||[],
  calibrationMetadata,
  specialistHighlights,
  workoutUiModeDefault
 };
}

export function generate(s,d,seed=crypto.randomUUID()){
 d=normalizeWeekdayDraft(d);
 const parqRedFlag=parseOptionalParqRedFlag(d);
 if(d.overwriteExisting===false&&s.profile)throw apiError('PROFILE_ALREADY_EXISTS','An existing profile already exists on this account; pass overwriteExisting: true to replace it.',{status:409});
 const rawDiseasesInput=d.diseases??d.conditions;
 const region=resolveRegionInput(d,s.preferences?.region||s.profile?.region||'egypt');
 const unitSystem=resolveUnitSystemInput(d,s.profile?.unitSystem||'metric');
 const dobTz=d.timezone&&validTimeZone(String(d.timezone).trim())?String(d.timezone).trim():defaultTimezoneForRegion(region);
 const dobRefDate=localDate(clockNow(),dobTz);
 const {birthDate,age}=resolveProfileBirthDateAndAge(d,dobRefDate);
 const weight=number(d.weight,35,250,'weight'),height=number(d.height,120,230,'height');
 if(!['male','female'].includes(d.sex))throw apiError('INVALID_SEX','sex must be male or female.',{status:400});
 if(rawDiseasesInput!=null&&!Array.isArray(rawDiseasesInput)||d.injuries!=null&&!Array.isArray(d.injuries))throw apiError('INVALID_HEALTH_FLAGS','diseases and injuries must be arrays of condition IDs.',{status:400});
 const maternalStatus=d.maternalStatus||'none';
 if(!MATERNAL_STATUSES.has(maternalStatus))throw apiError('CLINICAL_REVIEW_REQUIRED','Unsupported maternalStatus value.',{status:400});
 if(maternalStatus!=='none'&&(d.sex!=='female'||age>50))throw apiError('INVALID_MATERNAL_PROFILE','Maternal status is only applicable to female profiles aged 18 to 50.',{status:400});
 const declaredDiseases=clean(rawDiseasesInput),rawInjuries=clean(d.injuries),declaredInjuries=canonicalInjuries(rawInjuries);
 assertNoConflictingConditions(declaredDiseases);
 const unsupportedClinical=declaredDiseases.some(x=>!SUPPORTED_WELLNESS_CONDITIONS.has(x))||declaredInjuries.some(x=>!SUPPORTED_MILD_INJURIES.has(x));
 if(unsupportedClinical)throw apiError('CLINICAL_REVIEW_REQUIRED','Declared clinical conditions or injuries require direct specialist review before plan generation.',{status:400});
 if(!['lose','maintain','gain','muscle_gain'].includes(d.goal))throw apiError('INVALID_GOAL','goal must be one of lose, maintain, gain, or muscle_gain.',{status:400});
 if(isPregnantStatus(maternalStatus)&&d.goal==='lose')throw apiError('MATERNAL_CALORIE_CUT_BLOCKED','Calorie reductions are disabled during pregnancy for maternal safety.',{status:422});
 if(!['nutrition_only','workouts_only','nutrition_and_workouts'].includes(d.serviceTrack))throw apiError('INVALID_SERVICE_TRACK','serviceTrack must be one of nutrition_only, workouts_only, or nutrition_and_workouts.',{status:400});
 if(parqRedFlag===true&&d.serviceTrack!=='nutrition_only'){
  throw apiError('PARQ_CLEARANCE_REQUIRED','Physician clearance is required before workout planning after a positive PAR-Q screening response. Switch serviceTrack to nutrition_only or obtain medical clearance.',{
   status:422,
   params:{serviceTrack:d.serviceTrack},
   fieldErrors:[{field:'parqRedFlag',code:'PARQ_CLEARANCE_REQUIRED',message:'Workout plan creation is paused while parqRedFlag is true.'}]
  });
 }
 if(hasMultiConditionClinicalReview(declaredDiseases,maternalStatus)){
  throw apiError('MULTI_CONDITION_CLINICAL_REVIEW','Multiple overlapping or high-acuity clinical conditions require direct specialist review before plan generation.',{
   status:422,
   params:{conditions:declaredDiseases,maternalStatus},
   fieldErrors:[{field:'diseases',code:'MULTI_CONDITION_CLINICAL_REVIEW',message:'Declared clinical condition combination requires specialist review.'}]
  });
 }
 if(d.serviceTrack!=='nutrition_only'&&declaredInjuries.length>=4){
  throw apiError('MULTI_INJURY_REQUIRES_REVIEW','Four or more concurrent injuries require specialist review before workout planning; switch to nutrition_only or seek clinical clearance.',{
   status:422,
   params:{injuryCount:declaredInjuries.length,injuries:declaredInjuries},
   fieldErrors:[{field:'injuries',code:'MULTI_INJURY_REQUIRES_REVIEW',message:'Four or more concurrent injuries require specialist review.'}]
  });
 }
 const bmi=weight/((height/100)**2);if(bmi<12.5||bmi>65)throw apiError('BMI_OUT_OF_RANGE','Calculated BMI is outside the standard CuraFit Specialist Team planning range (12.5..65).',{status:400});if(bmi<18.5&&d.goal==='lose')throw apiError('WEIGHT_LOSS_UNDERWEIGHT_UNSAFE','Weight loss plans are not suitable when current BMI is below 18.5.',{status:400});
 const timezone=d.timezone?String(d.timezone).trim():defaultTimezoneForRegion(region);
 if(!validTimeZone(timezone))throw apiError('INVALID_TIMEZONE','Invalid IANA timezone identifier.',{status:400});
 let locale=defaultLocaleForRegion(region);
 if(d.locale!=null&&String(d.locale).trim()!==''){
  const parsedLocale=normalizeLocale(d.locale,null);
  if(!parsedLocale)throw apiError('INVALID_LOCALE','Unsupported locale code.',{status:400,params:{locale:String(d.locale).trim()},fieldErrors:[{field:'locale',code:'INVALID_LOCALE',message:'Unsupported locale code.'}]});
  locale=parsedLocale;
 }
 let cleanName=String(d.name??s.profile?.name??'').trim();
 if(d.name!==undefined&&d.name!==null&&String(d.name).trim()!==''){
  if(cleanName.length<2||cleanName.length>50||!/\p{L}/u.test(cleanName)||!/^[\p{L}\p{N}\s'-]+$/u.test(cleanName))throw apiError('INVALID_PROFILE_NAME','Profile name must be 2 to 50 valid characters.',{status:400});
 }
 const seniorMode=age>=70||d.seniorMode===true;
 let pregnancyTransitionToT2Date=null;
 if(d.pregnancyTransitionToT2Date!=null&&String(d.pregnancyTransitionToT2Date).trim()!==''){
  const rawT2Date=String(d.pregnancyTransitionToT2Date).trim();
  if(!validDate(rawT2Date))throw apiError('INVALID_DATE','pregnancyTransitionToT2Date must be a valid YYYY-MM-DD date.',{status:400,fieldErrors:[{field:'pregnancyTransitionToT2Date',code:'INVALID_DATE',message:'pregnancyTransitionToT2Date must be a valid YYYY-MM-DD date.'}]});
  if(maternalStatus==='pregnant_t1')pregnancyTransitionToT2Date=rawT2Date;
 }
 const effectiveGoalPace=(maternalStatus==='breastfeeding'&&d.goal==='lose')?'slow':(d.goalPace||'moderate');
 const wp=d.serviceTrack==='nutrition_only'?null:workoutPlan({...d,age,weight,height,seniorMode,maternalStatus,glp1Medication:Boolean(d.glp1Medication),noJumpMode:Boolean(d.noJumpMode),injuries:declaredInjuries,diseases:declaredDiseases,goalPace:effectiveGoalPace,recomposition:d.goal==='muscle_gain'&&d.targetWeight!=null&&Math.abs(Number(d.targetWeight)-weight)<0.5});
 const externalTrainingDays=d.serviceTrack!=='nutrition_only'||d.externalTrainingDays==null?[]:(Array.isArray(d.externalTrainingDays)&&d.externalTrainingDays.length<=7?[...new Set(d.externalTrainingDays.map(v=>integer(v,0,6,'externalTrainingDays')))]:(()=>{throw apiError('INVALID_EXTERNAL_TRAINING_DAYS','externalTrainingDays must be an array of up to 7 weekday integers (0..6).',{status:400});})());
 const level=wp?(d.fitnessLevel??'beginner'):(d.fitnessLevel??'beginner');
 const loc=wp?(d.workoutLocation??'gym_only'):(d.workoutLocation??'gym_only');
 const defaultUiMode=(level==='beginner'||loc==='home_only'||seniorMode===true)?'simple':'pro';
 const workoutUiMode=['simple','pro'].includes(d.workoutUiMode)?d.workoutUiMode:(s.profile?.workoutUiMode||defaultUiMode);
 const profile={
  weekdayConvention:'js_sunday_0',
  name:cleanName.slice(0,50),
  ...(birthDate?{birthDate}:{}),
  age,weight,height,sex:d.sex,goal:d.goal,
  ...(d.bodyFatPct!=null&&String(d.bodyFatPct).trim()!==''?{bodyFatPct:number(d.bodyFatPct,5,55,'bodyFatPct'),bodyFatPctRecordedAt:localDate(clockNow(),timezone)}:{}) ,
  targetWeight:(d.goal==='maintain'||d.targetWeight==null||d.targetWeight==='')?null:number(d.targetWeight,35,250,'targetWeight'),
  bmiWarningOverride:d.bmiWarningOverride===true,
  goalPace:effectiveGoalPace,
  activity:d.activity||d.dailyActivity||'light',
  timezone,locale,unitSystem,unit_system:unitSystem,region,region_id:region,seniorMode,maternalStatus,workoutUiMode,...(d.glp1Medication===true?{glp1Medication:true}:{}),...(pregnancyTransitionToT2Date?{pregnancyTransitionToT2Date}:{}),
  avatarUrl:s.profile?.avatarUrl||null,
  trainingDays:wp?.days.length||externalTrainingDays.length,
  workoutDays:wp?.days.map(x=>x.dayIndex)||externalTrainingDays,
  externalTrainingDays,
  allowZeroExternalTraining:d.serviceTrack==='nutrition_only',
  diseases:declaredDiseases,
  onboardingWeightKg:weight,
  carbCycling:d.carbCycling===true,
  batchPrepMode:d.batchPrepMode===true,
  ketoAcknowledged:d.dietType==='keto',
  fastingAcknowledged:d.dietType==='intermittent_fasting'||Boolean(d.fastingAcknowledged===true&&(d.ifPreset??d.fastingPreset??d.fasting))
 };
 if(profile.targetWeight&&profile.goal==='lose'&&(profile.targetWeight>=weight||(!profile.bmiWarningOverride&&profile.targetWeight/(height/100)**2<18.5)))throw apiError('INVALID_TARGET_WEIGHT','targetWeight is inconsistent with your goal and safe BMI floor (18.5).',{status:400});
 const prefs=buildNutritionPrefs(d,declaredDiseases,region,unitSystem);
 if(d.serviceTrack!=='workouts_only'&&isDietUnsafeForProfile(prefs.diet,{diseases:declaredDiseases,maternalStatus,goal:d.goal})){
  throw apiError('MEDICAL_DIET_CONFLICT','The selected diet pattern is contraindicated for your declared medical conditions, maternal status, or goal.',{status:400,params:{dietType:prefs.diet}});
 }
 const activeProteinPillars=computeActiveProteinPillars(prefs.diet,declaredDiseases,prefs.excludedGroups);
 if(d.serviceTrack!=='workouts_only'&&activeProteinPillars.length===0){
  throw apiError('PLAN_CONSTRAINTS_UNMET','At least one protein source must remain available to build a safe nutrition plan.',{
   status:400,
   fieldErrors:[{field:'excludedGroups',code:'PLAN_CONSTRAINTS_UNMET',message:'At least one protein source must remain available.'}]
  });
 }
 profile.recomposition=profile.goal==='muscle_gain'&&profile.targetWeight!=null&&Math.abs(profile.targetWeight-weight)<0.5;
 if(d.serviceTrack!=='workouts_only')validatePreferences(prefs,library);
 const startLocalDate=localDate(clockNow(),timezone);
 if(d.serviceTrack==='workouts_only'&&parqRedFlag!==false&&d.healthConfirmed!==true)throw apiError('HEALTH_CONFIRMATION_REQUIRED','Confirm health readiness clearance before creating or modifying a workout plan.',{status:400});
 if(profile.targetWeight&&(profile.goal==='gain'&&profile.targetWeight<=weight||profile.goal==='muscle_gain'&&profile.targetWeight<weight))throw apiError('INVALID_TARGET_WEIGHT','targetWeight for weight gain must be greater than current weight.',{status:400});
 const plan=d.serviceTrack==='workouts_only'?null:makeWeek(profileWithRecentBodyFat(s,profile,startLocalDate),prefs,library,startLocalDate,seed);
 const journeyStartedOn=s.onboarding?.journeyStartedOn??(!s.profile?startLocalDate:null);
 const previousPlanEnergy=activePlan(s)?.targets?.energy??null;
 const prevProfileForContext=s.profile?structuredClone(s.profile):null;
 const prevPlanForContext=activePlan(s);
 const prevTrackForContext=s.onboarding?.serviceTrack||null;
 if(s.profile){
  s.history.push({at:isoNow(),kind:'profile',profile:s.profile,planId:s.active_plan_id,workoutPlanId:s.workoutPlan?.id});
  if(d.overwriteExisting===true){
   if(s.routineMealProfile){
    s.routineMealProfile={...s.routineMealProfile,enabled:false,updatedAt:isoNow()};
   }
   if(Array.isArray(s.foodEntries)){
    const touchedDates=new Set();
    s.foodEntries=s.foodEntries.filter(e=>{
     if(!e)return false;
     if(e.date>=startLocalDate&&e.source==='planned'){touchedDates.add(e.date);return false;}
     return true;
    });
    if(Array.isArray(s.foodLogs)){
     s.foodLogs=s.foodLogs.filter(x=>{
      if(!x)return false;
      if(x.date>=startLocalDate&&!(s.foodEntries||[]).some(e=>e.date===x.date))return false;
      return true;
     });
    }
   }
   s.todayWorkoutOverrides={};
   s.postFeastSpread=null;
   s.lastDiningRebalance=null;
   s.seasonalFlex=null;
   if(Array.isArray(s.flexDates))s.flexDates=s.flexDates.filter(fd=>fd<startLocalDate);
   if(Array.isArray(s.scheduleOverrides))s.scheduleOverrides=s.scheduleOverrides.filter(o=>o.fromDate<startLocalDate&&o.toDate<startLocalDate);
  }
  if(profile.sex!=='female'){
   s.cycleSettings=null;
  }
 }
 s.profile=profile;s.preferences=prefs;s.nutritionAdjustment=null;
 if(wp&&s.workoutPlan){
  forkWorkout(s,wp,{carryCalendar:false});
 }else{
  if(s.workoutPlan){s.workoutArchives||=[];s.workoutArchives.push(s.workoutPlan);}
  s.workoutPlan=wp;
 }
 const normEquip=wp?normalizeHomeEquipment(stringList(d.homeEquipment??['none'],'homeEquipment',20)):['none'];
 const workoutPrefs={weekdayConvention:'js_sunday_0',fitnessLevel:level,selectedWorkoutDays:wp?.days.map(x=>x.dayIndex)||externalTrainingDays,workoutDaysCount:wp?.days.length||externalTrainingDays.length,workoutSplitPreference:wp?d.workoutSplitPreference??'auto':'auto',workoutLocation:loc,dayLocations:wp?Object.fromEntries(wp.days.map(day=>[day.dayIndex,day.location])):{},homeEquipment:normEquip,sessionDuration:wp?d.sessionDuration??45:45,injuries:rawInjuries.length?rawInjuries:['none'],healthConfirmed:d.healthConfirmed===true||parqRedFlag===false,...(typeof parqRedFlag==='boolean'?{parqRedFlag}:{}),externalTrainingDays};
 s.onboarding={serviceTrack:d.serviceTrack,workoutPrefs,isAuthenticated:true,...(journeyStartedOn?{journeyStartedOn}:{})};ensureTrainingState(s);
 const waterSnapshot=dailyWaterTarget(s,startLocalDate);
 const {restDayWaterTarget:genRestWater,workoutDayWaterTarget:genWorkoutWater}=resolveRestAndWorkoutWaterTargets(s,startLocalDate);
 const calibrationMetadata=buildCalibrationMetadata({
  calibrationReasons:[
   ...(plan?.targets?.noteCodes||[]),
   ...(wp?.warningCodes||[]),
   ...buildHydrationCalibrationReasons(waterSnapshot,prefs.diet)
  ],
  adjustedCalories:plan?.targets?.energy??null,
  previousCalories:previousPlanEnergy,
  adjustedMacros:plan?.targets?{protein:plan.targets.protein,carbs:plan.targets.carbs,fat:plan.targets.fat}:null,
  injuries:d.serviceTrack==='nutrition_only'?[]:declaredInjuries,
  seniorMode,
  maternalStatus,
  dietType:prefs.diet,
  diseases:declaredDiseases,
  excludedGroups:prefs.excludedGroups,
  activeProteinPillars
 });
 const specialistHighlights=buildSpecialistHighlights({
  maternalStatus,
  seniorMode,
  diseases:declaredDiseases,
  allergies:prefs.allergies||[],
  excludedGroups:prefs.excludedGroups||[],
  injuries:d.serviceTrack==='nutrition_only'?[]:declaredInjuries,
  protectedJoints:calibrationMetadata.protectedJoints,
  goal:profile.goal,
  goalPace:profile.goalPace,
  recomposition:profile.recomposition,
  serviceTrack:d.serviceTrack,
  workoutDaysCount:d.serviceTrack==='nutrition_only'?externalTrainingDays.length:(wp?.days?.length||externalTrainingDays.length),
  region,
  restDayWaterTarget:genRestWater,
  workoutDayWaterTarget:genWorkoutWater,
  warningCodes:[...(plan?.targets?.noteCodes||[]),...(wp?.warningCodes||[])]
 });
 s.lastCalibrationMetadata=calibrationMetadata;
 s.lastSpecialistHighlights=specialistHighlights;
 if(plan){plan.programId=plan.id;plan.created_at=isoNow();plan.effective_from=startLocalDate;plan.calibrationMetadata=calibrationMetadata;plan.specialistHighlights=specialistHighlights;s.plans.push(plan);s.active_plan_id=plan.id;}else s.active_plan_id=null;
 if(prefs.diet==='intermittent_fasting'){
  const ifSpec=normalizeFastingPreset(prefs.ifPreset??prefs.fasting,'16_8');
  const [hh,mm]=prefs.eatingStart.split(':').map(Number);
  const endH=(hh+ifSpec.windowHours)%24;
  s.fastingState={
   ...(s.fastingState||{}),
   mode:`if_${ifSpec.preset}`,
   preset:ifSpec.preset,
   windowHours:ifSpec.windowHours,
   windowStart:prefs.eatingStart,
   windowEnd:`${String(endH).padStart(2,'0')}:${String(mm).padStart(2,'0')}`
  };
 }else if(isPregnantStatus(maternalStatus)||maternalStatus==='breastfeeding'||isDietUnsafeForProfile('intermittent_fasting',profile)){
  s.fastingState={mode:'off',phase:'eating',windowStart:'12:00',windowEnd:'20:00',startedAt:null,targetEndAt:null,streakDays:s.fastingState?.streakDays||0};
  if(s.ramadanMode?.enabled&&!s.ramadanMode?.medicalClearanceAcknowledged){
   s.ramadanMode={...s.ramadanMode,enabled:false};
  }
 }else if(s.fastingState?.mode?.startsWith('if_')){
  s.fastingState={...(s.fastingState||{}),mode:'off',preset:null,windowHours:null,phase:'eating',startedAt:null,targetEndAt:null};
 }
 const materialContextChanged=shouldResetNutritionContext(prevProfileForContext,profile,prevPlanForContext,plan,prevTrackForContext,d.serviceTrack);
 if(materialContextChanged||!s.nutritionContextStartedOn){
  s.nutritionContextStartedOn=startLocalDate;
 }else if(s.nutritionContextStartedOn>startLocalDate){
  s.nutritionContextStartedOn=s.onboarding?.journeyStartedOn&&s.onboarding.journeyStartedOn<=startLocalDate
   ?s.onboarding.journeyStartedOn
   :startLocalDate;
 }
 s.lastReview=null;s.sessionAdjustment=null;discardPending(s);return s;
}
export function review(s){
 const tz=userTz(s),currDate=userToday(s);
 if(needsScheduleConfirmation(s)){discardPending(s);s.lastReview={at:isoNow(),reviewScope:'system_generated_guidance',reasonCode:'SCHEDULE_CONFIRMATION_REQUIRED',recovery:'unknown',nutrition:{action:'hold',reasonCode:'SCHEDULE_CONFIRMATION_REQUIRED',reason:'Confirm your weekly workout days before CuraFit Specialist Team training and adaptive reviews run.'},volume:{action:'hold',reasonCode:'SCHEDULE_CONFIRMATION_REQUIRED',reason:'Confirm weekly workout days first.'},workout:{completed:0,partial:0,missed:0},message:'Confirm your weekly workout days before CuraFit Specialist Team reviews run.'};return s;}
 if(hasActiveParqRedFlag(s)){discardPending(s);s.lastReview={at:isoNow(),reviewScope:'system_generated_guidance',reasonCode:'PARQ_CLEARANCE_REQUIRED',recovery:'unknown',nutrition:{action:'hold',reasonCode:'PARQ_CLEARANCE_REQUIRED',reason:'Physician clearance is required after a positive PAR-Q response before CuraFit Specialist Team training reviews run.'},volume:{action:'hold',reasonCode:'PARQ_CLEARANCE_REQUIRED',reason:'Physician clearance required first.'},workout:{completed:0,partial:0,missed:0},message:'Physician clearance is required before CuraFit Specialist Team workout reviews run.'};return s;}
 if(needsHealthConfirmation(s)){discardPending(s);s.lastReview={at:isoNow(),reviewScope:'system_generated_guidance',reasonCode:'HEALTH_CONFIRMATION_REQUIRED',recovery:'unknown',nutrition:{action:'hold',reasonCode:'HEALTH_CONFIRMATION_REQUIRED',reason:'Confirm health readiness clearance before CuraFit Specialist Team reviews run.'},volume:{action:'hold',reasonCode:'HEALTH_CONFIRMATION_REQUIRED',reason:'Confirm health readiness first.'},workout:{completed:0,partial:0,missed:0},message:'Confirm health readiness clearance before CuraFit Specialist Team reviews run.'};return s;}
 reconcileSessions(s);
 const ready=accountRecovery(s,clockNow(),tz),plan=activePlan(s),proposals=[];
 if(workoutSafetyIssues(s).length){discardPending(s);s.lastReview={at:isoNow(),reviewScope:'system_generated_guidance',reasonCode:'WORKOUT_SAFETY_EXCLUSION_HOLD',recovery:ready.status==='stop'?'stop':'hold',nutrition:{action:'hold',reasonCode:'WORKOUT_SAFETY_EXCLUSION_HOLD',reason:'Your current workout plan contains movements excluded for your declared injuries; swap them or regenerate your plan.'},message:ready.status==='stop'?ready.reasons.join(' '):'Your current workout plan contains movements excluded for your declared injuries; swap them or regenerate your plan before progressing.'};return s;}
 if(plan){
  try{
   for(const d of plan.days.filter(d=>d.date>=currDate)){
    if(plan.source==='user_hybrid_builder'){
     const dayKcal=Number(d.summary?.values?.energy??0);
     const safeMin=minSafeEnergyFloor(s.profile);
     if(dayKcal>0&&dayKcal<safeMin-25)throw new Error(`Hybrid plan day ${d.date} falls below safe minimum energy (${safeMin} kcal).`);
    }else{
     assertDietDay(d.meals.map(m=>m.snapshot),s.preferences?.diet||'balanced',d.targets||plan.targets,s.profile);
    }
   }
  }
  catch(e){discardPending(s);s.lastReview={at:isoNow(),reviewScope:'system_generated_guidance',reasonCode:'PLAN_CONSTRAINTS_VERIFICATION_FAILED',recovery:ready.status,nutrition:{action:'hold',reasonCode:'PLAN_CONSTRAINTS_VERIFICATION_FAILED',reason:'Your existing nutrition plan no longer satisfies current dietary constraints; regenerate your plan.'},message:e.message};return s;}
 }
 let nutrition={action:'hold',reasonCode:plan?'RECOVERY_NOT_READY_FOR_CALORIE_CHANGE':'WORKOUTS_ONLY_TRACK',reviewScope:'system_generated_guidance',reason:plan?'Calorie adjustments are paused until sleep and recovery readiness stabilize.':'Your account is currently on the workouts-only track with no active nutrition plan.'};
 const needsRecoveryAdvice=['caution','high'].includes(ready.status)&&!!s.workoutPlan;
 const currentAdjustment=s.sessionAdjustment;
 const acceptedRecovery=needsRecoveryAdvice&&currentAdjustment&&(!currentAdjustment.planId||currentAdjustment.planId===s.workoutPlan.id)&&Date.parse(currentAdjustment.expiresAt)>clockNow()&&currentAdjustment.setFactor===ready.setFactor;
 const declinedRecovery=needsRecoveryAdvice&&[...s.adaptations].reverse().find(a=>a.kind==='recovery'&&a.status==='rejected'&&a.setFactor===ready.setFactor&&Date.parse(a.expiresAt)>clockNow()&&(a.recoveryEvidenceAt?a.recoveryEvidenceAt===ready.asOf:Date.parse(a.at)>=Date.parse(ready.asOf)));
 if(needsRecoveryAdvice&&!acceptedRecovery&&!declinedRecovery)proposals.push({kind:'recovery',reasonCode:'RECOVERY_DELOAD_PROPOSAL',reviewScope:'system_generated_guidance',recoveryEvidenceAt:ready.asOf,setFactor:ready.setFactor,regions:Object.entries(ready.muscles).filter(([,m])=>m.status==='caution').map(([r])=>r),reason:`Based on recent recovery strain (${ready.reasons.join(' ')}), we propose temporarily reducing working sets for 24 hours; applying this adjustment requires your approval.`,expiresAt:new Date(Math.min(clockNow()+86400000,Date.parse(ready.asOf||s.checkins.at(-1)?.at)+86400000)).toISOString()});
 const profileChange=s.history.filter(h=>h.kind==='profile').at(-1)?.at;
 const contextStart=resolveEffectiveNutritionContextStart(s,currDate)||(profileChange?localDate(Date.parse(profileChange),tz):null);
 const flexSet=new Set(Array.isArray(s.flexDates)?s.flexDates:[]);
 const contextWeights=contextStart||s.weights.some(w=>flexSet.has(w.date))?s.weights.filter(w=>(!contextStart||w.date>=contextStart)&&!flexSet.has(w.date)):s.weights;
 const contextFood=contextStart||flexSet.size?s.foodLogs.filter(d=>(!contextStart||d.date>=contextStart)&&!flexSet.has(d.date)):s.foodLogs;
 const targetWeights=contextWeights.filter(w=>w.date>=dateOffset(currDate,-6)&&w.date<=currDate);
 const targetWeights14=contextWeights.filter(w=>w.date>=dateOffset(currDate,-13)&&w.date<=currDate).sort((a,b)=>a.date.localeCompare(b.date));
 const averageWeight=targetWeights.length?targetWeights.reduce((n,w)=>n+w.kg,0)/targetWeights.length:(targetWeights14.length?targetWeights14.reduce((n,w)=>n+w.kg,0)/targetWeights14.length:null);
 const spanDays14=targetWeights14.length>=2?Math.round((Date.parse(targetWeights14.at(-1).date+'T12:00:00Z')-Date.parse(targetWeights14[0].date+'T12:00:00Z'))/86400000):0;
 const liveWeightKg=resolveEffectiveWeightKg(s);
 const liveBmi=s.profile?.height?liveWeightKg/((Number(s.profile.height)/100)**2):24;
 const underweightOnLose=Boolean(plan&&s.profile.goal==='lose'&&liveBmi<18.5);
 const reachedBy7d=!s.profile.recomposition&&targetWeights.length>=3&&s.profile.targetWeight&&((s.profile.goal==='lose'&&averageWeight<=s.profile.targetWeight)||(['gain','muscle_gain'].includes(s.profile.goal)&&averageWeight>=s.profile.targetWeight));
 const reachedBy14d=!s.profile.recomposition&&targetWeights14.length>=2&&spanDays14>=5&&s.profile.targetWeight&&((s.profile.goal==='lose'&&targetWeights14.every(w=>w.kg<=s.profile.targetWeight))||(['gain','muscle_gain'].includes(s.profile.goal)&&targetWeights14.every(w=>w.kg>=s.profile.targetWeight)));
 const reached=underweightOnLose||reachedBy7d||reachedBy14d;
 const minFloor=minSafeEnergyFloor(s.profile);
 const isNutritionOnly=s.onboarding?.serviceTrack==='nutrition_only';
 const nutritionRecoveryOk=ready.status==='ready'||(isNutritionOnly&&ready.status!=='stop'&&ready.reasonCode!=='ILLNESS_HOLD'&&ready.reasonCode!=='RED_FLAGS_STOP');
 const reachedRecoveryOk=ready.status!=='stop'&&ready.reasonCode!=='ILLNESS_HOLD'&&ready.reasonCode!=='RED_FLAGS_STOP';
 const cycleState=computeCycleState(s,clockNow());
 const isRamadanNow=Boolean(s.ramadanMode?.enabled&&!(s.ramadanMode.startDate&&currDate<s.ramadanMode.startDate)&&!(s.ramadanMode.endDate&&currDate>s.ramadanMode.endDate));
 const isSeasonalFlexNow=Boolean(s.seasonalFlex?.enabled&&(!s.seasonalFlex.endDate||currDate<=s.seasonalFlex.endDate));
 const deficitAnchor=contextStart||s.onboarding?.journeyStartedOn||null;
 const deficitDays=deficitAnchor&&validDate(deficitAnchor)
  ?Math.max(0,Math.floor((Date.parse(currDate+'T12:00:00Z')-Date.parse(deficitAnchor+'T12:00:00Z'))/86400000))
  :0;
 const dietBreakSuggested=Boolean(
  plan&&
  s.profile?.goal==='lose'&&
  !s.profile?.recomposition&&
  deficitDays>=CLINICAL_CONSTANTS.DIET_BREAK_DAYS_THRESHOLD&&
  !s.adaptations.some(a=>a.kind==='maintenance'&&a.status==='accepted'&&Date.parse(a.at)>=clockNow()-CLINICAL_CONSTANTS.DIET_BREAK_DAYS_THRESHOLD*86400000)
 );
 const dietBreakSuggestion=dietBreakSuggested?{
  suggested:true,
  weeksInDeficit:Math.floor(deficitDays/7),
  reasonCode:'DIET_BREAK_8W_SUGGESTED',
  message:`You have sustained a fat-loss phase for ${Math.floor(deficitDays/7)} weeks; consider a structured 1-2 week maintenance diet break to support metabolic and appetite recovery.`
 }:null;
 if(plan&&reachedRecoveryOk&&reached){
  const maintWeight=averageWeight??liveWeightKg;
  const maintReasonCode=underweightOnLose?'UNDERWEIGHT_BMI_SAFETY_MAINTENANCE':'GOAL_WEIGHT_REACHED_MAINTENANCE';
  const maintReasonText=underweightOnLose
   ?`Your live BMI (${Math.round(liveBmi*10)/10}) is below 18.5; calorie deficits are paused and we recommend transitioning to a safe maintenance plan.`
   :`Your recent average weight (${Math.round(maintWeight*10)/10} kg) has reached your target weight; we propose transitioning to a maintenance plan.`;
  nutrition={action:'propose',reasonCode:maintReasonCode,reviewScope:'system_generated_guidance',reason:maintReasonText};
  if(!underweightOnLose&&matchingNutritionDecline(s,clockNow(),tz,'maintenance'))nutrition={...nutrition,action:'hold',reasonCode:'MAINTENANCE_ADVICE_DECLINED',reason:'Your choice to decline the maintenance transition is saved. Your goal remains unchanged until new data arrives.'};
  else{
   proposals.push({kind:'maintenance',averageWeight:maintWeight,...nutrition,nutritionEvidence:nutritionEvidenceKey(s,clockNow(),tz),expiresAt:new Date(clockNow()+7*86400000).toISOString()});
  }
 }
 else if(plan&&nutritionRecoveryOk&&s.lastVolumeChange&&clockNow()-s.lastVolumeChange<14*86400000){
  nutrition={action:'hold',reasonCode:'COOLDOWN_14D',reviewScope:'system_generated_guidance',reason:'Monitoring your response to a recent training volume adjustment; at least 14 days are required before proposing a calorie change.'};
 }
 else if(plan&&nutritionRecoveryOk){
  let trainingContext=null;
  const allRtLogs=(s.workoutLogs||[]).filter(l=>validDate(l.date)&&l.date<=currDate&&(l.sets||[]).some(x=>x?.setType!=='warmup'));
  if(s.workoutPlan&&allRtLogs.length>0){
   const firstRtDate=allRtLogs.reduce((min,l)=>!min||l.date<min?l.date:min,null);
   const daysSinceRtStart=firstRtDate?Math.max(0,Math.round((Date.parse(currDate+'T12:00:00Z')-Date.parse(firstRtDate+'T12:00:00Z'))/86400000)):null;
   const prevStart=dateOffset(currDate,-13),prevEnd=dateOffset(currDate,-7),currStart=dateOffset(currDate,-6);
   let prev7Sets=0,curr7Sets=0;
   const prevBest1Rm=new Map(),currBest1Rm=new Map();
   for(const l of allRtLogs){
    const ws=workingSetsOf(l.sets).filter(x=>!x.pain);
    if(!ws.length)continue;
    let bestLog1Rm=0;
    for(const set of ws){
     const kg=Number(set.kg||0),reps=Number(set.reps||0);
     if(kg>0&&reps>0)bestLog1Rm=Math.max(bestLog1Rm,kg*(1+reps/30));
    }
    if(l.date>=prevStart&&l.date<=prevEnd){
     prev7Sets+=ws.length;
     if(bestLog1Rm>0)prevBest1Rm.set(l.exerciseId,Math.max(prevBest1Rm.get(l.exerciseId)||0,bestLog1Rm));
    }else if(l.date>=currStart&&l.date<=currDate){
     curr7Sets+=ws.length;
     if(bestLog1Rm>0)currBest1Rm.set(l.exerciseId,Math.max(currBest1Rm.get(l.exerciseId)||0,bestLog1Rm));
    }
   }
   const weeklyVolumeDeltaPct=prev7Sets>0?Math.round(((curr7Sets-prev7Sets)/prev7Sets)*100):(curr7Sets>0?100:0);
   const adhDays=contextFood.filter(d=>d.date>=prevStart&&d.date<=currDate&&d.complete&&Number.isFinite(Number(d.adherence)));
   const adherenceAvg=adhDays.length?Math.round((adhDays.reduce((n,d)=>n+Number(d.adherence),0)/adhDays.length)*10)/10:0;
   let e1RmDeltaPct=0;
   const deltas=[];
   for(const [exId,currVal] of currBest1Rm.entries()){
    const prevVal=prevBest1Rm.get(exId);
    if(prevVal>0)deltas.push(((currVal-prevVal)/prevVal)*100);
   }
   if(deltas.length)e1RmDeltaPct=Math.round((deltas.reduce((n,x)=>n+x,0)/deltas.length)*10)/10;
   trainingContext={daysSinceRtStart,weeklyVolumeDeltaPct,curr7Sets,prev7Sets,adherenceAvg,e1RmDeltaPct};
  }
  nutrition=calorieReview(contextWeights,contextFood,s.profile.recomposition?'recomposition':s.profile.goal,Number(plan.targets.energy),clockNow(),s.lastCalorieChange||0,tz,cycleState,trainingContext);
  if(contextStart)nutrition.contextStartedOn=contextStart;
  const perfDrop=hasPerformanceDrop(s.workoutLogs,clockNow(),tz);
  if(nutrition.action==='propose'&&nutrition.delta<0&&liveBmi<18.5)nutrition={...nutrition,action:'hold',reasonCode:'UNDERWEIGHT_DEFICIT_BLOCKED',reason:'Calorie reductions are disabled when live BMI is below 18.5.'};
  if(nutrition.action==='propose'&&nutrition.delta<0&&(isRamadanNow||isSeasonalFlexNow))nutrition={...nutrition,action:'hold',reasonCode:'SEASONAL_DEFICIT_HOLD',reason:'Calorie reductions are held steady during Ramadan fasting or active seasonal flex windows.'};
  if(nutrition.action==='propose'&&nutrition.delta<0&&isPregnantStatus(s.profile.maternalStatus))nutrition={...nutrition,action:'hold',reasonCode:'MATERNAL_CALORIE_CUT_BLOCKED',reason:'Calorie reductions are disabled during pregnancy for maternal safety.'};
  if(nutrition.action==='propose'&&nutrition.delta<0&&perfDrop)nutrition={...nutrition,action:'hold',reasonCode:'PERFORMANCE_DROP_CALORIE_CUT_HOLD',reason:'Training performance declined recently; calories are held steady to protect lean mass and recovery instead of cutting further.'};
  const feedback=currentFeedback(s,'nutrition',currDate);
  if(nutrition.action==='propose'&&nutrition.delta<0&&(feedback?.hunger>=4||(feedback?.energy<=2&&feedback?.energy!=null)))nutrition={...nutrition,action:'hold',reasonCode:'APPETITE_ENERGY_REVIEW_REQUIRED',reason:'High hunger or low energy was recently logged; calories are held steady pending follow-up instead of reducing right now.'};
  if(nutrition.action==='propose'&&matchingNutritionDecline(s,clockNow(),tz,'calories'))nutrition={...nutrition,action:'hold',reasonCode:'CALORIE_ADVICE_DECLINED',reason:'Your previous choice to decline a calorie change is saved; your plan was not modified.'};
  if(nutrition.action==='propose'){
   const requestedEnergy=Number(plan.targets.energy)+nutrition.delta;
   if(requestedEnergy<minFloor)nutrition={...nutrition,action:'hold',reasonCode:'MIN_SAFE_ENERGY_FLOOR_HOLD',minEnergyFloor:minFloor,reason:`Calories were held at the safe planning floor (${minFloor} kcal) instead of reducing further.`};
   else if(requestedEnergy>CLINICAL_CONSTANTS.MAX_ENERGY_CEILING)nutrition={...nutrition,action:'hold',reasonCode:'MAX_SAFE_ENERGY_CEILING_HOLD',maxEnergyCeiling:CLINICAL_CONSTANTS.MAX_ENERGY_CEILING,reason:`Calories were held at the safe planning ceiling (${CLINICAL_CONSTANTS.MAX_ENERGY_CEILING} kcal).`};
   else try{
    validateEnergyChange(s,requestedEnergy,nutrition.delta);
    retargetPlan(structuredClone(plan),requestedEnergy,s.preferences,dateOffset(currDate,1),s.profile);
    proposals.push({kind:'calories',...nutrition,minEnergyFloor:minFloor,performanceDrop:perfDrop,nutritionEvidence:nutritionEvidenceKey(s,clockNow(),tz),expiresAt:new Date(clockNow()+86400000).toISOString()});
   }
   catch(error){if(error instanceof TypeError||error instanceof ReferenceError)throw error;nutrition={...nutrition,action:'hold',reasonCode:'PLAN_CONSTRAINTS_ADJUSTMENT_HOLD',reason:'Current calories were kept because the proposed change could not satisfy your dietary, macro, or exclusion constraints.'};}
  }
 }
 if(dietBreakSuggestion){
  nutrition={...nutrition,dietBreakSuggestion};
 }
 const volume=volumeReview(s,ready,clockNow());
 if(!proposals.length&&volume.action==='propose')proposals.push({...volume,expiresAt:new Date(Math.min(clockNow()+86400000,Date.parse(ready.asOf||s.checkins.at(-1)?.at)+86400000)).toISOString()});
 discardPending(s);
 for(const p of proposals)s.adaptations.push({...p,id:crypto.randomUUID(),baseRevision:s.revision+1,status:'pending',at:isoNow()});
 const sessions=s.sessions.filter(x=>x.date>=dateOffset(currDate,-13));
 const workoutInsights=workoutProgressionSummary(s.workoutPlan,s.workoutLogs,clockNow(),tz);
 const wTarget=dailyWaterTarget(s,currDate);
 const recentWater=(s.waterLogs||[]).filter(x=>x.date>=dateOffset(currDate,-13)&&x.date<=currDate);
 const avgCups=recentWater.length?Math.round(recentWater.reduce((sum,x)=>sum+Number(x.cups||0),0)/recentWater.length*10)/10:null;
 const hydrationReason=!recentWater.length
  ?`Log daily water intake (today's target: ${wTarget.targetCups} cups / ${wTarget.liters} L) to track hydration consistency.`
  :avgCups<wTarget.targetCups*0.7
  ?`Average logged water (${avgCups} of ${wTarget.targetCups} cups) is below today's target; targets vary by workout day and this is a logging summary, not a hydration diagnosis.`
  :`Average logged water is ${avgCups} cups across ${recentWater.length} logged day(s).`;
 const reviewCalReasons=[
  ...(proposals.length?proposals.map(p=>p.reasonCode).filter(Boolean):[]),
  ...(nutrition?.reasonCode?[nutrition.reasonCode]:[]),
  ...(dietBreakSuggestion?[dietBreakSuggestion.reasonCode]:[]),
  ...(volume?.reasonCode?[volume.reasonCode]:[]),
  ...buildHydrationCalibrationReasons(wTarget,s.preferences?.diet||'balanced')
 ];
 const proposedCal=proposals.find(p=>p.kind==='calories');
 const currentPlanEnergy=plan?.targets?.energy!=null?Number(plan.targets.energy):null;
 const reviewCalibrationMetadata=buildCalibrationMetadata({
  calibrationReasons:reviewCalReasons,
  adjustedCalories:proposedCal&&currentPlanEnergy!=null?currentPlanEnergy+Number(proposedCal.delta||0):currentPlanEnergy,
  previousCalories:currentPlanEnergy,
  adjustedMacros:plan?.targets?{protein:plan.targets.protein,carbs:plan.targets.carbs,fat:plan.targets.fat}:null,
  injuries:s.onboarding?.serviceTrack==='nutrition_only'?[]:(s.onboarding?.workoutPrefs?.injuries||[]),
  seniorMode:Boolean(s.profile?.seniorMode),
  maternalStatus:s.profile?.maternalStatus||'none',
  dietType:s.preferences?.diet||'balanced',
  diseases:s.profile?.diseases||[],
  excludedGroups:s.preferences?.excludedGroups||[]
 });
 s.lastCalibrationMetadata=reviewCalibrationMetadata;
 const recoveryAdvice={status:acceptedRecovery?'active':declinedRecovery?'declined':needsRecoveryAdvice?'pending':'not_needed',evidenceAt:ready.asOf||null,planId:s.workoutPlan?.id||null,expiresAt:acceptedRecovery?currentAdjustment.expiresAt:declinedRecovery?declinedRecovery.expiresAt:proposals.find(a=>a.kind==='recovery')?.expiresAt||null};
 s.lastReview={at:isoNow(),reviewScope:'system_generated_guidance',reasonCode:proposals.length?proposals[0].reasonCode||'ADAPTATION_PROPOSED':acceptedRecovery?'RECOVERY_ADJUSTMENT_ACTIVE':declinedRecovery?'RECOVERY_ADVICE_DECLINED':nutrition.reasonCode||'NO_CHANGE_NEEDED',recovery:ready.status,recoveryAdvice,nutrition,...(dietBreakSuggestion?{dietBreakSuggestion}:{}),volume,hydration:{avgCups,targetCups:wTarget.targetCups,targetLiters:wTarget.liters,loggedDays:recentWater.length,reason:hydrationReason},workoutInsights,workout:{partial:sessions.filter(x=>x.status==='partial').length,completed:sessions.filter(x=>x.status==='completed').length,missed:sessions.filter(x=>x.status==='missed').length},calibrationMetadata:reviewCalibrationMetadata,message:proposals.length?'A new CuraFit Specialist Team recommendation is ready for your review and approval.':acceptedRecovery?'Your approved temporary set reduction is currently active.':declinedRecovery?'Your choice to decline the set reduction is saved; your plan was not modified.':'No plan adjustment is proposed based on current evidence; review coverage and readiness details below.'};
 return s;
}
export function retargetPlan(plan,energy,prefs,effective,profile=null){
 const effectiveProfile=profile||plan.profile||{};
 const factor=energy/Number(plan.targets.energy),previous=structuredClone(plan.targets);
 const isPregnant=isPregnantStatus(effectiveProfile?.maternalStatus);
 const hasGlycemic=Array.isArray(effectiveProfile?.diseases)&&effectiveProfile.diseases.some(d=>['diabetes','diabetes_t1','diabetes_t2','insulin_resistance','pcos'].includes(d));
 const calcMacrosForEnergy=(targetE)=>{
  const fatShare=Math.max(0.20,Math.min(0.45,Number(previous.fat)*9/Math.max(1,Number(previous.energy)-Number(previous.protein)*4)));
  let fat=Math.round(Math.max(targetE*0.20,(targetE-previous.protein*4)*fatShare)/9);
  let carbs=Math.round(Math.max(0,targetE-previous.protein*4-fat*9)/4);
  if(isPregnant&&!['keto','low_carb'].includes(prefs?.diet)&&carbs<CLINICAL_CONSTANTS.PREGNANCY_MIN_CARBS_G){
   carbs=CLINICAL_CONSTANTS.PREGNANCY_MIN_CARBS_G;
   fat=Math.round(Math.max(targetE*0.20,targetE-previous.protein*4-carbs*4)/9);
  }
  if(hasGlycemic&&!['keto','low_carb'].includes(prefs?.diet)){
   const maxGlycCarbs=Math.round((targetE*0.44)/4);
   if(carbs>maxGlycCarbs){
    carbs=maxGlycCarbs;
    fat=Math.round(Math.max(targetE*0.20,targetE-previous.protein*4-carbs*4)/9);
   }
  }
  return {energy:targetE,protein:previous.protein,fat,carbs};
 };
 const baseMacros=calcMacrosForEnergy(energy);
 plan.targets.energy=baseMacros.energy;plan.targets.protein=baseMacros.protein;plan.targets.fat=baseMacros.fat;plan.targets.carbs=baseMacros.carbs;
 const ccActive=Boolean(plan.targets?.carb_cycling&&plan.targets?.carb_cycling_workout_multiplier&&plan.targets?.carb_cycling_rest_multiplier);
 const floor=minSafeEnergyFloor(effectiveProfile);
 const templateMap=new Map();
 for(const t of library.templates||[])templateMap.set(t.id,t);
 try{
  for(const t of planningTemplates(library,prefs||{diet:'balanced',region:'egypt'},true,effectiveProfile))templateMap.set(t.id,t);
 }catch{}
 const fitOpts={
  capProtein:Boolean(effectiveProfile?.diseases?.includes('kidney')||effectiveProfile?.diseases?.includes('gout')),
  reduceCarbs:Boolean(hasGlycemic&&!['keto','low_carb'].includes(prefs?.diet||'balanced'))
 };
 for(const day of plan.days){
  day.targets||=structuredClone(previous);
  if(day.date<effective)continue;
  // Validate existing stored day snapshots before template refit so corrupted/violating legacy plans fail safely
  assertDietDay(day.meals.map(m=>m.snapshot),prefs.diet,day.targets,effectiveProfile);
  if(nutritionQualityIssues(sumSnapshots(day.meals.map(m=>m.snapshot)),day.targets).length){
   throw apiError('ENERGY_CHANGE_TARGETS_UNMET','Proposed calorie change cannot satisfy minimum protein or nutrition targets.',{status:400});
  }
  const prevDayEnergy=Number(day.targets.energy||previous.energy||energy);
  const nextDayEnergy=ccActive
   ?Math.max(floor,Math.min(CLINICAL_CONSTANTS.MAX_ENERGY_CEILING,Math.round((energy*(day.is_workout_day?Number(plan.targets.carb_cycling_workout_multiplier):Number(plan.targets.carb_cycling_rest_multiplier)))/10)*10))
   :energy;
  const dayMacros=calcMacrosForEnergy(nextDayEnergy);
  const dayFactor=nextDayEnergy/Math.max(1,prevDayEnergy);
  day.targets={...structuredClone(plan.targets),...dayMacros,...(ccActive?{carb_cycling_day_type:day.is_workout_day?'high_carb_training':'lower_carb_rest'}:{})};
  for(const meal of day.meals){
   meal.id=crypto.randomUUID();
   const nextMealEnergy=Math.max(1,Math.round(Number(meal.target_energy||meal.snapshot?.values?.energy||300)*dayFactor*10)/10);
   const fixedMealProtein=Number(meal.target_protein??meal.snapshot?.values?.protein??0);
   meal.target_energy=nextMealEnergy;
   meal.target_protein=fixedMealProtein;
   const tpl=meal.snapshot?.template_id?templateMap.get(meal.snapshot.template_id):null;
   if(tpl){
    meal.snapshot=fitMeal(tpl,nextMealEnergy,fixedMealProtein,library,fitOpts);
   }else{
    meal.snapshot=scaleSnapshot(meal.snapshot,dayFactor);
   }
  }
  const mains=day.meals.filter(m=>m.slot!=='snack');
  if(mains.length){
   for(let pass=0;pass<3;pass++){
    const cur=sumSnapshots(day.meals.map(m=>m.snapshot)).values;
    const eGap=day.targets.energy-Number(cur.energy);
    const pGap=day.targets.protein-Number(cur.protein);
    if(Math.abs(eGap)<day.targets.energy*0.02&&Math.abs(pGap)<day.targets.protein*0.025)break;
    for(const m of mains){
     const tpl=m.snapshot?.template_id?templateMap.get(m.snapshot.template_id):null;
     if(!tpl)continue;
     const nextE=Math.max(1,Number(m.snapshot.values.energy)+eGap/mains.length);
     const nextP=Math.max(1,Number(m.snapshot.values.protein)+pGap/mains.length);
     const candidate=fitMeal(tpl,nextE,nextP,library,fitOpts);
     const nextSnaps=day.meals.map(x=>x===m?candidate:x.snapshot);
     try{assertDietDay(nextSnaps,prefs.diet,day.targets,effectiveProfile);}catch{continue;}
     const curErr=Math.abs(Number(cur.energy)-day.targets.energy)/Math.max(1,day.targets.energy)+Math.abs(Number(cur.protein)-day.targets.protein)/Math.max(1,day.targets.protein)*2;
     const nextSum=sumSnapshots(nextSnaps).values;
     const nextErr=Math.abs(Number(nextSum.energy)-day.targets.energy)/Math.max(1,day.targets.energy)+Math.abs(Number(nextSum.protein)-day.targets.protein)/Math.max(1,day.targets.protein)*2;
     if(nextErr<curErr)m.snapshot=candidate;
    }
   }
  }
  assertDietDay(day.meals.map(m=>m.snapshot),prefs.diet,day.targets,effectiveProfile);
  day.summary=sumSnapshots(day.meals.map(m=>m.snapshot));if(nutritionQualityIssues(day.summary,day.targets).length)throw apiError('ENERGY_CHANGE_TARGETS_UNMET','Proposed calorie change cannot satisfy minimum protein or nutrition targets.',{status:400});
 }
 plan.warnings=plan.days.flatMap(d=>{const messages=assessDay(d.summary,d.targets||plan.targets,{userModified:Boolean(d.userModified),diet:prefs?.diet,conditions:d.targets?.medical_conditions||effectiveProfile?.diseases});return messages.length?[{date:d.date,messages}]:[];});
 return plan;
}
function validateEnergyChange(s,energy,delta=0){
 if(delta<0&&isPregnantStatus(s.profile?.maternalStatus))throw apiError('MATERNAL_CALORIE_CUT_BLOCKED','Calorie reductions are disabled during pregnancy for maternal safety.',{status:422});
 const floor=minSafeEnergyFloor(s.profile);
 if(energy<floor||energy>4200)throw apiError('ENERGY_CHANGE_OUT_OF_RANGE','Adjusted daily calories exceed safe planning bounds (1200/1500/1600/1800..4200 kcal).',{status:400});
 if(delta<0&&s.profile){
  const baseTdee=Number(activePlan(s)?.targets?.tdee)||estimateNeeds(s.profile).tdee;
  if(s.profile.maternalStatus==='breastfeeding'&&energy<Math.round((baseTdee+400-300)/10)*10){
   throw apiError('ENERGY_CHANGE_OUT_OF_RANGE','Breastfeeding deficit cannot exceed -300 kcal/day below lactation maintenance.',{status:400});
  }
  if(s.profile.seniorMode&&energy<Math.round((baseTdee-400)/10)*10){
   throw apiError('ENERGY_CHANGE_OUT_OF_RANGE','Senior safety mode (70+) caps daily calorie deficit at -400 kcal/day.',{status:400});
  }
 }
}
function generateWeeklyPlanWithRoutine(s,planProfile,prefs,startDate,seed,acceptedEnergy=null,{calibrationEvents=null,skipRoutine=false}={}){
 const enrichedProfile=profileWithRecentBodyFat(s,planProfile,startDate);
 if(!skipRoutine&&s.routineMealProfile?.enabled){
  const tempState={
   ...s,
   profile:enrichedProfile,
   preferences:prefs,
   ...(acceptedEnergy!=null?{nutritionAdjustment:{energy:acceptedEnergy}}:{})
  };
  const routinePayload=buildRoutinePayloadForState(tempState,{
   isRamadan:Boolean(s.ramadanMode?.enabled),
   isPro:isProForRoutine(s),
   startDate
  });
  if(routinePayload){
   try{
    const res=buildCustomHybridMealPlan(tempState,routinePayload,{previewOnly:false,now:clockNow(),recalculateTargets:true});
    if(res.canCommit){
     if(s.routineMealProfile)s.routineMealProfile={...s.routineMealProfile,pausedConflicts:[]};
     return {
      id:`plan-${seed}`,
      start_date:res.days[0]?.date||startDate,
      end_date:res.days.at(-1)?.date||res.endDate,
      source:'user_hybrid_builder',
      autoFillGaps:res.autoFillGaps,
      profile:structuredClone(enrichedProfile),
      preferences:structuredClone(prefs||{}),
      targets:structuredClone(res.targets),
      days:res.days,
      warnings:res.warnings,
      clinicalWarnings:res.clinicalWarnings,
      engine_version:'weekly-planner-0.11.0',
      data_version:library.data_version
     };
    }
    const conflicts=[
     ...(res.clinicalWarnings||[]).filter(w=>w.severity==='blocked').map(w=>({code:w.code,slot:w.slot||null,message:w.message})),
     ...(res.gaps||[]).filter(g=>g.severity==='hard').map(g=>({code:g.type,slot:g.slot||null,message:g.message}))
    ];
    if(s.routineMealProfile){
     s.routineMealProfile={...s.routineMealProfile,enabled:false,pausedConflicts:conflicts,updatedAt:isoNow()};
    }
    if(Array.isArray(calibrationEvents)){
     calibrationEvents.push({code:'ROUTINE_PAUSED_DUE_TO_CONFLICT',domain:'nutrition',message:'Your saved meal routine was paused because one or more dishes conflict with your updated settings; your draft is preserved for editing.'});
    }
   }catch(err){
    if(s.routineMealProfile){
     s.routineMealProfile={...s.routineMealProfile,enabled:false,pausedConflicts:[{code:err?.code||'ROUTINE_INCOMPATIBLE',message:err?.message||'Saved routine conflicts with updated settings.'}],updatedAt:isoNow()};
    }
    if(Array.isArray(calibrationEvents)){
     calibrationEvents.push({code:'ROUTINE_PAUSED_DUE_TO_CONFLICT',domain:'nutrition',message:'Your saved meal routine was paused because one or more dishes conflict with your updated settings; your draft is preserved for editing.'});
    }
   }
  }
 }
 if(isRamadanActiveOnDate(s.ramadanMode,startDate)){
  try{
   const ramState={
    ...s,
    profile:enrichedProfile,
    preferences:prefs,
    ...(acceptedEnergy!=null?{nutritionAdjustment:{energy:acceptedEnergy}}:{})
   };
   const ramRes=buildCustomHybridMealPlan(
    ramState,
    {slots:{},dailyDrinks:[],autoFillGaps:true,startDate},
    {previewOnly:false,now:clockNow(),allowAutoOnly:true,recalculateTargets:true}
   );
   if(ramRes.canCommit){
    return {
     id:`plan-${seed}`,
     start_date:ramRes.days[0]?.date||startDate,
     end_date:ramRes.days.at(-1)?.date||ramRes.endDate,
     source:'ramadan_schedule',
     autoFillGaps:true,
     profile:structuredClone(enrichedProfile),
     preferences:structuredClone(prefs||{}),
     targets:structuredClone(ramRes.targets),
     days:ramRes.days,
     warnings:ramRes.warnings,
     clinicalWarnings:ramRes.clinicalWarnings,
     engine_version:'weekly-planner-0.11.0',
     data_version:library.data_version
    };
   }
  }catch{}
 }
 return makeWeek(enrichedProfile,prefs,library,startDate,seed,acceptedEnergy);
}
function adjustCalories(s,a){
 const currDate=userToday(s);
 if(s.profile?.birthDate)s.profile=effectiveProfileWithLiveAge(s.profile,currDate);
 const previous=activePlan(s),energy=Number(previous.targets.energy)+a.delta;
 validateEnergyChange(s,energy,a.delta);
 const effective=dateOffset(currDate,1);
 if(s.foodEntries.some(e=>e.date>=effective))throw apiError('FUTURE_FOOD_ENTRIES_CONFLICT','Food logs already exist on or after the effective adjustment date.',{status:400});
 let plan;
 if(previous.source==='user_hybrid_builder'&&s.routineMealProfile?.enabled){
  const reSolved=generateWeeklyPlanWithRoutine(s,{...s.profile,weight:resolveEffectiveWeightKg(s)},s.preferences,previous.start_date||currDate,crypto.randomUUID(),energy);
  plan=structuredClone(reSolved);
  plan.id='plan-'+crypto.randomUUID();plan.programId=previous.programId||previous.id;plan.parent_id=previous.id;plan.created_at=isoNow();plan.effective_from=effective;plan.changeReason=a.reason;
  plan.days=plan.days.map(d=>{
   if(d.date<effective){
    const prevDay=(previous.days||[]).find(pd=>pd.date===d.date);
    if(prevDay)return structuredClone(prevDay);
   }
   return d;
  });
 }else{
  plan=structuredClone(previous);
  plan.id='plan-'+crypto.randomUUID();plan.programId=previous.programId||previous.id;plan.parent_id=previous.id;plan.created_at=isoNow();plan.effective_from=effective;plan.changeReason=a.reason;
  retargetPlan(plan,energy,s.preferences,effective,s.profile);
 }
 const calMeta=buildCalibrationMetadata({
  calibrationReasons:[a.reasonCode||'CALORIE_ADAPTATION_APPLIED',...(plan.targets?.noteCodes||[]),...buildHydrationCalibrationReasons(dailyWaterTarget(s,currDate),s.preferences?.diet||'balanced')],
  adjustedCalories:plan.targets.energy,
  previousCalories:previous.targets.energy,
  adjustedMacros:{protein:plan.targets.protein,carbs:plan.targets.carbs,fat:plan.targets.fat},
  injuries:s.onboarding?.serviceTrack==='nutrition_only'?[]:(s.onboarding?.workoutPrefs?.injuries||[]),
  seniorMode:Boolean(s.profile?.seniorMode),
  maternalStatus:s.profile?.maternalStatus||'none',
  dietType:s.preferences?.diet||'balanced',
  diseases:s.profile?.diseases||[],
  excludedGroups:s.preferences?.excludedGroups||[]
 });
 plan.calibrationMetadata=calMeta;
 s.lastCalibrationMetadata=calMeta;
 migratePlanGroceryChecks(s,previous.id,plan.id,plan.created_at);
 s.plans.push(plan);s.active_plan_id=plan.id;s.lastCalorieChange=clockNow();s.nutritionAdjustment={energy,protein:plan.targets.protein,effectiveFrom:effective,reason:a.reason};
}
export function command(input,action,p){
 const s=normalize(input);
 if(action==='generate')return generate(s,p);
 if(!s.profile)throw apiError('PROFILE_REQUIRED','Complete onboarding profile generation before running this command.',{status:400});
 if(['coaching_feedback','coaching_decision','coaching_outcome','coaching_ack'].includes(action))return handleCoachingCommand(s,action,p,clockNow());
 const tz=userTz(s),currDate=userToday(s);
 if(settingsActions.has(action)){const result=applySettingsCommand(s,action,p);if(['steps','activity'].includes(action))syncWaterLogTargetForDate(result,p?.date||currDate);result.lastReview=null;if(['steps','activity'].includes(action)&&p?.preservePending!==true)discardPending(result);return result;}
 if(action!=='review')s.lastReview=null;
 if(!['review','adaptation','timezone','notification_preferences','voice_coaching_preferences','workout_ui_mode','profile_update','profile_clinical_update','food_favorite','grocery_toggle','grocery_batch_toggle','fasting_log','ramadan_mode','voluntary_fast_mode','seasonal_flex','cycle_gentle_session','body_measurement','streak_freeze','post_feast_rebalance','open_workout_session','save_custom_workout_plan','commit_custom_meal_plan','pain_triage','pain_t24h_followup','delay_exercise_in_session','today_only_swap','workout_equipment_prefs','muscle_recovery_calibrate','pre_session_clinical_gate'].includes(action))discardPending(s);
 if(action==='confirm_schedule'){
  if(!needsScheduleConfirmation(s))throw apiError('SCHEDULE_ALREADY_CONFIRMED','Workout schedule weekday convention has already been confirmed.',{status:400});
  const map=plainRecord(p.dayMap,'dayMap'),before=s.workoutPlan;
  if(Object.keys(map).length!==before.days.length||before.days.some(d=>!Object.hasOwn(map,String(d.dayIndex)))||new Set(Object.values(map).map(v=>integer(v,0,6,'weekday'))).size!==before.days.length)throw apiError('INVALID_SCHEDULE_MAPPING','Provide a unique weekday index (0..6) for each workout day in dayMap.',{status:400});
  const next=structuredClone(before),reverse={};next.id=crypto.randomUUID();next.parent_id=before.id;next.version++;
  for(const day of next.days){const old=day.dayIndex;day.dayIndex=integer(map[old],0,6,'weekday');reverse[day.dayIndex]=old;}
  next.days.sort((a,b)=>a.dayIndex-b.dayIndex);forkWorkout(s,next,{oldDayIndexByNew:reverse,carryCalendar:false});
  s.history.push({kind:'schedule_basis_confirmation',at:isoNow(),previousId:before.id,nextId:next.id,dayMap:structuredClone(map),previousOverrides:(s.scheduleOverrides||[]).filter(o=>o.planId===before.id)});
  s.onboarding||={serviceTrack:s.active_plan_id?'nutrition_and_workouts':'workouts_only',workoutPrefs:{}};s.onboarding.workoutPrefs||={};s.profile.weekdayConvention='js_sunday_0';s.profile.workoutDays=next.days.map(d=>d.dayIndex);s.onboarding.workoutPrefs.weekdayConvention='js_sunday_0';s.onboarding.workoutPrefs.selectedWorkoutDays=s.profile.workoutDays;s.onboarding.workoutPrefs.dayLocations=Object.fromEntries(next.days.map(d=>[d.dayIndex,d.location]));
  syncNutritionPlanWithWorkoutSchedule(s,currDate,'Workout schedule weekdays confirmed');
  discardPending(s);return s;
 }
 if(action==='confirm_health'){if(s.onboarding?.workoutPrefs?.parqRedFlag===true)throw apiError('PARQ_CLEARANCE_REQUIRED','An explicit PAR-Q red flag cannot be bypassed via confirm_health; obtain physician clearance or switch serviceTrack to nutrition_only.',{status:422});if(!needsHealthConfirmation(s))throw apiError('HEALTH_ALREADY_CONFIRMED','Health readiness has already been confirmed.',{status:400});if(p.healthy!==true||p.injuryFree!==true)throw apiError('HEALTH_CONFIRMATION_REQUIRED','Confirm health readiness clearance before creating or modifying a workout plan.',{status:400});s.onboarding.workoutPrefs.healthConfirmed=true;s.onboarding.workoutPrefs.healthConfirmedAt=isoNow();discardPending(s);return s;}
 if(['food_entry','food_entry_batch','food_entry_update','food_delete','food_complete','food_switch_to_entries'].includes(action))return foodCommand(s,action,p);
 if(action==='replace_meal')return replaceMeal(s,p);
 if(action==='replace_meal_component')return replaceMealComponent(s,p);
 if(action==='remove_meal_component')return removeMealComponent(s,p);
 if(action==='renew_plan'){
  const current=activePlan(s);if(!current)throw apiError('PLAN_NOT_ACTIVE_FOR_TRACK','No active nutrition plan exists for a workouts-only track.',{status:400});
  const earlyRenew=p?.earlyRenew===true;
  if(!earlyRenew&&current.days.at(-1).date>=currDate)throw apiError('PLAN_STILL_ACTIVE','Current weekly nutrition plan is still active; renewal is allowed after it ends or with earlyRenew: true.',{status:400});
  if(earlyRenew){
   const remainingPlanDays=(current.days||[]).filter(d=>d.date>currDate).length;
   const recentEarlyCount=(s.history||[]).filter(h=>h.kind==='plan_renewal'&&h.earlyRenew&&Date.parse(h.at)>=clockNow()-7*86400000).length;
   if(remainingPlanDays>2&&recentEarlyCount>=2){
    throw apiError('EARLY_RENEWAL_LIMIT_REACHED','Early plan renewal limit (2 per 7 days while more than 2 days remain) has been reached.',{status:409,params:{remainingDays:remainingPlanDays,maxEarlyRenewalsPerWeek:2,remainingPlanDays,maxPerWeek:2}});
   }
  }
  const start=currDate;
  if(s.profile?.birthDate)s.profile=effectiveProfileWithLiveAge(s.profile,currDate);
  const liveWeight=resolveEffectiveWeightKg(s);
  const renewProfile={...s.profile,weight:liveWeight};
  const effectiveFrom=earlyRenew?dateOffset(currDate,1):start;
  if((s.foodEntries||[]).some(e=>e.date>=effectiveFrom)){
   throw apiError('FUTURE_FOOD_ENTRIES_CONFLICT','Food logs already exist on or after the renewal effective date.',{status:400});
  }
  const next=generateWeeklyPlanWithRoutine(s,renewProfile,s.preferences,start,crypto.randomUUID(),s.nutritionAdjustment?.energy??null);
  if(earlyRenew){
   const todayPlanDay=current.days.find(d=>d.date===currDate);
   if(todayPlanDay)next.days[0]=structuredClone(todayPlanDay);
   next.changeReason='Early weekly plan renewal (today preserved)';
  }
  // Carry forward unexpired post-feast gentle spread onto renewed future days (X-27)
  const spread=s.postFeastSpread;
  if(spread&&spread.mode==='gentle_spread'&&Number(spread.dailyReductionKcal)>0&&Array.isArray(spread.affectedDates)){
   const floor=minSafeEnergyFloor(renewProfile);
   for(const d of next.days){
    if(d.date<effectiveFrom||!spread.affectedDates.includes(d.date))continue;
    const baseE=Number(d.targets?.energy??next.targets?.energy??2000);
    const nextE=Math.max(floor,Math.round(baseE-Number(spread.dailyReductionKcal)));
    if(nextE<baseE){
     d.targets={...(d.targets||next.targets),energy:nextE,postFeastAdjustmentKcal:-(baseE-nextE)};
     const ratio=Math.max(0.85,nextE/Math.max(1,baseE));
     for(const m of d.meals||[])if(m.snapshot)m.snapshot=scaleSnapshot(m.snapshot,ratio);
     d.summary=sumSnapshots(d.meals.map(m=>m.snapshot));
    }
   }
  }
  next.warnings=next.days.flatMap(d=>{
   const messages=assessDay(d.summary,d.targets||next.targets,{userModified:Boolean(d.userModified),diet:s.preferences?.diet||next.preferences?.diet,conditions:d.targets?.medical_conditions||renewProfile?.diseases});
   return messages.length?[{date:d.date,messages}]:[];
  });
  next.created_at=isoNow();next.programId=current.programId||current.id;next.parent_id=current.id;next.effective_from=effectiveFrom;
  const renewWater=dailyWaterTarget(s,currDate);
  const renewCalMeta=buildCalibrationMetadata({
   calibrationReasons:['PLAN_WEEKLY_RENEWAL',...(next.targets?.noteCodes||[]),...buildHydrationCalibrationReasons(renewWater,s.preferences?.diet||'balanced')],
   adjustedCalories:next.targets?.energy??null,
   previousCalories:current.targets?.energy??null,
   adjustedMacros:next.targets?{protein:next.targets.protein,carbs:next.targets.carbs,fat:next.targets.fat}:null,
   injuries:s.onboarding?.serviceTrack==='nutrition_only'?[]:(s.onboarding?.workoutPrefs?.injuries||[]),
   seniorMode:Boolean(s.profile?.seniorMode),
   maternalStatus:s.profile?.maternalStatus||'none',
   dietType:s.preferences?.diet||'balanced',
   diseases:s.profile?.diseases||[],
   excludedGroups:s.preferences?.excludedGroups||[]
  });
  const renewTrack=s.onboarding?.serviceTrack||'nutrition_and_workouts';
  const renewTrainDays=renewTrack==='nutrition_only'?(s.profile?.externalTrainingDays?.length||0):(s.workoutPlan?.days?.length||s.profile?.workoutDays?.length||0);
  const {restDayWaterTarget:renewRestWater,workoutDayWaterTarget:renewWorkoutWater}=resolveRestAndWorkoutWaterTargets(s,currDate);
  const renewHighlights=buildSpecialistHighlights({
   maternalStatus:s.profile?.maternalStatus||'none',
   seniorMode:Boolean(s.profile?.seniorMode),
   diseases:s.profile?.diseases||[],
   allergies:s.preferences?.allergies||[],
   excludedGroups:s.preferences?.excludedGroups||[],
   injuries:renewTrack==='nutrition_only'?[]:(s.onboarding?.workoutPrefs?.injuries||[]),
   protectedJoints:renewCalMeta.protectedJoints,
   goal:s.profile?.goal||'maintain',
   goalPace:s.profile?.goalPace||'moderate',
   recomposition:Boolean(s.profile?.recomposition),
   serviceTrack:renewTrack,
   workoutDaysCount:renewTrainDays,
   region:s.preferences?.region||s.profile?.region||'egypt',
   restDayWaterTarget:renewRestWater,
   workoutDayWaterTarget:renewWorkoutWater,
   warningCodes:next.targets?.noteCodes||[]
  });
  next.calibrationMetadata=renewCalMeta;
  next.specialistHighlights=renewHighlights;
  s.lastCalibrationMetadata=renewCalMeta;
  s.lastSpecialistHighlights=renewHighlights;
  migratePlanGroceryChecks(s,current.id,next.id,next.created_at);
  s.history.push({kind:'plan_renewal',earlyRenew,at:next.created_at,fromPlanId:current.id,toPlanId:next.id});
  s.plans.push(next);s.active_plan_id=next.id;
 }else if(action==='weight'){
  const date=dateForLog(p.date||currDate,s),kg=number(p.kg,35,250,'kg');
  const source=['manual','health_connect','apple_health','wearable'].includes(p.source)?p.source:'manual';
  const externalRecordId=p.externalRecordId?String(p.externalRecordId).slice(0,120):null;
  if(externalRecordId&&(s.weights||[]).some(x=>x.externalRecordId===externalRecordId)){s._weightSkipped=true;return s;}
  const existingOnDate=(s.weights||[]).find(x=>x.date===date);
  if(p.protectManual===true&&existingOnDate&&existingOnDate.source==='manual'){s._weightSkipped=true;return s;}
  s._weightSkipped=false;
  s.weights=s.weights.filter(x=>x.date!==date);
  s.weights.push({date,kg,source,...(externalRecordId?{externalRecordId}:{}),at:isoNow()});
  if(s.profile){
   if(s.profile.onboardingWeightKg==null&&Number.isFinite(Number(s.profile.weight)))s.profile.onboardingWeightKg=Number(s.profile.weight);
   s.profile.weight=resolveEffectiveWeightKg(s);
  }
 }else if(action==='water'){
  const defaultWaterDate=resolveLogicalEatingDate(s,clockNow(),tz);
  const date=dateForLog(p.date||defaultWaterDate,s),target=dailyWaterTarget(s,date);
  const existing=(s.waterLogs||[]).find(x=>x.date===date);
  const cups=p.addCups!=null?Math.max(0,Math.min(30,(existing?.cups||0)+integer(p.addCups,-30,30,'addCups'))):integer(p.cups,0,30,'cups');
  const nowTs=isoNow();
  s.waterLogs=(s.waterLogs||[]).filter(x=>x.date!==date);
  s.waterLogs.push({date,cups,liters:Math.round(cups*0.25*100)/100,targetCups:target.targetCups,targetLiters:target.liters,targetMl:target.targetMl,clinicianGuided:Boolean(target.clinicianGuided),firstLoggedAt:existing?.firstLoggedAt||nowTs,at:nowTs});
 }else if(action==='food'){
  const date=dateForLog(p.date,s),plan=activePlan(s);if(s.foodEntries.some(e=>e.date===date))throw apiError('DAILY_TOTAL_REQUIRES_DETAILED_CONVERSION','This day has detailed food entries; use food_complete instead.',{status:400});
  const energy=number(p.energy,0,10000,'energy'),complete=boolean(p.complete,'complete'),plannedEnergy=plannedEnergyForDate(s,date);
  const protein=p.protein==null||p.protein===''?null:number(p.protein,0,600,'protein');
  const carbs=p.carbs==null||p.carbs===''?null:number(p.carbs,0,1500,'carbs');
  const fat=p.fat==null||p.fat===''?null:number(p.fat,0,500,'fat');
  s.foodLogs=s.foodLogs.filter(x=>x.date!==date);s.foodLogs.push({date,complete,adherence:plannedEnergy?Math.max(0,Math.round(100-Math.abs(energy-plannedEnergy)/plannedEnergy*100)):null,energy,...(protein!=null?{protein}:{}),...(carbs!=null?{carbs}:{}),...(fat!=null?{fat}:{}),plannedEnergy,planId:plan?.id,source:'daily_total',completionPolicy:1,confirmedAt:complete?isoNow():null});
 }else if(action==='recovery'){
  for(const key of ['pain','illness','redFlags'])if(typeof p[key]!=='boolean')throw apiError('RECOVERY_FLAGS_REQUIRED','Boolean flags pain, illness, and redFlags are required for recovery check-ins.',{status:400});
  const sorenessByRegion={};for(const [key,v]of Object.entries(p.sorenessByRegion==null?{}:plainRecord(p.sorenessByRegion,'sorenessByRegion'))){if(!Object.hasOwn(MUSCLE_REGIONS,key))throw apiError('INVALID_MUSCLE_REGION',`Unknown muscle region key: ${key}.`,{status:400,params:{region:key}});sorenessByRegion[key]=number(v,0,10,'soreness');}
  const painRegions=p.painRegions||[];if(!Array.isArray(painRegions)||painRegions.some(r=>typeof r!=='string'||!Object.hasOwn(MUSCLE_REGIONS,r)))throw apiError('INVALID_PAIN_REGIONS','painRegions must be an array of supported muscle region keys.',{status:400});
  const c={at:isoNow(),date:p.date?dateForLog(p.date,s):currDate,sleepHours:number(p.sleepHours,0,24,'sleepHours'),sleepQuality:integer(p.sleepQuality,1,5,'sleepQuality'),fatigue:integer(p.fatigue,1,5,'fatigue'),stress:p.stress==null||p.stress===''?null:integer(p.stress,1,5,'stress'),soreness:number(p.soreness??0,0,10,'soreness'),sorenessByRegion,painRegions,pain:p.pain||painRegions.length>0,illness:p.illness,redFlags:p.redFlags};
  s.checkins=s.checkins.filter(x=>x.date!==c.date);s.checkins.push(c);
  // Preserve active comeback or cycle_gentle_session deload unless urgent illness/redFlags occur (BE-P1-26)
  const keepGentleAdj=s.sessionAdjustment&&['comeback','cycle_gentle_session'].includes(s.sessionAdjustment.source)&&Date.parse(s.sessionAdjustment.expiresAt)>clockNow()&&!c.redFlags&&!c.illness;
  if(!keepGentleAdj)s.sessionAdjustment=null;
  for(const day of s.workoutPlan?.days||[])for(const exercise of day.exercises){delete exercise.suggestedKg;delete exercise.progressionReason;}
 }else if(action==='workout'){
  let date=dateForLog(p.date||currDate,s);
  let isMidnightAnchored=false;
  if(p.sessionStartLocalDate!=null&&String(p.sessionStartLocalDate).trim()!==''){
   const startDate=dateForLog(String(p.sessionStartLocalDate).trim(),s);
   if(startDate<dateOffset(currDate,-1)||startDate>currDate){
    throw apiError('INVALID_DATE','sessionStartLocalDate must be today or yesterday in YYYY-MM-DD format.',{status:400,params:{field:'sessionStartLocalDate'}});
   }
   date=startDate;
   isMidnightAnchored=startDate===dateOffset(currDate,-1);
  }
  const override=s.todayWorkoutOverrides?.[date]||null;
  const dayIndex=integer(p.dayIndex??override?.dayIndex,0,6,'dayIndex');
  const plannedDay=s.workoutPlan?.days.find(d=>d.dayIndex===dayIndex)||null;
  const overrideExercise=override&&Array.isArray(override.exercises)?override.exercises.find(x=>x.id===p.exerciseId):null;
  const isOverrideLog=Boolean(overrideExercise&&(!plannedDay||!plannedDay.exercises.some(x=>x.id===p.exerciseId)||override.dayIndex===dayIndex));
  const day=isOverrideLog?{dayIndex:override.dayIndex??dayIndex,exercises:override.exercises,estimatedMinutes:override.estimatedMinutes||override.durationMin||30,duration:override.durationMin||30}:plannedDay;
  const exercise=isOverrideLog?overrideExercise:plannedDay?.exercises.find(x=>x.id===p.exerciseId);
  if(!exercise)throw apiError('EXERCISE_NOT_IN_DAY','Exercise is not scheduled in the specified workout day.',{status:400});
  if(!Array.isArray(p.sets)||p.sets.length<1||p.sets.length>15)throw apiError('WORKOUT_SETS_REQUIRED','sets array must contain between 1 and 15 performed sets.',{status:400});
  const entryMode=p.entryMode==null?'pro':(['simple','pro'].includes(p.entryMode)?p.entryMode:(()=>{throw apiError('INVALID_WORKOUT_UI_MODE','entryMode must be simple or pro.',{status:400});})());
  const supersetGroupId=p.supersetGroupId!=null?String(p.supersetGroupId).slice(0,64):null;
  const loadedBodyweight=exercise.supportsAddedWeight===true&&(p.weightedBodyweight===true||p.sets.some(x=>x.addedKg!=null));
  const acceptsKg=usesKg(exercise)||loadedBodyweight;
  const sets=p.sets.map(x=>{
   const setType=x.setType==null?'normal':(SET_TYPES.has(x.setType)?x.setType:'normal');
   const rawKg=loadedBodyweight&&!usesKg(exercise)?(x.addedKg??x.kg):x.kg;
   let displayUnit=null;
   if(x.displayUnit!=null){
    const rawUnit=String(x.displayUnit).trim().toLowerCase();
    if(!VALID_SET_UNITS.has(rawUnit))throw apiError('VALIDATION_ERROR','displayUnit must be kg, lb, or pin.',{status:400});
    displayUnit=rawUnit;
   }
   const pinNumber=x.pinNumber!=null&&x.pinNumber!==''?integer(x.pinNumber,1,40,'pinNumber'):null;
   const tareWeightKg=x.tareWeightKg!=null&&x.tareWeightKg!==''?number(x.tareWeightKg,0,100,'tareWeightKg'):null;
   let pulleyRatio=null;
   if(x.pulleyRatio!=null&&x.pulleyRatio!==''){
    const pr=Number(x.pulleyRatio);
    if(![1,2].includes(pr))throw apiError('VALIDATION_ERROR','pulleyRatio must be 1 or 2.',{status:400});
    pulleyRatio=pr;
   }
   return {
    kg:acceptsKg?(rawKg==null?0:number(rawKg,0,500,'kg')):0,
    reps:number(x.reps,1,100,'reps'),
    rir:x.rir==null?null:number(x.rir,0,10,'rir'),
    pain:boolean(x.pain,'pain',false),
    ...(setType!=='normal'?{setType}:{}),
    ...(displayUnit?{displayUnit}:{}),
    ...(pinNumber!=null?{pinNumber}:{}),
    ...(tareWeightKg!=null?{tareWeightKg}:{}),
    ...(pulleyRatio!=null?{pulleyRatio}:{})
   };
  });
  if(sets.some(x=>!Number.isInteger(x.reps)))throw apiError('WORKOUT_REPS_MUST_BE_INTEGER','Performed set reps must be whole integers.',{status:400});
  const workoutClinical=resolveCompoundingClinicalConstraints(effectiveProfileWithLiveAge(s.profile,date),s.workoutEquipmentPrefs||{});
  if(workoutClinical.blockFailureSetType&&sets.some(x=>x.setType==='failure')){
   throw apiError('FAILURE_SET_CLINICALLY_BLOCKED','Training to muscular failure is disabled for your clinical safety profile; keep 2 to 3 reps in reserve.',{status:422});
  }
  const logPlanId=isOverrideLog?(s.workoutPlan?.id||`override:${override.id}`):s.workoutPlan.id;
  const logProgKey=isOverrideLog?(exercise.progressionKey||`ovr:${override.id}:${exercise.id}`):exercise.progressionKey;
  const existing=s.workoutLogs.find(l=>!l.adHoc&&l.date===date&&l.exerciseId===exercise.id&&l.dayIndex===(day?.dayIndex??null)&&l.planId===logPlanId);
  const requestedId=resolveClientId(p.clientId??p.id,p.clientId!==undefined?'clientId':'id');
  const wNotes=p.notes!=null?String(p.notes).trim().slice(0,300)||null:null;
  const reorderedAfterFatigue=p.reorderedAfterFatigue===true||Boolean((s.todaySessionReorders?.[date]?.delayedExerciseIds||[]).includes(exercise.id));
  const entry={id:existing?.id||requestedId||crypto.randomUUID(),at:isoNow(),date,exerciseId:exercise.id,dayIndex:day?.dayIndex??null,planId:logPlanId,...(isOverrideLog?{overrideId:override.id}:{}),loadMode:exercise.loadMode,progressionKey:logProgKey,laterality:exercise.laterality,bothSides:boolean(p.bothSides,'bothSides',false),entryMode,...(reorderedAfterFatigue?{reorderedAfterFatigue:true}:{}),...(supersetGroupId?{supersetGroupId}:{}),...(wNotes?{notes:wNotes}:{}),sets,increment:!acceptsKg||p.increment==null||p.increment===''?null:number(p.increment,.1,20,'increment')};
  if(existing)s.workoutLogs=s.workoutLogs.filter(l=>l.id!==existing.id);s.workoutLogs.push(entry);
  if(!sets.some(set=>set.pain===true)){
   const autoReg=computeIntraSessionAutoReg(exercise,sets,{unitSystem:s.profile?.unitSystem||'metric'});
   if(autoReg)s._lastWorkoutAutoReg=autoReg;
  }
  if(p.autoSession===true){
   const autoSess={id:crypto.randomUUID(),date,dayIndex:day.dayIndex,planId:logPlanId,programId:s.workoutPlan?.programId||logPlanId,...(isOverrideLog?{overrideId:override.id}:{}),status:'completed',expectedExercises:expectedExercises(s,day,date)};
   Object.assign(autoSess,sessionCompletion(s,autoSess));
   autoSess.status=autoSess.completionRatio>=.8?'completed':'partial';
   autoSess.estimatedDuration=day.estimatedMinutes||day.duration||45;
   autoSess.duration=null;
   autoSess.rpe=null;autoSess.metricsSource='automatic_coverage';
   s.sessions=s.sessions.filter(x=>!(x.date===date&&x.dayIndex===day.dayIndex&&x.planId===logPlanId));
   s.sessions.push(autoSess);
  }
  reconcileSessions(s);
  syncWaterLogTargetForDate(s,date);
  // Immediate pain response protocol + cross-plan progression clear (BE-P0-19, BE-P1-42)
  if(sets.some(set=>set.pain===true)){
   const affectedRegions=muscleRegions(exercise);
   const affectedSet=new Set(affectedRegions);
   for(const d of s.workoutPlan?.days||[]){
    for(const ex of d.exercises||[]){
     if(muscleRegions(ex).some(r=>affectedSet.has(r))){
      delete ex.suggestedKg;delete ex.suggestedRepMin;delete ex.suggestedRepMax;delete ex.progressionReason;delete ex.progressionReasonCode;delete ex.suggestionAt;
     }
    }
   }
   for(const a of s.adaptations||[]){if(a.status==='pending'&&a.kind==='weekly_volume'){a.status='superseded';a.supersededAt=isoNow();}}
   const safeAlternatives=(!isOverrideLog&&plannedDay)?(()=>{try{return exerciseAlternatives(s,dayIndex,exercise.id).slice(0,3).map(a=>({exerciseId:a.id,name:a.name,pattern:a.pattern,matchScore:a.matchScore,swapReasonCode:a.swapReasonCode}));}catch{return [];}})():[];
   const remainingAffectedExerciseIds=(day?.exercises||[]).filter(ex=>ex.id!==exercise.id&&muscleRegions(ex).some(r=>affectedSet.has(r))).map(ex=>ex.id);
   s._lastPainResponse={painHoldTriggered:true,affectedRegions,safeAlternatives,remainingAffectedExerciseIds};
  }
  if(isOverrideLog)return s;
  if(workoutSafetyIssues(s).length){delete exercise.suggestedKg;delete exercise.suggestedRepMin;delete exercise.suggestedRepMax;delete exercise.progressionReason;delete exercise.progressionReasonCode;delete exercise.suggestionAt;return s;}
  const ready=accountRecovery(s,clockNow(),tz);const localBlocked=muscleRegions(exercise).some(r=>['caution','hold'].includes(ready.muscles[r]?.status));
  const next=progression({...exercise,planId:s.workoutPlan.id},s.workoutLogs,{...ready,progressionAllowed:ready.progressionAllowed&&!needsHealthConfirmation(s)&&!needsScheduleConfirmation(s)&&!localBlocked&&(date===currDate||isMidnightAnchored)},{now:clockNow(),tz,unitSystem:s.profile?.unitSystem||'metric',equipmentPrefs:{...(s.workoutEquipmentPrefs||{}),...(s.exerciseEquipmentPrefs?.[exercise.id]||{})}});
  delete exercise.suggestedKg;delete exercise.suggestedRepMin;delete exercise.suggestedRepMax;delete exercise.progressionReason;delete exercise.progressionReasonCode;delete exercise.suggestionAt;
  if(next.action==='increase'){exercise.suggestedKg=next.kg;exercise.suggestedDisplayLoad=next.suggestedDisplayLoad;exercise.suggestedUnit=next.suggestedUnit;exercise.suggestedRepMin=next.nextTargetReps??exercise.repMin;exercise.progressionReason=next.reason;exercise.progressionReasonCode=next.reasonCode;exercise.suggestionAt=isoNow();}
  else if(next.action==='extend_reps'){exercise.suggestedRepMax=next.nextRepMax;exercise.progressionReason=next.reason;exercise.progressionReasonCode=next.reasonCode;exercise.suggestionAt=isoNow();}
 }else if(action==='ad_hoc_exercise'){
  const ex=catalog.exercises.find(e=>e.id===p.exerciseId);
  if(!ex||!Array.isArray(p.sets)||p.sets.length<1||p.sets.length>15)throw apiError('AD_HOC_EXERCISE_INVALID','Ad-hoc exercise payload requires a valid catalog exerciseId and 1 to 15 performed sets.',{status:400});
  const date=dateForLog(p.date||currDate,s);
  const liveProfile=effectiveProfileWithLiveAge(s.profile,date);
  const injuries=canonicalInjuries(s.onboarding?.workoutPrefs?.injuries||[]);
  const ready=accountRecovery(s,clockNow(),tz);
  if(ready.status==='stop'||hasActiveParqRedFlag(s))throw apiError('RED_FLAG_STOP_ACTIVE','Workout logging is paused while a medical red-flag stop or PAR-Q clearance hold is active.',{status:403});
  if(needsHealthConfirmation(s))throw apiError('HEALTH_CONFIRMATION_REQUIRED','Confirm health readiness clearance before logging workout exercises.',{status:400});
  if(injuries.length>=4)throw apiError('MULTI_INJURY_REQUIRES_REVIEW','Four or more concurrent injuries require specialist review before workout logging.',{status:422,params:{injuryCount:injuries.length,injuries:injuries.join(',')}});
  const safety=exerciseSafetyConflictDetails(ex,injuries,liveProfile);
  if(!safety.safe){
   if(safety.blocked){
    throw apiError('WORKOUT_CUSTOM_MATERNAL_BLOCKED',`Exercise ${ex.name} is contraindicated during pregnancy and cannot be logged.`,{status:422,params:{count:1,exerciseIds:ex.id}});
   }
   if(p.overrideInjuryWarning!==true){
    const reasonText=safety.reasons.join(', ')||'profile_safety_filter';
    throw apiError('AD_HOC_INJURY_WARNING',`This exercise conflicts with your declared safety constraints (${reasonText}); pass overrideInjuryWarning: true to log it anyway.`,{status:409,params:{injuries:reasonText}});
   }
  }
  const dayIndex=p.dayIndex==null?new Date(date+'T12:00:00Z').getUTCDay():integer(p.dayIndex,0,6,'dayIndex');
  const acceptsKg=usesKg(ex)||ex.supportsAddedWeight===true;
  const sets=p.sets.map(x=>({kg:acceptsKg?(x.kg==null?(x.addedKg==null?0:number(x.addedKg,0,500,'kg')):number(x.kg,0,500,'kg')):0,reps:integer(x.reps,1,100,'reps'),rir:x.rir==null?null:number(x.rir,0,10,'rir'),pain:boolean(x.pain,'pain',false),...(x.setType&&SET_TYPES.has(x.setType)&&x.setType!=='normal'?{setType:x.setType}:{})}));
  const adHocClinical=resolveCompoundingClinicalConstraints(liveProfile,s.workoutEquipmentPrefs||{});
  if(adHocClinical.blockFailureSetType&&sets.some(x=>x.setType==='failure')){
   throw apiError('FAILURE_SET_CLINICALLY_BLOCKED','Training to muscular failure is disabled for your clinical safety profile; keep 2 to 3 reps in reserve.',{status:422});
  }
  const requestedId=resolveClientId(p.clientId??p.id,p.clientId!==undefined?'clientId':'id');
  if(requestedId&&(s.workoutLogs||[]).some(l=>l.id===requestedId))throw apiError('DUPLICATE_CLIENT_ID','An entry with the provided clientId already exists.',{status:409,params:{clientId:requestedId}});
  const adNotes=p.notes!=null?String(p.notes).trim().slice(0,300)||null:null;
  const entry={id:requestedId||crypto.randomUUID(),at:isoNow(),date,exerciseId:ex.id,dayIndex,planId:s.workoutPlan?.id||'ad_hoc',adHoc:true,loadMode:ex.loadMode,laterality:ex.laterality,bothSides:boolean(p.bothSides,'bothSides',false),entryMode:p.entryMode==='simple'?'simple':'pro',...(p.supersetGroupId?{supersetGroupId:String(p.supersetGroupId).slice(0,64)}:{}),...(adNotes?{notes:adNotes}:{}),sets};
  s.workoutLogs.push(entry);
  if(sets.some(set=>set.pain===true)){
   const affectedRegions=muscleRegions(ex);
   const affectedSet=new Set(affectedRegions);
   for(const d of s.workoutPlan?.days||[]){
    for(const plannedEx of d.exercises||[]){
     if(muscleRegions(plannedEx).some(r=>affectedSet.has(r))){
      delete plannedEx.suggestedKg;delete plannedEx.suggestedRepMin;delete plannedEx.progressionReason;delete plannedEx.suggestionAt;
     }
    }
   }
   for(const a of s.adaptations||[]){if(a.status==='pending'&&a.kind==='weekly_volume'){a.status='superseded';a.supersededAt=isoNow();}}
   s._lastPainResponse={painHoldTriggered:true,affectedRegions,safeAlternatives:[],remainingAffectedExerciseIds:[]};
  }
 }else if(action==='workout_delete'){
  const idx=(s.workoutLogs||[]).findIndex(l=>p.id?l.id===p.id:(l.date===p.date&&l.exerciseId===p.exerciseId&&(p.dayIndex==null||l.dayIndex===Number(p.dayIndex))));
  if(idx<0)throw apiError('WORKOUT_LOG_NOT_FOUND','The specified workout log was not found.',{status:404,params:{logId:String(p.id||p.exerciseId||'')}});
  s.workoutLogs.splice(idx,1);
  reconcileSessions(s);
 }else if(action==='session_delete'){
  const idx=(s.sessions||[]).findIndex(x=>p.id?x.id===p.id:(x.date===p.date&&x.dayIndex===Number(p.dayIndex)));
  if(idx<0)throw apiError('SESSION_NOT_FOUND','The specified workout session was not found.',{status:404,params:{sessionId:String(p.id||'')}});
  const removed=s.sessions[idx];
  s.sessions.splice(idx,1);
  if(p.deleteWorkouts===true&&removed){
   s.workoutLogs=(s.workoutLogs||[]).filter(l=>!(l.date===removed.date&&l.dayIndex===removed.dayIndex));
  }
  reconcileSessions(s);
 }else if(action==='workout_ui_mode'){
  if(!['simple','pro'].includes(p.mode))throw apiError('INVALID_WORKOUT_UI_MODE','workoutUiMode must be simple or pro.',{status:400});
  s.profile.workoutUiMode=p.mode;
 }else if(action==='profile_update'){
  if(p.name!==undefined){
   const cleanName=String(p.name||'').trim();
   if(cleanName.length<2||cleanName.length>50||!/\p{L}/u.test(cleanName)||!/^[\p{L}\p{N}\s'-]+$/u.test(cleanName))throw apiError('INVALID_PROFILE_NAME','Profile name must be 2 to 50 valid characters.',{status:400});
   s.profile.name=cleanName;
  }
  if(p.workoutUiMode!==undefined){
   if(!['simple','pro'].includes(p.workoutUiMode))throw apiError('INVALID_WORKOUT_UI_MODE','workoutUiMode must be simple or pro.',{status:400});
   s.profile.workoutUiMode=p.workoutUiMode;
  }
  if(p.unitSystem!==undefined||p.unit_system!==undefined){
   const nextUnit=resolveUnitSystemInput(p,s.profile.unitSystem||'metric');
   s.profile.unitSystem=nextUnit;
   s.profile.unit_system=nextUnit;
   if(s.preferences){s.preferences.unitSystem=nextUnit;s.preferences.unit_system=nextUnit;}
  }
  if(p.region!==undefined||p.regionId!==undefined||p.region_id!==undefined){
   const nextRegion=resolveRegionInput(p,s.preferences?.region||s.profile.region||'egypt',{allowAny:false});
   s.profile.region=nextRegion;
   s.profile.region_id=nextRegion;
   if(s.preferences){s.preferences.region=nextRegion;s.preferences.region_id=nextRegion;}
  }
  if(p.carbCycling!==undefined){
   const cc=boolean(p.carbCycling,'carbCycling');
   if(cc){
    const hasGlyc=(s.profile.diseases||[]).some(d=>['diabetes','diabetes_t1','diabetes_t2','insulin_resistance','pcos'].includes(d));
    const lowCarbOrKeto=['keto','low_carb'].includes(s.preferences?.diet);
    const noWorkoutDays=(s.onboarding?.serviceTrack||'nutrition_and_workouts')==='nutrition_only'&&(!Array.isArray(s.profile.externalTrainingDays)||s.profile.externalTrainingDays.length===0);
    if(isPregnantStatus(s.profile.maternalStatus)||hasGlyc||lowCarbOrKeto||noWorkoutDays){
     throw apiError('MEDICAL_DIET_CONFLICT','Carb cycling is incompatible with your current clinical profile, diet, or training schedule.',{status:400,params:{dietType:'carb_cycling'}});
    }
   }
   s.profile.carbCycling=cc;
   if(s.preferences)s.preferences.carbCycling=cc;
  }
  if(p.batchPrepMode!==undefined){
   const bp=boolean(p.batchPrepMode,'batchPrepMode');
   s.profile.batchPrepMode=bp;
   if(s.preferences)s.preferences.batchPrepMode=bp;
  }
  if(p.dashboardDensity!==undefined){
   if(!['simple','pro'].includes(p.dashboardDensity))throw apiError('VALIDATION_ERROR','dashboardDensity must be simple or pro.',{status:400});
   s.profile.dashboardDensity=p.dashboardDensity;
   if(s.preferences)s.preferences.dashboardDensity=p.dashboardDensity;
  }
  if(p.locale!==undefined&&p.locale!==null&&String(p.locale).trim()!==''){
   const rawLoc=String(p.locale).trim();
   const loc=normalizeLocale(rawLoc,null);
   if(!loc)throw apiError('INVALID_LOCALE','Unsupported locale code.',{status:400,params:{locale:rawLoc},fieldErrors:[{field:'locale',code:'INVALID_LOCALE',message:'Unsupported locale code.'}]});
   s.profile.locale=loc;
  }
  if(p.voiceCoachingEnabled!==undefined||p.voiceCoachingDialect!==undefined){
   applyVoiceCoachingUpdate(s,{voiceCoachingEnabled:p.voiceCoachingEnabled,voiceCoachingDialect:p.voiceCoachingDialect});
  }
  if(p.glp1Medication!==undefined){
   const onGlp1=boolean(p.glp1Medication,'glp1Medication');
   if(onGlp1)s.profile.glp1Medication=true;else delete s.profile.glp1Medication;
  }
  if(p.pregnancyTransitionToT2Date!==undefined){
   if(p.pregnancyTransitionToT2Date===null||String(p.pregnancyTransitionToT2Date).trim()===''){
    delete s.profile.pregnancyTransitionToT2Date;
   }else{
    const rawT2=String(p.pregnancyTransitionToT2Date).trim();
    if(!validDate(rawT2))throw apiError('INVALID_DATE','pregnancyTransitionToT2Date must be a valid YYYY-MM-DD date.',{status:400,fieldErrors:[{field:'pregnancyTransitionToT2Date',code:'INVALID_DATE',message:'pregnancyTransitionToT2Date must be a valid YYYY-MM-DD date.'}]});
    s.profile.pregnancyTransitionToT2Date=rawT2;
   }
  }
 }else if(action==='profile_clinical_update'){
  // 3-tier ripple update (X-18, X-20, BRI-74, BRI-72): validates safety gates, updates profile/prefs/track/weight/externalDays, forks plans safely (preserving routine if compatible), emits calibrationEvents & propagationSummary
  const liveCurr=effectiveProfileWithLiveAge(s.profile,currDate);
  const nextProfile={...liveCurr};
  const nextPrefs={...(s.preferences||{diet:'balanced',region:liveCurr.region||'egypt',budget:'medium',meals:4,excludedGroups:[],proteins:['legumes','eggs','dairy','chicken','fish','meat','nuts'],excludedKeys:[],excludedFoodIds:[]})};
  const nextWpPrefs={...(s.onboarding?.workoutPrefs||{})};
  let nextTrack=s.onboarding?.serviceTrack||'nutrition_and_workouts';
  const changedFields=[];
  const calibrationEvents=[];
  const pushCalEvent=(eventCode,domain,message)=>calibrationEvents.push({code:eventCode,domain,message});
  let needsNutritionRefresh=false;
  let needsWorkoutRefresh=false;
  let energyTargetsChanged=false;
  let updatedWeightKg=null;
  if(p.name!==undefined){
   const cn=String(p.name||'').trim();
   if(cn.length<2||cn.length>50||!/\p{L}/u.test(cn)||!/^[\p{L}\p{N}\s'-]+$/u.test(cn))throw apiError('INVALID_PROFILE_NAME','Profile name must be 2 to 50 valid characters.',{status:400});
   nextProfile.name=cn;changedFields.push('name');
  }
  if(p.locale!==undefined&&p.locale!==null&&String(p.locale).trim()!==''){
   const loc=normalizeLocale(String(p.locale).trim(),null);
   if(!loc)throw apiError('INVALID_LOCALE','Unsupported locale code.',{status:400});
   nextProfile.locale=loc;changedFields.push('locale');
  }
  if(p.unitSystem!==undefined||p.unit_system!==undefined){
   const u=resolveUnitSystemInput(p,nextProfile.unitSystem||'metric');
   nextProfile.unitSystem=u;nextProfile.unit_system=u;nextPrefs.unitSystem=u;nextPrefs.unit_system=u;changedFields.push('unitSystem');
  }
  if(p.region!==undefined||p.regionId!==undefined||p.region_id!==undefined){
   const r=resolveRegionInput(p,nextPrefs.region||nextProfile.region||'egypt',{allowAny:false});
   nextProfile.region=r;nextProfile.region_id=r;nextPrefs.region=r;nextPrefs.region_id=r;changedFields.push('region');needsNutritionRefresh=true;
  }
  if(p.weightKg!==undefined&&p.weightKg!==null&&p.weightKg!==''){
   updatedWeightKg=number(p.weightKg,35,250,'weightKg');
   nextProfile.weight=updatedWeightKg;
   changedFields.push('weightKg');needsNutritionRefresh=true;energyTargetsChanged=true;
  }
  if(p.externalTrainingDays!==undefined){
   if(!Array.isArray(p.externalTrainingDays)||p.externalTrainingDays.length>7)throw apiError('INVALID_EXTERNAL_TRAINING_DAYS','externalTrainingDays must be an array of up to 7 weekday integers (0..6).',{status:400});
   const cleanExt=[...new Set(p.externalTrainingDays.map(v=>integer(v,0,6,'externalTrainingDays')))].sort((a,b)=>a-b);
   nextProfile.externalTrainingDays=cleanExt;
   if(nextTrack==='nutrition_only'){nextProfile.trainingDays=cleanExt.length;nextProfile.workoutDays=cleanExt;}
   changedFields.push('externalTrainingDays');needsNutritionRefresh=true;energyTargetsChanged=true;
  }
  if(p.goal!==undefined){
   if(!['lose','maintain','gain','muscle_gain'].includes(p.goal))throw apiError('INVALID_GOAL','goal must be one of lose, maintain, gain, or muscle_gain.',{status:400});
   nextProfile.goal=p.goal;changedFields.push('goal');needsNutritionRefresh=true;energyTargetsChanged=true;
  }
  if(p.targetWeight!==undefined){
   nextProfile.targetWeight=(nextProfile.goal==='maintain'||p.targetWeight===null||p.targetWeight==='')?null:number(p.targetWeight,35,250,'targetWeight');
   changedFields.push('targetWeight');needsNutritionRefresh=true;energyTargetsChanged=true;
  }
  if(p.goalPace!==undefined){
   const gp=String(p.goalPace).trim();
   if(!['slow','moderate','fast'].includes(gp))throw apiError('INVALID_GOAL_PACE','goalPace must be one of slow, moderate, or fast.',{status:400});
   nextProfile.goalPace=gp;changedFields.push('goalPace');needsNutritionRefresh=true;energyTargetsChanged=true;
  }
  if(p.activity!==undefined){
   const act=String(p.activity).trim();
   if(!['sedentary','light','moderate','active'].includes(act))throw apiError('INVALID_PROFILE_METRICS','activity must be sedentary, light, moderate, or active.',{status:400});
   nextProfile.activity=act;changedFields.push('activity');needsNutritionRefresh=true;energyTargetsChanged=true;
  }
  if(p.budget!==undefined){
   const bg=String(p.budget).trim();
   if(!['low','medium','high'].includes(bg))throw apiError('INVALID_BUDGET_OR_MEALS','budget must be low, medium, or high.',{status:400});
   nextPrefs.budget=bg;changedFields.push('budget');needsNutritionRefresh=true;
  }
  if(p.mealsCount!==undefined){nextPrefs.meals=integer(p.mealsCount,2,5,'mealsCount');changedFields.push('mealsCount');needsNutritionRefresh=true;}
  if(p.eatingStart!==undefined&&p.eatingStart!==null&&String(p.eatingStart).trim()!==''){
   const es=String(p.eatingStart).trim();
   if(!HHMM_RE.test(es))throw apiError('VALIDATION_ERROR','eatingStart must be a valid HH:mm 24-hour time.',{status:400});
   nextPrefs.eatingStart=es;changedFields.push('eatingStart');needsNutritionRefresh=true;
  }
  if(p.carbCycling!==undefined){nextProfile.carbCycling=boolean(p.carbCycling,'carbCycling');nextPrefs.carbCycling=nextProfile.carbCycling;changedFields.push('carbCycling');needsNutritionRefresh=true;}
  if(p.batchPrepMode!==undefined){nextProfile.batchPrepMode=boolean(p.batchPrepMode,'batchPrepMode');nextPrefs.batchPrepMode=nextProfile.batchPrepMode;changedFields.push('batchPrepMode');needsNutritionRefresh=true;}
  const prevDiseases=Array.isArray(s.profile?.diseases)?[...s.profile.diseases]:[];
  if(p.diseases!==undefined||p.conditions!==undefined){
   const dList=clean(p.diseases??p.conditions);
   assertNoConflictingConditions(dList);
   if(dList.some(x=>!SUPPORTED_WELLNESS_CONDITIONS.has(x)))throw apiError('CLINICAL_REVIEW_REQUIRED','Declared clinical conditions require direct specialist review.',{status:400});
   nextProfile.diseases=dList;changedFields.push('diseases');needsNutritionRefresh=true;needsWorkoutRefresh=true;energyTargetsChanged=true;
  }
  if(p.maternalStatus!==undefined){
   const ms=String(p.maternalStatus||'none');
   if(!MATERNAL_STATUSES.has(ms))throw apiError('CLINICAL_REVIEW_REQUIRED','Unsupported maternalStatus value.',{status:400});
   if(ms!=='none'&&(nextProfile.sex!=='female'||nextProfile.age>50))throw apiError('INVALID_MATERNAL_PROFILE','Maternal status is only applicable to female profiles aged 18 to 50.',{status:400});
   nextProfile.maternalStatus=ms;
   if(isPregnantStatus(ms)&&nextProfile.goal==='lose'){
    nextProfile.goal='maintain';nextProfile.targetWeight=null;
    pushCalEvent('MATERNAL_GOAL_AUTO_MAINTAIN','clinical','Goal switched from lose to maintain for pregnancy safety.');
   }
   changedFields.push('maternalStatus');needsNutritionRefresh=true;needsWorkoutRefresh=true;energyTargetsChanged=true;
  }
  if(p.glp1Medication!==undefined){
   const onGlp1=boolean(p.glp1Medication,'glp1Medication');
   if(onGlp1)nextProfile.glp1Medication=true;else delete nextProfile.glp1Medication;
   changedFields.push('glp1Medication');needsWorkoutRefresh=true;
  }
  if(p.pregnancyTransitionToT2Date!==undefined){
   if(p.pregnancyTransitionToT2Date===null||String(p.pregnancyTransitionToT2Date).trim()===''){
    delete nextProfile.pregnancyTransitionToT2Date;
   }else{
    const rawT2=String(p.pregnancyTransitionToT2Date).trim();
    if(!validDate(rawT2))throw apiError('INVALID_DATE','pregnancyTransitionToT2Date must be a valid YYYY-MM-DD date.',{status:400,fieldErrors:[{field:'pregnancyTransitionToT2Date',code:'INVALID_DATE',message:'pregnancyTransitionToT2Date must be a valid YYYY-MM-DD date.'}]});
    nextProfile.pregnancyTransitionToT2Date=rawT2;
   }
   changedFields.push('pregnancyTransitionToT2Date');
  }
  if(p.noJumpMode!==undefined){
   const njm=boolean(p.noJumpMode,'noJumpMode');
   s.workoutEquipmentPrefs={...(s.workoutEquipmentPrefs||{}),noJumpMode:njm};
   changedFields.push('noJumpMode');needsWorkoutRefresh=true;
  }
  if(p.injuries!==undefined){
   const rawInj=clean(p.injuries);
   const canonInj=canonicalInjuries(rawInj);
   if(canonInj.some(x=>!SUPPORTED_MILD_INJURIES.has(x)))throw apiError('CLINICAL_REVIEW_REQUIRED','Declared injuries require specialist review.',{status:400});
   nextWpPrefs.injuries=rawInj.length?rawInj:['none'];changedFields.push('injuries');needsWorkoutRefresh=true;
  }
  if(p.parqRedFlag!==undefined){
   nextWpPrefs.parqRedFlag=parseOptionalParqRedFlag(p);changedFields.push('parqRedFlag');needsWorkoutRefresh=true;
  }
  if(p.serviceTrack!==undefined){
   if(!['nutrition_only','workouts_only','nutrition_and_workouts'].includes(p.serviceTrack))throw apiError('INVALID_SERVICE_TRACK','Invalid serviceTrack.',{status:400});
   if(nextTrack==='nutrition_only'&&p.serviceTrack!=='nutrition_only'&&nextWpPrefs.parqRedFlag==null&&p.healthConfirmed!==true&&nextWpPrefs.healthConfirmed!==true){
    throw apiError('HEALTH_CONFIRMATION_REQUIRED','Confirm health readiness clearance (healthConfirmed: true or parqRedFlag: false) when enabling workouts.',{status:400});
   }
   if(p.healthConfirmed===true)nextWpPrefs.healthConfirmed=true;
   nextTrack=p.serviceTrack;
   nextProfile.allowZeroExternalTraining=nextTrack==='nutrition_only';
   changedFields.push('serviceTrack');needsNutritionRefresh=true;needsWorkoutRefresh=true;energyTargetsChanged=true;
  }
  if(p.workoutLocation!==undefined){
   const wl=String(p.workoutLocation).trim();
   if(!['gym_only','home_only','home_and_gym'].includes(wl))throw apiError('INVALID_WORKOUT_LOCATION','workoutLocation must be gym_only, home_only, or home_and_gym.',{status:400});
   nextWpPrefs.workoutLocation=wl;changedFields.push('workoutLocation');needsWorkoutRefresh=true;
  }
  if(p.homeEquipment!==undefined){nextWpPrefs.homeEquipment=normalizeHomeEquipment(stringList(p.homeEquipment,'homeEquipment',20));changedFields.push('homeEquipment');needsWorkoutRefresh=true;}
  if(p.sessionDuration!==undefined){nextWpPrefs.sessionDuration=integer(p.sessionDuration,20,120,'sessionDuration');changedFields.push('sessionDuration');needsWorkoutRefresh=true;}
  if(p.dietType!==undefined||p.allergies!==undefined||p.excludedGroups!==undefined||p.ifPreset!==undefined||p.eatingStart!==undefined||p.diseases!==undefined||p.conditions!==undefined){
   const prevAuto=new Set(clinicalAutoExcludedForDiseases(prevDiseases));
   const existingUserExcluded=Array.isArray(nextPrefs.userExcludedGroups)
    ?nextPrefs.userExcludedGroups
    :(nextPrefs.excludedGroups||[]).filter(g=>!prevAuto.has(String(g).toLowerCase()));
   const nextUserExcludedInput=p.excludedGroups!==undefined
    ?p.excludedGroups
    :(p.allergies!==undefined?[]:existingUserExcluded);
   const nextAllergiesInput=p.allergies!==undefined
    ?p.allergies
    :(p.excludedGroups!==undefined?[]:(nextPrefs.allergies||[]));
   const rebuilt=buildNutritionPrefs({
    dietType:p.dietType??nextPrefs.diet,
    allergies:nextAllergiesInput,
    excludedGroups:nextUserExcludedInput,
    budget:nextPrefs.budget,
    mealsCount:nextPrefs.meals,
    carbCycling:nextPrefs.carbCycling,
    batchPrepMode:nextPrefs.batchPrepMode,
    eatingStart:nextPrefs.eatingStart,
    ifPreset:p.ifPreset??nextPrefs.ifPreset
   },nextProfile.diseases||[],nextPrefs.region||nextProfile.region||'egypt',nextProfile.unitSystem||'metric');
   Object.assign(nextPrefs,rebuilt);
   if(!rebuilt.userExcludedGroups?.length)delete nextPrefs.userExcludedGroups;
   if(!rebuilt.clinicalAutoExcludedGroups?.length)delete nextPrefs.clinicalAutoExcludedGroups;
   if(!rebuilt.allergies?.length)delete nextPrefs.allergies;
   nextProfile.allergies=rebuilt.allergies||[];
   changedFields.push('dietAndExclusions');needsNutritionRefresh=true;energyTargetsChanged=true;
  }
  const effectiveWeight=updatedWeightKg??resolveEffectiveWeightKg(s);
  nextProfile.weight=effectiveWeight;
  const liveBmi=nextProfile.height?effectiveWeight/((Number(nextProfile.height)/100)**2):24;
  if(liveBmi<18.5&&nextProfile.goal==='lose'){
   if(p.goal!==undefined){
    throw apiError('WEIGHT_LOSS_UNDERWEIGHT_UNSAFE','Weight loss plans are not suitable when current BMI is below 18.5.',{status:422});
   }
   nextProfile.goal='maintain';nextProfile.targetWeight=null;
   pushCalEvent('UNDERWEIGHT_GOAL_AUTO_MAINTAIN','clinical','Goal switched from lose to maintain because live BMI is below 18.5.');
  }
  if(nextProfile.targetWeight!=null){
   if(nextProfile.goal==='lose'&&nextProfile.targetWeight>=effectiveWeight){
    throw apiError('INVALID_TARGET_WEIGHT','targetWeight for fat loss must be lower than your current weight.',{status:400});
   }
   if((nextProfile.goal==='gain'&&nextProfile.targetWeight<=effectiveWeight)||(nextProfile.goal==='muscle_gain'&&nextProfile.targetWeight<effectiveWeight)){
    throw apiError('INVALID_TARGET_WEIGHT','targetWeight for weight gain must be greater than your current weight.',{status:400});
   }
  }
  if(updatedWeightKg!=null){
   s.weights=(s.weights||[]).filter(x=>x.date!==currDate);
   s.weights.push({date:currDate,kg:updatedWeightKg,source:'profile_settings',at:isoNow()});
  }
  const gate=evaluateClinicalSafetyGate({
   age:nextProfile.age,sex:nextProfile.sex,weight:effectiveWeight,height:nextProfile.height,goal:nextProfile.goal,
   serviceTrack:nextTrack,diseases:nextProfile.diseases||[],injuries:canonicalInjuries(nextWpPrefs.injuries||[]),
   maternalStatus:nextProfile.maternalStatus||'none',parqRedFlag:nextWpPrefs.parqRedFlag??null,
   healthConfirmed:nextWpPrefs.healthConfirmed===true,dietType:nextPrefs.diet,excludedGroups:nextPrefs.excludedGroups||[]
  });
  if(gate.reasons.length){
   throw apiError(gate.reasons[0].code||'CLINICAL_REVIEW_REQUIRED',gate.reasons[0].message,{status:422,details:{reasons:gate.reasons}});
  }
  if(nextTrack!=='workouts_only'&&isDietUnsafeForProfile(nextPrefs.diet,nextProfile)){
   if(p.dietType!==undefined){
    throw apiError('MEDICAL_DIET_CONFLICT','The selected diet pattern is contraindicated for your updated clinical profile.',{status:400,params:{dietType:nextPrefs.diet}});
   }
   nextPrefs.diet='balanced';nextPrefs.fasting='none';delete nextPrefs.ifPreset;
   pushCalEvent('DIET_AUTO_REVERTED_BALANCED','nutrition','Diet switched to balanced because the previous diet conflicts with your updated clinical profile.');
  }
  if(isDietUnsafeForProfile('intermittent_fasting',nextProfile)){
   if(s.fastingState?.mode&&s.fastingState.mode!=='off'){
    s.fastingState={mode:'off',phase:'eating',windowStart:'12:00',windowEnd:'20:00',startedAt:null,targetEndAt:null,streakDays:s.fastingState?.streakDays||0};
    pushCalEvent('FASTING_DISABLED_CLINICAL','nutrition','Intermittent fasting paused for clinical safety.');
   }
   if(s.ramadanMode?.enabled&&!s.ramadanMode?.medicalClearanceAcknowledged){
    s.ramadanMode={...s.ramadanMode,enabled:false};
    pushCalEvent('RAMADAN_DISABLED_CLINICAL','nutrition','Ramadan fasting mode paused pending medical clearance.');
   }
  }
  const hasGlyc=(nextProfile.diseases||[]).some(d=>['diabetes','diabetes_t1','diabetes_t2','insulin_resistance','pcos'].includes(d));
  const lowCarbOrKeto=['keto','low_carb'].includes(nextPrefs.diet);
  const noWorkoutDays=nextTrack==='nutrition_only'&&(!Array.isArray(nextProfile.externalTrainingDays)||nextProfile.externalTrainingDays.length===0);
  if((isPregnantStatus(nextProfile.maternalStatus)||hasGlyc||lowCarbOrKeto||noWorkoutDays)&&nextProfile.carbCycling){
   nextProfile.carbCycling=false;nextPrefs.carbCycling=false;
   pushCalEvent('CARB_CYCLING_DISABLED_CLINICAL','nutrition','Carb cycling disabled for clinical, diet, or training-schedule alignment.');
  }
  if(nextProfile.maternalStatus==='breastfeeding'&&nextProfile.goal==='lose')nextProfile.goalPace='slow';
  let workoutRegenerated=false;
  let nutritionRegenerated=false;
  let todayRefreshMode='unchanged';
  let preservedLoggedSlotsCount=0;
  let refreshedTodaySlotsCount=0;
  if(needsWorkoutRefresh){
   if(nextTrack==='nutrition_only'){
    if(s.workoutPlan){s.workoutArchives||=[];s.workoutArchives.push(s.workoutPlan);s.workoutPlan=null;}
    nextProfile.trainingDays=(nextProfile.externalTrainingDays||[]).length;
    nextProfile.workoutDays=nextProfile.externalTrainingDays||[];
    workoutRegenerated=true;
   }else{
    const newWp=workoutPlan({
     ...nextWpPrefs,age:nextProfile.age,weight:effectiveWeight,height:nextProfile.height,seniorMode:Boolean(nextProfile.seniorMode),maternalStatus:nextProfile.maternalStatus||'none',
     glp1Medication:Boolean(nextProfile.glp1Medication),noJumpMode:Boolean(p.noJumpMode??s.workoutEquipmentPrefs?.noJumpMode),
     injuries:canonicalInjuries(nextWpPrefs.injuries||[]),diseases:nextProfile.diseases||[],goal:nextProfile.goal,goalPace:nextProfile.goalPace,
     recomposition:Boolean(nextProfile.recomposition)
    });
    if(s.workoutPlan)forkWorkout(s,newWp,{carryCalendar:false}); else s.workoutPlan=newWp;
    nextProfile.trainingDays=newWp.days.length;nextProfile.workoutDays=newWp.days.map(d=>d.dayIndex);
    workoutRegenerated=true;
   }
  }
  if(p.routineAction==='pause_routine'&&s.routineMealProfile){
   s.routineMealProfile={...s.routineMealProfile,enabled:false,updatedAt:isoNow()};
  }
  const prevProfileSnapshot=s.profile?structuredClone(s.profile):null;
  const prevTrackSnapshot=s.onboarding?.serviceTrack||'nutrition_and_workouts';
  s.profile=nextProfile;s.preferences=nextPrefs;
  s.onboarding={...(s.onboarding||{}),serviceTrack:nextTrack,workoutPrefs:nextWpPrefs};
  if(needsNutritionRefresh&&nextTrack!=='workouts_only'){
   const prevPlan=activePlan(s);
   const todayEntries=(s.foodEntries||[]).filter(e=>e.date===currDate);
   const hasLogsToday=todayEntries.length>0;
   const forked=generateWeeklyPlanWithRoutine(s,nextProfile,nextPrefs,currDate,crypto.randomUUID(),null,{calibrationEvents,skipRoutine:p.routineAction==='pause_routine'});
   if(hasLogsToday&&prevPlan){
    const prevToday=prevPlan.days.find(d=>d.date===currDate);
    const newToday=forked.days[0];
    if(prevToday&&newToday?.date===currDate){
     const merged=mergeTodayPreservingLoggedSlots(prevToday,newToday,todayEntries);
     forked.days[0]=merged.mergedToday;
     preservedLoggedSlotsCount=merged.preservedLoggedSlotsCount;
     refreshedTodaySlotsCount=merged.refreshedTodaySlotsCount;
     if(refreshedTodaySlotsCount>0){
      pushCalEvent('TODAY_UNLOGGED_SLOTS_REFRESHED','nutrition','Logged meals for today stay preserved, while remaining unlogged meals today and the upcoming week were updated immediately.');
     }
    }else if(prevToday){
     forked.days.pop();forked.days.unshift(structuredClone(prevToday));
     preservedLoggedSlotsCount=prevToday.meals?.length||0;
     refreshedTodaySlotsCount=0;
    }
    todayRefreshMode=refreshedTodaySlotsCount>0?'unlogged_slots_today':'preserve_logged_today';
   }else{
    todayRefreshMode='full_today';
    refreshedTodaySlotsCount=forked.days[0]?.meals?.length||0;
   }
   const effectiveStart=todayRefreshMode==='preserve_logged_today'?dateOffset(currDate,1):currDate;
   forked.start_date=forked.days[0]?.date||currDate;
   forked.effective_from=effectiveStart;forked.created_at=isoNow();forked.parent_id=prevPlan?.id||null;
   forked.changeReason='Profile and clinical settings updated';
   if(prevPlan?.id)migratePlanGroceryChecks(s,prevPlan.id,forked.id,forked.created_at);
   const materialContextChanged=shouldResetNutritionContext(prevProfileSnapshot,nextProfile,prevPlan,forked,prevTrackSnapshot,nextTrack);
   s.plans.push(forked);s.active_plan_id=forked.id;s.nutritionAdjustment=null;
   if(materialContextChanged){
    s.nutritionContextStartedOn=effectiveStart;
   }else if(!s.nutritionContextStartedOn){
    s.nutritionContextStartedOn=s.onboarding?.journeyStartedOn&&s.onboarding.journeyStartedOn<=currDate
     ?s.onboarding.journeyStartedOn
     :currDate;
   }else if(s.nutritionContextStartedOn>currDate&&s.nutritionAdjustment?.effectiveFrom!==s.nutritionContextStartedOn){
    s.nutritionContextStartedOn=s.onboarding?.journeyStartedOn&&s.onboarding.journeyStartedOn<=currDate
     ?s.onboarding.journeyStartedOn
     :currDate;
   }
   if(todayRefreshMode!=='preserve_logged_today'){
    const todayLog=(s.foodLogs||[]).find(d=>d.date===currDate);
    if(todayLog&&!todayLog.complete){
     const nextTodayTarget=forked.days[0]?.targets?.energy??forked.targets?.energy??null;
     if(nextTodayTarget!=null){
      todayLog.plannedEnergy=nextTodayTarget;
      todayLog.adherence=todayLog.plannedEnergy
       ?Math.max(0,Math.round(100-Math.abs(Number(todayLog.energy||0)-todayLog.plannedEnergy)/todayLog.plannedEnergy*100))
       :null;
     }
    }
   }
   nutritionRegenerated=true;
  }else if(nextTrack==='workouts_only'){
   s.active_plan_id=null;
  }
  const propSummary={changedFields,nutritionRegenerated,workoutRegenerated,hydrationUpdated:true,todayRefreshMode,preservedLoggedSlotsCount,refreshedTodaySlotsCount,at:isoNow()};
  syncWaterLogTargetForDate(s,currDate);
  s.lastCalibrationEvents=calibrationEvents;
  s.lastPropagationSummary=propSummary;
  s.history.push({kind:'profile_clinical_update',at:propSummary.at,changedFields,calibrationEvents,propagationSummary:propSummary});
  // Selective adaptation superseding (preserve unaffected pending proposals on budget/region-only edits)
  for(const a of s.adaptations||[]){
   if(a.status!=='pending')continue;
   if(energyTargetsChanged&&['calories','maintenance'].includes(a.kind)){a.status='superseded';a.supersededAt=isoNow();}
   if(needsWorkoutRefresh&&['weekly_volume','recovery','schedule'].includes(a.kind)){a.status='superseded';a.supersededAt=isoNow();}
  }
 }else if(action==='dining_out_log'){
  applyDiningOutLog(s,p);
 }else if(action==='post_feast_rebalance'){
  applyPostFeastRebalance(s,p);
 }else if(action==='open_workout_session'){
  applyOpenWorkoutSession(s,p,clockNow());
  syncWaterLogTargetForDate(s,p?.date||currDate);
 }else if(action==='comeback_restart'){
  if(p.feverFree48h===false){
   s.sessionAdjustment={
    planId:s.workoutPlan?.id||null,source:'comeback',tier:'illness_fever_hold',setFactor:0,
    multiDay:true,startsOn:currDate,
    expiresAt:new Date(clockNow()+48*3600000).toISOString(),
    reason:'Active fever requires at least 48 fever-free hours of full rest before resuming workouts.'
   };
   s.streakFreezes||=[];
   if(!s.streakFreezes.some(x=>(typeof x==='string'?x:x?.date)===currDate)){
    s.streakFreezes.push(currDate);
   }
   s._lastComebackProtocol={
    status:'rest_required',
    reasonCode:'COMEBACK_FEVER_REST_REQUIRED',
    actionCode:'COMEBACK_FEVER_REST_REQUIRED',
    tier:'illness_fever_hold',
    mode:'fever_hold',
    applyDeload:false,
    deloadDurationDays:2,
    feverRestRequired:true,
    setFactor:0,
    loadFactor:0,
    streakProtected:true,
    resumeAfterHours:48
   };
   s.history.push({kind:'comeback_restart',at:isoNow(),tier:'illness_fever_hold',feverFree48h:false,...(p.reason!=null?{reason:String(p.reason).trim().slice(0,200)}:{})});
   return s;
  }
  const modeToTier=p.mode==='7d_ramp'?'detrained_14d_plus':p.mode==='24h_deload'?'medium_7_13d':null;
  const tier=p.tier||modeToTier||'medium_7_13d';
  if(!['short_3_6d','medium_7_13d','detrained_14d_plus','detrained_28d_plus'].includes(tier))throw apiError('INVALID_COMEBACK_REQUEST','tier must be short_3_6d, medium_7_13d, detrained_14d_plus, or detrained_28d_plus.',{status:400});
  const weightInput=p.updatedWeightKg??p.weightKg??p.currentWeightKg;
  if(weightInput!=null){
   const kg=number(weightInput,35,250,'weightKg');
   if(s.profile?.height&&s.profile.goal==='lose'&&(kg/((Number(s.profile.height)/100)**2))<18.5){
    throw apiError('UNDERWEIGHT_DEFICIT_BLOCKED','Updated weight yields BMI below 18.5; switch goal to maintain before renewing a fat-loss plan.',{status:409});
   }
   s.profile.weight=kg;
   s.weights=s.weights.filter(x=>x.date!==currDate);
   s.weights.push({date:currDate,kg,source:'manual',at:isoNow()});
  }
  const activeDeload=p.activeDeload===true;
  const shouldDeload=activeDeload||(p.applyDeload!==undefined?p.applyDeload!==false:p.acceptDeload!==false);
  const setFactor=activeDeload?0.6:tier==='short_3_6d'?0.9:tier==='detrained_28d_plus'?0.5:tier==='detrained_14d_plus'?0.65:0.8;
  const loadFactor=tier==='detrained_28d_plus'?0.75:tier==='detrained_14d_plus'?0.85:tier==='medium_7_13d'?0.95:1.0;
  const defaultDays=activeDeload?7:tier==='short_3_6d'?3:tier==='detrained_28d_plus'?14:tier==='detrained_14d_plus'?7:(p.mode==='24h_deload'?1:5);
  const daysWindow=p.deloadDurationDays!=null?integer(p.deloadDurationDays,1,14,'deloadDurationDays'):defaultDays;
  const rampApplied=Boolean(shouldDeload&&s.workoutPlan);
  if(rampApplied){
   s.sessionAdjustment={
    planId:s.workoutPlan.id,source:'comeback',tier,setFactor,loadFactor,
    multiDay:daysWindow>1,startsOn:currDate,
    expiresAt:new Date(clockNow()+daysWindow*86400000).toISOString(),
    reason:`Gentle comeback ramp-in is active (${setFactor}x working sets${loadFactor<1?`, ${Math.round(loadFactor*100)}% load`:''}) to rebuild momentum safely.`
   };
  }
  s._lastComebackProtocol={
   status:rampApplied?'ramp_active':'resumed',
   actionCode:rampApplied?'COMEBACK_RAMP_IN':'PRE_SESSION_CLEAR',
   tier,
   mode:p.mode||(daysWindow>=14?'14d_ramp':daysWindow>=7?'7d_ramp':'24h_deload'),
   applyDeload:rampApplied,
   deloadDurationDays:rampApplied?daysWindow:0,
   feverRestRequired:false,
   activeDeload,
   setFactor:rampApplied?setFactor:1,
   loadFactor:rampApplied?loadFactor:1,
   daysWindow:rampApplied?daysWindow:0,
   multiDay:rampApplied&&daysWindow>1
  };
   s.history.push({kind:'comeback_restart',at:isoNow(),tier,...(p.reason!=null?{reason:String(p.reason).trim().slice(0,200)}:{})});
  const shouldRenew=p.renewMealPlan===true||p.renewPlan===true;
  if(shouldRenew&&activePlan(s)){
   const current=activePlan(s);
   if(s.profile?.birthDate)s.profile=effectiveProfileWithLiveAge(s.profile,currDate);
   const cbProfile={...s.profile,weight:resolveEffectiveWeightKg(s)};
   const gate=evaluateClinicalSafetyGate({
    age:cbProfile.age,sex:cbProfile.sex,weight:cbProfile.weight,height:cbProfile.height,goal:cbProfile.goal,
    serviceTrack:s.onboarding?.serviceTrack||'nutrition_and_workouts',diseases:cbProfile.diseases||[],
    injuries:canonicalInjuries(s.onboarding?.workoutPrefs?.injuries||[]),maternalStatus:cbProfile.maternalStatus||'none',
    parqRedFlag:s.onboarding?.workoutPrefs?.parqRedFlag??null,healthConfirmed:s.onboarding?.workoutPrefs?.healthConfirmed===true,
    dietType:s.preferences?.diet||'balanced',excludedGroups:s.preferences?.excludedGroups||[]
   });
   if(gate.reasons.length){
    throw apiError(gate.reasons[0].code||'CLINICAL_REVIEW_REQUIRED',gate.reasons[0].message,{status:422});
   }
   const next=generateWeeklyPlanWithRoutine(s,cbProfile,s.preferences,currDate,crypto.randomUUID(),null);
   next.created_at=isoNow();next.parent_id=current.id;next.effective_from=currDate;next.changeReason='Comeback plan renewal with updated profile weight';
   migratePlanGroceryChecks(s,current.id,next.id,next.created_at);
   const cbWater=dailyWaterTarget(s,currDate);
   const cbCalMeta=buildCalibrationMetadata({
    calibrationReasons:['COMEBACK_RAMP_IN',...(shouldDeload?['COMEBACK_DELOAD_ACTIVE']:[]),...(next.targets?.noteCodes||[]),...buildHydrationCalibrationReasons(cbWater,s.preferences?.diet||'balanced')],
    adjustedCalories:next.targets?.energy??null,
    previousCalories:current.targets?.energy??null,
    adjustedMacros:next.targets?{protein:next.targets.protein,carbs:next.targets.carbs,fat:next.targets.fat}:null,
    injuries:s.onboarding?.serviceTrack==='nutrition_only'?[]:(s.onboarding?.workoutPrefs?.injuries||[]),
    seniorMode:Boolean(s.profile?.seniorMode),
    maternalStatus:s.profile?.maternalStatus||'none',
    dietType:s.preferences?.diet||'balanced',
    diseases:s.profile?.diseases||[],
    excludedGroups:s.preferences?.excludedGroups||[]
   });
   const cbTrack=s.onboarding?.serviceTrack||'nutrition_and_workouts';
   const cbTrainDays=cbTrack==='nutrition_only'?(s.profile?.externalTrainingDays?.length||0):(s.workoutPlan?.days?.length||s.profile?.workoutDays?.length||0);
   const {restDayWaterTarget:cbRestWater,workoutDayWaterTarget:cbWorkoutWater}=resolveRestAndWorkoutWaterTargets(s,currDate);
   const cbHighlights=buildSpecialistHighlights({
    maternalStatus:s.profile?.maternalStatus||'none',
    seniorMode:Boolean(s.profile?.seniorMode),
    diseases:s.profile?.diseases||[],
    allergies:s.preferences?.allergies||[],
    excludedGroups:s.preferences?.excludedGroups||[],
    injuries:cbTrack==='nutrition_only'?[]:(s.onboarding?.workoutPrefs?.injuries||[]),
    protectedJoints:cbCalMeta.protectedJoints,
    goal:s.profile?.goal||'maintain',
    goalPace:s.profile?.goalPace||'moderate',
    recomposition:Boolean(s.profile?.recomposition),
    serviceTrack:cbTrack,
    workoutDaysCount:cbTrainDays,
    region:s.preferences?.region||s.profile?.region||'egypt',
    restDayWaterTarget:cbRestWater,
    workoutDayWaterTarget:cbWorkoutWater,
    warningCodes:next.targets?.noteCodes||[]
   });
   next.calibrationMetadata=cbCalMeta;
   next.specialistHighlights=cbHighlights;
   s.lastCalibrationMetadata=cbCalMeta;
   s.lastSpecialistHighlights=cbHighlights;
   s.plans.push(next);s.active_plan_id=next.id;s.nutritionContextStartedOn=currDate;
  }
 }else if(action==='food_favorite'){
  const op=p.op||(typeof p.favorite==='boolean'?(p.favorite?'add':'remove'):null);
  if(!['add','remove'].includes(op))throw apiError('INVALID_FAVORITE_PAYLOAD','Favorite op must be add or remove.',{status:400});
  if(op==='remove'){
   const targetId=p.id||p.foodId||p.item?.id||p.item?.key||p.item?.name;
   if(!targetId)throw apiError('INVALID_FAVORITE_PAYLOAD','Favorite id is required for remove.',{status:400});
   s.foodFavorites=(s.foodFavorites||[]).filter(f=>f.id!==targetId&&f.foodId!==targetId&&f.key!==targetId&&f.name!==targetId);
  }else{
   const item=p.item||(p.foodId?{name:String(p.name||p.foodId),source:'ingredient',key:p.foodId}:null);
   if(!item||typeof item!=='object'||typeof item.name!=='string'||!item.name.trim())throw apiError('INVALID_FAVORITE_PAYLOAD','Favorite item requires a non-empty name.',{status:400});
    const requestedFavId=p.clientId!==undefined?resolveClientId(p.clientId,'clientId'):null;
    const fav={id:requestedFavId||p.id||p.foodId||item.id||crypto.randomUUID(),foodId:p.foodId||item.key||null,name:item.name.trim().slice(0,120),source:['ingredient','recipe','barcode','manual','planned'].includes(item.source)?item.source:'manual',key:item.key||null,grams:item.grams!=null?number(item.grams,1,2000,'grams'):null,snapshot:item.snapshot||null,createdAt:isoNow()};
   s.foodFavorites=(s.foodFavorites||[]).filter(f=>f.id!==fav.id);
   s.foodFavorites.unshift(fav);
   if(s.foodFavorites.length>200)s.foodFavorites=s.foodFavorites.slice(0,200);
  }
 }else if(action==='copy_meal'){
  const fromDate=dateForLog(p.fromDate,s),toDate=dateForLog(p.toDate||currDate,s);
  const slotFilter=p.slot==null?'all':p.slot;
  if(!['breakfast','lunch','dinner','snack','all'].includes(slotFilter))throw apiError('INVALID_COPY_MEAL_PAYLOAD','slot must be breakfast, lunch, dinner, snack, or all.',{status:400});
  const toSlot=p.toSlot!=null?String(p.toSlot):null;
  const entryIdSet=Array.isArray(p.entryIds)?new Set(p.entryIds.map(String)):null;
  if(toSlot!=null&&(!['breakfast','lunch','dinner','snack'].includes(toSlot)||(slotFilter==='all'&&!entryIdSet)))throw apiError('INVALID_COPY_MEAL_PAYLOAD','toSlot must be breakfast, lunch, dinner, or snack and cannot be combined with slot: all.',{status:400});
  const existingTargetLog=(s.foodLogs||[]).find(d=>d.date===toDate);
  if(existingTargetLog&&existingTargetLog.source==='daily_total'){
   if(p.replaceDailyTotal!==true)throw apiError('FOOD_DAY_MODE_CONFLICT','Target date already has a legacy daily_total log; switch to entries or pass replaceDailyTotal: true.',{status:409,params:{date:toDate}});
   s.history.push({kind:'food_diary_mode',at:isoNow(),previous:structuredClone(existingTargetLog)});
  }
  const src=(s.foodEntries||[]).filter(e=>e.date===fromDate&&(slotFilter==='all'||e.slot===slotFilter)&&(!entryIdSet||entryIdSet.has(e.id)));
  if(!src.length)throw apiError('INVALID_COPY_MEAL_PAYLOAD','No food entries found on fromDate for the selected slot.',{status:400});
  if(p.clientIds!==undefined&&(!Array.isArray(p.clientIds)||p.clientIds.length!==src.length)){
   throw apiError('INVALID_CLIENT_ID','clientIds must be an array matching the number of copied entries.',{status:400,params:{field:'clientIds'}});
  }
  const rawCopyClientIds=Array.isArray(p.clientIds)?p.clientIds:(p.clientId!==undefined&&src.length===1?[p.clientId]:null);
  const existingCopyIds=new Set((s.foodEntries||[]).map(x=>x.id));
  const stagedCopyIds=new Set();
  for(let idx=0;idx<src.length;idx++){
   const e=src[idx];
   const requestedCopyId=rawCopyClientIds?resolveClientId(rawCopyClientIds[idx],p.clientIds!==undefined?`clientIds[${idx}]`:'clientId'):null;
   if(requestedCopyId&&(existingCopyIds.has(requestedCopyId)||stagedCopyIds.has(requestedCopyId))){
    throw apiError('DUPLICATE_CLIENT_ID','An entry with the provided clientId already exists.',{status:409,params:{clientId:requestedCopyId}});
   }
   if(requestedCopyId)stagedCopyIds.add(requestedCopyId);
   const nextSlot=toSlot||e.slot;
   const copy={...structuredClone(e),id:requestedCopyId||crypto.randomUUID(),date:toDate,slot:nextSlot,mealId:null,source:e.source==='planned'?'manual':e.source,at:isoNow()};
   if(toSlot&&toSlot!==e.slot)delete copy.displaySlot;
   s.foodEntries.push(copy);
  }
  const {totals}=dayTotals(s,toDate);
  const plannedEnergy=plannedEnergyForDate(s,toDate);
  const energy=totals.energy||0;
  const adherence=plannedEnergy?Math.max(0,Math.round(100-Math.abs(energy-plannedEnergy)/plannedEnergy*100)):null;
  s.foodLogs=(s.foodLogs||[]).filter(d=>d.date!==toDate);
  s.foodLogs.push({date:toDate,complete:false,energy,protein:totals.protein,plannedEnergy,adherence,source:'entries',planId:s.active_plan_id,completionPolicy:1,confirmedAt:null});
 }else if(action==='grocery_toggle'){
  const rawKey=p.ingredientKey||p.itemKey;
  if(typeof p.planId!=='string'||!p.planId||typeof rawKey!=='string'||!rawKey.trim()||typeof p.checked!=='boolean')throw apiError('VALIDATION_ERROR','planId, ingredientKey, and boolean checked are required.',{status:400});
  const ingredientKey=canonicalGroceryKey(rawKey);
  const nowTs=isoNow();
  s.groceryChecks||={};
  for(const alias of groceryAliasKeysFor(ingredientKey)){
   if(alias!==ingredientKey)delete s.groceryChecks[`${p.planId}:${alias}`];
  }
  s.groceryChecks[`${p.planId}:${ingredientKey}`]={planId:p.planId,ingredientKey,checked:p.checked,updatedAt:nowTs};
 }else if(action==='grocery_batch_toggle'){
  if(typeof p.planId!=='string'||!p.planId.trim())throw apiError('VALIDATION_ERROR','planId is required for grocery_batch_toggle.',{status:400});
  const targetPlanId=p.planId.trim();
  const nowTs=isoNow();
  s.groceryChecks||={};
  if(p.uncheckAll===true){
   const prefix=targetPlanId+':';
   for(const [k,v] of Object.entries(s.groceryChecks)){
    if(k.startsWith(prefix)&&v?.checked){
     const canonKey=canonicalGroceryKey(k.slice(prefix.length));
     if(canonKey&&canonKey!==k.slice(prefix.length))delete s.groceryChecks[k];
     if(canonKey)s.groceryChecks[`${targetPlanId}:${canonKey}`]={planId:targetPlanId,ingredientKey:canonKey,checked:false,updatedAt:nowTs};
    }
   }
  }else{
   const keys=Array.isArray(p.ingredientKeys)?p.ingredientKeys:null;
   if(!keys||keys.length<1||keys.length>100||typeof p.checked!=='boolean'){
    throw apiError('VALIDATION_ERROR','grocery_batch_toggle requires uncheckAll: true or ingredientKeys (1..100) with boolean checked.',{status:400});
   }
   const uniqueCanon=[...new Set(keys.map(k=>canonicalGroceryKey(typeof k==='string'?k:'')).filter(Boolean))];
   if(!uniqueCanon.length)throw apiError('VALIDATION_ERROR','At least one valid ingredientKey is required.',{status:400});
   for(const ingredientKey of uniqueCanon){
    for(const alias of groceryAliasKeysFor(ingredientKey)){
     if(alias!==ingredientKey)delete s.groceryChecks[`${targetPlanId}:${alias}`];
    }
    s.groceryChecks[`${targetPlanId}:${ingredientKey}`]={planId:targetPlanId,ingredientKey,checked:p.checked,updatedAt:nowTs};
   }
  }
 }else if(action==='fasting_log'){
  if(!['start','end','adjust_window'].includes(p.op))throw apiError('INVALID_FASTING_REQUEST','op must be start, end, or adjust_window.',{status:400});
  const atIso=p.at&&Number.isFinite(Date.parse(p.at))?new Date(Date.parse(p.at)).toISOString():isoNow();
  const fs={...(s.fastingState||{mode:'if_16_8',phase:'eating',windowStart:'12:00',windowEnd:'20:00',startedAt:null,targetEndAt:null,streakDays:0})};
  const presetRaw=p.preset!=null?String(p.preset):null;
  if(presetRaw&&!['12_12','14_10','16_8','18_6','ramadan','voluntary_fast'].includes(presetRaw))throw apiError('INVALID_FASTING_REQUEST','preset must be 12_12, 14_10, 16_8, 18_6, ramadan, or voluntary_fast.',{status:400});
  const diseases=new Set(s.profile.diseases||[]);
  const isMaternal=isPregnantStatus(s.profile.maternalStatus)||s.profile.maternalStatus==='breastfeeding';
  const highRisk=isMaternal||diseases.has('diabetes')||diseases.has('diabetes_t1')||diseases.has('diabetes_t2')||diseases.has('kidney');
  const ramadanModeActiveNow=Boolean(s.ramadanMode?.enabled&&!(s.ramadanMode.startDate&&currDate<s.ramadanMode.startDate)&&!(s.ramadanMode.endDate&&currDate>s.ramadanMode.endDate));
  const voluntaryFastActiveNow=!ramadanModeActiveNow&&isVoluntaryFastActiveOnDate(s.voluntaryFastMode,currDate);
  const effectivePreset=presetRaw||(fs.preset)||(ramadanModeActiveNow?'ramadan':(voluntaryFastActiveNow?'voluntary_fast':'16_8'));
  const windowHoursFor=pr=>pr==='12_12'?12:pr==='14_10'?10:pr==='18_6'?6:8;
  if(p.op==='adjust_window'){
   if(isMaternal)throw apiError('MEDICAL_DIET_CONFLICT','Intermittent fasting windows are disabled during pregnancy or breastfeeding.',{status:400});
   if(highRisk&&p.medicalClearanceAcknowledged!==true)throw apiError('RAMADAN_MEDICAL_CLEARANCE_REQUIRED','Confirm medical clearance before adjusting fasting windows with declared diabetes or kidney sensitivity.',{status:400});
   const h=integer(p.ifStartHour??12,0,23,'ifStartHour');
   const pr=(effectivePreset==='ramadan'||effectivePreset==='voluntary_fast')?'16_8':effectivePreset;
   const wh=windowHoursFor(pr);
   fs.preset=pr;fs.windowHours=wh;fs.mode=`if_${pr}`;
   fs.windowStart=`${String(h).padStart(2,'0')}:00`;fs.windowEnd=`${String((h+wh)%24).padStart(2,'0')}:00`;
   if(s.preferences)s.preferences.eatingStart=fs.windowStart;
  }else if(p.op==='start'){
   if(effectivePreset==='ramadan'&&!ramadanModeActiveNow)throw apiError('INVALID_FASTING_REQUEST','Enable ramadan_mode before starting a Ramadan fasting timer.',{status:400});
   if(effectivePreset==='voluntary_fast'&&!voluntaryFastActiveNow)throw apiError('INVALID_FASTING_REQUEST','Configure voluntary_fast_mode for today before starting a voluntary fasting timer.',{status:400});
   const isRamadan=ramadanModeActiveNow;
   const isVoluntary=!isRamadan&&(effectivePreset==='voluntary_fast'||voluntaryFastActiveNow);
   if(!isRamadan&&!isVoluntary&&isMaternal)throw apiError('MEDICAL_DIET_CONFLICT','Intermittent fasting is disabled during pregnancy or breastfeeding.',{status:400});
   if(highRisk&&p.medicalClearanceAcknowledged!==true&&!(isRamadan&&s.ramadanMode?.medicalClearanceAcknowledged)&&!(isVoluntary&&s.voluntaryFastMode?.medicalClearanceAcknowledged))throw apiError('RAMADAN_MEDICAL_CLEARANCE_REQUIRED','Confirm medical clearance before starting a fasting timer with declared high-risk or maternal sensitivity.',{status:400});
   const pr=isRamadan?'ramadan':(isVoluntary?'voluntary_fast':effectivePreset);
   const defaultFastHours=pr==='12_12'?12:pr==='14_10'?14:pr==='18_6'?18:16;
   fs.preset=pr;fs.windowHours=(isRamadan||isVoluntary)?null:windowHoursFor(pr);fs.mode=(isRamadan||isVoluntary)?pr:`if_${pr}`;
   fs.phase='fasting';fs.startedAt=atIso;
   let targetHours=p.targetHours!=null?number(p.targetHours,8,24,'targetHours'):defaultFastHours;
   if((isRamadan||isVoluntary)&&p.targetHours==null){
    const dawnCfg=isRamadan?s.ramadanMode:s.voluntaryFastMode;
    const [sh,sm]=(dawnCfg?.suhoorCutoffTime||'04:20').split(':').map(Number);
    const [ih,im]=(dawnCfg?.iftarTime||'18:05').split(':').map(Number);
    const diffMins=((ih*60+im)-(sh*60+sm)+1440)%1440;
    if(diffMins>=480&&diffMins<=1200)targetHours=Math.round((diffMins/60)*100)/100;
   }
   fs.targetEndAt=new Date(Date.parse(atIso)+Math.round(targetHours*3600000)).toISOString();
  }else if(p.op==='end'){
   const elapsedHours=fs.startedAt?(Date.parse(atIso)-Date.parse(fs.startedAt))/3600000:0;
   const endDate=localDate(Date.parse(atIso),tz);
   if(fs.phase==='fasting'&&elapsedHours>=12&&elapsedHours<=36&&fs.lastStreakDate!==endDate){
    fs.streakDays=(fs.streakDays||0)+1;
    fs.lastStreakDate=endDate;
   }
   fs.phase='eating';fs.startedAt=null;fs.targetEndAt=null;
  }
  s.fastingState=fs;
 }else if(action==='ramadan_mode'){
  if(p.dismissSeasonPrompt===true){
   const dismissedId=p.seasonId!=null?String(p.seasonId).trim().slice(0,64):currDate;
   s.ramadanMode={...(s.ramadanMode||{enabled:false,iftarTime:'18:05',suhoorCutoffTime:'04:20',workoutTiming:'post_iftar',medicalClearanceAcknowledged:false,startDate:null,endDate:null}),promptDismissedSeasonId:dismissedId||currDate};
   return s;
  }
  const enabled=boolean(p.enabled,'enabled');
  const iftarTime=p.iftarTime??s.ramadanMode?.iftarTime??'18:05';
  const suhoorCutoffTime=p.suhoorCutoffTime??p.suhoorTime??s.ramadanMode?.suhoorCutoffTime??'04:20';
  const workoutTiming=p.workoutTiming??s.ramadanMode?.workoutTiming??'post_iftar';
  const endDate=p.endDate!==undefined?(p.endDate===null?null:(validDate(p.endDate)?p.endDate:(()=>{throw apiError('INVALID_RAMADAN_CONFIG','endDate must be YYYY-MM-DD or null.',{status:400});})())):(s.ramadanMode?.endDate??null);
  if(!HHMM_RE.test(iftarTime)||!HHMM_RE.test(suhoorCutoffTime)||!['pre_iftar','post_iftar','post_taraweeh'].includes(workoutTiming))throw apiError('INVALID_RAMADAN_CONFIG','Ramadan mode requires valid HH:mm iftar and suhoor times and workoutTiming.',{status:400});
  const diseases=new Set(s.profile.diseases||[]);
  const highRisk=isPregnantStatus(s.profile.maternalStatus)||s.profile.maternalStatus==='breastfeeding'||diseases.has('diabetes')||diseases.has('diabetes_t1')||diseases.has('diabetes_t2')||diseases.has('kidney');
  if(enabled&&highRisk&&p.medicalClearanceAcknowledged!==true)throw apiError('RAMADAN_MEDICAL_CLEARANCE_REQUIRED','Confirm medical clearance before enabling Ramadan fasting mode with declared high-risk conditions.',{status:400});
  const prevRamadanEnabled=Boolean(s.ramadanMode?.enabled);
  const startDate=enabled?(p.startDate&&validDate(p.startDate)?p.startDate:(s.ramadanMode?.enabled&&s.ramadanMode?.startDate?s.ramadanMode.startDate:currDate)):null;
  const seasonId=p.seasonId!=null?String(p.seasonId).trim().slice(0,64):(s.ramadanMode?.seasonId||null);
  const promptDismissedSeasonId=!enabled&&seasonId?seasonId:(enabled?null:(s.ramadanMode?.promptDismissedSeasonId||null));
  s.ramadanMode={enabled,iftarTime,suhoorCutoffTime,workoutTiming,medicalClearanceAcknowledged:p.medicalClearanceAcknowledged===true,startDate,endDate,...(seasonId?{seasonId}:{}),...(promptDismissedSeasonId?{promptDismissedSeasonId}:{})};
  if(enabled){
   s.fastingState={...(s.fastingState||{}),mode:'ramadan',windowStart:iftarTime,windowEnd:suhoorCutoffTime};
   for(const a of s.adaptations||[])if(a.status==='pending'&&a.kind==='calories'&&a.delta<0)a.status='superseded';
  }else{
   const startStr=s.preferences?.eatingStart||'12:00';
   const [hh,mm]=startStr.split(':').map(Number);
   const savedIf=normalizeFastingPreset(s.preferences?.ifPreset??s.preferences?.fasting,'16_8');
   const wh=savedIf?.windowHours||8;
   const endStr=`${String((hh+wh)%24).padStart(2,'0')}:${String(mm||0).padStart(2,'0')}`;
   s.fastingState={
    ...(s.fastingState||{}),
    mode:s.preferences?.diet==='intermittent_fasting'?`if_${savedIf.preset}`:'off',
    preset:s.preferences?.diet==='intermittent_fasting'?savedIf.preset:null,
    windowHours:s.preferences?.diet==='intermittent_fasting'?wh:null,
    phase:'eating',
    startedAt:null,
    targetEndAt:null,
    windowStart:startStr,
    windowEnd:endStr
   };
  }
  // Automatically rebuild active nutrition plan slots (suhoor/iftar/ramadan_snack <-> standard) when Ramadan toggles
  if(prevRamadanEnabled!==enabled&&p.rebuildPlan!==false&&(s.onboarding?.serviceTrack||'nutrition_and_workouts')!=='workouts_only'&&activePlan(s)){
   const prevPlan=activePlan(s);
   const hasLogsToday=(s.foodEntries||[]).some(e=>e.date===currDate);
   const effStart=hasLogsToday?dateOffset(currDate,1):currDate;
   const liveProf={...effectiveProfileWithLiveAge(s.profile,currDate),weight:resolveEffectiveWeightKg(s)};
   let nextPlan;
   if(enabled&&isRamadanActiveOnDate(s.ramadanMode,effStart)){
    // Build Ramadan-slotted plan using ramadanSlots routine if present, else auto-filled Ramadan templates
    const proNow=isProForRoutine(s);
    const rpPayload=buildRoutinePayloadForState({...s,profile:liveProf},{isRamadan:true,isPro:proNow,startDate:effStart})||{slots:{},dailyDrinks:(s.routineMealProfile?.dailyDrinks||[]).slice(0,proNow?8:3),autoFillGaps:true,startDate:effStart};
    try{
     const ramRes=buildCustomHybridMealPlan({...s,profile:liveProf},{...rpPayload,autoFillGaps:true,startDate:effStart},{previewOnly:false,now:clockNow(),allowAutoOnly:true,recalculateTargets:true});
     if(ramRes.canCommit){
      nextPlan={id:`plan-${crypto.randomUUID()}`,start_date:ramRes.days[0]?.date||effStart,end_date:ramRes.days.at(-1)?.date||ramRes.endDate,source:s.routineMealProfile?.enabled?'user_hybrid_builder':'ramadan_schedule',autoFillGaps:true,profile:structuredClone(liveProf),preferences:structuredClone(s.preferences||{}),targets:structuredClone(ramRes.targets),days:ramRes.days,warnings:ramRes.warnings,clinicalWarnings:ramRes.clinicalWarnings,engine_version:'weekly-planner-0.11.0',data_version:library.data_version};
     }
    }catch{}
   }
   if(!nextPlan){
    nextPlan=generateWeeklyPlanWithRoutine(s,liveProf,s.preferences,effStart,crypto.randomUUID(),s.nutritionAdjustment?.energy??null);
   }
   if(hasLogsToday&&prevPlan){
    const prevToday=prevPlan.days.find(d=>d.date===currDate);
    if(prevToday){nextPlan.days.pop();nextPlan.days.unshift(structuredClone(prevToday));}
   }
   nextPlan.start_date=nextPlan.days[0]?.date||effStart;
   nextPlan.effective_from=effStart;nextPlan.created_at=isoNow();nextPlan.parent_id=prevPlan.id;
   nextPlan.changeReason=enabled?'Ramadan meal schedule activated':'Standard meal schedule restored after Ramadan';
   migratePlanGroceryChecks(s,prevPlan.id,nextPlan.id,nextPlan.created_at);
   s.plans.push(nextPlan);s.active_plan_id=nextPlan.id;
  }
 }else if(action==='voluntary_fast_mode'){
  const enabled=boolean(p.enabled,'enabled');
  const scheduleType=p.scheduleType!=null?String(p.scheduleType):'weekly_days';
  if(!['single_day','weekly_days'].includes(scheduleType))throw apiError('INVALID_FASTING_REQUEST','voluntary_fast_mode scheduleType must be single_day or weekly_days.',{status:400});
  const iftarTime=p.iftarTime??s.voluntaryFastMode?.iftarTime??'18:05';
  const suhoorCutoffTime=p.suhoorCutoffTime??p.suhoorTime??s.voluntaryFastMode?.suhoorCutoffTime??'04:20';
  const workoutTiming=p.workoutTiming??s.voluntaryFastMode?.workoutTiming??'post_iftar';
  if(!HHMM_RE.test(iftarTime)||!HHMM_RE.test(suhoorCutoffTime)||!['pre_iftar','post_iftar','post_taraweeh'].includes(workoutTiming))throw apiError('INVALID_RAMADAN_CONFIG','Voluntary fasting requires valid HH:mm iftar and suhoor times and workoutTiming.',{status:400});
  const rawDates=Array.isArray(p.dates)?p.dates:(scheduleType==='single_day'&&enabled?[currDate]:[]);
  if(rawDates.length>14)throw apiError('INVALID_FASTING_REQUEST','Voluntary fasting dates list supports up to 14 dates.',{status:400});
  const cleanDates=[...new Set(rawDates.map(d=>{if(!validDate(d))throw apiError('INVALID_DATE','Invalid calendar date format; expected YYYY-MM-DD.',{status:400,params:{field:'dates'}});return d;}).filter(d=>d>=currDate))].sort();
  const rawWeekdays=Array.isArray(p.weekdays)?p.weekdays:[];
  const cleanWeekdays=[...new Set(rawWeekdays.map(w=>integer(w,0,6,'weekdays')))].sort((a,b)=>a-b);
  if(enabled&&scheduleType==='single_day'&&!cleanDates.length)throw apiError('INVALID_FASTING_REQUEST','Provide at least one upcoming date for single_day voluntary fasting.',{status:400});
  if(enabled&&scheduleType==='weekly_days'&&!cleanWeekdays.length&&!cleanDates.length)throw apiError('INVALID_FASTING_REQUEST','Select at least one weekday or date when enabling voluntary fasting.',{status:400});
  const diseases=new Set(s.profile.diseases||[]);
  const highRisk=isPregnantStatus(s.profile.maternalStatus)||s.profile.maternalStatus==='breastfeeding'||diseases.has('diabetes')||diseases.has('diabetes_t1')||diseases.has('diabetes_t2')||diseases.has('kidney');
  if(enabled&&highRisk&&p.medicalClearanceAcknowledged!==true)throw apiError('RAMADAN_MEDICAL_CLEARANCE_REQUIRED','Confirm medical clearance before enabling fasting mode with declared high-risk conditions.',{status:400});
  s.voluntaryFastMode={enabled,scheduleType,dates:cleanDates,weekdays:cleanWeekdays,iftarTime,suhoorCutoffTime,workoutTiming,medicalClearanceAcknowledged:p.medicalClearanceAcknowledged===true};
  if(!enabled&&s.fastingState?.mode==='voluntary_fast'){
   const startStr=s.preferences?.eatingStart||'12:00';
   const [hh,mm]=startStr.split(':').map(Number);
   const savedIf=normalizeFastingPreset(s.preferences?.ifPreset??s.preferences?.fasting,'16_8');
   const wh=savedIf?.windowHours||8;
   const endStr=`${String((hh+wh)%24).padStart(2,'0')}:${String(mm||0).padStart(2,'0')}`;
   s.fastingState={...(s.fastingState||{}),mode:s.preferences?.diet==='intermittent_fasting'?`if_${savedIf.preset}`:'off',preset:s.preferences?.diet==='intermittent_fasting'?savedIf.preset:null,windowHours:s.preferences?.diet==='intermittent_fasting'?wh:null,phase:'eating',startedAt:null,targetEndAt:null,windowStart:startStr,windowEnd:endStr};
  }
 }else if(action==='body_measurement'){
  const date=dateForLog(p.date||currDate,s);
  const fields=['waistCm','hipsCm','chestCm','neckCm','leftArmCm','rightArmCm','leftThighCm','rightThighCm','bodyFatPct'];
  const existing=(s.bodyMeasurements||[]).find(m=>m.date===date);
  const requestedId=resolveClientId(p.clientId??p.id,p.clientId!==undefined?'clientId':'id');
  const rec={...(existing||{id:requestedId||crypto.randomUUID(),date}),date,at:isoNow()};
  let count=0;
  for(const f of fields){
   if(p[f]!=null&&p[f]!==''){
    rec[f]=f==='bodyFatPct'?number(p[f],3,65,f):number(p[f],15,250,f);
    count++;
   }
  }
  if(!count)throw apiError('EMPTY_MEASUREMENT_RECORD','Provide at least one body measurement or body fat value.',{status:400});
  if(p.notes!=null)rec.notes=String(p.notes).trim().slice(0,300);
  s.bodyMeasurements=(s.bodyMeasurements||[]).filter(m=>m.date!==date);
  s.bodyMeasurements.push(rec);
 }else if(action==='streak_freeze'){
  const date=dateForLog(p.date||currDate,s);
  const targetMs=Date.parse(date+'T12:00:00Z');
  const recentFreeze=(s.streakFreezes||[]).some(entry=>{
   const d=typeof entry==='string'?entry:entry?.date;
   return d&&Math.abs(Date.parse(d+'T12:00:00Z')-targetMs)<7*86400000;
  });
  if(recentFreeze)throw apiError('STREAK_FREEZE_UNAVAILABLE','Weekly streak freeze allowance has already been used.',{status:409});
  const normalized=(s.streakFreezes||[]).map(entry=>typeof entry==='string'?entry:entry?.date).filter(Boolean);
  s.streakFreezes=[...new Set([...normalized,date])].sort();
 }else if(action==='recipe_save'){
  saveCustomRecipe(s,p);
 }else if(action==='recipe_delete'){
  deleteCustomRecipe(s,p);
 }else if(action==='cardio_log'){
  const rec=logCardioSession(s,p);
  syncWaterLogTargetForDate(s,rec.date);
 }else if(action==='cardio_delete'){
  deleteCardioSession(s,p);
  syncWaterLogTargetForDate(s,currDate);
 }else if(action==='cycle_settings'){
  updateCycleSettings(s,p);
 }else if(action==='cycle_log'){
  logCycleEntry(s,p);
  if(computeCycleState(s,clockNow()).waterRetentionLikely){
   for(const a of s.adaptations||[])if(a.status==='pending'&&a.kind==='calories'&&a.delta<0)a.status='superseded';
  }
 }else if(action==='cycle_gentle_session'){
  if(s.profile.sex!=='female')throw apiError('CYCLE_TRACKING_UNAVAILABLE','Cycle-aware training adjustments are only available for female profiles.',{status:403});
  const enabled=boolean(p.enabled,'enabled');
  if(enabled&&s.workoutPlan){
   s.sessionAdjustment={
    planId:s.workoutPlan.id,
    source:'cycle_gentle_session',
    setFactor:0.8,
    regions:[],
    expiresAt:new Date(clockNow()+86400000).toISOString(),
    reason:'Cycle comfort adjustment active (0.8x working sets for 24 hours).'
   };
  }else if(!enabled&&s.sessionAdjustment?.source==='cycle_gentle_session'){
   s.sessionAdjustment=null;
  }
 }else if(action==='seasonal_flex'){
  const enabled=boolean(p.enabled,'enabled');
  if(!enabled){
   const prevFlex=s.seasonalFlex;
   if(prevFlex?.enabled&&prevFlex.startDate&&prevFlex.endDate&&Array.isArray(s.flexDates)){
    const postFeastDates=new Set((s.flexEvents||[]).map(fe=>fe.date));
    s.flexDates=s.flexDates.filter(d=>!(d>=currDate&&d>=prevFlex.startDate&&d<=prevFlex.endDate&&!postFeastDates.has(d)));
   }
   s.seasonalFlex={enabled:false,dismissedAfterEndDate:p.dismissEidPrompt===true?currDate:(s.seasonalFlex?.dismissedAfterEndDate||null),updatedAt:isoNow()};
  }else{
   const occasion=p.occasion!=null?String(p.occasion):'eid_fitr';
   if(!['eid_fitr','eid_adha','travel','custom'].includes(occasion))throw apiError('VALIDATION_ERROR','occasion must be eid_fitr, eid_adha, travel, or custom.',{status:400});
   const endDate=p.endDate!=null?String(p.endDate):dateOffset(currDate,2);
   if(!validDate(endDate)||endDate<currDate||endDate>dateOffset(currDate,7))throw apiError('INVALID_DATE_RANGE','Seasonal flex endDate must be between today and today + 7 days.',{status:400});
   s.seasonalFlex={enabled:true,occasion,startDate:currDate,endDate,calorieMode:'maintenance',updatedAt:isoNow()};
   const flexSet=new Set(Array.isArray(s.flexDates)?s.flexDates:[]);
   for(let d=currDate;d<=endDate;d=dateOffset(d,1))flexSet.add(d);
   s.flexDates=[...flexSet].sort();
   for(const a of s.adaptations||[])if(a.status==='pending'&&a.kind==='calories'&&a.delta<0)a.status='superseded';
  }
 }else if(action==='session'){
  let date=dateForLog(p.date||currDate,s);
  if(p.sessionStartLocalDate!=null&&String(p.sessionStartLocalDate).trim()!==''){
   const startDate=dateForLog(String(p.sessionStartLocalDate).trim(),s);
   if(startDate<dateOffset(currDate,-1)||startDate>currDate){
    throw apiError('INVALID_DATE','sessionStartLocalDate must be today or yesterday in YYYY-MM-DD format.',{status:400,params:{field:'sessionStartLocalDate'}});
   }
   date=startDate;
  }
  const override=s.todayWorkoutOverrides?.[date]||null;
  const dayIndex=integer(p.dayIndex??override?.dayIndex,0,6,'dayIndex');
  const plannedDay=s.workoutPlan?.days.find(d=>d.dayIndex===dayIndex)||null;
  const isOverrideDay=Boolean(override&&Array.isArray(override.exercises)&&override.exercises.length&&(override.dayIndex===dayIndex||!plannedDay));
  const day=isOverrideDay?{dayIndex:override.dayIndex??dayIndex,exercises:override.exercises,estimatedMinutes:override.estimatedMinutes||override.durationMin||30,duration:override.durationMin||30}:plannedDay;
  if(!day||!['completed','partial','missed'].includes(p.status))throw apiError('INVALID_WORKOUT_SESSION','Workout session day or status (completed, partial, missed) is invalid.',{status:400});
  const sessPlanId=s.workoutPlan?.id||(isOverrideDay?`override:${override.id}`:null);
  if(p.status!=='missed'&&(s.sessions||[]).some(x=>x.date===date&&x.dayIndex!==dayIndex&&x.status!=='missed')){
   throw apiError('DUPLICATE_DAY_SESSION','Another distinct workout day session is already logged on this date.',{status:409,params:{date,dayIndex}});
  }
  const existingSession=(s.sessions||[]).find(x=>x.date===date&&x.dayIndex===dayIndex&&x.planId===sessPlanId);
  const requestedId=resolveClientId(p.clientId??p.id,p.clientId!==undefined?'clientId':'id');
  const sNotes=p.notes!=null?String(p.notes).trim().slice(0,300)||null:null;
  const session={id:existingSession?.id||requestedId||crypto.randomUUID(),date,dayIndex,planId:sessPlanId,programId:s.workoutPlan?.programId||sessPlanId,...(isOverrideDay?{overrideId:override.id}:{}),status:p.status,expectedExercises:expectedExercises(s,day,date),...(sNotes?{notes:sNotes}:{})};
  Object.assign(session,sessionCompletion(s,session));
  if(p.status!=='missed'&&!session.actualSets)throw apiError('SESSION_REQUIRES_ACTUAL_SETS','Log at least one exercise set before marking a session completed or partial.',{status:400});
  if(session.actualSets&&session.completionRatio<.8)session.status='partial';
  if(session.actualSets){session.duration=p.duration==null||p.duration===''?null:number(p.duration,1,240,'duration');session.rpe=p.rpe==null||p.rpe===''?null:number(p.rpe,0,10,'rpe');session.metricsSource='user_report';}
  else{session.duration=null;session.rpe=null;}
  s.sessions=s.sessions.filter(x=>!(x.date===date&&x.dayIndex===dayIndex&&x.planId===sessPlanId));s.sessions.push(session);
  syncWaterLogTargetForDate(s,date);
 }else if(action==='save_custom_workout_plan'){
  applySaveCustomWorkoutPlan(s,p,clockNow());
  syncNutritionPlanWithWorkoutSchedule(s,currDate,'Custom workout schedule saved');
 }else if(action==='commit_custom_meal_plan'){
  applyCommitCustomMealPlan(s,p,clockNow());
 }else if(action==='replace_exercise'){
  if(hasActiveParqRedFlag(s))throw apiError('PARQ_CLEARANCE_REQUIRED','Physician clearance is required before workout modifications after a positive PAR-Q screening response.',{status:422});
  const alternatives=exerciseAlternatives(s,p.dayIndex,p.exerciseId),choice=alternatives.find(e=>e.id===p.alternativeId);if(!choice)throw apiError('EXERCISE_ALTERNATIVE_INVALID','Alternative exercise is incompatible with movement pattern, injuries, or equipment.',{status:400});
  const previous=s.workoutPlan,next=structuredClone(previous);next.id=crypto.randomUUID();next.parent_id=previous.id;next.version++;
  const day=next.days.find(d=>d.dayIndex===Number(p.dayIndex));if(!day)throw apiError('WORKOUT_DAY_NOT_IN_PLAN','Requested dayIndex is not present in your active workout plan.',{status:400});
  const i=day.exercises.findIndex(e=>e.id===p.exerciseId);if(i<0)throw apiError('EXERCISE_NOT_IN_DAY','Exercise is not scheduled in the specified workout day.',{status:400});
  const old=day.exercises[i];
  day.exercises[i]={...compactWorkoutExercise(choice),regions:muscleRegions(choice),sets:old.sets,repMin:old.repMin,repMax:old.repMax,rir:old.rir,restSeconds:old.restSeconds};
  day.estimatedMinutes=estimatedSessionMinutes(day);
  s.history.push({at:isoNow(),kind:'workout_replacement',previousId:previous.id,nextId:next.id,exerciseId:old.id,alternativeId:choice.id});next.weeklySets=weeklySetTotals(next.days);next.weeklyVolumeBreakdown=computeWeeklyVolumeBreakdown(next.days);forkWorkout(s,next);discardPending(s);
 }else if(action==='reschedule'){
  const date=p.toDate;if(!validDate(date)||date<currDate||date>dateOffset(currDate,13))throw apiError('RESCHEDULE_DATE_OUT_OF_RANGE','Target reschedule date must be between today and today + 13 days.',{status:400});
  const dayIndex=integer(p.dayIndex,0,6,'dayIndex');if(!s.workoutPlan?.days.some(d=>d.dayIndex===dayIndex))throw apiError('WORKOUT_DAY_NOT_IN_PLAN','Requested dayIndex is not present in your active workout plan.',{status:400});
  const upcoming=scheduledSessions(s,currDate);
  const currentOccurrence=upcoming.find(x=>x.dayIndex===dayIndex);const priorOverride=(s.scheduleOverrides||[]).find(o=>o.planId===s.workoutPlan.id&&o.dayIndex===dayIndex&&o.toDate===currentOccurrence?.date);const fromDate=priorOverride?.fromDate||currentOccurrence?.date;
  if(!fromDate)throw apiError('RESCHEDULE_DATE_UNCHANGED','Target reschedule date must differ from the session\'s current date.',{status:400});
  if(s.sessions.some(x=>(x.date===fromDate||x.date===currentOccurrence?.date)&&x.dayIndex===dayIndex&&x.status==='completed'))throw apiError('SESSION_ALREADY_COMPLETED','Completed sessions cannot be rescheduled.',{status:409});
  if(fromDate===date||currentOccurrence?.date===date)throw apiError('RESCHEDULE_DATE_UNCHANGED','Target reschedule date must differ from the session\'s current date.',{status:400});
  const existing=upcoming.find(x=>x.date===date);if(existing||s.sessions.some(x=>x.date===date&&x.status==='completed'))throw apiError('RESCHEDULE_DAY_OCCUPIED','Another workout session already exists on the target reschedule date.',{status:409});
  // Detect adjacent-day primary muscle group overlap on rescheduled date (BE-P1-40)
  const movedDay=s.workoutPlan.days.find(d=>d.dayIndex===dayIndex);
  const movedRegions=new Set((movedDay?.exercises||[]).flatMap(e=>primaryRegions(e)));
  const adjDates=new Set([dateOffset(date,-1),dateOffset(date,1)]);
  const adjSharedRegions=new Set();
  for(const adj of upcoming){
   if(!adjDates.has(adj.date)||adj.dayIndex===dayIndex)continue;
   const adjDay=s.workoutPlan.days.find(d=>d.dayIndex===adj.dayIndex);
   for(const e of adjDay?.exercises||[]){
    for(const r of primaryRegions(e))if(movedRegions.has(r))adjSharedRegions.add(r);
   }
  }
  const clashWarning=adjSharedRegions.size>0?{warningCode:'RESCHEDULE_ADJACENT_MUSCLE_CLASH',sharedRegions:[...adjSharedRegions]}:{};
  discardPending(s);s.adaptations.push({id:crypto.randomUUID(),kind:'schedule',reasonCode:'WORKOUT_RESCHEDULE_PROPOSAL',reviewScope:'system_generated_guidance',dayIndex,fromDate,toDate:date,...clashWarning,status:'pending',baseRevision:s.revision+1,at:isoNow(),expiresAt:new Date(clockNow()+86400000).toISOString(),reason:adjSharedRegions.size?`Confirm moving your scheduled workout from ${fromDate} to ${date} (note: adjacent session also trains ${[...adjSharedRegions].join(', ')}; monitor recovery).`:`Confirm moving your scheduled workout from ${fromDate} to ${date} while keeping daily calorie targets steady.`});
 }else if(action==='review')return review(s);
 else if(action==='adaptation'){
  const a=s.adaptations.find(x=>x.id===p.id&&x.status==='pending');if(!a)throw apiError('ADAPTATION_NOT_FOUND','Pending adaptation proposal not found.',{status:404});
  if(p.accept===false){a.status='rejected';a.rejectedAt=isoNow();return s;}if(p.accept!==true)throw apiError('ADAPTATION_ACCEPT_REQUIRED','Boolean accept field (true or false) is required.',{status:400});
  if(a.baseRevision!==s.revision)throw apiError('ADAPTATION_STALE_REVISION','Account data changed since this proposal was generated; run review again.',{status:409});
  if(a.expiresAt&&(!Number.isFinite(Date.parse(a.expiresAt))||Date.parse(a.expiresAt)<=clockNow()))throw apiError('ADAPTATION_EXPIRED','Adaptation proposal has expired; run review again.',{status:400});
  if((needsHealthConfirmation(s)||needsScheduleConfirmation(s))&&a.kind!=='schedule')throw apiError('ADAPTATION_CONFIRMATION_REQUIRED','Confirm health clearance and schedule before accepting adaptations.',{status:400});
  if(workoutSafetyIssues(s).length&&a.kind!=='schedule')throw apiError('ADAPTATION_UNSAFE_WORKOUT','Resolve excluded exercises in your workout plan before accepting adaptations.',{status:400});
  const currentRecovery=accountRecovery(s,clockNow(),tz);
  if(a.kind==='recovery'&&!['caution','high'].includes(currentRecovery.status))throw apiError('ADAPTATION_RECOVERY_STALE','Recovery check-in has expired or no longer supports this deload proposal; run review again.',{status:400});
  const isNutritionOnlyAdapt=s.onboarding?.serviceTrack==='nutrition_only';
  const nutritionAdaptRecoveryOk=currentRecovery.status==='ready'||(isNutritionOnlyAdapt&&currentRecovery.status!=='stop'&&currentRecovery.reasonCode!=='ILLNESS_HOLD'&&currentRecovery.reasonCode!=='RED_FLAGS_STOP');
  const maintAdaptRecoveryOk=currentRecovery.status!=='stop'&&currentRecovery.reasonCode!=='ILLNESS_HOLD'&&currentRecovery.reasonCode!=='RED_FLAGS_STOP';
  if(a.kind==='weekly_volume'&&currentRecovery.status!=='ready')throw apiError('ADAPTATION_NEEDS_FRESH_RECOVERY','Accepting this adaptation requires a fresh ready recovery check-in.',{status:400});
  if(a.kind==='calories'&&!nutritionAdaptRecoveryOk)throw apiError('ADAPTATION_NEEDS_FRESH_RECOVERY','Accepting this adaptation requires a fresh ready recovery check-in.',{status:400});
  if(a.kind==='maintenance'&&!maintAdaptRecoveryOk)throw apiError('ADAPTATION_NEEDS_FRESH_RECOVERY','Accepting this adaptation requires a safe non-illness recovery state.',{status:400});
  if(a.kind==='weekly_volume'){
   const valid=volumeReview(s,currentRecovery,clockNow());if(valid.action!=='propose'||valid.exerciseId!==a.exerciseId||valid.dayIndex!==a.dayIndex)throw apiError('ADAPTATION_VOLUME_NO_LONGER_SUPPORTED','Current recovery or performance evidence no longer supports volume progression.',{status:400});
  }
  if(a.kind==='recovery'){
   s.sessionAdjustment={planId:s.workoutPlan?.id,setFactor:a.setFactor,regions:a.regions,expiresAt:a.expiresAt,reason:a.reason};
   const currPlan=activePlan(s);
   s.lastCalibrationMetadata=buildCalibrationMetadata({
    calibrationReasons:['RECOVERY_DELOAD_APPLIED',...(a.reasonCode?[a.reasonCode]:[])],
    adjustedCalories:currPlan?.targets?.energy??null,
    previousCalories:currPlan?.targets?.energy??null,
    adjustedMacros:currPlan?.targets?{protein:currPlan.targets.protein,carbs:currPlan.targets.carbs,fat:currPlan.targets.fat}:null,
    injuries:s.onboarding?.serviceTrack==='nutrition_only'?[]:(s.onboarding?.workoutPrefs?.injuries||[]),
    seniorMode:Boolean(s.profile?.seniorMode),
    maternalStatus:s.profile?.maternalStatus||'none',
    dietType:s.preferences?.diet||'balanced',
    diseases:s.profile?.diseases||[],
    excludedGroups:s.preferences?.excludedGroups||[]
   });
  }
  else if(a.kind==='calories'){
   const f=currentFeedback(s,'nutrition',currDate);
   if(a.delta<0&&(f?.hunger>=4||f?.energy!=null&&f.energy<=2))throw apiError('ADAPTATION_CALORIE_CUT_BLOCKED','Recent high hunger or low energy requires review before applying a calorie cut.',{status:400});
   if(a.delta<0){
    const liveW=resolveEffectiveWeightKg(s);
    const liveBmi=s.profile?.height?liveW/((Number(s.profile.height)/100)**2):24;
    if(liveBmi<18.5)throw apiError('UNDERWEIGHT_DEFICIT_BLOCKED','Calorie reductions are disabled when live BMI is below 18.5.',{status:409});
    const cyNow=computeCycleState(s,clockNow());
    const ramNow=Boolean(s.ramadanMode?.enabled&&!(s.ramadanMode.startDate&&currDate<s.ramadanMode.startDate)&&!(s.ramadanMode.endDate&&currDate>s.ramadanMode.endDate));
    const flexNow=Boolean(s.seasonalFlex?.enabled&&(!s.seasonalFlex.endDate||currDate<=s.seasonalFlex.endDate));
    if(cyNow.waterRetentionLikely||ramNow||flexNow){
     throw apiError('ADAPTATION_CALORIE_CUT_BLOCKED','Calorie reductions are paused during menstrual/luteal water retention, Ramadan fasting, or seasonal flex windows.',{status:409});
    }
   }
   adjustCalories(s,a);
  }
  else if(a.kind==='maintenance'){
   const liveProfile=effectiveProfileWithLiveAge(s.profile,currDate);
   const before=activePlan(s),profile={...liveProfile,weight:Math.round((a.averageWeight??resolveEffectiveWeightKg(s))*10)/10,goal:'maintain',targetWeight:null};
   let start=dateOffset(currDate,1);
   if((s.foodEntries||[]).some(e=>e.date>=start))throw apiError('FUTURE_FOOD_ENTRIES_CONFLICT','Food logs already exist on or after the effective adjustment date.',{status:400});
   s.history.push({kind:'goal_maintenance',at:isoNow(),profile:s.profile,planId:before.id});
   s.profile=profile;
   const plan=generateWeeklyPlanWithRoutine(s,profile,s.preferences,start,crypto.randomUUID(),null);
   const currentDay=before.days.find(d=>d.date===currDate);
   if(currentDay){plan.days.pop();plan.days.unshift(structuredClone(currentDay));plan.start_date=currentDay.date;}
   plan.created_at=isoNow();plan.parent_id=before.id;plan.effective_from=start;plan.changeReason=a.reason;
   plan.warnings=plan.days.flatMap(d=>{
    const messages=assessDay(d.summary,d.targets||plan.targets,{userModified:Boolean(d.userModified),diet:s.preferences?.diet,conditions:d.targets?.medical_conditions||profile?.diseases});
    return messages.length?[{date:d.date,messages}]:[];
   });
   const maintCalReasons=[a.reasonCode||'GOAL_WEIGHT_REACHED_MAINTENANCE',...(s.workoutPlan?['GOAL_TRANSITION_WORKOUT_REFRESH_AVAILABLE']:[]),...(plan.targets?.noteCodes||[]),...buildHydrationCalibrationReasons(dailyWaterTarget(s,currDate),s.preferences?.diet||'balanced')];
   const maintCalMeta=buildCalibrationMetadata({
    calibrationReasons:maintCalReasons,
    adjustedCalories:plan.targets?.energy??null,
    previousCalories:before.targets?.energy??null,
    adjustedMacros:plan.targets?{protein:plan.targets.protein,carbs:plan.targets.carbs,fat:plan.targets.fat}:null,
    injuries:s.onboarding?.serviceTrack==='nutrition_only'?[]:(s.onboarding?.workoutPrefs?.injuries||[]),
    seniorMode:Boolean(profile?.seniorMode),
    maternalStatus:profile?.maternalStatus||'none',
    dietType:s.preferences?.diet||'balanced',
    diseases:profile?.diseases||[],
    excludedGroups:s.preferences?.excludedGroups||[]
   });
   const maintTrack=s.onboarding?.serviceTrack||'nutrition_and_workouts';
   const maintTrainDays=maintTrack==='nutrition_only'?(profile?.externalTrainingDays?.length||0):(s.workoutPlan?.days?.length||profile?.workoutDays?.length||0);
   const {restDayWaterTarget:mRestWater,workoutDayWaterTarget:mWorkoutWater}=resolveRestAndWorkoutWaterTargets(s,currDate);
   const maintHighlights=buildSpecialistHighlights({
    maternalStatus:profile?.maternalStatus||'none',
    seniorMode:Boolean(profile?.seniorMode),
    diseases:profile?.diseases||[],
    allergies:s.preferences?.allergies||[],
    excludedGroups:s.preferences?.excludedGroups||[],
    injuries:maintTrack==='nutrition_only'?[]:(s.onboarding?.workoutPrefs?.injuries||[]),
    protectedJoints:maintCalMeta.protectedJoints,
    goal:'maintain',
    goalPace:profile?.goalPace||'moderate',
    recomposition:false,
    serviceTrack:maintTrack,
    workoutDaysCount:maintTrainDays,
    region:s.preferences?.region||profile?.region||'egypt',
    restDayWaterTarget:mRestWater,
    workoutDayWaterTarget:mWorkoutWater,
    warningCodes:plan.targets?.noteCodes||[]
   });
   plan.calibrationMetadata=maintCalMeta;
   plan.specialistHighlights=maintHighlights;
   s.lastCalibrationMetadata=maintCalMeta;
   s.lastSpecialistHighlights=maintHighlights;
   migratePlanGroceryChecks(s,before.id,plan.id,plan.created_at);
   s.plans.push(plan);s.active_plan_id=plan.id;s.nutritionContextStartedOn=start;s.lastCalorieChange=clockNow();s.nutritionAdjustment={energy:plan.targets.energy,protein:plan.targets.protein,effectiveFrom:start,reason:a.reason};
  }
  else if(a.kind==='weekly_volume'){
   if(s.workoutPlan.id!==a.planId)throw apiError('ADAPTATION_WORKOUT_PLAN_CHANGED','Active workout plan changed since this proposal was generated; run review again.',{status:409});
   const before=s.workoutPlan,next=structuredClone(before);next.id=crypto.randomUUID();next.parent_id=previousId(before);next.version++;
   function previousId(w){return w.id;}
   const exercise=next.days.find(d=>d.dayIndex===a.dayIndex)?.exercises.find(e=>e.id===a.exerciseId);
   if(!exercise)throw apiError('EXERCISE_NOT_IN_DAY','Exercise is not scheduled in the specified workout day.',{status:404});exercise.sets+=a.extraSets;
   next.weeklySets=weeklySetTotals(next.days);
   next.weeklyVolumeBreakdown=computeWeeklyVolumeBreakdown(next.days);
   s.history.push({kind:'weekly_volume',at:isoNow(),previousId:before.id,nextId:next.id,reason:a.reason});
   next.days.find(d=>d.dayIndex===a.dayIndex).estimatedMinutes=estimatedSessionMinutes(next.days.find(d=>d.dayIndex===a.dayIndex));forkWorkout(s,next);s.lastVolumeChange=clockNow();
   const currPlan=activePlan(s);
   s.lastCalibrationMetadata=buildCalibrationMetadata({
    calibrationReasons:['WEEKLY_VOLUME_INCREASE_PROPOSED'],
    adjustedCalories:currPlan?.targets?.energy??null,
    previousCalories:currPlan?.targets?.energy??null,
    adjustedMacros:currPlan?.targets?{protein:currPlan.targets.protein,carbs:currPlan.targets.carbs,fat:currPlan.targets.fat}:null,
    injuries:s.onboarding?.serviceTrack==='nutrition_only'?[]:(s.onboarding?.workoutPrefs?.injuries||[]),
    seniorMode:Boolean(s.profile?.seniorMode),
    maternalStatus:s.profile?.maternalStatus||'none',
    dietType:s.preferences?.diet||'balanced',
    diseases:s.profile?.diseases||[],
    excludedGroups:s.preferences?.excludedGroups||[]
   });
  }
  else if(a.kind==='schedule'){
   if(a.fromDate<currDate||a.toDate<currDate)throw apiError('ADAPTATION_SCHEDULE_DATE_PASSED','Proposed reschedule date has already passed.',{status:400});
   s.scheduleOverrides||=[];
   s.scheduleOverrides=s.scheduleOverrides.filter(x=>!(x.dayIndex===a.dayIndex&&x.fromDate===a.fromDate));
   s.scheduleOverrides.push({dayIndex:a.dayIndex,fromDate:a.fromDate,toDate:a.toDate,planId:s.workoutPlan.id});
   syncNutritionPlanWithWorkoutSchedule(s,currDate,'Workout session rescheduled');
  }
  a.status='accepted';a.acceptedAt=isoNow();
 }else if(action==='pain_triage'){
  applyPainTriage(s,p,clockNow());
 }else if(action==='pain_t24h_followup'){
  applyPainT24hFollowup(s,p,clockNow());
 }else if(action==='delay_exercise_in_session'){
  applyDelayExerciseInSession(s,p,clockNow());
 }else if(action==='today_only_swap'){
  applyTodayOnlySwap(s,p,clockNow());
 }else if(action==='workout_equipment_prefs'){
  applyWorkoutEquipmentPrefs(s,p);
 }else if(action==='muscle_recovery_calibrate'){
  applyMuscleRecoveryCalibrate(s,p,clockNow());
 }else if(action==='pre_session_clinical_gate'){
  applyPreSessionClinicalGate(s,p);
 }else throw apiError('UNKNOWN_COMMAND_ACTION','Unsupported command action.',{status:400,params:{action}});
 return s;
}
export function evaluateEligibility(d={}){
 const parqRedFlag=parseOptionalParqRedFlag(d);
 const rawRegion=d.region??d.regionId??d.region_id??'egypt';
 const dobTz=d.timezone&&validTimeZone(String(d.timezone).trim())?String(d.timezone).trim():defaultTimezoneForRegion(rawRegion);
 const todayDate=localDate(clockNow(),dobTz);
 const rawBirthDate=d.birthDate!=null&&String(d.birthDate).trim()!==''?String(d.birthDate).trim():null;
 let ageNum=NaN;
 if(rawBirthDate){
  if(validDate(rawBirthDate)&&rawBirthDate<=todayDate)ageNum=computeAgeFromBirthDate(rawBirthDate,todayDate);
 }else if(d.age!=null&&d.age!==''){
  ageNum=Number(d.age);
 }
 const weightNum=Number(d.weight),heightNum=Number(d.height);
 const rawDiseases=d.diseases??d.conditions;
 const diseases=Array.isArray(rawDiseases)?rawDiseases.filter(x=>x&&x!=='none'):[];
 const injuries=Array.isArray(d.injuries)?canonicalInjuries(d.injuries):[];
 const gate=evaluateClinicalSafetyGate({
  age:ageNum,
  sex:d.sex,
  weight:weightNum,
  height:heightNum,
  goal:d.goal,
  serviceTrack:d.serviceTrack,
  diseases,
  injuries,
  maternalStatus:d.maternalStatus||'none',
  parqRedFlag,
  healthConfirmed:d.healthConfirmed===true,
  dietType:d.dietType||'balanced',
  excludedGroups:Array.isArray(d.excludedGroups)?d.excludedGroups:[]
 });
  const {reasons,notes,questions,unsupportedInjuries,maternal}=gate;
 const calculatedBmi=(Number.isFinite(weightNum)&&Number.isFinite(heightNum)&&heightNum>=120&&heightNum<=230)?weightNum/((heightNum/100)**2):null;
 const clinicalMatrix=resolveClinicalNutritionProfile({
  diseases,
  maternalStatus:maternal,
  age:Number.isInteger(ageNum)?ageNum:null,
  sex:d.sex||null,
  bmi:calculatedBmi,
  dietType:d.dietType||'balanced',
  ramadanActive:Boolean(d.ramadanMode?.enabled),
  clinicalFlags:d.clinicalFlags&&typeof d.clinicalFlags==='object'?d.clinicalFlags:{},
  labs:d.labs&&typeof d.labs==='object'?d.labs:{}
 });
 // Escalate high-acuity clinical matrix triggers not already covered by standard screening gates (keep existing pregnancy+T2D advisory non-blocking)
 const hardMatrixEscalation=clinicalMatrix.conflictEscalations.length>0||clinicalMatrix.triggeredHighAcuity.some(t=>t.selfGuidedPlanAllowed===false&&!(t.triggerId==='pregnancy_high_risk_comorbidity'&&diseases.includes('diabetes_t2')&&!diseases.includes('diabetes_t1')&&!diseases.includes('kidney')&&!diseases.includes('hyperthyroid')&&!d.clinicalFlags?.preeclampsia));
 if(hardMatrixEscalation&&!reasons.some(r=>['MULTI_CONDITION_CLINICAL_REVIEW','CLINICAL_OR_INJURY_REQUIRES_REVIEW','CLINICAL_REVIEW_REQUIRED'].includes(r.code))){
  reasons.push({code:'CLINICAL_REVIEW_REQUIRED',severity:'requires_review',message:'Declared clinical thresholds or overlapping therapeutic constraints require direct CuraFit Specialist Team review before plan generation.'});
 }
 if(d.serviceTrack!=='nutrition_only'&&injuries.length>0&&injuries.length<4&&!unsupportedInjuries.length){
  try{
   const safeDraft=normalizeWeekdayDraft({...d,injuries,diseases,age:Number.isInteger(ageNum)?ageNum:30,seniorMode:Number.isInteger(ageNum)&&ageNum>=70,maternalStatus:maternal});
   workoutPlan(safeDraft);
  }catch(err){
   if(err?.code==='WORKOUT_INFEASIBLE'){
    reasons.push({code:'MULTI_INJURY_REQUIRES_REVIEW',severity:'requires_review',message:'Current injury exclusions and equipment leave no safe exercises for at least one scheduled workout day; switch to nutrition_only or seek specialist review.'});
   }
  }
 }
 if(d.serviceTrack!=='workouts_only'&&!reasons.length&&gate.activeProteinPillars.length>0){
  try{
   const checkPrefs=buildNutritionPrefs(d,diseases,resolveRegionInput(d,'egypt'),resolveUnitSystemInput(d,'metric'));
   const avail=mealAvailabilityWithFallback(checkPrefs,library,{diseases,maternalStatus:maternal});
   if(Object.values(avail.choices||{}).some(n=>n===0)){
    reasons.push({code:'PLAN_CONSTRAINTS_UNMET',severity:'requires_review',message:'Current dietary exclusions leave zero eligible meals for at least one meal slot; relax exclusions or protein choices.'});
   }else if(Array.isArray(avail.warningCodes)){
    avail.warningCodes.forEach((code,idx)=>{
     if(code&&!notes.some(n=>n.code===code)){
      notes.push({code,severity:'info',message:avail.warnings?.[idx]||''});
     }
    });
   }
  }catch{}
 }
 const status=reasons.length?'requires_review':questions.length?'needs_input':'eligible';
 const eligibilityReasons=[...new Set(reasons.map(r=>r.message))];
 const eligibilityReasonCodes=[...new Set(reasons.map(r=>r.code))];
 const warningCodes=[...new Set(notes.map(n=>n.code))];
 return {
  status,
  reviewScope:'system_generated_screening_not_medical_diagnosis',
  reasons,
  eligibilityReasons,
  eligibilityReasonCodes,
  notes,
  warningCodes,
  questions,
  seniorMode:gate.seniorMode,
  computedAge:Number.isInteger(ageNum)?ageNum:null,
  activeProteinPillars:gate.activeProteinPillars,
  supportedAdaptations:{
   diseases:diseases.filter(x=>SUPPORTED_WELLNESS_CONDITIONS.has(x)),
   injuries:injuries.filter(x=>SUPPORTED_MILD_INJURIES.has(x)),
   maternalStatus:maternal
  },
  clinicalMatrix:{
   schemaVersion:clinicalMatrix.schemaVersion,
   activeConditions:clinicalMatrix.activeConditions,
   activeLifeStages:clinicalMatrix.activeLifeStages,
   mergedBounds:clinicalMatrix.mergedBounds,
   blockedDiets:clinicalMatrix.blockedDiets,
   cautionDiets:clinicalMatrix.cautionDiets,
   recommendedDiets:clinicalMatrix.recommendedDiets,
   mealFrequencyRule:clinicalMatrix.mealFrequencyRule,
   triggeredHighAcuity:clinicalMatrix.triggeredHighAcuity,
   conflictEscalations:clinicalMatrix.conflictEscalations,
   requiresSpecialistReview:clinicalMatrix.requiresSpecialistReview
  },
  permittedFunctions:status==='requires_review'?['browse_food_catalog','browse_exercise_catalog','export_clinical_summary']:['generate_plan','log_execution','adaptive_review'],
  clinicalSummary:status==='requires_review'?{generatedAt:isoNow(),...(rawBirthDate?{birthDate:rawBirthDate}:{}),age:Number.isFinite(ageNum)?ageNum:null,weightKg:Number.isFinite(weightNum)?weightNum:null,heightCm:Number.isFinite(heightNum)?heightNum:null,declaredDiseases:diseases,declaredInjuries:injuries,maternalStatus:maternal,parqRedFlag:parqRedFlag??null,note:'CuraFit Specialist Team screening summary suitable for sharing with a physician, registered dietitian, or physical therapist.'}:null
 };
}
function resolveEffectiveNutritionContextStart(s,end){
 const raw=s?.nutritionContextStartedOn||null;
 if(!raw||raw<=end)return raw;
 if(s?.nutritionAdjustment?.effectiveFrom===raw)return raw;
 const curPlan=activePlan(s);
 if(curPlan?.effective_from===raw&&curPlan.parent_id){
  const prevPlan=(s?.plans||[]).find(p=>p.id===curPlan.parent_id)||null;
  if(prevPlan){
   const prevGoal=prevPlan.targets?.goal||s?.history?.filter(h=>h.kind==='profile').at(-1)?.profile?.goal||null;
   const curGoal=curPlan.targets?.goal||s?.profile?.goal||null;
   const energyDelta=(prevPlan.targets?.energy!=null&&curPlan.targets?.energy!=null)
    ?Math.abs(Number(curPlan.targets.energy)-Number(prevPlan.targets.energy))
    :0;
   if((prevGoal&&curGoal&&prevGoal!==curGoal)||energyDelta>=100){
    return raw;
   }
  }
 }
 const journeyStart=s?.onboarding?.journeyStartedOn||null;
 if(journeyStart)return journeyStart<=end?journeyStart:end;
 return null;
}
export function progressSummary(s){
 const tz=userTz(s),end=userToday(s),start14=dateOffset(end,-13),mid7=dateOffset(end,-6);
 const contextStart=resolveEffectiveNutritionContextStart(s,end);
 const w14=[...new Map((s.weights||[]).filter(x=>x.date>=start14&&x.date<=end&&(!contextStart||x.date>=contextStart)).map(x=>[x.date,x])).values()];
 const prev7=w14.filter(x=>x.date<mid7),curr7=w14.filter(x=>x.date>=mid7);
 const avg=arr=>arr.length?Math.round(arr.reduce((sum,x)=>sum+x.kg,0)/arr.length*100)/100:null;
 const prevAvg=avg(prev7),currAvg=avg(curr7);
 const weeklyChangePct=prevAvg&&currAvg?Math.round((currAvg-prevAvg)/prevAvg*10000)/100:null;
 const flexSet=new Set(Array.isArray(s.flexDates)?s.flexDates:[]);
 const food14=(s.foodLogs||[]).filter(x=>x.complete&&x.energy>0&&x.date>=start14&&x.date<=end&&(!contextStart||x.date>=contextStart)&&!flexSet.has(x.date));
 const completeFood14=[...new Map(food14.map(x=>[x.date,x])).values()].length;
 const adherentCompleteFood14=[...new Map(food14.filter(x=>x.adherence>=80).map(x=>[x.date,x])).values()].length;
 const sessions14=(s.sessions||[]).filter(x=>x.date>=start14&&x.date<=end);
 const perfDrop=hasPerformanceDrop(s.workoutLogs||[],clockNow(),tz);
 const workoutInsights=workoutProgressionSummary(s.workoutPlan,s.workoutLogs||[],clockNow(),tz);
 const wTarget=dailyWaterTarget(s,end);
 const water14=(s.waterLogs||[]).filter(x=>x.date>=start14&&x.date<=end);
 const todayWater=(s.waterLogs||[]).find(x=>x.date===end);
 return {
  windowStart:start14,
  windowEnd:end,
  timezone:tz,
  reviewScope:'system_generated_guidance',
  weightTrend:{measurements14d:w14.length,previous7dCount:prev7.length,current7dCount:curr7.length,previous7dAvgKg:prevAvg,current7dAvgKg:currAvg,weeklyChangePct,note:'Adaptive nutrition evaluates 7-day rolling averages across two weeks rather than single daily scale fluctuations.'},
  foodCompleteness:{completeDays14d:completeFood14,adherentCompleteDays14d:adherentCompleteFood14,requiredDays14d:10,sufficientForCalorieReview:adherentCompleteFood14>=10&&prev7.length>=3&&curr7.length>=3,contextStartDate:contextStart,resetsTomorrow:Boolean(contextStart&&contextStart>end)},
  hydration:{todayCups:todayWater?.cups||0,targetCups:wTarget.targetCups,todayLiters:Math.round((todayWater?.cups||0)*0.25*100)/100,targetLiters:wTarget.liters,targetMl:wTarget.targetMl,isWorkoutDay:wTarget.isWorkoutDay,boostMl:wTarget.boostMl,boostReason:wTarget.boostReason,clinicianGuided:wTarget.clinicianGuided,guidanceCodes:wTarget.guidanceCodes,bonuses:wTarget.bonuses,loggedDays14d:water14.length,adherentDays14d:water14.filter(x=>x.cups>=Math.ceil((x.targetCups||wTarget.targetCups)*0.8)).length},
  hydrationSummary:{todayCups:todayWater?.cups||0,targetCups:wTarget.targetCups,todayLiters:Math.round((todayWater?.cups||0)*0.25*100)/100,targetLiters:wTarget.liters,targetMl:wTarget.targetMl,isWorkoutDay:wTarget.isWorkoutDay,boostMl:wTarget.boostMl,boostReason:wTarget.boostReason,clinicianGuided:wTarget.clinicianGuided,guidanceCodes:wTarget.guidanceCodes,bonuses:wTarget.bonuses,loggedDays14d:water14.length,adherentDays14d:water14.filter(x=>x.cups>=Math.ceil((x.targetCups||wTarget.targetCups)*0.8)).length},
  workoutSummary:{completed14d:sessions14.filter(x=>x.status==='completed').length,partial14d:sessions14.filter(x=>x.status==='partial').length,missed14d:sessions14.filter(x=>x.status==='missed').length,performanceDrop:perfDrop,insights:workoutInsights}
 };
}

/**
 * Authenticated live preview for Adaptive Plan Settings (BRI-74 / BRI-72):
 * Computes authoritative calorie/macro targets, deltas, hydration targets, clinical locks,
 * Explainable Adaptive UX explanations, preserveToday status, and proactive routineConflicts
 * without mutating account state.
 */
export function previewClinicalProfile(inputState,p={}){
 const s=normalize(structuredClone(inputState));
 if(!s.profile)throw apiError('PROFILE_REQUIRED','Complete onboarding profile generation before previewing plan settings.',{status:400});
 const tz=userTz(s),currDate=userToday(s);
 const liveCurr=effectiveProfileWithLiveAge(s.profile,currDate);
 const nextProfile={...liveCurr};
 const nextPrefs={...(s.preferences||{diet:'balanced',region:liveCurr.region||'egypt',budget:'medium',meals:4,excludedGroups:[],proteins:['legumes','eggs','dairy','chicken','fish','meat','nuts'],excludedKeys:[],excludedFoodIds:[]})};
 const nextWpPrefs={...(s.onboarding?.workoutPrefs||{})};
 let nextTrack=s.onboarding?.serviceTrack||'nutrition_and_workouts';
 const nextRamadan=p.ramadanMode&&typeof p.ramadanMode==='object'?{...(s.ramadanMode||{}),...p.ramadanMode}:s.ramadanMode;
 const calibrationEvents=[];
 const blockingConflicts=[];
 const pushBlock=(code,field,message)=>blockingConflicts.push({code,field,message});

 const prevDiseases=Array.isArray(s.profile?.diseases)?[...s.profile.diseases]:[];
 try{
  if(p.region!==undefined||p.regionId!==undefined||p.region_id!==undefined){
   const r=resolveRegionInput(p,nextPrefs.region||nextProfile.region||'egypt',{allowAny:false});
   nextProfile.region=r;nextProfile.region_id=r;nextPrefs.region=r;nextPrefs.region_id=r;
  }
  if(p.weightKg!==undefined&&p.weightKg!==null&&p.weightKg!==''){
   nextProfile.weight=number(p.weightKg,35,250,'weightKg');
  }else{
   nextProfile.weight=resolveEffectiveWeightKg(s);
  }
  if(p.externalTrainingDays!==undefined&&Array.isArray(p.externalTrainingDays)){
   const cleanExt=[...new Set(p.externalTrainingDays.map(v=>integer(v,0,6,'externalTrainingDays')))].sort((a,b)=>a-b);
   nextProfile.externalTrainingDays=cleanExt;
   if(nextTrack==='nutrition_only'){nextProfile.trainingDays=cleanExt.length;nextProfile.workoutDays=cleanExt;}
  }
  if(p.goal!==undefined&&['lose','maintain','gain','muscle_gain'].includes(p.goal))nextProfile.goal=p.goal;
  if(p.targetWeight!==undefined){
   nextProfile.targetWeight=(nextProfile.goal==='maintain'||p.targetWeight===null||p.targetWeight==='')?null:number(p.targetWeight,35,250,'targetWeight');
  }
  if(p.goalPace!==undefined)nextProfile.goalPace=String(p.goalPace);
  if(p.activity!==undefined)nextProfile.activity=String(p.activity);
  if(p.budget!==undefined)nextPrefs.budget=String(p.budget);
  if(p.mealsCount!==undefined)nextPrefs.meals=integer(p.mealsCount,2,5,'mealsCount');
  if(p.eatingStart!==undefined&&p.eatingStart!==null&&HHMM_RE.test(String(p.eatingStart).trim()))nextPrefs.eatingStart=String(p.eatingStart).trim();
  if(p.carbCycling!==undefined){nextProfile.carbCycling=Boolean(p.carbCycling);nextPrefs.carbCycling=nextProfile.carbCycling;}
  if(p.batchPrepMode!==undefined){nextProfile.batchPrepMode=Boolean(p.batchPrepMode);nextPrefs.batchPrepMode=nextProfile.batchPrepMode;}
  if(p.diseases!==undefined||p.conditions!==undefined){
   const dList=clean(p.diseases??p.conditions);
   assertNoConflictingConditions(dList);
   nextProfile.diseases=dList;
  }
  if(p.maternalStatus!==undefined){
   const ms=String(p.maternalStatus||'none');
   if(MATERNAL_STATUSES.has(ms)){
    nextProfile.maternalStatus=ms;
    if(isPregnantStatus(ms)&&nextProfile.goal==='lose'){
     nextProfile.goal='maintain';nextProfile.targetWeight=null;
     calibrationEvents.push({code:'MATERNAL_GOAL_AUTO_MAINTAIN',domain:'clinical',message:'Goal switched from lose to maintain for pregnancy safety.'});
    }
   }
  }
  if(p.serviceTrack!==undefined&&['nutrition_only','workouts_only','nutrition_and_workouts'].includes(p.serviceTrack)){
   nextTrack=p.serviceTrack;
   nextProfile.allowZeroExternalTraining=nextTrack==='nutrition_only';
  }
  if(p.dietType!==undefined||p.allergies!==undefined||p.excludedGroups!==undefined||p.ifPreset!==undefined||p.eatingStart!==undefined||p.diseases!==undefined||p.conditions!==undefined){
   const prevAuto=new Set(clinicalAutoExcludedForDiseases(prevDiseases));
   const existingUserExcluded=Array.isArray(nextPrefs.userExcludedGroups)
    ?nextPrefs.userExcludedGroups
    :(nextPrefs.excludedGroups||[]).filter(g=>!prevAuto.has(String(g).toLowerCase()));
   const nextUserExcludedInput=p.excludedGroups!==undefined
    ?p.excludedGroups
    :(p.allergies!==undefined?[]:existingUserExcluded);
   const nextAllergiesInput=p.allergies!==undefined
    ?p.allergies
    :(p.excludedGroups!==undefined?[]:(nextPrefs.allergies||[]));
   const rebuilt=buildNutritionPrefs({
    dietType:p.dietType??nextPrefs.diet,
    allergies:nextAllergiesInput,
    excludedGroups:nextUserExcludedInput,
    budget:nextPrefs.budget,
    mealsCount:nextPrefs.meals,
    carbCycling:nextPrefs.carbCycling,
    batchPrepMode:nextPrefs.batchPrepMode,
    eatingStart:nextPrefs.eatingStart,
    ifPreset:p.ifPreset??nextPrefs.ifPreset
   },nextProfile.diseases||[],nextPrefs.region||nextProfile.region||'egypt',nextProfile.unitSystem||'metric');
   Object.assign(nextPrefs,rebuilt);
   if(!rebuilt.userExcludedGroups?.length)delete nextPrefs.userExcludedGroups;
   if(!rebuilt.clinicalAutoExcludedGroups?.length)delete nextPrefs.clinicalAutoExcludedGroups;
   if(!rebuilt.allergies?.length)delete nextPrefs.allergies;
   nextProfile.allergies=rebuilt.allergies||[];
  }
 }catch(err){
  pushBlock(err?.code||'VALIDATION_ERROR',err?.fieldErrors?.[0]?.field||null,err?.message||'Invalid settings selection.');
 }

 const effectiveWeight=Number(nextProfile.weight||resolveEffectiveWeightKg(s));
 const liveBmi=nextProfile.height?effectiveWeight/((Number(nextProfile.height)/100)**2):24;
 if(liveBmi<18.5&&nextProfile.goal==='lose'){
  pushBlock('WEIGHT_LOSS_UNDERWEIGHT_UNSAFE','goal','Weight loss plans are not suitable when current BMI is below 18.5.');
 }
 if(nextProfile.targetWeight!=null){
  if(nextProfile.goal==='lose'&&nextProfile.targetWeight>=effectiveWeight){
   pushBlock('INVALID_TARGET_WEIGHT','targetWeight','Target weight for fat loss must be lower than your current weight.');
  }else if((nextProfile.goal==='gain'&&nextProfile.targetWeight<=effectiveWeight)||(nextProfile.goal==='muscle_gain'&&nextProfile.targetWeight<effectiveWeight)){
   pushBlock('INVALID_TARGET_WEIGHT','targetWeight','Target weight for weight gain must be greater than your current weight.');
  }
 }
 const gate=evaluateClinicalSafetyGate({
  age:nextProfile.age,sex:nextProfile.sex,weight:effectiveWeight,height:nextProfile.height,goal:nextProfile.goal,
  serviceTrack:nextTrack,diseases:nextProfile.diseases||[],injuries:canonicalInjuries(nextWpPrefs.injuries||[]),
  maternalStatus:nextProfile.maternalStatus||'none',parqRedFlag:nextWpPrefs.parqRedFlag??null,
  healthConfirmed:nextWpPrefs.healthConfirmed===true,dietType:nextPrefs.diet,excludedGroups:nextPrefs.excludedGroups||[]
 });
 for(const r of gate.reasons||[]){
  pushBlock(r.code||'CLINICAL_REVIEW_REQUIRED',r.field||null,r.message);
 }
 if(nextTrack!=='workouts_only'&&isDietUnsafeForProfile(nextPrefs.diet,nextProfile)){
  pushBlock('MEDICAL_DIET_CONFLICT','dietType','The selected diet pattern is contraindicated for your clinical profile.');
 }
 const activeProteinPillars=computeActiveProteinPillars(nextPrefs.diet,nextProfile.diseases||[],nextPrefs.excludedGroups||[]);
 if(nextTrack!=='workouts_only'&&activeProteinPillars.length===0){
  pushBlock('PLAN_CONSTRAINTS_UNMET','excludedGroups','At least one protein source must remain available to build a safe nutrition plan.');
 }
 if(nextProfile.goal==='muscle_gain'&&nextTrack!=='nutrition_only'&&Number(nextProfile.trainingDays||0)===0){
  pushBlock('MUSCLE_GAIN_REQUIRES_RESISTANCE_DAYS','goal','Muscle gain goal requires at least one weekly resistance training day.');
 }
 if(nextProfile.maternalStatus==='breastfeeding'&&nextProfile.goal==='lose'&&nextProfile.goalPace!=='slow'){
  nextProfile.goalPace='slow';
  calibrationEvents.push({code:'BREASTFEEDING_FAST_PACE_BLOCKED',domain:'maternal_safety',message:'Weight-loss pace is kept gentle (slow) during breastfeeding to safeguard energy and milk supply.'});
 }
 const hasGlyc=(nextProfile.diseases||[]).some(d=>['diabetes','diabetes_t1','diabetes_t2','insulin_resistance','pcos'].includes(d));
 const lowCarbOrKeto=['keto','low_carb'].includes(nextPrefs.diet);
 const noWorkoutDays=nextTrack==='nutrition_only'&&(!Array.isArray(nextProfile.externalTrainingDays)||nextProfile.externalTrainingDays.length===0);
 if((isPregnantStatus(nextProfile.maternalStatus)||hasGlyc||lowCarbOrKeto||noWorkoutDays)&&nextProfile.carbCycling){
  nextProfile.carbCycling=false;nextPrefs.carbCycling=false;
  calibrationEvents.push({code:'CARB_CYCLING_DISABLED_CLINICAL',domain:'nutrition',message:'Carb cycling is disabled for clinical, diet, or training-schedule alignment.'});
 }

 const previewState={...s,profile:nextProfile,preferences:nextPrefs,ramadanMode:nextRamadan,onboarding:{...(s.onboarding||{}),serviceTrack:nextTrack,workoutPrefs:nextWpPrefs}};
 const currentPlan=activePlan(s);
 const currentTargets=currentPlan?.targets?{energy:Math.round(Number(currentPlan.targets.energy||0)),protein:Math.round(Number(currentPlan.targets.protein||0)),carbs:Math.round(Number(currentPlan.targets.carbs||0)),fat:Math.round(Number(currentPlan.targets.fat||0))}:null;

 let computedTargets=null;
 try{
  const rawNeeds=estimateNeeds(profileWithRecentBodyFat(previewState,{...nextProfile,allowZeroExternalTraining:nextTrack==='nutrition_only'||Number(nextProfile.trainingDays||0)===0},currDate));
  const withDiet=applyDietMacroTargets(rawNeeds,nextPrefs.diet||'balanced',nextProfile);
  computedTargets={
   energy:Math.round(Number(withDiet.energy||0)),
   protein:Math.round(Number(withDiet.protein||0)),
   carbs:Math.round(Number(withDiet.carbs||0)),
   fat:Math.round(Number(withDiet.fat||0)),
   fiber:withDiet.fiber!=null?Math.round(Number(withDiet.fiber)):null,
   minEnergyFloor:withDiet.min_energy_floor??minSafeEnergyFloor(nextProfile),
   bmi:withDiet.bmi??Math.round(liveBmi*10)/10,
   forecast:withDiet.forecast||null,
   noteCodes:withDiet.noteCodes||[]
  };
 }catch(err){
  if(!blockingConflicts.length)pushBlock(err?.code||'TARGET_CALCULATION_ERROR',null,err?.message||'Unable to calculate targets for this combination.');
 }

 const delta=computedTargets&&currentTargets?{
  energy:computedTargets.energy-currentTargets.energy,
  protein:computedTargets.protein-currentTargets.protein,
  carbs:computedTargets.carbs-currentTargets.carbs,
  fat:computedTargets.fat-currentTargets.fat
 }:null;

 const waterTarget=dailyWaterTarget(previewState,currDate);
 const {restDayWaterTarget,workoutDayWaterTarget}=resolveRestAndWorkoutWaterTargets(previewState,currDate);
 const fixedDietDef=FIXED_DIET_MEALS[nextPrefs.diet]||null;
 const todayEntries=(s.foodEntries||[]).filter(e=>e.date===currDate);
 const preserveToday=todayEntries.length>0;
 const prevTodayMeals=currentPlan?.days?.find(d=>d.date===currDate)?.meals||[];
 const loggedMealIdSet=new Set(todayEntries.filter(e=>e.mealId).map(e=>String(e.mealId)));
 const loggedTodaySlotsCount=prevTodayMeals.filter(m=>loggedMealIdSet.has(String(m.id))).length;
 const expectedMealsCount=fixedDietDef?fixedDietDef.meals:nextPrefs.meals;
 const refreshedTodaySlotsCount=Math.max(0,expectedMealsCount-loggedTodaySlotsCount);
 const todayRefreshMode=!preserveToday?'full_today':(refreshedTodaySlotsCount>0?'unlogged_slots_today':'preserve_logged_today');
 const recentUpdatesCount=(s.history||[]).filter(h=>h.kind==='profile_clinical_update'&&h.at&&Date.parse(h.at)>=clockNow()-7*86400000).length;
 const routineCompatibility=nextTrack==='workouts_only'
  ?{hasRoutine:Boolean(s.routineMealProfile),enabled:false,compatible:true,conflicts:[],warningsCount:0}
  :evaluateRoutineCompatibility(s,{profile:nextProfile,preferences:nextPrefs,ramadanMode:nextRamadan,now:clockNow()});

 const decisionExplanations=[];
 const seenCodes=new Set();
 const addExp=(entry)=>{if(entry?.code&&!seenCodes.has(entry.code)){seenCodes.add(entry.code);decisionExplanations.push(entry);}};
 for(const b of blockingConflicts)addExp({code:b.code,domain:'clinical_safety',severity:'blocking',...(b.field?{recoveryField:b.field}:{}),message:b.message});
 for(const ev of calibrationEvents)addExp({code:ev.code,domain:ev.domain||'nutrition',severity:'guardrail',message:ev.message});
 if(fixedDietDef){
  addExp({code:'FIXED_DIET_MEAL_COUNT',domain:'nutrition',severity:'info',recoveryField:'dietType',message:`${nextPrefs.diet} uses ${fixedDietDef.meals} structured meals per day; switch to balanced for 2 to 5 meals flexibility.`});
 }
 if(waterTarget?.clinicianGuided){
  addExp({code:'HYDRATION_KIDNEY_CLINICIAN_LIMIT',domain:'hydration',severity:'guardrail',recoveryField:'diseases',message:'Daily hydration follows a conservative renal ceiling; confirm your exact fluid limit with your treating clinician.'});
 }

 return {
  canSave:blockingConflicts.length===0&&computedTargets!=null,
  serviceTrack:nextTrack,
  liveWeightKg:effectiveWeight,
  liveBmi:Math.round(liveBmi*10)/10,
  healthyWeightRangeKg:nextProfile.height?{
   min:Math.round(18.5*((Number(nextProfile.height)/100)**2)*10)/10,
   max:Math.round(24.9*((Number(nextProfile.height)/100)**2)*10)/10
  }:null,
  resolvedDiet:nextPrefs.diet,
  resolvedMealsCount:fixedDietDef?fixedDietDef.meals:nextPrefs.meals,
  fixedMealsCount:fixedDietDef?fixedDietDef.meals:null,
  resolvedGoal:nextProfile.goal,
  resolvedGoalPace:nextProfile.goalPace,
  activeProteinPillars,
  preserveToday,
  todayRefreshMode,
  loggedTodaySlotsCount,
  refreshedTodaySlotsCount,
  effectiveFrom:todayRefreshMode==='preserve_logged_today'?dateOffset(currDate,1):currDate,
  targets:computedTargets,
  currentTargets,
  delta,
  waterTarget,
  restDayWaterTarget,
  workoutDayWaterTarget,
  decisionExplanations,
  calibrationEvents,
  blockingConflicts,
  routineCompatibility,
  planHoppingNotice:recentUpdatesCount>=2?{
   code:'PLAN_HOPPING_ADVISORY',
   recentUpdates7d:recentUpdatesCount,
   message:'You updated your plan settings multiple times this week; holding a steady plan for 10 to 14 days gives your CuraFit Specialist Team cleaner progress signals.'
  }:null
 };
}

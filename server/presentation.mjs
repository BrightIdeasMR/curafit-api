import {clockNow,isoNow} from './clock.mjs';
import {assertDietDay} from '../diet-patterns.mjs';
import {nutritionQualityIssues} from '../planner-core.mjs';
import { progressSummary } from './account-state.mjs';
import { dailyWaterTarget } from './hydration-targets.mjs';
import {resolveVoiceCoachingState} from './coaching-settings.mjs';
import {workoutSafetyIssues,scheduledSessions} from './workouts.mjs';
import {summarizeActiveRecoveryForBootstrap} from './workout-sessions-composer.mjs';
import {accountRecovery} from './recovery.mjs';
import {deriveSyncDeltas} from './store.mjs';
import {dayTotals} from './food.mjs';
import {computeEffectiveHydrationForDate} from './hydration-credit.mjs';
import {getFastingState} from './nutrition-tools.mjs';
import {todayCardioSummary,bootstrapCycleSummary} from './wellness-tools.mjs';
import {computeStreakAndEngagement} from './progress-analytics.mjs';
import {coachingInbox} from '../coaching-journey.mjs';
import {FREE_FEATURES} from './subscriptions.mjs';
import {CLINICAL_CONSTANTS} from '../clinical-constants.mjs';
import {resolvePublicCdnUrl} from './catalog-cdn.mjs';
import {localDate,dateOffset,needsHealthConfirmation,hasActiveParqRedFlag,needsScheduleConfirmation,isPregnantStatus,effectiveProfileWithLiveAge,resolveLogicalEatingDate} from '../coaching-shared.mjs';

function normalizeOverrideMedia(override,env=null){
 if(!override||!Array.isArray(override.exercises))return override;
 return {
  ...override,
  exercises:override.exercises.map(ex=>({
   ...ex,
   ...(ex?.mediaUrl?{mediaUrl:resolvePublicCdnUrl(ex.mediaUrl,env)}:{}),
   ...(ex?.thumbnailUrl?{thumbnailUrl:resolvePublicCdnUrl(ex.thumbnailUrl,env)}:{})
  }))
 };
}

function buildEligibilityStatusBlock(needsHealth,parqBlocked,needsSchedule){
 const reasons=[];
 const reasonCodes=[];
 const decisionExplanations=[];
 if(parqBlocked){
  const msg='Physician clearance is required before workout planning after a positive PAR-Q screening response.';
  reasonCodes.push('PARQ_CLEARANCE_REQUIRED');
  reasons.push(msg);
  decisionExplanations.push({code:'PARQ_CLEARANCE_REQUIRED',domain:'clinical_safety',severity:'blocking',recoveryField:'parqRedFlag',message:msg});
 }
 if(needsHealth){
  const msg='Confirm health readiness clearance before starting workouts.';
  reasonCodes.push('HEALTH_CONFIRMATION_REQUIRED');
  reasons.push(msg);
  decisionExplanations.push({code:'HEALTH_CONFIRMATION_REQUIRED',domain:'clinical_safety',severity:'action_required',recoveryField:'healthConfirmed',message:msg});
 }
 if(needsSchedule){
  const msg='Confirm your weekly workout days before CuraFit Specialist Team reviews run.';
  reasonCodes.push('SCHEDULE_CONFIRMATION_REQUIRED');
  reasons.push(msg);
  decisionExplanations.push({code:'SCHEDULE_CONFIRMATION_REQUIRED',domain:'schedule',severity:'action_required',recoveryField:'selectedWorkoutDays',message:msg});
 }
 return {
  needsHealthConfirmation:needsHealth,
  parqClearanceRequired:parqBlocked,
  needsScheduleConfirmation:needsSchedule,
  status:parqBlocked?'requires_review':needsHealth?'needs_health_confirmation':needsSchedule?'needs_schedule_confirmation':'eligible',
  eligibilityReasons:reasons,
  eligibilityReasonCodes:reasonCodes,
  decisionExplanations
 };
}

export const present=(s,extras={})=>{
 const tz=s.profile?.timezone||'Africa/Cairo';
 const currDate=localDate(clockNow(),tz);
 const liveProfile=effectiveProfileWithLiveAge(s.profile,currDate);
 const resolvedUnitSystem=liveProfile?.unitSystem||liveProfile?.unit_system||'metric';
 const resolvedRegion=s.preferences?.region||liveProfile?.region||liveProfile?.region_id||'egypt';
 const hydratedProfile=liveProfile?{...liveProfile,unitSystem:resolvedUnitSystem,unit_system:resolvedUnitSystem,region:resolvedRegion,region_id:resolvedRegion}:null;
 const hydratedPrefs=s.preferences?{...s.preferences,region:resolvedRegion,region_id:resolvedRegion,unitSystem:resolvedUnitSystem,unit_system:resolvedUnitSystem}:null;
 const liveState=liveProfile===s.profile?s:{...s,profile:liveProfile};
 const plan=s.plans.find(p=>p.id===s.active_plan_id),ready=accountRecovery(s,clockNow(),tz),needsHealth=needsHealthConfirmation(s),parqBlocked=hasActiveParqRedFlag(s),needsSchedule=needsScheduleConfirmation(s);
 const safety=workoutSafetyIssues(liveState),dietIssues=[];
 if(plan)for(const day of plan.days){try{assertDietDay(day.meals.map(m=>m.snapshot),s.preferences.diet,day.targets||plan.targets,liveProfile);}catch(e){dietIssues.push({date:day.date,message:e.message});}}
 const nutritionSafetyIssues=[];
 if(plan&&liveProfile?.seniorMode===true&&plan.targets&&plan.targets.senior_mode!==true){
  nutritionSafetyIssues.push({code:'SENIOR_MODE_PLAN_REFRESH_REQUIRED',message:'Profile reached senior safety mode (70+); refresh your nutrition plan to apply senior protein and deficit safeguards.'});
 }
 if(safety.length){ready.progressionAllowed=false;if(ready.status!=='stop'){ready.status='hold';ready.reasonCode='WORKOUT_SAFETY_EXCLUSION_HOLD';ready.reasons=['Your current workout plan contains movements excluded for your declared injuries; swap them or regenerate your plan before progressing.'];}}
 const calibrationMetadata=s.lastReview?.calibrationMetadata||plan?.calibrationMetadata||s.lastCalibrationMetadata||null;
 const specialistHighlights=plan?.specialistHighlights||s.lastSpecialistHighlights||[];
 return {
  ...s,
  ...(hydratedProfile?{profile:hydratedProfile}:{}),
  ...(hydratedPrefs?{preferences:hydratedPrefs}:{}),
  workoutSafetyIssues:safety,
  nutritionSafetyIssues,
  dietVerificationIssues:dietIssues,
  serverNow:isoNow(),
  serverDate:currDate,
  logicalEatingDate:resolveLogicalEatingDate(s,clockNow(),tz),
  timezone:tz,
  eligibility:buildEligibilityStatusBlock(needsHealth,parqBlocked,needsSchedule),
  ...(calibrationMetadata?{calibrationMetadata}:{}),
  ...(Array.isArray(s.lastCalibrationEvents)&&s.lastCalibrationEvents.length?{calibrationEvents:s.lastCalibrationEvents}:{}),
  ...(s.lastPropagationSummary?{propagationSummary:s.lastPropagationSummary}:{}),
  specialistHighlights,
  planQuality:plan?.days.flatMap(d=>nutritionQualityIssues(d.summary,d.targets||plan.targets).map(message=>({date:d.date,message})))||[],
  scheduledSessions:scheduledSessions(s,currDate),
  progressSummary:progressSummary(s),
  voiceCoaching:resolveVoiceCoachingState(s),
  ...(extras.entitlements?{entitlements:extras.entitlements}:{}),
  recovery:{...ready,progressionAllowed:ready.progressionAllowed&&!parqBlocked&&!needsHealth&&!needsSchedule}
 };
};

function selectPrimaryTodayActivity(logs, currDate) {
 const todayLogs = (logs || []).filter(a => a.date === currDate);
 if (!todayLogs.length) return null;
 const wearables = todayLogs.filter(a => a.source && a.source !== 'manual');
 const manuals = todayLogs.filter(a => !a.source || a.source === 'manual');
 const latestWearable = wearables.at(-1) || null;
 const latestManual = manuals.at(-1) || null;
 let primary;
 if (!latestWearable) primary = latestManual;
 else if (!latestManual) primary = latestWearable;
 else {
  const wAt = Date.parse(latestWearable.at || '') || 0;
  const mAt = Date.parse(latestManual.at || '') || 0;
  primary = (mAt > wAt && Number(latestManual.steps || 0) > Number(latestWearable.steps || 0)) ? latestManual : latestWearable;
 }
 const fallbackSteps = [...todayLogs].reverse().find(a => a.steps != null)?.steps ?? null;
 const fallbackEnergy = [...todayLogs].reverse().find(a => a.activeEnergyKcal != null)?.activeEnergyKcal ?? null;
 return {
  ...primary,
  steps: primary.steps ?? fallbackSteps,
  activeEnergyKcal: primary.activeEnergyKcal ?? fallbackEnergy
 };
}

export const presentBootstrap=(s,extras={})=>{
 const tz=s.profile?.timezone||'Africa/Cairo';
 const currDate=localDate(clockNow(),tz);
 const plan=s.plans.find(p=>p.id===s.active_plan_id);
 const planDay=plan?.days?.find(d=>d.date===currDate);
 const dayTargets=planDay?.targets||plan?.targets||null;
 const ready=accountRecovery(s,clockNow(),tz);
 const needsHealth=needsHealthConfirmation(s),parqBlocked=hasActiveParqRedFlag(s),needsSchedule=needsScheduleConfirmation(s);
 const liveProfile=effectiveProfileWithLiveAge(s.profile,currDate);
 const liveState=liveProfile===s.profile?s:{...s,profile:liveProfile};
 const safety=workoutSafetyIssues(liveState);
 const todayDiary=dayTotals(s,currDate);
 const wTarget=dailyWaterTarget(s,currDate);
 const todayWater=(s.waterLogs||[]).find(w=>w.date===currDate);
 const todayHydration=computeEffectiveHydrationForDate(s,currDate,wTarget);
 const latestWeight=(s.weights||[]).slice().sort((a,b)=>a.date.localeCompare(b.date)).at(-1)||null;
 const todayActivity=selectPrimaryTodayActivity(s.activityLogs,currDate);
 const upcoming7=scheduledSessions(s,currDate,7);
 const todaySched=upcoming7.find(x=>x.date===currDate)||null;
 const todaySess=(s.sessions||[]).find(x=>x.date===currDate)||null;
 const {streakSummary,engagementState}=computeStreakAndEngagement(s,clockNow());
 const inbox=coachingInbox(s,clockNow(),{pushConfigured:Boolean(extras.pushConfigured)});
 const unreadCoachingInboxCount=inbox.items.filter(c=>c.readStatus!=='ACKNOWLEDGED').length;
 const resolvedUnitSystem=liveProfile?.unitSystem||liveProfile?.unit_system||'metric';
 const resolvedRegion=s.preferences?.region||liveProfile?.region||liveProfile?.region_id||'egypt';
 const hydratedProfile=(()=>{
  if(!liveProfile)return null;
  const {bmiWarningOverride,allowZeroExternalTraining,ketoAcknowledged,fastingAcknowledged,recomposition,...rest}=liveProfile;
  return {
   ...rest,
   ...(bmiWarningOverride?{bmiWarningOverride:true}:{}),
   ...(allowZeroExternalTraining?{allowZeroExternalTraining:true}:{}),
   ...(ketoAcknowledged?{ketoAcknowledged:true}:{}),
   ...(fastingAcknowledged?{fastingAcknowledged:true}:{}),
   ...(recomposition?{recomposition:true}:{}),
   serviceTrack:s.onboarding?.serviceTrack||null,
   unitSystem:resolvedUnitSystem,
   unit_system:resolvedUnitSystem,
   region:resolvedRegion,
   region_id:resolvedRegion,
   ...(extras.signedAvatarUrl!==undefined?{avatarUrl:extras.signedAvatarUrl}:{})
  };
 })();
 const fastingState=getFastingState(s,clockNow(),extras.globalRamadanSeason||null);
 const {ramadanMode:fastingRamadanMode,ramadanConfig:_compactRamadanConfig,seasonalContext:rawSeasonalContext,voluntaryFastActiveToday:rawVolActive,...compactFastingBase}=fastingState;
 const compactFastingState={...compactFastingBase,...(rawVolActive?{voluntaryFastActiveToday:true}:{})};
 const fastingSeasonalContext=rawSeasonalContext?(()=>{const {ramadanSeasonActive,ramadanPromptAvailable,...rest}=rawSeasonalContext;return {...rest,...(ramadanSeasonActive?{ramadanSeasonActive:true}:{}),...(ramadanPromptAvailable?{ramadanPromptAvailable:true}:{})};})():null;
 const cycleState=bootstrapCycleSummary(s,clockNow());
 const dashboardDensity=s.preferences?.dashboardDensity||s.profile?.dashboardDensity||'simple';
 const effectiveTargetKcal=fastingState.seasonalContext?.maintenanceTargetKcal??todayDiary.planEnergy;
 const overBudgetByKcal=effectiveTargetKcal!=null?Math.max(0,Math.round(Number(todayDiary.totals.energy||0)-Number(effectiveTargetKcal))):0;
 const flexDatesSet=new Set(Array.isArray(s.flexDates)?s.flexDates:[]);
 const postFeastRecoveryAvailable=Boolean(effectiveTargetKcal!=null&&overBudgetByKcal>=400&&!flexDatesSet.has(currDate));
 const eidFlexActive=fastingState.seasonalContext?.mode==='eid_flex';
 const hydrationBoostMl=wTarget.boostMl;
 const hydrationBoostReason=wTarget.boostReason;
 const weeklyHydrationTargets={};
 for(let offset=-6;offset<=0;offset++){
  const d=dateOffset(currDate,offset);
  const dt=d===currDate?wTarget:dailyWaterTarget(s,d);
  weeklyHydrationTargets[d]={
   targetCups:dt.targetCups,
   targetLiters:dt.liters,
   targetMl:dt.targetMl,
   ...(dt.boostMl?{boostMl:dt.boostMl,boostReason:dt.boostReason}:{})
  };
 }
 const mat=s.profile?.maternalStatus||'none';
 const maternalContext=mat!=='none'?{
  status:mat,
  themeToken:'maternal_warm',
  extraKcal:mat==='pregnant_t2'||mat==='pregnant'?CLINICAL_CONSTANTS.PREGNANCY_T2_EXTRA_KCAL:mat==='pregnant_t3'?CLINICAL_CONSTANTS.PREGNANCY_T3_EXTRA_KCAL:mat==='breastfeeding'?CLINICAL_CONSTANTS.BREASTFEEDING_EXTRA_KCAL:0,
  safetyMode:true
 }:null;
 const nutritionSafetyIssues=[];
 if(plan&&liveProfile?.seniorMode===true&&plan.targets&&plan.targets.senior_mode!==true){
  nutritionSafetyIssues.push({code:'SENIOR_MODE_PLAN_REFRESH_REQUIRED',message:'Profile reached senior safety mode (70+); refresh your nutrition plan to apply senior protein and deficit safeguards.'});
 }
 const planEndDate=plan?.days?.at(-1)?.date||null;
 const planIsExpired=Boolean(planEndDate&&planEndDate<currDate);
 const planWindowStatus=!plan?null:(planIsExpired?'expired':(planEndDate<=dateOffset(currDate,1)?'ending_soon':'active'));
 const weekStartDate=dateOffset(currDate,-new Date(`${currDate}T12:00:00Z`).getUTCDay());
 const completedThisWeek=(s.sessions||[]).filter(x=>x.status==='completed'&&x.date>=weekStartDate&&x.date<=currDate).length+(s.openWorkoutSessions||[]).filter(x=>x.date>=weekStartDate&&x.date<=currDate).length;
 const activeSetFactor=(s.sessionAdjustment&&Date.parse(s.sessionAdjustment.expiresAt)>clockNow()&&(!s.sessionAdjustment.planId||s.sessionAdjustment.planId===s.workoutPlan?.id))?s.sessionAdjustment.setFactor:1;
 const pendingMaint=(s.adaptations||[]).find(a=>a.status==='pending'&&a.kind==='maintenance')||null;
 const goalReachedSummary=pendingMaint?{pendingAdaptationId:pendingMaint.id,reasonCode:pendingMaint.reasonCode,averageWeight:pendingMaint.averageWeight??null,expiresAt:pendingMaint.expiresAt||null}:null;
 const logicalEatingDate=resolveLogicalEatingDate(s,clockNow(),tz);
 const calibrationMetadata=s.lastReview?.calibrationMetadata||plan?.calibrationMetadata||s.lastCalibrationMetadata||null;
 const specialistHighlights=plan?.specialistHighlights||s.lastSpecialistHighlights||[];
 const batchPrepMode=Boolean(s.preferences?.batchPrepMode||s.profile?.batchPrepMode);
 const discreetMode=Boolean(s.cycleSettings?.discreetMode);
 const proImpact={
  streakDays:streakSummary.currentDays??0,
  foodDaysLogged:(s.foodLogs||[]).filter(f=>f.complete||Number(f.energy||0)>0).length,
  workoutsCompleted:(s.sessions||[]).filter(x=>x.status==='completed').length,
  weightsLogged:(s.weights||[]).length,
  plansGenerated:(s.plans||[]).length,
  adaptationsAccepted:(s.adaptations||[]).filter(a=>a.status==='accepted').length
 };
 const activeRecoverySummary=summarizeActiveRecoveryForBootstrap(s,clockNow());
 return {
  schemaVersion:s.schemaVersion||3,
  revision:s.revision,
  serverNow:isoNow(),
  serverDate:currDate,
  logicalEatingDate,
  timezone:tz,
  onboardingCompleted:Boolean(s.profile),
  daysSinceStart:engagementState.daysSinceStart??0,
  batchPrepMode,
  discreetMode,
  proImpact,
  serviceTrack:s.onboarding?.serviceTrack||null,
  onboarding:s.onboarding?{
   serviceTrack:s.onboarding.serviceTrack,
   journeyStartedOn:s.onboarding.journeyStartedOn||null,
   workoutUiMode:s.profile?.workoutUiMode||'simple',
   workoutPrefs:s.onboarding.workoutPrefs?Object.fromEntries(
    Object.entries(s.onboarding.workoutPrefs).filter(([k,v])=>!['name','age','weight','height','sex','goal','goalPace','targetWeight','dailyActivity','dietType','region','budget','mealsCount','serviceTrack','diseases','excludedGroups'].includes(k)&&!(k==='externalTrainingDays'&&Array.isArray(v)&&v.length===0))
   ):null
  }:null,
  profile:hydratedProfile,
  preferences:s.preferences?(()=>{
   const {excludedKeys,excludedFoodIds,...prefRest}=s.preferences;
   return {
    ...prefRest,
    ...(Array.isArray(excludedKeys)&&excludedKeys.length?{excludedKeys}:{}),
    ...(Array.isArray(excludedFoodIds)&&excludedFoodIds.length?{excludedFoodIds}:{}),
    dashboardDensity,
    region:resolvedRegion,
    region_id:resolvedRegion,
    unitSystem:resolvedUnitSystem,
    unit_system:resolvedUnitSystem
   };
  })():null,
  ...(s.routineMealProfile?{routineMealProfile:s.routineMealProfile}:{}),
  consents:extras.consents||[],
  cycleState,
  ...(s.coachingPause?{coachingPause:s.coachingPause}:{}),
  ...(s.todayWorkoutOverrides?.[currDate]?{todayWorkoutOverride:normalizeOverrideMedia(s.todayWorkoutOverrides[currDate],extras.env)}:{}),
  ...(s.todaySessionReorders?.[currDate]?{todaySessionReorder:s.todaySessionReorders[currDate]}:{}),
  ...(s.workoutEquipmentPrefs?{workoutEquipmentPrefs:s.workoutEquipmentPrefs}:{}),
  ...(s.exerciseEquipmentPrefs&&Object.keys(s.exerciseEquipmentPrefs).length?{exerciseEquipmentPrefs:s.exerciseEquipmentPrefs}:{}),
  ...(()=>{
   const nowMs=clockNow();
   const activeShields=Object.fromEntries(Object.entries(s.jointShields||{}).filter(([,v])=>v?.expiresAt&&Date.parse(v.expiresAt)>nowMs));
   return Object.keys(activeShields).length?{jointShields:activeShields}:{};
  })(),
  ...(()=>{
   const pendingFups=Object.fromEntries(Object.entries(s.pendingPainFollowups||{}).filter(([,v])=>v?.status==='pending'));
   return Object.keys(pendingFups).length?{pendingPainFollowups:pendingFups}:{};
  })(),
  newlyUnlockedBadges:extras.newlyUnlockedBadges||[],
  eligibility:buildEligibilityStatusBlock(needsHealth,parqBlocked,needsSchedule),
  ...(calibrationMetadata?{calibrationMetadata}:{}),
  ...(Array.isArray(s.lastCalibrationEvents)&&s.lastCalibrationEvents.length?{calibrationEvents:s.lastCalibrationEvents}:{}),
  ...(s.lastPropagationSummary?{propagationSummary:s.lastPropagationSummary}:{}),
  ...(goalReachedSummary?{goalReachedSummary}:{}),
  specialistHighlights,
  activeNutritionPlanRef:plan?{
   id:plan.id,
   start_date:plan.start_date,
   end_date:plan.days.at(-1)?.date,
   effective_from:plan.effective_from,
   isExpired:planIsExpired,
   planWindowStatus,
   targets:plan.targets?{
    energy:plan.targets.energy,
    protein:plan.targets.protein,
    carbs:plan.targets.carbs,
    fat:plan.targets.fat,
    ...(plan.targets.fiber!=null?{fiber:plan.targets.fiber}:{}),
    ree:plan.targets.ree,
    tdee:plan.targets.tdee,
    bmi:plan.targets.bmi,
    min_energy_floor:plan.targets.min_energy_floor,
    energy_change:plan.targets.energy_change,
    goal_pace:plan.targets.goal_pace,
    ...(plan.targets.senior_mode?{senior_mode:true}:{}),
    noteCodes:plan.targets.noteCodes||[],
    ...(plan.targets.forecast?{forecast:plan.targets.forecast}:{})
   }:null
  }:null,
  activeWorkoutPlanRef:s.workoutPlan?{id:s.workoutPlan.id,version:s.workoutPlan.version,split:s.workoutPlan.split,daysCount:s.workoutPlan.days.length,completedThisWeek,weeklySets:s.workoutPlan.weeklySets}:null,
  scheduledSessions:upcoming7,
  todaySummary:{
   date:currDate,
   nutrition:{
    energy:todayDiary.totals.energy,
    protein:todayDiary.totals.protein,
    carbs:todayDiary.totals.carbs,
    fat:todayDiary.totals.fat,
    fiber:todayDiary.totals.fiber,
    knownTotals:todayDiary.knownTotals,
    ...(todayDiary.incompleteMetrics.length?{incompleteMetrics:todayDiary.incompleteMetrics}:{}),
    targetEnergy:fastingState.seasonalContext?.maintenanceTargetKcal??todayDiary.planEnergy,
    basePlanEnergy:todayDiary.planEnergy,
    ...(planIsExpired&&todayDiary.planEnergy!=null?{targetsFromExpiredPlan:true}:{}),
    targetProtein:dayTargets?.protein??null,
    targetCarbs:dayTargets?.carbs??null,
    targetFat:dayTargets?.fat??null,
    targetFiber:dayTargets?.fiber??(todayDiary.planEnergy?Math.max(25,Math.min(45,Math.round((todayDiary.planEnergy/1000)*14))):null),
    complete:todayDiary.complete,
    entriesCount:todayDiary.entries.length,
    ...(overBudgetByKcal>0?{overBudgetByKcal}:{}),
    ...(postFeastRecoveryAvailable?{postFeastRecoveryAvailable:true}:{}),
    ...(s.lastDiningRebalance?.date===currDate?{lastDiningRebalance:s.lastDiningRebalance}:{})
   },
   eidFlexActive,
   hydration:{cups:todayWater?.cups||0,liters:todayWater?.liters||0,...(todayHydration.beverageCount>0||todayHydration.beverageCreditMl>0?{pureWaterMl:todayHydration.pureWaterMl,pureWaterCups:todayHydration.pureWaterCups,beverageCreditMl:todayHydration.beverageCreditMl,totalFluidMl:todayHydration.totalFluidMl,effectiveHydrationMl:todayHydration.effectiveHydrationMl,effectiveLiters:todayHydration.effectiveLiters,effectiveCups:todayHydration.effectiveCups,beverageCapApplied:todayHydration.beverageCapApplied,beverageCount:todayHydration.beverageCount}:{}),targetCups:wTarget.targetCups,targetLiters:wTarget.liters,targetMl:wTarget.targetMl,...(hydrationBoostMl?{boostMl:hydrationBoostMl,boostReason:hydrationBoostReason}:{}),clinicianGuided:wTarget.clinicianGuided,guidanceCodes:wTarget.guidanceCodes,region:resolvedRegion,bonuses:wTarget.bonuses,weeklyTargets:weeklyHydrationTargets},
   activity:todayActivity?{steps:todayActivity.steps,activeEnergyKcal:todayActivity.activeEnergyKcal,source:todayActivity.source,updatedAt:todayActivity.at||null}:null,
   cardio:todayCardioSummary(s,currDate),
   latestWeight,
   fastingState:compactFastingState,
   ramadanMode:fastingRamadanMode,
   ...(fastingSeasonalContext?{seasonalContext:fastingSeasonalContext}:{}),
   cycleState,
   ...(maternalContext?{maternalContext}:{}),
   recovery:{status:safety.length?(ready.status==='stop'?'stop':'hold'):ready.status,reasonCode:safety.length&&ready.status!=='stop'?'WORKOUT_SAFETY_EXCLUSION_HOLD':ready.reasonCode,progressionAllowed:ready.progressionAllowed&&!parqBlocked&&!needsHealth&&!needsSchedule&&!safety.length},
   scheduledWorkout:todaySched?{...todaySched,status:todaySess?.status||'scheduled',setFactor:activeSetFactor}:null,
   ...(activeRecoverySummary.recommendedToday||activeRecoverySummary.blocked?{activeRecovery:activeRecoverySummary}:{})
  },
  streakSummary,
  engagementState,
  weeklyCheckinDue:Boolean(engagementState.weeklyCheckinDue),
  unreadCoachingInboxCount,
  pendingAdaptations:(s.adaptations||[]).filter(a=>a.status==='pending'),
  workoutSafetyIssues:safety,
  ...(nutritionSafetyIssues.length?{nutritionSafetyIssues}:{}),
  entitlements:extras.entitlements||s.entitlements||{tier:'free',status:'none',features:[...FREE_FEATURES]},
  notificationPreferences:s.notificationPreferences,
  voiceCoaching:(()=>{const vc=resolveVoiceCoachingState(s);return {enabled:vc.enabled,dialect:vc.dialect,resolvedDialect:vc.resolvedDialect};})()
 };
};

export const presentReceipt=(s,action,payload={},replayed=false,extras={})=>{
 const tz=s.profile?.timezone||'Africa/Cairo';
 const currDate=localDate(clockNow(),tz);
 const logicalEatingDate=resolveLogicalEatingDate(s,clockNow(),tz);
 const deltas=s._lastReceipt?.affected||deriveSyncDeltas(s,action,payload,isoNow());
 const calibrationMetadata=['generate','review','renew_plan','comeback_restart','adaptation','profile_clinical_update','commit_custom_meal_plan'].includes(action)
  ?(s.lastReview?.calibrationMetadata||s.lastCalibrationMetadata||null)
  :null;
 const specialistHighlights=['generate','renew_plan','comeback_restart','profile_clinical_update','commit_custom_meal_plan'].includes(action)
  ?((s.plans||[]).find(p=>p.id===s.active_plan_id)?.specialistHighlights||s.lastSpecialistHighlights||[])
  :null;
 return {
  revision:s.revision,
  serverNow:isoNow(),
  serverDate:currDate,
  logicalEatingDate,
  timezone:tz,
  commandReceipt:{
   revision:s.revision,
   action,
   replayed,
   at:s._lastReceipt?.at||isoNow()
  },
  ...(calibrationMetadata?{calibrationMetadata}:{}),
  ...(Array.isArray(s._lastCalibrationEvents)&&s._lastCalibrationEvents.length?{calibrationEvents:s._lastCalibrationEvents}:(action==='profile_clinical_update'&&Array.isArray(s.lastCalibrationEvents)?{calibrationEvents:s.lastCalibrationEvents}:{})),
  ...(s._lastPropagationSummary?{propagationSummary:s._lastPropagationSummary}:(action==='profile_clinical_update'&&s.lastPropagationSummary?{propagationSummary:s.lastPropagationSummary}:{})),
  ...(s._lastPainResponse?{painResponse:s._lastPainResponse}:{}),
  ...(s._lastPainTriage?{painTriage:s._lastPainTriage}:{}),
  ...(s._lastWorkoutAutoReg?{workoutAutoReg:s._lastWorkoutAutoReg}:{}),
  ...(s._lastClinicalGate?{clinicalGate:s._lastClinicalGate}:{}),
  ...(s._lastComebackProtocol?{comebackProtocol:s._lastComebackProtocol}:{}),
  ...(specialistHighlights?{specialistHighlights}:{}),
  newlyUnlockedBadges:extras.newlyUnlockedBadges||[],
  affected:deltas
 };
};

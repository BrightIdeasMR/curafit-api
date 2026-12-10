import {resolveEntitlements,requireProOrConsumeQuota,checkProOrQuotaAvailable} from '../subscriptions.mjs';
import {command,review} from '../coaching.mjs';
import {muscleRegions,workoutSafetyIssues} from '../workouts.mjs';
import {signAvatarUrlIfNeeded} from '../media.mjs';
import {computeStreakAndEngagement} from '../progress-analytics.mjs';
import {reconcileCoaching} from '../../coaching-journey.mjs';
import {clockNow,isoNow} from '../clock.mjs';
import {loadAccount,loadAccountRevision,saveAccount} from '../store.mjs';
import {apiError} from '../../coaching-error.mjs';
import {formatSuccessBody,formatErrorBody,createApiError} from '../logger.mjs';
import {requestJson} from '../http.mjs';

export const hasPushConfigured=env=>Boolean(env?.FCM_SERVICE_ACCOUNT_JSON||(env?.APNS_KEY_ID&&env?.APNS_TEAM_ID&&env?.APNS_PRIVATE_KEY&&env?.APNS_BUNDLE_ID));

export const SECURITY_HEADERS={
 'Cache-Control':'no-store',
 'Strict-Transport-Security':'max-age=63072000; includeSubDomains; preload',
 'X-Content-Type-Options':'nosniff',
 'X-Frame-Options':'DENY',
 'Referrer-Policy':'no-referrer'
};

export const HEALTH_CONSENT_GATED_ACTIONS=new Set(['generate','review','adaptation','renew_plan','comeback_restart','cycle_settings','cycle_log','cycle_gentle_session','post_feast_rebalance','save_custom_workout_plan','commit_custom_meal_plan','dining_out_log','profile_clinical_update']);
export const AUTO_REVIEW_ACTIONS=new Set(['recovery','weight','food','food_entry','food_entry_batch','food_entry_update','food_complete','food_delete','copy_meal','dining_out_log','session','session_delete','workout','workout_delete','coaching_feedback','renew_plan','comeback_restart','timezone','confirm_health','confirm_schedule','pain_triage']);
export const PRESERVE_ADAPTATIONS_ACTIONS=new Set(['water','steps','activity','notification_preferences','voice_coaching_preferences','workout_ui_mode','profile_update','food_favorite','grocery_toggle','grocery_batch_toggle','fasting_log','voluntary_fast_mode','cycle_gentle_session','body_measurement','streak_freeze','recipe_save','recipe_delete','cardio_log','cardio_delete','cycle_settings','post_feast_rebalance','delay_exercise_in_session','workout_equipment_prefs','muscle_recovery_calibrate','pre_session_clinical_gate']);
export const REBASE_ADAPTATIONS_ACTIONS=new Set([...PRESERVE_ADAPTATIONS_ACTIONS,'cycle_log','ramadan_mode','seasonal_flex','ad_hoc_exercise','open_workout_session','coaching_ack','coaching_decision','coaching_outcome','today_only_swap','pain_t24h_followup']);
export const ROUTINE_ENTITLEMENT_ACTIONS=new Set(['profile_clinical_update','profile_update','ramadan_mode','renew_plan','adaptation','commit_custom_meal_plan','generate','comeback_restart']);
export const MAX_BATCH_COMMANDS=25;
export const MAX_BATCH_BYTES=262144;
export const MAX_SINGLE_COMMAND_BYTES=40000;

export function decodePathParam(raw){
 try{return decodeURIComponent(raw);}
 catch{throw createApiError('Malformed URL path parameter.',400,{code:'VALIDATION_ERROR'});}
}

export function requireVerifiedAccount(auth){
 if(auth?.isAnonymous){
  throw createApiError('Sign in with a verified CuraFit account to use this feature.',403,{code:'ANONYMOUS_NOT_ALLOWED'});
 }
}

export function resolveAllowedCorsOrigin(request,url,env){
 const reqOrigin=request.headers.get('Origin');
 if(!reqOrigin)return url.origin;
 if(reqOrigin===url.origin)return reqOrigin;
 const rawAllowed=String(env?.ALLOWED_CORS_ORIGINS||'').split(',').map(x=>x.trim()).filter(Boolean);
 if(rawAllowed.includes(reqOrigin))return reqOrigin;
 return null;
}

export const rawJson=(payload,status=200,headers={},requestId=null)=>Response.json(payload,{
 status,
 headers:{
  ...SECURITY_HEADERS,
  ...(requestId?{'X-Request-Id':requestId}:{}),
  ...headers
 }
});

export const json=(data,status=200,headers={},requestId=null,metaExtra={})=>rawJson(
 formatSuccessBody(data,requestId,metaExtra),
 status,
 headers,
 requestId
);

export const errorJson=(message,status=400,requestId=null,options={},headers={})=>rawJson(
 formatErrorBody(message,status,requestId,options),
 status,
 headers,
 requestId
);

export function compareSemver(a,b){
 const pa=String(a||'0.0.0').split('.').map(n=>Number(n)||0);
 const pb=String(b||'0.0.0').split('.').map(n=>Number(n)||0);
 for(let i=0;i<3;i++){if(pa[i]!==pb[i])return pa[i]-pb[i];}
 return 0;
}

export function requireJsonContentType(request,reqId){
 if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||'')){
  return errorJson('Content-Type must be application/json.',415,reqId,{code:'UNSUPPORTED_MEDIA_TYPE'});
 }
 return null;
}

export async function readJsonObjectBody(request,reqId,maxBytes){
 const badCt=requireJsonContentType(request,reqId);
 if(badCt)return {errorResponse:badCt,body:null};
 const raw=maxBytes!=null?await requestJson(request,maxBytes):await requestJson(request);
 const body=JSON.parse(raw);
 if(!body||typeof body!=='object'||Array.isArray(body)){
  return {errorResponse:errorJson('Request body must be a JSON object.',400,reqId,{code:'INVALID_REQUEST_BODY'}),body:null};
 }
 return {errorResponse:null,body,raw};
}

export async function listUserConsents(db,userId){
 try{
  const rows=await db.prepare('SELECT consent_type,version,accepted,at FROM coaching_account_consents WHERE user_id=? ORDER BY consent_type').bind(userId).all();
  return (rows?.results||[]).map(r=>({consentType:r.consent_type,version:r.version,accepted:Boolean(r.accepted),at:r.at,recordedAt:r.at}));
 }catch(e){
  if(/no such table/i.test(e?.message||''))return [];
  throw e;
 }
}

export async function isHealthConsentWithdrawn(db,userId){
 try{
  const row=await db.prepare("SELECT accepted FROM coaching_account_consents WHERE user_id=? AND consent_type='health_data_processing'").bind(userId).first();
  return row!=null&&Number(row.accepted)===0;
 }catch(e){
  if(/no such table/i.test(e?.message||''))return false;
  throw e;
 }
}

export async function checkEndpointIdempotency(db,user,reqKey,digest,reqId,statusCode=200){
 if(reqKey==null)return null;
 const trimmed=String(reqKey).trim();
 if(!trimmed||trimmed.length>100)return errorJson('Idempotency-Key header (1..100 characters) is required when provided.',400,reqId,{code:'IDEMPOTENCY_KEY_REQUIRED'});
 const prior=await db.prepare('SELECT digest,response FROM coaching_requests WHERE user_id=? AND request_key=?').bind(user,trimmed).first();
 if(!prior)return null;
 if(prior.digest!==digest)return errorJson('Idempotency-Key was already used with a different request payload.',409,reqId,{code:'IDEMPOTENCY_KEY_REUSED_MISMATCH'});
 return json({...JSON.parse(prior.response),replayed:true},statusCode,{'Idempotency-Replayed':'true'},reqId);
}

export async function hydrateAuthPayloadAvatar(payload,origin,env){
 if(!payload?.user?.avatarUrl||!payload?.user?.userId)return payload;
 const signed=await signAvatarUrlIfNeeded(origin,payload.user.avatarUrl,payload.user.userId,env);
 return {...payload,user:{...payload.user,avatarUrl:signed}};
}

export async function executeCommandStep(env,user,currentState,action,payload,currDate,healthConsentWithdrawn,pendingQuotas=null){
 if(HEALTH_CONSENT_GATED_ACTIONS.has(action)&&healthConsentWithdrawn){
  throw createApiError('Active health_data_processing consent is required to generate plans or compute coaching reviews.',403,{code:'HEALTH_CONSENT_REQUIRED'});
 }
 if(action==='streak_freeze'&&currentState.profile){
  const {streakSummary}=computeStreakAndEngagement(currentState,clockNow());
  const targetDate=payload?.date||currDate;
  const targetMs=Date.parse(targetDate+'T12:00:00Z');
  if(Number.isFinite(targetMs)&&(streakSummary.autoAppliedFreezes||[]).some(d=>Math.abs(Date.parse(d+'T12:00:00Z')-targetMs)<7*86400000)){
   throw createApiError('Weekly streak freeze allowance has already been used.',409,{code:'STREAK_FREEZE_UNAVAILABLE'});
  }
 }
 if(env?.ENFORCE_PRO_ENTITLEMENTS==='true'&&action==='replace_meal'&&payload?.mealId&&(payload?.templateId||payload?.alternativeId)){
  await checkProOrQuotaAvailable(env.DB,currentState,user,{feature:'unlimited_meal_swaps'},env);
 }
 const cmdInput=structuredClone(currentState);
 for(const k of Object.keys(cmdInput)){if(k.startsWith('_last')||k==='_pendingPushSchedule')delete cmdInput[k];}
 if(ROUTINE_ENTITLEMENT_ACTIONS.has(action)){
  const ent=await resolveEntitlements(env.DB,currentState,user,currDate,env);
  cmdInput._resolvedProTier=env?.ENFORCE_PRO_ENTITLEMENTS!=='true'||ent.tier==='pro';
 }
 const next=command(cmdInput,action,payload);
 delete next._resolvedProTier;

 // Server-side Free Quota & Pro Entitlement Enforcement AFTER domain validation succeeds
 // so invalid/rejected or uncommitted commands never burn a Free user's quota (safety actions are ALWAYS 100% Free!)
 if(env?.ENFORCE_PRO_ENTITLEMENTS==='true'){
  const stageQuota=async opts=>{
   if(!pendingQuotas){
    await requireProOrConsumeQuota(env.DB,currentState,user,opts,env);
    return;
   }
   const alreadyStaged=opts.quotaKey?pendingQuotas.filter(q=>q.quotaKey===opts.quotaKey&&q.windowKey===opts.windowKey).length:0;
   const effectiveLimit=opts.freeLimit!=null?Math.max(0,opts.freeLimit-alreadyStaged):0;
   const check=await checkProOrQuotaAvailable(env.DB,currentState,user,{...opts,freeLimit:effectiveLimit},env);
   if(check.needsConsume&&opts.quotaKey)pendingQuotas.push({quotaKey:opts.quotaKey,windowKey:opts.windowKey});
  };
  const monthKey=currDate.slice(0,7);
  if(action==='replace_meal'){
   // Whole-meal swap is Pro-only (locked 0 free); modular component swaps remain unlimited Free.
   await stageQuota({feature:'unlimited_meal_swaps'});
  }else if(action==='replace_exercise'){
   const isSafetySwap=workoutSafetyIssues(currentState).some(x=>x.dayIndex===Number(payload?.dayIndex)&&x.exerciseId===payload?.exerciseId);
   if(!isSafetySwap){
    await stageQuota({feature:'unlimited_exercise_swaps'});
   }
  }else if(action==='today_only_swap'){
   const swapDate=payload?.date||currDate;
   const dayIdx=Number(payload?.dayIndex??currentState.todayWorkoutOverrides?.[swapDate]?.dayIndex);
   const exId=payload?.exerciseId;
   const isPlanSafetySwap=workoutSafetyIssues(currentState).some(x=>x.dayIndex===dayIdx&&x.exerciseId===exId);
   const targetDay=currentState.workoutPlan?.days?.find(d=>d.dayIndex===dayIdx);
   const targetEx=targetDay?.exercises?.find(e=>e.id===exId);
   const activeShields=Object.entries(currentState.jointShields||{}).filter(([,sh])=>sh&&Date.parse(sh.expiresAt)>clockNow()).map(([r])=>r);
   const isShieldSafetySwap=Boolean(targetEx&&activeShields.length&&muscleRegions(targetEx).some(r=>activeShields.includes(r)));
   const isPainReason=['pain','injury','joint_shield','clinical_safety'].includes(String(payload?.reason||'').toLowerCase());
   if(!isPlanSafetySwap&&!isShieldSafetySwap&&!isPainReason){
    await stageQuota({feature:'today_only_workout_swap'});
   }
  }else if(action==='renew_plan'){
   // Week-1 preview/generation is Free; Week-2+ renewals & early renewals require Pro.
   await stageQuota({feature:'unlimited_plan_renewals'});
  }else if(action==='recipe_save'){
   const existingIds=new Set((currentState.customRecipes||[]).map(r=>r.id));
   const reqRecipeId=payload?.id!=null?String(payload.id).trim():'';
   const isUpdate=Boolean(reqRecipeId&&existingIds.has(reqRecipeId));
   if(!isUpdate&&(currentState.customRecipes||[]).length>=3){
    await stageQuota({feature:'custom_recipes_unlimited'});
   }
  }else if(action==='seasonal_flex'&&payload?.enabled===true){
   await stageQuota({feature:'seasonal_flex'});
  }else if(action==='streak_freeze'){
   await stageQuota({feature:'weekly_streak_freeze',quotaKey:'streak_freeze',windowKey:monthKey,freeLimit:1});
  }else if(action==='save_custom_workout_plan'){
   // Custom workout plan builder (1-7 days) is Pro-only.
   await stageQuota({feature:'custom_workout_plan_builder'});
  }else if(action==='commit_custom_meal_plan'&&payload?.disableRoutine!==true){
   const totalRoutineCombos=Object.values(payload?.slots||{}).reduce((n,arr)=>n+(Array.isArray(arr)?arr.length:0),0);
   const totalDailyDrinks=Array.isArray(payload?.dailyDrinks)?payload.dailyDrinks.length:0;
   if(totalRoutineCombos>1||totalDailyDrinks>3){
    await stageQuota({feature:'custom_meal_plan_builder'});
   }
  }else if(action==='adaptation'&&payload?.accept===true){
   const targetAdapt=(currentState.adaptations||[]).find(a=>a.id===payload?.id&&a.status==='pending');
   if(targetAdapt&&['calories','weekly_volume'].includes(targetAdapt.kind)){
    await stageQuota({feature:'adaptive_calorie_volume'});
   }
  }else if(action==='post_feast_rebalance'&&payload?.mode==='gentle_spread'){
   await stageQuota({feature:'gentle_spread_rebalance'});
  }else if(action==='dining_out_log'&&payload?.rebalanceRestOfDay===true){
   await stageQuota({feature:'dining_out_concierge'});
  }else if((action==='profile_update'||action==='profile_clinical_update'||action==='generate')&&payload?.batchPrepMode===true){
   await stageQuota({feature:'batch_prep_mode'});
  }
 }

 const hadWorkoutPainPayload=(action==='ad_hoc_exercise'||action==='open_workout_session')&&(
  (Array.isArray(payload?.sets)&&payload.sets.some(set=>set?.pain===true))||
  (Array.isArray(payload?.exercises)&&payload.exercises.some(ex=>Array.isArray(ex?.sets)&&ex.sets.some(set=>set?.pain===true)))
 );
 const prevCalMeta=next.lastCalibrationMetadata||currentState.lastReview?.calibrationMetadata||currentState.lastCalibrationMetadata||null;
 if(AUTO_REVIEW_ACTIONS.has(action)||hadWorkoutPainPayload){
  review(next);
  if(next.lastReview){
   next.lastReview.auto=true;
   if(prevCalMeta&&!next.lastReview.calibrationMetadata)next.lastReview.calibrationMetadata=prevCalMeta;
  }
  if(prevCalMeta&&!next.lastCalibrationMetadata)next.lastCalibrationMetadata=prevCalMeta;
 }
 if(action==='review'||action==='coaching_feedback'){
  next.lastWeeklyCheckinAt=next.lastReview?.at||isoNow();
 }
 reconcileCoaching(next,clockNow());
 if(PRESERVE_ADAPTATIONS_ACTIONS.has(action))next.adaptations=structuredClone(currentState.adaptations);
 if(REBASE_ADAPTATIONS_ACTIONS.has(action))for(const a of next.adaptations)if(a.status==='pending'&&a.baseRevision===currentState.revision)a.baseRevision=currentState.revision+1;
 next.revision=currentState.revision+1;
 return next;
}

export async function saveAccountOrRevisionConflict(db,user,next,expectedRevision,opts){
 try{
  return await saveAccount(db,user,next,expectedRevision,opts);
 }catch(err){
  if(err?.code==='CONFLICT'){
   const revMeta=await loadAccountRevision(db,user);
   const currentRev=revMeta?.exists?revMeta.revision:expectedRevision;
   const revErr=apiError('REVISION_CONFLICT','Account state has changed; sync and retry with the latest revision.',{
    status:409,
    params:{expectedRevision,currentRevision:currentRev}
   });
   revErr.currentRevision=currentRev;
   revErr.mergeHints={
    expectedRevision,
    serverRevision:currentRev,
    syncChangesEndpoint:`/v1/sync/changes?after=${expectedRevision}`,
    resolutionPolicy:'fetch_sync_deltas_then_rebase_or_retry'
   };
   throw revErr;
  }
  throw err;
 }
}

export function createRouteContext({request,env,url,reqId,auth=null}){
 let revisionPromise=null;
 let fullAccountPromise=null;
 const slicedAccountPromises=new Map();
 let consentWithdrawnPromise=null;

 return {
  request,
  env,
  url,
  reqId,
  auth,
  identity:auth?.userId||null,
  user:auth?.userId||null,
  staticCacheHeaders:tag=>({ETag:tag,'Cache-Control':'private, max-age=300'}),
  json:(data,status=200,headers={},metaExtra={})=>json(data,status,headers,reqId,metaExtra),
  error:(message,status=400,options={},headers={})=>errorJson(message,status,reqId,options,headers),
  readJson:(maxBytes)=>readJsonObjectBody(request,reqId,maxBytes),
  getAccountRevision(){
   if(!revisionPromise)revisionPromise=loadAccountRevision(env.DB,auth.userId);
   return revisionPromise;
  },
  getAccount(opts=null){
   if(!opts||!Array.isArray(opts.slices)||opts.slices.length===0){
    if(!fullAccountPromise)fullAccountPromise=loadAccount(env.DB,auth.userId);
    return fullAccountPromise;
   }
   if(fullAccountPromise)return fullAccountPromise;
   const cacheKey=`${opts.windowDays??'all'}:${opts.slices.join(',')}`;
   if(!slicedAccountPromises.has(cacheKey)){
    slicedAccountPromises.set(cacheKey,loadAccount(env.DB,auth.userId,opts));
   }
   return slicedAccountPromises.get(cacheKey);
  },
  isHealthConsentWithdrawn(){
   if(!consentWithdrawnPromise)consentWithdrawnPromise=isHealthConsentWithdrawn(env.DB,auth.userId);
   return consentWithdrawnPromise;
  }
 };
}

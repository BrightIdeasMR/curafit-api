import {present,presentReceipt} from '../presentation.mjs';
import {command,review} from '../coaching.mjs';
import {reconcileCoaching} from '../../coaching-journey.mjs';
import {createTodaySessionOverride} from '../workouts-adaptive-sessions.mjs';
import {validateCustomWorkoutPlan} from '../custom-workout-builder.mjs';
import {buildCustomHybridMealPlan} from '../custom-meal-builder.mjs';
import {resolveEntitlements,requireProOrConsumeQuota,incrementQuotaUsage,invalidateEntitlementCache} from '../subscriptions.mjs';
import {enqueuePushNotification} from '../push.mjs';
import {syncAndEvaluateBadges} from '../badges.mjs';
import {checkEdgeRateLimit} from '../auth.mjs';
import {saveAccount,deriveSyncDeltas,canonicalCommandDigest} from '../store.mjs';
import {clockNow,isoNow} from '../clock.mjs';
import {requestJson,wantsMinimalResponse} from '../http.mjs';
import {createApiError,logEvent} from '../logger.mjs';
import {localDate} from '../../coaching-shared.mjs';
import {
 HEALTH_CONSENT_GATED_ACTIONS,
 MAX_BATCH_COMMANDS,
 MAX_BATCH_BYTES,
 MAX_SINGLE_COMMAND_BYTES,
 checkEndpointIdempotency,
 executeCommandStep,
 saveAccountOrRevisionConflict
} from './route-context.mjs';

export async function handleCommandRoutes(ctx){
 const {request,env,url,reqId,user}=ctx;
 if(request.method!=='POST')return null;

 if(url.pathname==='/v1/workouts/session-override-today'){
  if(await ctx.isHealthConsentWithdrawn())return ctx.error('Active health_data_processing consent is required for personalized workout session overrides.',403,{code:'HEALTH_CONSENT_REQUIRED'});
  const {errorResponse,body}=await ctx.readJson();
  if(errorResponse)return errorResponse;
  const oDigest=await canonicalCommandDigest({action:'session_override_today',payload:body});
  const headerOKey=request.headers.get('Idempotency-Key');
  const oReplay=await checkEndpointIdempotency(env.DB,user,headerOKey,oDigest,reqId,200);
  if(oReplay)return oReplay;
  const s=await ctx.getAccount();
  const next=structuredClone(s);
  const override=createTodaySessionOverride(next,body,clockNow(),env);
  if(env?.ENFORCE_PRO_ENTITLEMENTS==='true'){
   await requireProOrConsumeQuota(env.DB,s,user,{feature:'travel_session_override'},env);
  }
  for(const a of next.adaptations||[])if(a.status==='pending'&&a.baseRevision===s.revision)a.baseRevision=s.revision+1;
  next.revision=s.revision+1;
  const oKey=(headerOKey&&headerOKey.trim())||`override-${override.id}`;
  const overrideResp={...override,revision:next.revision};
  await saveAccountOrRevisionConflict(env.DB,user,next,s.revision,{key:oKey,digest:oDigest,action:'session_override_today',payload:body,previousState:s,responseOverride:overrideResp});
  return ctx.json(overrideResp);
 }

 if(url.pathname==='/v1/workout-plans/custom/validate'){
  if(await ctx.isHealthConsentWithdrawn())return ctx.error('Active health_data_processing consent is required to validate custom workout plans.',403,{code:'HEALTH_CONSENT_REQUIRED'});
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=JSON.parse(await requestJson(request));
  const s=await ctx.getAccount({slices:[]});
  return ctx.json(validateCustomWorkoutPlan(s,body));
 }

 if(url.pathname==='/v1/plans/custom-builder/preview'){
  if(await ctx.isHealthConsentWithdrawn())return ctx.error('Active health_data_processing consent is required to preview custom meal plans.',403,{code:'HEALTH_CONSENT_REQUIRED'});
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=JSON.parse(await requestJson(request));
  const s=await ctx.getAccount({slices:['recipes']});
  const currDate=localDate(clockNow(),s.profile?.timezone||'Africa/Cairo');
  let previewOnly=false;
  if(env?.ENFORCE_PRO_ENTITLEMENTS==='true'){
   const ent=await resolveEntitlements(env.DB,s,user,currDate,env);
   const totalRoutineCombos=Object.values(body?.slots||{}).reduce((n,arr)=>n+(Array.isArray(arr)?arr.length:0),0);
   const totalDailyDrinks=Array.isArray(body?.dailyDrinks)?body.dailyDrinks.length:0;
   previewOnly=ent.tier!=='pro'&&(totalRoutineCombos>1||totalDailyDrinks>3);
  }
  const {_resolvedDrinksConfigs,...publicPreview}=buildCustomHybridMealPlan(s,body,{previewOnly,now:clockNow()});
  return ctx.json(publicPreview);
 }

 if(url.pathname==='/v1/wearables/ingest'){
  if(request.headers.get('Origin')&&request.headers.get('Origin')!==url.origin)return ctx.error('Cross-origin write requests are forbidden.',403,{code:'ORIGIN_FORBIDDEN'});
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const raw=await requestJson(request);
  const body=JSON.parse(raw);
  const key=request.headers.get('Idempotency-Key')||`wearable-${await canonicalCommandDigest(body)}`;
  if(!body||typeof body!=='object'||!Array.isArray(body.records)||body.records.length>100)return ctx.error('Wearables payload must contain a records array with at most 100 items.',400,{code:'INVALID_WEARABLES_BATCH'});
  const digest=await canonicalCommandDigest(body);
  const prior=await env.DB.prepare('SELECT digest,response FROM coaching_requests WHERE user_id=? AND request_key=?').bind(user,key).first();
  if(prior){if(prior.digest!==digest)throw createApiError('Idempotency-Key was already used with a different request payload.',409,{code:'IDEMPOTENCY_KEY_REUSED_MISMATCH'});return ctx.json({...JSON.parse(prior.response),replayed:true},200,{'Idempotency-Replayed':'true'});}
  const s=await ctx.getAccount();
  let next=structuredClone(s);
  let ingested=0;
  let weightIngested=false;
  const skippedRecords=[];
  for(let i=0;i<body.records.length;i++){
   const rec=body.records[i];
   try{
    if(rec.type==='weight'){
     next=command(next,'weight',{date:rec.date,kg:rec.kg,source:rec.source||'wearable',externalRecordId:rec.externalRecordId||null,protectManual:true});
     if(!next._weightSkipped){ingested++;weightIngested=true;}
     else skippedRecords.push({index:i,type:'weight',reason:'manual_or_duplicate_protected'});
    }else if(rec.type==='steps'||rec.type==='activity'){
     const beforeCount=(next.activityLogs||[]).length;
     const alreadyHad=rec.externalRecordId&&(next.activityLogs||[]).some(x=>x.externalRecordId===rec.externalRecordId);
     if(!alreadyHad){
      next=command(next,'activity',{date:rec.date,steps:rec.steps,activeEnergyKcal:rec.activeEnergyKcal,source:rec.source||'wearable',externalRecordId:rec.externalRecordId,preservePending:true});
      if((next.activityLogs||[]).length>=beforeCount)ingested++;
     }else{
      skippedRecords.push({index:i,type:rec.type,reason:'duplicate_external_record_id'});
     }
    }else if(rec.type==='cardio'){
     const alreadyHad=rec.externalRecordId&&(next.cardioLogs||[]).some(x=>x.externalRecordId===rec.externalRecordId);
     const recMod=String(rec.modality||'').trim().toLowerCase();
     const recDur=Number(rec.durationMinutes);
     const manualOverlap=!alreadyHad&&(next.cardioLogs||[]).some(x=>
      x.date===rec.date&&(!x.source||x.source==='manual')&&
      String(x.modality||'').trim().toLowerCase()===recMod&&
      Number.isFinite(recDur)&&Number.isFinite(Number(x.durationMinutes))&&
      Math.abs(Number(x.durationMinutes)-recDur)/Math.max(1,Number(x.durationMinutes))<=0.20
     );
     if(alreadyHad){
      skippedRecords.push({index:i,type:'cardio',reason:'duplicate_external_record_id'});
     }else if(manualOverlap){
      skippedRecords.push({index:i,type:'cardio',reason:'manual_overlap_protected'});
     }else{
      next=command(next,'cardio_log',{date:rec.date,modality:rec.modality,durationMinutes:rec.durationMinutes,intensity:rec.intensity||'moderate',distanceKm:rec.distanceKm,caloriesKcal:rec.caloriesKcal,notes:rec.notes,source:rec.source==='apple_health'?'apple_health':'health_connect',externalRecordId:rec.externalRecordId||null});
      ingested++;
     }
    }
   }catch(recErr){
    skippedRecords.push({index:i,type:rec?.type||'unknown',code:recErr?.code||'VALIDATION_ERROR',reason:recErr?.message||'Record skipped'});
   }
  }
  const ingestResp={revision:ingested>0?s.revision+1:s.revision,ingested,skippedCount:skippedRecords.length,skippedRecords};
  if(ingested>0){
   const prevPending=(s.adaptations||[]).filter(a=>a.status==='pending');
   if(weightIngested&&next.profile){
    const prevCalMeta=next.lastCalibrationMetadata||s.lastReview?.calibrationMetadata||null;
    review(next);
    if(next.lastReview){
     next.lastReview.auto=true;
     if(prevCalMeta&&!next.lastReview.calibrationMetadata)next.lastReview.calibrationMetadata=prevCalMeta;
    }
    reconcileCoaching(next,clockNow());
    const existingIds=new Set((next.adaptations||[]).map(a=>a.id));
    for(const pa of prevPending){
     if(!existingIds.has(pa.id)&&!(next.adaptations||[]).some(a=>a.kind===pa.kind&&a.status==='pending')){
      next.adaptations.push(structuredClone(pa));
     }
    }
   }else{
    next.adaptations=structuredClone(s.adaptations||[]);
   }
   for(const a of next.adaptations)if(a.status==='pending'&&(a.baseRevision===s.revision||a.baseRevision==null))a.baseRevision=s.revision+1;
   next.revision=s.revision+1;
   await saveAccountOrRevisionConflict(env.DB,user,next,s.revision,{key,digest,action:'wearable_ingest',payload:{count:ingested},previousState:s,responseOverride:ingestResp});
   await syncAndEvaluateBadges(env.DB,next,user,clockNow()).catch(()=>({newlyUnlockedBadges:[]}));
  }
  return ctx.json(ingestResp);
 }

 if(url.pathname==='/v1/commands/batch'){
  if(request.headers.get('Origin')&&request.headers.get('Origin')!==url.origin)return ctx.error('Cross-origin write requests are forbidden.',403,{code:'ORIGIN_FORBIDDEN'});
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  await checkEdgeRateLimit(`sync:${user}`,'sync',env);

  const raw=await requestJson(request,MAX_BATCH_BYTES);
  const body=JSON.parse(raw);
  if(!body||Array.isArray(body)||!Number.isSafeInteger(body.baseRevision)||body.baseRevision<0||!Array.isArray(body.commands)||body.commands.length<1||body.commands.length>MAX_BATCH_COMMANDS){
   return ctx.error('Batch command body must include integer baseRevision >= 0 and commands array (1 to 25 items).',400,{code:'INVALID_BATCH_ENVELOPE'});
  }

  const encoder=new TextEncoder();
  const prepared=[];
  for(let i=0;i<body.commands.length;i++){
   const item=body.commands[i];
   if(!item||Array.isArray(item)||typeof item!=='object'){
    return ctx.error('Each batch command must be a JSON object with idempotencyKey, action, and payload.',400,{code:'INVALID_BATCH_ENVELOPE',fieldErrors:[{field:`commands[${i}]`,code:'INVALID_BATCH_ENVELOPE',message:'Batch command must be an object.'}]});
   }
   const itemKey=typeof item.idempotencyKey==='string'?item.idempotencyKey.trim():'';
   if(!itemKey||itemKey.length>100){
    return ctx.error('Each batch command requires idempotencyKey (1..100 characters).',400,{code:'INVALID_BATCH_ENVELOPE',fieldErrors:[{field:`commands[${i}].idempotencyKey`,code:'IDEMPOTENCY_KEY_REQUIRED',message:'idempotencyKey (1..100 characters) is required.'}]});
   }
   if(typeof item.action!=='string'||!item.action.trim()||!item.payload||typeof item.payload!=='object'||Array.isArray(item.payload)){
    return ctx.error('Each batch command requires string action and object payload.',400,{code:'INVALID_BATCH_ENVELOPE',fieldErrors:[{field:`commands[${i}]`,code:'INVALID_COMMAND_ENVELOPE',message:'String action and object payload are required.'}]});
   }
   const action=item.action.trim();
   const itemBytes=encoder.encode(JSON.stringify({action,payload:item.payload})).length;
   if(itemBytes>MAX_SINGLE_COMMAND_BYTES){
    return ctx.error('Individual batch command exceeds the 40 KB limit.',413,{code:'PAYLOAD_TOO_LARGE',fieldErrors:[{field:`commands[${i}]`,code:'PAYLOAD_TOO_LARGE',message:'Command exceeds 40 KB limit.'}]});
   }
   const intentDigest=await canonicalCommandDigest({action,payload:item.payload});
   prepared.push({index:i,key:itemKey,action,payload:item.payload,intentDigest});
  }

  const uniqueKeys=[...new Set(prepared.map(p=>p.key))];
  const placeholders=uniqueKeys.map(()=>'?').join(',');
  const [existingRows,revMeta]=await Promise.all([
   env.DB.prepare(`SELECT request_key,digest,response FROM coaching_requests WHERE user_id=? AND request_key IN (${placeholders})`).bind(user,...uniqueKeys).all(),
   ctx.getAccountRevision()
  ]);
  const existingByKey=new Map();
  for(const row of existingRows?.results||[]){
   existingByKey.set(row.request_key,{digest:row.digest,parsed:JSON.parse(row.response)});
  }

  const fastRev=revMeta?.exists?revMeta.revision:0;
  const fastTz=revMeta?.timezone||'Africa/Cairo';
  const fastDate=localDate(clockNow(),fastTz);

  // Fast full-batch replay WITHOUT full loadAccount hydration
  if(prepared.every(item=>{const prior=existingByKey.get(item.key);return prior&&prior.digest===item.intentDigest;})){
   const replayedResults=prepared.map(item=>{
    const prior=existingByKey.get(item.key).parsed;
    const affected=prior.affected||[];
    const primaryEntityId=affected.find(d=>d.entityType!=='coaching_review'&&d.entityType!=='food_day')?.entityId??affected[0]?.entityId??null;
    return {index:item.index,idempotencyKey:item.key,action:item.action,status:'replayed',revision:prior.revision,...(primaryEntityId!=null?{entityId:String(primaryEntityId)}:{}),affected};
   });
   return ctx.json({baseRevision:body.baseRevision,finalRevision:fastRev,serverNow:isoNow(),serverDate:fastDate,timezone:fastTz,results:replayedResults,newlyUnlockedBadges:[]},200,{'Idempotency-Replayed':'true',ETag:`W/"rev-${fastRev}"`});
  }

  if(body.baseRevision!==fastRev){
   return ctx.error('Account state has changed; sync and retry with the latest revision.',409,{
    code:'REVISION_CONFLICT',
    params:{expectedRevision:body.baseRevision,currentRevision:fastRev},
    currentRevision:fastRev,
    mergeHints:{
     expectedRevision:body.baseRevision,
     serverRevision:fastRev,
     syncChangesEndpoint:`/v1/sync/changes?after=${body.baseRevision}`,
     resolutionPolicy:'fetch_sync_deltas_then_rebase_or_retry'
    }
   });
  }

  const s=await ctx.getAccount();
  const healthConsentWithdrawn=await ctx.isHealthConsentWithdrawn();
  let workingState=structuredClone(s);
  const seenInBatch=new Map();
  const batchEntries=[];
  const pendingQuotas=[];
  const batchPendingPushes=[];
  const results=[];
  const batchCalibrationEvents=[];
  let lastBatchPropagationSummary=null;
  let profileNameUpdated=false;
  let pushMetaUpdated=false;

  for(const item of prepared){
   const priorDb=existingByKey.get(item.key);
   if(priorDb){
    if(priorDb.digest!==item.intentDigest){
     results.push({index:item.index,idempotencyKey:item.key,action:item.action,status:'failed_terminal',error:{code:'IDEMPOTENCY_KEY_REUSED_MISMATCH',message:'Idempotency-Key was already used with a different request payload.',params:{},retryable:false}});
    }else{
     const parsed=priorDb.parsed;
     const affected=parsed.affected||[];
     const primaryEntityId=affected.find(d=>d.entityType!=='coaching_review'&&d.entityType!=='food_day')?.entityId??affected[0]?.entityId??null;
     results.push({index:item.index,idempotencyKey:item.key,action:item.action,status:'replayed',revision:parsed.revision,...(primaryEntityId!=null?{entityId:String(primaryEntityId)}:{}),affected});
    }
    continue;
   }
   const priorBatch=seenInBatch.get(item.key);
   if(priorBatch){
    if(priorBatch.digest!==item.intentDigest){
     results.push({index:item.index,idempotencyKey:item.key,action:item.action,status:'failed_terminal',error:{code:'IDEMPOTENCY_KEY_REUSED_MISMATCH',message:'Idempotency-Key was already used with a different request payload.',params:{},retryable:false}});
    }else{
     results.push({index:item.index,idempotencyKey:item.key,action:item.action,status:'replayed',revision:priorBatch.revision,...(priorBatch.entityId!=null?{entityId:priorBatch.entityId}:{}),affected:priorBatch.affected});
    }
    continue;
   }

   try{
    const stepDate=localDate(clockNow(),workingState.profile?.timezone||s.profile?.timezone||'Africa/Cairo');
    const nextState=await executeCommandStep(env,user,workingState,item.action,item.payload,stepDate,healthConsentWithdrawn,pendingQuotas);
    const itemAt=isoNow();
    const itemDeltas=deriveSyncDeltas(nextState,item.action,item.payload,itemAt,workingState);
    const primaryEntityId=itemDeltas.find(d=>d.entityType!=='coaching_review'&&d.entityType!=='food_day')?.entityId??itemDeltas[0]?.entityId??null;
    const entityIdStr=primaryEntityId!=null?String(primaryEntityId):null;
    batchEntries.push({key:item.key,digest:item.intentDigest,action:item.action,payload:item.payload,revision:nextState.revision,at:itemAt,deltas:itemDeltas});
    seenInBatch.set(item.key,{digest:item.intentDigest,revision:nextState.revision,entityId:entityIdStr,affected:itemDeltas});
    if(nextState._pendingPushSchedule){
     batchPendingPushes.push({...nextState._pendingPushSchedule,locale:nextState.profile?.locale||'en',userName:nextState.profile?.name||''});
    }
    results.push({index:item.index,idempotencyKey:item.key,action:item.action,status:'applied',revision:nextState.revision,...(entityIdStr!=null?{entityId:entityIdStr}:{}),...(nextState._lastPainResponse?{painResponse:nextState._lastPainResponse}:{}),...(nextState._lastPainTriage?{painTriage:nextState._lastPainTriage}:{}),...(nextState._lastWorkoutAutoReg?{workoutAutoReg:nextState._lastWorkoutAutoReg}:{}),...(nextState._lastClinicalGate?{clinicalGate:nextState._lastClinicalGate}:{}),...(nextState._lastComebackProtocol?{comebackProtocol:nextState._lastComebackProtocol}:{}),affected:itemDeltas});
    if(Array.isArray(nextState._lastCalibrationEvents)&&nextState._lastCalibrationEvents.length){
     batchCalibrationEvents.push(...nextState._lastCalibrationEvents);
    }else if(item.action==='profile_clinical_update'&&Array.isArray(nextState.lastCalibrationEvents)&&nextState.lastCalibrationEvents.length){
     batchCalibrationEvents.push(...nextState.lastCalibrationEvents);
    }
    if(nextState._lastPropagationSummary)lastBatchPropagationSummary=nextState._lastPropagationSummary;
    else if(item.action==='profile_clinical_update'&&nextState.lastPropagationSummary)lastBatchPropagationSummary=nextState.lastPropagationSummary;
    if((item.action==='profile_update'||item.action==='profile_clinical_update')&&item.payload?.name!==undefined&&nextState.profile?.name)profileNameUpdated=true;
    if(['timezone','generate','profile_update','profile_clinical_update'].includes(item.action)&&nextState.profile?.timezone)pushMetaUpdated=true;
    workingState=nextState;
   }catch(err){
    if((!err.status&&(err instanceof TypeError||err instanceof ReferenceError))||/D1_ERROR|SQLITE|no such table/i.test(err.message||'')||(err.status&&err.status>=500)||err.retryable===true){
     throw err;
    }
    results.push({
     index:item.index,
     idempotencyKey:item.key,
     action:item.action,
     status:'failed_terminal',
     error:{
      code:err.code||'VALIDATION_ERROR',
      message:err.message||'The request payload failed validation.',
      params:err.params||{},
      ...(err.fieldErrors?{fieldErrors:err.fieldErrors}:{}),
      retryable:false
     }
    });
   }
  }

  let badgeEval={newlyUnlockedBadges:[]};
  if(batchEntries.length>0){
   await saveAccountOrRevisionConflict(env.DB,user,workingState,s.revision,{batchEntries,previousState:s});
   if(profileNameUpdated&&workingState.profile?.name){
    await env.DB.prepare('UPDATE coaching_users SET display_name=?, updated_at=? WHERE user_id=?').bind(workingState.profile.name,isoNow(),user).run().catch(()=>{});
   }
   if(pushMetaUpdated&&workingState.profile?.timezone){
    await env.DB.prepare('UPDATE coaching_push_tokens SET timezone=?, locale=COALESCE(?,locale), updated_at=? WHERE user_id=?').bind(workingState.profile.timezone,workingState.profile.locale||null,isoNow(),user).run().catch(()=>{});
   }
   for(const q of pendingQuotas)await incrementQuotaUsage(env.DB,user,q.quotaKey,q.windowKey,env).catch(()=>{});
   if(batchEntries.some(e=>e.action==='recipe_save'||e.action==='recipe_delete')){
    invalidateEntitlementCache(env.DB,user,env);
   }
   for(const sched of batchPendingPushes){
    await enqueuePushNotification(env,{
     userId:user,
     trigger:sched.trigger,
     logicalDate:sched.logicalDate,
     locale:sched.locale,
     userName:sched.userName,
     nextAttemptAt:sched.nextAttemptAt,
     coalescePayload:sched.coalescePayload===true,
     extraParams:sched.extraParams||{}
    },clockNow()).catch(err=>logEvent('warn','push_schedule_failed',{details:{trigger:sched.trigger,error:String(err?.message||err)}}));
   }
   badgeEval=await syncAndEvaluateBadges(env.DB,workingState,user,clockNow()).catch(()=>({newlyUnlockedBadges:[]}));
  }

  const tzBatch=workingState.profile?.timezone||s.profile?.timezone||'Africa/Cairo';
  const batchDate=localDate(clockNow(),tzBatch);
  return ctx.json({
   baseRevision:body.baseRevision,
   finalRevision:workingState.revision,
   serverNow:isoNow(),
   serverDate:batchDate,
   timezone:tzBatch,
   results,
   ...(batchCalibrationEvents.length?{calibrationEvents:batchCalibrationEvents}:{}),
   ...(lastBatchPropagationSummary?{propagationSummary:lastBatchPropagationSummary}:{}),
   newlyUnlockedBadges:badgeEval.newlyUnlockedBadges
  },200,{ETag:`W/"rev-${workingState.revision}-${batchDate}"`});
 }

 if(url.pathname!=='/v1/commands')return null;
 if(request.headers.get('Origin')&&request.headers.get('Origin')!==url.origin)return ctx.error('Cross-origin write requests are forbidden.',403,{code:'ORIGIN_FORBIDDEN'});
 if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});

 const raw=await requestJson(request);
 const body=JSON.parse(raw),key=request.headers.get('Idempotency-Key');
 if(!body||Array.isArray(body)||typeof body.action!=='string'||!Number.isSafeInteger(body.revision)||body.revision<0||!body.payload||typeof body.payload!=='object'||Array.isArray(body.payload))return ctx.error('Command body must include integer revision >= 0, string action, and object payload.',400,{code:'INVALID_COMMAND_ENVELOPE'});
 if(!key||key.length>100)return ctx.error('Idempotency-Key header (1..100 characters) is required.',400,{code:'IDEMPOTENCY_KEY_REQUIRED'});

 if(HEALTH_CONSENT_GATED_ACTIONS.has(body.action)&&await ctx.isHealthConsentWithdrawn()){
  return ctx.error('Active health_data_processing consent is required to generate plans or compute coaching reviews.',403,{code:'HEALTH_CONSENT_REQUIRED'});
 }

 const rawDigest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(raw)))).map(x=>x.toString(16).padStart(2,'0')).join('');
 const [legacyCanonDigest,intentDigest,previous,revMeta]=await Promise.all([
  canonicalCommandDigest(body),
  canonicalCommandDigest({action:body.action,payload:body.payload}),
  env.DB.prepare('SELECT digest,response FROM coaching_requests WHERE user_id=? AND request_key=?').bind(user,key).first(),
  ctx.getAccountRevision()
 ]);

 const fastRev=revMeta?.exists?revMeta.revision:0;
 const fastTz=revMeta?.timezone||'Africa/Cairo';

 if(previous){
  if(previous.digest!==intentDigest&&previous.digest!==rawDigest&&previous.digest!==legacyCanonDigest){
   return ctx.error('Idempotency-Key was already used with a different request payload.',409,{code:'IDEMPOTENCY_KEY_REUSED_MISMATCH',currentRevision:fastRev});
  }
  const parsedReceipt=JSON.parse(previous.response);
  if(wantsMinimalResponse(request,url)){
   const minimalState={revision:fastRev,profile:{timezone:fastTz}};
   return ctx.json({
    ...presentReceipt({...minimalState,_lastReceipt:{...parsedReceipt,affected:parsedReceipt.affected||[]}},body.action,body.payload,true),
    commandReceipt:{revision:parsedReceipt.revision,action:body.action,replayed:true,at:parsedReceipt.at}
   },200,{'Idempotency-Replayed':'true'});
  }
  const latestState=await ctx.getAccount();
  const replayEnt=await resolveEntitlements(env.DB,latestState,user,localDate(clockNow(),latestState.profile?.timezone||fastTz),env);
  return ctx.json({...present(latestState,{entitlements:replayEnt}),commandReceipt:{revision:parsedReceipt.revision,replayed:true}},200,{'Idempotency-Replayed':'true'});
 }

 if(body.revision!==fastRev){
  return ctx.error('Account state has changed; sync and retry with the latest revision.',409,{
   code:'REVISION_CONFLICT',
   params:{expectedRevision:body.revision,currentRevision:fastRev},
   currentRevision:fastRev,
   mergeHints:{
    expectedRevision:body.revision,
    serverRevision:fastRev,
    syncChangesEndpoint:`/v1/sync/changes?after=${body.revision}`,
    resolutionPolicy:'fetch_sync_deltas_then_rebase_or_retry'
   }
  });
 }

 const s=await ctx.getAccount();
 const tz=s.profile?.timezone||'Africa/Cairo';
 const currDate=localDate(clockNow(),tz);
 const singleQuotas=[];
 const next=await executeCommandStep(env,user,s,body.action,body.payload,currDate,false,singleQuotas);
 await saveAccountOrRevisionConflict(env.DB,user,next,s.revision,{key,digest:intentDigest,action:body.action,payload:body.payload,previousState:s});
 for(const q of singleQuotas)await incrementQuotaUsage(env.DB,user,q.quotaKey,q.windowKey,env).catch(()=>{});
 if(body.action==='recipe_save'||body.action==='recipe_delete'){
  invalidateEntitlementCache(env.DB,user,env);
 }
 if((body.action==='profile_update'||body.action==='profile_clinical_update')&&body.payload?.name!==undefined&&next.profile?.name){
  await env.DB.prepare('UPDATE coaching_users SET display_name=?, updated_at=? WHERE user_id=?').bind(next.profile.name,isoNow(),user).run().catch(()=>{});
 }
 if(['timezone','generate','profile_update','profile_clinical_update'].includes(body.action)&&next.profile?.timezone){
  await env.DB.prepare('UPDATE coaching_push_tokens SET timezone=?, locale=COALESCE(?,locale), updated_at=? WHERE user_id=?').bind(next.profile.timezone,next.profile.locale||null,isoNow(),user).run().catch(()=>{});
 }
 if(next._pendingPushSchedule){
  const sched=next._pendingPushSchedule;
  await enqueuePushNotification(env,{
   userId:user,
   trigger:sched.trigger,
   logicalDate:sched.logicalDate,
   locale:next.profile?.locale||'en',
   userName:next.profile?.name||'',
   nextAttemptAt:sched.nextAttemptAt,
   coalescePayload:sched.coalescePayload===true,
   extraParams:sched.extraParams||{}
  },clockNow()).catch(err=>logEvent('warn','push_schedule_failed',{details:{trigger:sched.trigger,error:String(err?.message||err)}}));
 }
 const badgeEval=await syncAndEvaluateBadges(env.DB,next,user,clockNow()).catch(()=>({newlyUnlockedBadges:[]}));

 const nextDate=localDate(clockNow(),next.profile?.timezone||tz);
 const nextEtag=`W/"rev-${next.revision}-${nextDate}"`;
 if(wantsMinimalResponse(request,url)){
  return ctx.json(presentReceipt(next,body.action,body.payload,false,{newlyUnlockedBadges:badgeEval.newlyUnlockedBadges}),200,{ETag:nextEtag});
 }
 const nextEnt=await resolveEntitlements(env.DB,next,user,nextDate,env);
 return ctx.json({...present({...next,plans:next.plans.filter(p=>p.id===next.active_plan_id)},{entitlements:nextEnt}),...(next._lastPainResponse?{painResponse:next._lastPainResponse}:{}),...(next._lastPainTriage?{painTriage:next._lastPainTriage}:{}),...(next._lastWorkoutAutoReg?{workoutAutoReg:next._lastWorkoutAutoReg}:{}),...(next._lastClinicalGate?{clinicalGate:next._lastClinicalGate}:{}),...(next._lastComebackProtocol?{comebackProtocol:next._lastComebackProtocol}:{}),newlyUnlockedBadges:badgeEval.newlyUnlockedBadges},200,{ETag:nextEtag});
}

import {present,presentBootstrap} from '../presentation.mjs';
import {coachingInbox} from '../../coaching-journey.mjs';
import {splitReview} from '../../split-review.mjs';
import {dailyWaterTarget} from '../hydration-targets.mjs';
import {review,progressSummary} from '../coaching.mjs';
import {exerciseAlternatives} from '../workouts.mjs';
import {enrichExercise,computeWorkoutPrs} from '../workouts-insights.mjs';
import {enrichWorkoutPlan,composeActiveRecoverySession} from '../workout-sessions-composer.mjs';
import {accountRecovery} from '../recovery.mjs';
import {getPlanGroceryList,getFastingState} from '../nutrition-tools.mjs';
import {listCustomRecipes,listCardioLogs,computeCycleState} from '../wellness-tools.mjs';
import {computeProgressAnalytics,computeWeeklyWrapped} from '../progress-analytics.mjs';
import {buildWidgetSnapshot} from '../progress-analytics.mjs';
import {signAvatarUrlIfNeeded} from '../media.mjs';
import {resolveEntitlements,requireProOrConsumeQuota} from '../subscriptions.mjs';
import {computeProImpactLedger,buildClinicalSummaryReport} from '../retention.mjs';
import {syncAndEvaluateBadges} from '../badges.mjs';
import {resolveActiveChallengeForWidget} from '../social-challenges.mjs';
import {computeMuscleRecoveryHeatmap} from '../workouts-adaptive-sessions.mjs';
import {getQuickRoutineStaples} from '../custom-meal-builder.mjs';
import {resolveGlobalRamadanSeason} from '../seasonal-campaigns.mjs';
import {checkEdgeRateLimit} from '../auth.mjs';
import {sha256Hex} from '../store.mjs';
import {mealAlternatives,mealComponentAlternatives,dayTotals,enrichNutritionPlan} from '../food.mjs';
import {personalBrief} from '../../personal-brief.mjs';
import {evaluateProactiveSpecialistNote} from '../../proactive-notes.mjs';
import {clockNow} from '../clock.mjs';
import {cursor,paginateDateCollection} from '../http.mjs';
import {createApiError} from '../logger.mjs';
import {localDate,dateOffset,validDate,integer} from '../../coaching-shared.mjs';
import {
 SECURITY_HEADERS,
 hasPushConfigured,
 decodePathParam,
 listUserConsents
} from './route-context.mjs';

const DASH_ETAG_CACHE=new Map();

function rememberDashEtag(cacheKey,etag){
 if(DASH_ETAG_CACHE.size>=512){
  const first=DASH_ETAG_CACHE.keys().next().value;
  if(first!==undefined)DASH_ETAG_CACHE.delete(first);
 }
 DASH_ETAG_CACHE.set(cacheKey,etag);
}

export async function handleSyncAndReadRoutes(ctx){
 const {request,env,url,reqId,user}=ctx;
 if(request.method!=='GET')return null;

 // Lightweight Sync Changes (<= 3 D1 statements via loadAccountRevision — NO full account hydration)
 if(url.pathname==='/v1/sync/changes'){
  await checkEdgeRateLimit(`sync:${user}`,'sync',env);
  const after=cursor(url.searchParams.get('after'),'after');
  const afterSeq=url.searchParams.get('afterSeq')==null?null:cursor(url.searchParams.get('afterSeq'),'afterSeq');
  const useSeqFilter=afterSeq!=null&&afterSeq>0;
  const revMeta=await ctx.getAccountRevision();
  const currentRev=revMeta?.exists?revMeta.revision:0;
  const rows=await env.DB.prepare('SELECT revision,action,at FROM coaching_changes WHERE user_id=? AND revision>? ORDER BY revision LIMIT 100').bind(user,after).all();
  let deltas=[];
  let nextSeqCursor=afterSeq||0;
  let hasMoreDeltas=false;
  try{
   const outboxSql='SELECT seq,revision,entity_type,entity_id,op,at,payload FROM coaching_sync_outbox WHERE user_id=? AND '+(useSeqFilter?'seq>?':'revision>?')+' ORDER BY seq LIMIT 100';
   const outboxRows=await env.DB.prepare(outboxSql).bind(user,useSeqFilter?afterSeq:after).all();
   deltas=(outboxRows?.results||[]).map(r=>({
    seq:r.seq,revision:r.revision,entityType:r.entity_type,entityId:r.entity_id,op:r.op,at:r.at,payload:JSON.parse(r.payload)
   }));
   if(deltas.length)nextSeqCursor=deltas.at(-1).seq;
   hasMoreDeltas=deltas.length===100;
  }catch(error){if(!/no such table/i.test(error.message||''))throw error;}
  return ctx.json({
   items:rows.results,deltas,currentRevision:currentRev,
   nextCursor:rows.results.at(-1)?.revision||after,nextSeqCursor,
   hasMore:rows.results.length===100||hasMoreDeltas,resyncRequired:after>currentRev
  });
 }

 const ifNoneMatch=request.headers.get('If-None-Match');

 // Pre-hydration 304 fast paths on cheap ETags
 if(ifNoneMatch&&url.pathname==='/v1/progress/summary'){
  const revMeta=await ctx.getAccountRevision();
  if(revMeta?.exists){
   const d=localDate(clockNow(),revMeta.timezone||'Africa/Cairo');
   const fastEtag=`W/"rev-${revMeta.revision}-${d}"`;
   if(ifNoneMatch===fastEtag)return new Response(null,{status:304,headers:{...SECURITY_HEADERS,ETag:fastEtag,'X-Request-Id':reqId}});
  }
 }
 if(ifNoneMatch&&url.pathname==='/v1/workouts/active-recovery'){
  const revMeta=await ctx.getAccountRevision();
  if(revMeta?.exists){
   const d=localDate(clockNow(),revMeta.timezone||'Africa/Cairo');
   const fastEtag=`W/"rev-${revMeta.revision}-${d}"`;
   if(ifNoneMatch===fastEtag)return new Response(null,{status:304,headers:{...SECURITY_HEADERS,ETag:fastEtag,'X-Request-Id':reqId}});
  }
 }
 if(ifNoneMatch&&url.pathname==='/v1/state'){
  const revMeta=await ctx.getAccountRevision();
  if(revMeta?.exists){
   const d=localDate(clockNow(),revMeta.timezone||'Africa/Cairo');
   const ent=await resolveEntitlements(env.DB,null,user,d,env);
   const fastStateEtag=`W/"rev-${revMeta.revision}-${ent.tier}-${ent.updatedAt||''}"`;
   const fastDateEtag=`W/"rev-${revMeta.revision}-${d}"`;
   if(ifNoneMatch===fastStateEtag||ifNoneMatch===fastDateEtag){
    return new Response(null,{status:304,headers:{...SECURITY_HEADERS,ETag:fastStateEtag,'X-Request-Id':reqId}});
   }
  }
 }
 if(ifNoneMatch&&url.pathname==='/v1/dashboard'){
  const revMeta=await ctx.getAccountRevision();
  if(revMeta?.exists){
   const d=localDate(clockNow(),revMeta.timezone||'Africa/Cairo');
   const ent=await resolveEntitlements(env.DB,null,user,d,env);
   const cachedTag=DASH_ETAG_CACHE.get(`${user}:${revMeta.revision}:${d}:${ent.tier}:${ent.updatedAt||''}`);
   if(cachedTag&&ifNoneMatch===cachedTag){
    return new Response(null,{status:304,headers:{...SECURITY_HEADERS,ETag:cachedTag,'X-Request-Id':reqId}});
   }
  }
 }

 // Selective-slice single-collection GET routes (skip unrelated large tables)
 if(url.pathname==='/v1/measurements'){
  const s=await ctx.getAccount({slices:['measurements']});
  return ctx.json(paginateDateCollection(s.bodyMeasurements||[],url));
 }
 if(url.pathname==='/v1/recipes'){
  const s=await ctx.getAccount({slices:['recipes']});
  return ctx.json(listCustomRecipes(s,{offset:url.searchParams.get('offset'),limit:url.searchParams.get('limit'),q:url.searchParams.get('q')}));
 }
 if(url.pathname==='/v1/cardio-logs'){
  const s=await ctx.getAccount({slices:['cardio']});
  return ctx.json(listCardioLogs(s,{from:url.searchParams.get('from'),to:url.searchParams.get('to'),offset:url.searchParams.get('offset'),limit:url.searchParams.get('limit')}));
 }
 if(url.pathname==='/v1/weight-logs'){
  const s=await ctx.getAccount({slices:['weights']});
  return ctx.json(paginateDateCollection(s.weights,url));
 }
 if(url.pathname==='/v1/workout-logs'){
  const s=await ctx.getAccount({slices:['workoutLogs']});
  const exFilter=url.searchParams.get('exerciseId');
  const filteredLogs=exFilter?(s.workoutLogs||[]).filter(l=>l.exerciseId===exFilter):s.workoutLogs;
  return ctx.json(paginateDateCollection(filteredLogs,url));
 }
 if(url.pathname==='/v1/sessions'){
  const s=await ctx.getAccount({slices:['sessions']});
  return ctx.json(paginateDateCollection(s.sessions,url));
 }
 if(url.pathname==='/v1/activity-logs'){
  const s=await ctx.getAccount({slices:['activity']});
  return ctx.json(paginateDateCollection(s.activityLogs,url));
 }
 if(url.pathname==='/v1/water-logs'){
  const s=await ctx.getAccount({slices:['water','weights','cardio']});
  const paged=paginateDateCollection(s.waterLogs,url);
  const fromQ=url.searchParams.get('from');
  const toQ=url.searchParams.get('to');
  const singleDate=(fromQ&&fromQ===toQ&&validDate(fromQ))?fromQ:(url.searchParams.get('date')&&validDate(url.searchParams.get('date'))?url.searchParams.get('date'):null);
  return ctx.json(singleDate?{...paged,dateTarget:dailyWaterTarget(s,singleDate)}:paged);
 }
 if(url.pathname==='/v1/checkins'){
  const s=await ctx.getAccount({slices:[]});
  return ctx.json(paginateDateCollection(s.checkins,url));
 }
 if(url.pathname==='/v1/notifications/preferences'){
  const s=await ctx.getAccount({slices:[]});
  return ctx.json({preferredWorkoutTime:null,...(s.notificationPreferences||{})});
 }
 if(url.pathname==='/v1/cycle/state'){
  const s=await ctx.getAccount({slices:[]});
  return ctx.json(computeCycleState(s,clockNow()));
 }
 if(url.pathname==='/v1/plans'){
  const s=await ctx.getAccount({slices:[]});
  return ctx.json({items:s.planRefs||[]});
 }
 if(url.pathname==='/v1/workout-plans'){
  const s=await ctx.getAccount({slices:[]});
  return ctx.json({items:s.workoutPlanRefs||[]});
 }
 if(url.pathname==='/v1/plans/custom-builder/staples'){
  const s=await ctx.getAccount({slices:['recipes']});
  return ctx.json(getQuickRoutineStaples(s));
 }

 // Check remaining paths before full hydration
 const knownGetPaths=new Set([
  '/v1/dashboard','/v1/bootstrap','/v1/state','/v1/progress/summary','/v1/progress/analytics',
  '/v1/progress/weekly-wrapped','/v1/widgets/snapshot','/v1/workouts/prs','/v1/workouts/split-review',
  '/v1/nutrition/fasting-state','/v1/coaching/inbox','/v1/coaching/history','/v1/coaching/brief',
  '/v1/food-diary','/v1/meal-alternatives','/v1/meal-component-alternatives','/v1/exercise-alternatives',
  '/v1/progress/pro-impact','/v1/account/clinical-summary','/v1/workouts/muscle-status','/v1/workouts/active-recovery'
 ]);
 const isKnownPlanGet=url.pathname.startsWith('/v1/plans/')||url.pathname.startsWith('/v1/workout-plans/');
 if(!knownGetPaths.has(url.pathname)&&!isKnownPlanGet)return null;

 const s=await ctx.getAccount();
 const tz=s.profile?.timezone||'Africa/Cairo';
 const currDate=localDate(clockNow(),tz);
 const etag=`W/"rev-${s.revision}-${currDate}"`;

 if(url.pathname==='/v1/dashboard'||url.pathname==='/v1/bootstrap'){
  const [consents,entitlements,userRow,badgeEval,globalRamadanSeason]=await Promise.all([
   listUserConsents(env.DB,user),
   resolveEntitlements(env.DB,s,user,currDate,env),
   env.DB.prepare('SELECT avatar_url FROM coaching_users WHERE user_id=?').bind(user).first().catch(()=>null),
   syncAndEvaluateBadges(env.DB,s,user,clockNow(),{readOnly:true}).catch(()=>({newlyUnlockedBadges:[]})),
   resolveGlobalRamadanSeason(env.DB,env,currDate)
  ]);
  const rawAvatar=userRow?.avatar_url??s.profile?.avatarUrl??null;
  const signedAvatarUrl=await signAvatarUrlIfNeeded(url.origin,rawAvatar,user,env);
  const bootPayload=presentBootstrap(s,{consents,entitlements,signedAvatarUrl,pushConfigured:hasPushConfigured(env),newlyUnlockedBadges:badgeEval.newlyUnlockedBadges,globalRamadanSeason,env});
  const fp=await sha256Hex(JSON.stringify([
   s.revision,currDate,entitlements.tier,entitlements.status,entitlements.updatedAt,
   entitlements.quotas||null,
   consents.map(c=>`${c.consentType}:${c.accepted}:${c.at}`),
   rawAvatar||'',bootPayload.todaySummary?.recovery?.status||'',
   bootPayload.todaySummary?.fastingState?.phase||'',
   bootPayload.todaySummary?.fastingState?.mode||'',
   bootPayload.todaySummary?.seasonalContext?.mode||'standard',
   bootPayload.todaySummary?.seasonalContext?.ramadanSeasonActive||false,
   bootPayload.todaySummary?.seasonalContext?.ramadanSeasonId||'',
   bootPayload.todaySummary?.seasonalContext?.ramadanPromptAvailable||false,
   bootPayload.pendingAdaptations?.length||0,
   bootPayload.unreadCoachingInboxCount||0,
   bootPayload.newlyUnlockedBadges?.length||0,
   bootPayload.voiceCoaching?.enabled,
   bootPayload.voiceCoaching?.resolvedDialect||'',
   s.coachingPause?.pauseUntil||'',
   Object.keys(bootPayload.jointShields||{}).sort().map(k=>`${k}:${bootPayload.jointShields[k].severity}:${bootPayload.jointShields[k].expiresAt}`)
  ]));

  if(url.pathname==='/v1/bootstrap'){
   const bootEtag=`W/"boot-${s.revision}-${currDate}-${fp.slice(0,12)}"`;
   if(ifNoneMatch===bootEtag)return new Response(null,{status:304,headers:{...SECURITY_HEADERS,ETag:bootEtag,'X-Request-Id':reqId}});
   return ctx.json(bootPayload,200,{ETag:bootEtag});
  }

  // Unified /v1/dashboard payload combining bootstrap + progressSummary + brief + waterTarget
  const dashEtag=`W/"dash-${s.revision}-${currDate}-${fp.slice(0,12)}"`;
  rememberDashEtag(`${user}:${s.revision}:${currDate}:${entitlements.tier}:${entitlements.updatedAt||''}`,dashEtag);
  if(ifNoneMatch===dashEtag)return new Response(null,{status:304,headers:{...SECURITY_HEADERS,ETag:dashEtag,'X-Request-Id':reqId}});

  const snapshot=present(s,{entitlements,env});
  const briefNotesRaw=s.profile?personalBrief(snapshot,currDate):[];
  const recentPrs=s.profile&&s.onboarding?.serviceTrack!=='nutrition_only'?computeWorkoutPrs(s,{since:dateOffset(currDate,-1)}).items:[];
  const proactiveRaw=s.profile?evaluateProactiveSpecialistNote(snapshot,currDate,clockNow(),{recentPrs}):null;
  const enrichNote=async(note,isProactive=false)=>{
   const idKey=isProactive?[user,currDate,'proactive',note.key]:[user,currDate,note.role];
   const id=await sha256Hex(JSON.stringify(idKey));
   return {...note,id:'brief-'+id,basedOnRevision:s.revision,relatedPlanId:note.role==='nutrition'?s.active_plan_id||null:note.role==='training'?s.workoutPlan?.id||null:null,status:'GENERATED',deliveryStatus:'NOT_MEASURED',renderingStatus:'NOT_MEASURED'};
  };
  const [briefItems,proactiveMicroNote]=await Promise.all([
   Promise.all(briefNotesRaw.map(n=>enrichNote(n,false))),
   proactiveRaw?enrichNote(proactiveRaw,true):Promise.resolve(null)
  ]);

  return ctx.json({
   ...bootPayload,
   viewKind:'dashboard',
   date:currDate,
   timezone:tz,
   revision:s.revision,
   progressSummary:progressSummary(s),
   waterTarget:dailyWaterTarget(s,currDate),
   brief:{
    date:currDate,
    timezone:tz,
    revision:s.revision,
    requiresOnboarding:!s.profile,
    proactiveMicroNote,
    notes:briefItems
   },
   requestId:reqId
  },200,{ETag:dashEtag});
 }

 if(url.pathname==='/v1/state'){
  const ent=await resolveEntitlements(env.DB,s,user,currDate,env);
  const statePayload=present(s,{entitlements:ent,env});
  const stateEtag=`W/"rev-${s.revision}-${ent.tier}-${ent.updatedAt||''}"`;
  if(ifNoneMatch===stateEtag||ifNoneMatch===etag)return new Response(null,{status:304,headers:{...SECURITY_HEADERS,ETag:stateEtag,'X-Request-Id':reqId}});
  return ctx.json(statePayload,200,{ETag:stateEtag});
 }

 if(url.pathname==='/v1/progress/summary')return ctx.json(progressSummary(s),200,{ETag:etag});

 if(url.pathname==='/v1/progress/analytics'){
  const rangeParam=url.searchParams.get('range')||'30d';
  const exParam=url.searchParams.get('exerciseId')||'';
  if(env?.ENFORCE_PRO_ENTITLEMENTS==='true'&&(rangeParam==='90d'||rangeParam==='all')){
   await requireProOrConsumeQuota(env.DB,s,user,{feature:'advanced_analytics'},env);
  }
  const analyticsEtag=`W/"rev-${s.revision}-${currDate}-${rangeParam}-${exParam}"`;
  return ctx.json(computeProgressAnalytics(s,{range:rangeParam,exerciseId:exParam||null},clockNow()),200,{ETag:analyticsEtag});
 }

 if(url.pathname==='/v1/progress/weekly-wrapped'){
  const wkEnd=url.searchParams.get('weekEnd')||currDate;
  return ctx.json(computeWeeklyWrapped(s,url.searchParams.get('weekEnd')||null,clockNow()),200,{ETag:`W/"rev-${s.revision}-${wkEnd}"`});
 }

 if(url.pathname==='/v1/progress/pro-impact'){
  return ctx.json(await computeProImpactLedger(env.DB,s,user,env,clockNow()));
 }

 if(url.pathname==='/v1/account/clinical-summary'){
  if(await ctx.isHealthConsentWithdrawn())return ctx.error('Active health_data_processing consent is required to generate clinical summary reports.',403,{code:'HEALTH_CONSENT_REQUIRED'});
  if(env?.ENFORCE_PRO_ENTITLEMENTS==='true'){
   await requireProOrConsumeQuota(env.DB,s,user,{feature:'clinical_summary_pdf'},env);
  }
  const periodDays=url.searchParams.get('periodDays')==null?30:Number(url.searchParams.get('periodDays'));
  const locale=url.searchParams.get('locale')||s.profile?.locale||'en';
  return ctx.json(buildClinicalSummaryReport(s,{periodDays,locale},clockNow()));
 }

 if(url.pathname==='/v1/widgets/snapshot'){
  const globalRamadanSeason=await resolveGlobalRamadanSeason(env.DB,env,currDate);
  const snapFasting=getFastingState(s,clockNow(),globalRamadanSeason);
  const activeChallenge=await resolveActiveChallengeForWidget(env.DB,s,user,clockNow());
  const widgetEtag=`W/"rev-${s.revision}-${currDate}-${snapFasting.phase}-${snapFasting.mode}-${snapFasting.seasonalContext?.mode||'standard'}-${globalRamadanSeason.active}-${globalRamadanSeason.seasonId||''}-${activeChallenge?.id||'none'}-${activeChallenge?.progressPct??0}"`;
  if(ifNoneMatch===widgetEtag)return new Response(null,{status:304,headers:{...SECURITY_HEADERS,ETag:widgetEtag,'X-Request-Id':reqId}});
  return ctx.json(buildWidgetSnapshot(s,clockNow(),{activeChallenge,globalRamadanSeason}),200,{ETag:widgetEtag});
 }

 if(url.pathname==='/v1/workouts/prs')return ctx.json(computeWorkoutPrs(s,{since:url.searchParams.get('since')||null,exerciseId:url.searchParams.get('exerciseId')||null}));

 if(url.pathname==='/v1/workouts/split-review'){
  const readyState=accountRecovery(s,clockNow(),tz);
  const reviewRes=splitReview({...s,recovery:readyState},currDate);
  return ctx.json(reviewRes?{due:true,...reviewRes}:{due:false,kind:'not_due',code:'SPLIT_REVIEW_NOT_DUE',params:{},text:'8-week Full Body split review is available after 8 weeks and 16+ completed workouts on a 4+ day Full Body program.'});
 }

 if(url.pathname==='/v1/workouts/muscle-status'){
  if(await ctx.isHealthConsentWithdrawn())return ctx.error('Active health_data_processing consent is required for personalized muscle recovery status.',403,{code:'HEALTH_CONSENT_REQUIRED'});
  const msDateParam=url.searchParams.get('date')||null;
  const msDate=msDateParam||currDate;
  const heatmapResult=computeMuscleRecoveryHeatmap(s,msDateParam,clockNow());
  if(env?.ENFORCE_PRO_ENTITLEMENTS==='true'){
   await requireProOrConsumeQuota(env.DB,s,user,{feature:'muscle_heatmap'},env);
  }
  return ctx.json(heatmapResult,200,{ETag:`W/"rev-${s.revision}-${msDate}"`});
 }

 if(url.pathname==='/v1/workouts/active-recovery'){
  if(await ctx.isHealthConsentWithdrawn())return ctx.error('Active health_data_processing consent is required for personalized active recovery sessions.',403,{code:'HEALTH_CONSENT_REQUIRED'});
  return ctx.json(composeActiveRecoverySession(s,clockNow(),env),200,{ETag:etag});
 }

 if(url.pathname==='/v1/nutrition/fasting-state'){
  const globalRamadanSeason=await resolveGlobalRamadanSeason(env.DB,env,currDate);
  return ctx.json(getFastingState(s,clockNow(),globalRamadanSeason));
 }

 if(url.pathname==='/v1/coaching/inbox')return ctx.json(coachingInbox(s,clockNow(),{pushConfigured:hasPushConfigured(env)}));
 if(url.pathname==='/v1/coaching/history')return ctx.json(paginateDateCollection(s.coachingCases||[],url));

 if(url.pathname==='/v1/coaching/brief'){
  const snapshot=present(s),notes=s.profile?personalBrief(snapshot,currDate):[];
  const recentPrs=s.profile&&s.onboarding?.serviceTrack!=='nutrition_only'?computeWorkoutPrs(s,{since:dateOffset(currDate,-1)}).items:[];
  const proactiveRaw=s.profile?evaluateProactiveSpecialistNote(snapshot,currDate,clockNow(),{recentPrs}):null;
  const briefEtag=`W/"brief-${await sha256Hex(JSON.stringify([user,s.revision,currDate,notes,proactiveRaw]))}"`;
  if(ifNoneMatch===briefEtag)return new Response(null,{status:304,headers:{...SECURITY_HEADERS,ETag:briefEtag,'X-Request-Id':reqId}});
  const enrichNote=async(note,isProactive=false)=>{
   const idKey=isProactive?[user,currDate,'proactive',note.key]:[user,currDate,note.role];
   const id=await sha256Hex(JSON.stringify(idKey));
   return {...note,id:'brief-'+id,basedOnRevision:s.revision,relatedPlanId:note.role==='nutrition'?s.active_plan_id||null:note.role==='training'?s.workoutPlan?.id||null:null,status:'GENERATED',deliveryStatus:'NOT_MEASURED',renderingStatus:'NOT_MEASURED'};
  };
  const items=await Promise.all(notes.map(n=>enrichNote(n,false)));
  const proactiveMicroNote=proactiveRaw?await enrichNote(proactiveRaw,true):null;
  return ctx.json({apiVersion:'1',viewKind:'on_demand_coaching_brief',date:currDate,timezone:tz,revision:s.revision,generatedAt:snapshot.serverNow,requiresOnboarding:!s.profile,proactiveMicroNote,notes:items,requestId:reqId},200,{ETag:briefEtag});
 }

 if(url.pathname==='/v1/food-diary'){
  const from=url.searchParams.get('from');
  const to=url.searchParams.get('to');
  if(from||to){
   const startDate=from||dateOffset(to||currDate,-6);
   const endDate=to||currDate;
   if(!validDate(startDate)||!validDate(endDate)||startDate>endDate)throw createApiError('Invalid date range query parameters; expected from <= to in YYYY-MM-DD.',400,{code:'INVALID_DATE_RANGE',params:{field:'from'}});
   const spanDays=Math.floor((Date.parse(`${endDate}T12:00:00Z`)-Date.parse(`${startDate}T12:00:00Z`))/86400000)+1;
   if(spanDays>62)throw createApiError('Food diary range queries are capped at 62 days.',400,{code:'INVALID_DATE_RANGE',params:{field:'to'}});
   const days=[];
   for(let d=startDate;d<=endDate;d=dateOffset(d,1))days.push(dayTotals(s,d));
   return ctx.json({from:startDate,to:endDate,days});
  }
  const date=url.searchParams.get('date')||currDate;
  if(!validDate(date))throw createApiError('Invalid calendar date format; expected YYYY-MM-DD.',400,{code:'INVALID_DATE',params:{field:'date'}});
  return ctx.json(dayTotals(s,date));
 }

 if(url.pathname==='/v1/meal-alternatives')return ctx.json({items:mealAlternatives(s,url.searchParams.get('mealId'))});

 if(url.pathname==='/v1/meal-component-alternatives'){
  const mealId=url.searchParams.get('mealId');
  const componentKey=url.searchParams.get('componentKey')||url.searchParams.get('key');
  const limit=url.searchParams.get('limit')==null?12:integer(url.searchParams.get('limit'),1,30,'limit');
  return ctx.json(mealComponentAlternatives(s,mealId,componentKey,limit));
 }

 if(url.pathname==='/v1/exercise-alternatives'){
  const rawExcludeRegions=url.searchParams.get('excludeJointStressRegions');
  const excludeJointStressRegions=rawExcludeRegions?rawExcludeRegions.split(',').map(r=>r.trim()).filter(Boolean):[];
  return ctx.json({items:exerciseAlternatives(s,url.searchParams.get('dayIndex'),url.searchParams.get('exerciseId'),{excludeJointStressRegions,noJumpMode:Boolean(s.workoutEquipmentPrefs?.noJumpMode),allowCatalogFallback:true}).map(e=>enrichExercise(e,env))});
 }

 if(url.pathname.startsWith('/v1/plans/')){
  const rest=url.pathname.slice(10);
  const groceryMatch=rest.match(/^([^/]+)\/grocery-list$/);
  const dayMatch=rest.match(/^([^/]+)\/days\/(\d{4}-\d{2}-\d{2})$/);
  const id=decodePathParam(groceryMatch?groceryMatch[1]:(dayMatch?dayMatch[1]:rest));
  let plan=s.plans.find(p=>p.id===id);
  if(!plan){
   const row=await env.DB.prepare('SELECT body FROM coaching_plans WHERE user_id=? AND plan_id=?').bind(user,id).first();
   if(row)plan=JSON.parse(row.body);
  }
  if(!plan)return ctx.error('Nutrition plan not found.',404,{code:'PLAN_NOT_FOUND'});
  if(groceryMatch){
   const isPreview=url.searchParams.get('preview')==='true';
   if(env?.ENFORCE_PRO_ENTITLEMENTS==='true'&&!isPreview){
    await requireProOrConsumeQuota(env.DB,s,user,{feature:'grocery_list'},env);
   }
   const daysScope=url.searchParams.get('days')||'all';
   return ctx.json(getPlanGroceryList(s,plan,daysScope,currDate,{preview:isPreview}));
  }
  plan=enrichNutritionPlan(plan,s.profile||null);
  if(dayMatch){
   const day=plan.days.find(d=>d.date===dayMatch[2]);
   return day?ctx.json({planId:plan.id,targets:day.targets||plan.targets,day}):ctx.error('Specified calendar day not found in nutrition plan.',404,{code:'PLAN_DAY_NOT_FOUND'});
  }
  return ctx.json(plan);
 }

 if(url.pathname.startsWith('/v1/workout-plans/')){
  const id=decodePathParam(url.pathname.slice(18));
  const enrichCtx={prefs:s.onboarding?.workoutPrefs||{},profile:s.profile||{},goal:s.profile?.goal||'maintain',ramadanMode:s.ramadanMode||null,env};
  if(s.workoutPlan?.id===id)return ctx.json(enrichWorkoutPlan(s.workoutPlan,enrichCtx));
  const row=await env.DB.prepare('SELECT body FROM coaching_workout_plans WHERE user_id=? AND plan_id=?').bind(user,id).first();
  return row?ctx.json(enrichWorkoutPlan(JSON.parse(row.body),enrichCtx)):ctx.error('Workout plan not found.',404,{code:'WORKOUT_PLAN_NOT_FOUND'});
 }

 return null;
}

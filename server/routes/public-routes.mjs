import {previewPlan,evaluateEligibility} from '../coaching.mjs';
import {catalog} from '../workouts.mjs';
import {getFoodCatalogManifest} from '../food-catalog.mjs';
import {handleSignedMediaRequest} from '../media.mjs';
import {handleStoreWebhook} from '../subscriptions.mjs';
import {authenticateSocialOAuth} from '../oauth.mjs';
import {refreshUserSession} from '../native-auth.mjs';
import {checkEdgeRateLimit} from '../auth.mjs';
import {isAdminSecretAuthorized,resolveGlobalRamadanSeason,updateGlobalRamadanSeason} from '../seasonal-campaigns.mjs';
import {clockNow,isoNow} from '../clock.mjs';
import {localDate,SUPPORTED_REGIONS,countryToRegion} from '../../coaching-shared.mjs';
import {requestJson} from '../http.mjs';
import {createApiError} from '../logger.mjs';
import {resolveCatalogBundleMetadata} from '../catalog-cdn.mjs';
import {
 decodePathParam,
 resolveAllowedCorsOrigin,
 compareSemver,
 hydrateAuthPayloadAvatar
} from './route-context.mjs';

export async function handlePublicPreAuthRoutes(ctx){
 const {request,env,url}=ctx;

 if(request.method==='OPTIONS'){
  const allowedOrigin=resolveAllowedCorsOrigin(request,url,env);
  if(!allowedOrigin)return ctx.error('Cross-origin request is forbidden.',403,{code:'ORIGIN_FORBIDDEN'});
  return new Response(null,{status:204,headers:{'Cache-Control':'no-store','Strict-Transport-Security':'max-age=63072000; includeSubDomains; preload','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer','X-Request-Id':ctx.reqId,'Vary':'Origin','Access-Control-Allow-Origin':allowedOrigin,'Access-Control-Allow-Methods':'GET, POST, PUT, DELETE, OPTIONS','Access-Control-Allow-Headers':'Content-Type, Authorization, Idempotency-Key, Prefer, If-None-Match, X-Request-Id, X-Client-Device-Id, X-Client-Platform, X-Client-Version, X-Webhook-Secret'}});
 }

 if(url.pathname==='/v1/health'){
  if(request.method!=='GET')return ctx.error('Only GET is allowed for /v1/health.',405,{code:'METHOD_NOT_ALLOWED',params:{allowedMethod:'GET'}},{Allow:'GET'});
  if(env?.DB){
   try{await env.DB.prepare('SELECT 1').first();}
   catch{return ctx.error('Database binding is temporarily unavailable.',503,{code:'DATABASE_UNAVAILABLE',retryable:true});}
  }
  return ctx.json({status:'ok',apiVersion:'1',engineVersion:'0.14.0',requestId:ctx.reqId});
 }

 if(url.pathname==='/v1/capabilities'&&request.method==='GET'){
  const maintenanceActive=env?.MAINTENANCE_MODE==='true';
  const maintenanceMessage=maintenanceActive?(env?.MAINTENANCE_MESSAGE||'Scheduled maintenance in progress.'):null;
  const minAndroid=env?.MIN_ANDROID_VERSION||'1.0.0';
  const minIos=env?.MIN_IOS_VERSION||'1.0.0';
  const latestAndroid=env?.LATEST_ANDROID_VERSION||minAndroid;
  const latestIos=env?.LATEST_IOS_VERSION||minIos;
  const rawCountry=String(request.cf?.country||request.headers.get('CF-IPCountry')||'').trim().toUpperCase();
  const detectedCountry=/^[A-Z]{2}$/.test(rawCountry)&&rawCountry!=='XX'&&rawCountry!=='T1'?rawCountry:null;
  const catBundle=resolveCatalogBundleMetadata(env);
  return ctx.json({
   apiVersion:'1',
   schemaVersion:3,
   engineVersion:'0.14.0',
   coachingCodesVersion:'1.0.0',
   catalogVersion:catalog.manifest.version,
   foodCatalogVersion:getFoodCatalogManifest().version,
   serverTime:isoNow(),
   requestId:ctx.reqId,
   minAndroidVersion:minAndroid,
   minIosVersion:minIos,
   latestAndroidVersion:latestAndroid,
   latestIosVersion:latestIos,
   maintenanceMessage,
   minSupportedVersion:{android:minAndroid,ios:minIos},
   maintenanceMode:{active:maintenanceActive,message:maintenanceMessage},
   devEntitlementSandboxEnabled:env?.ALLOW_DEV_ENTITLEMENT_SANDBOX==='true',
   auth:{provider:'cloudflare_d1_native_and_oidc',configured:Boolean(env?.AUTH_JWT_SECRET)},
   features:[
    'adaptive_nutrition','adaptive_workouts','recovery_readiness','eligibility_screening',
    'progress_summary','kmm_bootstrap','dashboard_summary','delta_receipts','offline_sync','arabic_food_catalog',
    'multi_timezone','account_export_delete','coaching_agreements','coaching_feedback',
    'automatic_evidence_review','native_cloudflare_auth','social_oauth','pantry_finder',
    'grocery_list','barcode_lookup','ramadan_fasting','body_measurements','progress_photos_r2',
    'store_subscriptions','push_notifications','widgets_snapshot','english_canonical_coaching_codes',
    'custom_recipes','cardio_tracking','cycle_awareness','seasonal_flex',
    'meal_capture','specialist_consultation','dining_out_concierge','batch_prep_mode',
    'post_feast_rebalance','pro_impact','retention_pause','clinical_summary_pdf',
    'public_challenges','friend_challenges','private_circles','badges_vault_24',
    'referrals','travel_session_override','open_workout_session','muscle_heatmap',
    'visual_photo_diff','command_batch','client_generated_ids',
    'anatomy_2d_explorer','custom_workout_plan_builder','custom_meal_plan_builder','catalog_bundle_metadata',
    'movekit_voice_coaching_cues','active_recovery_composer','direct_indirect_volume','modular_component_swaps'
   ],
   deferredFeatures:[],
   catalogBundle:{
    catalogVersion:catalog.manifest.version,
    foodCatalogVersion:getFoodCatalogManifest().version,
    ...catBundle
   },
   supportedRegions:[...SUPPORTED_REGIONS],
   detectedGeo:{
    countryCode:detectedCountry,
    region:detectedCountry?countryToRegion(detectedCountry):null,
    source:detectedCountry?'cloudflare_edge_ip':'unknown'
   }
  });
 }

 const isWebhook=url.pathname==='/v1/webhooks/apple'||url.pathname==='/v1/webhooks/google-play';
 const isSignedMedia=url.pathname.startsWith('/v1/media/signed/');
 if(!isWebhook&&!isSignedMedia){
  if(env?.MAINTENANCE_MODE==='true')return ctx.error('Service is temporarily in maintenance mode; offline logging remains active.',503,{code:'MAINTENANCE_MODE',retryable:true});
  const clientPlatform=(request.headers.get('X-Client-Platform')||'').toLowerCase();
  const clientVersion=request.headers.get('X-Client-Version');
  if(clientVersion&&(clientPlatform==='android'||clientPlatform==='ios')){
   const minVer=clientPlatform==='android'?env?.MIN_ANDROID_VERSION:env?.MIN_IOS_VERSION;
   if(minVer&&compareSemver(clientVersion,minVer)<0){
    return ctx.error('Please update CuraFit to the latest version to continue syncing.',426,{code:'CLIENT_UPDATE_REQUIRED',params:{minVersion:minVer}});
   }
  }
 }

 if(isSignedMedia){
  const token=decodePathParam(url.pathname.slice('/v1/media/signed/'.length));
  return await handleSignedMediaRequest(request,env,token);
 }

 if(isWebhook){
  if(request.method!=='POST')return ctx.error('Only POST is allowed for this endpoint.',405,{code:'METHOD_NOT_ALLOWED',params:{allowedMethod:'POST'}},{Allow:'POST'});
  if(!env.DB)return ctx.error('Database binding is temporarily unavailable.',503,{code:'DATABASE_UNAVAILABLE',retryable:true});
  const provider=url.pathname==='/v1/webhooks/apple'?'apple':'google';
  return ctx.json(await handleStoreWebhook(env.DB,env,provider,request));
 }

 if(url.pathname==='/v1/plans/preview'){
  if(request.method!=='POST')return ctx.error('Only POST is allowed for /v1/plans/preview.',405,{code:'METHOD_NOT_ALLOWED',params:{allowedMethod:'POST'}},{Allow:'POST'});
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const previewKey='preview:'+(request.headers.get('CF-Connecting-IP')||request.headers.get('X-Forwarded-For')||'local');
  await checkEdgeRateLimit(previewKey,'read',env);
  const {errorResponse,body}=await ctx.readJson();
  if(errorResponse)return errorResponse;
  return ctx.json(previewPlan(body));
 }

 if(url.pathname==='/v1/eligibility'){
  if(request.method!=='POST')return ctx.error('Only POST is allowed for /v1/eligibility.',405,{code:'METHOD_NOT_ALLOWED',params:{allowedMethod:'POST'}},{Allow:'POST'});
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const eligKey='elig:'+(request.headers.get('CF-Connecting-IP')||request.headers.get('X-Forwarded-For')||'local');
  await checkEdgeRateLimit(eligKey,'read',env);
  const {errorResponse,body}=await ctx.readJson();
  if(errorResponse)return errorResponse;
  return ctx.json(evaluateEligibility(body));
 }

 if(url.pathname==='/v1/auth/register'||url.pathname==='/v1/auth/login'||url.pathname==='/v1/auth/change-password'){
  return ctx.error('API endpoint not found.',404,{code:'ROUTE_NOT_FOUND'});
 }

 if(url.pathname==='/v1/auth/refresh'||((url.pathname==='/v1/auth/oauth/google'||url.pathname==='/v1/auth/oauth/apple')&&request.method!=='DELETE')){
  if(request.method!=='POST')return ctx.error('Only POST is allowed for this endpoint.',405,{code:'METHOD_NOT_ALLOWED',params:{allowedMethod:'POST'}},{Allow:'POST'});
  if(request.headers.get('Origin')&&request.headers.get('Origin')!==url.origin)throw createApiError('Cross-origin write requests are forbidden.',403,{code:'ORIGIN_FORBIDDEN'});
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  if(!env.DB)return ctx.error('Database binding is temporarily unavailable.',503,{code:'DATABASE_UNAVAILABLE',retryable:true});
  const clientKey='auth:'+(request.headers.get('CF-Connecting-IP')||request.headers.get('X-Forwarded-For')||'local');
  await checkEdgeRateLimit(clientKey,'auth',env);
  const body=JSON.parse(await requestJson(request));
  if(!body||typeof body!=='object'||Array.isArray(body))return ctx.error('Request body must be a JSON object.',400,{code:'INVALID_REQUEST_BODY'});
  if(url.pathname==='/v1/auth/refresh')return ctx.json(await hydrateAuthPayloadAvatar(await refreshUserSession(env.DB,env,body,request),url.origin,env));
  const provider=url.pathname.endsWith('/google')?'google':'apple';
  const oauthRes=await authenticateSocialOAuth(env.DB,env,provider,body,request);
  return ctx.json(await hydrateAuthPayloadAvatar(oauthRes.data,url.origin,env),oauthRes.status);
 }

 if(url.pathname==='/v1/admin/seasonal-campaigns'||url.pathname==='/v1/admin/seasonal-campaigns/ramadan'){
  if(!isAdminSecretAuthorized(request,env))return ctx.error('Token lacks required authorization scope.',403,{code:'AUTH_SCOPE_REQUIRED'});
  if(!env.DB)return ctx.error('Database binding is temporarily unavailable.',503,{code:'DATABASE_UNAVAILABLE',retryable:true});
  if(url.pathname==='/v1/admin/seasonal-campaigns'){
   if(request.method!=='GET')return ctx.error('Only GET is allowed for /v1/admin/seasonal-campaigns.',405,{code:'METHOD_NOT_ALLOWED',params:{allowedMethod:'GET'}},{Allow:'GET'});
   return ctx.json({ramadanSeason:await resolveGlobalRamadanSeason(env.DB,env,localDate(clockNow(),'Africa/Cairo'))});
  }
  if(request.method!=='POST')return ctx.error('Only POST is allowed for /v1/admin/seasonal-campaigns/ramadan.',405,{code:'METHOD_NOT_ALLOWED',params:{allowedMethod:'POST'}},{Allow:'POST'});
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=JSON.parse(await requestJson(request));
  return ctx.json({ramadanSeason:await updateGlobalRamadanSeason(env.DB,body,'admin_dashboard')});
 }

 return null;
}

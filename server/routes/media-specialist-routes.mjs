import {createProgressPhotoUploadUrl,confirmProgressPhoto,listProgressPhotos,deleteProgressPhoto} from '../media.mjs';
import {analyzeProgressPhotoDiff,listPhotoAnalyses,deletePhotoAnalysis} from '../photo-analysis.mjs';
import {parseMealCapture,consultSpecialistTeam,listConsultationHistory} from '../specialist-care.mjs';
import {requireProOrConsumeQuota} from '../subscriptions.mjs';
import {checkEdgeRateLimit} from '../auth.mjs';
import {clockNow} from '../clock.mjs';
import {cursor,requestJson} from '../http.mjs';
import {integer} from '../../coaching-shared.mjs';
import {decodePathParam,requireVerifiedAccount} from './route-context.mjs';

export async function handleMediaAndSpecialistRoutes(ctx){
 const {request,env,url,auth,user}=ctx;

 // Pure-D1 routes (bypass loadAccount)
 if(request.method==='GET'&&url.pathname==='/v1/progress/photos/analyses'){
  const offset=cursor(url.searchParams.get('offset'),'offset');
  const limit=url.searchParams.get('limit')==null?20:integer(url.searchParams.get('limit'),1,100,'limit');
  return ctx.json(await listPhotoAnalyses(env.DB,user,{offset,limit}));
 }

 if(request.method==='DELETE'&&url.pathname.startsWith('/v1/progress/photos/analyses/')){
  const analysisId=decodePathParam(url.pathname.slice('/v1/progress/photos/analyses/'.length));
  return ctx.json(await deletePhotoAnalysis(env.DB,user,analysisId));
 }

 if(request.method==='GET'&&url.pathname==='/v1/progress/photos'){
  const offset=cursor(url.searchParams.get('offset'),'offset');
  const limit=url.searchParams.get('limit')==null?30:integer(url.searchParams.get('limit'),1,100,'limit');
  return ctx.json(await listProgressPhotos(env.DB,env,user,url.origin,{offset,limit}));
 }

 if(request.method==='POST'&&url.pathname==='/v1/progress/photos/analyze-diff'){
  requireVerifiedAccount(auth);
  if(await ctx.isHealthConsentWithdrawn())return ctx.error('Active health_data_processing consent is required for personalized progress photo analysis.',403,{code:'HEALTH_CONSENT_REQUIRED'});
  const {errorResponse,body}=await ctx.readJson();
  if(errorResponse)return errorResponse;
  await checkEdgeRateLimit(`ai:${user}`,'ai',env);
  const s=await ctx.getAccount({slices:['weights','measurements']});
  return ctx.json(await analyzeProgressPhotoDiff(env.DB,env,s,user,body,clockNow()),201);
 }

 if(request.method==='POST'&&url.pathname==='/v1/progress/photos/upload-url'){
  requireVerifiedAccount(auth);
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const s=await ctx.getAccount({slices:[]});
  if(env?.ENFORCE_PRO_ENTITLEMENTS==='true'){
   await requireProOrConsumeQuota(env.DB,s,user,{feature:'progress_photos_cloud'},env);
  }
  const body=JSON.parse(await requestJson(request));
  return ctx.json(await createProgressPhotoUploadUrl(env,user,url.origin,body));
 }

 if(request.method==='POST'&&url.pathname==='/v1/progress/photos/confirm'){
  requireVerifiedAccount(auth);
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const s=await ctx.getAccount({slices:[]});
  if(env?.ENFORCE_PRO_ENTITLEMENTS==='true'){
   await requireProOrConsumeQuota(env.DB,s,user,{feature:'progress_photos_cloud'},env);
  }
  const body=JSON.parse(await requestJson(request));
  return ctx.json(await confirmProgressPhoto(env.DB,env,user,url.origin,body),201);
 }

 // Registered AFTER specific /v1/progress/photos/* routes
 if(request.method==='DELETE'&&url.pathname.startsWith('/v1/progress/photos/')){
  const photoId=decodePathParam(url.pathname.slice('/v1/progress/photos/'.length));
  return ctx.json(await deleteProgressPhoto(env.DB,env,user,photoId));
 }

 if(request.method==='GET'&&(url.pathname==='/v1/coaching/consultation/history'||url.pathname==='/v1/coaching/chat/history')){
  const threadId=url.searchParams.get('threadId')||'default';
  const limit=url.searchParams.get('limit')==null?50:integer(url.searchParams.get('limit'),1,100,'limit');
  const before=url.searchParams.get('before')||null;
  return ctx.json(await listConsultationHistory(env.DB,user,{threadId,limit,before}));
 }

 // CuraFit Specialist Meal Capture — JSON (up to 2.5 MB) or multipart/form-data
 if(request.method==='POST'&&(url.pathname==='/v1/nutrition/meal-parse'||url.pathname==='/v1/nutrition/ai-parse')){
  requireVerifiedAccount(auth);
  if(await ctx.isHealthConsentWithdrawn())return ctx.error('Active health_data_processing consent is required for personalized meal analysis.',403,{code:'HEALTH_CONSENT_REQUIRED'});
  const ct=request.headers.get('Content-Type')||'';
  let parsedBody=null;
  if(/^application\/json(?:\s*;|$)/i.test(ct)){
   parsedBody=JSON.parse(await requestJson(request,2_600_000));
  }else if(!/^multipart\/form-data/i.test(ct)){
   return ctx.error('Content-Type must be application/json or multipart/form-data.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  }
  await checkEdgeRateLimit(`ai:${user}`,'ai',env);
  const s=await ctx.getAccount({slices:['plans','food']});
  return ctx.json(await parseMealCapture(env.DB,env,s,user,request,parsedBody,clockNow()));
 }

 // 3-Specialist Interactive Care Room
 if(request.method==='POST'&&(url.pathname==='/v1/coaching/consultation'||url.pathname==='/v1/coaching/chat')){
  requireVerifiedAccount(auth);
  if(await ctx.isHealthConsentWithdrawn())return ctx.error('Active health_data_processing consent is required for specialist care consultations.',403,{code:'HEALTH_CONSENT_REQUIRED'});
  const {errorResponse,body}=await ctx.readJson();
  if(errorResponse)return errorResponse;
  await checkEdgeRateLimit(`ai:${user}`,'ai',env);
  const s=await ctx.getAccount();
  return ctx.json(await consultSpecialistTeam(env.DB,env,s,user,body,clockNow()));
 }

 return null;
}

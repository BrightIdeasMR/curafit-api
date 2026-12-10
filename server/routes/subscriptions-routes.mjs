import {
 resolveEntitlements,
 getSubscriptionOfferings,
 verifyStoreSubscription,
 restoreStoreSubscriptions,
 applyDevSandboxEntitlement
} from '../subscriptions.mjs';
import {recordRetentionIntent} from '../retention.mjs';
import {updateGlobalRamadanSeason} from '../seasonal-campaigns.mjs';
import {canonicalCommandDigest} from '../store.mjs';
import {clockNow} from '../clock.mjs';
import {requestJson} from '../http.mjs';
import {localDate} from '../../coaching-shared.mjs';
import {checkEndpointIdempotency,saveAccountOrRevisionConflict} from './route-context.mjs';

export async function handleSubscriptionRoutes(ctx){
 const {request,env,url,reqId,user}=ctx;

 if(request.method==='GET'&&url.pathname==='/v1/entitlements'){
  const rev=await ctx.getAccountRevision();
  const tz=rev?.timezone||'Africa/Cairo';
  const currDate=localDate(clockNow(),tz);
  const ent=await resolveEntitlements(env.DB,null,user,currDate,env);
  return ctx.json(ent);
 }

 if(request.method==='GET'&&url.pathname==='/v1/subscriptions/offerings'){
  const rev=await ctx.getAccountRevision();
  const s=url.searchParams.get('region')?null:await ctx.getAccount({slices:[]});
  const tz=rev?.timezone||s?.profile?.timezone||'Africa/Cairo';
  const currDate=localDate(clockNow(),tz);
  const ent=await resolveEntitlements(env.DB,s,user,currDate,env);
  const region=url.searchParams.get('region')||s?.preferences?.region||s?.profile?.region||'egypt';
  return ctx.json(getSubscriptionOfferings(url.searchParams.get('platform')||'android',region,ent.trialEligible));
 }

 if(request.method==='POST'&&url.pathname==='/v1/subscriptions/verify'){
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=JSON.parse(await requestJson(request));
  const s=await ctx.getAccount();
  return ctx.json(await verifyStoreSubscription(env.DB,env,s,user,body));
 }

 if(request.method==='POST'&&url.pathname==='/v1/subscriptions/restore'){
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=JSON.parse(await requestJson(request));
  const s=await ctx.getAccount();
  return ctx.json(await restoreStoreSubscriptions(env.DB,env,s,user,body));
 }

 if(request.method==='POST'&&url.pathname==='/v1/subscriptions/dev-sandbox'){
  if(env?.ALLOW_DEV_ENTITLEMENT_SANDBOX!=='true')return ctx.error('API endpoint not found.',404,{code:'ROUTE_NOT_FOUND'});
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=JSON.parse(await requestJson(request));
  const s=await ctx.getAccount();
  const currDate=localDate(clockNow(),s.profile?.timezone||'Africa/Cairo');
  return ctx.json(await applyDevSandboxEntitlement(env.DB,env,s,user,body,currDate));
 }

 if(request.method==='POST'&&url.pathname==='/v1/dev/seasonal-campaigns/ramadan'){
  if(env?.ALLOW_DEV_ENTITLEMENT_SANDBOX!=='true')return ctx.error('API endpoint not found.',404,{code:'ROUTE_NOT_FOUND'});
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=JSON.parse(await requestJson(request));
  return ctx.json({ramadanSeason:await updateGlobalRamadanSeason(env.DB,body,`dev_sandbox:${user}`)});
 }

 if(request.method==='POST'&&url.pathname==='/v1/subscriptions/retention-intent'){
  const {errorResponse,body}=await ctx.readJson();
  if(errorResponse)return errorResponse;
  const retDigest=await canonicalCommandDigest({action:'retention_intent',payload:body});
  const headerRetKey=request.headers.get('Idempotency-Key');
  const retReplay=await checkEndpointIdempotency(env.DB,user,headerRetKey,retDigest,reqId,200);
  if(retReplay)return retReplay;
  const s=await ctx.getAccount();
  const next=structuredClone(s);
  const retRes=await recordRetentionIntent(env.DB,next,user,body,env);
  for(const a of next.adaptations||[])if(a.status==='pending'&&a.baseRevision===s.revision)a.baseRevision=s.revision+1;
  next.revision=s.revision+1;
  const retKey=(headerRetKey&&headerRetKey.trim())||`retention-${retRes.intentId}`;
  const retResp={...retRes,revision:next.revision};
  await saveAccountOrRevisionConflict(env.DB,user,next,s.revision,{key:retKey,digest:retDigest,action:'retention_intent',payload:body,previousState:s,responseOverride:retResp});
  return ctx.json(retResp);
 }

 return null;
}

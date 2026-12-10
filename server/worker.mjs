import {authenticateRequest,checkEdgeRateLimit} from './auth.mjs';
import {createApiError,logEvent} from './logger.mjs';
import {createRouteContext,errorJson} from './routes/route-context.mjs';
import {handlePublicPreAuthRoutes} from './routes/public-routes.mjs';
import {handleCatalogAndFoodRoutes} from './routes/catalog-food-routes.mjs';
import {handleAuthAndAccountRoutes} from './routes/auth-account-routes.mjs';
import {handleMediaAndSpecialistRoutes} from './routes/media-specialist-routes.mjs';
import {handleSocialAndEngagementRoutes} from './routes/social-engagement-routes.mjs';
import {handleSubscriptionRoutes} from './routes/subscriptions-routes.mjs';
import {handleSyncAndReadRoutes} from './routes/sync-read-routes.mjs';
import {handleCommandRoutes} from './routes/command-routes.mjs';

async function handleWorkerFetch(request,env,url,reqId){
 if(!url.pathname.startsWith('/v1/'))return errorJson('API endpoint not found.',404,reqId,{code:'ROUTE_NOT_FOUND'});

 const publicCtx=createRouteContext({request,env,url,reqId});
 try{
  const preAuthResp=await handlePublicPreAuthRoutes(publicCtx);
  if(preAuthResp)return preAuthResp;

  const auth=await authenticateRequest(request,env);
  await checkEdgeRateLimit(auth.userId,request.method==='GET'?'read':'write',env);

  if(!env.DB)return errorJson('Database binding is temporarily unavailable.',503,reqId,{code:'DATABASE_UNAVAILABLE',retryable:true});
  if(request.method!=='GET'&&request.method!=='OPTIONS'&&request.headers.get('Origin')&&request.headers.get('Origin')!==url.origin){
   throw createApiError('Cross-origin write requests are forbidden.',403,{code:'ORIGIN_FORBIDDEN'});
  }
  if(!auth.scopes.includes(request.method==='GET'?'coach:read':'coach:write')){
   throw createApiError('Token lacks required authorization scope.',403,{code:'AUTH_SCOPE_REQUIRED'});
  }

  const ctx=createRouteContext({request,env,url,reqId,auth});
  const handlers=[
   handleCatalogAndFoodRoutes,
   handleAuthAndAccountRoutes,
   handleMediaAndSpecialistRoutes,
   handleSocialAndEngagementRoutes,
   handleSubscriptionRoutes,
   handleSyncAndReadRoutes,
   handleCommandRoutes
  ];
  for(const handler of handlers){
   const resp=await handler(ctx);
   if(resp)return resp;
  }

  return errorJson('API endpoint not found.',404,reqId,{code:'ROUTE_NOT_FOUND'});
 }catch(error){
  if(!error.status&&(error instanceof TypeError||error instanceof ReferenceError)){
   logEvent('error','unhandled_runtime_error',{requestId:reqId,path:url.pathname,method:request.method,status:500,details:{errorType:error.name}});
   return errorJson('Unexpected internal server error; retry shortly.',500,reqId,{code:'INTERNAL_ERROR',retryable:true});
  }
  if(/D1_ERROR|SQLITE|no such table/i.test(error.message||'')){
   logEvent('error','database_operation_failed',{requestId:reqId,path:url.pathname,method:request.method,status:503});
   return errorJson('Unable to persist data right now; retry shortly.',503,reqId,{code:'DATABASE_ERROR',retryable:true});
  }
  const status=error.status||400;
  const msg=error instanceof SyntaxError?'Malformed JSON request body.':error.message||'The request payload failed validation.';
  const extraHeaders=status===429&&error.params?.retryAfterSeconds?{'Retry-After':String(error.params.retryAfterSeconds)}:{};
  return errorJson(msg,status,reqId,{
   code:error.code||(error instanceof SyntaxError?'INVALID_JSON':undefined),
   params:error.params,
   fieldErrors:error.fieldErrors,
   retryable:error.retryable,
   details:error.details,
   currentRevision:error.currentRevision,
   mergeHints:error.mergeHints
  },extraHeaders);
 }
}

export default {
 async fetch(request,env){
  const url=new URL(request.url);
  const reqId=request.headers.get('X-Request-Id')||crypto.randomUUID();
  const startedMs=Date.now();
  const response=await handleWorkerFetch(request,env,url,reqId);
  if(url.pathname.startsWith('/v1/')&&url.pathname!=='/v1/health'){
   logEvent('info','http_request_completed',{
    requestId:reqId,
    method:request.method,
    path:url.pathname,
    status:response.status,
    durationMs:Math.max(0,Date.now()-startedMs)
   });
  }
  return response;
 }
};

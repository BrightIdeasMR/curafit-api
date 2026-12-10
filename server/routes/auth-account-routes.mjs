import {previewClinicalProfile} from '../coaching.mjs';
import {resolveEntitlements,recordTrialTombstones} from '../subscriptions.mjs';
import {linkOAuthProvider,unlinkOAuthProvider,listLinkedProviders,revokeAppleTokenOnDelete} from '../oauth.mjs';
import {uploadProfileAvatar,deleteProfileAvatar,exportSignedMediaRefs,collectUserMediaKeys,purgeMediaKeys} from '../media.mjs';
import {registerPushToken,deletePushToken,deleteAllPushTokens} from '../push.mjs';
import {logoutUserSession,revokeRefreshTokensForSession} from '../native-auth.mjs';
import {loadAccount,saveAccount,exportFullAccountData,deleteFullAccountData,backfillAccountToNormalizedTables} from '../store.mjs';
import {clockNow,isoNow} from '../clock.mjs';
import {requestJson} from '../http.mjs';
import {createApiError} from '../logger.mjs';
import {localDate} from '../../coaching-shared.mjs';
import {requireVerifiedAccount,listUserConsents,decodePathParam} from './route-context.mjs';

export async function handleAuthAndAccountRoutes(ctx){
 const {request,env,url,auth,identity,user}=ctx;

 if(request.method==='GET'&&url.pathname==='/v1/auth/session'){
  let liveEntitlement=auth.entitlement;
  if(auth.userId&&!auth.isAnonymous){
   try{
    const revMeta=await ctx.getAccountRevision();
    const tzSession=revMeta?.timezone||'Africa/Cairo';
    const todaySession=localDate(clockNow(),tzSession);
    const entSession=await resolveEntitlements(env.DB,null,auth.userId,todaySession,env);
    liveEntitlement=entSession.tier==='pro'?'pro':'free';
   }catch{}
  }
  return ctx.json({
   userId:auth.userId,subject:auth.subject,sessionId:auth.sessionId,deviceId:auth.deviceId,
   authMethod:auth.authMethod,isAnonymous:auth.isAnonymous,scopes:auth.scopes,
   entitlement:liveEntitlement,issuedAt:auth.issuedAt,expiresAt:auth.expiresAt
  });
 }

 if(request.method==='GET'&&url.pathname==='/v1/auth/oauth/providers'){
  return ctx.json({items:await listLinkedProviders(env.DB,identity)});
 }

 if(request.method==='POST'&&url.pathname==='/v1/auth/oauth/link'){
  const {errorResponse,body}=await ctx.readJson();
  if(errorResponse)return errorResponse;
  return ctx.json(await linkOAuthProvider(env.DB,env,identity,body.provider,body));
 }

 if(request.method==='DELETE'&&url.pathname.startsWith('/v1/auth/oauth/')){
  const provider=decodePathParam(url.pathname.slice('/v1/auth/oauth/'.length));
  return ctx.json(await unlinkOAuthProvider(env.DB,identity,provider));
 }

 if(request.method==='POST'&&url.pathname==='/v1/auth/revoke'){
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=JSON.parse(await requestJson(request));
  const allDevices=body?.allDevices===true;
  const targetSession=allDevices?'__all__':(body?.sessionId||auth.sessionId);
  if(!allDevices&&(typeof targetSession!=='string'||!targetSession||targetSession.length>200||targetSession.startsWith('__')))throw createApiError('Invalid sessionId parameter.',400,{code:'INVALID_SESSION_ID'});
  const nowIso=new Date().toISOString();
  let targetDeviceId=null;
  if(allDevices){
   await env.DB.prepare('INSERT OR REPLACE INTO coaching_auth_sessions(user_id,session_id,device_id,created_at,expires_at,revoked_at) VALUES(?,?,?,?,?,?)').bind(identity,'__all__',auth.deviceId||'manual',nowIso,null,nowIso).run();
  }else{
   const existingRow=await env.DB.prepare('SELECT device_id FROM coaching_auth_sessions WHERE user_id=? AND session_id=?').bind(identity,String(targetSession)).first().catch(()=>null);
   targetDeviceId=existingRow?.device_id||(targetSession===auth.sessionId?auth.deviceId:null);
   const upd=await env.DB.prepare('UPDATE coaching_auth_sessions SET revoked_at=? WHERE user_id=? AND session_id=?').bind(nowIso,identity,String(targetSession)).run();
   if(!upd?.meta?.changes){
    await env.DB.prepare('INSERT OR IGNORE INTO coaching_auth_sessions(user_id,session_id,device_id,created_at,expires_at,revoked_at) VALUES(?,?,?,?,?,?)').bind(identity,String(targetSession),targetDeviceId||'manual',nowIso,null,nowIso).run();
   }
  }
  await revokeRefreshTokensForSession(env.DB,identity,targetSession,nowIso);
  if(allDevices){
   await deleteAllPushTokens(env.DB,identity);
  }else if(targetDeviceId){
   await env.DB.prepare('DELETE FROM coaching_push_tokens WHERE user_id=? AND device_id=?').bind(identity,targetDeviceId).run().catch(()=>{});
  }
  return ctx.json({revoked:true,sessionId:targetSession,revokedAt:nowIso});
 }

 if(request.method==='POST'&&url.pathname==='/v1/auth/logout'){
  const rawBody=request.body?await requestJson(request).catch(e=>{if(e?.code==='EMPTY_BODY')return '';throw e;}):'';
  if(rawBody.trim()&&!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=rawBody.trim()?JSON.parse(rawBody):{};
  if(!body||typeof body!=='object'||Array.isArray(body))return ctx.error('Request body must be a JSON object.',400,{code:'INVALID_REQUEST_BODY'});
  return ctx.json(await logoutUserSession(env.DB,auth,body));
 }

 if(request.method==='POST'&&url.pathname==='/v1/auth/claim-anonymous'){
  if(auth.isAnonymous)throw createApiError('Sign in with a verified account to claim an anonymous session.',403,{code:'CLAIM_REQUIRES_VERIFIED_ACCOUNT'});
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=JSON.parse(await requestJson(request));
  if(!body||body.consent!==true||typeof body.anonymousUserId!=='string'||!body.anonymousUserId.startsWith('anon:'))throw createApiError('Explicit consent and a valid anon: user ID are required to claim data.',400,{code:'INVALID_CLAIM_REQUEST'});
  const anonId=body.anonymousUserId;
  if(request.headers.get('x-anonymous-cookie-uid')!==anonId)throw createApiError('Proof of ownership for the anonymous session cookie is required.',403,{code:'ANONYMOUS_OWNERSHIP_REQUIRED'});
  const [claimedCheck,anonRow,targetRow]=await Promise.all([
   env.DB.prepare('SELECT revoked_at FROM coaching_auth_sessions WHERE user_id=? AND session_id=?').bind(anonId,'__claimed__').first(),
   env.DB.prepare('SELECT revision,body FROM coaching_accounts WHERE user_id=?').bind(anonId).first(),
   env.DB.prepare('SELECT revision,body FROM coaching_accounts WHERE user_id=?').bind(identity).first()
  ]);
  if(claimedCheck?.revoked_at)throw createApiError('Anonymous session has already been claimed.',409,{code:'ANONYMOUS_ALREADY_CLAIMED'});
  if(!anonRow)throw createApiError('No stored account data found for the specified anonymous session.',404,{code:'ANONYMOUS_ACCOUNT_NOT_FOUND'});
  if(targetRow&&JSON.parse(targetRow.body)?.profile)throw createApiError('Authenticated account already has a profile; specify a merge policy.',409,{code:'TARGET_ACCOUNT_NOT_EMPTY'});
  const anonState=await loadAccount(env.DB,anonId);
  anonState.revision=(targetRow?.revision||0)+1;
  await saveAccount(env.DB,identity,anonState,targetRow?.revision||0,{key:'claim-'+anonId,digest:'claim',action:'claim_anonymous',claimSource:{userId:anonId,revision:anonRow.revision}});
  const clearSecure=url.protocol==='https:'?'; Secure':'';
  return ctx.json({claimed:true,fromAnonymousId:anonId,toUserId:identity,revision:anonState.revision},200,{'Set-Cookie':`coach_uid=; Path=/; Max-Age=0; HttpOnly${clearSecure}; SameSite=Lax`});
 }

 if(request.method==='POST'&&url.pathname==='/v1/devices/push-token'){
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=JSON.parse(await requestJson(request));
  return ctx.json(await registerPushToken(env.DB,user,body));
 }

 if(request.method==='DELETE'&&url.pathname==='/v1/devices/push-token'){
  const qDeviceId=url.searchParams.get('deviceId');
  let body={deviceId:qDeviceId};
  if(!qDeviceId){
   const rawBody=await request.text();
   if(rawBody.trim())body=JSON.parse(rawBody);
  }
  return ctx.json(await deletePushToken(env.DB,user,body));
 }

 if(request.method==='POST'&&url.pathname==='/v1/support/feedback'){
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=JSON.parse(await requestJson(request));
  const category=String(body?.category||'').trim().slice(0,60);
  const message=String(body?.message||'').trim();
  if(!category||!message||message.length>2000)throw createApiError('Support feedback requires a valid category and message (1..2000 characters).',400,{code:'INVALID_SUPPORT_FEEDBACK'});
  const ticketId=`tkt_${crypto.randomUUID()}`;
  const now=isoNow();
  const diagnostics=body?.includeDiagnostics?{foodOrExerciseId:body.foodOrExerciseId||null,appVersion:body.appVersion||null,platform:body.platform||null,locale:body.locale||null,engineVersion:body.engineVersion||'0.14.0',lastRequestId:body.lastRequestId||null}:null;
  await env.DB.prepare('INSERT INTO coaching_support_tickets(ticket_id,user_id,category,message,diagnostics_json,created_at) VALUES(?,?,?,?,?,?)').bind(ticketId,user,category,message,diagnostics?JSON.stringify(diagnostics):null,now).run();
  return ctx.json({ticketId,receivedAt:now},201);
 }

 if(request.method==='POST'&&url.pathname==='/v1/profile/avatar'){
  requireVerifiedAccount(auth);
  return ctx.json(await uploadProfileAvatar(request,env,env.DB,user,url.origin));
 }

 if(request.method==='DELETE'&&url.pathname==='/v1/profile/avatar'){
  requireVerifiedAccount(auth);
  return ctx.json(await deleteProfileAvatar(env,env.DB,user));
 }

 if(request.method==='POST'&&url.pathname==='/v1/profile/clinical-preview'){
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  if(await ctx.isHealthConsentWithdrawn())return ctx.error('Active health_data_processing consent is required to preview clinical plan settings.',403,{code:'HEALTH_CONSENT_REQUIRED'});
  const s=await ctx.getAccount();
  const tz=s.profile?.timezone||'Africa/Cairo';
  const currDate=localDate(clockNow(),tz);
  const body=JSON.parse(await requestJson(request));
  const ent=await resolveEntitlements(env.DB,s,user,currDate,env);
  const resolvedPro=env?.ENFORCE_PRO_ENTITLEMENTS!=='true'||ent.tier==='pro';
  return ctx.json(previewClinicalProfile({...s,_resolvedProTier:resolvedPro},body));
 }

 if(request.method==='GET'&&url.pathname==='/v1/account/consents'){
  return ctx.json({items:await listUserConsents(env.DB,user)});
 }

 if(request.method==='GET'&&url.pathname==='/v1/account/export'){
  const [mediaRefs,entitlements]=await Promise.all([
   exportSignedMediaRefs(env.DB,env,user,url.origin),
   resolveEntitlements(env.DB,null,user,null,env)
  ]);
  const exported=await exportFullAccountData(env.DB,user,{
   signedAvatarUrl:mediaRefs.avatarUrl,
   signedProgressPhotos:mediaRefs.progressPhotos,
   entitlements
  });
  return ctx.json(exported);
 }

 if((request.method==='POST'||request.method==='DELETE')&&url.pathname==='/v1/account/delete'){
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=JSON.parse(await requestJson(request));
  if(body?.confirm!==true)throw createApiError('Permanent account deletion requires confirm: true.',400,{code:'DELETE_CONFIRMATION_REQUIRED'});
  const mediaKeys=await collectUserMediaKeys(env.DB,user,env);
  let appleEnc=null;
  try{
   const row=await env.DB.prepare("SELECT apple_refresh_token_enc FROM coaching_oauth_identities WHERE user_id=? AND provider='apple' AND apple_refresh_token_enc IS NOT NULL LIMIT 1").bind(user).first();
   appleEnc=row?.apple_refresh_token_enc||null;
  }catch{}
  await recordTrialTombstones(env.DB,user);
  const res=await deleteFullAccountData(env.DB,user);
  const [mediaPurge,appleRevoke]=await Promise.all([
   purgeMediaKeys(env,mediaKeys),
   revokeAppleTokenOnDelete(null,env,user,appleEnc)
  ]);
  return ctx.json({...res,appleTokenRevoked:appleRevoke.revoked,mediaObjectsDeleted:mediaPurge.objectsDeleted});
 }

 if(request.method==='POST'&&url.pathname==='/v1/account/consents'){
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=JSON.parse(await requestJson(request));
  const nowIso=new Date().toISOString();
  if(Array.isArray(body?.items)){
   if(body.items.length<1||body.items.length>10)throw createApiError('Consent items batch must contain between 1 and 10 entries.',400,{code:'INVALID_CONSENT_PAYLOAD'});
   const stmts=[];
   const recorded=[];
   for(const item of body.items){
    if(!item||typeof item.consentType!=='string'||typeof item.version!=='string'||typeof item.accepted!=='boolean')throw createApiError('Consent payload requires string consentType, string version, and boolean accepted.',400,{code:'INVALID_CONSENT_PAYLOAD'});
    const ct=item.consentType.slice(0,60),ver=item.version.slice(0,30);
    stmts.push(env.DB.prepare('INSERT OR REPLACE INTO coaching_account_consents(user_id,consent_type,version,accepted,at) VALUES(?,?,?,?,?)').bind(user,ct,ver,item.accepted?1:0,nowIso));
    recorded.push({consentType:ct,version:ver,accepted:item.accepted,at:nowIso,recordedAt:nowIso});
   }
   await env.DB.batch(stmts);
   return ctx.json({items:recorded,consents:recorded,recordedAt:nowIso});
  }
  if(!body||typeof body.consentType!=='string'||typeof body.version!=='string'||typeof body.accepted!=='boolean')throw createApiError('Consent payload requires string consentType, string version, and boolean accepted.',400,{code:'INVALID_CONSENT_PAYLOAD'});
  await env.DB.prepare('INSERT OR REPLACE INTO coaching_account_consents(user_id,consent_type,version,accepted,at) VALUES(?,?,?,?,?)').bind(user,body.consentType.slice(0,60),body.version.slice(0,30),body.accepted?1:0,nowIso).run();
  return ctx.json({consentType:body.consentType,version:body.version,accepted:body.accepted,at:nowIso,recordedAt:nowIso});
 }

 if(request.method==='POST'&&url.pathname==='/v1/account/backfill'){
  const res=await backfillAccountToNormalizedTables(env.DB,user);
  return ctx.json(res);
 }

 return null;
}

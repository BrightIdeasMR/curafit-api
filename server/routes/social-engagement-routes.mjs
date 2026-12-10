import {syncAndEvaluateBadges,acknowledgeBadges} from '../badges.mjs';
import {
 listPublicChallenges,
 joinPublicChallenge,
 getPublicChallengeProgress,
 createFriendChallenge,
 joinFriendChallenge,
 listFriendChallenges,
 getFriendChallengeDetail,
 cheerFriendChallenge,
 leaveFriendChallenge,
 blockFriendChallengeUser,
 createPrivateCircle,
 joinPrivateCircle,
 listPrivateCircles,
 getPrivateCircleFeed,
 cheerPrivateCircle,
 leavePrivateCircle,
 blockPrivateCircleUser,
 getOrCreateReferralCode,
 redeemReferralCode
} from '../social-challenges.mjs';
import {clockNow} from '../clock.mjs';
import {requestJson} from '../http.mjs';
import {decodePathParam,requireVerifiedAccount} from './route-context.mjs';

export async function handleSocialAndEngagementRoutes(ctx){
 const {request,env,url,auth,user}=ctx;

 // Pure-D1 routes (no loadAccount)
 if(request.method==='POST'&&url.pathname==='/v1/badges/ack'){
  const rawAck=request.body?await requestJson(request).catch(e=>{if(e?.code==='EMPTY_BODY')return '';throw e;}):'';
  if(rawAck.trim()&&!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=rawAck.trim()?JSON.parse(rawAck):{};
  return ctx.json(await acknowledgeBadges(env.DB,user,body?.badgeIds||null));
 }

 if(request.method==='POST'&&url.pathname==='/v1/challenges/friends/join'){
  requireVerifiedAccount(auth);
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=JSON.parse(await requestJson(request));
  return ctx.json(await joinFriendChallenge(env.DB,user,body,clockNow()));
 }

 if(request.method==='GET'&&url.pathname==='/v1/challenges/friends'){
  requireVerifiedAccount(auth);
  return ctx.json(await listFriendChallenges(env.DB,user));
 }

 if(url.pathname.startsWith('/v1/challenges/friends/')){
  const fcRest=url.pathname.slice('/v1/challenges/friends/'.length);
  const fcActionMatch=fcRest.match(/^([^/]+)\/(leave|block)$/);
  if(fcActionMatch&&request.method==='POST'){
   requireVerifiedAccount(auth);
   const fcId=decodePathParam(fcActionMatch[1]);
   const fcOp=fcActionMatch[2];
   if(fcOp==='leave')return ctx.json(await leaveFriendChallenge(env.DB,user,fcId));
   if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
   const body=JSON.parse(await requestJson(request));
   return ctx.json(await blockFriendChallengeUser(env.DB,user,fcId,body));
  }
  if(request.method==='GET'&&!fcRest.includes('/')){
   requireVerifiedAccount(auth);
   return ctx.json(await getFriendChallengeDetail(env.DB,env,url.origin,user,decodePathParam(fcRest),clockNow()));
  }
  const fcCheerMatch=fcRest.match(/^([^/]+)\/cheer$/);
  if(fcCheerMatch&&request.method==='POST'){
   requireVerifiedAccount(auth);
   if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
   const body=JSON.parse(await requestJson(request));
   const s=await ctx.getAccount();
   return ctx.json(await cheerFriendChallenge(env.DB,env,s,user,decodePathParam(fcCheerMatch[1]),body,clockNow()));
  }
 }

 if(request.method==='POST'&&url.pathname==='/v1/circles'){
  requireVerifiedAccount(auth);
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=JSON.parse(await requestJson(request));
  return ctx.json(await createPrivateCircle(env.DB,user,body),201);
 }

 if(request.method==='POST'&&url.pathname==='/v1/circles/join'){
  requireVerifiedAccount(auth);
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=JSON.parse(await requestJson(request));
  return ctx.json(await joinPrivateCircle(env.DB,user,body));
 }

 if(request.method==='GET'&&url.pathname==='/v1/circles'){
  requireVerifiedAccount(auth);
  return ctx.json(await listPrivateCircles(env.DB,user));
 }

 if(url.pathname.startsWith('/v1/circles/')){
  const cirRest=url.pathname.slice('/v1/circles/'.length);
  const cirMatch=cirRest.match(/^([^/]+)\/(feed|leave|block)$/);
  if(cirMatch){
   requireVerifiedAccount(auth);
   const cirId=decodePathParam(cirMatch[1]);
   const cirOp=cirMatch[2];
   if(cirOp==='feed'&&request.method==='GET')return ctx.json(await getPrivateCircleFeed(env.DB,env,url.origin,user,cirId,clockNow()));
   if(cirOp==='leave'&&request.method==='POST')return ctx.json(await leavePrivateCircle(env.DB,user,cirId));
   if(cirOp==='block'&&request.method==='POST'){
    if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
    const body=JSON.parse(await requestJson(request));
    return ctx.json(await blockPrivateCircleUser(env.DB,user,cirId,body));
   }
  }
  const cirCheerMatch=cirRest.match(/^([^/]+)\/cheer$/);
  if(cirCheerMatch&&request.method==='POST'){
   requireVerifiedAccount(auth);
   if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
   const body=JSON.parse(await requestJson(request));
   const s=await ctx.getAccount();
   return ctx.json(await cheerPrivateCircle(env.DB,env,s,user,decodePathParam(cirCheerMatch[1]),body,clockNow()));
  }
 }

 if(request.method==='GET'&&url.pathname==='/v1/referrals/code'){
  requireVerifiedAccount(auth);
  return ctx.json(await getOrCreateReferralCode(env.DB,user));
 }

 // Hydrated social/badges routes
 if(request.method==='GET'&&url.pathname==='/v1/badges'){
  const s=await ctx.getAccount();
  return ctx.json(await syncAndEvaluateBadges(env.DB,s,user,clockNow()));
 }

 if(request.method==='POST'&&url.pathname==='/v1/challenges/friends'){
  requireVerifiedAccount(auth);
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=JSON.parse(await requestJson(request));
  const s=await ctx.getAccount();
  return ctx.json(await createFriendChallenge(env.DB,env,s,user,body,clockNow()),201);
 }

 if(request.method==='GET'&&url.pathname==='/v1/challenges/public'){
  const s=await ctx.getAccount();
  return ctx.json(await listPublicChallenges(env.DB,s,user,clockNow()));
 }

 if(url.pathname.startsWith('/v1/challenges/')){
  const pubRest=url.pathname.slice('/v1/challenges/'.length);
  const joinMatch=pubRest.match(/^([^/]+)\/join$/);
  const progMatch=pubRest.match(/^([^/]+)\/progress$/);
  if(joinMatch&&request.method==='POST'){
   const rawJ=request.body?await requestJson(request).catch(e=>{if(e?.code==='EMPTY_BODY')return '';throw e;}):'';
   const body=rawJ.trim()?JSON.parse(rawJ):{};
   const s=await ctx.getAccount();
   return ctx.json(await joinPublicChallenge(env.DB,s,user,decodePathParam(joinMatch[1]),body,clockNow()),201);
  }
  if(progMatch&&request.method==='GET'){
   const s=await ctx.getAccount();
   return ctx.json(await getPublicChallengeProgress(env.DB,s,user,decodePathParam(progMatch[1]),clockNow()));
  }
 }

 if(request.method==='POST'&&url.pathname==='/v1/referrals/redeem'){
  requireVerifiedAccount(auth);
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))return ctx.error('Content-Type must be application/json.',415,{code:'UNSUPPORTED_MEDIA_TYPE'});
  const body=JSON.parse(await requestJson(request));
  const s=await ctx.getAccount();
  return ctx.json(await redeemReferralCode(env.DB,s,user,auth,body));
 }

 return null;
}

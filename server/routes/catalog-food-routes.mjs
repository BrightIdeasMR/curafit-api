import {catalog,regionForMuscle} from '../workouts.mjs';
import {enrichExercise,matchesExerciseQuery,enrichMuscleCatalog} from '../workouts-insights.mjs';
import {getPantryCatalog,getPantryAlternatives,lookupBarcode,lookupBarcodeIdentity,submitBarcode} from '../nutrition-tools.mjs';
import {getDiningOutOptions,applyDiningOutLog} from '../dining-out.mjs';
import {enrichDiaryEntryForRead} from '../food.mjs';
import {searchFoodCatalog,getFoodCatalogItem,getFoodCatalogManifest,calculatePreparedBeverageOrRecipe} from '../food-catalog.mjs';
import {resolveEntitlements,requireProOrConsumeQuota,checkProOrQuotaAvailable,incrementQuotaUsage,isoWeekKeyForDate} from '../subscriptions.mjs';
import {syncAndEvaluateBadges} from '../badges.mjs';
import {review} from '../coaching.mjs';
import {reconcileCoaching} from '../../coaching-journey.mjs';
import {canonicalCommandDigest,sha256Hex} from '../store.mjs';
import {clockNow} from '../clock.mjs';
import {cursor,requestJson} from '../http.mjs';
import {localDate,dateOffset,integer} from '../../coaching-shared.mjs';
import {
 SECURITY_HEADERS,
 decodePathParam,
 requireVerifiedAccount,
 checkEndpointIdempotency,
 saveAccountOrRevisionConflict
} from './route-context.mjs';

export async function handleCatalogAndFoodRoutes(ctx){
 const {request,env,url,reqId,auth,user,staticCacheHeaders}=ctx;

 if(request.method==='GET'&&url.pathname==='/v1/catalog/manifest'){
  const mTag=`W/"cat-manifest-${catalog.manifest.version}-${getFoodCatalogManifest().version}"`;
  if(request.headers.get('If-None-Match')===mTag)return new Response(null,{status:304,headers:{...SECURITY_HEADERS,...staticCacheHeaders(mTag),'X-Request-Id':reqId}});
  return ctx.json({...catalog.manifest,foodCatalog:getFoodCatalogManifest()},200,staticCacheHeaders(mTag));
 }

 if(request.method==='GET'&&url.pathname==='/v1/catalog/muscles'){
  const mTag=`W/"cat-muscles-${catalog.manifest.version}-v2"`;
  if(request.headers.get('If-None-Match')===mTag)return new Response(null,{status:304,headers:{...SECURITY_HEADERS,...staticCacheHeaders(mTag),'X-Request-Id':reqId}});
  return ctx.json(enrichMuscleCatalog(),200,staticCacheHeaders(mTag));
 }

 if(request.method==='GET'&&url.pathname==='/v1/exercises'){
  const q=(url.searchParams.get('q')||'').toLowerCase().slice(0,100),muscle=url.searchParams.get('muscle'),equipment=url.searchParams.get('equipment');
  const modality=url.searchParams.get('modality')||'',difficulty=url.searchParams.get('difficulty')||'';
  const implementsMaxRaw=url.searchParams.get('implementsMax');
  const implementsMax=implementsMaxRaw!=null&&implementsMaxRaw!==''?integer(implementsMaxRaw,1,2,'implementsMax'):null;
  const offset=cursor(url.searchParams.get('offset'),'offset');
  const eKey=await sha256Hex(`${catalog.manifest.version}|${q}|${muscle||''}|${equipment||''}|${modality}|${difficulty}|${implementsMax??''}|${offset}`);
  const eTag=`W/"cat-ex-${eKey.slice(0,16)}"`;
  if(request.headers.get('If-None-Match')===eTag)return new Response(null,{status:304,headers:{...SECURITY_HEADERS,...staticCacheHeaders(eTag),'X-Request-Id':reqId}});
  const found=catalog.exercises.filter(e=>
   matchesExerciseQuery(e,q)&&
   (!muscle||e.muscles.some(m=>m.muscle_id===muscle||regionForMuscle(m.muscle_id)===muscle))&&
   (!equipment||e.equipment.some(x=>x.equipment_id===equipment))&&
   (!modality||e.modality===modality)&&
   (!difficulty||e.difficulty===difficulty)&&
   (implementsMax==null||(e.implementsNeeded??0)<=implementsMax)
  );
  return ctx.json({total:found.length,items:found.slice(offset,offset+30).map(e=>enrichExercise(e,env)),nextOffset:offset+30<found.length?offset+30:null},200,staticCacheHeaders(eTag));
 }

 if(request.method==='GET'&&url.pathname.startsWith('/v1/exercises/')){
  const e=catalog.exercises.find(ex=>ex.id===decodePathParam(url.pathname.slice(14)));
  return e?ctx.json(enrichExercise(e,env),200,staticCacheHeaders(`W/"cat-ex-id-${catalog.manifest.version}-${e.id}"`)):ctx.error('Exercise not found in catalog.',404,{code:'EXERCISE_NOT_FOUND'});
 }

 if(request.method==='GET'&&url.pathname==='/v1/pantry/catalog'){
  const pTag=`W/"cat-pantry-${getFoodCatalogManifest().version}"`;
  if(request.headers.get('If-None-Match')===pTag)return new Response(null,{status:304,headers:{...SECURITY_HEADERS,...staticCacheHeaders(pTag),'X-Request-Id':reqId}});
  return ctx.json(getPantryCatalog(),200,staticCacheHeaders(pTag));
 }

 // IMPORTANT: Register specific /v1/foods/* routes BEFORE generic /v1/foods/{id}
 if(request.method==='GET'&&url.pathname==='/v1/foods/recent'){
  const daysWindow=url.searchParams.get('days')==null?14:integer(url.searchParams.get('days'),1,90,'days');
  const limit=url.searchParams.get('limit')==null?30:integer(url.searchParams.get('limit'),1,100,'limit');
  const acc=await ctx.getAccount({windowDays:daysWindow+1,slices:['food','recipes']});
  const tzAcc=acc.profile?.timezone||'Africa/Cairo';
  const todayAcc=localDate(clockNow(),tzAcc);
  const sinceDate=dateOffset(todayAcc,-(daysWindow-1));
  const validRecipeIds=new Set((acc.customRecipes||[]).map(r=>r.id));
  const dedup=new Map();
  const recentEntries=(acc.foodEntries||[]).filter(e=>e.date&&e.date>=sinceDate&&e.date<=todayAcc&&(!e.recipeId||validRecipeIds.has(e.recipeId))).slice().sort((a,b)=>String(b.at||b.date).localeCompare(String(a.at||a.date)));
  for(const e of recentEntries){
   const enrichedEntry=enrichDiaryEntryForRead(e);
   const firstIng=enrichedEntry.snapshot?.ingredients?.[0];
   const dedupKey=e.barcode?`barcode:${e.barcode}`:e.recipeId?`recipe:${e.recipeId}`:e.mealId?`meal:${e.mealId}`:firstIng?.key?`ing:${firstIng.key}`:`manual:${String(enrichedEntry.snapshot?.name||'').toLowerCase()}`;
   const existing=dedup.get(dedupKey);
   if(existing){existing.logCount+=1;continue;}
   const isGrams=e.source==='ingredient'&&firstIng?.unit!=='reference'||(e.source==='recipe'&&e.recipeUnit==='grams')||e.source==='barcode';
   const isServings=(e.source==='ingredient'&&firstIng?.unit==='reference')||(e.source==='recipe'&&e.recipeUnit!=='grams')||e.source==='planned';
   dedup.set(dedupKey,{
    foodId:firstIng?.food_id||firstIng?.key||null,
    key:firstIng?.key||null,
    barcode:e.barcode||null,
    recipeId:e.recipeId||null,
    name:enrichedEntry.snapshot?.name||'',
    ...(enrichedEntry.snapshot?.name_en?{nameEn:enrichedEntry.snapshot.name_en}:{}),
    source:e.source,
    grams:isGrams&&e.quantity!=null?Number(e.quantity):null,
    servings:isServings&&e.quantity!=null?Number(e.quantity):null,
    lastLoggedDate:e.date,
    lastLoggedAt:e.at||`${e.date}T12:00:00.000Z`,
    lastSlot:e.slot,
    lastQuantity:e.quantity,
    logCount:1,
    snapshot:enrichedEntry.snapshot,
    macroSnapshot:enrichedEntry.snapshot
   });
  }
  const items=[...dedup.values()].sort((a,b)=>b.logCount-a.logCount||String(b.lastLoggedAt).localeCompare(String(a.lastLoggedAt))).slice(0,limit);
  return ctx.json({total:items.length,days:daysWindow,items});
 }

 if(request.method==='GET'&&url.pathname==='/v1/foods/favorites'){
  const offset=cursor(url.searchParams.get('offset'),'offset');
  const limit=url.searchParams.get('limit')==null?40:integer(url.searchParams.get('limit'),1,100,'limit');
  const acc=await ctx.getAccount({slices:['recipes','favorites']});
  const regionAcc=acc.profile?.region||null;
  const recipeById=new Map((acc.customRecipes||[]).map(r=>[r.id,r]));
  const scaleMetrics=(base,factor)=>{
   if(!base||typeof base!=='object'||!Number.isFinite(factor)||factor<=0)return null;
   const out={};
   for(const k of ['energy','protein','carbs','fat','fiber','sodium','saturated','sugars']){
    if(base[k]==null){out[k]=null;continue;}
    const v=Number(base[k]);
    out[k]=Number.isFinite(v)?Math.round(v*factor*10)/10:null;
   }
   return out;
  };
  const all=(acc.foodFavorites||[]).map(fav=>{
   const recipeRef=fav.recipeId||fav.kind==='recipe'?recipeById.get(fav.recipeId||fav.key):null;
   if(recipeRef){
    const servings=fav.servings!=null&&Number(fav.servings)>0?Number(fav.servings):1;
    const grams=fav.grams!=null&&Number(fav.grams)>0?Number(fav.grams):null;
    const valuesPer100g=recipeRef.per100g||recipeRef.valuesPer100g||fav.valuesPer100g||null;
    const scaledValues=grams!=null&&valuesPer100g?scaleMetrics(valuesPer100g,grams/100):scaleMetrics(recipeRef.perServing||recipeRef.totals||valuesPer100g,servings);
    return {...fav,name:fav.name||recipeRef.name,valuesPer100g,grams,servings,scaledValues,nutrientBasis:grams!=null?'per_100g':'per_serving'};
   }
   const catLookup=(fav.kind==='ingredient'||(!fav.barcode&&!fav.recipeId&&(fav.foodId||fav.key)))?getFoodCatalogItem(fav.foodId||fav.key,{region:regionAcc}):null;
   const valuesPer100g=catLookup?.values_per_100g||catLookup?.valuesPer100g||fav.valuesPer100g||fav.nutrients||null;
   const grams=fav.grams!=null&&Number(fav.grams)>0?Number(fav.grams):(fav.servingGrams!=null&&Number(fav.servingGrams)>0?Number(fav.servingGrams):(catLookup?.serving_grams!=null?Number(catLookup.serving_grams):100));
   const servings=fav.servings!=null&&Number(fav.servings)>0?Number(fav.servings):null;
   const scaledValues=fav.snapshot?.totals?fav.snapshot.totals:(valuesPer100g?scaleMetrics(valuesPer100g,grams/100):null);
   return {...fav,valuesPer100g,grams,servings,scaledValues,nutrientBasis:'per_100g'};
  });
  return ctx.json({total:all.length,offset,limit,nextOffset:offset+limit<all.length?offset+limit:null,items:all.slice(offset,offset+limit)});
 }

 if(request.method==='GET'&&url.pathname.startsWith('/v1/foods/barcode-identity/')){
  const ean=decodePathParam(url.pathname.slice('/v1/foods/barcode-identity/'.length));
  return ctx.json(await lookupBarcodeIdentity(env.DB,ean,env));
 }

 if(request.method==='GET'&&url.pathname.startsWith('/v1/foods/barcode/')){
  // Barcode scanner is Free Forever (0 D1 quota overhead).
  const ean=decodePathParam(url.pathname.slice('/v1/foods/barcode/'.length));
  return ctx.json(await lookupBarcode(env.DB,env,ean,user));
 }

 if(request.method==='POST'&&url.pathname==='/v1/foods/barcode'){
  requireVerifiedAccount(auth);
  const {errorResponse,body}=await ctx.readJson();
  if(errorResponse)return errorResponse;
  return ctx.json(await submitBarcode(env.DB,user,body),201);
 }

 if(request.method==='GET'&&url.pathname==='/v1/foods'){
  const q=(url.searchParams.get('q')||'').trim().slice(0,100);
  const scope=url.searchParams.get('scope')||'all';
  const includeEstimated=url.searchParams.get('includeEstimated')==='true'||url.searchParams.get('status')==='published';
  const offset=cursor(url.searchParams.get('offset'),'offset');
  const limit=url.searchParams.get('limit')==null?40:integer(url.searchParams.get('limit'),1,100,'limit');
  const kind=url.searchParams.get('kind')||null;
  const category=url.searchParams.get('category')||null;
  const region=url.searchParams.get('region')||null;
  const res=await searchFoodCatalog({q,scope,includeEstimated,offset,limit,kind,category,region,db:env.DB});
  return ctx.json(res);
 }

 if(request.method==='POST'&&url.pathname==='/v1/foods/calculate'){
  const {errorResponse,body}=await ctx.readJson();
  if(errorResponse)return errorResponse;
  return ctx.json(calculatePreparedBeverageOrRecipe(body));
 }

 if(request.method==='GET'&&url.pathname.startsWith('/v1/foods/')){
  const id=decodePathParam(url.pathname.slice(10));
  const region=url.searchParams.get('region')||null;
  const item=await getFoodCatalogItem(id,{region,db:env.DB});
  return item?ctx.json(item):ctx.error('Food item not found.',404,{code:'FOOD_NOT_FOUND'});
 }

 if(request.method==='GET'&&url.pathname==='/v1/beverages'){
  const q=(url.searchParams.get('q')||'').trim().slice(0,100);
  const includeEstimated=url.searchParams.get('includeEstimated')==='true';
  const offset=cursor(url.searchParams.get('offset'),'offset');
  const limit=url.searchParams.get('limit')==null?40:integer(url.searchParams.get('limit'),1,100,'limit');
  const region=url.searchParams.get('region')||null;
  const res=await searchFoodCatalog({q,scope:'beverages',includeEstimated,offset,limit,region,db:env.DB});
  return ctx.json(res);
 }

 if(request.method==='GET'&&url.pathname==='/v1/nutrition/dining-out-options'){
  if(await ctx.isHealthConsentWithdrawn())return ctx.error('Active health_data_processing consent is required for clinical dining-out guidance.',403,{code:'HEALTH_CONSENT_REQUIRED'});
  const s=await ctx.getAccount({slices:['plans','food']});
  const currDate=localDate(clockNow(),s.profile?.timezone||'Africa/Cairo');
  const ent=await resolveEntitlements(env.DB,s,user,currDate,env);
  return ctx.json(getDiningOutOptions(s,{
   date:url.searchParams.get('date')||currDate,
   category:url.searchParams.get('category')||'grill',
   isPro:ent.tier==='pro',
   enforcePro:env?.ENFORCE_PRO_ENTITLEMENTS==='true'
  }));
 }

 if(request.method==='POST'&&url.pathname==='/v1/nutrition/dining-out-log'){
  if(await ctx.isHealthConsentWithdrawn())return ctx.error('Active health_data_processing consent is required for clinical dining-out logging and rebalancing.',403,{code:'HEALTH_CONSENT_REQUIRED'});
  const {errorResponse,body}=await ctx.readJson();
  if(errorResponse)return errorResponse;
  const dDigest=await canonicalCommandDigest({action:'dining_out_log',payload:body});
  const headerDKey=request.headers.get('Idempotency-Key');
  const dReplay=await checkEndpointIdempotency(env.DB,user,headerDKey,dDigest,reqId,201);
  if(dReplay)return dReplay;
  const s=await ctx.getAccount();
  const next=structuredClone(s);
  const logged=applyDiningOutLog(next,body);
  if(env?.ENFORCE_PRO_ENTITLEMENTS==='true'&&body.rebalanceRestOfDay===true){
   await requireProOrConsumeQuota(env.DB,s,user,{feature:'dining_out_concierge'},env);
  }
  review(next);
  if(next.lastReview)next.lastReview.auto=true;
  reconcileCoaching(next,clockNow());
  next.revision=s.revision+1;
  const dKey=(headerDKey&&headerDKey.trim())||`dining-${crypto.randomUUID()}`;
  const baseResp={revision:next.revision,...logged};
  await saveAccountOrRevisionConflict(env.DB,user,next,s.revision,{key:dKey,digest:dDigest,action:'dining_out_log',payload:body,previousState:s,responseOverride:{...baseResp,newlyUnlockedBadges:[]}});
  const badgeEval=await syncAndEvaluateBadges(env.DB,next,user,clockNow()).catch(()=>({newlyUnlockedBadges:[]}));
  return ctx.json({...baseResp,newlyUnlockedBadges:badgeEval.newlyUnlockedBadges},201);
 }

 if(request.method==='POST'&&url.pathname==='/v1/pantry/alternatives'){
  const {errorResponse,body}=await ctx.readJson();
  if(errorResponse)return errorResponse;
  const s=await ctx.getAccount({slices:['plans','recipes']});
  const currDate=localDate(clockNow(),s.profile?.timezone||'Africa/Cairo');
  let pantryWeekKey=null,shouldConsumePantry=false;
  if(env?.ENFORCE_PRO_ENTITLEMENTS==='true'){
   pantryWeekKey=isoWeekKeyForDate(currDate);
   const pCheck=await checkProOrQuotaAvailable(env.DB,s,user,{feature:'pantry_finder_unlimited',quotaKey:'pantry_query',windowKey:pantryWeekKey,freeLimit:2},env);
   shouldConsumePantry=pCheck.needsConsume;
  }
  const pantryResult=getPantryAlternatives(s,body);
  if(shouldConsumePantry&&pantryWeekKey&&Array.isArray(pantryResult.items)&&pantryResult.items.length>0){
   await incrementQuotaUsage(env.DB,user,'pantry_query',pantryWeekKey);
  }
  return ctx.json(pantryResult);
 }

 return null;
}

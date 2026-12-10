import {build} from 'esbuild';
import {mkdir,rm,cp,writeFile,readFile} from 'node:fs/promises';
import path from 'node:path';

const RUNTIME_EVIDENCE_IDS=new Set(['fdc:1092','fdc:1091','fdc:1089']);
const CDN_ORIGIN_PREFIX_RE=/^https:\/\/pub-[a-z0-9]+\.r2\.dev\//i;
let _planningFoodIds=null;
async function getPlanningFoodIds(planningPath){
 if(_planningFoodIds)return _planningFoodIds;
 const lib=JSON.parse(await readFile(planningPath,'utf8'));
 _planningFoodIds=new Set(Object.values(lib.ingredients||{}).map(i=>i.food_id).filter(Boolean));
 return _planningFoodIds;
}

const slimRuntimeJsonPlugin={
 name:'slim-runtime-nutrition-json',
 setup(b){
  b.onLoad({filter:/planning-library\.json$/},async args=>{
   const raw=JSON.parse(await readFile(args.path,'utf8'));
   for(const ing of Object.values(raw.ingredients||{})){
    if(ing.nutrient_evidence){
     const slimEv={};
     for(const id of RUNTIME_EVIDENCE_IDS){
      if(ing.nutrient_evidence[id]?.value!=null)slimEv[id]={value:ing.nutrient_evidence[id].value};
     }
     ing.nutrient_evidence=slimEv;
    }
    delete ing.notes;
    delete ing.regional_basis;
    delete ing.clinical_enrichment;
   }
   return {contents:JSON.stringify(raw),loader:'json'};
  });
  b.onLoad({filter:/[\\/]data[\\/]index\.json$/},async args=>{
   const planningIds=await getPlanningFoodIds(path.join(path.dirname(args.path),'planning-library.json'));
   const raw=JSON.parse(await readFile(args.path,'utf8'));
   const slim=raw
    .filter(item=>planningIds.has(item.id)||Boolean(item.beverage))
    .map(item=>({
     id:item.id,
     name:item.name,
     english:item.english,
     names:item.names,
     name_presentation:item.name_presentation?{display_name:item.name_presentation.display_name,source_title:item.name_presentation.source_title}:undefined,
     status:item.status,
     source:item.source,
     kind:item.kind,
     beverage:item.beverage,
     state:item.state,
     categories:item.categories,
     consumer_categories:item.consumer_categories,
     basis:item.basis,
     basis_label:item.basis_label,
     quantity_basis:item.quantity_basis,
     volume_evidence:item.volume_evidence,
     portion_units:item.portion_units,
     macros:item.macros,
     is_noisy_usda:item.is_noisy_usda
    }));
   return {contents:JSON.stringify(slim),loader:'json'};
  });
  b.onLoad({filter:/[\\/]data[\\/]recipe_estimates\.json$/},async()=>({contents:'[]',loader:'json'}));
  b.onLoad({filter:/[\\/]data[\\/]exercises\.json$/},async args=>{
   const raw=JSON.parse(await readFile(args.path,'utf8'));
   const slim={
    ...raw,
    manifest:raw.manifest?{
     ...raw.manifest,
     mediaBaseUrl:raw.manifest.mediaBaseUrl?String(raw.manifest.mediaBaseUrl).replace(CDN_ORIGIN_PREFIX_RE,'/').replace(/\/+$/,''):undefined
    }:undefined,
    exercises:(raw.exercises||[]).map(ex=>{
     const copy={...ex};
     delete copy.description;
     delete copy.instructions;
     delete copy.license;
     delete copy.author;
     delete copy.upstreamId;
     delete copy.sourceId;
     delete copy.translationStatus;
     delete copy.reviewStatus;
     if(typeof copy.mediaUrl==='string')copy.mediaUrl=copy.mediaUrl.replace(CDN_ORIGIN_PREFIX_RE,'');
     if(typeof copy.thumbnailUrl==='string')copy.thumbnailUrl=copy.thumbnailUrl.replace(CDN_ORIGIN_PREFIX_RE,'');
     return copy;
    })
   };
   return {contents:JSON.stringify(slim),loader:'json'};
  });
  b.onLoad({filter:/[\\/]data[\\/]exercises-i18n\.json$/},async args=>{
   const raw=JSON.parse(await readFile(args.path,'utf8'));
   if(raw?.exercises){
    for(const meta of Object.values(raw.exercises)){
     if(typeof meta.mediaUrl==='string')meta.mediaUrl=meta.mediaUrl.replace(CDN_ORIGIN_PREFIX_RE,'');
     if(typeof meta.thumbnailUrl==='string')meta.thumbnailUrl=meta.thumbnailUrl.replace(CDN_ORIGIN_PREFIX_RE,'');
    }
   }
   return {contents:JSON.stringify(raw),loader:'json'};
  });
  b.onLoad({filter:/[\\/]data[\\/]food-portions-registry\.json$/},async args=>{
   const raw=JSON.parse(await readFile(args.path,'utf8'));
   for(const p of (raw.portionRegistry||[])){
    delete p.notes;
    delete p.source;
   }
   for(const a of (raw.portionArchetypes||[])){
    delete a.notes;
    delete a.source;
   }
   for(const y of (raw.cookingYields||[])){
    delete y.notes;
    delete y.source;
   }
   for(const r of Object.values(raw.regionalOverrides||{})){
    delete r.notes;
   }
   return {contents:JSON.stringify(raw),loader:'json'};
  });
  b.onLoad({filter:/[\\/]data[\\/]clinical-nutrition-matrix-v6\.json$/},async args=>{
   const raw=JSON.parse(await readFile(args.path,'utf8'));
   const slimConditions={};
   for(const [k,c] of Object.entries(raw.conditions||{})){
    slimConditions[k]={
     key:c.key,
     displayName:c.displayName,
     category:c.category,
     hardContraindicatedFoodKeys:c.hardContraindicatedFoodKeys,
     softLimitFoodKeys:c.softLimitFoodKeys,
     preferredFoodKeys:c.preferredFoodKeys,
     planningContraindicatedKeys:c.planningContraindicatedKeys,
     dailyNutrientBounds:c.dailyNutrientBounds,
     blockedDiets:c.blockedDiets,
     cautionDiets:c.cautionDiets,
     recommendedDiets:c.recommendedDiets,
     mealFrequencyRule:c.mealFrequencyRule?{
      meals_per_day_min:c.mealFrequencyRule.meals_per_day_min,
      meals_per_day_max:c.mealFrequencyRule.meals_per_day_max,
      max_fasting_hours:c.mealFrequencyRule.max_fasting_hours,
      pre_sleep_cutoff_hours:c.mealFrequencyRule.pre_sleep_cutoff_hours
     }:null
    };
   }
   const slim={
    schemaVersion:raw.schemaVersion,
    conditions:slimConditions,
    lifeStageModifiers:raw.lifeStageModifiers,
    highAcuityTriggers:(raw.highAcuityTriggers||[]).map(t=>({
     triggerId:t.triggerId,
     triggerType:t.triggerType,
     requiresSpecialistReview:t.requiresSpecialistReview,
     selfGuidedPlanAllowed:t.selfGuidedPlanAllowed,
     specialistReferral:t.specialistReferral
    }))
   };
   return {contents:JSON.stringify(slim),loader:'json'};
  });
 }
};

await rm('dist',{recursive:true,force:true});
await mkdir('dist/server',{recursive:true});
await build({entryPoints:['server/worker.mjs'],outfile:'dist/server/index.js',bundle:true,format:'esm',platform:'browser',external:['node:async_hooks'],target:'es2022',charset:'utf8',minify:true,plugins:[slimRuntimeJsonPlugin]});
await build({entryPoints:['server/cloudflare-entry.mjs'],outfile:'dist/server/cloudflare.js',bundle:true,format:'esm',platform:'browser',external:['node:async_hooks'],target:'es2022',charset:'utf8',minify:true,plugins:[slimRuntimeJsonPlugin]});
await cp('drizzle','dist/drizzle',{recursive:true});
await writeFile('dist/server/wrangler.json',JSON.stringify({name:'curafit-api',main:'index.js',compatibility_date:'2025-10-11',compatibility_flags:['nodejs_als'],d1_databases:[{binding:'DB',database_name:'coaching',database_id:'local',migrations_dir:'../drizzle'}]}));
console.log('Built CuraFit KMM API Worker and schema migrations (slimmed nutrition JSON runtime).');

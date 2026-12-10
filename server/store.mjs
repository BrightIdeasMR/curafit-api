import { clockNow, isoNow } from './clock.mjs';
import { empty, normalize } from './account-state.mjs';
import { localDate, dateOffset } from '../coaching-shared.mjs';
import { apiError } from '../coaching-error.mjs';

const reference = p => ({
  id: p.id,
  start_date: p.start_date,
  end_date: p.days.at(-1)?.date,
  created_at: p.created_at,
  effective_from: p.effective_from,
  energy: p.targets.energy,
  protein: p.targets?.protein ?? null,
  reason: p.changeReason || 'Initial plan',
  parent_id: p.parent_id
});

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(v => canonicalJson(v === undefined ? null : v)).join(',') + ']';
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const buf = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(buf)).map(x => x.toString(16).padStart(2, '0')).join('');
}

export async function canonicalCommandDigest(rawOrObj) {
  const obj = typeof rawOrObj === 'string' ? JSON.parse(rawOrObj) : rawOrObj;
  return await sha256Hex(canonicalJson(obj));
}

const SCHEMA_TABLE_NAMES = [
  'coaching_sync_outbox',
  'coaching_cases', 'coaching_feedback',
  'coaching_users', 'coaching_refresh_tokens',
  'coaching_activity_logs', 'coaching_body_measurements', 'coaching_food_favorites', 'coaching_grocery_checks', 'coaching_usage_quotas', 'coaching_streak_freezes',
  'coaching_custom_recipes', 'coaching_cardio_logs', 'coaching_cycle_logs',
  'coaching_food_days', 'coaching_flex_events', 'coaching_open_workout_sessions'
];
const SCHEMA_FLAGS_SQL = `SELECT (SELECT GROUP_CONCAT(name, ',') FROM sqlite_master WHERE type='table' AND name IN (${SCHEMA_TABLE_NAMES.map(n => `'${n}'`).join(',')})) AS names, (SELECT COUNT(*) FROM pragma_table_info('coaching_requests') WHERE name='created_at') AS req_created`;
let _schemaFlagsCache = new WeakMap();

export function resetSchemaFlagsCache() {
  _schemaFlagsCache = new WeakMap();
}

export async function getSchemaFlags(db) {
  if (db && typeof db === 'object') {
    const cached = _schemaFlagsCache.get(db);
    if (cached) return cached;
  }
  let row;
  try {
    row = await db.prepare(SCHEMA_FLAGS_SQL).first();
  } catch (error) {
    throw apiError('DATABASE_ERROR', 'Unable to verify storage schema.', { status: 503, retryable: true, cause: error });
  }
  const rawNames = typeof row?.names === 'string' ? row.names : (typeof row?.name === 'string' ? row.name : '');
  const present = new Set(rawNames ? rawNames.split(',') : []);
  const hasAll = list => list.every(t => present.has(t));
  const flags = {
    normalizedReady: present.has('coaching_sync_outbox'),
    coachingReady: hasAll(['coaching_cases', 'coaching_feedback']),
    nativeAuthReady: hasAll(['coaching_users', 'coaching_refresh_tokens']),
    extendedReady: hasAll(['coaching_activity_logs', 'coaching_body_measurements', 'coaching_food_favorites', 'coaching_grocery_checks', 'coaching_usage_quotas', 'coaching_streak_freezes']),
    wellnessReady: hasAll(['coaching_custom_recipes', 'coaching_cardio_logs', 'coaching_cycle_logs']),
    v2Ready: hasAll(['coaching_food_days', 'coaching_flex_events', 'coaching_open_workout_sessions']),
    requestsCreatedAtReady: Number(row?.req_created || 0) > 0
  };
  if (db && typeof db === 'object' && flags.normalizedReady && flags.coachingReady && flags.nativeAuthReady && flags.extendedReady && flags.wellnessReady && flags.v2Ready) {
    _schemaFlagsCache.set(db, flags);
  }
  return flags;
}

/**
 * Lightweight 1-query account revision & metadata check (used for 304 ETag fast paths,
 * `/v1/sync/changes`, and 409 conflict checks without hydrating 19 child tables).
 */
export async function loadAccountRevision(db, user) {
  const row = await db.prepare(
    "SELECT revision, json_extract(body, '$.profile.timezone') AS timezone, json_extract(body, '$.active_plan_id') AS active_plan_id FROM coaching_accounts WHERE user_id=? LIMIT 1"
  ).bind(user).first();
  if (!row) return { exists: false, revision: 0, timezone: 'Africa/Cairo', activePlanId: null };
  return {
    exists: true,
    revision: Number.isSafeInteger(row.revision) ? row.revision : 0,
    timezone: row.timezone || 'Africa/Cairo',
    activePlanId: row.active_plan_id || null
  };
}

const SLICE_ALIASES = {
  food: 'food',
  water: 'water',
  waterLogs: 'water',
  weight: 'weight',
  weights: 'weight',
  workout: 'workout',
  workoutLogs: 'workout',
  sessions: 'workout',
  checkins: 'checkins',
  coaching: 'coaching',
  activity: 'activity',
  measurements: 'measurements',
  favorites: 'favorites',
  freezes: 'freezes',
  grocery: 'grocery',
  recipes: 'recipes',
  cardio: 'cardio',
  cardioLogs: 'cardio',
  cycle: 'cycle',
  flex: 'flex',
  plan: 'plan',
  plans: 'plan'
};

function normalizeSliceSet(slices) {
  if (!slices) return null;
  const raw = slices instanceof Set ? [...slices] : (Array.isArray(slices) ? slices : (typeof slices === 'string' ? [slices] : []));
  if (!raw.length && !(slices instanceof Set || Array.isArray(slices))) return null;
  return new Set(raw.map(s => SLICE_ALIASES[s] || s));
}

export async function loadAccount(db, user, { windowDays = null, slices = null } = {}) {
  const sliceSet = normalizeSliceSet(slices);
  const wantSlice = name => !sliceSet || sliceSet.has(name);
  const coreOnly = Boolean(sliceSet && sliceSet.size === 1 && sliceSet.has('core'));

  const { normalizedReady, coachingReady, extendedReady, wellnessReady, v2Ready } = await getSchemaFlags(db);
  if (!normalizedReady || coreOnly) {
    const row = await db.prepare('SELECT revision,body FROM coaching_accounts WHERE user_id=?').bind(user).first();
    const parsed = row ? JSON.parse(row.body) : empty();
    if (Number.isSafeInteger(row?.revision)) parsed.revision = row.revision;
    const s = normalize(parsed);
    delete s._commitToken;
    delete s._normalizedStorage;
    return s;
  }

  const hasWindow = Number.isInteger(windowDays) && windowDays > 0;
  const windowCutoffUtc = hasWindow ? dateOffset(localDate(clockNow(), 'UTC'), -(windowDays + 1)) : null;

  const unionParts = [];
  const pushPart = (sliceName, sql, binds) => {
    unionParts.push({ sql: `SELECT '${sliceName}' AS slice, ${sql}`, binds });
  };
  const pushDatedPart = (sliceName, prefixSql, sortExpr, extraWhere = '') => {
    if (windowCutoffUtc) {
      pushPart(sliceName, `${sortExpr} AS sort_key, body FROM ${prefixSql} WHERE user_id=?${extraWhere ? ` AND ${extraWhere}` : ''} AND date>=?`, [user, windowCutoffUtc]);
    } else {
      pushPart(sliceName, `${sortExpr} AS sort_key, body FROM ${prefixSql} WHERE user_id=?${extraWhere ? ` AND ${extraWhere}` : ''}`, [user]);
    }
  };

  if (wantSlice('food')) pushDatedPart('foodEntries', 'coaching_food_entries', "date || ':' || entry_id", 'deleted=0');
  if (wantSlice('water')) pushDatedPart('waterLogs', 'coaching_water_logs', 'date');
  if (wantSlice('weight')) pushDatedPart('weights', 'coaching_weight_logs', 'date');
  if (wantSlice('workout')) {
    pushDatedPart('workoutLogs', 'coaching_workout_logs', "date || ':' || log_id", 'deleted=0');
    pushDatedPart('sessions', 'coaching_sessions', "date || ':' || session_id");
  }
  if (wantSlice('checkins')) pushDatedPart('checkins', 'coaching_checkins', 'date');
  if (coachingReady && wantSlice('coaching')) {
    pushPart('coachingCases', "date || ':' || case_id AS sort_key, body FROM coaching_cases WHERE user_id=?", [user]);
    pushPart('coachingFeedback', "date || ':' || feedback_id AS sort_key, body FROM coaching_feedback WHERE user_id=?", [user]);
  }
  if (extendedReady) {
    if (wantSlice('activity')) pushDatedPart('activityLogs', 'coaching_activity_logs', "date || ':' || log_id");
    if (wantSlice('measurements')) pushPart('bodyMeasurements', 'date AS sort_key, body FROM coaching_body_measurements WHERE user_id=?', [user]);
    if (wantSlice('favorites')) pushPart('foodFavorites', "created_at || ':' || favorite_id AS sort_key, body FROM coaching_food_favorites WHERE user_id=?", [user]);
    if (wantSlice('freezes')) pushPart('streakFreezes', 'date AS sort_key, date AS body FROM coaching_streak_freezes WHERE user_id=?', [user]);
    if (wantSlice('grocery')) {
      pushPart(
        'groceryChecks',
        "plan_id || ':' || ingredient_key AS sort_key, json_object('planId', plan_id, 'ingredientKey', ingredient_key, 'checked', checked, 'updatedAt', updated_at) AS body FROM coaching_grocery_checks WHERE user_id=?",
        [user]
      );
    }
  }
  if (wellnessReady) {
    if (wantSlice('recipes')) pushPart('customRecipes', "updated_at || ':' || id AS sort_key, payload_json AS body FROM coaching_custom_recipes WHERE user_id=?", [user]);
    if (wantSlice('cardio')) pushDatedPart('cardioLogs', 'coaching_cardio_logs', "date || ':' || id");
    if (wantSlice('cycle')) pushDatedPart('cycleLogs', 'coaching_cycle_logs', 'date');
  }
  if (v2Ready) {
    if (wantSlice('food')) pushDatedPart('foodLogs', 'coaching_food_days', 'date');
    if (wantSlice('flex')) pushDatedPart('flexEvents', 'coaching_flex_events', 'date');
    if (wantSlice('workout')) pushDatedPart('openWorkoutSessions', 'coaching_open_workout_sessions', "date || ':' || session_id");
  }
  if (wantSlice('plan')) {
    pushPart(
      'activePlan',
      "plan_id AS sort_key, body FROM coaching_plans WHERE user_id=? AND plan_id=(SELECT json_extract(body, '$.active_plan_id') FROM coaching_accounts WHERE user_id=?)",
      [user, user]
    );
  }

  const batchStmts = [db.prepare('SELECT revision,body FROM coaching_accounts WHERE user_id=?').bind(user)];
  const MAX_COMPOUND_TERMS = 4;
  for (let i = 0; i < unionParts.length; i += MAX_COMPOUND_TERMS) {
    const chunkSql = [];
    const chunkBinds = [];
    for (let j = i; j < Math.min(unionParts.length, i + MAX_COMPOUND_TERMS); j++) {
      chunkSql.push(unionParts[j].sql);
      chunkBinds.push(...unionParts[j].binds);
    }
    const unionSql = `${chunkSql.join('\nUNION ALL\n')}\nORDER BY slice, sort_key`;
    batchStmts.push(db.prepare(unionSql).bind(...chunkBinds));
  }

  let parsed;
  let preloadedActivePlan = null;
  try {
    const results = await db.batch(batchStmts);
    const snapshotRow = results[0]?.results?.[0];
    if (!snapshotRow) return empty();
    parsed = JSON.parse(snapshotRow.body);
    if (Number.isSafeInteger(snapshotRow.revision)) parsed.revision = snapshotRow.revision;

    if (parsed._normalizedStorage && unionParts.length > 0) {
      const tz = parsed?.profile?.timezone || 'Africa/Cairo';
      const exactWindowCutoff = hasWindow ? dateOffset(localDate(clockNow(), tz), -windowDays) : null;
      const buckets = Object.create(null);
      for (let rIdx = 1; rIdx < results.length; rIdx++) {
        for (const r of results[rIdx]?.results || []) {
          if (r.slice === 'activePlan') {
            preloadedActivePlan = JSON.parse(r.body);
            continue;
          }
          (buckets[r.slice] ||= []).push(r.body);
        }
      }

      const parseList = (key, trimByDate = false) => {
        const list = (buckets[key] || []).map(raw => JSON.parse(raw));
        return exactWindowCutoff && trimByDate ? list.filter(item => !item?.date || item.date >= exactWindowCutoff) : list;
      };

      const isSlimV2 = Number(parsed._normalizedStorageVersion || 0) >= 2;
      if (parsed._coachingStorage && wantSlice('coaching')) {
        if (!coachingReady) throw Error('Coaching storage migration is missing');
        parsed.coachingCases = parseList('coachingCases');
        parsed.coachingFeedback = parseList('coachingFeedback');
      }

      if (isSlimV2) {
        if (wantSlice('food')) {
          parsed.foodEntries = parseList('foodEntries', true);
          if (v2Ready) parsed.foodLogs = parseList('foodLogs', true);
        }
        if (wantSlice('water')) parsed.waterLogs = parseList('waterLogs', true);
        if (wantSlice('weight')) parsed.weights = parseList('weights', true);
        if (wantSlice('workout')) {
          parsed.workoutLogs = parseList('workoutLogs', true);
          parsed.sessions = parseList('sessions', true);
          if (v2Ready) parsed.openWorkoutSessions = parseList('openWorkoutSessions', true);
        }
        if (wantSlice('checkins')) parsed.checkins = parseList('checkins', true);
        if (extendedReady) {
          if (wantSlice('activity')) parsed.activityLogs = parseList('activityLogs', true);
          if (wantSlice('measurements')) parsed.bodyMeasurements = parseList('bodyMeasurements');
          if (wantSlice('favorites')) parsed.foodFavorites = parseList('foodFavorites').reverse();
          if (wantSlice('freezes')) parsed.streakFreezes = buckets.streakFreezes || [];
          if (wantSlice('grocery')) {
            parsed.groceryChecks = {};
            for (const raw of buckets.groceryChecks || []) {
              const g = JSON.parse(raw);
              parsed.groceryChecks[`${g.planId}:${g.ingredientKey}`] = {
                planId: g.planId,
                ingredientKey: g.ingredientKey,
                checked: Boolean(g.checked),
                updatedAt: g.updatedAt
              };
            }
          }
        }
        if (wellnessReady) {
          if (wantSlice('recipes')) parsed.customRecipes = parseList('customRecipes').reverse();
          if (wantSlice('cardio')) parsed.cardioLogs = parseList('cardioLogs', true);
          if (wantSlice('cycle')) parsed.cycleLogs = parseList('cycleLogs', true);
        }
        if (v2Ready && wantSlice('flex')) {
          parsed.flexEvents = parseList('flexEvents', true);
        }
      } else {
        const mergeBy = (field, bucketKey, idKey, trimByDate = false) => {
          const items = parseList(bucketKey, trimByDate);
          if (!items.length) return;
          const map = new Map((parsed[field] || []).map(x => [x[idKey], x]));
          for (const item of items) map.set(item[idKey], item);
          parsed[field] = [...map.values()];
        };
        mergeBy('foodEntries', 'foodEntries', 'id', true);
        mergeBy('waterLogs', 'waterLogs', 'date', true);
        mergeBy('weights', 'weights', 'date', true);
        mergeBy('workoutLogs', 'workoutLogs', 'id', true);
        mergeBy('sessions', 'sessions', 'id', true);
        mergeBy('checkins', 'checkins', 'date', true);
        mergeBy('activityLogs', 'activityLogs', 'id', true);
        mergeBy('bodyMeasurements', 'bodyMeasurements', 'date');
        if ((buckets.foodFavorites || []).length && !(parsed.foodFavorites || []).length) {
          parsed.foodFavorites = parseList('foodFavorites').reverse();
        }
        if ((buckets.streakFreezes || []).length) {
          parsed.streakFreezes = [...new Set([...(parsed.streakFreezes || []), ...buckets.streakFreezes])].sort();
        }
        if ((buckets.groceryChecks || []).length) {
          parsed.groceryChecks ||= {};
          for (const raw of buckets.groceryChecks) {
            const g = JSON.parse(raw);
            const key = `${g.planId}:${g.ingredientKey}`;
            const existing = parsed.groceryChecks[key];
            if (!existing || !existing.updatedAt || String(g.updatedAt || '') >= String(existing.updatedAt || '')) {
              parsed.groceryChecks[key] = {
                planId: g.planId,
                ingredientKey: g.ingredientKey,
                checked: Boolean(g.checked),
                updatedAt: g.updatedAt
              };
            }
          }
        }
        if ((buckets.customRecipes || []).length) {
          const map = new Map((parsed.customRecipes || []).map(x => [x.id, x]));
          for (const item of parseList('customRecipes').reverse()) map.set(item.id, item);
          parsed.customRecipes = [...map.values()];
        }
        mergeBy('cardioLogs', 'cardioLogs', 'id', true);
        mergeBy('cycleLogs', 'cycleLogs', 'date', true);
        mergeBy('foodLogs', 'foodLogs', 'date', true);
        mergeBy('flexEvents', 'flexEvents', 'date', true);
        mergeBy('openWorkoutSessions', 'openWorkoutSessions', 'id', true);
      }
    }
  } catch (error) {
    throw apiError('ACCOUNT_SNAPSHOT_READ_FAILED', 'Unable to load account records; no changes were made.', { status: 503, retryable: true, cause: error });
  }

  const s = normalize(parsed);
  const PERSISTED_INTERNAL_KEYS = new Set(['_commitToken', '_normalizedStorage', '_normalizedStorageVersion', '_coachingStorage']);
  for (const k of Object.keys(s)) {
    if (k.startsWith('_') && !PERSISTED_INTERNAL_KEYS.has(k)) delete s[k];
  }
  delete s._commitToken;
  delete s._normalizedStorage;

  if (wantSlice('plan')) {
    if (preloadedActivePlan && s.active_plan_id && !s.plans.some(p => p.id === s.active_plan_id)) {
      s.plans = [preloadedActivePlan];
    }
    const cache = new Map(s.plans.map(p => [p.id, p]));
    const findPlan = async id => {
      if (cache.has(id)) return cache.get(id);
      const r = await db.prepare('SELECT body FROM coaching_plans WHERE user_id=? AND plan_id=?').bind(user, id).first();
      const plan = r ? JSON.parse(r.body) : null;
      cache.set(id, plan);
      return plan;
    };
    if (s.active_plan_id && !s.plans.some(p => p.id === s.active_plan_id)) {
      const plan = await findPlan(s.active_plan_id);
      if (!plan) throw apiError('PLAN_LOAD_FAILED', 'Unable to load saved nutrition plan.', { status: 503, retryable: true });
      s.plans = [plan];
    }
    for (const plan of s.plans) {
      for (const day of plan.days) {
        if (day.targets) continue;
        let ancestor = plan;
        const seen = new Set();
        while (ancestor?.parent_id && ancestor.effective_from > day.date && !seen.has(ancestor.id) && seen.size < 32) {
          seen.add(ancestor.id);
          ancestor = await findPlan(ancestor.parent_id);
        }
        day.targets = structuredClone(ancestor?.days.find(d => d.date === day.date)?.targets || ancestor?.targets || plan.targets);
      }
    }
    const refs = new Map(s.planRefs.map(p => [p.id, p]));
    for (const p of s.plans) refs.set(p.id, reference(p));
    s.planRefs = [...refs.values()];
  }
  return s;
}

export function deriveSyncDeltas(state, action, payload = {}, nowIso = isoNow(), previousState = {}) {
  const deltas = [];
  const collections = [
    ['foodEntries', 'food_entry', 'id'], ['foodLogs', 'food_day', 'date'], ['waterLogs', 'water_log', 'date'],
    ['weights', 'weight_log', 'date'], ['workoutLogs', 'workout_log', 'id'], ['sessions', 'workout_session', 'id'],
    ['checkins', 'recovery_checkin', 'date'], ['activityLogs', 'activity_log', 'id'],
    ['coachingCases', 'coaching_case', 'id'], ['coachingFeedback', 'coaching_feedback', 'id'],
    ['foodFavorites', 'food_favorite', 'id'], ['bodyMeasurements', 'body_measurement', 'date'],
    ['customRecipes', 'custom_recipe', 'id'], ['cardioLogs', 'cardio_log', 'id'], ['cycleLogs', 'cycle_log', 'date'],
    ['flexEvents', 'flex_event', 'date'], ['openWorkoutSessions', 'open_workout_session', 'id']
  ];
  for (const [key, type, idKey] of collections) {
    const before = new Map((previousState[key] || []).map(x => [String(x[idKey]), x]));
    const after = new Map((state[key] || []).map(x => [String(x[idKey]), x]));
    for (const [id, item] of after) {
      if (canonicalJson(before.get(id)) !== canonicalJson(item)) deltas.push({ entityType: type, entityId: id, op: 'upsert', payload: item });
    }
    for (const [id] of before) {
      if (!after.has(id)) deltas.push({ entityType: type, entityId: id, op: 'delete', payload: { id, deletedAt: nowIso } });
    }
  }
  const roots = [
    ['profile', { profile: state.profile, preferences: state.preferences, onboarding: state.onboarding }, { profile: previousState.profile, preferences: previousState.preferences, onboarding: previousState.onboarding }],
    ['coaching_review', { lastReview: state.lastReview, adaptations: state.adaptations }, { lastReview: previousState.lastReview, adaptations: previousState.adaptations }],
    ['settings', { notificationPreferences: state.notificationPreferences, voiceCoachingPreferences: state.voiceCoachingPreferences, entitlements: state.entitlements, fastingState: state.fastingState, ramadanMode: state.ramadanMode, voluntaryFastMode: state.voluntaryFastMode || null, seasonalFlex: state.seasonalFlex, routineMealProfile: state.routineMealProfile || null, groceryChecks: state.groceryChecks, streakFreezes: state.streakFreezes, cycleSettings: state.cycleSettings, coachingPause: state.coachingPause || null, todayWorkoutOverrides: state.todayWorkoutOverrides || {}, flexDates: state.flexDates || [], sessionAdjustment: state.sessionAdjustment || null, scheduleOverrides: state.scheduleOverrides || [], workoutEquipmentPrefs: state.workoutEquipmentPrefs || null, exerciseEquipmentPrefs: state.exerciseEquipmentPrefs || null, jointShields: state.jointShields || null, pendingPainFollowups: state.pendingPainFollowups || null, muscleRecoveryCalibrations: state.muscleRecoveryCalibrations || null, todaySessionReorders: state.todaySessionReorders || null, painStoppedExercises: state.painStoppedExercises || null }, { notificationPreferences: previousState.notificationPreferences, voiceCoachingPreferences: previousState.voiceCoachingPreferences, entitlements: previousState.entitlements, fastingState: previousState.fastingState, ramadanMode: previousState.ramadanMode, voluntaryFastMode: previousState.voluntaryFastMode || null, seasonalFlex: previousState.seasonalFlex, routineMealProfile: previousState.routineMealProfile || null, groceryChecks: previousState.groceryChecks, streakFreezes: previousState.streakFreezes, cycleSettings: previousState.cycleSettings, coachingPause: previousState.coachingPause || null, todayWorkoutOverrides: previousState.todayWorkoutOverrides || {}, flexDates: previousState.flexDates || [], sessionAdjustment: previousState.sessionAdjustment || null, scheduleOverrides: previousState.scheduleOverrides || [], workoutEquipmentPrefs: previousState.workoutEquipmentPrefs || null, exerciseEquipmentPrefs: previousState.exerciseEquipmentPrefs || null, jointShields: previousState.jointShields || null, pendingPainFollowups: previousState.pendingPainFollowups || null, muscleRecoveryCalibrations: previousState.muscleRecoveryCalibrations || null, todaySessionReorders: previousState.todaySessionReorders || null, painStoppedExercises: previousState.painStoppedExercises || null }]
  ];
  for (const [type, value, before] of roots) {
    if (canonicalJson(value) !== canonicalJson(before)) deltas.push({ entityType: type, entityId: type, op: 'upsert', payload: value });
  }
  const oldNutrition = previousState.plans?.find(p => p.id === previousState.active_plan_id), nutrition = state.plans?.find(p => p.id === state.active_plan_id);
  if (canonicalJson(nutrition) !== canonicalJson(oldNutrition)) {
    deltas.push({ entityType: 'nutrition_plan', entityId: nutrition?.id || 'active', op: nutrition ? 'upsert' : 'delete', payload: nutrition ? { planId: nutrition.id, requiresFetch: true } : null });
  }
  if (canonicalJson(state.workoutPlan) !== canonicalJson(previousState.workoutPlan)) {
    deltas.push({ entityType: 'workout_plan', entityId: state.workoutPlan?.id || 'active', op: state.workoutPlan ? 'upsert' : 'delete', payload: state.workoutPlan ? { planId: state.workoutPlan.id, requiresFetch: true } : null });
  }
  return deltas;
}

export async function saveAccount(db, user, state, previousRevision, { key, digest, action, payload = {}, previousState = null, claimSource = null, responseOverride = null, batchEntries = null }) {
  const refs = new Map((state.planRefs || []).map(p => [p.id, p]));
  for (const p of state.plans) refs.set(p.id, reference(p));
  state.planRefs = [...refs.values()];
  const workouts = [...(state.workoutArchives || []), ...(state.workoutPlan ? [state.workoutPlan] : [])];
  const workoutRefs = new Map((state.workoutPlanRefs || []).map(p => [p.id, p]));
  for (const p of workouts) workoutRefs.set(p.id, { id: p.id, version: p.version, split: p.split, parent_id: p.parent_id });
  state.workoutPlanRefs = [...workoutRefs.values()];

  const schemaFlags = await getSchemaFlags(db);
  const normalizedReady = schemaFlags.normalizedReady;
  const coachingReady = normalizedReady && schemaFlags.coachingReady;
  const extendedReady = normalizedReady && schemaFlags.extendedReady;
  const wellnessReady = normalizedReady && schemaFlags.wellnessReady;
  const v2Ready = normalizedReady && schemaFlags.v2Ready;
  const useSlimV2 = normalizedReady && extendedReady && wellnessReady && v2Ready;
  previousState ||= normalizedReady ? await loadAccount(db, user) : empty();
  const nowIso = isoNow();
  const tz = state.profile?.timezone || 'Africa/Cairo';
  const todayStr = localDate(clockNow(), tz);
  const cutoffDate = dateOffset(todayStr, -95);
  const commitToken = crypto.randomUUID();
  const commitNeedle = `"_commitToken":"${commitToken}"`;
  const commitGuard = 'EXISTS(SELECT 1 FROM coaching_accounts WHERE user_id=? AND revision=? AND instr(body,?)>0)';

  const boundedHistory = Array.isArray(state.history) ? state.history.slice(-30) : [];
  const allAdaptations = Array.isArray(state.adaptations) ? state.adaptations : [];
  const pendingAdaptations = allAdaptations.filter(a => a?.status === 'pending');
  const resolvedAdaptations = allAdaptations.filter(a => a?.status !== 'pending').slice(-40);
  const boundedAdaptations = [...resolvedAdaptations, ...pendingAdaptations];
  const overrideCutoff = dateOffset(todayStr, -14);
  const boundedTodayOverrides = {};
  for (const [k, v] of Object.entries(state.todayWorkoutOverrides || {})) {
    if (k >= overrideCutoff) boundedTodayOverrides[k] = v;
  }
  const boundDateMap = src => {
    if (!src || typeof src !== 'object') return src;
    const out = {};
    for (const [k, v] of Object.entries(src)) {
      if (k >= overrideCutoff) out[k] = v;
    }
    return out;
  };
  const boundedReorders = boundDateMap(state.todaySessionReorders);
  const boundedPainStopped = boundDateMap(state.painStoppedExercises);
  const boundedGateLogs = Array.isArray(state.preSessionGateLogs) ? state.preSessionGateLogs.slice(-20) : undefined;
  const schedCutoff = dateOffset(todayStr, -60);
  const activeWpId = state.workoutPlan?.id || null;
  const boundedScheduleOverrides = (state.scheduleOverrides || []).filter(o => (activeWpId && o.planId === activeWpId) || (o.toDate && o.toDate >= schedCutoff) || (o.fromDate && o.fromDate >= schedCutoff)).slice(-60);
  const boundedFlexDates = Array.isArray(state.flexDates) ? state.flexDates.slice(-60) : [];

  const stateForAggregate = {
    ...state,
    history: boundedHistory,
    adaptations: boundedAdaptations,
    todayWorkoutOverrides: boundedTodayOverrides,
    ...(boundedReorders ? { todaySessionReorders: boundedReorders } : {}),
    ...(boundedPainStopped ? { painStoppedExercises: boundedPainStopped } : {}),
    ...(boundedGateLogs ? { preSessionGateLogs: boundedGateLogs } : {}),
    scheduleOverrides: boundedScheduleOverrides,
    flexDates: boundedFlexDates,
    _commitToken: commitToken,
    plans: [],
    workoutArchives: []
  };
  for (const k of Object.keys(stateForAggregate)) {
    if (k.startsWith('_') && k !== '_commitToken') delete stateForAggregate[k];
  }

  if (useSlimV2) {
    stateForAggregate._normalizedStorage = true;
    stateForAggregate._normalizedStorageVersion = 2;
    stateForAggregate.foodEntries = [];
    stateForAggregate.foodLogs = [];
    stateForAggregate.waterLogs = [];
    stateForAggregate.weights = [];
    stateForAggregate.workoutLogs = [];
    stateForAggregate.sessions = [];
    stateForAggregate.checkins = [];
    stateForAggregate.activityLogs = [];
    stateForAggregate.bodyMeasurements = [];
    stateForAggregate.foodFavorites = [];
    stateForAggregate.streakFreezes = [];
    stateForAggregate.groceryChecks = {};
    stateForAggregate.customRecipes = [];
    stateForAggregate.cardioLogs = [];
    stateForAggregate.cycleLogs = [];
    stateForAggregate.flexEvents = [];
    stateForAggregate.openWorkoutSessions = [];
  } else if (normalizedReady) {
    stateForAggregate._normalizedStorage = true;
    stateForAggregate._normalizedStorageVersion = 1;
    const rawLen = new TextEncoder().encode(JSON.stringify(stateForAggregate)).length;
    if (rawLen > 900000) {
      stateForAggregate.foodEntries = (state.foodEntries || []).filter(e => e.date >= cutoffDate);
      stateForAggregate.workoutLogs = (state.workoutLogs || []).filter(l => l.date >= cutoffDate);
      stateForAggregate.sessions = (state.sessions || []).filter(s => s.date >= cutoffDate);
      stateForAggregate.waterLogs = (state.waterLogs || []).filter(w => w.date >= cutoffDate);
      stateForAggregate.weights = (state.weights || []).filter(w => w.date >= cutoffDate);
      stateForAggregate.checkins = (state.checkins || []).filter(c => c.date >= cutoffDate);
      stateForAggregate.activityLogs = (state.activityLogs || []).filter(a => a.date >= cutoffDate);
      if (state.cardioLogs) stateForAggregate.cardioLogs = state.cardioLogs.filter(c => c.date >= cutoffDate);
      if (state.cycleLogs) stateForAggregate.cycleLogs = state.cycleLogs.filter(c => c.date >= cutoffDate);
    }
  }

  if (coachingReady) {
    stateForAggregate._coachingStorage = true;
    stateForAggregate.coachingCases = [];
    stateForAggregate.coachingFeedback = [];
  }
  const body = JSON.stringify(stateForAggregate);
  if (new TextEncoder().encode(body).length > 1500000) {
    throw apiError('STORAGE_LIMIT_REACHED', 'Account history reached storage capacity; export your data before adding new logs.', { status: 413 });
  }

  const isBatchMode = Array.isArray(batchEntries) && batchEntries.length > 0;
  const deltas = deriveSyncDeltas(state, isBatchMode ? 'batch' : action, isBatchMode ? {} : payload, nowIso, previousState);
  const receipt = responseOverride != null ? JSON.stringify(responseOverride) : JSON.stringify({ revision: state.revision, at: nowIso, action, affected: deltas });

  const sourceGuard = claimSource
    ? " WHERE EXISTS(SELECT 1 FROM coaching_accounts WHERE user_id=? AND revision=?) AND NOT EXISTS(SELECT 1 FROM coaching_auth_sessions WHERE user_id=? AND session_id='__claimed__')"
    : ' WHERE 1';
  const closedGuard = normalizedReady
    ? " AND NOT EXISTS(SELECT 1 FROM coaching_auth_sessions WHERE user_id=? AND session_id IN ('__deleted__','__claimed__') AND revoked_at IS NOT NULL)"
    : '';
  const accountSql = 'INSERT INTO coaching_accounts(user_id,revision,body) SELECT ?,?,?' + sourceGuard + closedGuard + ' ON CONFLICT(user_id) DO UPDATE SET revision=excluded.revision,body=excluded.body WHERE coaching_accounts.revision=?';
  const accountArgs = [user, state.revision, body, ...(claimSource ? [claimSource.userId, claimSource.revision, claimSource.userId] : []), ...(normalizedReady ? [user] : []), previousRevision];
  const statements = [db.prepare(accountSql).bind(...accountArgs)];
  for (const plan of state.plans) {
    statements.push(db.prepare(`INSERT OR IGNORE INTO coaching_plans(user_id,plan_id,created_at,body) SELECT ?,?,?,? WHERE ${commitGuard}`).bind(user, plan.id, plan.created_at, JSON.stringify(plan), user, state.revision, commitNeedle));
  }
  for (const plan of workouts) {
    statements.push(db.prepare(`INSERT OR IGNORE INTO coaching_workout_plans(user_id,plan_id,body) SELECT ?,?,? WHERE ${commitGuard}`).bind(user, plan.id, JSON.stringify(plan), user, state.revision, commitNeedle));
  }

  const pushRequestStmt = (reqKey, reqDigest, reqReceipt, reqAt) => {
    if (schemaFlags.requestsCreatedAtReady) {
      statements.push(db.prepare(`INSERT OR IGNORE INTO coaching_requests(user_id,request_key,digest,response,created_at) SELECT ?,?,?,?,? WHERE ${commitGuard}`).bind(user, reqKey, reqDigest, reqReceipt, reqAt, user, state.revision, commitNeedle));
    } else {
      statements.push(db.prepare(`INSERT OR IGNORE INTO coaching_requests(user_id,request_key,digest,response) SELECT ?,?,?,? WHERE ${commitGuard}`).bind(user, reqKey, reqDigest, reqReceipt, user, state.revision, commitNeedle));
    }
  };

  if (isBatchMode) {
    for (const entry of batchEntries) {
      const entryAt = entry.at || nowIso;
      const entryReceipt = JSON.stringify({ revision: entry.revision, at: entryAt, action: entry.action, affected: entry.deltas || [] });
      pushRequestStmt(entry.key, entry.digest, entryReceipt, entryAt);
      statements.push(db.prepare(`INSERT OR IGNORE INTO coaching_changes(user_id,revision,action,at) SELECT ?,?,?,? WHERE ${commitGuard}`).bind(user, entry.revision, entry.action, entryAt, user, state.revision, commitNeedle));
    }
  } else {
    pushRequestStmt(key, digest, receipt, nowIso);
    statements.push(db.prepare(`INSERT OR IGNORE INTO coaching_changes(user_id,revision,action,at) SELECT ?,?,?,? WHERE ${commitGuard}`).bind(user, state.revision, action, nowIso, user, state.revision, commitNeedle));
  }

  if (normalizedReady) {
    let seqOffset = Number((await db.prepare('SELECT MAX(seq) AS seq FROM coaching_sync_outbox WHERE user_id=?').bind(user).first())?.seq || 0);
    if (isBatchMode) {
      for (const entry of batchEntries) {
        const entryAt = entry.at || nowIso;
        for (const d of entry.deltas || []) {
          const seq = ++seqOffset;
          statements.push(db.prepare(`INSERT OR REPLACE INTO coaching_sync_outbox(user_id,seq,revision,entity_type,entity_id,op,at,payload) SELECT ?,?,?,?,?,?,?,? WHERE ${commitGuard}`).bind(user, seq, entry.revision, d.entityType, String(d.entityId), d.op, entryAt, JSON.stringify(d.payload ?? {}), user, state.revision, commitNeedle));
        }
      }
    } else {
      for (const d of deltas) {
        const seq = ++seqOffset;
        statements.push(db.prepare(`INSERT OR REPLACE INTO coaching_sync_outbox(user_id,seq,revision,entity_type,entity_id,op,at,payload) SELECT ?,?,?,?,?,?,?,? WHERE ${commitGuard}`).bind(user, seq, state.revision, d.entityType, String(d.entityId), d.op, nowIso, JSON.stringify(d.payload ?? {}), user, state.revision, commitNeedle));
      }
    }
    const expectedPrevVer = useSlimV2 ? 2 : 1;
    const canIncremental = previousState._normalizedStorageVersion === expectedPrevVer && !claimSource;
    const persistenceDeltas = canIncremental
      ? deltas
      : [...deriveSyncDeltas(state, action, payload, nowIso, {}), ...deltas.filter(d => d.op === 'delete')];
    for (const d of persistenceDeltas) {
      const storage = {
        water_log: ['coaching_water_logs', 'date'],
        weight_log: ['coaching_weight_logs', 'date'],
        workout_session: ['coaching_sessions', 'session_id'],
        recovery_checkin: ['coaching_checkins', 'date'],
        ...(extendedReady ? { activity_log: ['coaching_activity_logs', 'log_id'], body_measurement: ['coaching_body_measurements', 'date'] } : {}),
        ...(v2Ready ? { food_day: ['coaching_food_days', 'date'], flex_event: ['coaching_flex_events', 'date'], open_workout_session: ['coaching_open_workout_sessions', 'session_id'] } : {})
      };
      if (d.op === 'delete' && storage[d.entityType]) {
        const [table, column] = storage[d.entityType];
        statements.push(db.prepare(`DELETE FROM ${table} WHERE user_id=? AND ${column}=? AND ${commitGuard}`).bind(user, String(d.entityId), user, state.revision, commitNeedle));
        continue;
      }
      if (d.entityType === 'food_entry') {
        if (d.op === 'delete') {
          statements.push(db.prepare(`UPDATE coaching_food_entries SET deleted=1,updated_at=? WHERE user_id=? AND entry_id=? AND ${commitGuard}`).bind(nowIso, user, String(d.entityId), user, state.revision, commitNeedle));
        } else if (d.payload) {
          const e = d.payload;
          statements.push(db.prepare(`INSERT OR REPLACE INTO coaching_food_entries(user_id,entry_id,date,slot,source,updated_at,deleted,body) SELECT ?,?,?,?,?,?,0,? WHERE ${commitGuard}`).bind(user, e.id, e.date, e.slot || 'snack', e.source || 'manual', nowIso, JSON.stringify(e), user, state.revision, commitNeedle));
        }
      } else if (v2Ready && d.entityType === 'food_day' && d.payload) {
        const fd = d.payload;
        statements.push(db.prepare(`INSERT OR REPLACE INTO coaching_food_days(user_id,date,complete,energy,protein,planned_energy,adherence,source,plan_id,updated_at,body) SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE ${commitGuard}`).bind(user, fd.date, fd.complete ? 1 : 0, Number(fd.energy || 0), fd.protein ?? null, fd.plannedEnergy ?? null, fd.adherence ?? null, fd.source || 'entries', fd.planId || null, nowIso, JSON.stringify(fd), user, state.revision, commitNeedle));
      } else if (v2Ready && d.entityType === 'flex_event' && d.payload) {
        const fl = d.payload;
        statements.push(db.prepare(`INSERT OR REPLACE INTO coaching_flex_events(user_id,date,updated_at,body) SELECT ?,?,?,? WHERE ${commitGuard}`).bind(user, fl.date, nowIso, JSON.stringify(fl), user, state.revision, commitNeedle));
      } else if (v2Ready && d.entityType === 'open_workout_session' && d.payload) {
        const os = d.payload;
        statements.push(db.prepare(`INSERT OR REPLACE INTO coaching_open_workout_sessions(user_id,session_id,date,updated_at,body) SELECT ?,?,?,?,? WHERE ${commitGuard}`).bind(user, os.id, os.date || localDate(clockNow(), tz), nowIso, JSON.stringify(os), user, state.revision, commitNeedle));
      } else if (d.entityType === 'water_log' && d.payload) {
        const w = d.payload;
        statements.push(db.prepare(`INSERT OR REPLACE INTO coaching_water_logs(user_id,date,cups,liters,updated_at,body) SELECT ?,?,?,?,?,? WHERE ${commitGuard}`).bind(user, w.date, w.cups || 0, String(w.liters || 0), nowIso, JSON.stringify(w), user, state.revision, commitNeedle));
      } else if (d.entityType === 'weight_log' && d.payload) {
        const w = d.payload;
        statements.push(db.prepare(`INSERT OR REPLACE INTO coaching_weight_logs(user_id,date,kg,source,updated_at,body) SELECT ?,?,?,?,?,? WHERE ${commitGuard}`).bind(user, w.date, String(w.kg), w.source || 'manual', nowIso, JSON.stringify(w), user, state.revision, commitNeedle));
      } else if (d.entityType === 'workout_log' && d.op === 'delete') {
        statements.push(db.prepare(`UPDATE coaching_workout_logs SET deleted=1,updated_at=? WHERE user_id=? AND log_id=? AND ${commitGuard}`).bind(nowIso, user, String(d.entityId), user, state.revision, commitNeedle));
      } else if (d.entityType === 'workout_log' && d.payload) {
        const l = d.payload;
        statements.push(db.prepare(`INSERT OR REPLACE INTO coaching_workout_logs(user_id,log_id,date,exercise_id,plan_id,updated_at,deleted,body) SELECT ?,?,?,?,?,?,0,? WHERE ${commitGuard}`).bind(user, l.id, l.date, l.exerciseId, l.planId || 'unknown', nowIso, JSON.stringify(l), user, state.revision, commitNeedle));
      } else if (d.entityType === 'workout_session' && d.payload) {
        const sess = d.payload;
        statements.push(db.prepare(`INSERT OR REPLACE INTO coaching_sessions(user_id,session_id,date,day_index,status,updated_at,body) SELECT ?,?,?,?,?,?,? WHERE ${commitGuard}`).bind(user, sess.id, sess.date, sess.dayIndex || 0, sess.status || 'completed', nowIso, JSON.stringify(sess), user, state.revision, commitNeedle));
      } else if (d.entityType === 'recovery_checkin' && d.payload) {
        const c = d.payload;
        statements.push(db.prepare(`INSERT OR REPLACE INTO coaching_checkins(user_id,date,at,body) SELECT ?,?,?,? WHERE ${commitGuard}`).bind(user, c.date, c.at || nowIso, JSON.stringify(c), user, state.revision, commitNeedle));
      } else if (extendedReady && d.entityType === 'activity_log' && d.payload) {
        const a = d.payload;
        statements.push(db.prepare(`INSERT OR REPLACE INTO coaching_activity_logs(user_id,log_id,date,source,external_record_id,updated_at,body) SELECT ?,?,?,?,?,?,? WHERE ${commitGuard}`).bind(user, a.id, a.date, a.source || 'manual', a.externalRecordId || null, nowIso, JSON.stringify(a), user, state.revision, commitNeedle));
      } else if (extendedReady && d.entityType === 'body_measurement' && d.payload) {
        const m = d.payload;
        statements.push(db.prepare(`INSERT OR REPLACE INTO coaching_body_measurements(user_id,date,body,updated_at) SELECT ?,?,?,? WHERE ${commitGuard}`).bind(user, m.date, JSON.stringify(m), nowIso, user, state.revision, commitNeedle));
      } else if (extendedReady && d.entityType === 'food_favorite') {
        if (d.op === 'delete') {
          statements.push(db.prepare(`DELETE FROM coaching_food_favorites WHERE user_id=? AND favorite_id=? AND ${commitGuard}`).bind(user, String(d.entityId), user, state.revision, commitNeedle));
        } else if (d.payload) {
          const f = d.payload;
          statements.push(db.prepare(`INSERT OR REPLACE INTO coaching_food_favorites(user_id,favorite_id,name,source,body,created_at) SELECT ?,?,?,?,?,? WHERE ${commitGuard}`).bind(user, f.id, f.name, f.source || 'manual', JSON.stringify(f), f.createdAt || nowIso, user, state.revision, commitNeedle));
        }
      } else if (wellnessReady && d.entityType === 'custom_recipe') {
        if (d.op === 'delete') {
          statements.push(db.prepare(`DELETE FROM coaching_custom_recipes WHERE user_id=? AND id=? AND ${commitGuard}`).bind(user, String(d.entityId), user, state.revision, commitNeedle));
        } else if (d.payload) {
          const r = d.payload;
          statements.push(db.prepare(`INSERT OR REPLACE INTO coaching_custom_recipes(user_id,id,name,servings,total_grams,payload_json,created_at,updated_at) SELECT ?,?,?,?,?,?,?,? WHERE ${commitGuard}`).bind(user, r.id, r.name, Number(r.servings) || 1, Number(r.totalGrams) || 0, JSON.stringify(r), r.createdAt || nowIso, r.updatedAt || nowIso, user, state.revision, commitNeedle));
        }
      } else if (wellnessReady && d.entityType === 'cardio_log') {
        if (d.op === 'delete') {
          statements.push(db.prepare(`DELETE FROM coaching_cardio_logs WHERE user_id=? AND id=? AND ${commitGuard}`).bind(user, String(d.entityId), user, state.revision, commitNeedle));
        } else if (d.payload) {
          const c = d.payload;
          statements.push(db.prepare(`INSERT OR REPLACE INTO coaching_cardio_logs(user_id,id,date,modality,duration_minutes,intensity,distance_km,estimated_kcal,source,external_record_id,body,updated_at) SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE ${commitGuard}`).bind(user, c.id, c.date, c.modality, Number(c.durationMinutes) || 0, c.intensity || 'moderate', c.distanceKm ?? null, Number(c.estimatedKcal) || 0, c.source || 'manual', c.externalRecordId || null, JSON.stringify(c), c.updatedAt || nowIso, user, state.revision, commitNeedle));
        }
      } else if (wellnessReady && d.entityType === 'cycle_log') {
        if (d.op === 'delete') {
          statements.push(db.prepare(`DELETE FROM coaching_cycle_logs WHERE user_id=? AND date=? AND ${commitGuard}`).bind(user, String(d.entityId), user, state.revision, commitNeedle));
        } else if (d.payload) {
          const cy = d.payload;
          statements.push(db.prepare(`INSERT OR REPLACE INTO coaching_cycle_logs(user_id,date,period_start,flow_level,cramp_severity,body,updated_at) SELECT ?,?,?,?,?,?,? WHERE ${commitGuard}`).bind(user, cy.date, cy.periodStart ? 1 : 0, cy.flowLevel || 'none', Number(cy.crampSeverity) || 0, JSON.stringify(cy), cy.updatedAt || nowIso, user, state.revision, commitNeedle));
        }
      }
    }
    if (extendedReady) {
      const prevFreezes = new Set((canIncremental ? (previousState.streakFreezes || []) : []).map(x => typeof x === 'string' ? x : x?.date).filter(Boolean));
      const nextFreezes = new Set((state.streakFreezes || []).map(x => typeof x === 'string' ? x : x?.date).filter(Boolean));
      for (const dStr of nextFreezes) {
        if (!prevFreezes.has(dStr)) statements.push(db.prepare(`INSERT OR IGNORE INTO coaching_streak_freezes(user_id,date,auto_applied,created_at) SELECT ?,?,0,? WHERE ${commitGuard}`).bind(user, dStr, nowIso, user, state.revision, commitNeedle));
      }
      for (const dStr of prevFreezes) {
        if (!nextFreezes.has(dStr)) statements.push(db.prepare(`DELETE FROM coaching_streak_freezes WHERE user_id=? AND date=? AND ${commitGuard}`).bind(user, dStr, user, state.revision, commitNeedle));
      }
      const prevChecks = canIncremental ? (previousState.groceryChecks || {}) : {};
      const nextChecks = state.groceryChecks || {};
      for (const [k, v] of Object.entries(nextChecks)) {
        if (!v || typeof v.planId !== 'string' || typeof v.ingredientKey !== 'string') continue;
        if (canonicalJson(prevChecks[k]) !== canonicalJson(v)) {
          statements.push(db.prepare(`INSERT OR REPLACE INTO coaching_grocery_checks(user_id,plan_id,ingredient_key,checked,updated_at) SELECT ?,?,?,?,? WHERE ${commitGuard}`).bind(user, v.planId, v.ingredientKey, v.checked ? 1 : 0, v.updatedAt || nowIso, user, state.revision, commitNeedle));
        }
      }
      for (const [k, v] of Object.entries(prevChecks)) {
        if (!Object.hasOwn(nextChecks, k) && v && typeof v.planId === 'string' && typeof v.ingredientKey === 'string') {
          statements.push(db.prepare(`DELETE FROM coaching_grocery_checks WHERE user_id=? AND plan_id=? AND ingredient_key=? AND ${commitGuard}`).bind(user, v.planId, v.ingredientKey, user, state.revision, commitNeedle));
        }
      }
    }
  }

  if (coachingReady) {
    const entities = previousState._coachingStorage && !claimSource
      ? deltas
      : [...deriveSyncDeltas(state, action, payload, nowIso, {}), ...deltas.filter(d => d.op === 'delete')];
    for (const d of entities) {
      const location = { coaching_case: ['coaching_cases', 'case_id'], coaching_feedback: ['coaching_feedback', 'feedback_id'] }[d.entityType];
      if (!location) continue;
      const [table, column] = location;
      if (d.op === 'delete') {
        statements.push(db.prepare(`DELETE FROM ${table} WHERE user_id=? AND ${column}=? AND ${commitGuard}`).bind(user, d.entityId, user, state.revision, commitNeedle));
      } else {
        statements.push(db.prepare(`INSERT OR REPLACE INTO ${table}(user_id,${column},date,body) SELECT ?,?,?,? WHERE ${commitGuard}`).bind(user, d.entityId, d.payload.date, JSON.stringify(d.payload), user, state.revision, commitNeedle));
      }
    }
  }

  if (claimSource) {
    const from = claimSource.userId;
    for (const [table, columns] of [
      ['coaching_plans', 'plan_id,created_at,body'],
      ['coaching_workout_plans', 'plan_id,body'],
      ['coaching_account_consents', 'consent_type,version,accepted,at'],
      ...(extendedReady ? [['coaching_grocery_checks', 'plan_id,ingredient_key,checked,updated_at']] : [])
    ]) {
      statements.push(db.prepare(`INSERT OR IGNORE INTO ${table}(user_id,${columns}) SELECT ?,${columns} FROM ${table} WHERE user_id=? AND ${commitGuard}`).bind(user, from, user, state.revision, commitNeedle));
    }
    for (const table of [
      'coaching_food_entries', 'coaching_water_logs', 'coaching_weight_logs', 'coaching_workout_logs',
      'coaching_sessions', 'coaching_checkins', 'coaching_sync_outbox', 'coaching_account_consents',
      'coaching_requests', 'coaching_plans', 'coaching_workout_plans', 'coaching_changes', 'coaching_accounts',
      ...(coachingReady ? ['coaching_cases', 'coaching_feedback'] : []),
      ...(extendedReady ? ['coaching_activity_logs', 'coaching_body_measurements', 'coaching_food_favorites', 'coaching_grocery_checks', 'coaching_streak_freezes'] : []),
      ...(wellnessReady ? ['coaching_custom_recipes', 'coaching_cardio_logs', 'coaching_cycle_logs'] : []),
      ...(v2Ready ? ['coaching_food_days', 'coaching_flex_events', 'coaching_open_workout_sessions'] : [])
    ]) {
      statements.push(db.prepare(`DELETE FROM ${table} WHERE user_id=? AND ${commitGuard}`).bind(from, user, state.revision, commitNeedle));
    }
    statements.push(db.prepare(`INSERT INTO coaching_auth_sessions(user_id,session_id,device_id,created_at,expires_at,revoked_at) SELECT ?,'__claimed__',?,?,NULL,? WHERE ${commitGuard}`).bind(from, user, nowIso, nowIso, user, state.revision, commitNeedle));
  }
  const result = await db.batch(statements);
  if (!result[0].meta.changes) throw apiError('CONFLICT', 'Request conflicted with current resource state.', { status: 409 });
  state.workoutArchives = [];
  state._lastReceipt = { revision: state.revision, at: nowIso, action, affected: deltas };
  return state;
}

export async function backfillAccountToNormalizedTables(db, user) {
  const s = await loadAccount(db, user);
  const { normalizedReady, extendedReady } = await getSchemaFlags(db);
  if (!normalizedReady) return { migrated: false, reason: 'normalized_tables_missing' };
  const nowIso = isoNow();
  const stmts = [];
  for (const e of s.foodEntries || []) {
    stmts.push(db.prepare('INSERT OR REPLACE INTO coaching_food_entries(user_id,entry_id,date,slot,source,updated_at,deleted,body) SELECT ?,?,?,?,?,?,0,? WHERE EXISTS(SELECT 1 FROM coaching_accounts WHERE user_id=? AND revision=?)').bind(user, e.id, e.date, e.slot || 'snack', e.source || 'manual', e.at || nowIso, JSON.stringify(e), user, s.revision));
  }
  for (const w of s.waterLogs || []) {
    stmts.push(db.prepare('INSERT OR REPLACE INTO coaching_water_logs(user_id,date,cups,liters,updated_at,body) SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM coaching_accounts WHERE user_id=? AND revision=?)').bind(user, w.date, w.cups || 0, String(w.liters || 0), w.at || nowIso, JSON.stringify(w), user, s.revision));
  }
  for (const w of s.weights || []) {
    stmts.push(db.prepare('INSERT OR REPLACE INTO coaching_weight_logs(user_id,date,kg,source,updated_at,body) SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM coaching_accounts WHERE user_id=? AND revision=?)').bind(user, w.date, String(w.kg), w.source || 'manual', nowIso, JSON.stringify(w), user, s.revision));
  }
  for (const l of s.workoutLogs || []) {
    stmts.push(db.prepare('INSERT OR REPLACE INTO coaching_workout_logs(user_id,log_id,date,exercise_id,plan_id,updated_at,deleted,body) SELECT ?,?,?,?,?,?,0,? WHERE EXISTS(SELECT 1 FROM coaching_accounts WHERE user_id=? AND revision=?)').bind(user, l.id, l.date, l.exerciseId, l.planId || 'unknown', l.at || nowIso, JSON.stringify(l), user, s.revision));
  }
  for (const sess of s.sessions || []) {
    stmts.push(db.prepare('INSERT OR REPLACE INTO coaching_sessions(user_id,session_id,date,day_index,status,updated_at,body) SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM coaching_accounts WHERE user_id=? AND revision=?)').bind(user, sess.id, sess.date, sess.dayIndex || 0, sess.status || 'completed', nowIso, JSON.stringify(sess), user, s.revision));
  }
  for (const c of s.checkins || []) {
    stmts.push(db.prepare('INSERT OR REPLACE INTO coaching_checkins(user_id,date,at,body) SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM coaching_accounts WHERE user_id=? AND revision=?)').bind(user, c.date, c.at || nowIso, JSON.stringify(c), user, s.revision));
  }
  if (extendedReady) {
    for (const v of Object.values(s.groceryChecks || {})) {
      if (v && typeof v.planId === 'string' && typeof v.ingredientKey === 'string') {
        stmts.push(db.prepare('INSERT OR REPLACE INTO coaching_grocery_checks(user_id,plan_id,ingredient_key,checked,updated_at) SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM coaching_accounts WHERE user_id=? AND revision=?)').bind(user, v.planId, v.ingredientKey, v.checked ? 1 : 0, v.updatedAt || nowIso, user, s.revision));
      }
    }
  }
  if (stmts.length) {
    const result = await db.batch(stmts);
    if (!result.some(r => r.meta.changes)) throw apiError('ACCOUNT_BACKFILL_CONFLICT', 'Account changed during migration backfill; reload and retry.', { status: 409 });
  }
  return {
    migrated: true,
    counts: {
      foodEntries: (s.foodEntries || []).length,
      waterLogs: (s.waterLogs || []).length,
      weights: (s.weights || []).length,
      workoutLogs: (s.workoutLogs || []).length,
      sessions: (s.sessions || []).length,
      checkins: (s.checkins || []).length
    }
  };
}

async function safeAll(db, sql, ...bindVals) {
  try { return (await db.prepare(sql).bind(...bindVals).all())?.results || []; }
  catch (e) { if (/no such table/i.test(e?.message || '')) return []; throw e; }
}

async function listExistingTables(db, names) {
  const placeholders = names.map(() => '?').join(',');
  const res = await db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN (${placeholders})`).bind(...names).all();
  return new Set((res?.results || []).map(r => r.name));
}

export async function exportFullAccountData(db, user, extras = {}) {
  const state = await loadAccount(db, user);
  const [plansRows, workoutPlansRows, changesRows, consentsRows, subsRows, photosRows, ticketsRows, oauthRows, pushRows, aiRows, badgesRows, pubChgRows, fcMemberRows, fcCheerRows, circleMemberRows, circleCheerRows, referralRows, referralRedempRows, photoAnalysisRows, retentionRows] = await Promise.all([
    safeAll(db, 'SELECT plan_id,created_at,body FROM coaching_plans WHERE user_id=? ORDER BY created_at', user),
    safeAll(db, 'SELECT plan_id,body FROM coaching_workout_plans WHERE user_id=?', user),
    safeAll(db, 'SELECT revision,action,at FROM coaching_changes WHERE user_id=? ORDER BY revision', user),
    safeAll(db, 'SELECT consent_type,version,accepted,at FROM coaching_account_consents WHERE user_id=?', user),
    safeAll(db, 'SELECT provider,external_tx_id,product_id,status,expires_at,auto_renew_enabled,updated_at FROM coaching_subscriptions WHERE user_id=?', user),
    safeAll(db, 'SELECT photo_id,date,pose,weight_kg_snapshot,created_at FROM coaching_progress_photos WHERE user_id=? ORDER BY date DESC', user),
    safeAll(db, 'SELECT ticket_id,category,message,created_at FROM coaching_support_tickets WHERE user_id=? ORDER BY created_at DESC', user),
    safeAll(db, 'SELECT provider,email,created_at FROM coaching_oauth_identities WHERE user_id=? ORDER BY created_at ASC', user),
    safeAll(db, 'SELECT device_id,platform,locale,timezone,app_version,updated_at FROM coaching_push_tokens WHERE user_id=? ORDER BY updated_at DESC', user),
    safeAll(db, 'SELECT thread_id,message_id,role,content,created_at FROM coaching_ai_messages WHERE user_id=? ORDER BY created_at ASC', user),
    safeAll(db, 'SELECT badge_id,current_tier,progress_current,unlocked_at,notified_at FROM user_badges WHERE user_id=? ORDER BY unlocked_at DESC', user),
    safeAll(db, 'SELECT challenge_id,joined_at,completed_at,progress_value,progress_pct,is_pinned FROM challenge_participations WHERE user_id=? ORDER BY joined_at DESC', user),
    safeAll(db, 'SELECT challenge_id,joined_at,is_pinned,left_at FROM friend_challenge_members WHERE user_id=? ORDER BY joined_at DESC', user),
    safeAll(db, 'SELECT id,challenge_id,from_user_id,to_user_id,reaction_code,date,created_at FROM friend_challenge_cheers WHERE from_user_id=? OR to_user_id=? ORDER BY created_at DESC', user, user),
    safeAll(db, 'SELECT circle_id,joined_at FROM private_circle_members WHERE user_id=? ORDER BY joined_at DESC', user),
    safeAll(db, 'SELECT id,circle_id,from_user_id,to_user_id,reaction_code,date,created_at FROM private_circle_cheers WHERE from_user_id=? OR to_user_id=? ORDER BY created_at DESC', user, user),
    safeAll(db, 'SELECT code,created_at FROM coaching_referrals WHERE referrer_user_id=?', user),
    safeAll(db, 'SELECT id,code,bonus_days,granted_at,expires_at FROM coaching_referral_redemptions WHERE referrer_user_id=? OR referred_user_id=?', user, user),
    safeAll(db, 'SELECT analysis_id,before_photo_id,after_photo_id,pose,clinical_mode,comparability_score,body_json,created_at FROM coaching_photo_analyses WHERE user_id=? ORDER BY created_at DESC', user),
    safeAll(db, 'SELECT id,intent,reason_code,pause_until,created_at FROM coaching_retention_intents WHERE user_id=? ORDER BY created_at DESC', user)
  ]);
  const progressPhotos = Array.isArray(extras.signedProgressPhotos) ? extras.signedProgressPhotos : photosRows;
  return {
    schemaVersion: 3,
    exportedAt: isoNow(),
    userId: user,
    revision: state.revision,
    profile: state.profile ? { ...state.profile, ...(extras.signedAvatarUrl !== undefined ? { avatarUrl: extras.signedAvatarUrl } : {}) } : null,
    preferences: state.preferences,
    routineMealProfile: state.routineMealProfile || null,
    onboarding: state.onboarding,
    notificationPreferences: state.notificationPreferences,
    entitlements: extras.entitlements || state.entitlements,
    fastingState: state.fastingState,
    ramadanMode: state.ramadanMode,
    voluntaryFastMode: state.voluntaryFastMode || null,
    cycleSettings: state.cycleSettings || null,
    coachingPause: state.coachingPause || null,
    todayWorkoutOverrides: state.todayWorkoutOverrides || {},
    activeNutritionPlanId: state.active_plan_id,
    activeWorkoutPlan: state.workoutPlan,
    logs: {
      foodEntries: state.foodEntries || [],
      foodLogs: state.foodLogs || [],
      foodFavorites: state.foodFavorites || [],
      customRecipes: state.customRecipes || [],
      groceryChecks: state.groceryChecks || {},
      waterLogs: state.waterLogs || [],
      weights: state.weights || [],
      activityLogs: state.activityLogs || [],
      cardioLogs: state.cardioLogs || [],
      cycleLogs: state.cycleLogs || [],
      bodyMeasurements: state.bodyMeasurements || [],
      streakFreezes: state.streakFreezes || [],
      flexEvents: state.flexEvents || [],
      workoutLogs: state.workoutLogs || [],
      sessions: state.sessions || [],
      openWorkoutSessions: state.openWorkoutSessions || [],
      checkins: state.checkins || [],
      adaptations: state.adaptations || [],
      coachingCases: state.coachingCases || [],
      coachingFeedback: state.coachingFeedback || [],
      history: state.history || []
    },
    badges: badgesRows,
    publicChallengeParticipations: pubChgRows,
    friendChallenges: { memberships: fcMemberRows, cheers: fcCheerRows },
    privateCircles: { memberships: circleMemberRows, cheers: circleCheerRows },
    referrals: { codes: referralRows, redemptions: referralRedempRows },
    photoAnalyses: photoAnalysisRows.map(r => { try { return JSON.parse(r.body_json); } catch { return r; } }),
    retentionIntents: retentionRows,
    oauthIdentities: oauthRows,
    registeredDevices: pushRows,
    aiMessages: aiRows,
    subscriptions: subsRows,
    progressPhotos,
    supportTickets: ticketsRows,
    archivedNutritionPlans: plansRows.map(r => JSON.parse(r.body)),
    archivedWorkoutPlans: workoutPlansRows.map(r => JSON.parse(r.body)),
    changeAuditLog: changesRows,
    consents: consentsRows
  };
}

export async function deleteFullAccountData(db, user) {
  const nowIso = isoNow();
  const { normalizedReady: normalized, coachingReady, nativeAuthReady, extendedReady, wellnessReady, v2Ready } = await getSchemaFlags(db);
  if (!normalized) throw apiError('ACCOUNT_DELETION_MIGRATION_REQUIRED', 'Account deletion requires normalized session revocation tables to be migrated.', { status: 503 });
  const wave2Tables = await listExistingTables(db, [
    'user_badges', 'challenge_participations', 'friend_challenges', 'friend_challenge_members',
    'friend_challenge_cheers', 'friend_challenge_blocks', 'private_circles', 'private_circle_members',
    'private_circle_cheers', 'private_circle_blocks', 'coaching_referrals', 'coaching_referral_redemptions',
    'coaching_photo_analyses', 'coaching_retention_intents', 'barcode_submissions', 'push_dispatch_outbox', 'food_barcodes'
  ]);
  const tables = ['coaching_accounts', 'coaching_requests', 'coaching_plans', 'coaching_changes', 'coaching_workout_plans'];
  if (normalized) {
    tables.push('coaching_food_entries', 'coaching_water_logs', 'coaching_weight_logs', 'coaching_workout_logs', 'coaching_sessions', 'coaching_checkins', 'coaching_sync_outbox', 'coaching_account_consents', 'coaching_auth_sessions');
  }
  const claims = (await db.prepare("SELECT user_id FROM coaching_auth_sessions WHERE session_id='__claimed__' AND device_id=? AND revoked_at IS NOT NULL").bind(user).all()).results || [];
  const identities = [...new Set([user, ...claims.map(row => row.user_id)])];
  if (coachingReady) tables.push('coaching_cases', 'coaching_feedback');
  if (nativeAuthReady) tables.push('coaching_refresh_tokens', 'coaching_users');
  if (extendedReady) tables.push('coaching_oauth_identities', 'coaching_push_tokens', 'coaching_food_favorites', 'coaching_grocery_checks', 'coaching_body_measurements', 'coaching_progress_photos', 'coaching_ai_messages', 'coaching_subscriptions', 'coaching_support_tickets', 'coaching_usage_quotas', 'coaching_activity_logs', 'coaching_streak_freezes');
  if (wellnessReady) tables.push('coaching_custom_recipes', 'coaching_cardio_logs', 'coaching_cycle_logs');
  if (v2Ready) tables.push('coaching_food_days', 'coaching_flex_events', 'coaching_open_workout_sessions');
  for (const t of ['user_badges', 'challenge_participations', 'friend_challenge_members', 'private_circle_members', 'coaching_photo_analyses', 'coaching_retention_intents', 'barcode_submissions', 'push_dispatch_outbox']) {
    if (wave2Tables.has(t)) tables.push(t);
  }
  const stmts = identities.flatMap(identity => tables.map(t => db.prepare(`DELETE FROM ${t} WHERE user_id=?`).bind(identity)));
  for (const identity of identities) {
    if (wave2Tables.has('food_barcodes')) stmts.push(db.prepare('UPDATE food_barcodes SET submitted_by_user_id=NULL WHERE submitted_by_user_id=?').bind(identity));
    if (wave2Tables.has('friend_challenge_cheers')) stmts.push(db.prepare('DELETE FROM friend_challenge_cheers WHERE from_user_id=? OR to_user_id=?').bind(identity, identity));
    if (wave2Tables.has('friend_challenge_blocks')) stmts.push(db.prepare('DELETE FROM friend_challenge_blocks WHERE user_id=? OR blocked_user_id=?').bind(identity, identity));
    if (wave2Tables.has('friend_challenges')) {
      stmts.push(db.prepare('DELETE FROM friend_challenges WHERE creator_user_id=? AND NOT EXISTS (SELECT 1 FROM friend_challenge_members WHERE challenge_id=friend_challenges.id AND user_id!=? AND left_at IS NULL)').bind(identity, identity));
      stmts.push(db.prepare("UPDATE friend_challenges SET creator_user_id='deleted_user' WHERE creator_user_id=?").bind(identity));
    }
    if (wave2Tables.has('private_circle_cheers')) stmts.push(db.prepare('DELETE FROM private_circle_cheers WHERE from_user_id=? OR to_user_id=?').bind(identity, identity));
    if (wave2Tables.has('private_circle_blocks')) stmts.push(db.prepare('DELETE FROM private_circle_blocks WHERE user_id=? OR blocked_user_id=?').bind(identity, identity));
    if (wave2Tables.has('private_circles')) {
      stmts.push(db.prepare('DELETE FROM private_circles WHERE creator_user_id=? AND NOT EXISTS (SELECT 1 FROM private_circle_members WHERE circle_id=private_circles.id AND user_id!=?)').bind(identity, identity));
      stmts.push(db.prepare("UPDATE private_circles SET creator_user_id='deleted_user' WHERE creator_user_id=?").bind(identity));
    }
    if (wave2Tables.has('coaching_referrals')) stmts.push(db.prepare('DELETE FROM coaching_referrals WHERE referrer_user_id=?').bind(identity));
    if (wave2Tables.has('coaching_referral_redemptions')) {
      stmts.push(db.prepare("UPDATE coaching_referral_redemptions SET referrer_user_id='deleted_' || substr(id,1,24) WHERE referrer_user_id=?").bind(identity));
      stmts.push(db.prepare("UPDATE coaching_referral_redemptions SET referred_user_id='deleted_' || substr(id,1,24) WHERE referred_user_id=?").bind(identity));
    }
  }
  if (normalized) {
    for (const identity of identities) stmts.push(db.prepare('INSERT INTO coaching_auth_sessions(user_id,session_id,device_id,created_at,expires_at,revoked_at) VALUES(?,?,?,?,?,?)').bind(identity, '__deleted__', 'system', nowIso, null, nowIso));
  }
  await db.batch(stmts);
  return { deleted: true, userId: user, deletedAt: nowIso, tablesCleared: tables.length + wave2Tables.size, namespacesCleared: identities.length };
}

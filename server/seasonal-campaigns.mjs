// Global seasonal campaign configuration (Dashboard-controlled Ramadan opt-in season)
import { clockNow, isoNow } from './clock.mjs';
import { boolean, localDate, validDate } from '../coaching-shared.mjs';
import { apiError } from '../coaching-error.mjs';

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const RAMADAN_CAMPAIGN_KEY = 'ramadan_season';
const CAMPAIGN_CACHE_TTL_MS = 60_000;
const _campaignIsolateCache = new WeakMap();

export function invalidateRamadanSeasonCache(db, env = null) {
  if (db && typeof db === 'object') _campaignIsolateCache.delete(db);
  if (env?.CACHE_KV && typeof env.CACHE_KV.delete === 'function') {
    Promise.resolve(env.CACHE_KV.delete(`seasonal:${RAMADAN_CAMPAIGN_KEY}`)).catch(() => {});
  }
}

function safeTimingEqual(a, b) {
  const strA = String(a || '');
  const strB = String(b || '');
  if (!strA || strA.length !== strB.length) return false;
  let diff = 0;
  for (let i = 0; i < strA.length; i++) {
    diff |= strA.charCodeAt(i) ^ strB.charCodeAt(i);
  }
  return diff === 0;
}

export function isAdminSecretAuthorized(request, env) {
  const configured = String(env?.ADMIN_API_SECRET || '').trim();
  if (!configured) return false;
  const authHeader = String(request.headers.get('Authorization') || '');
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const altHeader = String(request.headers.get('X-Admin-Key') || '').trim();
  const presented = bearer || altHeader;
  return safeTimingEqual(presented, configured);
}

export function defaultGlobalRamadanSeason(env = null) {
  const envEnabled = env?.RAMADAN_SEASON_ACTIVE === 'true';
  return {
    key: RAMADAN_CAMPAIGN_KEY,
    active: envEnabled,
    enabled: envEnabled,
    seasonId: envEnabled ? (String(env?.RAMADAN_SEASON_ID || '').trim() || 'ramadan_env_active') : null,
    startDate: validDate(env?.RAMADAN_SEASON_START_DATE) ? env.RAMADAN_SEASON_START_DATE : null,
    endDate: validDate(env?.RAMADAN_SEASON_END_DATE) ? env.RAMADAN_SEASON_END_DATE : null,
    defaultIftarTime: HHMM_RE.test(String(env?.RAMADAN_DEFAULT_IFTAR_TIME || '')) ? env.RAMADAN_DEFAULT_IFTAR_TIME : '18:05',
    defaultSuhoorCutoffTime: HHMM_RE.test(String(env?.RAMADAN_DEFAULT_SUHOOR_TIME || '')) ? env.RAMADAN_DEFAULT_SUHOOR_TIME : '04:20',
    updatedAt: null
  };
}

export async function resolveGlobalRamadanSeason(db, env = null, today = localDate(clockNow(), 'Africa/Cairo')) {
  const fallback = defaultGlobalRamadanSeason(env);
  if (!db) return fallback;
  const cacheEnabled = Boolean(env?.CACHE_KV || env?.ENABLE_ISOLATE_CACHE === 'true');
  const nowMs = Date.now();
  let dbCache = null;
  if (cacheEnabled && typeof db === 'object') {
    dbCache = _campaignIsolateCache.get(db);
    if (!dbCache) {
      dbCache = new Map();
      _campaignIsolateCache.set(db, dbCache);
    }
    const cached = dbCache.get(today);
    if (cached && cached.expiresAt > nowMs) {
      return cached.value;
    }
  }
  if (env?.CACHE_KV && typeof env.CACHE_KV.get === 'function') {
    try {
      const kvRaw = await env.CACHE_KV.get(`seasonal:${RAMADAN_CAMPAIGN_KEY}:${today}`);
      if (kvRaw) {
        const parsedKv = JSON.parse(kvRaw);
        if (dbCache) dbCache.set(today, { value: parsedKv, expiresAt: nowMs + CAMPAIGN_CACHE_TTL_MS });
        return parsedKv;
      }
    } catch {}
  }

  let row = null;
  try {
    row = await db.prepare(
      'SELECT key, enabled, season_id, start_date, end_date, default_iftar_time, default_suhoor_cutoff_time, updated_at FROM seasonal_campaigns WHERE key = ?'
    ).bind(RAMADAN_CAMPAIGN_KEY).first();
  } catch (err) {
    if (/no such table/i.test(err?.message || '')) {
      return fallback;
    }
    throw err;
  }
  const resolved = !row
    ? fallback
    : (() => {
        const dbEnabled = Number(row.enabled) === 1 || row.enabled === true;
        const startDate = row.start_date || null;
        const endDate = row.end_date || null;
        const withinWindow = Boolean(
          dbEnabled &&
          (!startDate || !today || today >= startDate) &&
          (!endDate || !today || today <= endDate)
        );
        return {
          key: RAMADAN_CAMPAIGN_KEY,
          active: withinWindow,
          enabled: dbEnabled,
          seasonId: row.season_id || (withinWindow ? `ramadan_${String(today || '').slice(0, 4) || 'season'}` : null),
          startDate,
          endDate,
          defaultIftarTime: HHMM_RE.test(String(row.default_iftar_time || '')) ? row.default_iftar_time : '18:05',
          defaultSuhoorCutoffTime: HHMM_RE.test(String(row.default_suhoor_cutoff_time || '')) ? row.default_suhoor_cutoff_time : '04:20',
          updatedAt: row.updated_at || null
        };
      })();

  if (dbCache) dbCache.set(today, { value: resolved, expiresAt: nowMs + CAMPAIGN_CACHE_TTL_MS });
  if (env?.CACHE_KV && typeof env.CACHE_KV.put === 'function') {
    Promise.resolve(env.CACHE_KV.put(`seasonal:${RAMADAN_CAMPAIGN_KEY}:${today}`, JSON.stringify(resolved), { expirationTtl: 60 })).catch(() => {});
  }
  return resolved;
}

export async function updateGlobalRamadanSeason(db, body = {}, actor = 'admin_dashboard') {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw apiError('INVALID_REQUEST_BODY', 'Request body must be a JSON object.', { status: 400 });
  }
  const enabled = boolean(body.enabled, 'enabled');
  const today = localDate(clockNow(), 'Africa/Cairo');

  let startDate = null;
  if (body.startDate != null && body.startDate !== '') {
    if (!validDate(body.startDate)) {
      throw apiError('INVALID_DATE', 'Invalid calendar date format; expected YYYY-MM-DD.', { status: 400, params: { field: 'startDate' } });
    }
    startDate = body.startDate;
  }
  let endDate = null;
  if (body.endDate != null && body.endDate !== '') {
    if (!validDate(body.endDate)) {
      throw apiError('INVALID_DATE', 'Invalid calendar date format; expected YYYY-MM-DD.', { status: 400, params: { field: 'endDate' } });
    }
    endDate = body.endDate;
  }
  if (startDate && endDate && endDate < startDate) {
    throw apiError('INVALID_DATE_RANGE', 'endDate must be on or after startDate.', { status: 400, params: { field: 'endDate' } });
  }

  const defaultIftarTime = body.defaultIftarTime == null ? '18:05' : String(body.defaultIftarTime).trim();
  const defaultSuhoorCutoffTime = body.defaultSuhoorCutoffTime == null ? '04:20' : String(body.defaultSuhoorCutoffTime).trim();
  if (!HHMM_RE.test(defaultIftarTime) || !HHMM_RE.test(defaultSuhoorCutoffTime)) {
    throw apiError('INVALID_RAMADAN_CONFIG', 'Ramadan season defaults require valid HH:mm iftar and suhoor times.', { status: 400 });
  }

  const rawSeasonId = body.seasonId == null ? '' : String(body.seasonId).trim();
  const seasonId = rawSeasonId ? rawSeasonId.slice(0, 64) : (enabled ? `ramadan_${today.slice(0, 4)}` : null);
  const nowIso = isoNow();

  await db.prepare(
    `INSERT OR REPLACE INTO seasonal_campaigns (
      key, enabled, season_id, start_date, end_date,
      default_iftar_time, default_suhoor_cutoff_time, updated_at, updated_by
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    RAMADAN_CAMPAIGN_KEY,
    enabled ? 1 : 0,
    seasonId,
    startDate,
    endDate,
    defaultIftarTime,
    defaultSuhoorCutoffTime,
    nowIso,
    String(actor || 'admin_dashboard').slice(0, 80)
  ).run();

  invalidateRamadanSeasonCache(db);
  return await resolveGlobalRamadanSeason(db, null, today);
}

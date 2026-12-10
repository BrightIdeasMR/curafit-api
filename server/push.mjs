// Push Token Registry (FCM HTTP v1 & APNs HTTP/2) & Hourly Cron Notification Sweep
// Bilingual AR/EN lock-screen copy personalized with user first name, respects Quiet Hours
// (with Ramadan Suhoor exemption), strictly suppresses food/hydration alerts during IF/Ramadan
// fasting hours, supports 30-minute pre-workout reminders, and prunes unregistered device tokens.

import { fetchWithTimeout, getGoogleServiceAccountToken, signEs256Jwt } from './external-crypto.mjs';
import { createApiError, logEvent } from './logger.mjs';
import { isoNow, clockNow } from './clock.mjs';
import { localTimeParts, validTimeZone, normalizeLocale, dateOffset } from '../coaching-shared.mjs';
import { computeStreakAndEngagement } from './progress-analytics.mjs';
import { getFastingState, isVoluntaryFastActiveOnDate } from './nutrition-tools.mjs';
import { computeWorkoutPrs } from './workouts-insights.mjs';
import { dailyWaterTarget } from './hydration-targets.mjs';
import { computeEffectiveHydrationForDate } from './hydration-credit.mjs';
import { accountRecovery } from './recovery.mjs';
import { workoutSafetyIssues } from './workouts.mjs';
import { computeCycleState } from './wellness-tools.mjs';
import { evaluateProactiveSpecialistNote, localizedSwapNamesAr } from '../proactive-notes.mjs';
import { loadAccount } from './store.mjs';

const PUSH_FETCH_TIMEOUT_MS = 6000;
export const PUSH_OUTBOX_MAX_ATTEMPTS = 5;
const PUSH_RETRY_BASE_MS = 30_000;
const PUSH_RETRY_MAX_MS = 30 * 60_000;

export function buildPushDedupeKey(userId, triggerType, logicalDate) {
  return `${String(userId || '').trim()}:${String(triggerType || '').trim()}:${String(logicalDate || '').trim()}`;
}

export function computePushRetryBackoffMs(attempts) {
  const step = Math.max(0, Number(attempts || 1) - 1);
  return Math.min(PUSH_RETRY_MAX_MS, PUSH_RETRY_BASE_MS * (2 ** step));
}

function generateOutboxId() {
  if (globalThis.crypto?.randomUUID) return `pdo_${globalThis.crypto.randomUUID()}`;
  return `pdo_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function isMissingOutboxTableError(err) {
  return /no such table.*push_dispatch_outbox/i.test(err?.message || '');
}

function extractFirstName(rawName) {
  const cleaned = String(rawName || '').trim();
  if (!cleaned) return '';
  return cleaned.split(/\s+/)[0].slice(0, 32);
}

function hhmmToMinutes(hhmm) {
  if (typeof hhmm !== 'string' || !/^\d{2}:\d{2}$/.test(hhmm)) return null;
  const [h, m] = hhmm.split(':').map(Number);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

function minutesToHhmm(totalMins) {
  const norm = ((totalMins % 1440) + 1440) % 1440;
  return `${String(Math.floor(norm / 60)).padStart(2, '0')}:${String(norm % 60).padStart(2, '0')}`;
}

export function isTimeInSpan(hhmm, start, end) {
  const cur = hhmmToMinutes(hhmm);
  const s = hhmmToMinutes(start);
  const e = hhmmToMinutes(end);
  if (cur == null || s == null || e == null || s === e) return false;
  if (s < e) return cur >= s && cur < e;
  return cur >= s || cur < e;
}

function isRamadanActiveOnDate(ramadanMode, today) {
  if (!ramadanMode?.enabled) return false;
  if (ramadanMode.startDate && today && today < ramadanMode.startDate) return false;
  if (ramadanMode.endDate && today && today > ramadanMode.endDate) return false;
  return true;
}

export function isFastingFoodHydrationSuppressed(account, hhmm, today, nowMs = clockNow()) {
  if (!account || !hhmm) return false;
  const ramadanActive = isRamadanActiveOnDate(account.ramadanMode, today);
  if (ramadanActive) {
    const suhoor = account.ramadanMode.suhoorCutoffTime || '04:20';
    const iftar = account.ramadanMode.iftarTime || '18:05';
    // Suppress food & hydration reminders throughout Ramadan daylight fasting hours
    if (isTimeInSpan(hhmm, suhoor, iftar)) return true;
  }
  const voluntaryActive = !ramadanActive && isVoluntaryFastActiveOnDate(account.voluntaryFastMode, today);
  if (voluntaryActive) {
    const suhoor = account.voluntaryFastMode.suhoorCutoffTime || '04:20';
    const iftar = account.voluntaryFastMode.iftarTime || '18:05';
    // Suppress food & hydration reminders during dawn-to-sunset voluntary fasting hours
    if (isTimeInSpan(hhmm, suhoor, iftar)) return true;
  }
  const fs = account.profile ? getFastingState(account, nowMs) : (account.fastingState || {});
  if (fs.phase === 'fasting') return true;
  const isIf = account.preferences?.diet === 'intermittent_fasting' || (typeof fs.mode === 'string' && fs.mode.startsWith('if_'));
  if (isIf && fs.windowStart && fs.windowEnd && !isTimeInSpan(hhmm, fs.windowStart, fs.windowEnd)) {
    return true;
  }
  return false;
}

export function formatPushNotification(trigger, { locale = 'en', userName = '', params = {} } = {}) {
  const lang = normalizeLocale(locale, 'en') || 'en';
  const firstName = extractFirstName(userName);
  const arGreeting = firstName ? `${firstName}، ` : '';
  const enGreeting = firstName ? `${firstName}, ` : '';
  const minsBefore = Number(params?.minutesBefore || 30);
  const senderFirstName = extractFirstName(params?.senderFirstName || params?.senderName || '');
  const fastingActive = params?.fastingActive === true;

  const messages = {
    daily_checkin_reminder: {
      en: {
        title: 'CuraFit Specialist Team Check-In',
        body: `${enGreeting}share your morning sleep and readiness so your specialists can calibrate today's plan.`
      },
      ar: {
        title: 'متابعة الصباح من فريق مختصي CuraFit',
        body: `${arGreeting}شاركنا نومك وجهوزيتك اليوم ليضبط لك مختصو الفريق خطتك بدقة.`
      }
    },
    pre_workout_reminder: {
      en: {
        title: `Workout Starting in ${minsBefore} Minutes`,
        body: `${enGreeting}your scheduled training session starts in ${minsBefore} minutes. Warm up gradually and focus on clean form.`
      },
      ar: {
        title: `تمرينك بعد ${minsBefore} دقيقة`,
        body: `${arGreeting}حصتك التدريبية تبدأ خلال ${minsBefore} دقيقة. ابدأ بالإحماء التدريجي وركّز على جودة الأداء.`
      }
    },
    meal_reminder: {
      en: {
        title: 'Meal Window Check-In',
        body: `${enGreeting}your planned meal is ready in your eating window. Log what you eat to keep your nutrition specialist updated.`
      },
      ar: {
        title: 'تذكير وجبتك المخططة',
        body: `${arGreeting}حان وقت وجبتك ضمن نافذة الأكل. سجّل ما تتناوله لتبقى متابعتك الغذائية دقيقة.`
      }
    },
    hydration_reminder: {
      en: {
        title: 'Hydration Check-In',
        body: `${enGreeting}take a calm glass of water and stay steady toward today's hydration target.`
      },
      ar: {
        title: 'تذكير شرب الماء',
        body: `${arGreeting}اشرب كوب ماء بهدوء ووزّع احتياجك اليومي بانتظام.`
      }
    },
    coaching_case_review: {
      en: {
        title: 'Your Follow-Up Specialist Checked In',
        body: `${enGreeting}your agreed follow-up step is ready for review whenever you have a minute.`
      },
      ar: {
        title: 'مراجعة خطوة المتابعة مع أخصائيك',
        body: `${arGreeting}خطوة المتابعة التي اتفقنا عليها جاهزة لمراجعتك في أي وقت مناسب لك.`
      }
    },
    weekly_checkin_due: {
      en: {
        title: 'Weekly Specialist Review Ready',
        body: `${enGreeting}review your 7-day progress with the CuraFit Specialist Team and calibrate next week.`
      },
      ar: {
        title: 'مراجعتك الأسبوعية جاهزة',
        body: `${arGreeting}راجع تقدمك خلال 7 أيام مع فريق مختصي CuraFit لضبط خطة الأسبوع القادم.`
      }
    },
    plan_renewal_due: {
      en: {
        title: 'Next Week\'s Plan Awaits',
        body: `${enGreeting}your 7-day nutrition plan is complete. Tap so your nutrition specialist can prepare next week.`
      },
      ar: {
        title: 'خطة الأسبوع الجديد بانتظارك',
        body: `${arGreeting}انتهى أسبوع خطتك الغذائية بنجاح. افتح التطبيق ليجهّز أخصائي التغذية أسبوعك القادم.`
      }
    },
    trial_ending_day5: {
      en: {
        title: 'CuraFit Pro Trial Ending Soon',
        body: `${enGreeting}your 7-day free trial ends in 48 hours. Manage anytime in store settings.`
      },
      ar: {
        title: 'تقترب نهاية تجربة CuraFit Pro',
        body: `${arGreeting}تنتهي تجربتك المجانية خلال 48 ساعة. يمكنك إدارة الاشتراك في أي وقت من إعدادات المتجر.`
      }
    },
    ramadan_suhoor_reminder: {
      en: {
        title: 'Suhoor Hydration & Protein Reminder',
        body: `${enGreeting}your CuraFit Specialist Team reminds you to pace water and protein before Suhoor cutoff.`
      },
      ar: {
        title: 'تذكير السحور والماء قبل الإمساك',
        body: `${arGreeting}فريق مختصي CuraFit يذكّرك بتوزيع الماء والبروتين بهدوء قبل موعد الإمساك.`
      }
    },
    streak_saver_evening: {
      en: {
        title: 'Keep Your Gentle Streak Alive',
        body: fastingActive
          ? `${enGreeting}a quick 10-second readiness check-in or calm mobility log keeps your gentle streak going tonight.`
          : `${enGreeting}a quick check-in, meal, or water log tonight keeps your gentle streak moving smoothly without pressure.`
      },
      ar: {
        title: 'حافظ على استمراريتك الهادئة',
        body: fastingActive
          ? `${arGreeting}تسجيل سريع لجهوزيتك أو متابعتك اليومية يحافظ على سلسلتك الهادئة الليلة دون أي ضغط.`
          : `${arGreeting}تسجيل سريع لوجبة أو كوب ماء أو متابعتك اليومية يحافظ على سلسلتك الهادئة الليلة.`
      }
    },
    friend_challenge_cheer: {
      en: {
        title: 'Challenge Cheer Received',
        body: senderFirstName
          ? `${enGreeting}${senderFirstName} sent you a cheer in your CuraFit challenge!`
          : `${enGreeting}a friend sent you a cheer in your CuraFit challenge!`
      },
      ar: {
        title: 'وصلك تشجيع في التحدي',
        body: senderFirstName
          ? `${arGreeting}أرسل لك ${senderFirstName} تحية تشجيع في تحدي CuraFit!`
          : `${arGreeting}أرسل لك صديقك تحية تشجيع في تحدي CuraFit!`
      }
    },
    proactive_pr_celebration: {
      en: {
        title: 'New Training Milestone!',
        body: `${enGreeting}your strength captain celebrated your new ${params?.exerciseName || 'exercise'} personal record. Tap to see your next target.`
      },
      ar: {
        title: 'إنجاز تدريبي جديد!',
        body: `${arGreeting}كابتن التدريب يهنئك برقم قياسي جديد في ${params?.exerciseName || 'التمرين'}. افتح التطبيق لمعرفة هدفك القادم.`
      }
    },
    proactive_sleep_recovery: {
      en: {
        title: 'CuraFit Specialist Team Recovery Note',
        body: `${enGreeting}after 3 short nights of sleep, your follow-up specialist suggests a calm Readiness Check-In and steady pacing today.`
      },
      ar: {
        title: 'ملاحظة تعافٍ من فريق مختصي CuraFit',
        body: `${arGreeting}بعد 3 ليالٍ من قلة النوم، يقترح أخصائي المتابعة تسجيل جهوزيتك اليوم وتخفيف الضغط التدريبي بهدوء.`
      }
    },
    proactive_protein_swaps: {
      en: {
        title: 'Protein Target Support Note',
        body: `${enGreeting}your nutrition specialist picked 2 regional protein swaps (${Array.isArray(params?.swapNamesEn) && params.swapNamesEn.length ? params.swapNamesEn.join(' / ') : 'inside your plan'}) to help anchor today's protein.`
      },
      ar: {
        title: 'دعم سريع لهدف البروتين',
        body: `${arGreeting}أخصائي التغذية جهّز لك بديلين مناسبين لميزانيتك (${(() => { const arNames = localizedSwapNamesAr(params?.swapKeys); return arNames.length ? arNames.join(' / ') : (Array.isArray(params?.swapNamesAr) && params.swapNamesAr.length ? params.swapNamesAr.join(' / ') : 'داخل خطتك'); })()}) لتقريبك من هدف البروتين اليوم.`
      }
    },
    proactive_lifecycle_adjusted: {
      en: {
        title: 'Plan Calibrated for Today',
        body: `${enGreeting}your CuraFit specialists updated today's plan and pacing to support your current wellness phase.`
      },
      ar: {
        title: 'تم تحديث خطتك لليوم',
        body: `${arGreeting}فريق مختصي CuraFit حدّث خطتك وتوزيع يومك ليناسب مرحلتك الحالية بكل هدوء.`
      }
    },
    cycle_wellness_reminder: {
      en: {
        title: 'CuraFit Daily Wellness Check-In',
        body: params?.fastingActive
          ? `${enGreeting}your CuraFit Specialist Team prepared today's gentle pacing note inside the app.`
          : `${enGreeting}your CuraFit Specialist Team prepared today's gentle pacing and hydration note inside the app.`
      },
      ar: {
        title: 'متابعة يومية من فريق CuraFit',
        body: params?.fastingActive
          ? `${arGreeting}فريق مختصي CuraFit جهّز لك ملاحظة يومية هادئة لتوازن يومك داخل التطبيق.`
          : `${arGreeting}فريق مختصي CuraFit جهّز لك ملاحظة يومية هادئة للتوازن والترطيب داخل التطبيق.`
      }
    },
    pain_t24h_followup: {
      en: {
        title: '24-Hour Joint Check-In',
        body: `${enGreeting}how is your joint feeling today after yesterday's adjustment? Tap to check in with the CuraFit Specialist Team.`
      },
      ar: {
        title: 'متابعة أمان المفصل بعد 24 ساعة',
        body: `${arGreeting}كيف تشعر بمفصلك اليوم بعد مرور 24 ساعة؟ افتح التطبيق لتأكيد حالتك مع فريق مختصي CuraFit.`
      }
    },
    diabetes_48h_inactivity: {
      en: {
        title: 'Gentle Movement Check-In',
        body: `${enGreeting}a calm 10-minute walk today helps support steady energy and recovery. Open your plan when ready.`
      },
      ar: {
        title: 'متابعة نشاط هادئة',
        body: `${arGreeting}مشي هادئ لمدة 10 دقائق اليوم يدعم توازن طاقتك وتعافيك. افتح خطتك وقتما يناسبك.`
      }
    }
  };
  const entry = messages[trigger] || messages.daily_checkin_reminder;
  return { ...(entry[lang] || entry.en), locale: lang };
}

function resolveScheduledWorkoutTimeHhmm(account, today) {
  const prefs = account?.notificationPreferences || {};
  const explicit = prefs.preferredWorkoutTime || account?.onboarding?.workoutPrefs?.preferredWorkoutTime;
  if (explicit && hhmmToMinutes(explicit) != null) return explicit;
  const ramadanActive = isRamadanActiveOnDate(account?.ramadanMode, today);
  const voluntaryActive = !ramadanActive && isVoluntaryFastActiveOnDate(account?.voluntaryFastMode, today);
  if (ramadanActive || voluntaryActive) {
    const cfg = ramadanActive ? account.ramadanMode : account.voluntaryFastMode;
    const iftarMins = hhmmToMinutes(cfg.iftarTime || '18:05') ?? (18 * 60 + 5);
    const timing = cfg.workoutTiming || 'post_iftar';
    if (timing === 'pre_iftar') return minutesToHhmm(iftarMins - 60);
    if (timing === 'post_taraweeh') return '21:30';
    return minutesToHhmm(iftarMins + 90);
  }
  return '18:00';
}

function hasWorkoutScheduledToday(account, today) {
  const wp = account?.workoutPlan;
  if (!wp?.days?.length) return false;
  const weekday = new Date(`${today}T12:00:00Z`).getUTCDay();
  const overrides = (account.scheduleOverrides || []).filter(o => o.planId === wp.id);
  const movedIn = overrides.some(o => o.toDate === today);
  if (movedIn) return true;
  return wp.days.some(d => d.dayIndex === weekday && !overrides.some(o => o.dayIndex === d.dayIndex && o.fromDate === today));
}

async function buildApnsJwt(env) {
  return signEs256Jwt({
    header: { kid: env.APNS_KEY_ID },
    payload: { iss: env.APNS_TEAM_ID, iat: Math.floor(Date.now() / 1000) },
    privateKeyPem: env.APNS_PRIVATE_KEY
  });
}

export function resolveAndroidChannelId(trigger) {
  switch (String(trigger || '').trim().toLowerCase()) {
    case 'pre_workout_reminder':
      return 'curafit_workout_reminders';
    case 'meal_reminder':
    case 'hydration_reminder':
    case 'ramadan_suhoor_reminder':
    case 'proactive_protein_swaps':
      return 'curafit_nutrition_hydration';
    case 'friend_challenge_cheer':
    case 'proactive_pr_celebration':
    case 'streak_saver_evening':
      return 'curafit_social_milestones';
    default:
      return 'curafit_coaching_reminders';
  }
}

async function sendPushMessage(row, trigger, env, authCache, extraParams = {}, account = null) {
  const copy = formatPushNotification(trigger, {
    locale: row.locale || account?.profile?.locale || 'en',
    userName: account?.profile?.name || '',
    params: extraParams
  });
  const noticeParams = { trigger, date: row._localDate || null, locale: copy.locale, ...extraParams };

  if (row.platform === 'android' && env?.FCM_SERVICE_ACCOUNT_JSON) {
    if (!authCache.fcm) {
      authCache.fcm = await getGoogleServiceAccountToken(
        env.FCM_SERVICE_ACCOUNT_JSON,
        'https://www.googleapis.com/auth/firebase.messaging',
        PUSH_FETCH_TIMEOUT_MS
      );
    }
    const projectId = env.FCM_PROJECT_ID || authCache.fcm.projectId;
    const androidChannelId = resolveAndroidChannelId(trigger);
    const res = await fetchWithTimeout(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${authCache.fcm.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: {
          token: row.push_token,
          notification: { title: copy.title, body: copy.body },
          android: { notification: { channel_id: androidChannelId } },
          data: {
            trigger,
            code: trigger.toUpperCase(),
            locale: copy.locale,
            ...(extraParams?.deepLink ? { deepLink: String(extraParams.deepLink) } : {}),
            params: JSON.stringify(noticeParams)
          }
        }
      })
    }, PUSH_FETCH_TIMEOUT_MS);
    if (res.status === 404 || res.status === 410) return { delivered: false, pruneToken: true };
    return { delivered: res.ok, pruneToken: false };
  }

  if (row.platform === 'ios' && env?.APNS_KEY_ID && env?.APNS_TEAM_ID && env?.APNS_PRIVATE_KEY && env?.APNS_BUNDLE_ID) {
    if (!authCache.apnsJwt) authCache.apnsJwt = await buildApnsJwt(env);
    const host = env.APNS_USE_SANDBOX === 'true' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
    const res = await fetchWithTimeout(`${host}/3/device/${encodeURIComponent(row.push_token)}`, {
      method: 'POST',
      headers: {
        authorization: `bearer ${authCache.apnsJwt}`,
        'apns-topic': env.APNS_BUNDLE_ID,
        'apns-push-type': 'alert',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        aps: { alert: { title: copy.title, body: copy.body }, sound: 'default' },
        trigger,
        code: trigger.toUpperCase(),
        locale: copy.locale,
        ...(extraParams?.deepLink ? { deepLink: String(extraParams.deepLink) } : {}),
        params: noticeParams
      })
    }, PUSH_FETCH_TIMEOUT_MS);
    if (res.status === 410) return { delivered: false, pruneToken: true };
    return { delivered: res.ok, pruneToken: false };
  }

  return { delivered: false, dryRun: true, pruneToken: false, preview: copy };
}

export async function registerPushToken(db, userId, body = {}) {
  const deviceId = String(body?.deviceId || '').trim().slice(0, 120);
  const platform = String(body?.platform || '').trim().toLowerCase();
  const token = String(body?.token || '').trim().slice(0, 512);
  if (!deviceId || !['android', 'ios'].includes(platform) || token.length < 10) {
    throw createApiError('Push token registration requires deviceId, platform (android or ios), and token.', 400, {
      code: 'INVALID_PUSH_TOKEN'
    });
  }
  const locale = normalizeLocale(body?.locale, 'en') || 'en';
  const timezone = body?.timezone && validTimeZone(body.timezone) ? body.timezone : 'Africa/Cairo';
  const appVersion = body?.appVersion ? String(body.appVersion).trim().slice(0, 40) : null;
  const now = isoNow();
  await db.batch([
    db.prepare('DELETE FROM coaching_push_tokens WHERE push_token=? AND user_id!=?').bind(token, userId),
    db.prepare(
      'INSERT OR REPLACE INTO coaching_push_tokens(user_id,device_id,platform,push_token,locale,timezone,app_version,updated_at) VALUES(?,?,?,?,?,?,?,?)'
    ).bind(userId, deviceId, platform, token, locale, timezone, appVersion, now)
  ]);
  return { registered: true, deviceId, platform, locale, updatedAt: now };
}

export async function deletePushToken(db, userId, body = {}) {
  const deviceId = String(body?.deviceId || '').trim().slice(0, 120);
  if (!deviceId) {
    throw createApiError('Push token deletion requires deviceId.', 400, { code: 'INVALID_PUSH_TOKEN' });
  }
  await db.prepare('DELETE FROM coaching_push_tokens WHERE user_id=? AND device_id=?').bind(userId, deviceId).run();
  return { removed: true, deviceId };
}

export async function deleteAllPushTokens(db, userId) {
  try {
    await db.prepare('DELETE FROM coaching_push_tokens WHERE user_id=?').bind(userId).run();
  } catch (e) {
    if (!/no such table/i.test(e?.message || '')) throw e;
  }
}

export function isWithinQuietHours(hhmm, start = '22:00', end = '08:00') {
  if (!hhmm || !start || !end || start === end) return false;
  if (start < end) return hhmm >= start && hhmm < end;
  return hhmm >= start || hhmm < end;
}

async function alreadyNoticed(db, userId, quotaKey, windowKey) {
  try {
    const row = await db.prepare('SELECT used_count FROM coaching_usage_quotas WHERE user_id=? AND quota_key=? AND window_key=?')
      .bind(userId, quotaKey, windowKey).first();
    return Number(row?.used_count || 0) > 0;
  } catch (e) {
    if (/no such table/i.test(e?.message || '')) return false;
    return false;
  }
}

async function markNoticed(db, userId, quotaKey, windowKey) {
  try {
    await db.prepare(
      'INSERT OR REPLACE INTO coaching_usage_quotas(user_id,quota_key,window_key,used_count,updated_at) VALUES(?,?,?,1,?)'
    ).bind(userId, quotaKey, windowKey, isoNow()).run();
  } catch {}
}

export async function enqueuePushNotification(env, job, nowMs = Date.now()) {
  if (!env?.DB || !job?.userId || !job?.trigger) {
    return { enqueued: false, duplicate: false, outboxId: null, dedupeKey: null };
  }
  const logicalDate = String(job.logicalDate || job.dedupe?.[1] || 'unknown');
  const dedupeKey = job.dedupeKey || buildPushDedupeKey(job.userId, job.trigger, logicalDate);
  const locale = normalizeLocale(job.locale, 'en') || 'en';
  const copy = formatPushNotification(job.trigger, {
    locale,
    userName: job.userName || '',
    params: job.extraParams || {}
  });
  const payload = {
    trigger: job.trigger,
    extraParams: job.extraParams || {},
    dedupe: Array.isArray(job.dedupe) ? job.dedupe : null,
    userName: job.userName || '',
    locale: copy.locale,
    channelId: resolveAndroidChannelId(job.trigger),
    preview: copy
  };
  const outboxId = generateOutboxId();
  const nowIso = new Date(nowMs).toISOString();
  const maxAttempts = Number(job.maxAttempts || PUSH_OUTBOX_MAX_ATTEMPTS);
  const nextAttemptAt = Number.isFinite(Number(job.nextAttemptAt)) ? Number(job.nextAttemptAt) : nowMs;

  try {
    const res = await env.DB.prepare(
      `INSERT OR IGNORE INTO push_dispatch_outbox
       (id, dedupe_key, user_id, trigger_type, logical_date, locale, payload_json, status, attempts, max_attempts, next_attempt_at, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, NULL, ?, ?)`
    ).bind(
      outboxId,
      dedupeKey,
      job.userId,
      job.trigger,
      logicalDate,
      copy.locale,
      JSON.stringify(payload),
      maxAttempts,
      nextAttemptAt,
      nowIso,
      nowIso
    ).run();
    const inserted = Number(res?.meta?.changes ?? res?.changes ?? 0) > 0;
    if (!inserted) {
      if (job.coalescePayload === true) {
        await env.DB.prepare(
          `UPDATE push_dispatch_outbox
           SET payload_json = ?, locale = ?, next_attempt_at = ?, updated_at = ?
           WHERE dedupe_key = ? AND status = 'queued'`
        ).bind(JSON.stringify(payload), copy.locale, nextAttemptAt, nowIso, dedupeKey).run().catch(() => {});
        logEvent('info', 'push_outbox_coalesced', {
          details: { trigger: job.trigger, dedupeKey, nextAttemptAt }
        });
        return { enqueued: false, duplicate: false, coalesced: true, outboxId: null, dedupeKey };
      }
      logEvent('info', 'push_outbox_duplicate_skipped', {
        details: { trigger: job.trigger, dedupeKey }
      });
      return { enqueued: false, duplicate: true, outboxId: null, dedupeKey };
    }
  } catch (err) {
    if (isMissingOutboxTableError(err)) {
      return { enqueued: false, duplicate: false, tableMissing: true, outboxId: null, dedupeKey };
    }
    throw err;
  }

  if (nextAttemptAt <= nowMs && env?.PUSH_QUEUE && typeof env.PUSH_QUEUE.send === 'function') {
    await env.PUSH_QUEUE.send({
      outboxId,
      dedupeKey,
      userId: job.userId,
      triggerType: job.trigger,
      logicalDate
    });
  }
  logEvent('info', 'push_outbox_enqueued', {
    details: {
      trigger: job.trigger,
      locale: copy.locale,
      deferred: nextAttemptAt > nowMs,
      mode: env?.PUSH_QUEUE?.send ? 'cloudflare_queue' : 'd1_outbox'
    }
  });
  return { enqueued: true, duplicate: false, outboxId, dedupeKey };
}

export async function deliverPushOutboxRecord(
  env,
  record,
  { authCache = {}, nowMs = Date.now(), account = null, userRows = null } = {}
) {
  if (!env?.DB || !record) {
    return { status: 'skipped', delivered: 0, pruned: 0 };
  }
  let payload = {};
  try {
    payload = typeof record.payload_json === 'string' ? JSON.parse(record.payload_json) : (record.payload_json || {});
  } catch {
    payload = {};
  }
  const trigger = payload.trigger || record.trigger_type;
  const extraParams = payload.extraParams || {};
  const dedupe = Array.isArray(payload.dedupe) ? payload.dedupe : null;
  const nowIso = new Date(nowMs).toISOString();

  let devices = userRows;
  if (!Array.isArray(devices)) {
    const res = await env.DB.prepare(
      `SELECT t.user_id, t.device_id, t.platform, t.push_token, t.locale, t.timezone, a.body
       FROM coaching_push_tokens t
       LEFT JOIN coaching_accounts a ON a.user_id = t.user_id
       WHERE t.user_id = ?`
    ).bind(record.user_id).all();
    devices = res?.results || [];
  }

  let resolvedAccount = account;
  if (!resolvedAccount && devices[0]?.body) {
    try { resolvedAccount = JSON.parse(devices[0].body); } catch {}
  }

  if (resolvedAccount) {
    const refRow = devices[0] || {};
    const tz = refRow.timezone || resolvedAccount?.profile?.timezone || 'Africa/Cairo';
    const localParts = localTimeParts(nowMs, tz);
    const hhmm = localParts.time.slice(0, 5);
    const todayLocal = localParts.date;
    const notifPrefs = resolvedAccount?.notificationPreferences || {};
    const exemptSuhoor = notifPrefs.exemptSuhoorFromQuietHours === true;
    const isSuhoorExempt = trigger === 'ramadan_suhoor_reminder' && exemptSuhoor;
    if (!isSuhoorExempt && isWithinQuietHours(hhmm, notifPrefs.quietHoursStart || '22:00', notifPrefs.quietHoursEnd || '08:00')) {
      await env.DB.prepare(
        `UPDATE push_dispatch_outbox SET status='sent', last_error='suppressed_quiet_hours', updated_at=? WHERE id=?`
      ).bind(nowIso, record.id).run();
      return { status: 'sent', delivered: 0, pruned: 0, suppressed: 'quiet_hours' };
    }
    const FOOD_HYDRATION_TRIGGERS = new Set(['meal_reminder', 'hydration_reminder', 'proactive_protein_swaps']);
    if (FOOD_HYDRATION_TRIGGERS.has(trigger) && isFastingFoodHydrationSuppressed(resolvedAccount, hhmm, todayLocal, nowMs)) {
      await env.DB.prepare(
        `UPDATE push_dispatch_outbox SET status='sent', last_error='suppressed_fasting_window', updated_at=? WHERE id=?`
      ).bind(nowIso, record.id).run();
      return { status: 'sent', delivered: 0, pruned: 0, suppressed: 'fasting_window' };
    }
  }

  let delivered = 0;
  let pruned = 0;
  let anyDryRun = false;
  let lastError = null;
  const sender = typeof env?._pushSender === 'function' ? env._pushSender : sendPushMessage;

  for (const row of devices) {
    row._localDate = record.logical_date || row._localDate || null;
    try {
      const res = await sender(row, trigger, env, authCache, extraParams, resolvedAccount);
      if (res?.delivered) {
        delivered++;
      } else if (res?.dryRun) {
        anyDryRun = true;
      } else if (!res?.pruneToken) {
        lastError = String(res?.error || 'push_provider_rejected').slice(0, 240);
      }
      if (res?.pruneToken) {
        await env.DB.prepare('DELETE FROM coaching_push_tokens WHERE user_id=? AND device_id=?')
          .bind(row.user_id, row.device_id).run();
        pruned++;
      }
      logEvent('info', 'push_notification_processed', {
        details: {
          trigger,
          platform: row.platform,
          delivered: Boolean(res?.delivered),
          dryRun: Boolean(res?.dryRun),
          pruned: Boolean(res?.pruneToken)
        }
      });
    } catch (err) {
      lastError = String(err?.message || 'push_error').slice(0, 240);
      logEvent('warn', 'push_notification_failed', {
        details: { trigger, platform: row.platform, error: lastError }
      });
    }
  }

  const allPrunedOrEmpty = devices.length === 0 || pruned === devices.length;
  if (delivered > 0 || anyDryRun || allPrunedOrEmpty) {
    await env.DB.prepare(
      `UPDATE push_dispatch_outbox SET status='sent', last_error=NULL, updated_at=? WHERE id=?`
    ).bind(nowIso, record.id).run();
    if (dedupe && (delivered > 0 || anyDryRun)) {
      await markNoticed(env.DB, record.user_id, dedupe[0], dedupe[1]);
    }
    logEvent('info', 'push_outbox_delivered', {
      details: { trigger, delivered, dryRun: anyDryRun, pruned, attempts: Number(record.attempts || 1) }
    });
    return { status: 'sent', delivered, dryRun: anyDryRun, pruned };
  }

  const attempts = Number(record.attempts || 1);
  const maxAttempts = Number(record.max_attempts || PUSH_OUTBOX_MAX_ATTEMPTS);
  const errorText = lastError || 'push_delivery_failed';

  if (attempts >= maxAttempts) {
    await env.DB.prepare(
      `UPDATE push_dispatch_outbox SET status='dead_letter', last_error=?, updated_at=? WHERE id=?`
    ).bind(errorText, nowIso, record.id).run();
    logEvent('warn', 'push_outbox_dead_letter', {
      details: { trigger, attempts, maxAttempts, error: errorText }
    });
    return { status: 'dead_letter', delivered: 0, pruned, lastError: errorText };
  }

  const delayMs = computePushRetryBackoffMs(attempts);
  const nextAttemptAt = nowMs + delayMs;
  await env.DB.prepare(
    `UPDATE push_dispatch_outbox SET status='queued', next_attempt_at=?, last_error=?, updated_at=? WHERE id=?`
  ).bind(nextAttemptAt, errorText, nowIso, record.id).run();
  logEvent('warn', 'push_outbox_retry_scheduled', {
    details: { trigger, attempts, delayMs, nextAttemptAt, error: errorText }
  });
  return { status: 'retry', delayMs, nextAttemptAt, delivered: 0, pruned, lastError: errorText };
}

export async function drainPushOutbox(env, { nowMs = Date.now(), limit = 50, authCache = {} } = {}) {
  if (!env?.DB) {
    return { claimed: 0, delivered: 0, sent: 0, retried: 0, deadLettered: 0, pruned: 0 };
  }
  const staleSendingBeforeIso = new Date(nowMs - 5 * 60_000).toISOString();
  let dueRows = [];
  try {
    await env.DB.prepare(
      `UPDATE push_dispatch_outbox
       SET status = 'queued', next_attempt_at = ?, updated_at = ?
       WHERE status = 'sending' AND updated_at <= ?`
    ).bind(nowMs, new Date(nowMs).toISOString(), staleSendingBeforeIso).run();
    const res = await env.DB.prepare(
      `SELECT * FROM push_dispatch_outbox
       WHERE status = 'queued' AND next_attempt_at <= ?
       ORDER BY next_attempt_at ASC, created_at ASC
       LIMIT ?`
    ).bind(nowMs, limit).all();
    dueRows = res?.results || [];
  } catch (err) {
    if (isMissingOutboxTableError(err)) {
      return { claimed: 0, delivered: 0, sent: 0, retried: 0, deadLettered: 0, pruned: 0, tableMissing: true };
    }
    throw err;
  }

  let claimed = 0;
  let delivered = 0;
  let sent = 0;
  let retried = 0;
  let deadLettered = 0;
  let pruned = 0;
  const nowIso = new Date(nowMs).toISOString();

  for (const row of dueRows) {
    const claimRes = await env.DB.prepare(
      `UPDATE push_dispatch_outbox
       SET status = 'sending', attempts = attempts + 1, updated_at = ?
       WHERE id = ? AND status = 'queued'`
    ).bind(nowIso, row.id).run();
    const didClaim = Number(claimRes?.meta?.changes ?? claimRes?.changes ?? 0) > 0;
    if (!didClaim) continue;
    claimed++;
    const claimedRow = { ...row, status: 'sending', attempts: Number(row.attempts || 0) + 1 };
    const outcome = await deliverPushOutboxRecord(env, claimedRow, { authCache, nowMs });
    delivered += outcome.delivered || 0;
    pruned += outcome.pruned || 0;
    if (outcome.status === 'sent') sent++;
    else if (outcome.status === 'retry') retried++;
    else if (outcome.status === 'dead_letter') deadLettered++;
  }

  return { claimed, delivered, sent, retried, deadLettered, pruned };
}

export async function handlePushQueueBatch(batch, env, nowMs = Date.now()) {
  const messages = Array.isArray(batch?.messages) ? batch.messages : [];
  const authCache = {};
  let processed = 0;
  let acked = 0;
  let retried = 0;
  let deadLettered = 0;
  let delivered = 0;
  let pruned = 0;

  for (const msg of messages) {
    processed++;
    const body = msg?.body || {};
    let row = null;
    if (env?.DB && body.outboxId) {
      row = await env.DB.prepare('SELECT * FROM push_dispatch_outbox WHERE id = ?').bind(body.outboxId).first();
    } else if (env?.DB && body.dedupeKey) {
      row = await env.DB.prepare('SELECT * FROM push_dispatch_outbox WHERE dedupe_key = ?').bind(body.dedupeKey).first();
    }

    if (!row || row.status === 'sent' || row.status === 'dead_letter') {
      msg?.ack?.();
      acked++;
      continue;
    }

    const nowIso = new Date(nowMs).toISOString();
    const claimRes = await env.DB.prepare(
      `UPDATE push_dispatch_outbox
       SET status = 'sending', attempts = attempts + 1, updated_at = ?
       WHERE id = ? AND status = 'queued'`
    ).bind(nowIso, row.id).run();
    const didClaim = Number(claimRes?.meta?.changes ?? claimRes?.changes ?? 0) > 0;
    if (!didClaim) {
      msg?.ack?.();
      acked++;
      continue;
    }

    const claimedRow = { ...row, status: 'sending', attempts: Number(row.attempts || 0) + 1 };
    const outcome = await deliverPushOutboxRecord(env, claimedRow, { authCache, nowMs });
    delivered += outcome.delivered || 0;
    pruned += outcome.pruned || 0;

    if (outcome.status === 'retry') {
      const delaySeconds = Math.max(30, Math.ceil((outcome.delayMs || PUSH_RETRY_BASE_MS) / 1000));
      msg?.retry?.({ delaySeconds });
      retried++;
    } else {
      if (outcome.status === 'dead_letter') deadLettered++;
      msg?.ack?.();
      acked++;
    }
  }

  return { processed, acked, retried, deadLettered, delivered, pruned };
}

export async function runScheduledNotifications(env, nowMs = Date.now()) {
  if (!env?.DB) return { checked: 0, queued: 0, delivered: 0, pruned: 0, retried: 0, deadLettered: 0, enqueuedOutbox: 0 };
  let checked = 0;
  let queued = 0;
  let delivered = 0;
  let pruned = 0;
  let enqueuedOutbox = 0;
  let outboxTableMissing = false;
  const authCache = {};
  let lastRowId = 0;
  const BATCH_SIZE = 200;

  while (true) {
    let rows = [];
    try {
      const res = await env.DB.prepare(
        `SELECT t.rowid AS _rid, t.user_id, t.device_id, t.platform, t.push_token, t.locale, t.timezone,
                a.body,
                (SELECT expires_at FROM coaching_subscriptions s WHERE s.user_id = t.user_id AND s.status = 'trialing' ORDER BY s.expires_at DESC LIMIT 1) AS trial_expires_at
         FROM coaching_push_tokens t
         LEFT JOIN coaching_accounts a ON a.user_id = t.user_id
         WHERE t.rowid > ?
         ORDER BY t.rowid ASC
         LIMIT ?`
      ).bind(lastRowId, BATCH_SIZE).all();
      rows = res?.results || [];
    } catch (err) {
      if (/no such table/i.test(err?.message || '')) break;
      throw err;
    }
    if (!rows.length) break;
    lastRowId = Number(rows[rows.length - 1]._rid || lastRowId);
    checked += rows.length;

    // Group device tokens by user_id so multi-device accounts hydrate once and deliver to all devices before deduping
    const byUser = new Map();
    for (const row of rows) {
      if (!byUser.has(row.user_id)) byUser.set(row.user_id, []);
      byUser.get(row.user_id).push(row);
    }

    for (const [userId, userRows] of byUser.entries()) {
      const primaryRow = userRows[0];
      try {
      let account = null;
      try { account = primaryRow.body ? JSON.parse(primaryRow.body) : null; } catch {}
      const profileTz = account?.profile?.timezone;
      const rowTz = primaryRow.timezone && validTimeZone(primaryRow.timezone) ? primaryRow.timezone : null;
      const tz = (profileTz && validTimeZone(profileTz) && (!rowTz || rowTz === 'Africa/Cairo'))
        ? profileTz
        : (rowTz || (profileTz && validTimeZone(profileTz) ? profileTz : 'Africa/Cairo'));
      const parts = localTimeParts(nowMs, tz);
      const hhmm = parts.time.slice(0, 5);
      const today = parts.date;
      for (const r of userRows) r._localDate = today;
      const prefs = account?.notificationPreferences || {};
      const channels = Array.isArray(prefs.channels) ? prefs.channels : ['in_app', 'push'];
      const pushAllowed = channels.includes('push') || !prefs.channels || prefs.channelsConfigured !== true;
      if (!pushAllowed) continue;

      const quiet = isWithinQuietHours(hhmm, prefs.quietHoursStart || '22:00', prefs.quietHoursEnd || '08:00');
      const fastingSuppressed = isFastingFoodHydrationSuppressed(account, hhmm, today, nowMs);
      const hour = Number(hhmm.slice(0, 2));
      const nowMins = hhmmToMinutes(hhmm);
      const triggers = [];
      const track = account?.onboarding?.serviceTrack || 'nutrition_and_workouts';

      const quietStartMinsPre = hhmmToMinutes(prefs.quietHoursStart || '22:00') ?? (22 * 60);
      const defaultSaverMinsPre = 20 * 60 + 30;
      const targetSaverMinsPre = quietStartMinsPre >= 18 * 60 ? Math.min(defaultSaverMinsPre, quietStartMinsPre - 60) : defaultSaverMinsPre;
      const saverHourPre = Math.floor(targetSaverMinsPre / 60);
      const needsWorkoutCheck = !quiet && track !== 'nutrition_only' && prefs.workoutReminder !== false && hasWorkoutScheduledToday(account, today);
      const hasDiabetesUser = Array.isArray(account?.profile?.diseases) && account.profile.diseases.some(d => ['diabetes', 'diabetes_t1', 'diabetes_t2'].includes(d));
      const needsFullHistory = hour === 14 || hour === saverHourPre || hour === 10;
      const needsTodayLogs = hour === 9 || hour === 13 || hour === 15 || (hour === 16 && hasDiabetesUser) || hour === 19 || needsWorkoutCheck;

      const isDailyHours = hour === 9 || hour === 13 || hour === 15 || (hour === 16 && hasDiabetesUser) || hour === 19 || needsWorkoutCheck;
      if (account && account._normalizedStorageVersion >= 2 && (needsFullHistory || isDailyHours)) {
        try {
          // Load full history on PR/streak hours; slice selectively on daily reminder hours to reduce D1 reads
          account = await loadAccount(
            env.DB,
            userId,
            needsFullHistory
              ? {}
              : { windowDays: 7, slices: ['food', 'water', 'checkins', 'workout', 'cardio', 'activity', 'cycle'] }
          );
        } catch {}
      }
      const ramadanActive = isRamadanActiveOnDate(account?.ramadanMode, today);
      const voluntaryActive = !ramadanActive && isVoluntaryFastActiveOnDate(account?.voluntaryFastMode, today);

      // 1. Suhoor reminder during active Ramadan or active Voluntary Fast day (exempt from Quiet Hours when exemptSuhoorFromQuietHours is true)
      if ((ramadanActive || voluntaryActive) && prefs.ramadanSuhoorReminder === true) {
        const suhoorClock = (ramadanActive ? account.ramadanMode.suhoorCutoffTime : account.voluntaryFastMode.suhoorCutoffTime) || '04:20';
        const suhoorH = Number(suhoorClock.slice(0, 2));
        const remindH = (suhoorH + 23) % 24;
        if (hour === remindH && (!quiet || prefs.exemptSuhoorFromQuietHours === true)) {
          if (!(await alreadyNoticed(env.DB, userId, 'push_notice_ramadan_suhoor', today))) {
            triggers.push({ trigger: 'ramadan_suhoor_reminder', dedupe: ['push_notice_ramadan_suhoor', today] });
          }
        }
      }

      if (!quiet) {
        const coachingPaused = Boolean(
          account?.coachingPause?.active &&
          (!account.coachingPause.pauseUntil || today <= account.coachingPause.pauseUntil)
        );
        // 2. Daily readiness check-in reminder at 09:00 local (skip if already checked in today)
        if (!coachingPaused && hour === 9 && prefs.dailyReminder !== false) {
          const alreadyCheckedIn = (account?.checkins || []).some(c => c.date === today);
          if (!alreadyCheckedIn && !(await alreadyNoticed(env.DB, userId, 'push_notice_daily_checkin', today))) {
            triggers.push({ trigger: 'daily_checkin_reminder', dedupe: ['push_notice_daily_checkin', today] });
          }
        }

        // 3. Pre-workout reminder (default 30 min before scheduled workout time; skipped if completed or clinical safety stop active)
        if (!coachingPaused && needsWorkoutCheck) {
          const alreadyWorkedOutToday = (account?.sessions || []).some(x => x.date === today && x.status === 'completed');
          const ready = account?.profile ? accountRecovery(account, nowMs, tz) : { status: 'green' };
          const hasSafetyHold = ready.status === 'stop' || ready.status === 'illness_hold' || account?.onboarding?.workoutPrefs?.parqRedFlag === true || (account?.workoutPlan ? workoutSafetyIssues(account).length > 0 : false);
          if (!alreadyWorkedOutToday && !hasSafetyHold) {
            const minsBefore = Number(prefs.preferredWorkoutReminderMinutesBefore || 30);
            const workoutHhmm = resolveScheduledWorkoutTimeHhmm(account, today);
            const workoutMins = hhmmToMinutes(workoutHhmm);
            if (workoutMins != null && nowMins != null) {
              const diffToWorkout = (workoutMins - nowMins + 1440) % 1440;
              const inWindow = diffToWorkout >= 0 && diffToWorkout <= minsBefore + 30;
              if (inWindow && !(await alreadyNoticed(env.DB, userId, 'push_notice_pre_workout', today))) {
                triggers.push({
                  trigger: 'pre_workout_reminder',
                  extraParams: { minutesBefore: minsBefore, scheduledTime: workoutHhmm, deepLink: 'curafit://workouts/today' },
                  dedupe: ['push_notice_pre_workout', today]
                });
              }
            }
          }
        }

        // 4. Optional meal & hydration reminders — strictly suppressed during active IF fasting or Ramadan daylight hours, or when already met
        if (!coachingPaused && !fastingSuppressed) {
          if (track !== 'workouts_only' && prefs.mealReminders === true && (hour === 13 || hour === 19)) {
            const mWin = `${today}:${hour}`;
            const todayFoodComplete = Boolean((account?.foodLogs || []).find(f => f.date === today)?.complete);
            const loggedRecently = (account?.foodEntries || []).some(e => e.date === today && e.at && Math.abs(nowMs - Date.parse(e.at)) < 3 * 3600000);
            if (!todayFoodComplete && !loggedRecently && !(await alreadyNoticed(env.DB, userId, 'push_notice_meal', mWin))) {
              triggers.push({ trigger: 'meal_reminder', extraParams: { deepLink: 'curafit://nutrition/today' }, dedupe: ['push_notice_meal', mWin] });
            }
          }
          if (prefs.waterReminder === true && hour === 15) {
            const wTargetObj = account?.profile ? dailyWaterTarget(account, today) : { targetCups: 8, targetMl: 2000, liters: 2, clinicianGuided: false };
            const effHydration = computeEffectiveHydrationForDate(account, today, wTargetObj);
            const waterMet = effHydration.effectiveHydrationMl >= Math.ceil(effHydration.targetMl * 0.8);
            if (!waterMet && !(await alreadyNoticed(env.DB, userId, 'push_notice_hydration', today))) {
              triggers.push({ trigger: 'hydration_reminder', extraParams: { deepLink: 'curafit://hydration' }, dedupe: ['push_notice_hydration', today] });
            }
          }
        }

        // 5. Coaching case follow-up due today at 10:00 local (reads normalized coaching_cases table + fallback)
        if (!coachingPaused && hour === 10) {
          let cases = Array.isArray(account?.coachingCases) ? account.coachingCases : [];
          if (!cases.length) {
            try {
              const caseRows = await env.DB.prepare('SELECT body FROM coaching_cases WHERE user_id=?').bind(userId).all();
              cases = (caseRows?.results || []).map(r => { try { return JSON.parse(r.body); } catch { return null; } }).filter(Boolean);
            } catch {}
          }
          const dueCase = cases.find(c => c.reviewOn === today && c.status === 'accepted');
          if (dueCase) {
            const cWin = `${dueCase.id || 'case'}:${today}`;
            if (!(await alreadyNoticed(env.DB, userId, 'push_notice_coaching_case', cWin))) {
              triggers.push({ trigger: 'coaching_case_review', extraParams: dueCase.id ? { caseId: dueCase.id } : {}, dedupe: ['push_notice_coaching_case', cWin] });
            }
          }
        }
        // 5b. Discreet cycle wellness reminder at 10:00 local (zero cycle/period terms on lock screen)
        if (!coachingPaused && hour === 10 && prefs.cycleReminders === true && account?.cycleSettings?.enabled) {
          const cyc = computeCycleState(account, nowMs);
          if (cyc?.enabled && ['menstrual', 'late_luteal'].includes(cyc.phase)) {
            if (!(await alreadyNoticed(env.DB, userId, 'push_notice_cycle_wellness', today))) {
              triggers.push({ trigger: 'cycle_wellness_reminder', extraParams: { fastingActive: fastingSuppressed, deepLink: 'curafit://today' }, dedupe: ['push_notice_cycle_wellness', today] });
            }
          }
        }
        // 6. Weekly check-in due at 10:00 local
        if (!coachingPaused && hour === 10 && prefs.weeklyReviewReminder !== false && account?.profile) {
          const { engagementState } = computeStreakAndEngagement(account, nowMs);
          if (engagementState.weeklyCheckinDue && !(await alreadyNoticed(env.DB, userId, 'push_notice_weekly_checkin', today))) {
            triggers.push({ trigger: 'weekly_checkin_due', dedupe: ['push_notice_weekly_checkin', today] });
          }
        }
        // 7. Expired nutrition plan renewal at 11:00 local (checks planRefs since plans[] is stripped in D1 body)
        if (!coachingPaused && hour === 11 && account?.active_plan_id) {
          const activePlan = (account.plans || []).find(p => p.id === account.active_plan_id);
          const activeRef = (account.planRefs || []).find(p => p.id === account.active_plan_id);
          const endDate = activePlan?.days?.at(-1)?.date || activeRef?.end_date;
          if (endDate && endDate < today) {
            const win = `${account.active_plan_id}:${endDate}`;
            if (!(await alreadyNoticed(env.DB, userId, 'push_notice_plan_renewal', win))) {
              triggers.push({ trigger: 'plan_renewal_due', dedupe: ['push_notice_plan_renewal', win] });
            }
          }
        }
        // 8. Pro Trial Day-5 notice (<= 48h remaining) at 12:00 local (deduped once per trial cycle)
        if (hour === 12 && primaryRow.trial_expires_at) {
          const remainingMs = Date.parse(primaryRow.trial_expires_at) - nowMs;
          if (remainingMs > 0 && remainingMs <= 48 * 3600000) {
            const win = String(primaryRow.trial_expires_at);
            if (!(await alreadyNoticed(env.DB, userId, 'push_notice_trial_day5', win))) {
              triggers.push({ trigger: 'trial_ending_day5', dedupe: ['push_notice_trial_day5', win] });
            }
          }
        }
        // 8b. Proactive Milestone Specialist Micro-Notes (4 triggers, strictly Max 1/day per user)
        if (!coachingPaused && hour === 14 && prefs.specialistNotesReminder !== false && account?.profile) {
          if (!(await alreadyNoticed(env.DB, userId, 'push_notice_proactive_specialist', today))) {
            const recentPrs = track === 'nutrition_only' ? [] : computeWorkoutPrs(account, { since: dateOffset(today, -1) }).items;
            const proactiveNote = evaluateProactiveSpecialistNote(account, today, nowMs, {
              recentPrs,
              allowFoodSwaps: !fastingSuppressed
            });
            if (proactiveNote) {
              // Zero PII on OS lock screen for lifecycle note (never expose cycle/pregnancy terms on lock screen)
              const safeParams = proactiveNote.trigger === 'proactive_lifecycle_adjusted'
                ? { code: proactiveNote.code, deepLink: 'curafit://today' }
                : { ...(proactiveNote.params || {}), code: proactiveNote.code, deepLink: 'curafit://today' };
              triggers.push({
                trigger: proactiveNote.trigger,
                extraParams: safeParams,
                dedupe: ['push_notice_proactive_specialist', today]
              });
            }
          }
        }
        // 9. Evening Streak Saver (20:30 local or 60 min before Quiet Hours, only when streak >= 2 and today not yet qualified)
        if (!coachingPaused && prefs.streakSaverReminder !== false && account?.profile) {
          const quietStartMins = hhmmToMinutes(prefs.quietHoursStart || '22:00') ?? (22 * 60);
          const defaultSaverMins = 20 * 60 + 30;
          const targetSaverMins = quietStartMins >= 18 * 60 ? Math.min(defaultSaverMins, quietStartMins - 60) : defaultSaverMins;
          const saverHour = Math.floor(targetSaverMins / 60);
          if (hour === saverHour) {
            const { streakSummary } = computeStreakAndEngagement(account, nowMs);
            if (!streakSummary.todayQualified && streakSummary.currentDays >= 2) {
              if (!(await alreadyNoticed(env.DB, userId, 'push_notice_streak_saver', today))) {
                triggers.push({
                  trigger: 'streak_saver_evening',
                  extraParams: {
                    fastingActive: fastingSuppressed,
                    streakDays: streakSummary.currentDays,
                    deepLink: 'curafit://today'
                  },
                  dedupe: ['push_notice_streak_saver', today]
                });
              }
            }
          }
        }
        // 10. Diabetic 48h inactivity gentle movement check at 16:00 local (strictly zero disease disclosure on lock screen)
        if (!coachingPaused && hasDiabetesUser && hour === 16 && account?.profile) {
          const cutoff48Date = dateOffset(today, -1);
          const hadWorkout = (account.workoutLogs || []).some(l => l.date >= cutoff48Date) || (account.sessions || []).some(x => x.date >= cutoff48Date && x.status !== 'missed');
          const hadCardio = (account.cardioLogs || []).some(c => c.date >= cutoff48Date);
          const hadSteps = (account.activityLogs || []).some(a => a.date >= cutoff48Date && Number(a.steps || 0) >= 1500);
          if (!hadWorkout && !hadCardio && !hadSteps && !(await alreadyNoticed(env.DB, userId, 'push_notice_diabetes_movement', today))) {
            triggers.push({
              trigger: 'diabetes_48h_inactivity',
              extraParams: { deepLink: 'curafit://today' },
              dedupe: ['push_notice_diabetes_movement', today]
            });
          }
        }
      }

      for (const item of triggers) {
        const logicalDate = today;
        if (!outboxTableMissing) {
          const enq = await enqueuePushNotification(env, {
            userId,
            trigger: item.trigger,
            logicalDate,
            locale: primaryRow.locale || account?.profile?.locale || 'en',
            userName: account?.profile?.name || '',
            extraParams: item.extraParams || {},
            dedupe: item.dedupe || null
          }, nowMs);
          if (enq.tableMissing) {
            outboxTableMissing = true;
          } else {
            if (enq.enqueued) {
              enqueuedOutbox++;
              queued += userRows.length;
            }
            continue;
          }
        }

        // Legacy fallback when push_dispatch_outbox table is absent in minimal mocks
        let anyDeliveredOrDryRun = false;
        for (const row of userRows) {
          queued++;
          try {
            const res = await sendPushMessage(row, item.trigger, env, authCache, item.extraParams || {}, account);
            if (res.delivered) {
              delivered++;
              anyDeliveredOrDryRun = true;
            } else if (res.dryRun) {
              anyDeliveredOrDryRun = true;
            }
            if (res.pruneToken) {
              await env.DB.prepare('DELETE FROM coaching_push_tokens WHERE user_id=? AND device_id=?').bind(row.user_id, row.device_id).run();
              pruned++;
            }
            logEvent('info', 'push_notification_processed', {
              details: {
                trigger: item.trigger,
                platform: row.platform,
                delivered: res.delivered,
                dryRun: Boolean(res.dryRun),
                pruned: Boolean(res.pruneToken)
              }
            });
          } catch (err) {
            logEvent('warn', 'push_notification_failed', {
              details: { trigger: item.trigger, platform: row.platform, error: err?.message || 'push_error' }
            });
          }
        }
        if (item.dedupe && anyDeliveredOrDryRun) {
          await markNoticed(env.DB, userId, item.dedupe[0], item.dedupe[1]);
        }
      }
      } catch (rowErr) {
        logEvent('warn', 'push_row_processing_failed', { details: { platform: primaryRow.platform, error: rowErr?.message || 'row_error' } });
      }
    }
  }

  let retried = 0;
  let deadLettered = 0;
  let queueDispatched = 0;
  const usesExternalQueue = Boolean(env?.PUSH_QUEUE && (typeof env.PUSH_QUEUE.send === 'function' || typeof env.PUSH_QUEUE.sendBatch === 'function'));
  if (!outboxTableMissing) {
    if (!usesExternalQueue) {
      const drained = await drainPushOutbox(env, { nowMs, limit: 100, authCache });
      delivered += drained.delivered || 0;
      pruned += drained.pruned || 0;
      retried = drained.retried || 0;
      deadLettered = drained.deadLettered || 0;
    } else {
      // Dispatch due retry / deferred outbox rows onto PUSH_QUEUE so cron-backed deferred pushes are never stranded
      try {
        const dueRes = await env.DB.prepare(
          `SELECT id, dedupe_key, user_id, trigger_type, logical_date FROM push_dispatch_outbox
           WHERE status = 'queued' AND next_attempt_at <= ?
           ORDER BY next_attempt_at ASC
           LIMIT 100`
        ).bind(nowMs).all();
        const dueRows = dueRes?.results || [];
        if (dueRows.length > 0) {
          if (typeof env.PUSH_QUEUE.sendBatch === 'function') {
            await env.PUSH_QUEUE.sendBatch(dueRows.map(r => ({
              body: { outboxId: r.id, dedupeKey: r.dedupe_key, userId: r.user_id, trigger: r.trigger_type, logicalDate: r.logical_date }
            })));
          } else {
            for (const r of dueRows) {
              await env.PUSH_QUEUE.send({ outboxId: r.id, dedupeKey: r.dedupe_key, userId: r.user_id, trigger: r.trigger_type, logicalDate: r.logical_date });
            }
          }
          queueDispatched = dueRows.length;
        }
      } catch (err) {
        if (!isMissingOutboxTableError(err)) throw err;
      }
    }
  }

  return {
    checked,
    queued,
    delivered,
    pruned,
    retried,
    deadLettered,
    enqueuedOutbox,
    queueDispatched,
    mode: usesExternalQueue ? 'cloudflare_queue' : (outboxTableMissing ? 'direct_legacy' : 'd1_outbox')
  };
}

export async function sendFriendChallengeCheerPush(
  env,
  targetUserId,
  { senderFirstName = '', challengeId = null, reactionCode = 'cheer', deepLink = null } = {},
  nowMs = Date.now()
) {
  if (!env?.DB || !targetUserId) return { queued: 0, delivered: 0, suppressed: true };
  let rows = [];
  try {
    const res = await env.DB.prepare(
      `SELECT t.user_id, t.device_id, t.platform, t.push_token, t.locale, t.timezone, a.body
       FROM coaching_push_tokens t
       LEFT JOIN coaching_accounts a ON a.user_id = t.user_id
       WHERE t.user_id = ?`
    ).bind(targetUserId).all();
    rows = res?.results || [];
  } catch {
    return { queued: 0, delivered: 0, suppressed: true };
  }
  if (!rows.length) return { queued: 0, delivered: 0, suppressed: false };

  const authCache = {};
  let queued = 0;
  let delivered = 0;
  let suppressed = false;

  for (const row of rows) {
    let account = null;
    try { account = row.body ? JSON.parse(row.body) : null; } catch {}
    const profileTz = account?.profile?.timezone;
    const tz = (row.timezone && validTimeZone(row.timezone))
      ? row.timezone
      : ((profileTz && validTimeZone(profileTz)) ? profileTz : 'Africa/Cairo');
    const parts = localTimeParts(nowMs, tz);
    const hhmm = parts.time.slice(0, 5);
    const today = parts.date;
    row._localDate = today;
    const prefs = account?.notificationPreferences || {};
    const channels = Array.isArray(prefs.channels) ? prefs.channels : ['in_app', 'push'];
    const pushAllowed = channels.includes('push') || !prefs.channels || prefs.channelsConfigured !== true;
    if (!pushAllowed || prefs.challengeNotifications === false) {
      suppressed = true;
      continue;
    }
    const quiet = isWithinQuietHours(hhmm, prefs.quietHoursStart || '22:00', prefs.quietHoursEnd || '08:00');
    const ramadanActive = isRamadanActiveOnDate(account?.ramadanMode, today);
    const voluntaryActive = !ramadanActive && isVoluntaryFastActiveOnDate(account?.voluntaryFastMode, today);
    const ramadanDaylight = ramadanActive && isTimeInSpan(hhmm, account.ramadanMode.suhoorCutoffTime || '04:20', account.ramadanMode.iftarTime || '18:05');
    const voluntaryDaylight = voluntaryActive && isTimeInSpan(hhmm, account.voluntaryFastMode.suhoorCutoffTime || '04:20', account.voluntaryFastMode.iftarTime || '18:05');
    if (quiet || ramadanDaylight || voluntaryDaylight) {
      suppressed = true;
      continue;
    }
    queued++;
    try {
      const res = await sendPushMessage(
        row,
        'friend_challenge_cheer',
        env,
        authCache,
        {
          senderFirstName: extractFirstName(senderFirstName),
          reactionCode: String(reactionCode || 'cheer').slice(0, 40),
          ...(challengeId ? { challengeId } : {}),
          deepLink: deepLink || (challengeId ? `curafit://challenges/friends/${challengeId}` : 'curafit://challenges')
        },
        account
      );
      if (res.delivered) delivered++;
      if (res.pruneToken) {
        await env.DB.prepare('DELETE FROM coaching_push_tokens WHERE user_id=? AND device_id=?').bind(row.user_id, row.device_id).run();
      }
    } catch (err) {
      logEvent('warn', 'push_notification_failed', { details: { trigger: 'friend_challenge_cheer', platform: row.platform, error: err?.message || 'push_error' } });
    }
  }
  return { queued, delivered, suppressed };
}

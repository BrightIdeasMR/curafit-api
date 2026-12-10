import { sql } from 'drizzle-orm';
import { sqliteTable, text, integer, real, primaryKey, index } from 'drizzle-orm/sqlite-core';

// Core Account & Sync Tables (0000-0005, 0010-0011, 0020)
export const accounts = sqliteTable('coaching_accounts', {
  userId: text('user_id').primaryKey(),
  revision: integer('revision').notNull(),
  body: text('body').notNull()
});

export const requests = sqliteTable('coaching_requests', {
  userId: text('user_id').notNull(),
  requestKey: text('request_key').notNull(),
  digest: text('digest').notNull(),
  response: text('response').notNull(),
  createdAt: text('created_at')
}, t => [
  primaryKey({ columns: [t.userId, t.requestKey] }),
  index('idx_coaching_requests_created').on(t.createdAt)
]);

export const plans = sqliteTable('coaching_plans', {
  userId: text('user_id').notNull(),
  planId: text('plan_id').notNull(),
  createdAt: text('created_at').notNull(),
  body: text('body').notNull()
}, t => [primaryKey({ columns: [t.userId, t.planId] })]);

export const changes = sqliteTable('coaching_changes', {
  userId: text('user_id').notNull(),
  revision: integer('revision').notNull(),
  action: text('action').notNull(),
  at: text('at').notNull()
}, t => [
  primaryKey({ columns: [t.userId, t.revision] }),
  index('idx_changes_at').on(t.at)
]);

export const workoutPlans = sqliteTable('coaching_workout_plans', {
  userId: text('user_id').notNull(),
  planId: text('plan_id').notNull(),
  body: text('body').notNull()
}, t => [primaryKey({ columns: [t.userId, t.planId] })]);

export const foodEntries = sqliteTable('coaching_food_entries', {
  userId: text('user_id').notNull(),
  entryId: text('entry_id').notNull(),
  date: text('date').notNull(),
  slot: text('slot').notNull(),
  source: text('source').notNull(),
  updatedAt: text('updated_at').notNull(),
  deleted: integer('deleted').default(0).notNull(),
  body: text('body').notNull()
}, t => [
  primaryKey({ columns: [t.userId, t.entryId] }),
  index('idx_food_entries_user_date').on(t.userId, t.date),
  index('idx_food_entries_user_date_active').on(t.userId, t.date).where(sql`deleted = 0`)
]);

export const waterLogs = sqliteTable('coaching_water_logs', {
  userId: text('user_id').notNull(),
  date: text('date').notNull(),
  cups: integer('cups').notNull(),
  liters: text('liters').notNull(),
  updatedAt: text('updated_at').notNull(),
  body: text('body').notNull()
}, t => [primaryKey({ columns: [t.userId, t.date] })]);

export const weightLogs = sqliteTable('coaching_weight_logs', {
  userId: text('user_id').notNull(),
  date: text('date').notNull(),
  kg: text('kg').notNull(),
  source: text('source').default('manual').notNull(),
  updatedAt: text('updated_at').notNull(),
  body: text('body').notNull()
}, t => [primaryKey({ columns: [t.userId, t.date] })]);

export const workoutLogs = sqliteTable('coaching_workout_logs', {
  userId: text('user_id').notNull(),
  logId: text('log_id').notNull(),
  date: text('date').notNull(),
  exerciseId: text('exercise_id').notNull(),
  planId: text('plan_id').notNull(),
  updatedAt: text('updated_at').notNull(),
  deleted: integer('deleted').default(0).notNull(),
  body: text('body').notNull()
}, t => [
  primaryKey({ columns: [t.userId, t.logId] }),
  index('idx_workout_logs_user_date').on(t.userId, t.date),
  index('idx_workout_logs_user_date_active').on(t.userId, t.date).where(sql`deleted = 0`)
]);

export const sessions = sqliteTable('coaching_sessions', {
  userId: text('user_id').notNull(),
  sessionId: text('session_id').notNull(),
  date: text('date').notNull(),
  dayIndex: integer('day_index').notNull(),
  status: text('status').notNull(),
  updatedAt: text('updated_at').notNull(),
  body: text('body').notNull()
}, t => [
  primaryKey({ columns: [t.userId, t.sessionId] }),
  index('idx_sessions_user_date').on(t.userId, t.date),
  index('idx_sessions_user_date_desc').on(t.userId, t.date)
]);

export const checkins = sqliteTable('coaching_checkins', {
  userId: text('user_id').notNull(),
  date: text('date').notNull(),
  at: text('at').notNull(),
  body: text('body').notNull()
}, t => [primaryKey({ columns: [t.userId, t.date] })]);

export const syncOutbox = sqliteTable('coaching_sync_outbox', {
  userId: text('user_id').notNull(),
  seq: integer('seq').notNull(),
  revision: integer('revision').notNull(),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull(),
  op: text('op').notNull(),
  at: text('at').notNull(),
  payload: text('payload').notNull()
}, t => [
  primaryKey({ columns: [t.userId, t.seq] }),
  index('idx_sync_outbox_user_rev').on(t.userId, t.revision),
  index('idx_sync_outbox_at').on(t.at)
]);

export const authSessions = sqliteTable('coaching_auth_sessions', {
  userId: text('user_id').notNull(),
  sessionId: text('session_id').notNull(),
  deviceId: text('device_id'),
  createdAt: text('created_at').notNull(),
  expiresAt: text('expires_at'),
  revokedAt: text('revoked_at')
}, t => [
  primaryKey({ columns: [t.userId, t.sessionId] }),
  index('idx_auth_sessions_user_revoked').on(t.userId, t.revokedAt),
  index('idx_auth_sessions_ttl').on(t.expiresAt, t.revokedAt)
]);

export const accountConsents = sqliteTable('coaching_account_consents', {
  userId: text('user_id').notNull(),
  consentType: text('consent_type').notNull(),
  version: text('version').notNull(),
  accepted: integer('accepted').notNull(),
  at: text('at').notNull()
}, t => [primaryKey({ columns: [t.userId, t.consentType] })]);

export const coachingCases = sqliteTable('coaching_cases', {
  userId: text('user_id').notNull(),
  caseId: text('case_id').notNull(),
  date: text('date').notNull(),
  body: text('body').notNull()
}, t => [
  primaryKey({ columns: [t.userId, t.caseId] }),
  index('idx_cases_user_date').on(t.userId, t.date),
  index('idx_cases_user_date_desc').on(t.userId, t.date)
]);

export const coachingFeedback = sqliteTable('coaching_feedback', {
  userId: text('user_id').notNull(),
  feedbackId: text('feedback_id').notNull(),
  date: text('date').notNull(),
  body: text('body').notNull()
}, t => [
  primaryKey({ columns: [t.userId, t.feedbackId] }),
  index('idx_feedback_user_date').on(t.userId, t.date),
  index('idx_feedback_user_date_desc').on(t.userId, t.date)
]);

export const users = sqliteTable('coaching_users', {
  userId: text('user_id').primaryKey(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  displayName: text('display_name'),
  avatarUrl: text('avatar_url'),
  entitlement: text('entitlement').default('free').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull()
});

export const refreshTokens = sqliteTable('coaching_refresh_tokens', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id').notNull(),
  sessionId: text('session_id').notNull(),
  deviceId: text('device_id'),
  createdAt: text('created_at').notNull(),
  expiresAt: text('expires_at').notNull(),
  rotatedAt: text('rotated_at'),
  revokedAt: text('revoked_at')
}, t => [
  index('idx_refresh_tokens_user_session').on(t.userId, t.sessionId),
  index('idx_refresh_tokens_expires').on(t.expiresAt)
]);

// Production Feature Tables (0006, 0010-0011, 0018, 0020)
export const oauthIdentities = sqliteTable('coaching_oauth_identities', {
  provider: text('provider').notNull(),
  subject: text('subject').notNull(),
  userId: text('user_id').notNull(),
  email: text('email'),
  appleRefreshTokenEnc: text('apple_refresh_token_enc'),
  createdAt: text('created_at').notNull()
}, t => [
  primaryKey({ columns: [t.provider, t.subject] }),
  index('idx_oauth_user').on(t.userId)
]);

export const pushTokens = sqliteTable('coaching_push_tokens', {
  userId: text('user_id').notNull(),
  deviceId: text('device_id').notNull(),
  platform: text('platform').notNull(),
  pushToken: text('push_token').notNull(),
  locale: text('locale').notNull(),
  timezone: text('timezone').notNull(),
  appVersion: text('app_version'),
  updatedAt: text('updated_at').notNull()
}, t => [
  primaryKey({ columns: [t.userId, t.deviceId] }),
  index('idx_push_tokens_token').on(t.pushToken)
]);

export const foodBarcodes = sqliteTable('food_barcodes', {
  barcode: text('barcode').primaryKey(),
  nameAr: text('name_ar'),
  nameEn: text('name_en').notNull(),
  brand: text('brand'),
  servingSizeGrams: real('serving_size_grams').notNull(),
  servingLabel: text('serving_label'),
  valuesPer100gJson: text('values_per_100g_json').notNull(),
  provenance: text('provenance').notNull(),
  submittedByUserId: text('submitted_by_user_id'),
  createdAt: text('created_at').notNull()
});

export const foodFavorites = sqliteTable('coaching_food_favorites', {
  userId: text('user_id').notNull(),
  favoriteId: text('favorite_id').notNull(),
  name: text('name').notNull(),
  source: text('source').notNull(),
  body: text('body').notNull(),
  createdAt: text('created_at').notNull()
}, t => [primaryKey({ columns: [t.userId, t.favoriteId] })]);

export const groceryChecks = sqliteTable('coaching_grocery_checks', {
  userId: text('user_id').notNull(),
  planId: text('plan_id').notNull(),
  ingredientKey: text('ingredient_key').notNull(),
  checked: integer('checked').default(0).notNull(),
  updatedAt: text('updated_at').notNull()
}, t => [primaryKey({ columns: [t.userId, t.planId, t.ingredientKey] })]);

export const bodyMeasurements = sqliteTable('coaching_body_measurements', {
  userId: text('user_id').notNull(),
  date: text('date').notNull(),
  body: text('body').notNull(),
  updatedAt: text('updated_at').notNull()
}, t => [primaryKey({ columns: [t.userId, t.date] })]);

export const progressPhotos = sqliteTable('coaching_progress_photos', {
  userId: text('user_id').notNull(),
  photoId: text('photo_id').notNull(),
  date: text('date').notNull(),
  pose: text('pose').notNull(),
  r2ObjectKey: text('r2_object_key').notNull(),
  weightKgSnapshot: real('weight_kg_snapshot'),
  createdAt: text('created_at').notNull()
}, t => [
  primaryKey({ columns: [t.userId, t.photoId] }),
  index('idx_photos_user_date').on(t.userId, t.date)
]);

export const aiMessages = sqliteTable('coaching_ai_messages', {
  userId: text('user_id').notNull(),
  threadId: text('thread_id').notNull(),
  messageId: text('message_id').notNull(),
  role: text('role').notNull(),
  content: text('content').notNull(),
  metaJson: text('meta_json'),
  createdAt: text('created_at').notNull()
}, t => [
  primaryKey({ columns: [t.userId, t.threadId, t.messageId] }),
  index('idx_ai_messages_thread_time').on(t.userId, t.threadId, t.createdAt)
]);

export const subscriptions = sqliteTable('coaching_subscriptions', {
  userId: text('user_id').notNull(),
  provider: text('provider').notNull(),
  externalTxId: text('external_tx_id').notNull(),
  productId: text('product_id').notNull(),
  status: text('status').notNull(),
  trialUsed: integer('trial_used').default(0).notNull(),
  autoRenewEnabled: integer('auto_renew_enabled').default(1).notNull(),
  expiresAt: text('expires_at').notNull(),
  rawStateJson: text('raw_state_json'),
  updatedAt: text('updated_at').notNull()
}, t => [
  primaryKey({ columns: [t.provider, t.externalTxId] }),
  index('idx_subs_user').on(t.userId),
  index('idx_subs_user_expires').on(t.userId, t.expiresAt)
]);

export const supportTickets = sqliteTable('coaching_support_tickets', {
  ticketId: text('ticket_id').primaryKey(),
  userId: text('user_id').notNull(),
  category: text('category').notNull(),
  message: text('message').notNull(),
  diagnosticsJson: text('diagnostics_json'),
  createdAt: text('created_at').notNull()
}, t => [
  index('idx_support_tickets_user').on(t.userId, t.createdAt)
]);

export const usageQuotas = sqliteTable('coaching_usage_quotas', {
  userId: text('user_id').notNull(),
  quotaKey: text('quota_key').notNull(),
  windowKey: text('window_key').notNull(),
  usedCount: integer('used_count').default(0).notNull(),
  updatedAt: text('updated_at').notNull()
}, t => [
  primaryKey({ columns: [t.userId, t.quotaKey, t.windowKey] }),
  index('idx_usage_quotas_user_window').on(t.userId, t.windowKey),
  index('idx_usage_quotas_updated').on(t.updatedAt)
]);

export const activityLogs = sqliteTable('coaching_activity_logs', {
  userId: text('user_id').notNull(),
  logId: text('log_id').notNull(),
  date: text('date').notNull(),
  source: text('source').notNull(),
  externalRecordId: text('external_record_id'),
  updatedAt: text('updated_at').notNull(),
  body: text('body').notNull()
}, t => [
  primaryKey({ columns: [t.userId, t.logId] }),
  index('idx_activity_logs_user_date').on(t.userId, t.date),
  index('idx_activity_logs_user_date_desc').on(t.userId, t.date)
]);

export const streakFreezes = sqliteTable('coaching_streak_freezes', {
  userId: text('user_id').notNull(),
  date: text('date').notNull(),
  autoApplied: integer('auto_applied').default(0).notNull(),
  createdAt: text('created_at').notNull()
}, t => [primaryKey({ columns: [t.userId, t.date] })]);

export const trialTombstones = sqliteTable('coaching_trial_tombstones', {
  identityHash: text('identity_hash').primaryKey(),
  provider: text('provider').notNull(),
  recordedAt: text('recorded_at').notNull()
});

export const customRecipes = sqliteTable('coaching_custom_recipes', {
  userId: text('user_id').notNull(),
  id: text('id').notNull(),
  name: text('name').notNull(),
  servings: real('servings').notNull(),
  totalGrams: real('total_grams').notNull(),
  payloadJson: text('payload_json').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull()
}, t => [
  primaryKey({ columns: [t.userId, t.id] }),
  index('idx_custom_recipes_user_updated').on(t.userId, t.updatedAt)
]);

export const cardioLogs = sqliteTable('coaching_cardio_logs', {
  userId: text('user_id').notNull(),
  id: text('id').notNull(),
  date: text('date').notNull(),
  modality: text('modality').notNull(),
  durationMinutes: integer('duration_minutes').notNull(),
  intensity: text('intensity').notNull(),
  distanceKm: real('distance_km'),
  estimatedKcal: integer('estimated_kcal').notNull(),
  source: text('source').notNull(),
  externalRecordId: text('external_record_id'),
  body: text('body').notNull(),
  updatedAt: text('updated_at').notNull()
}, t => [
  primaryKey({ columns: [t.userId, t.id] }),
  index('idx_cardio_logs_user_date').on(t.userId, t.date),
  index('idx_cardio_logs_user_date_desc').on(t.userId, t.date)
]);

export const cycleLogs = sqliteTable('coaching_cycle_logs', {
  userId: text('user_id').notNull(),
  date: text('date').notNull(),
  periodStart: integer('period_start').default(0).notNull(),
  flowLevel: text('flow_level').notNull(),
  crampSeverity: integer('cramp_severity').default(0).notNull(),
  body: text('body').notNull(),
  updatedAt: text('updated_at').notNull()
}, t => [primaryKey({ columns: [t.userId, t.date] })]);

// Wave 2 Production Feature Tables (0007, 0011, 0013, 0015, 0019)
export const publicChallenges = sqliteTable('public_challenges', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  titleKey: text('title_key').notNull(),
  category: text('category').notNull(),
  metricType: text('metric_type').notNull(),
  targetValue: real('target_value').notNull(),
  durationDays: integer('duration_days').notNull(),
  startDate: text('start_date').notNull(),
  endDate: text('end_date').notNull(),
  tracksJson: text('tracks_json').notNull(),
  clinicalSafeForJson: text('clinical_safe_for_json').notNull(),
  badgeId: text('badge_id'),
  isSeasonal: integer('is_seasonal').default(0).notNull(),
  createdAt: text('created_at').notNull()
});

export const challengeParticipations = sqliteTable('challenge_participations', {
  userId: text('user_id').notNull(),
  challengeId: text('challenge_id').notNull(),
  joinedAt: text('joined_at').notNull(),
  completedAt: text('completed_at'),
  progressValue: real('progress_value').default(0).notNull(),
  progressPct: integer('progress_pct').default(0).notNull(),
  isPinned: integer('is_pinned').default(0).notNull(),
  updatedAt: text('updated_at').notNull()
}, t => [
  primaryKey({ columns: [t.userId, t.challengeId] }),
  index('idx_challenge_part_challenge').on(t.challengeId, t.progressPct)
]);

export const friendChallenges = sqliteTable('friend_challenges', {
  id: text('id').primaryKey(),
  creatorUserId: text('creator_user_id').notNull(),
  inviteCode: text('invite_code').notNull().unique(),
  title: text('title').notNull(),
  metricType: text('metric_type').notNull(),
  durationDays: integer('duration_days').notNull(),
  startDate: text('start_date').notNull(),
  endDate: text('end_date').notNull(),
  maxMembers: integer('max_members').default(12).notNull(),
  status: text('status').default('active').notNull(),
  createdAt: text('created_at').notNull()
}, t => [
  index('idx_friend_challenges_creator').on(t.creatorUserId, t.status),
  index('idx_friend_challenges_creator_active').on(t.creatorUserId, t.status, t.endDate)
]);

export const friendChallengeMembers = sqliteTable('friend_challenge_members', {
  challengeId: text('challenge_id').notNull(),
  userId: text('user_id').notNull(),
  joinedAt: text('joined_at').notNull(),
  isPinned: integer('is_pinned').default(0).notNull(),
  leftAt: text('left_at')
}, t => [
  primaryKey({ columns: [t.challengeId, t.userId] }),
  index('idx_fcm_user').on(t.userId)
]);

export const friendChallengeCheers = sqliteTable('friend_challenge_cheers', {
  id: text('id').primaryKey(),
  challengeId: text('challenge_id').notNull(),
  fromUserId: text('from_user_id').notNull(),
  toUserId: text('to_user_id').notNull(),
  reactionCode: text('reaction_code').notNull(),
  date: text('date').notNull(),
  createdAt: text('created_at').notNull()
}, t => [index('idx_fcc_daily').on(t.fromUserId, t.toUserId, t.date)]);

export const friendChallengeBlocks = sqliteTable('friend_challenge_blocks', {
  userId: text('user_id').notNull(),
  blockedUserId: text('blocked_user_id').notNull(),
  reason: text('reason'),
  createdAt: text('created_at').notNull()
}, t => [primaryKey({ columns: [t.userId, t.blockedUserId] })]);

export const userBadges = sqliteTable('user_badges', {
  userId: text('user_id').notNull(),
  badgeId: text('badge_id').notNull(),
  currentTier: text('current_tier').notNull(),
  progressCurrent: real('progress_current').default(0).notNull(),
  unlockedAt: text('unlocked_at').notNull(),
  notifiedAt: text('notified_at'),
  updatedAt: text('updated_at').notNull()
}, t => [primaryKey({ columns: [t.userId, t.badgeId] })]);

export const privateCircles = sqliteTable('private_circles', {
  id: text('id').primaryKey(),
  creatorUserId: text('creator_user_id').notNull(),
  name: text('name').notNull(),
  inviteCode: text('invite_code').notNull().unique(),
  maxMembers: integer('max_members').default(8).notNull(),
  createdAt: text('created_at').notNull()
});

export const privateCircleMembers = sqliteTable('private_circle_members', {
  circleId: text('circle_id').notNull(),
  userId: text('user_id').notNull(),
  joinedAt: text('joined_at').notNull()
}, t => [
  primaryKey({ columns: [t.circleId, t.userId] }),
  index('idx_pcm_user').on(t.userId)
]);

export const privateCircleCheers = sqliteTable('private_circle_cheers', {
  id: text('id').primaryKey(),
  circleId: text('circle_id').notNull(),
  fromUserId: text('from_user_id').notNull(),
  toUserId: text('to_user_id').notNull(),
  reactionCode: text('reaction_code').notNull(),
  date: text('date').notNull(),
  createdAt: text('created_at').notNull()
}, t => [index('idx_pcc_daily').on(t.fromUserId, t.toUserId, t.date)]);

export const privateCircleBlocks = sqliteTable('private_circle_blocks', {
  userId: text('user_id').notNull(),
  blockedUserId: text('blocked_user_id').notNull(),
  reason: text('reason'),
  createdAt: text('created_at').notNull()
}, t => [primaryKey({ columns: [t.userId, t.blockedUserId] })]);

export const coachingReferrals = sqliteTable('coaching_referrals', {
  code: text('code').primaryKey(),
  referrerUserId: text('referrer_user_id').notNull().unique(),
  createdAt: text('created_at').notNull()
});

export const coachingReferralRedemptions = sqliteTable('coaching_referral_redemptions', {
  id: text('id').primaryKey(),
  code: text('code').notNull(),
  referrerUserId: text('referrer_user_id').notNull(),
  referredUserId: text('referred_user_id').notNull().unique(),
  deviceId: text('device_id'),
  oauthIdentityHash: text('oauth_identity_hash'),
  bonusDays: integer('bonus_days').default(7).notNull(),
  grantedAt: text('granted_at').notNull(),
  expiresAt: text('expires_at').notNull()
}, t => [
  index('idx_ref_referrer').on(t.referrerUserId, t.grantedAt),
  index('idx_ref_redemp_device').on(t.deviceId),
  index('idx_ref_redemp_oauth').on(t.oauthIdentityHash)
]);

export const coachingPhotoAnalyses = sqliteTable('coaching_photo_analyses', {
  userId: text('user_id').notNull(),
  analysisId: text('analysis_id').notNull(),
  beforePhotoId: text('before_photo_id').notNull(),
  afterPhotoId: text('after_photo_id').notNull(),
  pose: text('pose').notNull(),
  clinicalMode: text('clinical_mode').notNull(),
  comparabilityScore: text('comparability_score').notNull(),
  bodyJson: text('body_json').notNull(),
  createdAt: text('created_at').notNull()
}, t => [
  primaryKey({ columns: [t.userId, t.analysisId] }),
  index('idx_photo_analyses_user_created').on(t.userId, t.createdAt)
]);

export const coachingRetentionIntents = sqliteTable('coaching_retention_intents', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  intent: text('intent').notNull(),
  reasonCode: text('reason_code').notNull(),
  pauseUntil: text('pause_until'),
  createdAt: text('created_at').notNull()
}, t => [index('idx_retention_user').on(t.userId, t.createdAt)]);

export const barcodeSubmissions = sqliteTable('barcode_submissions', {
  barcode: text('barcode').notNull(),
  userId: text('user_id').notNull(),
  nameAr: text('name_ar'),
  nameEn: text('name_en').notNull(),
  brand: text('brand'),
  servingSizeGrams: real('serving_size_grams').notNull(),
  servingLabel: text('serving_label'),
  valuesPer100gJson: text('values_per_100g_json').notNull(),
  status: text('status').default('pending_review').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull()
}, t => [
  primaryKey({ columns: [t.barcode, t.userId] }),
  index('idx_barcode_submissions_user').on(t.userId, t.updatedAt)
]);

export const storeWebhookEvents = sqliteTable('store_webhook_events', {
  provider: text('provider').notNull(),
  eventId: text('event_id').notNull(),
  receivedAt: text('received_at').notNull()
}, t => [
  primaryKey({ columns: [t.provider, t.eventId] }),
  index('idx_webhook_events_received').on(t.receivedAt)
]);

export const storeWebhookWatermarks = sqliteTable('store_webhook_watermarks', {
  provider: text('provider').notNull(),
  externalTxId: text('external_tx_id').notNull(),
  lastEventTimeMs: integer('last_event_time_ms').notNull(),
  updatedAt: text('updated_at').notNull()
}, t => [primaryKey({ columns: [t.provider, t.externalTxId] })]);

export const pushDispatchOutbox = sqliteTable('push_dispatch_outbox', {
  id: text('id').primaryKey(),
  dedupeKey: text('dedupe_key').notNull().unique(),
  userId: text('user_id').notNull(),
  triggerType: text('trigger_type').notNull(),
  logicalDate: text('logical_date').notNull(),
  locale: text('locale').default('en').notNull(),
  payloadJson: text('payload_json').notNull(),
  status: text('status').default('queued').notNull(),
  attempts: integer('attempts').default(0).notNull(),
  maxAttempts: integer('max_attempts').default(5).notNull(),
  nextAttemptAt: integer('next_attempt_at').default(0).notNull(),
  lastError: text('last_error'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull()
}, t => [
  index('idx_push_dispatch_outbox_due').on(t.status, t.nextAttemptAt),
  index('idx_push_dispatch_outbox_user').on(t.userId, t.createdAt),
  index('idx_push_outbox_status_updated').on(t.status, t.updatedAt)
]);

export const seasonalCampaigns = sqliteTable('seasonal_campaigns', {
  key: text('key').primaryKey(),
  enabled: integer('enabled').default(0).notNull(),
  seasonId: text('season_id'),
  startDate: text('start_date'),
  endDate: text('end_date'),
  defaultIftarTime: text('default_iftar_time').default('18:05').notNull(),
  defaultSuhoorCutoffTime: text('default_suhoor_cutoff_time').default('04:20').notNull(),
  updatedAt: text('updated_at').notNull(),
  updatedBy: text('updated_by')
});

// Relational Slim Tables (0010)
export const foodDays = sqliteTable('coaching_food_days', {
  userId: text('user_id').notNull(),
  date: text('date').notNull(),
  complete: integer('complete').default(0).notNull(),
  energy: real('energy').default(0).notNull(),
  protein: real('protein'),
  plannedEnergy: real('planned_energy'),
  adherence: integer('adherence'),
  source: text('source').default('entries').notNull(),
  planId: text('plan_id'),
  updatedAt: text('updated_at').notNull(),
  body: text('body').notNull()
}, t => [
  primaryKey({ columns: [t.userId, t.date] }),
  index('idx_food_days_user_date').on(t.userId, t.date)
]);

export const flexEvents = sqliteTable('coaching_flex_events', {
  userId: text('user_id').notNull(),
  date: text('date').notNull(),
  updatedAt: text('updated_at').notNull(),
  body: text('body').notNull()
}, t => [
  primaryKey({ columns: [t.userId, t.date] }),
  index('idx_flex_events_user_date').on(t.userId, t.date)
]);

export const openWorkoutSessions = sqliteTable('coaching_open_workout_sessions', {
  userId: text('user_id').notNull(),
  sessionId: text('session_id').notNull(),
  date: text('date').notNull(),
  updatedAt: text('updated_at').notNull(),
  body: text('body').notNull()
}, t => [
  primaryKey({ columns: [t.userId, t.sessionId] }),
  index('idx_open_workout_sessions_user_date').on(t.userId, t.date)
]);

// Catalog v5/v6 FTS5, Barcode Identities & Relational Portions Tables (0012, 0015)
// Note: FTS5 virtual tables `catalog_foods_fts` and `catalog_exercises_fts` are managed directly
// in `drizzle/0012_catalog_v5_fts5_and_barcodes.sql` because Drizzle sqlite-core has no virtualTable DSL.
export const catalogFoods = sqliteTable('catalog_foods', {
  rowid: integer('rowid').primaryKey({ autoIncrement: true }),
  id: text('id').notNull().unique(),
  nameEn: text('name_en').notNull(),
  nameAr: text('name_ar').notNull(),
  nameArNorm: text('name_ar_norm').default('').notNull(),
  aliases: text('aliases').default('').notNull(),
  aliasesNorm: text('aliases_norm').default('').notNull(),
  category: text('category').notNull(),
  categoriesText: text('categories_text').default('').notNull(),
  regionsJson: text('regions_json').default('[]').notNull(),
  servingUnit: text('serving_unit'),
  servingGrams: real('serving_grams'),
  kcal: real('kcal').notNull(),
  protein: real('protein').notNull(),
  carbs: real('carbs').notNull(),
  fat: real('fat').notNull(),
  fiber: real('fiber'),
  sodiumMg: real('sodium_mg'),
  potassiumMg: real('potassium_mg'),
  phosphorusMg: real('phosphorus_mg'),
  saturatedG: real('saturated_g'),
  sugarsG: real('sugars_g'),
  ironMg: real('iron_mg'),
  state: text('state').default('ready_to_eat').notNull(),
  archetype: text('archetype').default('general_food').notNull(),
  cookedYieldRatio: real('cooked_yield_ratio').default(1.0).notNull(),
  rawToCookedAvailable: integer('raw_to_cooked_available').default(0).notNull(),
  defaultPortionId: text('default_portion_id'),
  allergensJson: text('allergens_json').default('[]').notNull(),
  clinicalFlagsJson: text('clinical_flags_json'),
  isRecipe: integer('is_recipe').default(0).notNull(),
  source: text('source').notNull()
});

export const foodPortions = sqliteTable('food_portions', {
  id: text('id').primaryKey(),
  foodId: text('food_id').notNull(),
  unitKey: text('unit_key').notNull(),
  labelAr: text('label_ar').notNull(),
  labelEn: text('label_en').notNull(),
  grams: real('grams').notNull(),
  unit: text('unit').default('g').notNull(),
  isDefault: integer('is_default').default(0).notNull(),
  isGramOption: integer('is_gram_option').default(0).notNull(),
  handCueAr: text('hand_cue_ar'),
  handCueEn: text('hand_cue_en'),
  quickMultipliersJson: text('quick_multipliers_json').default('[]').notNull()
}, t => [index('idx_food_portions_food_id').on(t.foodId)]);

export const catalogExercises = sqliteTable('catalog_exercises', {
  rowid: integer('rowid').primaryKey({ autoIncrement: true }),
  id: text('id').notNull().unique(),
  slug: text('slug').notNull(),
  nameEn: text('name_en').notNull(),
  nameAr: text('name_ar').notNull(),
  nameArNorm: text('name_ar_norm').default('').notNull(),
  aliases: text('aliases').default('').notNull(),
  aliasesNorm: text('aliases_norm').default('').notNull(),
  tags: text('tags').default('').notNull(),
  modality: text('modality').notNull(),
  pattern: text('pattern').notNull(),
  difficulty: text('difficulty').notNull(),
  tracking: text('tracking').notNull(),
  loadMode: text('load_mode').notNull(),
  laterality: text('laterality').notNull(),
  mechanic: text('mechanic').notNull(),
  primaryRegionsJson: text('primary_regions_json').default('[]').notNull(),
  allRegionsJson: text('all_regions_json').default('[]').notNull(),
  equipmentText: text('equipment_text').default('').notNull(),
  musclesText: text('muscles_text').default('').notNull(),
  mediaUrl: text('media_url').default('').notNull(),
  thumbnailUrl: text('thumbnail_url').default('').notNull()
});

export const foodPortionsRegistry = sqliteTable('food_portions_registry', {
  id: text('id').primaryKey(),
  category: text('category').notNull(),
  nameEn: text('name_en').notNull(),
  nameAr: text('name_ar').notNull(),
  region: text('region').notNull(),
  smallGrams: real('small_grams').notNull(),
  mediumGrams: real('medium_grams').notNull(),
  largeGrams: real('large_grams').notNull(),
  stepsJson: text('steps_json').notNull(),
  handCue: text('hand_cue').notNull(),
  source: text('source').notNull()
});

export const cookingYields = sqliteTable('cooking_yields', {
  id: text('id').primaryKey(),
  nameEn: text('name_en').notNull(),
  nameAr: text('name_ar').notNull(),
  method: text('method').notNull(),
  yieldFactor: real('yield_factor').notNull(),
  rangeJson: text('range_json').notNull(),
  rawKcal: real('raw_kcal').notNull(),
  cookedKcal: real('cooked_kcal').notNull(),
  source: text('source').notNull()
});

export const barcodeIdentities = sqliteTable('barcode_identities', {
  barcode: text('barcode').primaryKey(),
  nameAr: text('name_ar').notNull(),
  nameEn: text('name_en').notNull(),
  brand: text('brand'),
  category: text('category').notNull(),
  regionsJson: text('regions_json').default('[]').notNull(),
  unitBasis: text('unit_basis').default('100g').notNull(),
  inorganicPhosphorusAdditive: integer('inorganic_phosphorus_additive').default(0).notNull(),
  inorganicPhosphorusSuspected: integer('inorganic_phosphorus_suspected').default(0).notNull(),
  hasVerifiedNutrition: integer('has_verified_nutrition').default(0).notNull()
});

-- CuraFit Migration 0011: Wave 1 Security, Reliability, Webhook Idempotency, Private Barcode Queue & Indexes
-- Covers: BE-P0-04 (private barcode_submissions), ARCH-09 (store webhook idempotency + monotonic watermarks),
-- BE-P1-14 (hot-path D1 indexes), and BE-P0-16 (clean corrupted/alcohol-named/outlier OpenFoodFacts barcode seeds).

CREATE TABLE IF NOT EXISTS barcode_submissions (
  barcode TEXT NOT NULL,
  user_id TEXT NOT NULL,
  name_ar TEXT,
  name_en TEXT NOT NULL,
  brand TEXT,
  serving_size_grams REAL NOT NULL,
  serving_label TEXT,
  values_per_100g_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_review',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (barcode, user_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_barcode_submissions_user ON barcode_submissions(user_id, updated_at DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS store_webhook_events (
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (provider, event_id)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS store_webhook_watermarks (
  provider TEXT NOT NULL,
  external_tx_id TEXT NOT NULL,
  last_event_time_ms INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (provider, external_tx_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_revoked ON coaching_auth_sessions(user_id, revoked_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_push_tokens_token ON coaching_push_tokens(push_token);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_ai_messages_thread_time ON coaching_ai_messages(user_id, thread_id, created_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_subs_user_expires ON coaching_subscriptions(user_id, expires_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_friend_challenges_creator_active ON friend_challenges(creator_user_id, status, end_date);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_ref_redemp_device ON coaching_referral_redemptions(device_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_ref_redemp_oauth ON coaching_referral_redemptions(oauth_identity_hash);
--> statement-breakpoint
DELETE FROM food_barcodes WHERE barcode IN (
  '8714800014434',
  '5410228313854',
  '5206542010698',
  '6222014352218',
  '2987027189285',
  '6111028000324',
  '6111246722039',
  '6281039582116',
  '0012000014383'
);
--> statement-breakpoint
UPDATE food_barcodes
SET values_per_100g_json = '{"energy":305,"protein":9,"carbs":2,"fat":29,"saturated":19,"sodium":600,"sugars":2}'
WHERE barcode = '0201110007747' AND provenance = 'openfoodfacts';
--> statement-breakpoint
UPDATE food_barcodes
SET values_per_100g_json = '{"energy":305,"protein":9,"carbs":2,"fat":29,"fiber":0,"saturated":19,"sodium":600,"sugars":0}'
WHERE barcode = '16711761' AND provenance = 'openfoodfacts';
--> statement-breakpoint
UPDATE food_barcodes
SET values_per_100g_json = '{"energy":308,"protein":13.7,"carbs":8.7,"fat":24.3,"fiber":0,"saturated":12.9,"sodium":900,"sugars":2.2}'
WHERE barcode = '6291030109571' AND provenance = 'openfoodfacts';
--> statement-breakpoint
UPDATE food_barcodes
SET values_per_100g_json = '{"energy":210,"protein":24,"carbs":0,"fat":12,"fiber":0,"saturated":3,"sodium":360,"sugars":0}'
WHERE barcode = '6224008603559' AND provenance = 'openfoodfacts';
--> statement-breakpoint
UPDATE food_barcodes
SET values_per_100g_json = '{"energy":0,"protein":0,"carbs":0,"fat":0,"fiber":0,"saturated":0,"sodium":20,"sugars":0}'
WHERE barcode = '6271100120170' AND provenance = 'openfoodfacts';
--> statement-breakpoint
UPDATE food_barcodes
SET values_per_100g_json = '{"energy":0,"protein":0,"carbs":0,"fat":0,"saturated":0,"sugars":0}'
WHERE barcode = '54493506' AND provenance = 'openfoodfacts';
--> statement-breakpoint
UPDATE food_barcodes
SET values_per_100g_json = '{"energy":450,"protein":6,"carbs":62,"fat":20,"fiber":4.9,"saturated":3,"sodium":247,"sugars":22}'
WHERE barcode = '6221073008043' AND provenance = 'openfoodfacts';
--> statement-breakpoint
UPDATE food_barcodes
SET values_per_100g_json = '{"energy":448,"protein":9.3,"carbs":71,"fat":13,"fiber":5.8,"saturated":0,"sodium":187,"sugars":21}'
WHERE barcode = '4017100125362' AND provenance = 'openfoodfacts';
--> statement-breakpoint
UPDATE food_barcodes
SET values_per_100g_json = '{"energy":81,"protein":5,"carbs":3,"fat":1,"fiber":0.6,"sugars":2}'
WHERE barcode = '6111028001314' AND provenance = 'openfoodfacts';
--> statement-breakpoint
UPDATE food_barcodes
SET values_per_100g_json = '{"energy":532,"protein":0.2,"carbs":0.2,"fat":60,"fiber":0,"saturated":21,"sodium":0,"sugars":0}'
WHERE barcode = '6111037000599' AND provenance = 'openfoodfacts';
--> statement-breakpoint
UPDATE food_barcodes
SET values_per_100g_json = '{"energy":815,"protein":0.1,"carbs":0.1,"fat":90.5,"fiber":0,"saturated":64,"sodium":6,"sugars":0}'
WHERE barcode = '8906009504131' AND provenance = 'openfoodfacts';
--> statement-breakpoint
UPDATE food_barcodes
SET values_per_100g_json = '{"energy":473,"protein":21,"carbs":42,"fat":34.1,"fiber":34}'
WHERE barcode = '8436542193290' AND provenance = 'openfoodfacts';
--> statement-breakpoint
UPDATE food_barcodes
SET values_per_100g_json = '{"energy":544,"protein":29,"carbs":23.6,"fat":42,"fiber":21,"saturated":7.1,"sodium":320,"sugars":1}'
WHERE barcode = '9349571002305' AND provenance = 'openfoodfacts';

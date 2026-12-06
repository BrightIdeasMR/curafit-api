-- CuraFit Migration 0012: Catalog v5 D1 FTS5 Schema, Relational Portions & 50 Verified Halal MENA Supermarket Barcodes (BRI-8)
CREATE TABLE IF NOT EXISTS catalog_foods (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT UNIQUE NOT NULL,
  name_en TEXT NOT NULL,
  name_ar TEXT NOT NULL,
  name_ar_norm TEXT NOT NULL DEFAULT '',
  aliases TEXT NOT NULL DEFAULT '',
  aliases_norm TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL,
  categories_text TEXT NOT NULL DEFAULT '',
  regions_json TEXT NOT NULL DEFAULT '[]',
  serving_unit TEXT,
  serving_grams REAL,
  kcal REAL NOT NULL,
  protein REAL NOT NULL,
  carbs REAL NOT NULL,
  fat REAL NOT NULL,
  fiber REAL,
  sodium_mg REAL,
  potassium_mg REAL,
  phosphorus_mg REAL,
  saturated_g REAL,
  sugars_g REAL,
  iron_mg REAL,
  state TEXT NOT NULL DEFAULT 'ready_to_eat',
  archetype TEXT NOT NULL DEFAULT 'general_food',
  cooked_yield_ratio REAL NOT NULL DEFAULT 1.0,
  raw_to_cooked_available INTEGER NOT NULL DEFAULT 0,
  default_portion_id TEXT,
  allergens_json TEXT NOT NULL DEFAULT '[]',
  clinical_flags_json TEXT,
  is_recipe INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL
);
--> statement-breakpoint
CREATE VIRTUAL TABLE IF NOT EXISTS catalog_foods_fts USING fts5(
  id UNINDEXED,
  name_en,
  name_ar,
  name_ar_norm,
  aliases,
  aliases_norm,
  category,
  content='catalog_foods',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS food_portions (
  id TEXT PRIMARY KEY,
  food_id TEXT NOT NULL,
  unit_key TEXT NOT NULL,
  label_ar TEXT NOT NULL,
  label_en TEXT NOT NULL,
  grams REAL NOT NULL,
  unit TEXT NOT NULL DEFAULT 'g',
  is_default INTEGER NOT NULL DEFAULT 0,
  is_gram_option INTEGER NOT NULL DEFAULT 0,
  hand_cue_ar TEXT,
  hand_cue_en TEXT,
  quick_multipliers_json TEXT NOT NULL DEFAULT '[]'
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_food_portions_food_id ON food_portions(food_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS catalog_exercises (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT UNIQUE NOT NULL,
  slug TEXT NOT NULL,
  name_en TEXT NOT NULL,
  name_ar TEXT NOT NULL,
  name_ar_norm TEXT NOT NULL DEFAULT '',
  aliases TEXT NOT NULL DEFAULT '',
  aliases_norm TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  modality TEXT NOT NULL,
  pattern TEXT NOT NULL,
  difficulty TEXT NOT NULL,
  tracking TEXT NOT NULL,
  load_mode TEXT NOT NULL,
  laterality TEXT NOT NULL,
  mechanic TEXT NOT NULL,
  primary_regions_json TEXT NOT NULL DEFAULT '[]',
  all_regions_json TEXT NOT NULL DEFAULT '[]',
  equipment_text TEXT NOT NULL DEFAULT '',
  muscles_text TEXT NOT NULL DEFAULT '',
  media_url TEXT NOT NULL DEFAULT '',
  thumbnail_url TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
CREATE VIRTUAL TABLE IF NOT EXISTS catalog_exercises_fts USING fts5(
  id UNINDEXED,
  name_en,
  name_ar,
  name_ar_norm,
  aliases,
  aliases_norm,
  tags,
  muscles_text,
  equipment_text,
  content='catalog_exercises',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS food_portions_registry (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  name_en TEXT NOT NULL,
  name_ar TEXT NOT NULL,
  region TEXT NOT NULL,
  small_grams REAL NOT NULL,
  medium_grams REAL NOT NULL,
  large_grams REAL NOT NULL,
  steps_json TEXT NOT NULL,
  hand_cue TEXT NOT NULL,
  source TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS cooking_yields (
  id TEXT PRIMARY KEY,
  name_en TEXT NOT NULL,
  name_ar TEXT NOT NULL,
  method TEXT NOT NULL,
  yield_factor REAL NOT NULL,
  range_json TEXT NOT NULL,
  raw_kcal REAL NOT NULL,
  cooked_kcal REAL NOT NULL,
  source TEXT NOT NULL
);
--> statement-breakpoint
DELETE FROM food_barcodes WHERE barcode IN ('8714800014434', '5410228313854', '5206542010698', '8714800025706', '8714800017473', '8714800027878', '8714800018289', '8714800025775');
--> statement-breakpoint
INSERT OR REPLACE INTO food_barcodes (barcode, name_ar, name_en, brand, serving_size_grams, serving_label, values_per_100g_json, provenance, submitted_by_user_id, created_at) VALUES
  ('6281007032568', 'حليب المراعي طازج كامل الدسم 200 مل', 'Almarai Full Fat Fresh Milk 200ml', 'Almarai', 200, '200 ml', '{"energy":60,"protein":3.1,"carbs":4.7,"fat":3.1,"fiber":0,"saturated":2,"sodium":45,"sugars":4.7}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6281007032575', 'حليب المراعي طازج قليل الدسم 200 مل', 'Almarai Low Fat Fresh Milk 200ml', 'Almarai', 200, '200 ml', '{"energy":43,"protein":3.2,"carbs":4.8,"fat":1.1,"fiber":0,"saturated":0.7,"sodium":50,"sugars":4.8}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6281007044462', 'لبن المراعي فيتال قليل الدسم 340 مل', 'Almarai Vetal Fresh Low Fat Laban 340ml', 'Almarai', 250, '250 ml', '{"energy":50,"protein":3.1,"carbs":4.8,"fat":2,"fiber":0,"saturated":1.4,"sodium":51,"sugars":4.8}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6281007063067', 'زبادي المراعي طازج كامل الدسم 1 كجم', 'Almarai Full Fat Fresh Yogurt 1kg', 'Almarai', 170, '170 g', '{"energy":71,"protein":4.1,"carbs":6.2,"fat":3.2,"fiber":0,"saturated":2,"sodium":68,"sugars":6.2}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6281007045780', 'زبادي المراعي يوناني كامل الدسم 150 جم', 'Almarai Plain Full Fat Greek Style Yogurt 150g', 'Almarai', 150, '150 g', '{"energy":139,"protein":6.8,"carbs":8.8,"fat":8.4,"fiber":0,"saturated":5.1,"sodium":95,"sugars":8.7}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223000350065', 'حليب جهينة كامل الدسم 1 لتر', 'Juhayna Full Cream UHT Milk 1L', 'Juhayna', 250, '250 ml', '{"energy":57,"protein":3,"carbs":4.7,"fat":3,"fiber":0,"saturated":2,"sodium":48,"sugars":4.7}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223000350072', 'حليب جهينة نصف دسم 1 لتر', 'Juhayna Semi-Skimmed (Half Cream) UHT Milk 1L', 'Juhayna', 250, '250 ml', '{"energy":45,"protein":3.1,"carbs":4.8,"fat":1.5,"fiber":0,"saturated":1,"sodium":50,"sugars":4.8}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223000350027', 'حليب جهينة خالي الدسم 1.5 لتر', 'Juhayna Skimmed UHT Milk 1.5L', 'Juhayna', 250, '250 ml', '{"energy":35,"protein":3.3,"carbs":4.9,"fat":0.2,"fiber":0,"saturated":0.1,"sodium":52,"sugars":4.9}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6222014352218', 'لبن رايب جهينة طبيعي 440 جم', 'Juhayna Natural Rayeb Fermented Milk 440g', 'Juhayna', 220, '220 g', '{"energy":56,"protein":3.2,"carbs":4.8,"fat":2.6,"fiber":0,"saturated":1.7,"sodium":60,"sugars":4.8}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6222014352195', 'زبادي يوناني سادة جهينة 2% دسم 180 جم', 'Juhayna Plain Greek Yogurt 2% Fat 180g', 'Juhayna', 180, '180 g', '{"energy":67,"protein":8.3,"carbs":4,"fat":2,"fiber":0,"saturated":1.3,"sodium":55,"sugars":4}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z');
--> statement-breakpoint
INSERT OR REPLACE INTO food_barcodes (barcode, name_ar, name_en, brand, serving_size_grams, serving_label, values_per_100g_json, provenance, submitted_by_user_id, created_at) VALUES
  ('6224001105005', 'حليب لمار كامل الدسم 1 لتر', 'Lamar Full Cream UHT Milk 1L', 'Lamar', 250, '250 ml', '{"energy":59,"protein":3.1,"carbs":4.8,"fat":3,"fiber":0,"saturated":2.5,"sodium":44,"sugars":4.8}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6224008637615', 'حليب لمار خالي الدسم 0% 1 لتر', 'Lamar 0% Fat Skimmed UHT Milk 1L', 'Lamar', 250, '250 ml', '{"energy":34,"protein":3.3,"carbs":4.9,"fat":0.1,"fiber":0,"saturated":0.1,"sodium":48,"sugars":4.9}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6224001105081', 'عصير لمار برتقال 100% بدون سكر 1 لتر', 'Lamar 100% Orange Juice No Sugar Added 1L', 'Lamar', 200, '200 ml', '{"energy":45,"protein":0.7,"carbs":10.4,"fat":0.1,"fiber":0.2,"saturated":0,"sodium":5,"sugars":8.8}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223000755976', 'جبنة فيتا بيضاء كلاسيك دومتي 500 جم', 'Domty Classic White Feta Cheese 500g', 'Domty', 30, '30 g', '{"energy":307,"protein":4.5,"carbs":7,"fat":29,"fiber":0,"saturated":14,"sodium":1160,"sugars":0}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223000758281', 'جبنة فيتا لايت دومتي 250 جم', 'Domty Light Feta Cheese 250g', 'Domty', 30, '30 g', '{"energy":140,"protein":8,"carbs":8,"fat":8.5,"fiber":0,"saturated":1,"sodium":370,"sugars":1}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223000757871', 'جبنة دومتي بلس فيتا بالزيتون 125 جم', 'Domty Plus Feta Cheese with Olives 125g', 'Domty', 30, '30 g', '{"energy":284,"protein":5.5,"carbs":7,"fat":26,"fiber":0.3,"saturated":13,"sodium":1080,"sugars":1.5}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223000756546', 'عصير دومتي نكتار برتقال 1 لتر', 'Domty Orange Nectar Drink 1L', 'Domty', 200, '200 ml', '{"energy":48,"protein":0.2,"carbs":11.8,"fat":0,"fiber":0.2,"saturated":0,"sodium":12,"sugars":11.2}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223000200001', 'جبنة فيتا بيضاء باندا 500 جم', 'Panda Classic White Feta Cheese 500g', 'Panda', 30, '30 g', '{"energy":230,"protein":6.7,"carbs":6.7,"fat":19,"fiber":0,"saturated":14,"sodium":1250,"sugars":6.7}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223000200049', 'جبنة فيتا بيضاء باندا 250 جم', 'Panda Classic White Feta Cheese 250g', 'Panda', 30, '30 g', '{"energy":230,"protein":6.7,"carbs":6.7,"fat":19,"fiber":0,"saturated":14,"sodium":1250,"sugars":6.7}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223000205068', 'جبنة مثلثات باندا 8 قطع 120 جم', 'Panda Processed Cheese Triangles 8pcs 120g', 'Panda', 15, '15 g', '{"energy":265,"protein":8.5,"carbs":5.5,"fat":23,"fiber":0,"saturated":13.5,"sodium":820,"sugars":4,"inorganicPhosphorusAdditive":true}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z');
--> statement-breakpoint
INSERT OR REPLACE INTO food_barcodes (barcode, name_ar, name_en, brand, serving_size_grams, serving_label, values_per_100g_json, provenance, submitted_by_user_id, created_at) VALUES
  ('6224000147006', 'جبنة فيتا بيضاء عبور لاند 500 جم', 'Obour Land White Feta Cheese 500g', 'Obour Land', 30, '30 g', '{"energy":280,"protein":5.5,"carbs":4.5,"fat":24,"fiber":0,"saturated":13,"sodium":1120,"sugars":2}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6224000147822', 'جبنة بيضاء بالزيتون عبور لاند 500 جم', 'Obour Land White Cheese with Olive 500g', 'Obour Land', 30, '30 g', '{"energy":270,"protein":5.5,"carbs":6,"fat":24.8,"fiber":0.3,"saturated":12.6,"sodium":1150,"sugars":2}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6224008709305', 'جبنة كريمي قابلة للفرد عبور لاند 500 جم', 'Obour Land Creamy Cheese Spread Tub 500g', 'Obour Land', 30, '30 g', '{"energy":295,"protein":7.5,"carbs":4.5,"fat":27.5,"fiber":0,"saturated":16.5,"sodium":780,"sugars":3.5,"inorganicPhosphorusAdditive":true}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223000660034', 'أرز مصري أبيض الضحى 1 كجم', 'Al-Doha Egyptian Short-Grain White Rice 1kg', 'Al-Doha', 50, '50 g', '{"energy":358,"protein":7,"carbs":79.2,"fat":0.8,"fiber":1.3,"saturated":0.2,"sodium":5,"sugars":0.2}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223000663844', 'مكرونة اسباجتي الضحى 400 جم', 'Al-Doha Durum Semolina Spaghetti 400g', 'Al-Doha', 80, '80 g', '{"energy":345,"protein":12,"carbs":71,"fat":1.4,"fiber":3,"saturated":0.3,"sodium":6,"sugars":2.5}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223000663967', 'مكرونة بالشوفان الضحى 400 جم', 'Al-Doha Oat Pasta 400g', 'Al-Doha', 80, '80 g', '{"energy":348,"protein":12.8,"carbs":67.5,"fat":3,"fiber":6.5,"saturated":0.5,"sodium":8,"sugars":1.8}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223004612626', 'شوفان كامل الحبة أبو عوف 450 جم', 'Abu Auf Whole Grain Rolled Oats 450g', 'Abu Auf', 40, '40 g', '{"energy":379,"protein":13.2,"carbs":67.7,"fat":6.5,"fiber":10.1,"saturated":1.2,"sodium":4,"sugars":1}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223006315358', 'بار بروتين بالموز والكاجو أبو عوف 70 جم', 'Abu Auf Banana & Cashew Protein Bar 70g', 'Abu Auf', 70, '70 g', '{"energy":386,"protein":28.6,"carbs":44.3,"fat":10,"fiber":5.7,"saturated":4.3,"sodium":161,"sugars":18.5}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223006317284', 'بار بروتين باللوز أبو عوف 70 جم', 'Abu Auf Almond Bliss Protein Bar 70g', 'Abu Auf', 70, '70 g', '{"energy":385,"protein":28.6,"carbs":42.9,"fat":10.7,"fiber":5.7,"saturated":4,"sodium":200,"sugars":17.1}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223011431128', 'مقرمشات بروتين بالكريمة والبصل 60 جم', 'Abu Auf Protein Puffs Sour Cream & Onion 60g', 'Abu Auf', 30, '30 g', '{"energy":410,"protein":30,"carbs":48,"fat":10.5,"fiber":3.5,"saturated":2.2,"sodium":580,"sugars":3}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z');
--> statement-breakpoint
INSERT OR REPLACE INTO food_barcodes (barcode, name_ar, name_en, brand, serving_size_grams, serving_label, values_per_100g_json, provenance, submitted_by_user_id, created_at) VALUES
  ('6224010439115', 'شوكولاتة بالبروتين بدون سكر هيلثي سبريد', 'Healthy Spread Protein Chocolate Hazelnut Spread 375g', 'Healthy Spread', 15, '15 g', '{"energy":400,"protein":26.7,"carbs":25.3,"fat":21.3,"fiber":4.5,"saturated":12.5,"sodium":85,"sugars":3.5}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6224010439283', 'شوكولاتة نباتي بدون مكسرات هيلثي سبريد', 'Healthy Spread Vegan Nut-Free Dark Spread 375g', 'Healthy Spread', 15, '15 g', '{"energy":420,"protein":6.5,"carbs":36,"fat":28,"fiber":6,"saturated":19.5,"sodium":65,"sugars":1.5}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('8004030125001', 'تونة ريو ماري بزيت الزيتون 160 جم (مصفاة 104 جم)', 'Rio Mare Tuna in Olive Oil 160g (Drained 104g)', 'Rio Mare', 104, '104 g', '{"energy":212,"protein":24,"carbs":0,"fat":13.5,"fiber":0,"saturated":2.9,"sodium":600,"sugars":0}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('8004030357556', 'تونة ريو ماري بالماء والملح 160 جم (مصفاة 112 جم)', 'Rio Mare Tuna in Natural Brine 160g (Drained 112g)', 'Rio Mare', 112, '112 g', '{"energy":101,"protein":24,"carbs":0,"fat":0.5,"fiber":0,"saturated":0.2,"sodium":440,"sugars":0}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('8004030383562', 'تونة ريو ماري بزيت الزيتون 80 جم (مصفاة 52 جم)', 'Rio Mare Tuna in Olive Oil Mini 80g (Drained 52g)', 'Rio Mare', 52, '52 g', '{"energy":212,"protein":24,"carbs":0,"fat":13.5,"fiber":0,"saturated":2.9,"sodium":600,"sugars":0}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223000717394', 'تونة صن شاين قطع دايت 185 جم (مصفاة 130 جم)', 'Sunshine Diet Tuna Chunks in Brine 185g (Drained 130g)', 'Sunshine', 130, '130 g', '{"energy":98,"protein":23,"carbs":0,"fat":0.8,"fiber":0,"saturated":0.2,"sodium":360,"sugars":0}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223000711149', 'تونة صن شاين قطع فاخرة 170 جم (مصفاة 120 جم)', 'Sunshine Fancy Tuna Chunks in Oil 170g (Drained 120g)', 'Sunshine', 120, '120 g', '{"energy":192,"protein":24.2,"carbs":0,"fat":10.5,"fiber":0,"saturated":1.8,"sodium":420,"sugars":0}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6223000710050', 'تونة صن شاين مفتتة بالزيت 185 جم (مصفاة 130 جم)', 'Sunshine Tuna Flakes Easy Open 185g (Drained 130g)', 'Sunshine', 130, '130 g', '{"energy":205,"protein":22.5,"carbs":0,"fat":12.8,"fiber":0,"saturated":2.1,"sodium":460,"sugars":0}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6281018146988', 'زبادي يوناني سادة قليل الدسم ندى 160 جم', 'Nada Plain Low Fat (2%) Greek Yogurt 160g', 'Nada Greek Yogurt', 160, '160 g', '{"energy":66,"protein":6.9,"carbs":5,"fat":2,"fiber":0,"saturated":1.4,"sodium":65,"sugars":5}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6281018172680', 'زبادي يوناني سادة كامل الدسم ندى 160 جم', 'Nada Plain Full Fat Greek Yogurt 160g', 'Nada Greek Yogurt', 160, '160 g', '{"energy":111,"protein":7,"carbs":5,"fat":7,"fiber":0,"saturated":4.5,"sodium":65,"sugars":5}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z');
--> statement-breakpoint
INSERT OR REPLACE INTO food_barcodes (barcode, name_ar, name_en, brand, serving_size_grams, serving_label, values_per_100g_json, provenance, submitted_by_user_id, created_at) VALUES
  ('6281018143642', 'شراب الزبادي اليوناني قليل الدسم ندى 330 مل', 'Nada Low Fat Drinking Greek Yogurt 330ml', 'Nada Greek Yogurt', 330, '330 ml', '{"energy":68,"protein":7.5,"carbs":5.5,"fat":1.8,"fiber":0,"saturated":1.2,"sodium":60,"sugars":5.5}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6281022120363', 'حليب الصافي طازج كامل الدسم 360 مل', 'Al-Safi Full Fat Fresh Milk 360ml', 'Al-Safi', 200, '200 ml', '{"energy":59,"protein":3.1,"carbs":4.7,"fat":3,"fiber":0,"saturated":2,"sodium":46,"sugars":4.7}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6281022110357', 'لبن الصافي طازج كامل الدسم 1.5 لتر', 'Al-Safi Full Fat Fresh Laban 1.5L', 'Al-Safi', 200, '200 ml', '{"energy":57,"protein":2.9,"carbs":4.7,"fat":3,"fiber":0,"saturated":2.1,"sodium":65,"sugars":4.7}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6281022130225', 'زبادي الصافي رشاقة قليل الدسم 170 جم', 'Al-Safi Rashaqa Low Fat Fresh Yogurt 170g', 'Al-Safi', 170, '170 g', '{"energy":51,"protein":4.3,"carbs":6,"fat":1.1,"fiber":0,"saturated":0.7,"sodium":60,"sugars":6}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('3228023980186', 'جبنة مثلثات مطبوخة بريزيدن 8 قطع 120 جم', 'President Processed Cheese Triangles 8pcs 120g', 'President', 15, '15 g', '{"energy":240,"protein":9,"carbs":7,"fat":19.5,"fiber":0,"saturated":14,"sodium":720,"sugars":7,"inorganicPhosphorusAdditive":true}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6281024110034', 'جبنة موزاريلا طبيعية مبشورة بريزيدن 450 جم', 'President Natural Shredded Mozzarella 450g', 'President', 30, '30 g', '{"energy":304,"protein":24,"carbs":2,"fat":22,"fiber":0,"saturated":14.5,"sodium":560,"sugars":1}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('3228021190235', 'جبنة شيدر طبيعية شرائح بريزيدن 200 جم', 'President Natural Mature Cheddar Slices 200g', 'President', 25, '25 g', '{"energy":416,"protein":25,"carbs":0.5,"fat":35,"fiber":0,"saturated":22,"sodium":720,"sugars":0.5}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('5711953153020', 'جبنة كريم قابلة للدهن بوك 500 جم', 'Puck Cream Cheese Spread Jar 500g', 'Puck', 30, '30 g', '{"energy":290,"protein":9.7,"carbs":3.2,"fat":25.8,"fiber":0,"saturated":14.5,"sodium":806,"sugars":0,"inorganicPhosphorusAdditive":true}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('5760466730549', 'جبنة موزاريلا كريمية مبشورة بوك 400 جم', 'Puck Creamy Shredded Mozzarella 400g', 'Puck', 30, '30 g', '{"energy":298,"protein":25,"carbs":1,"fat":21,"fiber":1.9,"saturated":14,"sodium":550,"sugars":1}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z'),
  ('6281048105580', 'جبنة مثلثات مطبوخة بوك 8 قطع 120 جم', 'Puck Processed Cheese Triangles 8pcs 120g', 'Puck', 15, '15 g', '{"energy":250,"protein":9.5,"carbs":7.7,"fat":20,"fiber":0,"saturated":9.5,"sodium":800,"sugars":6.8,"inorganicPhosphorusAdditive":true}', 'seeded_reference', NULL, '2026-12-06T00:00:00.000Z');

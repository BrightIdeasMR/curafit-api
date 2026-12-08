-- Migration 0018: Index coaching_support_tickets by (user_id, created_at) and fix Bavaria 0.0% non-alcoholic Arabic label
CREATE INDEX IF NOT EXISTS idx_support_tickets_user ON coaching_support_tickets(user_id, created_at);
--> statement-breakpoint
UPDATE food_barcodes
SET name_ar = 'بافاريا مالت تفاح (شعير خالي من الكحول)'
WHERE barcode = '8714800014434'
  AND name_ar = 'Bavaria beer';

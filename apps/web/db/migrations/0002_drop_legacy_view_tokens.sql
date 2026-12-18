-- Legacy QR-only boxes are no longer supported. Measurements cascade.
DELETE FROM "boxes" WHERE "view_token_hash" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "boxes" DROP CONSTRAINT "boxes_view_token_hash_key";--> statement-breakpoint
ALTER TABLE "boxes" DROP CONSTRAINT "boxes_view_hash_hex";--> statement-breakpoint
ALTER TABLE "boxes" DROP CONSTRAINT "boxes_access_mode";--> statement-breakpoint
ALTER TABLE "boxes" DROP COLUMN "view_token_hash";--> statement-breakpoint
ALTER TABLE "boxes" ADD CONSTRAINT "boxes_access_mode" CHECK (claim_key_hash IS NOT NULL AND (owner_id IS NULL) = (claimed_at IS NULL));
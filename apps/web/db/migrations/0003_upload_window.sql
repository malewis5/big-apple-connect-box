ALTER TABLE "boxes" ADD COLUMN "upload_since" timestamp with time zone;--> statement-breakpoint
-- Preserve consent for boxes already claimed on the earlier preview.
UPDATE "boxes" SET "upload_since" = "claimed_at" WHERE "owner_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "boxes" ADD CONSTRAINT "boxes_upload_window" CHECK (upload_since IS NULL OR (owner_id IS NOT NULL AND upload_since >= claimed_at));
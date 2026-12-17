CREATE TABLE "box_claim_limits" (
	"bucket" text PRIMARY KEY NOT NULL,
	"attempts" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "boxes" ALTER COLUMN "view_token_hash" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "boxes" ADD COLUMN "claim_key_hash" text;--> statement-breakpoint
ALTER TABLE "boxes" ADD COLUMN "owner_id" uuid;--> statement-breakpoint
ALTER TABLE "boxes" ADD COLUMN "claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "boxes" ADD COLUMN "upload_since" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "box_claim_limits_expiry_idx" ON "box_claim_limits" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "boxes" ADD CONSTRAINT "boxes_owner_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."auth_user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "boxes_owner_idx" ON "boxes" USING btree ("owner_id");--> statement-breakpoint
ALTER TABLE "boxes" ADD CONSTRAINT "boxes_claim_key_hash_key" UNIQUE("claim_key_hash");--> statement-breakpoint
ALTER TABLE "boxes" ADD CONSTRAINT "boxes_upload_window" CHECK (upload_since IS NULL OR (owner_id IS NOT NULL AND upload_since >= claimed_at));--> statement-breakpoint
ALTER TABLE "boxes" ADD CONSTRAINT "boxes_claim_hash_hex" CHECK (claim_key_hash ~ '^[0-9a-f]{64}$' AND claim_key_hash <> ingest_token_hash);--> statement-breakpoint
ALTER TABLE "boxes" ADD CONSTRAINT "boxes_access_mode" CHECK ((view_token_hash IS NOT NULL AND claim_key_hash IS NULL AND owner_id IS NULL AND claimed_at IS NULL)
    OR (view_token_hash IS NULL AND claim_key_hash IS NOT NULL AND (owner_id IS NULL) = (claimed_at IS NULL)));
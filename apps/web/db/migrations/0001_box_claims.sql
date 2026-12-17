CREATE TABLE "box_claim_limits" (
	"bucket" text PRIMARY KEY NOT NULL,
	"attempts" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pending_box_claims" (
	"ticket_hash" text PRIMARY KEY NOT NULL,
	"box_id" text NOT NULL,
	"email_digest" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "boxes" ALTER COLUMN "view_token_hash" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "boxes" ADD COLUMN "claim_key_hash" text;--> statement-breakpoint
ALTER TABLE "boxes" ADD COLUMN "owner_id" uuid;--> statement-breakpoint
ALTER TABLE "boxes" ADD COLUMN "claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pending_box_claims" ADD CONSTRAINT "pending_box_claims_box_id_boxes_box_id_fk" FOREIGN KEY ("box_id") REFERENCES "public"."boxes"("box_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "box_claim_limits_expiry_idx" ON "box_claim_limits" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "pending_claims_expiry_idx" ON "pending_box_claims" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "pending_claims_box_idx" ON "pending_box_claims" USING btree ("box_id");--> statement-breakpoint
ALTER TABLE "boxes" ADD CONSTRAINT "boxes_owner_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."auth_user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "boxes_owner_idx" ON "boxes" USING btree ("owner_id");--> statement-breakpoint
ALTER TABLE "boxes" ADD CONSTRAINT "boxes_claim_key_hash_key" UNIQUE("claim_key_hash");--> statement-breakpoint
ALTER TABLE "boxes" ADD CONSTRAINT "boxes_claim_hash_hex" CHECK (claim_key_hash ~ '^[0-9a-f]{64}$' AND claim_key_hash <> ingest_token_hash);--> statement-breakpoint
ALTER TABLE "boxes" ADD CONSTRAINT "boxes_access_mode" CHECK ((view_token_hash IS NOT NULL AND claim_key_hash IS NULL AND owner_id IS NULL AND claimed_at IS NULL)
    OR (view_token_hash IS NULL AND claim_key_hash IS NOT NULL AND (owner_id IS NULL) = (claimed_at IS NULL)));
CREATE TABLE "alert_state" (
	"key" text PRIMARY KEY NOT NULL,
	"active" boolean DEFAULT false NOT NULL,
	"last_notified_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "channels" (
	"name" text PRIMARY KEY NOT NULL,
	"current_build" integer,
	"reboot_window_utc" jsonb,
	"enrollment_open_until" timestamp with time zone,
	CONSTRAINT "channels_name_valid" CHECK ("channels"."name" IN ('canary', 'stable'))
);
--> statement-breakpoint
CREATE TABLE "devices" (
	"id" text PRIMARY KEY NOT NULL,
	"public_key" text NOT NULL,
	"label" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"channel" text DEFAULT 'canary' NOT NULL,
	"pinned_build" integer,
	"hold" boolean DEFAULT false NOT NULL,
	"active_build" integer,
	"active_slot" text,
	"committed_floor" integer DEFAULT 0 NOT NULL,
	"health" jsonb,
	"last_seen_at" timestamp with time zone,
	"last_checkin_ts_ms" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "devices_public_key_unique" UNIQUE("public_key"),
	CONSTRAINT "devices_status_valid" CHECK ("devices"."status" IN ('pending', 'active', 'retired')),
	CONSTRAINT "devices_active_slot_valid" CHECK ("devices"."active_slot" IS NULL OR "devices"."active_slot" IN ('A', 'B')),
	CONSTRAINT "devices_floor_nonnegative" CHECK ("devices"."committed_floor" >= 0),
	CONSTRAINT "devices_ts_nonnegative" CHECK ("devices"."last_checkin_ts_ms" >= 0)
);
--> statement-breakpoint
CREATE TABLE "releases" (
	"build" integer PRIMARY KEY NOT NULL,
	"board" text NOT NULL,
	"version" text NOT NULL,
	"commit_sha" text NOT NULL,
	"bundle_path" text NOT NULL,
	"image_path" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"bundle_file_sha256" text NOT NULL,
	"bundle_header_hash" text NOT NULL,
	"signer_subject" text NOT NULL,
	"signer_expires_at" timestamp with time zone NOT NULL,
	"attestation_url" text,
	"floor" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'built' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "releases_bundle_path_unique" UNIQUE("bundle_path"),
	CONSTRAINT "releases_image_path_unique" UNIQUE("image_path"),
	CONSTRAINT "releases_build_positive" CHECK ("releases"."build" > 0),
	CONSTRAINT "releases_floor_valid" CHECK ("releases"."floor" >= 0 AND "releases"."floor" <= "releases"."build"),
	CONSTRAINT "releases_size_positive" CHECK ("releases"."size_bytes" > 0),
	CONSTRAINT "releases_status_valid" CHECK ("releases"."status" IN ('built', 'good', 'bad'))
);
--> statement-breakpoint
CREATE TABLE "rollouts" (
	"id" text PRIMARY KEY NOT NULL,
	"channel" text NOT NULL,
	"release_build" integer NOT NULL,
	"allow_downgrade" boolean DEFAULT false NOT NULL,
	"stages" jsonb NOT NULL,
	"current_stage" integer DEFAULT 0 NOT NULL,
	"stage_started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"soak_hours" integer DEFAULT 24 NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"halt_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rollouts_status_valid" CHECK ("rollouts"."status" IN ('active', 'paused', 'halted', 'completed', 'aborted')),
	CONSTRAINT "rollouts_stage_nonnegative" CHECK ("rollouts"."current_stage" >= 0),
	CONSTRAINT "rollouts_soak_nonnegative" CHECK ("rollouts"."soak_hours" >= 0)
);
--> statement-breakpoint
CREATE TABLE "update_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"device_id" text NOT NULL,
	"release_build" integer NOT NULL,
	"rollout_id" text,
	"state" text DEFAULT 'offered' NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "update_attempts_state_valid" CHECK ("update_attempts"."state" IN ('offered', 'downloading', 'staged', 'trial', 'committed', 'rolled_back', 'inconclusive', 'failed', 'expired'))
);
--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_current_build_releases_build_fk" FOREIGN KEY ("current_build") REFERENCES "public"."releases"("build") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_channel_channels_name_fk" FOREIGN KEY ("channel") REFERENCES "public"."channels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_pinned_build_releases_build_fk" FOREIGN KEY ("pinned_build") REFERENCES "public"."releases"("build") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rollouts" ADD CONSTRAINT "rollouts_channel_channels_name_fk" FOREIGN KEY ("channel") REFERENCES "public"."channels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rollouts" ADD CONSTRAINT "rollouts_release_build_releases_build_fk" FOREIGN KEY ("release_build") REFERENCES "public"."releases"("build") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "update_attempts" ADD CONSTRAINT "update_attempts_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "update_attempts" ADD CONSTRAINT "update_attempts_release_build_releases_build_fk" FOREIGN KEY ("release_build") REFERENCES "public"."releases"("build") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "update_attempts" ADD CONSTRAINT "update_attempts_rollout_id_rollouts_id_fk" FOREIGN KEY ("rollout_id") REFERENCES "public"."rollouts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "devices_channel_status_idx" ON "devices" USING btree ("channel","status");--> statement-breakpoint
CREATE UNIQUE INDEX "rollouts_one_live_per_channel" ON "rollouts" USING btree ("channel") WHERE "rollouts"."status" IN ('active', 'paused', 'halted');--> statement-breakpoint
CREATE UNIQUE INDEX "update_attempts_one_open_per_device" ON "update_attempts" USING btree ("device_id") WHERE "update_attempts"."state" IN ('offered', 'downloading', 'staged', 'trial');--> statement-breakpoint
CREATE INDEX "update_attempts_rollout_state_idx" ON "update_attempts" USING btree ("rollout_id","state");--> statement-breakpoint
CREATE INDEX "update_attempts_device_build_idx" ON "update_attempts" USING btree ("device_id","release_build");
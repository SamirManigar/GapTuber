CREATE TABLE "analysis_results" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"evidence_strength" text DEFAULT 'low' NOT NULL,
	"result" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "competitor_references" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"source_type" text NOT NULL,
	"notes" text,
	"evidence_id" uuid,
	"fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "evidence_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"source_type" text NOT NULL,
	"page_type" text,
	"reference" text,
	"provenance" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"observed_at" timestamp with time zone,
	"fetched_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"confidence" text DEFAULT 'medium' NOT NULL,
	"is_private" boolean DEFAULT true NOT NULL,
	"raw_ref" text,
	"sanitized_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "niche_candidates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"parent_id" uuid,
	"level" text NOT NULL,
	"title" text NOT NULL,
	"rationale" text NOT NULL,
	"label" text DEFAULT 'interpretation' NOT NULL,
	"evidence_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"score" real,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "production_manifests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"style" text NOT NULL,
	"status" text DEFAULT 'proposal_only' NOT NULL,
	"manifest" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "research_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"channel_id" uuid,
	"goal" text NOT NULL,
	"language" text NOT NULL,
	"regions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"audience" text NOT NULL,
	"format" text NOT NULL,
	"phase" text DEFAULT 'intake' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"progress" integer DEFAULT 0 NOT NULL,
	"blockers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"retry_count" integer DEFAULT 0 NOT NULL,
	"report_version" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "research_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text,
	"token_hash" text NOT NULL,
	"scopes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "video_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"plan" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "video_samples" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"competitor_id" uuid,
	"evidence_id" uuid,
	"reference" text NOT NULL,
	"title" text,
	"format" text,
	"review_level" text DEFAULT 'metadata_only' NOT NULL,
	"fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"notes" text,
	"thumbnail_ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "analysis_results" ADD CONSTRAINT "analysis_results_run_id_research_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."research_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analysis_results" ADD CONSTRAINT "analysis_results_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "competitor_references" ADD CONSTRAINT "competitor_references_run_id_research_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."research_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "competitor_references" ADD CONSTRAINT "competitor_references_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "competitor_references" ADD CONSTRAINT "competitor_references_evidence_id_evidence_sources_id_fk" FOREIGN KEY ("evidence_id") REFERENCES "public"."evidence_sources"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_sources" ADD CONSTRAINT "evidence_sources_run_id_research_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."research_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_sources" ADD CONSTRAINT "evidence_sources_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "niche_candidates" ADD CONSTRAINT "niche_candidates_run_id_research_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."research_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "niche_candidates" ADD CONSTRAINT "niche_candidates_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "production_manifests" ADD CONSTRAINT "production_manifests_run_id_research_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."research_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "production_manifests" ADD CONSTRAINT "production_manifests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_runs" ADD CONSTRAINT "research_runs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_runs" ADD CONSTRAINT "research_runs_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_tokens" ADD CONSTRAINT "research_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "video_plans" ADD CONSTRAINT "video_plans_run_id_research_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."research_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "video_plans" ADD CONSTRAINT "video_plans_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "video_samples" ADD CONSTRAINT "video_samples_run_id_research_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."research_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "video_samples" ADD CONSTRAINT "video_samples_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "video_samples" ADD CONSTRAINT "video_samples_competitor_id_competitor_references_id_fk" FOREIGN KEY ("competitor_id") REFERENCES "public"."competitor_references"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "video_samples" ADD CONSTRAINT "video_samples_evidence_id_evidence_sources_id_fk" FOREIGN KEY ("evidence_id") REFERENCES "public"."evidence_sources"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "analysis_results_user_run_idx" ON "analysis_results" USING btree ("user_id","run_id");--> statement-breakpoint
CREATE UNIQUE INDEX "competitor_references_run_reference_unique" ON "competitor_references" USING btree ("run_id","reference");--> statement-breakpoint
CREATE INDEX "competitor_references_user_run_idx" ON "competitor_references" USING btree ("user_id","run_id");--> statement-breakpoint
CREATE INDEX "evidence_sources_run_idx" ON "evidence_sources" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "evidence_sources_user_run_idx" ON "evidence_sources" USING btree ("user_id","run_id");--> statement-breakpoint
CREATE INDEX "evidence_sources_expires_idx" ON "evidence_sources" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "evidence_sources_source_type_idx" ON "evidence_sources" USING btree ("source_type");--> statement-breakpoint
CREATE INDEX "niche_candidates_run_idx" ON "niche_candidates" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "niche_candidates_user_run_idx" ON "niche_candidates" USING btree ("user_id","run_id");--> statement-breakpoint
CREATE INDEX "production_manifests_user_run_idx" ON "production_manifests" USING btree ("user_id","run_id");--> statement-breakpoint
CREATE INDEX "research_runs_user_idx" ON "research_runs" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "research_runs_user_status_idx" ON "research_runs" USING btree ("user_id","status");--> statement-breakpoint
CREATE INDEX "research_runs_channel_idx" ON "research_runs" USING btree ("channel_id");--> statement-breakpoint
CREATE UNIQUE INDEX "research_tokens_token_hash_unique" ON "research_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "research_tokens_user_idx" ON "research_tokens" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "video_plans_user_run_idx" ON "video_plans" USING btree ("user_id","run_id");--> statement-breakpoint
CREATE INDEX "video_samples_run_idx" ON "video_samples" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "video_samples_user_run_idx" ON "video_samples" USING btree ("user_id","run_id");--> statement-breakpoint
CREATE INDEX "video_samples_competitor_idx" ON "video_samples" USING btree ("competitor_id");
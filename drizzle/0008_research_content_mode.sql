ALTER TABLE "research_runs" ADD COLUMN "content_mode" text;--> statement-breakpoint
ALTER TABLE "research_runs" ADD COLUMN "clarification_needed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "video_samples" ADD COLUMN "format_class" text DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE "video_samples" ADD COLUMN "duration_seconds" integer;
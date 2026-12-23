ALTER TABLE "payment_events" ADD COLUMN "paddle_transaction_id" text;--> statement-breakpoint
ALTER TABLE "payment_events" ADD COLUMN "occurred_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "paddle_customer_id" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "paddle_subscription_id" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "paddle_subscription_status" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "paddle_current_period_ends_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "paddle_last_event_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "payment_events_paddle_txn_idx" ON "payment_events" USING btree ("paddle_transaction_id");
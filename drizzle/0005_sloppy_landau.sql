CREATE TABLE "checkout_intents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"token_hash" text NOT NULL,
	"user_id" uuid NOT NULL,
	"plan" text NOT NULL,
	"price_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"paddle_transaction_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "entitlements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"source" text NOT NULL,
	"plan" text NOT NULL,
	"tier" text NOT NULL,
	"paddle_subscription_id" text,
	"paddle_transaction_id" text,
	"status" text DEFAULT 'active' NOT NULL,
	"current_period_ends_at" timestamp with time zone,
	"credits_granted" integer DEFAULT 0 NOT NULL,
	"credits_revoked" integer DEFAULT 0 NOT NULL,
	"last_event_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pending_adjustments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"adjustment_id" text NOT NULL,
	"transaction_id" text NOT NULL,
	"action" text NOT NULL,
	"amount" integer,
	"currency" text,
	"occurred_at" timestamp with time zone,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"applied_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "checkout_intents" ADD CONSTRAINT "checkout_intents_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entitlements" ADD CONSTRAINT "entitlements_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "checkout_intents_token_hash_unique" ON "checkout_intents" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "checkout_intents_user_idx" ON "checkout_intents" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "entitlements_subscription_unique" ON "entitlements" USING btree ("paddle_subscription_id");--> statement-breakpoint
CREATE UNIQUE INDEX "entitlements_transaction_unique" ON "entitlements" USING btree ("paddle_transaction_id");--> statement-breakpoint
CREATE INDEX "entitlements_user_idx" ON "entitlements" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pending_adjustments_adjustment_unique" ON "pending_adjustments" USING btree ("adjustment_id");--> statement-breakpoint
CREATE INDEX "pending_adjustments_txn_idx" ON "pending_adjustments" USING btree ("transaction_id");--> statement-breakpoint
CREATE INDEX "pending_adjustments_status_idx" ON "pending_adjustments" USING btree ("status");
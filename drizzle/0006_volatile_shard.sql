ALTER TABLE "payment_events" ADD COLUMN "entitlement_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "entitlements_legacy_user_unique" ON "entitlements" USING btree ("user_id") WHERE source = 'legacy';--> statement-breakpoint
CREATE INDEX "payment_events_entitlement_idx" ON "payment_events" USING btree ("entitlement_id");
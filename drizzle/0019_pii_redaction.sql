ALTER TABLE "ai_requests" ADD COLUMN "redacted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_requests" ADD COLUMN "redaction_counts" jsonb;--> statement-breakpoint
ALTER TABLE "model_policies" ADD COLUMN "redaction" jsonb;
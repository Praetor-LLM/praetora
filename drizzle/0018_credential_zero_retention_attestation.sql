ALTER TABLE "ai_credentials" ADD COLUMN "zero_retention_attested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ai_credentials" ADD COLUMN "zero_retention_attested_by" text;
CREATE TABLE "jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"product_tenant_id" text NOT NULL,
	"customer_tenant_id" text,
	"resource_type" text,
	"resource_id" text,
	"type" text NOT NULL,
	"status" text NOT NULL,
	"payload" jsonb,
	"payload_bytes" integer NOT NULL,
	"result" jsonb,
	"error_code" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer NOT NULL,
	"timeout_ms" integer NOT NULL,
	"idempotency_key" text,
	"context_ref" jsonb NOT NULL,
	"correlation_id" text NOT NULL,
	"cancel_requested" boolean DEFAULT false NOT NULL,
	"run_after" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_by" text,
	"locked_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "jobs_resource_scope_complete" CHECK (("jobs"."resource_type" is null) = ("jobs"."resource_id" is null)),
	CONSTRAINT "jobs_status_check" CHECK ("jobs"."status" in ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
	CONSTRAINT "jobs_attempts_check" CHECK ("jobs"."attempts" >= 0 and "jobs"."max_attempts" >= 1),
	CONSTRAINT "jobs_terminal_no_payload" CHECK ("jobs"."status" in ('queued', 'running') or "jobs"."payload" is null)
);
--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_product_fk" FOREIGN KEY ("product_tenant_id") REFERENCES "public"."product_tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_idempotency_uq" ON "jobs" USING btree ("product_tenant_id",coalesce("customer_tenant_id", ''),coalesce("resource_type", ''),coalesce("resource_id", ''),"type","idempotency_key") WHERE "jobs"."idempotency_key" is not null;--> statement-breakpoint
CREATE INDEX "jobs_claim_idx" ON "jobs" USING btree ("status","run_after");--> statement-breakpoint
CREATE INDEX "jobs_scope_idx" ON "jobs" USING btree ("product_tenant_id","customer_tenant_id","created_at");
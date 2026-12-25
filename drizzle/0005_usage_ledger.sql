CREATE TABLE "ai_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid NOT NULL,
	"product_tenant_id" text NOT NULL,
	"customer_tenant_id" text,
	"resource_type" text,
	"resource_id" text,
	"attempt_number" integer NOT NULL,
	"model_id" text NOT NULL,
	"provider" text NOT NULL,
	"credential_id" text NOT NULL,
	"outcome" text NOT NULL,
	"duration_ms" integer NOT NULL,
	"usage_source" text NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"total_tokens" integer,
	"cached_input_tokens" integer,
	"provider_request_id" text,
	"started_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ai_attempts_resource_scope_complete" CHECK (("ai_attempts"."resource_type" is null) = ("ai_attempts"."resource_id" is null)),
	CONSTRAINT "ai_attempts_usage_source_check" CHECK ("ai_attempts"."usage_source" in ('provider_reported', 'gateway_reported', 'platform_estimate', 'unavailable')),
	CONSTRAINT "ai_attempts_attempt_positive" CHECK ("ai_attempts"."attempt_number" >= 1)
);
--> statement-breakpoint
CREATE TABLE "ai_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"product_tenant_id" text NOT NULL,
	"customer_tenant_id" text,
	"resource_type" text,
	"resource_id" text,
	"actor_id" text,
	"api_key_id" text,
	"correlation_id" text NOT NULL,
	"idempotency_key" text,
	"request_hash" text NOT NULL,
	"capability" text NOT NULL,
	"capability_version" integer NOT NULL,
	"prompt_name" text,
	"prompt_version" integer,
	"environment" text NOT NULL,
	"billing_period" text NOT NULL,
	"status" text NOT NULL,
	"error_code" text,
	"model_id" text,
	"provider" text,
	"credential_id" text,
	"credential_mode" text,
	"credential_owner_customer_id" text,
	"payer" text,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"usage_source" text DEFAULT 'unavailable' NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"total_tokens" integer,
	"cost_micros" bigint,
	"cost_currency" text,
	"cost_source" text,
	"latency_ms" integer,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "ai_requests_resource_scope_complete" CHECK (("ai_requests"."resource_type" is null) = ("ai_requests"."resource_id" is null)),
	CONSTRAINT "ai_requests_status_check" CHECK ("ai_requests"."status" in ('in_progress', 'succeeded', 'failed')),
	CONSTRAINT "ai_requests_usage_source_check" CHECK ("ai_requests"."usage_source" in ('provider_reported', 'gateway_reported', 'platform_estimate', 'unavailable')),
	CONSTRAINT "ai_requests_cost_provenance" CHECK (("ai_requests"."cost_micros" is null) = ("ai_requests"."cost_source" is null) and ("ai_requests"."cost_micros" is null) = ("ai_requests"."cost_currency" is null)),
	CONSTRAINT "ai_requests_payer_check" CHECK ("ai_requests"."payer" is null or "ai_requests"."payer" in ('provider_direct', 'product_tenant', 'customer_tenant', 'platform')),
	CONSTRAINT "ai_requests_billing_period_check" CHECK ("ai_requests"."billing_period" ~ '^[0-9]{4}-[0-9]{2}$')
);
--> statement-breakpoint
CREATE TABLE "billing_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"product_tenant_id" text NOT NULL,
	"customer_tenant_id" text,
	"resource_type" text,
	"resource_id" text,
	"byok_payer" text,
	"platform_managed_payer" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_policies_resource_scope_complete" CHECK (("billing_policies"."resource_type" is null) = ("billing_policies"."resource_id" is null)),
	CONSTRAINT "billing_policies_no_resource_scope" CHECK ("billing_policies"."resource_type" is null),
	CONSTRAINT "billing_policies_payer_check" CHECK (("billing_policies"."byok_payer" is null or "billing_policies"."byok_payer" in ('provider_direct', 'product_tenant', 'customer_tenant', 'platform')) and ("billing_policies"."platform_managed_payer" is null or "billing_policies"."platform_managed_payer" in ('provider_direct', 'product_tenant', 'customer_tenant', 'platform')))
);
--> statement-breakpoint
ALTER TABLE "ai_attempts" ADD CONSTRAINT "ai_attempts_request_fk" FOREIGN KEY ("request_id") REFERENCES "public"."ai_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_requests" ADD CONSTRAINT "ai_requests_product_fk" FOREIGN KEY ("product_tenant_id") REFERENCES "public"."product_tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_policies" ADD CONSTRAINT "billing_policies_product_fk" FOREIGN KEY ("product_tenant_id") REFERENCES "public"."product_tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_policies" ADD CONSTRAINT "billing_policies_customer_fk" FOREIGN KEY ("product_tenant_id","customer_tenant_id") REFERENCES "public"."customer_tenants"("product_tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_attempts_request_attempt_uq" ON "ai_attempts" USING btree ("request_id","attempt_number");--> statement-breakpoint
CREATE INDEX "ai_attempts_scope_idx" ON "ai_attempts" USING btree ("product_tenant_id","customer_tenant_id","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_requests_idempotency_uq" ON "ai_requests" USING btree ("product_tenant_id",coalesce("customer_tenant_id", ''),coalesce("resource_type", ''),coalesce("resource_id", ''),"idempotency_key") WHERE "ai_requests"."idempotency_key" is not null;--> statement-breakpoint
CREATE INDEX "ai_requests_scope_period_idx" ON "ai_requests" USING btree ("product_tenant_id","customer_tenant_id","billing_period");--> statement-breakpoint
CREATE INDEX "ai_requests_started_at_idx" ON "ai_requests" USING btree ("started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "billing_policies_owner_uq" ON "billing_policies" USING btree ("product_tenant_id",coalesce("customer_tenant_id", ''));
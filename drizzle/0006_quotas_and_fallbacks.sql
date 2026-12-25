CREATE TABLE "usage_quotas" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"product_tenant_id" text NOT NULL,
	"customer_tenant_id" text,
	"resource_type" text,
	"resource_id" text,
	"window" text NOT NULL,
	"max_requests" integer,
	"max_tokens" bigint,
	"max_concurrent" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_quotas_resource_scope_complete" CHECK (("usage_quotas"."resource_type" is null) = ("usage_quotas"."resource_id" is null)),
	CONSTRAINT "usage_quotas_no_resource_scope" CHECK ("usage_quotas"."resource_type" is null),
	CONSTRAINT "usage_quotas_window_check" CHECK ("usage_quotas"."window" in ('day', 'month')),
	CONSTRAINT "usage_quotas_limits_positive" CHECK (coalesce("usage_quotas"."max_requests", 1) > 0 and coalesce("usage_quotas"."max_tokens", 1) > 0 and coalesce("usage_quotas"."max_concurrent", 1) > 0)
);
--> statement-breakpoint
ALTER TABLE "model_policies" ADD COLUMN "fallback_models" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "usage_quotas" ADD CONSTRAINT "usage_quotas_product_fk" FOREIGN KEY ("product_tenant_id") REFERENCES "public"."product_tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_quotas" ADD CONSTRAINT "usage_quotas_customer_fk" FOREIGN KEY ("product_tenant_id","customer_tenant_id") REFERENCES "public"."customer_tenants"("product_tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "usage_quotas_owner_window_uq" ON "usage_quotas" USING btree ("product_tenant_id",coalesce("customer_tenant_id", ''),"window");
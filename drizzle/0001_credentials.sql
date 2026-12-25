CREATE TABLE "ai_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"product_tenant_id" text NOT NULL,
	"customer_tenant_id" text,
	"resource_type" text,
	"resource_id" text,
	"mode" text NOT NULL,
	"provider" text NOT NULL,
	"status" text NOT NULL,
	"gateway_reference" text,
	"key_hint" text,
	"default_model" text,
	"last_error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rotated_at" timestamp with time zone,
	CONSTRAINT "ai_credentials_resource_scope_complete" CHECK (("ai_credentials"."resource_type" is null) = ("ai_credentials"."resource_id" is null)),
	CONSTRAINT "ai_credentials_no_resource_scope" CHECK ("ai_credentials"."resource_type" is null),
	CONSTRAINT "ai_credentials_mode_check" CHECK ("ai_credentials"."mode" in ('customer_byok', 'platform_managed')),
	CONSTRAINT "ai_credentials_status_check" CHECK ("ai_credentials"."status" in ('provisioning', 'active', 'disabled', 'invalid', 'failed', 'deleting')),
	CONSTRAINT "ai_credentials_key_hint_check" CHECK ("ai_credentials"."key_hint" is null or length("ai_credentials"."key_hint") <= 4),
	CONSTRAINT "ai_credentials_active_has_reference" CHECK ("ai_credentials"."status" not in ('active', 'disabled', 'invalid') or "ai_credentials"."gateway_reference" is not null)
);
--> statement-breakpoint
ALTER TABLE "ai_credentials" ADD CONSTRAINT "ai_credentials_product_fk" FOREIGN KEY ("product_tenant_id") REFERENCES "public"."product_tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_credentials" ADD CONSTRAINT "ai_credentials_customer_fk" FOREIGN KEY ("product_tenant_id","customer_tenant_id") REFERENCES "public"."customer_tenants"("product_tenant_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_credentials_owner_provider_uq" ON "ai_credentials" USING btree ("product_tenant_id",coalesce("customer_tenant_id", ''),"provider");--> statement-breakpoint
CREATE INDEX "ai_credentials_status_idx" ON "ai_credentials" USING btree ("status","updated_at");
CREATE TABLE "model_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"product_tenant_id" text NOT NULL,
	"customer_tenant_id" text,
	"resource_type" text,
	"resource_id" text,
	"allowed_models" text[],
	"default_models" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"credential_fallback" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_policies_resource_scope_complete" CHECK (("model_policies"."resource_type" is null) = ("model_policies"."resource_id" is null)),
	CONSTRAINT "model_policies_no_resource_scope" CHECK ("model_policies"."resource_type" is null),
	CONSTRAINT "model_policies_credential_fallback_check" CHECK ("model_policies"."credential_fallback" is null or "model_policies"."credential_fallback" in ('none', 'product'))
);
--> statement-breakpoint
ALTER TABLE "model_policies" ADD CONSTRAINT "model_policies_product_fk" FOREIGN KEY ("product_tenant_id") REFERENCES "public"."product_tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_policies" ADD CONSTRAINT "model_policies_customer_fk" FOREIGN KEY ("product_tenant_id","customer_tenant_id") REFERENCES "public"."customer_tenants"("product_tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "model_policies_owner_uq" ON "model_policies" USING btree ("product_tenant_id",coalesce("customer_tenant_id", ''));
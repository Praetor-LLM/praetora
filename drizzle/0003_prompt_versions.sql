CREATE TABLE "prompt_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"product_tenant_id" text NOT NULL,
	"customer_tenant_id" text,
	"resource_type" text,
	"resource_id" text,
	"name" text NOT NULL,
	"version" integer NOT NULL,
	"capability" text NOT NULL,
	"description" text,
	"messages" jsonb NOT NULL,
	"variables" jsonb NOT NULL,
	"output_schema" jsonb,
	"content_hash" text NOT NULL,
	"status" text NOT NULL,
	"created_by_api_key_id" text,
	"created_by_actor_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"activated_at" timestamp with time zone,
	"retired_at" timestamp with time zone,
	CONSTRAINT "prompt_versions_resource_scope_complete" CHECK (("prompt_versions"."resource_type" is null) = ("prompt_versions"."resource_id" is null)),
	CONSTRAINT "prompt_versions_no_resource_scope" CHECK ("prompt_versions"."resource_type" is null),
	CONSTRAINT "prompt_versions_status_check" CHECK ("prompt_versions"."status" in ('draft', 'active', 'retired')),
	CONSTRAINT "prompt_versions_version_positive" CHECK ("prompt_versions"."version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "prompt_versions" ADD CONSTRAINT "prompt_versions_product_fk" FOREIGN KEY ("product_tenant_id") REFERENCES "public"."product_tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prompt_versions" ADD CONSTRAINT "prompt_versions_customer_fk" FOREIGN KEY ("product_tenant_id","customer_tenant_id") REFERENCES "public"."customer_tenants"("product_tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "prompt_versions_owner_name_version_uq" ON "prompt_versions" USING btree ("product_tenant_id",coalesce("customer_tenant_id", ''),"name","version");
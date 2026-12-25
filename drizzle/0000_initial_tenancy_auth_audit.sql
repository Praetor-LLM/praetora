CREATE TABLE "audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"product_tenant_id" text NOT NULL,
	"customer_tenant_id" text,
	"resource_type" text,
	"resource_id" text,
	"action" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text,
	"outcome" text NOT NULL,
	"actor_id" text,
	"api_key_id" text,
	"correlation_id" text NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_events_resource_scope_complete" CHECK (("audit_events"."resource_type" is null) = ("audit_events"."resource_id" is null)),
	CONSTRAINT "audit_events_outcome_check" CHECK ("audit_events"."outcome" in ('success', 'failure', 'denied'))
);
--> statement-breakpoint
CREATE TABLE "platform_api_keys" (
	"key_id" text PRIMARY KEY NOT NULL,
	"product_tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"secret_hash" text NOT NULL,
	"scopes" text[] NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"expires_at" timestamp with time zone,
	"allowed_customer_tenant_ids" text[],
	"allowed_resource_types" text[],
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "platform_api_keys_key_id_format" CHECK ("platform_api_keys"."key_id" ~ '^[0-9a-f]{24}$'),
	CONSTRAINT "platform_api_keys_secret_hash_format" CHECK ("platform_api_keys"."secret_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "platform_api_keys_status_check" CHECK ("platform_api_keys"."status" in ('active', 'revoked')),
	CONSTRAINT "platform_api_keys_revoked_at_check" CHECK (("platform_api_keys"."status" = 'revoked') = ("platform_api_keys"."revoked_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "access_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"product_tenant_id" text NOT NULL,
	"grantee_customer_tenant_id" text,
	"target_customer_tenant_id" text,
	"include_resource_scoped" boolean DEFAULT false NOT NULL,
	"actions" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "access_grants_actions_not_empty" CHECK (cardinality("access_grants"."actions") > 0)
);
--> statement-breakpoint
CREATE TABLE "customer_tenants" (
	"product_tenant_id" text NOT NULL,
	"id" text NOT NULL,
	"parent_customer_tenant_id" text,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_tenants_pk" PRIMARY KEY("product_tenant_id","id"),
	CONSTRAINT "customer_tenants_status_check" CHECK ("customer_tenants"."status" in ('active', 'suspended')),
	CONSTRAINT "customer_tenants_not_own_parent" CHECK ("customer_tenants"."parent_customer_tenant_id" is distinct from "customer_tenants"."id")
);
--> statement-breakpoint
CREATE TABLE "product_tenants" (
	"id" text PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_tenants_status_check" CHECK ("product_tenants"."status" in ('active', 'suspended'))
);
--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_product_fk" FOREIGN KEY ("product_tenant_id") REFERENCES "public"."product_tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_api_keys" ADD CONSTRAINT "platform_api_keys_product_tenant_id_product_tenants_id_fk" FOREIGN KEY ("product_tenant_id") REFERENCES "public"."product_tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_grants" ADD CONSTRAINT "access_grants_product_tenant_id_product_tenants_id_fk" FOREIGN KEY ("product_tenant_id") REFERENCES "public"."product_tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_grants" ADD CONSTRAINT "access_grants_grantee_fk" FOREIGN KEY ("product_tenant_id","grantee_customer_tenant_id") REFERENCES "public"."customer_tenants"("product_tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_tenants" ADD CONSTRAINT "customer_tenants_product_tenant_id_product_tenants_id_fk" FOREIGN KEY ("product_tenant_id") REFERENCES "public"."product_tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_tenants" ADD CONSTRAINT "customer_tenants_parent_fk" FOREIGN KEY ("product_tenant_id","parent_customer_tenant_id") REFERENCES "public"."customer_tenants"("product_tenant_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_events_scope_time_idx" ON "audit_events" USING btree ("product_tenant_id","customer_tenant_id","occurred_at");--> statement-breakpoint
CREATE INDEX "audit_events_occurred_at_idx" ON "audit_events" USING btree ("occurred_at");--> statement-breakpoint
CREATE INDEX "platform_api_keys_product_idx" ON "platform_api_keys" USING btree ("product_tenant_id");--> statement-breakpoint
CREATE INDEX "access_grants_lookup_idx" ON "access_grants" USING btree ("product_tenant_id","grantee_customer_tenant_id");
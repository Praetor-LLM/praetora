CREATE TABLE "admin_product_access" (
	"admin_id" uuid NOT NULL,
	"product_tenant_id" text NOT NULL,
	"scopes" text[] NOT NULL,
	"allowed_customer_tenant_ids" text[],
	"granted_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admin_product_access_pk" PRIMARY KEY("admin_id","product_tenant_id"),
	CONSTRAINT "admin_product_access_scopes_not_empty" CHECK (cardinality("admin_product_access"."scopes") > 0)
);
--> statement-breakpoint
ALTER TABLE "platform_admins" DROP CONSTRAINT "platform_admins_role_check";--> statement-breakpoint
ALTER TABLE "admin_product_access" ADD CONSTRAINT "admin_product_access_admin_id_platform_admins_id_fk" FOREIGN KEY ("admin_id") REFERENCES "public"."platform_admins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admin_product_access" ADD CONSTRAINT "admin_product_access_product_tenant_id_product_tenants_id_fk" FOREIGN KEY ("product_tenant_id") REFERENCES "public"."product_tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "admin_product_access_product_idx" ON "admin_product_access" USING btree ("product_tenant_id");--> statement-breakpoint
ALTER TABLE "platform_admins" ADD CONSTRAINT "platform_admins_role_check" CHECK ("platform_admins"."role" in ('owner', 'admin', 'operator', 'viewer', 'member', 'custom'));
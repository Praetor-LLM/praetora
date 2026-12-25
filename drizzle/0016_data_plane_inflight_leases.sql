CREATE TABLE "ai_inflight_leases" (
	"request_id" uuid PRIMARY KEY NOT NULL,
	"product_tenant_id" text NOT NULL,
	"customer_key" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_inflight_leases" ADD CONSTRAINT "ai_inflight_leases_product_fk" FOREIGN KEY ("product_tenant_id") REFERENCES "public"."product_tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_inflight_leases_scope_idx" ON "ai_inflight_leases" USING btree ("product_tenant_id","customer_key","expires_at");
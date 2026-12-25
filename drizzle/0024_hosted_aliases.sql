ALTER TABLE "product_tenants" ADD COLUMN "alias" text;--> statement-breakpoint
CREATE UNIQUE INDEX "organization_alias" ON "product_tenants" USING btree ("organization_id","alias");
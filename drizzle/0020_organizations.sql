CREATE TABLE "organizations" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
INSERT INTO organizations (id) VALUES ('default');
--> statement-breakpoint
ALTER TABLE "product_tenants" ADD COLUMN "organization_id" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "product_tenants" ADD CONSTRAINT "product_tenants_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "products_by_organization" ON "product_tenants" USING btree ("organization_id");
--> statement-breakpoint
CREATE FUNCTION prevent_product_transfer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Product ownership is immutable';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER immutable_product_owner BEFORE UPDATE OF organization_id ON product_tenants
FOR EACH ROW WHEN (OLD.organization_id IS DISTINCT FROM NEW.organization_id)
EXECUTE FUNCTION prevent_product_transfer();

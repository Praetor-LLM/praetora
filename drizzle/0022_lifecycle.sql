ALTER TABLE "external_identities" ADD COLUMN "link_id" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "external_identities" ADD COLUMN "linked_by" uuid;--> statement-breakpoint
ALTER TABLE "external_identities" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_memberships" ADD COLUMN "granted_by" uuid;--> statement-breakpoint
ALTER TABLE "organization_memberships" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "status" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "created_by" uuid;--> statement-breakpoint
ALTER TABLE "product_tenants" ADD COLUMN "operator_suspended" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "external_identities" ADD CONSTRAINT "external_identities_link_id_unique" UNIQUE("link_id");--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organization_status" CHECK ("organizations"."status" in ('active','suspended'));
--> statement-breakpoint
UPDATE product_tenants SET operator_suspended=true WHERE status='suspended';
--> statement-breakpoint
CREATE FUNCTION invalidate_organization_products() RETURNS trigger AS $$
BEGIN
  UPDATE product_tenants SET updated_at=now() WHERE organization_id=NEW.id;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER organization_policy_changed AFTER UPDATE OF status ON organizations
FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION invalidate_organization_products();

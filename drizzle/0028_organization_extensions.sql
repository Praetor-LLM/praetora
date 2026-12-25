CREATE TABLE "organization_invitations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"admin_id" uuid NOT NULL,
	"role" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "invited_role" CHECK ("organization_invitations"."role" in ('admin','viewer'))
);
--> statement-breakpoint
ALTER TABLE "organization_memberships" DROP CONSTRAINT "organization_role";--> statement-breakpoint
ALTER TABLE "platform_admins" ALTER COLUMN "password_hash" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "provisioning_key" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "retrieval" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "monthly_budget_usd" integer;--> statement-breakpoint
ALTER TABLE "organization_invitations" ADD CONSTRAINT "organization_invitations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_invitations" ADD CONSTRAINT "organization_invitations_admin_id_platform_admins_id_fk" FOREIGN KEY ("admin_id") REFERENCES "public"."platform_admins"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "reserved_member" ON "organization_invitations" USING btree ("organization_id","admin_id");--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_provisioning_key_unique" UNIQUE("provisioning_key");--> statement-breakpoint
ALTER TABLE "organization_memberships" ADD CONSTRAINT "organization_role" CHECK ("organization_memberships"."role" in ('owner', 'admin', 'viewer'));
--> statement-breakpoint
ALTER TABLE platform_admins ADD CONSTRAINT external_member_only
 CHECK (password_hash IS NOT NULL OR (role='member' AND cardinality(permissions)=0));
--> statement-breakpoint
DROP TRIGGER advance_org_policy ON organizations;
--> statement-breakpoint
CREATE TRIGGER advance_org_policy BEFORE UPDATE OF status,entitled,platform_funding,allowed_models,daily_requests,retrieval,monthly_budget_usd ON organizations
FOR EACH ROW EXECUTE FUNCTION advance_organization_revision();
--> statement-breakpoint
CREATE TRIGGER invalidate_extended_policy AFTER UPDATE OF retrieval,monthly_budget_usd ON organizations
FOR EACH ROW EXECUTE FUNCTION invalidate_organization_products();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION validate_key_issuer() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE issuer_role text;
BEGIN
  SELECT role INTO issuer_role FROM platform_admins WHERE id=NEW.issuer_id AND status='active' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid key issuer'; END IF;
  IF issuer_role='member' THEN
    PERFORM 1 FROM organization_memberships m JOIN product_tenants p ON p.organization_id=m.organization_id
      JOIN organizations o ON o.id=m.organization_id
      WHERE m.admin_id=NEW.issuer_id AND m.role IN ('admin','owner') AND p.id=NEW.product_tenant_id AND o.status='active' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Inactive membership'; END IF;
  END IF;
  RETURN NEW;
END;
$$;

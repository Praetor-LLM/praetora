CREATE TABLE "organization_admissions" (
	"organization_id" text NOT NULL,
	"day" date NOT NULL,
	"requests" integer NOT NULL,
	CONSTRAINT "organization_admissions_organization_id_day_pk" PRIMARY KEY("organization_id","day")
);
--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "policy_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "entitled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "platform_funding" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "allowed_models" text[];--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "daily_requests" integer;--> statement-breakpoint
ALTER TABLE "organization_admissions" ADD CONSTRAINT "organization_admissions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- Preserve the existing standalone installation's billing defaults.
UPDATE organizations SET platform_funding=true WHERE id='default';
--> statement-breakpoint
CREATE FUNCTION advance_organization_revision() RETURNS trigger AS $$
BEGIN
  NEW.policy_revision := OLD.policy_revision + 1;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER advance_org_policy BEFORE UPDATE OF status,entitled,platform_funding,allowed_models,daily_requests ON organizations
FOR EACH ROW EXECUTE FUNCTION advance_organization_revision();
--> statement-breakpoint
CREATE TRIGGER invalidate_org_policy AFTER UPDATE OF entitled,platform_funding,allowed_models,daily_requests ON organizations
FOR EACH ROW EXECUTE FUNCTION invalidate_organization_products();
--> statement-breakpoint
-- Charge one logical admission before the first provider call. Never refund
-- ambiguous dispatches after a crash. Retries must still pass the live checks.
CREATE FUNCTION admit_dispatch(product text, api_key text, owner_id text, revision integer,
                               funded boolean, first_attempt boolean) RETURNS text AS $$
DECLARE
  policy organizations%ROWTYPE;
BEGIN
  SELECT o.* INTO policy FROM organizations o JOIN product_tenants p ON o.id=p.organization_id
    WHERE p.id=product AND p.status='active' AND NOT p.operator_suspended
      AND o.status='active' AND o.entitled FOR SHARE OF o,p;
  IF NOT FOUND THEN RETURN 'denied'; END IF;
  IF policy.id IS DISTINCT FROM owner_id OR policy.policy_revision IS DISTINCT FROM revision THEN RETURN 'stale'; END IF;
  IF funded AND NOT policy.platform_funding THEN RETURN 'denied'; END IF;
  IF api_key IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM platform_api_keys k WHERE k.product_tenant_id=product AND k.key_id=api_key
      AND k.status='active' AND (k.expires_at IS NULL OR k.expires_at>now())
  ) THEN RETURN 'denied'; END IF;
  IF first_attempt AND policy.daily_requests IS NOT NULL THEN
    IF policy.daily_requests<=0 THEN RETURN 'limit'; END IF;
    INSERT INTO organization_admissions(organization_id,day,requests)
    VALUES(owner_id,(now() AT TIME ZONE 'UTC')::date,1)
    ON CONFLICT(organization_id,day) DO UPDATE SET requests=organization_admissions.requests+1
      WHERE organization_admissions.requests<policy.daily_requests;
    IF NOT FOUND THEN RETURN 'limit'; END IF;
  END IF;
  RETURN 'allowed';
END;
$$ LANGUAGE plpgsql;

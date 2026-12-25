ALTER TABLE "admin_sessions" ADD COLUMN "method" text DEFAULT 'local' NOT NULL;--> statement-breakpoint
ALTER TABLE "admin_sessions" ADD COLUMN "link_id" uuid;--> statement-breakpoint
ALTER TABLE "admin_sessions" ADD COLUMN "auth_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_admins" ADD COLUMN "auth_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_api_keys" ADD COLUMN "issuer_id" uuid;--> statement-breakpoint
ALTER TABLE "platform_api_keys" ADD COLUMN "purpose" text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_api_keys" ADD COLUMN "responsible_owner" text;--> statement-breakpoint
ALTER TABLE "admin_sessions" ADD CONSTRAINT "session_method" CHECK (("admin_sessions"."method"='local' and "admin_sessions"."link_id" is null) or ("admin_sessions"."method"='external' and "admin_sessions"."link_id" is not null));--> statement-breakpoint
ALTER TABLE "platform_api_keys" ADD CONSTRAINT "key_purpose" CHECK ("platform_api_keys"."purpose" in ('legacy','service') or ("platform_api_keys"."purpose"='personal' and "platform_api_keys"."issuer_id" is not null and "platform_api_keys"."expires_at" is not null));
--> statement-breakpoint
-- Earlier sessions cannot prove their first factor. Require fresh sign-in on upgrade.
UPDATE admin_sessions SET revoked_at=now() WHERE revoked_at IS NULL;
--> statement-breakpoint
CREATE FUNCTION invalidate_admin_authority() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.auth_revision := OLD.auth_revision + 1;
  UPDATE admin_sessions SET revoked_at=now() WHERE admin_id=OLD.id AND revoked_at IS NULL;
  UPDATE platform_api_keys SET status='revoked', revoked_at=now()
    WHERE issuer_id=OLD.id AND purpose='personal' AND status='active';
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER changed_admin_authority BEFORE UPDATE OF role,permissions,status ON platform_admins
FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role OR OLD.permissions IS DISTINCT FROM NEW.permissions OR OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION invalidate_admin_authority();
--> statement-breakpoint
CREATE FUNCTION revoke_member_keys() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR NEW.role IS DISTINCT FROM OLD.role THEN
    UPDATE platform_api_keys k SET status='revoked', revoked_at=now()
      FROM product_tenants p WHERE k.product_tenant_id=p.id AND p.organization_id=OLD.organization_id
      AND k.issuer_id=OLD.admin_id AND k.purpose='personal' AND k.status='active';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER removed_member_authority AFTER DELETE OR UPDATE OF role ON organization_memberships
FOR EACH ROW EXECUTE FUNCTION revoke_member_keys();
--> statement-breakpoint
CREATE FUNCTION validate_key_issuer() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE issuer_role text;
BEGIN
  SELECT role INTO issuer_role FROM platform_admins WHERE id=NEW.issuer_id AND status='active' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid key issuer'; END IF;
  IF issuer_role='member' THEN
    PERFORM 1 FROM organization_memberships m JOIN product_tenants p ON p.organization_id=m.organization_id
      JOIN organizations o ON o.id=m.organization_id
      WHERE m.admin_id=NEW.issuer_id AND m.role='admin' AND p.id=NEW.product_tenant_id AND o.status='active' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Inactive membership'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER key_issuer_check BEFORE INSERT ON platform_api_keys FOR EACH ROW
WHEN (NEW.issuer_id IS NOT NULL) EXECUTE FUNCTION validate_key_issuer();

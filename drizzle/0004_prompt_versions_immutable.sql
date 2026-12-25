-- Prompt version content is immutable. Only status metadata may change; deleting a
-- version is only possible through its owning customer's deletion (cascade).
CREATE OR REPLACE FUNCTION prompt_versions_content_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW.name IS DISTINCT FROM OLD.name
    OR NEW.version IS DISTINCT FROM OLD.version
    OR NEW.capability IS DISTINCT FROM OLD.capability
    OR NEW.messages IS DISTINCT FROM OLD.messages
    OR NEW.variables IS DISTINCT FROM OLD.variables
    OR NEW.output_schema IS DISTINCT FROM OLD.output_schema
    OR NEW.content_hash IS DISTINCT FROM OLD.content_hash
    OR NEW.product_tenant_id IS DISTINCT FROM OLD.product_tenant_id
    OR NEW.customer_tenant_id IS DISTINCT FROM OLD.customer_tenant_id THEN
    RAISE EXCEPTION 'prompt version content is immutable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER prompt_versions_content_immutable
  BEFORE UPDATE ON prompt_versions
  FOR EACH ROW EXECUTE FUNCTION prompt_versions_content_immutable();

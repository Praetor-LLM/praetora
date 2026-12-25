-- ADR 0020: the administrator audit trail is append-only. The only permitted update is the
-- foreign key's ON DELETE SET NULL of the actor; deletes remain possible for retention purges.
CREATE OR REPLACE FUNCTION admin_audit_events_append_only() RETURNS trigger AS $$
BEGIN
  IF NEW.actor_admin_id IS NOT NULL
    OR NEW.id IS DISTINCT FROM OLD.id
    OR NEW.occurred_at IS DISTINCT FROM OLD.occurred_at
    OR NEW.actor_username IS DISTINCT FROM OLD.actor_username
    OR NEW.action IS DISTINCT FROM OLD.action
    OR NEW.target_type IS DISTINCT FROM OLD.target_type
    OR NEW.target_id IS DISTINCT FROM OLD.target_id
    OR NEW.outcome IS DISTINCT FROM OLD.outcome
    OR NEW.ip_address IS DISTINCT FROM OLD.ip_address
    OR NEW.correlation_id IS DISTINCT FROM OLD.correlation_id
    OR NEW.metadata IS DISTINCT FROM OLD.metadata THEN
    RAISE EXCEPTION 'admin audit events are append-only' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER admin_audit_events_append_only
  BEFORE UPDATE ON admin_audit_events
  FOR EACH ROW EXECUTE FUNCTION admin_audit_events_append_only();

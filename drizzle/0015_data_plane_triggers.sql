-- ADR 0023: the data plane reads compiled policy snapshots and appends to the usage ledger.

-- 1. Change feed for policy snapshots. Every write to a table that feeds a product's snapshots
--    marks the product dirty, marks its current snapshots stale (readers fail closed until the
--    compiler rewrites them) and notifies the compiler. TG_ARGV[0] names the product column.
CREATE OR REPLACE FUNCTION policy_snapshot_mark_dirty() RETURNS trigger AS $$
DECLARE
  products text[] := ARRAY[]::text[];
  product text;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    products := array_append(products, to_jsonb(OLD) ->> TG_ARGV[0]);
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    products := array_append(products, to_jsonb(NEW) ->> TG_ARGV[0]);
  END IF;
  FOR product IN SELECT DISTINCT p FROM unnest(products) AS p WHERE p IS NOT NULL LOOP
    INSERT INTO policy_snapshot_dirty (product_tenant_id, marked_at)
      VALUES (product, clock_timestamp())
      ON CONFLICT (product_tenant_id) DO UPDATE SET marked_at = EXCLUDED.marked_at;
    UPDATE policy_snapshots SET stale = true WHERE product_tenant_id = product AND NOT stale;
    PERFORM pg_notify('praetor_config_changed', product);
  END LOOP;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER product_tenants_snapshot_dirty AFTER INSERT OR UPDATE OR DELETE ON product_tenants
  FOR EACH ROW EXECUTE FUNCTION policy_snapshot_mark_dirty('id');
--> statement-breakpoint
CREATE TRIGGER customer_tenants_snapshot_dirty AFTER INSERT OR UPDATE OR DELETE ON customer_tenants
  FOR EACH ROW EXECUTE FUNCTION policy_snapshot_mark_dirty('product_tenant_id');
--> statement-breakpoint
CREATE TRIGGER platform_api_keys_snapshot_dirty AFTER INSERT OR UPDATE OR DELETE ON platform_api_keys
  FOR EACH ROW EXECUTE FUNCTION policy_snapshot_mark_dirty('product_tenant_id');
--> statement-breakpoint
CREATE TRIGGER model_policies_snapshot_dirty AFTER INSERT OR UPDATE OR DELETE ON model_policies
  FOR EACH ROW EXECUTE FUNCTION policy_snapshot_mark_dirty('product_tenant_id');
--> statement-breakpoint
CREATE TRIGGER ai_credentials_snapshot_dirty AFTER INSERT OR UPDATE OR DELETE ON ai_credentials
  FOR EACH ROW EXECUTE FUNCTION policy_snapshot_mark_dirty('product_tenant_id');
--> statement-breakpoint
CREATE TRIGGER usage_quotas_snapshot_dirty AFTER INSERT OR UPDATE OR DELETE ON usage_quotas
  FOR EACH ROW EXECUTE FUNCTION policy_snapshot_mark_dirty('product_tenant_id');
--> statement-breakpoint
CREATE TRIGGER billing_policies_snapshot_dirty AFTER INSERT OR UPDATE OR DELETE ON billing_policies
  FOR EACH ROW EXECUTE FUNCTION policy_snapshot_mark_dirty('product_tenant_id');
--> statement-breakpoint
CREATE TRIGGER prompt_versions_snapshot_dirty AFTER INSERT OR UPDATE OR DELETE ON prompt_versions
  FOR EACH ROW EXECUTE FUNCTION policy_snapshot_mark_dirty('product_tenant_id');
--> statement-breakpoint
-- Every existing product needs its first snapshots.
INSERT INTO policy_snapshot_dirty (product_tenant_id, marked_at)
  SELECT id, clock_timestamp() FROM product_tenants
  ON CONFLICT (product_tenant_id) DO NOTHING;
--> statement-breakpoint

-- 2. The usage ledger is append-only. Rows are inserted once, final; updates are rejected.
--    Deletes stay possible for retention purges.
CREATE OR REPLACE FUNCTION usage_ledger_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER ai_requests_append_only BEFORE UPDATE ON ai_requests
  FOR EACH ROW EXECUTE FUNCTION usage_ledger_append_only();
--> statement-breakpoint
CREATE TRIGGER ai_attempts_append_only BEFORE UPDATE ON ai_attempts
  FOR EACH ROW EXECUTE FUNCTION usage_ledger_append_only();
--> statement-breakpoint
ALTER TABLE ai_requests ADD CONSTRAINT ai_requests_final_status_check
  CHECK (record_version = 0 OR status IN ('succeeded', 'failed'));
--> statement-breakpoint
CREATE INDEX ai_requests_rejected_credential_idx ON ai_requests (completed_at)
  WHERE rejected_credential_id IS NOT NULL;
--> statement-breakpoint

-- 3. Carry existing state into the new tables: idempotency keys already used, and consumption in
--    the current day and month windows.
INSERT INTO ai_idempotency_keys
  (product_tenant_id, customer_key, resource_key, idempotency_key, request_id, request_hash, claimed_at)
  SELECT product_tenant_id, coalesce(customer_tenant_id, ''),
         coalesce(resource_type || '/' || resource_id, ''), idempotency_key, id, request_hash, started_at
  FROM ai_requests WHERE idempotency_key IS NOT NULL
  ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO usage_counters (product_tenant_id, customer_key, "window", window_start, requests, tokens)
  SELECT r.product_tenant_id, k.customer_key, w.name, w.start, count(*),
         coalesce(sum((SELECT sum(coalesce(a.total_tokens, coalesce(a.input_tokens, 0) + coalesce(a.output_tokens, 0)))
                        FROM ai_attempts a WHERE a.request_id = r.id)), 0)
  FROM ai_requests r
  CROSS JOIN LATERAL (VALUES ('day', date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
                             ('month', date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')) AS w(name, start)
  CROSS JOIN LATERAL (VALUES ('', true), (coalesce(r.customer_tenant_id, ''), false)) AS k(customer_key, total)
  WHERE r.started_at >= w.start AND (k.total OR r.customer_tenant_id IS NOT NULL)
  GROUP BY r.product_tenant_id, k.customer_key, w.name, w.start
  ON CONFLICT DO NOTHING;

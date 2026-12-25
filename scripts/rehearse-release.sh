#!/usr/bin/env bash
# Always run against a disposable, network-isolated database. No application .env is read.
set -euo pipefail
cd "$(dirname "$0")/.."
db=$(docker run --rm -d --network none -e POSTGRES_DB=praetor -e POSTGRES_HOST_AUTH_METHOD=trust pgvector/pgvector:pg16)
trap 'docker stop -t 2 "$db" >/dev/null' EXIT
run() { docker exec -i "$db" "$@"; }
sql() { run psql -X -qAt -v ON_ERROR_STOP=1 -U "$1" -d "${2:-praetor}"; }
for _ in {1..60}; do
  if run pg_isready -h 127.0.0.1 -U postgres -d praetor >/dev/null; then break; fi
  sleep 1
done
sql postgres < docker/postgres/init-roles.sql
for file in drizzle/00[01][0-9]_*.sql; do sql praetor_owner < "$file"; done
sql praetor_app <<'SQL'
INSERT INTO product_tenants(id,status) VALUES ('old','suspended');
INSERT INTO platform_api_keys(key_id,product_tenant_id,name,secret_hash,scopes)
VALUES(repeat('a',24),'old','fixture',repeat('0',64),ARRAY['ai:invoke']);
SQL
run pg_dump -Fc -U postgres -f /tmp/before.dump praetor
for file in drizzle/*.sql; do
  if (( 10#${file:8:4} >= 20 )); then sql praetor_owner < "$file"; fi
done
sql praetor_app <<'SQL'
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM product_tenants p JOIN platform_api_keys k ON p.id=k.product_tenant_id
 WHERE p.id='old' AND p.organization_id='default' AND p.operator_suspended AND k.purpose='legacy')
 THEN RAISE EXCEPTION 'upgrade lost legacy state'; END IF;
END $$;
INSERT INTO organizations(id,daily_requests) VALUES ('team',1),('other',null);
INSERT INTO product_tenants(id,organization_id,alias) VALUES ('one','team','same'),('two','team','two'),('three','other','same');
SQL
sql praetor_owner <<<"create table release_race(decision text)"
run sh -c 'cat >/tmp/race.sql' <<'SQL'
INSERT INTO release_race SELECT admit_dispatch(CASE WHEN :client_id%2=0 THEN 'one' ELSE 'two' END,NULL,'team',1,false,true);
SQL
run pgbench -U praetor_app -n -c 12 -t 1 -f /tmp/race.sql praetor
sql praetor_app <<'SQL'
DO $$ BEGIN
 IF (SELECT count(*) FROM release_race WHERE decision='allowed') <> 1
 OR (SELECT count(*) FROM release_race WHERE decision='limit') <> 11
 OR (SELECT requests FROM organization_admissions WHERE organization_id='team') IS DISTINCT FROM 1
 OR admit_dispatch('one',NULL,'team',1,false,true)<>'limit'
 OR admit_dispatch('three',NULL,'team',1,false,true)='allowed'
 OR admit_dispatch('three',NULL,'other',1,true,true)='allowed'
 OR admit_dispatch('three',NULL,'other',1,false,true)<>'allowed'
 THEN RAISE EXCEPTION 'admission invariant failed'; END IF;
END $$;
UPDATE organizations SET daily_requests=100000 WHERE id='team';
UPDATE product_tenants SET operator_suspended=true WHERE id='two';
DO $$ BEGIN
 IF admit_dispatch('one',NULL,'team',1,false,false)<>'stale'
 OR admit_dispatch('two',NULL,'team',2,false,false)<>'denied'
 OR admit_dispatch('one',NULL,'team',2,false,false)<>'allowed'
 THEN RAISE EXCEPTION 'revision or hold invariant failed'; END IF;
END $$;
SQL
run sh -c 'cat >/tmp/admission.sql' <<'SQL'
SELECT admit_dispatch('one',NULL,'team',2,false,true);
SQL
run pgbench -U praetor_app -n -c 4 -t 500 -l --log-prefix=/tmp/timing -f /tmp/admission.sql praetor
run sh -c 'cat /tmp/timing.*' | awk '{print $3}' | sort -n | awk 'NR==1000{print "p50", $1,"us"} NR==1980{print "p99",$1,"us"} END{if(NR!=2000)exit 1}'
test "$(sql praetor_app <<<"select requests from organization_admissions where organization_id='team'")" = 2001
run createdb -U postgres restored
run pg_restore --exit-on-error -U postgres -d restored /tmp/before.dump
test "$(sql postgres restored <<<"select count(*) from product_tenants join platform_api_keys on id=product_tenant_id where id='old' and product_tenants.status='suspended' and to_regclass('organizations') is null")" = 1
echo 'Upgrade, concurrent admission, isolation and restore passed.'

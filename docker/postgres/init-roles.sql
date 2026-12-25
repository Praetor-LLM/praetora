-- Local development only: creates the two least-privilege roles described in
-- docs/persistence.md. Production roles are created by the operator with real secrets.
--   praetor_owner: owns the schema and runs migrations (DDL).
--   praetor_app:   runtime role; read/write data only, no DDL, no ownership.
CREATE ROLE praetor_owner LOGIN PASSWORD 'local-dev-only';
CREATE ROLE praetor_app LOGIN PASSWORD 'local-dev-only';

ALTER DATABASE praetor OWNER TO praetor_owner;
\connect praetor
ALTER SCHEMA public OWNER TO praetor_owner;
-- pgvector needs superuser to install; migrations then see it as present.
CREATE EXTENSION IF NOT EXISTS vector;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO praetor_app;

-- Tables and sequences created later by the owner (migrations) become usable by the app role.
ALTER DEFAULT PRIVILEGES FOR ROLE praetor_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO praetor_app;
ALTER DEFAULT PRIVILEGES FOR ROLE praetor_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO praetor_app;

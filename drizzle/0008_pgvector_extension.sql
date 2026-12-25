-- pgvector for chunk embeddings (ADR 0008/0013). On managed PostgreSQL the extension
-- must be allow-listed; docker-compose and the operator create it as superuser beforehand, so
-- this is a no-op there.
CREATE EXTENSION IF NOT EXISTS vector;

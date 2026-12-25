import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { type Database, type DatabaseConnection, LocalNotifications } from '../../src/database/index.js';
import { MIGRATIONS_FOLDER } from '../../src/database/migrate.js';

export interface TestDatabase extends DatabaseConnection {
  readonly client: PGlite;
}

// One fully migrated template per test worker; each test gets a cheap clone of it.
let template: Promise<PGlite> | undefined;

async function migratedTemplate(): Promise<PGlite> {
  // pgvector is loaded like the production image's extension.
  const client = new PGlite({ extensions: { vector } });
  await migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS_FOLDER });
  return client;
}

// In-process PostgreSQL (PGlite) with the real migrations applied. Deterministic, isolated per
// call (a clone of the migrated template), and needs no Docker, so the tenant-isolation tests
// run in every `pnpm check`.
export async function createTestDatabase(): Promise<TestDatabase> {
  template ??= migratedTemplate();
  const client = (await (await template).clone()) as PGlite;
  const db = drizzle({ client });
  let closing: Promise<void> | undefined;
  const local = new LocalNotifications();
  const unlisten = new Map<string, Promise<() => Promise<void>>>();
  return {
    client,
    db: db as unknown as Database,
    ping: async () => {
      await client.query('select 1');
    },
    // Idempotent: tests may close the database before the app shuts down.
    // PGlite delivers NOTIFY (including from triggers) after the statement's transaction commits.
    async listen(channel, handler) {
      const entry = local.add(channel, handler);
      if (entry.first)
        unlisten.set(
          channel,
          client.listen(channel, (payload) => local.deliver(channel, payload)),
        );
      await unlisten.get(channel);
      return () => {
        if (!entry.remove()) return;
        const stop = unlisten.get(channel);
        unlisten.delete(channel);
        void stop?.then((fn) => (closing === undefined ? fn() : undefined)).catch(() => undefined);
      };
    },
    async notify(channel, payload) {
      local.deliver(channel, payload);
      await client.query('select pg_notify($1, $2)', [channel, payload]);
    },
    close: () => (closing ??= client.close()),
  };
}

// Every row of every application table, for "no secret anywhere" assertions.
export async function dumpAllRows(database: TestDatabase): Promise<string> {
  const tables = await database.client.query<{ tablename: string }>(
    "select tablename from pg_tables where schemaname = 'public' order by tablename",
  );
  const dump: Record<string, unknown[]> = {};
  for (const { tablename } of tables.rows) {
    dump[tablename] = (await database.client.query(`select * from "${tablename}"`)).rows;
  }
  return JSON.stringify(dump);
}

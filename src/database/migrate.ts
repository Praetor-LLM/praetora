import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

// ./drizzle at the repository root (src/database → ../../drizzle; dist/database → ../../drizzle).
export const MIGRATIONS_FOLDER = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'drizzle');

// Applies pending migrations in order inside a transaction, recording them in
// drizzle.__drizzle_migrations. Already-applied migrations are skipped, so re-running is safe.
// Run with the owner role (MIGRATION_DATABASE_URL), never the runtime role.
export async function runMigrations(connectionString: string): Promise<number> {
  const pool = new pg.Pool({ connectionString, max: 1, application_name: 'praetor-migrate' });
  try {
    await migrate(drizzle({ client: pool }), { migrationsFolder: MIGRATIONS_FOLDER });
    return readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER }).length;
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (url === undefined || !/^postgres(ql)?:\/\/\S+$/.test(url)) {
    process.stderr.write('MIGRATION_DATABASE_URL is required (postgres:// URL of the owner role).\n');
    process.exit(1);
  }
  const count = await runMigrations(url);
  process.stdout.write(`Migrations up to date (${count} known).\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err: unknown) => {
    // Driver errors do not include passwords; the URL itself is never printed.
    process.stderr.write(`Migration failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

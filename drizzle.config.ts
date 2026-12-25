import { defineConfig } from 'drizzle-kit';

// Schema lives next to its owning module (*.schema.ts). `pnpm db:generate` writes reviewed SQL
// migrations to ./drizzle; they are applied by `pnpm db:migrate` (src/database/migrate.ts).
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/**/*.schema.ts',
  out: './drizzle',
  strict: true,
  verbose: true,
});

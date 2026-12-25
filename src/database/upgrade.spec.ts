import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { expect, it } from 'vitest';
import { MIGRATIONS_FOLDER } from './migrate.js';

it('preserves product data across schema changes and restores the isolated 0019 fixture', async () => {
  const client = new PGlite({ extensions: { vector } });
  const migrations = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER });
  const legacy =
    'select p.id,p.status,k.name from product_tenants p join platform_api_keys k on p.id=k.product_tenant_id';
  try {
    for (const file of migrations.slice(0, 20)) await client.exec(file.sql.join('\n'));
    await client.exec(`
 insert into product_tenants(id,status) values ('existing','suspended');
 insert into platform_api_keys(key_id,product_tenant_id,name,secret_hash,scopes)
 values(repeat('a',24),'existing','fixture',repeat('0',64),array['ai:invoke']);`);
    const expected = (await client.query(legacy)).rows;
    const backup = await client.dumpDataDir();
    for (const file of migrations.slice(20)) await client.exec(file.sql.join('\n'));
    expect((await client.query(legacy)).rows).toEqual(expected);
    expect(
      (
        await client.query(
          'select organization_id,operator_suspended,purpose from product_tenants join platform_api_keys on product_tenants.id=product_tenant_id',
        )
      ).rows,
    ).toEqual([{ organization_id: 'default', operator_suspended: true, purpose: 'legacy' }]);
    await client.exec("insert into organizations(id) values ('research')");
    const restored = new PGlite({ loadDataDir: backup, extensions: { vector } });
    try {
      expect((await restored.query(legacy)).rows).toEqual(expected);
      expect((await restored.query("select to_regclass('organizations') as orgs")).rows).toEqual([{ orgs: null }]);
    } finally {
      await restored.close();
    }
  } finally {
    await client.close();
  }
}, 30000);

import { expect, it } from 'vitest';
import { createTestDatabase } from './support/database.js';

it('defaults legacy inserts, requires a known organization and rejects product transfers', async () => {
  const db = await createTestDatabase();
  try {
    const result = await db.client.query("insert into product_tenants(id) values ('legacy') returning organization_id");
    expect(result.rows).toEqual([{ organization_id: 'default' }]);
    await expect(
      db.client.query("insert into product_tenants(id,organization_id) values ('bad','unknown')"),
    ).rejects.toThrow(/foreign key/);
    await db.client.query("insert into organizations(id) values ('second')");
    await expect(
      db.client.query("update product_tenants set organization_id='second' where id='legacy'"),
    ).rejects.toThrow(/immutable/);
  } finally {
    await db.close();
  }
}, 30000);

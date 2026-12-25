import { expect, it } from 'vitest';
import { MembershipRepository } from '../src/admin-auth/membership.repository.js';
import { createTestDatabase } from './support/database.js';

it('keeps memberships independent and resolves linked subjects only within their issuer', async () => {
  const db = await createTestDatabase();
  try {
    const repo = new MembershipRepository(db.db);
    await db.client.exec(`
      insert into organizations(id) values ('second');
      insert into platform_admins(username,display_name,password_hash,role,permissions)
        values ('alice','Alice','scrypt$fixture','member','{}');
      insert into external_identities(issuer,subject,admin_id) select 'issuer','subject',id from platform_admins;
      insert into organization_memberships(admin_id,organization_id,role) select id,'second','viewer' from platform_admins;
      insert into organization_memberships(admin_id,organization_id,role) select id,'default','admin' from platform_admins;`);
    const id = await repo.linkedAccount({ issuer: 'issuer', subject: 'subject' });
    expect(id).toBeDefined();
    expect(await repo.linkedAccount({ issuer: 'other', subject: 'subject' })).toBeUndefined();
    expect(await repo.role(id!, 'default')).toBe('admin');
    expect(await repo.role(id!, 'second')).toBe('viewer');
    expect(await repo.role(id!, 'missing')).toBeUndefined();
    await expect(db.client.exec('insert into external_identities select * from external_identities')).rejects.toThrow(
      /duplicate/,
    );
  } finally {
    await db.close();
  }
}, 30000);

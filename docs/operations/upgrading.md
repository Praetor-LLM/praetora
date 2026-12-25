# Upgrade and back up

Database migrations only go forward. There is no command to undo one, so a backup is the only way
back to an earlier version. Take one before every upgrade.

## Back up

Back up everything below at the same time:

| What                                         | Why                                                                    |
| -------------------------------------------- | ---------------------------------------------------------------------- |
| The `praetor` database                       | Tenants, key hashes, policies, prompts, usage, audit, jobs and vectors |
| The LiteLLM database, if you use LiteLLM     | Customers' provider keys, encrypted                                    |
| `LITELLM_SALT_KEY`, in your secret store     | Without it, the stored provider keys cannot be decrypted               |
| `ADMIN_ENCRYPTION_KEY`, in your secret store | Without it, console users must enrol their authenticators again        |

Use your host's snapshots, or `pg_dump` with the owner role:

```bash
pg_dump --format=custom --file=praetor.dump "$MIGRATION_DATABASE_URL"
```

Backups contain customer content (retrieval chunks). Protect them like the live database.

## Upgrade

1. Read the [changelog](../../CHANGELOG.md) for every version between yours and the new one.
2. Try the upgrade on a copy of your database first.
3. Back up, as above.
4. Pull the new image (or build the new version) and run its migrations with the owner role, before the new version serves
   traffic:

   ```bash
   node dist/database/migrate.js
   ```

   Migrations already applied are skipped, so running the command again is safe.

5. Start the API, the worker and, if you run them, the separate data plane and the redactor. Use the
   same version for all of them.
6. Check `GET /health/ready`, sign in to the console and make one AI request.

Do not upgrade LiteLLM on its own. Each release names the version it is tested with, and others are
unsupported (see [gateway setup](gateway-and-byok.md)).

## If an upgrade fails

- **The migration failed:** pending migrations run in one transaction, so the database is unchanged.
  Keep running the old version while you investigate.
- **The migration succeeded but the new version does not work:** stop all services, restore the
  backup into a new database, point `DATABASE_URL` and `MIGRATION_DATABASE_URL` at it, and start the
  old version. Anything written since the backup is lost.
- After any restore, run `node dist/cli/admin.js credentials:reconcile`.

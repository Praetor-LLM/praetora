# Operator CLI

The `admin` CLI runs on the server, with direct database access. Use it for first-time setup,
break-glass recovery and automation. Everything except bootstrap and break-glass is also
available in the web console and the admin API.

```bash
node dist/cli/admin.js <command> [options]   # in production (after pnpm build)
pnpm admin <command> [options]               # locally; reads .env
node dist/cli/admin.js help
```

The CLI uses the runtime `DATABASE_URL` and writes an audit event for every change.

## Users

| Command                                                       | Description                                                                                           |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `platform-admin:bootstrap <username> [--name <display name>]` | Create the first user (owner). Works only while no user exists. Prints a one-time password once       |
| `platform-admin:reset <username>`                             | Break-glass: new one-time password, two-step verification removed, account unlocked, sessions revoked |

## Products and customers

`product:create` uses the built-in `default` organization. For another
organization, use the [admin API with an explicit selection](../organizations.md#product-identifiers).
Use the returned product ID for subsequent commands.

| Command                                                            | Description                                        |
| ------------------------------------------------------------------ | -------------------------------------------------- |
| `product:create <productId>`                                       | Register a product                                 |
| `product:status <productId> <active\|suspended>`                   | Suspend or reactivate a product                    |
| `customer:create <productId> <customerId> [--parent <customerId>]` | Add a customer, optionally under a parent customer |
| `customer:status <productId> <customerId> <active\|suspended>`     | Suspend or reactivate a customer                   |
| `customer:list <productId>`                                        | List a product's customers                         |

IDs use letters, digits, `.`, `_`, `:` and `-`.

## Access grants

```bash
grant:create <productId> --grantee <customerId|product> --target <customerId|*|product> \
             --actions <a,b> [--include-resources]
```

Example: let product-level callers read usage for every customer.

```bash
node dist/cli/admin.js grant:create acme-app --grantee product --target '*' --actions usage:read
```

## API keys

| Command                                                                                                                | Description                             |
| ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `key:issue <productId> --name <name> --scopes <a,b> [--customers <a,b>] [--resource-types <a,b>] [--expires-days <n>]` | Issue a key. The secret is printed once |
| `key:list <productId>`                                                                                                 | List keys (never secrets)               |
| `key:revoke <productId> <keyId>`                                                                                       | Revoke a key immediately                |

`--scopes` takes [API scopes](scopes-and-permissions.md#api-scopes). `--customers` and
`--resource-types` limit what the key may act for.

## Operations

| Command                 | Description                                                                               |
| ----------------------- | ----------------------------------------------------------------------------------------- |
| `credentials:reconcile` | Finish or clean up provider credentials stuck in provisioning or deletion. Safe to repeat |

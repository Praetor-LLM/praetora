# Organization access

The [local walkthrough](local-walkthrough.md) works with one installation and the
built-in `default` organization. No organization selection or external identity
service is needed. Use additional organizations when different teams should
administer separate groups of products.

## Which ID goes where?

| ID           | Meaning                               | Example    |
| ------------ | ------------------------------------- | ---------- |
| Organization | Administrative owner of products      | `default`  |
| Product      | Application identified by its API key | `acme-app` |
| Customer     | Tenant within that application        | `globex`   |

Each product has one immutable organization. Customers are scoped to a product.
Membership grants administrative rights over that organization's products.
A product key authenticates the application and is never an administrator login.

## Delegate product administration

1. Sign in as the installation owner. In **Users**, create a user with role
   **member**. Have them change their temporary password and enroll an authenticator.
2. Use the [organization operations](admin.md#organization-operations) with an
   administrator session. The installation operator needs both `admins:manage`
   and `tenants:manage`. Changes require a fresh second factor and a CSRF token.
3. Create an organization if needed. Grant the member the `viewer` or `admin`
   role for that organization. The example bodies below are separate requests
   to `POST /v1/admin/organizations`. Substitute the user's UUID from the admin API.
4. As the member, call `GET /v1/admin/auth/memberships` after MFA. Use the returned
   organization ID in `x-praetor-organization` on `/v1/admin/products` requests.
   Verify the list contains only the team's products.

```json
{ "action": "create", "organizationId": "research" }
```

```json
{ "action": "membership", "organizationId": "research", "adminId": "<member UUID>", "role": "viewer" }
```

Admin requests use the session cookie and `x-praetor-admin: 1`. Include
`x-csrf-token` on writes. The built-in console opens product consoles through
**Home**. Organization lifecycle commands and explicit organization selection
for administration are available through the API.

## Product identifiers

The CLI and installation-level product creation use the supplied product ID
under `default`. With an organization selected, `POST /v1/admin/products` treats
the submitted `id` as a case-insensitive alias. Save the returned `id` for URLs,
keys and jobs. Two organizations may use the same alias. A duplicate in the
same organization returns 409.

Omitting the selector uses only installation permissions. An invalid selection
returns 403. Access to another organization's product through the selected
administration routes returns 404. Product API keys always determine their own
product, regardless of headers.

## Access and limits

Use `GET /v1/admin/organizations` to read current settings. To replace a policy,
send its current `policyRevision` as `expectedRevision` and supply every policy
field. Reload the inventory after a 409. The example allows up to 500 new
inference requests per UTC day across all products of the organization.

```json
{
  "action": "policy",
  "organizationId": "research",
  "expectedRevision": 1,
  "entitled": true,
  "platformFunding": false,
  "allowedModels": null,
  "dailyRequests": 500
}
```

- `entitled: false` disables selected administration and product access.
  Organization suspension and installation product holds also block new work.
  Delegated administrators cannot lift installation holds.
- `allowedModels: null` inherits the catalog. An empty array denies all models.
  Products and customers may narrow the list further.
- `dailyRequests: null` removes the organization cap. Zero blocks new inference.
  Retries recheck policy without counting as new requests.
- `platformFunding` controls whether an installation console manager may
  assign usage to the platform in [billing policy](guides/usage-quotas-billing.md).

See [offboarding](admin.md#offboarding) for personal keys, service integrations
and independent product grants.

## Optional integrations

The default entry point uses local sign-in and MFA. Applications embedding the API
can import `AppModule` from `src/host-v1.ts` and supply an optional third
argument to `AppModule.forRoot(config, telemetry, extensions)`.

| Option                           | Behavior                                                                                                                                                   |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authentication`                 | `local`, `hybrid` or `external-only`. The latter two require an identity provider. Installation operators retain local MFA.                                |
| `identity.verify(token, signal)` | Validate issuer, audience, expiration and replay. Return a verified issuer and subject linked to an enrolled member. The login endpoint then requires MFA. |
| `entitlements.allows`            | Can deny an otherwise authorized organization administration permission. Runtime policy is stored separately in PostgreSQL.                                |
| `entitlements.productLimit`      | Optional maximum product count checked inside the creation transaction.                                                                                    |
| `timeoutMs`                      | Provider deadline in milliseconds, from 1 through 10000. Defaults to 2000.                                                                                 |

For a custom console, use `App` and `organizationConsole` from
`console/src/host-v1.ts`. Select a membership after MFA, mount the app with
the scoped client and key it by organization. Unmount and dispose the old client
before switching. The server validates each request independently.

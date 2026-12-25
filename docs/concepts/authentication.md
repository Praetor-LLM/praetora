# Authentication

Praetor LLM has four kinds of credential. Each one has a single purpose, and they are never
interchangeable.

| Credential               | Who holds it                      | Used for                                   | Stored by the platform                      |
| ------------------------ | --------------------------------- | ------------------------------------------ | ------------------------------------------- |
| **Platform API key**     | A product's backend               | Calling `/v1` tenant routes                | Key ID and a hash of the secret             |
| **Console user session** | A person signed in to the console | The platform pages and product consoles    | A hash of the session token                 |
| **Provider key (BYOK)**  | The gateway (Portkey or LiteLLM)  | Calling OpenAI, Anthropic, Google, Mistral | A reference and up to the last 4 characters |
| **Gateway keys**         | The platform's secret store       | The platform calling Portkey or LiteLLM    | Never in the database                       |

## Platform API keys

Products authenticate with a bearer token:

```http
Authorization: Bearer prt_<environment>_<keyId>_<secret>
```

- **Environment-bound.** The environment segment must match the deployment's
  `PLATFORM_ENVIRONMENT`, so a development key never works in production.
- **Scoped.** Each key carries a list of [scopes](../reference/scopes-and-permissions.md), such as
  `ai:invoke` or `credentials:manage`. There are no wildcards.
- **Optionally limited** to some customers (`allowedCustomerTenantIds`) and some resource types
  (`allowedResourceTypes`). A limited key must always name an allowed customer.
- **Expiring.** Keys can expire (90 days by default from the admin API) and can be revoked at any
  time. Revocation also stops jobs the key had queued.
- **Shown once.** The secret is displayed when the key is issued and can't be retrieved again.

> [!WARNING]
> API keys are server-to-server credentials. Never ship one in a browser, mobile app or desktop
> client, and never use one to sign in to the console. The console doesn't accept them.

Every route requires a key unless it is a health probe. The checks run in this order, and no
tenant data is read before the first one passes:

1. Authenticate the key → `401 unauthenticated`
2. Parse the tenant headers → `400 validation_failed`
3. Validate the tenant claims → `403 tenant_context_denied`
4. Check the route's scope → `403 insufficient_scope`

## Console users

People use the web console with a **user account**. Only the owner (created from the server with
the CLI) and users invited by someone allowed to manage users can sign in.

- **Password plus two-step verification.** Every account must set up an authenticator app
  (TOTP). It works offline with any authenticator app and needs no email or SMS provider. Ten
  single-use recovery codes are issued.
- **Sessions** live in an HttpOnly, `SameSite=Strict` cookie that page scripts can't read. They
  expire after 30 minutes idle and 12 hours in total (both configurable).
- **Protection against cross-site requests:** every console request carries a client header,
  and every change carries an anti-CSRF token.
- **Sign-in throttling:** attempts are limited per IP address, and an account locks after
  repeated failures.
- **Step-up:** sensitive actions, such as issuing API keys or changing a user's access, ask for a
  fresh authenticator code.

### Users in product consoles

A signed-in user can open a product console through an installation role,
[organization membership](../organizations.md) or a direct product grant. Those requests carry the user's session and the product's ID, never
an API key. The platform:

- resolves the user's access in that product (and validates any customer they switch to);
- records their actions in the product's audit log as `user:<username>`.

A request that carries an `Authorization` header is always treated as an API-key request, so a
key and a session can never combine. See [Web console and users](../guides/console-and-users.md).

## Provider keys (BYOK)

Customers' provider keys are submitted once through `POST /v1/credentials`, sent straight to the
gateway, and dropped. The platform database keeps only an opaque reference, the provider, the
status and up to the last four characters (two with LiteLLM). See [Bring your own key](../guides/byok-credentials.md).

## Actor attribution

Products can pass `x-actor-id` (for example their own user ID) to attribute requests in the
ledger and audit log. It is recorded, never used for authorization. In product consoles the
platform sets the actor itself.

## Learn more

- [Scopes, permissions and roles](../reference/scopes-and-permissions.md)
- [Administration internals](../admin.md)
- ADRs [0003](../adr/0003-tenant-context-and-platform-authentication.md),
  [0020](../adr/0020-platform-administrator-identity-and-admin-api.md) and
  [0021](../adr/0021-console-users-and-product-consoles.md)

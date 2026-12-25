# Web console and users

The web console is where people run the platform and work inside each product. It has two areas:

- **Platform pages:** Home, Products, Users, Audit trail, Health & operations, Runbooks, Docs
  and My security.
- **Product consoles:** one per product (`/p/<product>/…`), with every product feature: AI
  Playground, Prompts, Knowledge, Jobs, Models & policy, Credentials, Usage, Quotas, Billing
  policy, Audit log and My access.

Only **users** sign in: the owner created with the CLI, and the users invited from the **Users**
page. API keys can't be used to sign in.

## Run the console

Follow [Installation](../getting-started/installation.md) to start the API and worker.
The container image serves the console at the API's address, for example http://localhost:3000.
When you work from source, run `pnpm console:dev` in a separate terminal and open the URL Vite prints
(normally http://localhost:5173).

## First sign-in

1. If you have not already created the first user, run `pnpm admin platform-admin:bootstrap alice` in a separate terminal.
2. Sign in with the one-time password it prints.
3. Choose a password (12 to 128 characters).
4. Scan the QR code with an authenticator app and enter a code.
5. Save the 10 recovery codes somewhere safe.

Nothing else is reachable until all steps are done. Every user goes through the same steps.

### Invalid verification code during setup

Keep one setup tab open. Opening or reloading the setup page generates a new
key and invalidates the previous QR code. If you shared the QR code or manual
key, select **Cancel and sign out**, then sign in with your new password.
Remove the unfinished entry from your authenticator and scan the new QR code.
Keep the setup key, codes and recovery codes private.

Enable automatic time on the authenticator device and API host. Enter a fresh
six-digit code from the new entry. If it fails, stop before triggering a
lockout. The default lockout lasts 15 minutes after five failed attempts.

## Roles

| Role         | Platform pages                                                                                 | Product consoles                            |
| ------------ | ---------------------------------------------------------------------------------------------- | ------------------------------------------- |
| **owner**    | Everything, including managing users                                                           | Every product, full access                  |
| **admin**    | Everything except managing users                                                               | Every product, full access                  |
| **operator** | Products, customers, keys, grants, operations, monitoring                                      | Every product, read-only                    |
| **viewer**   | Read-only: products, keys, grants, users, monitoring, audit                                    | Every product, read-only                    |
| **member**   | Home, Docs and My security                                                                     | Organization memberships and product grants |
| **custom**   | Any subset of the [13 permissions](../reference/scopes-and-permissions.md#console-permissions) | From `consoles:*` permissions and grants    |

## Invite a user

1. Go to **Users › Add user**.
2. Enter a username and display name, and choose a role.
3. Confirm with a fresh authenticator code.
4. Send the one-time password to the person through a secure channel. It's shown once.

## Give access to a product

Use [organization membership](../organizations.md) for access across a team's products.
For direct access to a single product, follow these steps.

1. **Users ›** the user **› Product access**.
2. Choose the product and an access level: **read-only**, **developer**, **full** or **custom**
   scopes.
3. Optionally limit it to some of the product's customers.

The API combines only scopes that apply to the requested customer. For example,
a viewer with an invoke grant for `globex` keeps read access elsewhere but can
run inference only for `globex`.
Nobody can grant more than they have in that product, or change their own access.

## Work in a product console

1. Open a product from **Home › Your product consoles**, **Products › Open console**, or the
   product switcher in the sidebar.
2. If your grant covers a single customer, the console opens that customer directly.
   If it covers several specific customers, choose one to continue. Product-wide
   access starts at the product level.
3. Use **Switch customer** to change context. Finish or save work first. A successful
   switch clears drafts and results on the page. If the server denies the switch,
   the current context stays open.
4. Pages and buttons you lack access to are hidden or disabled, and the API enforces the same
   rules.

Everything you do is recorded in the product's audit log as `user:<your username>`.

## Platform administration

| Page                | What you can do                                                                                | Permission                        |
| ------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------- |
| Home                | Your product consoles; platform-wide requests, errors and usage                                | `monitoring:read`                 |
| Products            | Create and suspend products and customers; issue and revoke API keys; access grants            | `tenants:*`, `keys:*`, `grants:*` |
| Users               | Add, edit and disable users; reset passwords and two-step verification; unlock; product access | `admins:*`                        |
| Audit trail         | Every sign-in and change made by users                                                         | `audit:read`                      |
| Health & operations | Health checks; reconcile provider credentials with the gateway                                 | `operations:run`                  |
| Docs                | Read this documentation inside the console, with search by title                               | Everyone                          |
| My security         | Change password, regenerate recovery codes, sign out other sessions                            | Everyone                          |

## Try a capability in the AI Playground

Open a product console and go to **AI Playground**. Choose a capability, fill in the request and run it:

- `text.generate` and `text.embed`: see [AI invocation](ai-invocation.md).
- `web.search`, `web.fetch` and `web.answer`: see [Web search and pages](web.md).

Requests run for the customer chosen in the top bar, under its policy, keys and quotas, and are recorded as
your own (`user:<username>`). You need `ai:invoke` in that product. **Request body** shows the JSON to send
from your own code. Nothing you type and no output is stored.

## Security

- Sessions live in an HttpOnly, `SameSite=Strict` cookie and expire after 30 minutes idle or 12
  hours.
- Sensitive actions ask for a fresh authenticator code (step-up, valid 10 minutes).
- Sign-in attempts are limited per IP, and accounts lock after 5 failures (15 minutes, doubling
  up to 24 hours).
- The console holds no API keys or provider keys. Provider keys are typed into password fields
  and cleared after submit.

## Account recovery

| Situation                              | What to do                                                                                                      |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Lost authenticator, has recovery codes | Sign in with a recovery code, then ask a user manager to reset two-step verification                            |
| Forgotten password                     | A user manager resets it; a new one-time password is shown once                                                 |
| Locked out by failed attempts          | Wait for the lock to expire, or a user manager unlocks it                                                       |
| The only owner is locked out           | On the server: `node dist/cli/admin.js platform-admin:reset <username>`                                         |
| Suspected compromise                   | Disable the account (signs it out everywhere), review the audit trail, reset password and two-step verification |

## Learn more

- [Console internals](../console.md) and [Administration internals](../admin.md)
- [Authentication](../concepts/authentication.md)

# Quickstart

In about ten minutes you will:

1. create the first console user;
2. register a product and one of its customers;
3. issue an API key for the product's backend;
4. connect a provider key, generate text, and index and search a document.

Everything runs locally against the fake AI gateway, so no provider account is needed.

> [!NOTE]
> Start the API, worker and web console using [Installation](installation.md).
> Use Bash in the repository root. Examples show selected response fields.
> If you already created the owner, continue at [step 2](#step-2-register-a-product-and-a-customer).
>
> If you started the published images with the [README quick start](../../README.md#quick-start), the
> console is at http://localhost:3000, and you replace `pnpm admin` in the commands below with
> `docker compose -f docker-compose.yml -f docker-compose.app.yml exec api node dist/cli/admin.js`.

## Step 1: Create the first user

The first account is created from a shell on the server. It becomes the **owner**.

```bash
pnpm admin platform-admin:bootstrap alice --name "Alice Example"
```

```text
Created platform administrator alice (owner).
Sign in to the console with this temporary password. You must change it and set up
an authenticator app at first sign-in. It is shown only once:
<one-time password>
```

Open the console (usually http://localhost:5173) and sign in. At first sign-in
you choose a password, scan a QR code with any authenticator app (1Password, Google
Authenticator, Microsoft Authenticator, Authy, Bitwarden, …) and save your recovery codes.

> [!TIP]
> This command works only while no user exists. Everyone after the owner is invited from the
> console's **Users** page. See [Web console and users](../guides/console-and-users.md).

## Step 2: Register a product and a customer

A **product** is an application that calls the platform. The CLI places it in
the [default organization](../organizations.md). A **customer** is a tenant
within that product. Create both in the console or run the following commands.

```bash
pnpm admin product:create acme-app
pnpm admin customer:create acme-app globex
```

```text
Created product tenant acme-app
Created customer tenant globex under acme-app
```

## Step 3: Issue an API key

The product's **backend** authenticates with a platform API key. In the console, open the
product and choose **API keys › Issue key**. With the CLI:

```bash
pnpm admin key:issue acme-app --name backend --customers globex --expires-days 30 \
  --scopes ai:invoke,credentials:read,credentials:manage,models:read,prompts:read,prompts:manage,usage:read,documents:read,documents:write,jobs:read
```

```text
Issued API key 6b00e074b3b0a5a7b20bbef4 for acme-app.
Store it now in the consuming product secret store; it cannot be shown again:
prt_local_6b00e074b3b0a5a7b20bbef4_…
```

> [!IMPORTANT]
> The key is shown once. Keep it in your backend's secret store. Never put it in a browser,
> mobile app or repository: API keys are for server-to-server calls only.

Read the key without putting it in your shell history. The helper sends
requests for `globex`, the only customer allowed by this key.

```bash
read -rs -p "Paste API key: " PRAETOR_KEY
echo

api() {
  curl -sS -X "$1" "http://localhost:3000$2" \
    -H "Authorization: Bearer $PRAETOR_KEY" \
    -H "x-customer-tenant-id: globex" \
    -H "Content-Type: application/json" ${3:+-d "$3"}; echo
}
```

## Step 4: Check who you are

```bash
api GET /v1/context
```

```json
{
  "principal": "product_api_key",
  "productTenantId": "acme-app",
  "customerTenantId": "globex",
  "resourceScope": null,
  "actorId": null,
  "scopes": ["ai:invoke", "credentials:read", "credentials:manage", "..."],
  "environment": "local"
}
```

The product comes from the key. The customer comes from the header, and the platform has checked
that `globex` belongs to `acme-app`. Ask for a customer that isn't yours and you get a 403:

```bash
curl -s http://localhost:3000/v1/context -H "Authorization: Bearer $PRAETOR_KEY" -H "x-customer-tenant-id: initech"
```

```json
{
  "error": {
    "code": "tenant_context_denied",
    "message": "Tenant context not permitted for this credential",
    "correlationId": "…"
  }
}
```

## Step 5: Connect the customer's provider key

The customer brings their own OpenAI key. With the fake gateway any well-formed value works:

```bash
api POST /v1/credentials '{"provider":"openai","apiKey":"sk-test-fake-0000"}'
```

```json
{
  "id": "43aebd25-66ba-444e-b1d5-6982785541a5",
  "provider": "openai",
  "mode": "customer_byok",
  "status": "active",
  "keyHint": "0000",
  "customerTenantId": "globex"
}
```

The response never contains the key, only up to its last four characters.

## Step 6: Generate text

```bash
api POST /v1/ai/invoke '{
  "capability": "text.generate",
  "input": { "messages": [{ "role": "user", "content": "Say hello" }] },
  "idempotencyKey": "hello-1"
}'
```

```json
{
  "requestId": "1c857e33-d790-4148-8604-f07a13c7b2f3",
  "capability": { "id": "text.generate", "version": 1 },
  "model": { "id": "openai/gpt-4o-mini", "provider": "openai" },
  "output": { "type": "text", "text": "fake response to 1 message(s), 3 input token(s)" },
  "usage": { "source": "provider_reported", "inputTokens": 3, "outputTokens": 12, "totalTokens": 15 },
  "attempts": [{ "attemptNumber": 1, "modelId": "openai/gpt-4o-mini", "outcome": "success", "durationMs": 1 }]
}
```

The platform picked the default chat model, used `globex`'s own key, and recorded the request in
the usage ledger. Send the same request again and the idempotency key stops it from running
twice:

```json
{
  "error": {
    "code": "ai_duplicate_request",
    "message": "Request 1c857e33-… with this idempotency key was already accepted; see GET /v1/usage/requests/1c857e33-…",
    "retryable": false
  }
}
```

## Step 7: Index and search a document

```bash
api POST /v1/retrieval/documents '{
  "documentId": "refund-policy",
  "version": "1",
  "content": { "type": "text", "text": "Refunds are processed within 14 days of the request." }
}'
```

```json
{ "documentId": "refund-policy", "version": "1", "status": "processing", "skipped": false, "jobId": "e943d4e5-…" }
```

The worker indexes the document asynchronously. Repeat this request until
`status` is `ready`. If it stays at `processing`, check the worker terminal
or enable `JOBS_RUN_IN_API=true` and restart the API.

```bash
api GET /v1/retrieval/documents/refund-policy
```

Ask a question and check the citations for `refund-policy`.

```bash
api POST /v1/retrieval/answer '{"question":"How long do refunds take?","topK":3}'
```

```json
{
  "answer": "fake response to 2 message(s), 82 input token(s)",
  "model": "openai/gpt-4o-mini",
  "citations": [
    {
      "ref": 1,
      "documentId": "refund-policy",
      "version": "1",
      "chunkIndex": 0,
      "score": 0.091768,
      "text": "Refunds are processed within 14 days of the request."
    }
  ],
  "usedRefs": []
}
```

With a real provider, the answer is generated from the cited text.

## Step 8: See it in the console

Back in the console, open **Home › Your product consoles › acme-app** and switch to the customer
`globex` with the chip in the top bar. You will find the credential under **Credentials**, the
requests under **Usage**, the ingestion job under **Jobs**, and every change under **Audit log**.

## What's next

- [Integrate your product](../guides/integrate-your-product.md): call the API from your backend
  properly, with error handling and retries.
- [AI invocation](../guides/ai-invocation.md): structured output and embeddings.
- [Prompt management](../guides/prompts.md): move prompts out of your code.
- [Deploy to production](../guides/deployment.md) with a real AI gateway.

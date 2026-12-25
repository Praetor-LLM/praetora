# Changelog

## 0.1.0

First public release.

If you ran a 0.1.0 release candidate, every console user must regenerate their recovery codes under
**My security**: codes issued by a release candidate no longer work.

For a fresh installation, start with the [local walkthrough](docs/local-walkthrough.md).

- Run the API, background worker and web console with PostgreSQL and a fake gateway.
- Manage products and customers, delegate access by organization and restrict grants by customer.
- Sign in to the web console at the API's own address: the image includes it.
- Run LiteLLM from its official image, and add the optional personal-data redactor.
- Use local MFA, optional identity integrations and personal or service API keys.
- Apply organization model restrictions and daily request caps before inference.
- Review usage and configure payer attribution through the installation console.
- Distribute the server and console with the Apache-2.0 license and third-party notices.
- Search the web, read public pages and PDFs as clean text, and answer questions with quoted sources.
- Try web search, page fetching and web answers in the console's AI Playground.
- Share the product key with customers for selected providers only (`fallbackProviders`).

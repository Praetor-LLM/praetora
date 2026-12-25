# 0029 — PII redaction before the gateway

- **Status:** Accepted (implemented; see docs/redaction.md)
- **Date:** 2026-12-20 (proposed 2026-12-19)

## Context

ADR 0027 lets a product send personal data on purpose. It does three things:

- gates access: the tenant opts in, and the request is marked `dataClass: 'personal'`;
- restricts routing to non-excluded models and to credentials whose owner attested a
  zero-data-retention agreement;
- flags the request in the ledger.

The model still sees the raw values. ADR 0027 left redaction out of scope.

Products need a switch that removes or masks PII before a request reaches the
gateway, so the model never sees the raw values. Under ADR 0026, documents may arrive as images or PDFs.

Facts that shape the decision, checked 2026-12-19/20:

- **Detection is never complete.** Pattern rules find values with a fixed shape (card numbers,
  IBANs, MRZ lines). Names and places need statistical NER, which also misses some. We have no
  verified accuracy figures, so recall must be measured on the operator's own data.
- **Microsoft Presidio** (MIT, Python) combines pattern recognizers with spaCy NER. It supports
  any language with a spaCy pipeline. It catches regex timeouts, logs a warning and skips the
  pattern (fail-open), and its email check calls `tldextract`, which downloads the public suffix
  list at runtime. Both had to be handled (read in presidio-analyzer 2.2.366 source).
- **spaCy pipeline licences differ** (package metadata, release 3.8.0):
  - `en_core_web_lg` and `de_core_news_md`: MIT;
  - `es_core_news_md`: GPL-3.0;
  - `fr_core_news_md`: LGPL-LR;
  - `pt_core_news_md`: CC BY-SA 4.0;
  - `it_core_news_md`: CC BY-NC-SA 3.0.
- **Tesseract** (Apache-2.0) is the OCR. `pypdfium2` rasterises PDFs; it is BSD-3-Clause and
  Apache-2.0.
- **Memory**, measured on 2026-12-20: about 1.1 GB with the English and German models loaded,
  and a 1.4 GB peak while OCR-ing and masking a 5-page A4 PDF at 300 dpi. All six European
  languages peaked at about 2.1 GB.
- **Pseudonymised data is still personal data.** Under GDPR Recital 26, replacing a name with
  `[[PERSON_1]]` does not make a document anonymous.
- **Sending raw text to a third-party PII API defeats the purpose.** AWS Comprehend, Azure AI
  Language and Google SDP would receive the raw values.
- **Gateway guardrails are adapter-specific.** The LiteLLM Presidio guardrail runs only on the
  LiteLLM path. Portkey's guardrails were not verified.

## Decision

1. **A second layer, not a bypass of ADR 0027.** Redaction is a pre-gateway transform on chat
   capabilities. It never lets a request skip PII mode, model eligibility or the zero-retention
   attestation: a request marked `dataClass: 'personal'` needs them whether or not it is
   redacted. A redacted request that is not marked personal is allowed, as hygiene.
2. **A redactor sidecar does detection and OCR; Praetor does everything else.**
   - `docker/redactor` is a private-network Python service running Presidio and Tesseract,
     named `praetor-redactor` in the Render example. It is stateless, has no request logging, makes
     no outbound calls, and requires a shared bearer token.
   - The sidecar returns entity types and positions, plus OCR text (text mode) or masked page
     images (image mode).
   - Placeholders, the value mapping, restore, policy, errors and audit live in the data plane
     (`src/data-plane/core/redaction/`), behind a fourth port, `PiiDetector`.
   - Provider-neutral: no gateway guardrail is used, and gateway adapters only ever receive
     redacted input.
3. **Presidio first; rules only as a fallback.**
   - The sidecar runs Presidio's predefined recognizers, spaCy NER, ICAO 9303 MRZ lines,
     label-anchored document numbers and tenant patterns.
   - In-process TypeScript rules stand in only when the sidecar is unavailable and every
     requested type has a rule. The rule types are email, phone, card, IBAN, IP, URL, MRZ and
     document number.
   - Otherwise the request is refused. A detection failure, a timeout inside the sidecar or
     unsupported content never falls back.
4. **English and German only.** Only those two spaCy pipelines are permissively licensed. Other
   languages are rejected by the request schema. Adding one is a licence decision first.
5. **Where it runs.** Redaction runs after admission (quotas, idempotency) and before routing.
   - It runs once per request, so retries and fallbacks send identical redacted input.
   - Routing sees the redacted input's modalities: OCR text instead of a scan.
   - Caller-supplied text is redacted: messages and prompt template variables. Tenant-authored
     template text is not.
   - The idempotency hash stays the hash of the raw request.
6. **Placeholders, request-scoped mapping, opt-in restore.**
   - Values become `[[TYPE_N]]`, the same value getting the same placeholder within a request.
   - The mapping exists only in that request's memory and cannot serialize.
   - `restore: true` puts values back where the model kept a placeholder exactly, in text, JSON
     string values and streamed deltas. Structured output is validated after restore.
   - Altered or invented placeholders are counted as `unresolved`, never fuzzy-matched.
   - With restore on, caller text that already contains placeholders is refused.
7. **Scans have two modes.**
   - `text` (the default): only the redacted OCR text is sent, never the original pixels.
   - `image` (only if the product policy allows it): each page is sent with black boxes over
     detected words. The photo, signature, barcodes and missed text stay visible.
   - A page below the OCR confidence threshold is refused. In image mode, so is a page with no
     readable text.
8. **Fail closed.** Every path that cannot finish redaction returns `redaction_unsupported`
   (422: the content or settings) or `redaction_failed` (503: detection failed, retryable).
   Nothing is sent, and there is no best-effort mode.
9. **Contract and policy.**
   - Request: `redaction: { enabled, entities, language, documentMode, restore }`.
   - Product policy (`PUT /v1/model-policy`, product level only): `redaction: { mode
off|allowed|required, entities, language, documentModes, customPatterns }`.
   - Under `required`, a request can neither turn redaction off nor narrow its entities.
   - The response and the stream's `done` event report counts by type only.
   - `/v1/capabilities` reports `supportsRedaction`.
10. **Audit and observability carry counts only.**
    - `ai_requests.redacted` and `redaction_counts` (migration 0019, additive).
    - Metrics: `ai.redactions` by outcome and engine, and `ai.redaction.entities` by type.
    - A `redaction` stage timing, excluded from platform overhead like the gateway wait.
    - Never values, positions or the mapping.

## Alternatives considered

- **Redaction instead of the zero-retention attestation:** rejected. Recall is below 100% and
  unmeasured, OCR adds errors, and pseudonymised data is personal data.
- **In-process NER in Node (transformers.js + ONNX):** not chosen. Presidio is more mature and
  covers more recognizers. It would also add a heavy dependency to the API image and
  still need OCR.
- **Rules only:** rejected as the primary engine because they cannot find names or places. They
  are kept as the fallback.
- **Gateway guardrails (LiteLLM Presidio, Portkey):** rejected. They are adapter-specific; the
  Portkey one was not verified.
- **Hosted PII or OCR APIs:** rejected, because the third party receives raw PII.
- **An LLM as the detector:** rejected, because it sends raw PII to a model.
- **The Spanish, French, Portuguese and Italian pipelines:** not shipped, because of their
  copyleft and restricted-use licences.
- **tesseract.js in the API:** not chosen. Native Tesseract in the sidecar is faster, has its
  language packs, and handles PDFs alongside `pypdfium2`.
- **A separate `pii.redact` capability returning redacted text:** not built. It returns
  PII-derived content and needs two calls.

## Consequences

- New infrastructure: `praetor-redactor`, a Render private service on the Standard plan (2 GB),
  with a shared token. It adds detection latency, which counts against the request's
  `timeoutMs`. OCR runs at seconds per page.
- With the default entities, a sidecar outage fails redaction requests: names need it. Only
  requests limited to rule types keep working.
- The model cannot read a value it never sees. Extraction needs `restore`, and works only for
  values the detector found.
- Known gaps, documented in docs/redaction.md:
  - handwriting, tables, low-quality scans and non-Latin scripts;
  - caller-supplied JSON schemas are not scanned;
  - quasi-identifiers remain;
  - in image mode, photos, signatures and barcodes are sent.
- Embeddings and async jobs cannot be redacted.
- Follow-ups:
  - measure recall per entity type on an agreed corpus;
  - legal review of pseudonymisation;
  - other languages, after a licence decision.

## Revisit when

- Measured recall meets an agreed target and a product asks to use redaction instead of the
  attestation.
- A permissively licensed NER model for another needed language becomes available, or legal
  approves a copyleft one.
- Sidecar memory or OCR latency outgrows the Standard plan (watch the `redaction` stage timing
  and restarts).
- A leak, meaning a raw value reaching an adapter, is found in tests or production.
- Presidio changes its timeout or `tldextract` behaviour (re-check on every upgrade).

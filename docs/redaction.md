# PII redaction before the gateway

Decision record: [ADR 0029](adr/0029-pii-redaction-before-gateway.md). Related: ADR 0026
(image and document input), ADR 0027 (personal data mode).

With redaction on, Praetor replaces personal data in a request with placeholders before
anything reaches the AI gateway. The model reads `[[PERSON_1]]` instead of a name. Redaction is
a **second layer**: it does not replace personal data mode or the zero-retention attestation,
because detection is never complete.

## What it does

1. **Detects PII in caller-supplied content:** message text, prompt template variables, and
   image or document parts after OCR. Tenant-authored template text is not scanned.
2. **Replaces each value with a typed placeholder**, `[[TYPE_N]]`. The same value gets the same
   placeholder everywhere in the request.
3. **Sends only the redacted request**, through routing, retries and fallbacks. Every attempt
   sends the same input.
4. **Optionally restores the values** in the model's output (`restore: true`) where the model
   kept a placeholder exactly.
5. **Reports counts by entity type** in the response, the stream's `done` event and the usage
   ledger. Values, positions and the mapping are never reported.

The mapping from placeholders to values exists only in the memory of the request that created
it. It is never logged, stored, cached or returned.

## Turning it on

**Product policy** (`PUT /v1/model-policy` with `models:manage`, product level only; customers
inherit it):

```json
{
  "redaction": {
    "mode": "allowed",
    "entities": null,
    "language": "en",
    "documentModes": ["text"],
    "customPatterns": [{ "name": "APP_REF", "pattern": "APP-\\d{6}", "score": 0.9 }]
  }
}
```

| Field            | Meaning                                                                                                                                                                                                                                            |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`           | `off` (default): requests asking for redaction get `ai_policy_denied`. `allowed`: per request. `required`: every request is redacted and cannot opt out or narrow the entity set; capabilities that cannot be redacted (`text.embed`) are refused. |
| `entities`       | Entity types to detect; `null` = the default set (all except `ORGANIZATION`, `DATE_TIME`, `URL`).                                                                                                                                                  |
| `language`       | Default language: `en` or `de`.                                                                                                                                                                                                                    |
| `documentModes`  | Modes requests may use for scans; the first is the default. `image` must be listed to be usable.                                                                                                                                                   |
| `customPatterns` | Up to 20 tenant regexes, counted as `CUSTOM_<name>`. They run in the sidecar with a 1-second regex timeout; a timeout refuses the request.                                                                                                         |

**Per request** (`POST /v1/ai/invoke` and `/v1/ai/stream`):

```json
{
  "capability": "text.generate",
  "input": { "messages": [{ "role": "user", "content": "Is Maria Fakename eligible?" }] },
  "redaction": { "entities": ["PERSON", "EMAIL"], "restore": true }
}
```

| Field          | Default           | Meaning                                                 |
| -------------- | ----------------- | ------------------------------------------------------- |
| `enabled`      | `true`            | `false` opts out (refused under `required`).            |
| `entities`     | the policy's set  | Narrows the policy's set; types outside it are refused. |
| `language`     | the policy's      | `en` or `de`.                                           |
| `documentMode` | first policy mode | `text` or `image` (see below).                          |
| `restore`      | `false`           | Put original values back into the output.               |

Response:

```json
"redaction": { "applied": true, "engine": "full", "language": "en", "documentMode": "text",
               "entities": { "EMAIL": 1, "PERSON": 2 }, "restored": 2, "unresolved": 0 }
```

- `engine` is `full` when the sidecar did the detection, and `rules` for the in-process fallback.
- `restored` and `unresolved` appear only when `restore` is on.
- `unresolved` counts placeholder-like tokens the model altered or invented. They are left as
  they are.

## Entity types

| Type              | Detected by (sidecar)                                                                                    | Rule fallback |
| ----------------- | -------------------------------------------------------------------------------------------------------- | ------------- |
| `PERSON`          | spaCy NER                                                                                                | —             |
| `LOCATION`        | spaCy NER (places, addresses as recognized)                                                              | —             |
| `ORGANIZATION`    | spaCy NER (off by default)                                                                               | —             |
| `NATIONALITY`     | spaCy NER (nationality, religious or political group)                                                    | —             |
| `DATE_TIME`       | spaCy NER + Presidio date patterns (off by default)                                                      | —             |
| `EMAIL`           | Presidio (validates the domain's public suffix, offline list)                                            | yes           |
| `PHONE`           | Presidio (`phonenumbers`)                                                                                | yes           |
| `PAYMENT_CARD`    | Presidio (Luhn)                                                                                          | yes (Luhn)    |
| `IBAN`            | Presidio (checksum)                                                                                      | yes (mod 97)  |
| `BANK_ACCOUNT`    | Presidio US bank / ABA routing                                                                           | —             |
| `IP_ADDRESS`      | Presidio                                                                                                 | yes           |
| `URL`             | Presidio (off by default)                                                                                | yes           |
| `CRYPTO_WALLET`   | Presidio                                                                                                 | —             |
| `NATIONAL_ID`     | Presidio: US SSN, UK NINO, ES NIF/NIE, IT fiscal code/ID card, DE ID card, PL PESEL, FI HETU, IN Aadhaar | —             |
| `PASSPORT_NUMBER` | Presidio: US, UK, ES, IT, DE, IN passport patterns                                                       | —             |
| `DRIVER_LICENSE`  | Presidio: US, UK, IT                                                                                     | —             |
| `TAX_ID`          | Presidio: US ITIN, DE tax ID, IN PAN                                                                     | —             |
| `MEDICAL_ID`      | Presidio: UK NHS, medical licence                                                                        | —             |
| `PASSPORT_MRZ`    | ICAO 9303 machine-readable lines (TD1/TD2/TD3), upper case                                               | yes           |
| `DOCUMENT_NUMBER` | A number after a label such as "Passport No", "Student ID", "Reisepass Nr."                              | yes           |
| `CUSTOM_<NAME>`   | Tenant patterns from the policy                                                                          | —             |

Detections below `REDACTION_SCORE_THRESHOLD` (default 0.3) are ignored. Overlapping detections
keep the longest span.

## Images and documents

Image and document parts are rasterised (PDFs at 300 dpi), OCR'd with Tesseract, and scanned
like text.

- **`text` mode (default):** each page becomes a text part:
  `[Image 1, page 1 of 2, redacted text recognized by OCR]` followed by the redacted text.
  **The original image or PDF never reaches the model.** A model without image input can serve
  the request.
- **`image` mode** (only if the policy lists it): each page is sent as a PNG with black boxes
  over detected words. Everything that is not recognized text is still visible: the face photo,
  signature, barcodes and QR codes (which often encode the same data), stamps, and any text OCR
  missed. It is limited to 10 page images per request.

A page is refused (`ai_redaction_unsupported`) in two cases:

- its mean OCR confidence is below `REDACTION_MIN_OCR_CONFIDENCE` (default 60);
- in image mode, it has no readable text, because nothing could be checked.

Streaming does not accept image or document input (unchanged from ADR 0026).

## Failure behaviour (fail closed)

| Situation                                                                                                                    | Result                                             |
| ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Policy `off` and the request asks for redaction                                                                              | `ai_policy_denied` (403)                           |
| Policy `required` and the request opts out or narrows entities                                                               | `ai_policy_denied` (403)                           |
| Entity type or document mode not allowed by the policy                                                                       | `ai_policy_denied` (403)                           |
| `text.embed`, low OCR confidence, unreadable or too many pages, bad custom pattern, placeholders in the input with `restore` | `ai_redaction_unsupported` (422)                   |
| Sidecar error, a regex or OCR timeout in the sidecar, malformed result                                                       | `ai_redaction_failed` (503, retryable)             |
| Sidecar unreachable and every requested type has a rule                                                                      | Served with `engine: "rules"`                      |
| Sidecar unreachable otherwise, or not configured                                                                             | `ai_redaction_failed` / `ai_redaction_unsupported` |
| The request deadline passes during redaction                                                                                 | `ai_timeout`                                       |

In every case nothing is sent to the gateway. Error messages name the problem, never a value.
Failures after admission are recorded in the usage ledger with their error code.

## Restore

- Exact placeholders in text output, JSON string values (not keys) and stream deltas are
  replaced with the original values.
- Placeholders split across stream deltas are held back until they are complete.
- Structured output is validated against the schema **after** restore, so schema patterns see
  the real values.
- A placeholder the model changed (`[EMAIL_1]`, `[[EMAIL 1]]`) or invented (`[[EMAIL_7]]`) is
  not restored. It is counted in `unresolved`.
- With `restore: true`, input that already contains placeholder-shaped tokens is refused.
  Otherwise a caller could make restore insert a value where they chose.

## Relationship to personal data mode (ADR 0027)

Redaction does not change ADR 0027's rules. A request marked `dataClass: 'personal'` still needs
the product's `personalDataMode`, an eligible model and an attested credential, redacted or not.
Use both for identity documents and similar records:

- redaction lowers what the model sees;
- the attestation covers what redaction misses.

## What redaction cannot do

- **It cannot find everything.** Accuracy has not been measured on real documents (see the
  open questions below). Names in unusual formats, and addresses split across lines or table
  cells, will be missed.
- **Handwriting:** Tesseract targets printed text.
- **Tables:** OCR can separate a label from its value, so label-anchored rules
  miss it.
- **Non-Latin scripts and transliterated names:** only English and German pipelines ship.
- **Quasi-identifiers:** institution, dates, grades and city together can identify a person.
  The result is pseudonymised, not anonymous, and is still personal data.
- **Caller-supplied JSON schemas** (`responseFormat.schema`) are sent as written; keep PII out
  of them.
- **Image mode** leaves photos, signatures, barcodes and missed text visible.
- **Unreadable domains:** an email with a domain outside the public suffix list
  (`name@host.invalid`) is not detected by the sidecar.

## Operations

- **Service:** `docker/redactor`, a Python 3.13 FastAPI app with Presidio 2.2.366, spaCy 3.8,
  Tesseract 5 (`eng`, `deu`) and pypdfium2. It runs as the Render private service
  `praetor-redactor`; locally, `pnpm redactor:up` on `http://localhost:8080`.
- **API:**
  - `GET /health` (no token);
  - `POST /v1/texts/analyze` and `POST /v1/documents/analyze` (bearer `REDACTOR_TOKEN`).
  - Error bodies are `{"error": "<code>"}`.
  - It returns entity positions, OCR text (text mode) or masked PNGs (image mode).
- **Privacy:**
  - no access log, no request logging;
  - validation errors list field paths, never input;
  - unhandled errors log the exception class only;
  - no outbound calls (the email validator's public suffix list is the bundled snapshot);
  - nothing is written to disk except Tesseract's temporary page image under `/tmp`.
- **Sizing (measured 2026-12-20):**
  - about 1.1 GB resident after loading `en_core_web_lg` and `de_core_news_md`;
  - a 1.4 GB peak while OCR-ing and masking a 5-page A4 PDF;
  - about 4 s per A4 page for OCR on the test machine, and about 70 ms to analyze 3 KB of text.
  - Render Standard (2 GB) with `WEB_CONCURRENCY=1`. Raise the plan before raising concurrency.
- **Time budget:** redaction counts against the request's `timeoutMs` (text.generate defaults to
  60 s). Callers sending multi-page scans should raise `timeoutMs`. `REDACTOR_TIMEOUT_MS` bounds
  one sidecar call.
- **Metrics:**
  - `ai.redactions{outcome, engine}`;
  - `ai.redaction.entities{entity_type}`;
  - `data_plane.stage.duration{stage="redaction"}`.
- **Config:** `REDACTOR_URL`, `REDACTOR_TOKEN`, `REDACTOR_TIMEOUT_MS`, `REDACTION_SCORE_THRESHOLD`,
  `REDACTION_MIN_OCR_CONFIDENCE`, `REDACTION_MAX_PAGES` (docs/operations/configuration.md).
- **Tests:** `docker/redactor/tests` (pytest with small models: `pip install -r
requirements-dev.txt`, then `python -m pytest`). `pnpm check` covers the data-plane side with
  a fake detector, including leak tests that assert no raw value reaches the gateway adapter,
  the ledger or an error.
- **Upgrades:** pin every version, and after each upgrade re-check two things:
  - Presidio's regex-timeout behaviour (it logs and skips; the sidecar turns the log into a
    refusal);
  - its `tldextract` use.

### Licences (every package in the image checked 2026-12-25)

| Component                         | Licence                    |
| --------------------------------- | -------------------------- |
| presidio-analyzer, spaCy, fastapi | MIT                        |
| en_core_web_lg, de_core_news_md   | MIT                        |
| Tesseract, pytesseract            | Apache-2.0                 |
| pypdfium2                         | BSD-3-Clause, Apache-2.0   |
| Pillow                            | MIT-CMU                    |
| uvicorn, tldextract               | BSD-3-Clause               |
| regex                             | Apache-2.0 AND CNRI-Python |

The image build runs `licences.py --check`, which fails on any Python package or model whose licence
has not been reviewed. `python licences.py` lists them all. The rest are MIT, BSD, Apache-2.0, ISC,
PSF-2.0 or MPL-2.0 (`certifi`, `tqdm`, unmodified). Each model package includes the licences of its
training sources. System packages keep their notices in `/usr/share/doc` in the image.

These pipelines are not shipped, for licence reasons:

- `es_core_news_*`: GPL-3.0;
- `fr_core_news_*`: LGPL-LR;
- `pt_core_news_*`: CC BY-SA 4.0;
- `it_core_news_*`: CC BY-NC-SA 3.0.

## Open questions

| #   | Question                                                                                                 | Who resolves it                               |
| --- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| 1   | Recall and precision per entity type on real documents                                                   | Product owner; evaluation under an agreement  |
| 2   | Is pseudonymised data still in scope of the operator's personal-data contract clauses (GDPR Recital 26)? | Legal / DPO                                   |
| 3   | Other languages: a permissively licensed NER model, or acceptance of a copyleft one                      | Platform owner, legal                         |
| 4   | Is hashing the raw request for idempotency acceptable when a body is little more than one PII value?     | Security review                               |
| 5   | Render Standard sizing under real traffic: memory headroom and OCR latency                               | Operations, from the `redaction` stage metric |

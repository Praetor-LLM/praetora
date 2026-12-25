# 0026 — Multimodal (image and document) input in `text.generate`

- **Status:** Accepted (implemented; see Implementation notes)
- **Date:** 2026-12-16
- **Relates to:** ADR 0004 (refines the provider-neutral contracts), ADR 0013 (no original-file storage)

## Context

`text.generate` accepts chat messages whose `content` is a string
(`src/ai/contracts/request.ts`). A consuming product cannot send a scanned PDF,
a photo or an image to a model. Products need this to analyse
documents that arrive as scans.

## Decision

1. **Content parts.** A chat message `content` may be either a string (unchanged)
   or an array of parts: `{ type: 'text', text }`, `{ type: 'image', ... }` and
   `{ type: 'document', ... }`. Image and document parts carry a media type and
   inline base64 data. URLs are not accepted (no server-side fetching, so no SSRF
   surface and no dependency on the caller's storage).
2. **Model capabilities.** The catalog gains `image_input` and `document_input`.
   A request with such a part is refused with `ai_validation` unless the selected
   model has the matching capability (same early-refusal rule as structured
   output and unsupported parameters). Fallbacks without the capability are skipped.
3. **Limits.** Per-model limits for allowed media types, maximum bytes per part,
   maximum parts and, for documents, maximum pages. Starting values are set only
   from the provider's published limits, verified and dated when the catalog is
   edited; until verified, the platform applies a conservative platform-wide
   byte limit and rejects oversized requests with `413` before any processing.
4. **Adapter mapping.** Each gateway adapter maps parts to the provider's native
   input through its gateway. Gateway- or provider-specific shapes stay inside the
   adapter folders (ADR 0004). Whether Portkey and LiteLLM pass PDFs through for
   each provider must be verified before the capability is listed for a model.
5. **No storage.** Part data is held in memory for the request only and is never
   persisted, logged or placed in job payloads beyond the request lifetime
   (ADR 0013, privacy rules). The usage ledger records token counts only.
6. **Personal data.** Scans routinely contain personal data. Sending them is
   allowed only under the PII mode defined in ADR 0027.

## Consequences

- Backwards compatible: string content keeps working.
- Larger request bodies: the HTTP body limit and `maxOutputTokens`/timeouts need
  review per capability. Request hashing for idempotency must hash part bytes
  without logging them.
- Cost accounting must count image/document input tokens as the provider reports them.

## Open questions

- Which providers and models accept PDFs natively through each gateway, and at what limits (to verify).
- Whether to offer a platform-side fallback (text extraction) for models without `document_input`; not decided here.
- Streaming with parts is out of scope.

## Alternatives considered

- **URL references:** rejected; server-side fetching adds SSRF risk and storage coupling.
- **Separate `document.analyze` capability:** possible later; parts in `text.generate` is the smaller change and matches provider APIs.

## Revisit when

- A consumer needs inputs the content parts cannot carry (very large files, audio, video).
- Gateways add a file-reference API that avoids sending bytes per request.

## Implementation notes (2026-12-17)

- Contract: `requestMessageSchema` in `src/ai/contracts/request.ts`. Parts: `text`, `image` (png, jpeg, webp, gif) and `document` (pdf), inline base64 without a `data:` prefix, at most 10 binary parts per request. Stored prompt templates stay text-only.
- Catalog: `image_input` on the gpt-4o models; `image_input` and `document_input` on both Claude models, from the providers' published documentation. Per-model byte, page and format limits are not recorded yet: none are verified, so the platform limits are the contract bounds and `HTTP_BODY_LIMIT` (default 1mb, raise it for files).
- Routing: a request with a part the model lacks fails with `ai_validation` before the provider call; default-routed fallbacks without the capability are skipped. Streaming refuses binary parts.
- Adapters: both send OpenAI-style `image_url` and `file` parts with data URLs (`src/gateway/chat-messages.ts`). LiteLLM documents this shape for Anthropic PDFs; not yet verified live through either gateway.

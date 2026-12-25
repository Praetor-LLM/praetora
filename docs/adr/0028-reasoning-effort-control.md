# 0028 — Provider-neutral control of reasoning effort

- **Status:** Accepted (implemented; see Implementation notes)
- **Date:** 2026-12-16

## Context

Some models think before answering (Claude Haiku 5.5 does by default). Thinking
adds latency and tokens, and its tokens count toward the maximum output tokens.
Longer requests can take several seconds more, and outputs can be cut off by the
cap. The request contract has no way to turn thinking down or off, and the
adapters send no thinking parameter.

## Decision

1. **Request option.** `text.generate` input gains an optional
   `reasoning: { effort: 'off' | 'low' | 'medium' | 'high' }`. Omitted means the
   provider's default, as today.
2. **Catalog flag.** Models list `reasoning` support in the catalog, with the
   efforts they accept (for example a model that cannot turn thinking off omits
   `off`). A request with an effort the model does not support is refused with
   `ai_validation` naming the parameter (the same early-refusal rule as
   `unsupportedParameters`).
3. **Adapter mapping.** Each gateway adapter maps the neutral effort to the
   provider's form through its gateway. Provider- and gateway-specific names stay
   inside the adapter folders.
4. **Usage.** When providers report thinking tokens separately, usage gains an
   optional `reasoningTokens`; counts are never estimated.

## Not decided here (must be verified before implementation)

- How Portkey and LiteLLM each pass an effort or thinking budget to Anthropic
  models (OpenAI-style `reasoning_effort` versus Anthropic's thinking budget),
  and which values the Claude 5.x models accept. No behavior is assumed; verify
  against current gateway and provider documentation and record the date.
- Whether `off` is available for each model.

## Alternatives considered

- **Raw provider passthrough:** breaks provider neutrality (ADR 0004).
- **Only a token budget:** budgets differ per provider; a coarse effort level is the common denominator.

## Consequences

- Catalog gains reasoning data; request contract, both adapters, usage and docs change.
- Lets consumers meet latency targets without raising output caps.

## Revisit when

- Providers converge on one reasoning parameter, or a consumer needs a numeric budget.

## Implementation notes (2026-12-17)

- Request: `input.reasoning: { effort: 'low' | 'medium' | 'high' }` on `text.generate`. There is no `off` level: whether Claude 5.x models can switch thinking off through the gateways is unverified.
- Catalog: `reasoningEfforts` per model, set to low/medium/high on both Claude models. Models without it refuse any reasoning option with `ai_validation`; default-routed fallbacks without the effort are skipped. `GET /v1/models` does not list it yet.
- Adapters send `reasoning_effort` (OpenAI-compatible); LiteLLM documents translating it to Anthropic thinking. Portkey's handling and Claude 5.x behavior are not verified live, and a LiteLLM issue reports `reasoning_effort` on a newer Claude model charging thinking tokens without error. Verify with real keys before relying on it.
- Usage: optional `reasoningTokens` is read from `completion_tokens_details.reasoning_tokens` when the gateway reports it. It is part of `outputTokens`, never estimated.

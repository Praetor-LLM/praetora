// DI tokens for the data plane's ports (ADR 0023).
export const SNAPSHOT_READER = Symbol('SNAPSHOT_READER');
export const USAGE_LEDGER = Symbol('USAGE_LEDGER');
export const GATEWAY_CLIENT = Symbol('GATEWAY_CLIENT');
export const INFERENCE_OPTIONS = Symbol('INFERENCE_OPTIONS');
// The PII detector (ADR 0029); provides null when no redactor sidecar is configured.
export const PII_DETECTOR = Symbol('PII_DETECTOR');

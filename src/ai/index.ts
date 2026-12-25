export { AiModule } from './ai.module.js';
export { AiService } from './ai.service.js';
export * from './contracts/index.js';
// The live path's capability registry, retry policy and HTTP error mapping live in the data plane
// (ADR 0023); re-exported for existing control-plane callers.
export {
  AI_ERROR_HTTP_STATUS,
  type AiErrorPayload,
  AiHttpException,
  BUILT_IN_CAPABILITIES,
  CapabilityRegistry,
  toHttpError,
} from '../data-plane/index.js';

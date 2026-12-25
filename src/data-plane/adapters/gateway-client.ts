import { AiError } from '../../ai/contracts/index.js';
import {
  type GatewayAdapter,
  type GatewayInvocation,
  type GatewayResult,
  type GatewayStreamChunk,
} from '../../gateway/index.js';
import { type GatewayClient } from '../core/ports.js';

// GatewayClient over the configured gateway adapter (Portkey, LiteLLM or the fake).
export class AdapterGatewayClient implements GatewayClient {
  constructor(private readonly adapter: GatewayAdapter) {}

  invoke(invocation: GatewayInvocation, signal: AbortSignal): Promise<GatewayResult> {
    return this.adapter.invoke(invocation, signal);
  }

  stream(invocation: GatewayInvocation, signal: AbortSignal): AsyncIterable<GatewayStreamChunk> {
    if (this.adapter.stream === undefined) {
      throw new AiError('validation', 'Streaming is not supported by the configured gateway');
    }
    return this.adapter.stream(invocation, signal);
  }
}

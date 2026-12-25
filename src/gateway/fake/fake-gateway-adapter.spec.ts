import { describe, expect, it } from 'vitest';
import {
  describeGatewayAdapterContract,
  type ContractScenario,
} from '../../../test/support/gateway-adapter-contract.js';
import { fakeRoute } from '../../../test/support/fake-routes.js';
import { FakeGatewayAdapter } from './fake-gateway-adapter.js';

const SCENARIO_MODEL: Record<string, string> = {
  chat: 'echo',
  json: 'json',
  embedding: 'echo',
  'no-usage': 'no-usage',
  hang: 'hang',
};

describeGatewayAdapterContract('FakeGatewayAdapter', () => ({
  adapter: new FakeGatewayAdapter(),
  route: (scenario: ContractScenario) =>
    fakeRoute(scenario.startsWith('error:') ? `error-${scenario.slice('error:'.length)}` : SCENARIO_MODEL[scenario]!),
}));

describe('FakeGatewayAdapter determinism', () => {
  it.each([true, false])('returns deterministic embeddings with recording=%s', async (record) => {
    const adapter = new FakeGatewayAdapter(record);
    const invoke = () =>
      adapter.invoke(
        {
          route: fakeRoute('echo', ['embeddings']),
          request: { operation: 'embedding', input: { texts: ['same text'] } },
          responseFormat: undefined,
          attemptNumber: 1,
          metadata: {
            requestId: 'r',
            correlationId: 'c',
            productTenantId: 'p1',
            customerTenantId: null,
            capability: 'text.embed@1',
            environment: 'test',
          },
        },
        new AbortController().signal,
      );
    const [a, b] = await Promise.all([invoke(), invoke()]);
    expect(a.output).toEqual(b.output);
    expect(adapter.calls).toHaveLength(record ? 2 : 0);
  });
});

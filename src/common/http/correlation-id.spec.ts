import { type IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  CORRELATION_ID_HEADER,
  correlationRequestId,
  getCorrelationId,
  resolveCorrelationId,
} from './correlation-id.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('resolveCorrelationId', () => {
  it('keeps a safe inbound ID', () => {
    expect(resolveCorrelationId('req-123:abc.DEF_9')).toBe('req-123:abc.DEF_9');
  });

  it('uses the first value when the header is repeated', () => {
    expect(resolveCorrelationId(['first', 'second'])).toBe('first');
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['too long', 'a'.repeat(129)],
    ['log injection', 'abc\ninjected'],
    ['spaces', 'has space'],
  ])('generates a UUID when the inbound ID is %s', (_label, inbound) => {
    expect(resolveCorrelationId(inbound)).toMatch(UUID);
  });
});

describe('correlationRequestId', () => {
  it('uses the inbound ID as the request ID and records it on the raw request for the logger', () => {
    const raw = { headers: { [CORRELATION_ID_HEADER]: 'abc' } } as unknown as IncomingMessage;
    expect(correlationRequestId(raw)).toBe('abc');
    expect(raw.id).toBe('abc');
    expect(getCorrelationId({ id: 'abc' })).toBe('abc');
  });
});

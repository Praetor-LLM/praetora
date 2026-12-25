import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GENERATED_KEYS, fillEnv, generateKey } from './local-env.mjs';

let counter = 0;
const fakeKey = () => `sk-test-fake-${String(++counter).padStart(4, '0')}`;

test('generates LiteLLM-compatible keys that differ each time', () => {
  const a = generateKey();
  assert.match(a, /^sk-[0-9a-f]{64}$/);
  assert.notEqual(a, generateKey());
});

test('fills empty LiteLLM keys and the local base URL, leaving everything else alone', () => {
  const input = [
    '# comment',
    'AI_GATEWAY=fake',
    'LITELLM_BASE_URL=',
    'LITELLM_INFERENCE_API_KEY=',
    'LITELLM_PROVISIONING_API_KEY=',
    'LITELLM_MASTER_KEY=',
    'LITELLM_SALT_KEY=',
    '',
  ].join('\n');
  const { content, changed } = fillEnv(input, { newKey: fakeKey });
  const lines = content.split('\n');
  assert.equal(lines[0], '# comment');
  assert.equal(lines[1], 'AI_GATEWAY=fake');
  assert.equal(lines[2], 'LITELLM_BASE_URL=http://localhost:4000');
  for (const name of GENERATED_KEYS) assert.match(content, new RegExp(`^${name}=sk-test-fake-\\d{4}$`, 'm'));
  assert.equal(changed.length, 5);
  assert.ok(content.endsWith('\n'));
});

test('is idempotent and never replaces existing values without --force', () => {
  const first = fillEnv('LITELLM_BASE_URL=http://example.test:4000\n', { newKey: fakeKey });
  assert.match(first.content, /^LITELLM_BASE_URL=http:\/\/example\.test:4000$/m);
  const second = fillEnv(first.content, { newKey: fakeKey });
  assert.equal(second.content, first.content);
  assert.deepEqual(second.changed, []);
});

test('--force replaces the keys but not the base URL', () => {
  const { content } = fillEnv('LITELLM_BASE_URL=http://x.test\nLITELLM_MASTER_KEY=sk-test-fake-old0\n', {
    force: true,
    newKey: fakeKey,
  });
  assert.doesNotMatch(content, /sk-test-fake-old0/);
  assert.match(content, /^LITELLM_BASE_URL=http:\/\/x\.test$/m);
});

test('appends missing names and keeps Windows line endings', () => {
  const { content, changed } = fillEnv('NODE_ENV=development\r\n', { newKey: fakeKey });
  assert.ok(content.startsWith('NODE_ENV=development\r\n'));
  assert.ok(!/[^\r]\n/.test(content));
  assert.deepEqual(changed.sort(), [...GENERATED_KEYS, 'LITELLM_BASE_URL'].sort());
});

test('only fills the first occurrence of a duplicated name', () => {
  const { content } = fillEnv('LITELLM_SALT_KEY=\nLITELLM_SALT_KEY=\n', { newKey: fakeKey });
  assert.match(content, /^LITELLM_SALT_KEY=sk-test-fake-\d{4}\nLITELLM_SALT_KEY=$/m);
});

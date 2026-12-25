// Smoke test of the built images with the real LiteLLM proxy and redactor:
//
//   docker build -t praetor-llm:local . && docker build -t praetor-redactor:local docker/redactor
//   node scripts/smoke/run.mjs
//
// It checks that the console loads, that a provider key can be created, used, rotated and deleted,
// and that personal data is masked before it reaches the provider. It uses its own compose project
// and generated keys, never .env, and removes everything it created at the end.
// SMOKE_IMAGE and SMOKE_REDACTOR_IMAGE select other images.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const temp = mkdtempSync(join(tmpdir(), 'praetor-smoke-'));
const envFile = join(temp, 'env');
const secret = () => `sk-${randomBytes(24).toString('hex')}`;
const settings = {
  AI_GATEWAY: 'litellm',
  LITELLM_MASTER_KEY: secret(),
  LITELLM_SALT_KEY: secret(),
  LITELLM_INFERENCE_API_KEY: secret(),
  LITELLM_PROVISIONING_API_KEY: secret(),
  REDACTOR_URL: 'http://redactor:8080',
  REDACTOR_TOKEN: secret(),
};
writeFileSync(
  envFile,
  Object.entries(settings)
    .map(([name, value]) => `${name}=${value}\n`)
    .join(''),
  { mode: 0o600 },
);
// The application services read .env by name; point them at the generated file instead.
const envOverride = join(temp, 'env.yml');
const service = `    env_file: !override\n      - ${envFile}\n`;
writeFileSync(envOverride, `services:\n${['migrate', 'api', 'worker'].map((n) => `  ${n}:\n${service}`).join('')}`);

const files = ['docker-compose.yml', 'docker-compose.litellm.yml', 'docker-compose.app.yml'];
files.push(
  'docker-compose.app.litellm.yml',
  'docker-compose.redactor.yml',
  'scripts/smoke/docker-compose.yml',
  envOverride,
);
const compose = (args, options = {}) =>
  execFileSync(
    'docker',
    ['compose', '-p', 'praetor-smoke', '--env-file', envFile, ...files.flatMap((f) => ['-f', f]), ...args],
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...options },
  );
const admin = (...args) => compose(['exec', '-T', 'api', 'node', 'dist/cli/admin.js', ...args]);

const API = 'http://127.0.0.1:3000';
const step = (name) => process.stdout.write(`ok: ${name}\n`);

async function checkConsole() {
  const page = await fetch(`${API}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') ?? '', /script-src 'self'/);
  const html = await page.text();
  const assets = [...html.matchAll(/(?:src|href)="\.\/([^"]+)"/g)].map((match) => match[1]);
  assert.ok(assets.some((path) => path.endsWith('.js')) && assets.some((path) => path.endsWith('.css')));
  for (const path of [...assets, 'LICENSE.txt', 'THIRD_PARTY_NOTICES.md']) {
    assert.equal((await fetch(`${API}/${path}`)).status, 200, path);
  }
  assert.equal((await fetch(`${API}/v1/context`)).status, 401);
  step('the console loads from the main image and does not hide the API');
}

async function main() {
  compose(['up', '-d', '--wait', '--wait-timeout', '240', 'api', 'redactor', 'provider']);
  await checkConsole();

  admin('product:create', 'smoke');
  const issued = admin(
    ...['key:issue', 'smoke', '--name', 'smoke', '--expires-days', '1'],
    ...['--scopes', 'ai:invoke,credentials:read,credentials:manage,models:read,models:manage'],
  );
  const key = /prt_\S+/.exec(issued)[0];
  const api = async (method, path, body) => {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body && { 'content-type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text === '' ? undefined : JSON.parse(text) };
  };
  const invoke = (content, extra = {}) =>
    api('POST', '/v1/ai/invoke', {
      capability: 'text.generate',
      model: 'openai/gpt-4o-mini',
      input: { messages: [{ role: 'user', content }] },
      ...extra,
    });
  const received = async () => (await fetch('http://127.0.0.1:4100/received')).json();
  const succeeded = (res) => assert.equal(res.status, 200, JSON.stringify(res.body));

  const first = secret();
  const second = secret();
  const created = await api('POST', '/v1/credentials', { provider: 'openai', apiKey: first });
  assert.ok(created.status < 300, JSON.stringify(created.body));
  assert.equal(created.body.status, 'active');
  const result = await invoke('Say hello');
  succeeded(result);
  assert.equal(result.body.output.text, 'smoke reply');
  assert.equal((await received()).at(-1).authorization, `Bearer ${first}`);
  step('a provider key is created and used through LiteLLM');

  const rotated = await api('POST', `/v1/credentials/${created.body.id}/rotate`, { apiKey: second });
  assert.ok(rotated.status < 300, JSON.stringify(rotated.body));
  succeeded(await invoke('Say hello again'));
  assert.equal((await received()).at(-1).authorization, `Bearer ${second}`);
  step('a rotated key is used on the next call');

  const policy = await api('PUT', '/v1/model-policy', { redaction: { mode: 'required', language: 'en' } });
  assert.ok(policy.status < 300, JSON.stringify(policy.body));
  const text = 'Please write to Maria Fakename at maria.fakename@example.com about the meeting.';
  succeeded(await invoke(text));
  const sent = JSON.stringify((await received()).at(-1).messages);
  assert.ok(!/Fakename|example\.com/.test(sent), 'personal data reached the provider');
  assert.match(sent, /\[\[PERSON_1\]\]/);
  assert.match(sent, /\[\[EMAIL_1\]\]/);
  step('personal data is masked before it reaches the provider');

  const before = (await received()).length;
  const deleted = await api('DELETE', `/v1/credentials/${created.body.id}`);
  assert.ok(deleted.status < 300, JSON.stringify(deleted.body));
  const refused = await invoke('Say hello');
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.equal((await received()).length, before);
  step('a deleted key can no longer be used');

  const logs = compose(['logs', '--no-color'], { maxBuffer: 64 * 1024 * 1024 });
  for (const value of [first, second, key, 'maria.fakename']) {
    assert.ok(!logs.includes(value), 'a secret or personal data appeared in a container log');
  }
  step('no key or personal data in any container log');
}

try {
  // An existing container would mean another run, or a local stack, is using these names.
  assert.equal(
    compose(['ps', '-aq']).trim(),
    '',
    'A previous smoke test is still running: remove project praetor-smoke',
  );
  try {
    await main();
  } catch (error) {
    process.stderr.write(compose(['ps', '-a']));
    process.stderr.write(compose(['logs', '--no-color', '--tail', '40', 'api', 'litellm', 'redactor', 'migrate']));
    throw error;
  } finally {
    compose(['down', '-v', '--timeout', '5']);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}

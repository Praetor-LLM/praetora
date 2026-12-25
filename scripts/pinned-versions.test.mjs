// Copies of the same version or file must agree: one release uses one version of everything.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const tracked = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], {
  cwd: new URL('..', import.meta.url),
  encoding: 'utf8',
}).split('\n');

test('every LiteLLM image reference uses the same tag and digest', () => {
  const pinned = /^FROM (\S+)$/m.exec(read('docker/litellm/Dockerfile'))[1];
  assert.match(pinned, /^ghcr\.io\/berriai\/litellm:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  const compose = read('docker-compose.litellm.yml').match(/image: \S*litellm\S*/g);
  assert.deepEqual(compose, [`image: ${pinned}`, `image: ${pinned}`]);

  const [, version] = /:(v[\d.]+)@/.exec(pinned);
  for (const path of ['README.md', 'docs/operations/gateway-and-byok.md']) {
    assert.ok(read(path).includes(`**${version}**`), `${path} names another tested LiteLLM version`);
  }
});

test('compose files default to the version in package.json', () => {
  const { version } = JSON.parse(read('package.json'));
  let found = 0;
  for (const path of tracked.filter((name) => /^docker-compose.*\.yml$/.test(name))) {
    for (const [, value] of read(path).matchAll(/ghcr\.io\/praetor-llm\/[\w-]+:\$\{PRAETORA_VERSION:-([^}]+)\}/g)) {
      assert.equal(value, version, path);
      found += 1;
    }
  }
  assert.equal(found, 2);
});

test('the redactor image carries the project licence', () => {
  assert.equal(read('docker/redactor/LICENSE'), read('LICENSE'));
});

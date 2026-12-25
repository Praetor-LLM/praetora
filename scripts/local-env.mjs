// Prepares .env for local development (docs/local-walkthrough.md). Local use only.
//
//   pnpm local:env            create .env from .env.example if missing, then fill in any empty
//                             LiteLLM key with a fresh random value
//   pnpm local:env --force    replace the LiteLLM keys too (then reset the local LiteLLM
//                             database: pnpm litellm:reset)
//
// Other values are never changed. Keys are written to .env only, never printed.
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// LiteLLM keys must start with "sk-" (LiteLLM rejects other virtual keys).
export const GENERATED_KEYS = [
  'LITELLM_MASTER_KEY',
  'LITELLM_SALT_KEY',
  'LITELLM_INFERENCE_API_KEY',
  'LITELLM_PROVISIONING_API_KEY',
];

// Set only when empty: where the API on the host finds the local proxy.
export const DEFAULTS = { LITELLM_BASE_URL: 'http://localhost:4000' };

export function generateKey() {
  return `sk-${randomBytes(32).toString('hex')}`;
}

// Returns the updated file content and the names it changed. Lines are kept as they are,
// except `NAME=` lines being filled; a missing name is appended.
export function fillEnv(content, { force = false, newKey = generateKey } = {}) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  const changed = [];
  const wanted = new Map([
    ...GENERATED_KEYS.map((name) => [name, { generate: true }]),
    ...Object.entries(DEFAULTS).map(([name, value]) => [name, { value }]),
  ]);
  const seen = new Set();
  const update = (name, current) => {
    const spec = wanted.get(name);
    if (spec.generate) return current === '' || force ? newKey() : undefined;
    return current === '' ? spec.value : undefined;
  };

  for (let i = 0; i < lines.length; i++) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(lines[i]);
    if (!match || !wanted.has(match[1]) || seen.has(match[1])) continue;
    seen.add(match[1]);
    const next = update(match[1], match[2].trim());
    if (next !== undefined) {
      lines[i] = `${match[1]}=${next}`;
      changed.push(match[1]);
    }
  }
  const missing = [...wanted.keys()].filter((name) => !seen.has(name));
  if (missing.length > 0) {
    if (lines.at(-1) === '') lines.pop();
    for (const name of missing) {
      lines.push(`${name}=${update(name, '')}`);
      changed.push(name);
    }
    lines.push('');
  }
  return { content: lines.join(eol), changed };
}

function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const envPath = join(root, '.env');
  const force = process.argv.includes('--force');
  if (!existsSync(envPath)) {
    copyFileSync(join(root, '.env.example'), envPath);
    process.stdout.write('Created .env from .env.example\n');
  }
  const { content, changed } = fillEnv(readFileSync(envPath, 'utf8'), { force });
  // Owner-only: .env holds keys. No effect on Windows, where file ACLs apply instead.
  chmodSync(envPath, 0o600);
  if (changed.length === 0) {
    process.stdout.write('.env already has every LiteLLM value; nothing changed\n');
    return;
  }
  writeFileSync(envPath, content);
  process.stdout.write(`Set in .env: ${changed.join(', ')}\n`);
  if (force) process.stdout.write('Keys replaced: reset the local LiteLLM database with `pnpm litellm:reset`.\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AI_ERROR_CODES } from '../../ai/contracts/index.js';
import { API_KEY_PATTERN, generateApiKey } from '../../common/api-key-format.js';
import { AI_ERROR_HTTP_STATUS } from './ai-http.js';
import { API_KEY_FORMAT, buildOpenApi, errorCatalog } from './openapi.js';

const FILE = path.resolve(import.meta.dirname, '../../../docs/contracts/openapi.json');
const render = () => `${JSON.stringify(buildOpenApi(), null, 2)}\n`;

// docs/contracts/openapi.json is the published contract of /v1/ai/* (ADR 0023). Regenerate it
// with `UPDATE_OPENAPI=1 pnpm vitest run src/data-plane/http/openapi.spec.ts` and review the diff:
// a change to it is a change to the public contract.
describe('OpenAPI contract for /v1/ai/*', () => {
  it('is up to date with the validators and error tables', () => {
    if (process.env.UPDATE_OPENAPI === '1') writeFileSync(FILE, render());
    expect(existsSync(FILE)).toBe(true);
    expect(readFileSync(FILE, 'utf8')).toBe(render());
  });

  it('lists every AI error code with its HTTP status', () => {
    const catalog = errorCatalog();
    for (const code of AI_ERROR_CODES) {
      expect(catalog).toContainEqual({ code: `ai_${code}`, status: AI_ERROR_HTTP_STATUS[code] });
    }
    expect(new Set(catalog.map((e) => e.code)).size).toBe(catalog.length);
  });

  it('documents the key format the platform issues and accepts', () => {
    expect(API_KEY_FORMAT).toBe(API_KEY_PATTERN.source.replace(/[()]/g, ''));
    expect(generateApiKey('prod').plaintext).toMatch(new RegExp(API_KEY_FORMAT));
  });

  it('describes both live routes and no other', () => {
    expect(Object.keys(buildOpenApi().paths as object)).toEqual(['/ai/invoke', '/ai/stream']);
  });
});

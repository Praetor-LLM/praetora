import { inspect } from 'node:util';
import { describe, it, expect } from 'vitest';
import { ConfigValidationError, INSECURE_DEVELOPMENT_ADMIN_KEY, loadConfig } from './config.schema.js';

describe('loadConfig', () => {
  const DB = { DATABASE_URL: 'postgres://app:x@localhost:5432/praetor' };
  const PORTKEY = {
    PORTKEY_INFERENCE_API_KEY: 'pk-test-fake-0000',
    PORTKEY_PROVISIONING_API_KEY: 'pk-test-fake-prov-0000',
    PORTKEY_WORKSPACE_ID: 'ws-test-1234',
    // Production also needs the admin encryption key (ADR 0020). Obviously fake, 32 bytes.
    ADMIN_ENCRYPTION_KEY: `${'A'.repeat(43)}=`,
  };

  it('applies safe defaults for local development', () => {
    expect(loadConfig({ ...DB })).toEqual({
      nodeEnv: 'development',
      platformEnvironment: 'local',
      host: '0.0.0.0',
      port: 3000,
      logLevel: 'info',
      httpBodyLimit: '1mb',
      readinessCheckTimeoutMs: 2000,
      databaseUrl: DB.DATABASE_URL,
      databasePoolMax: 10,
      databaseStatementTimeoutMs: 10_000,
      auditRetentionDays: 365,
      dataPlane: {
        compilePollMs: 5000,
        counterCacheMs: 1000,
        leaseGraceMs: 5000,
        leaseTtlMs: 60000,
        snapshotTtlMs: 30000,
        snapshotWaitMs: 2000,
        usageBatch: 100,
        usageFlushMs: 200,
        usageQueueLimit: 10000,
      },
      aiGateway: { kind: 'fake' },
      retrieval: { maxContentBytes: 700000 },
      jobs: {
        workerConcurrency: 2,
        pollIntervalMs: 1000,
        maxPayloadBytes: 10485760,
        maxQueuedPerProduct: 1000,
        maxQueuedBytesPerProduct: 268435456,
        runInApi: false,
      },
      telemetry: { endpoint: undefined, headers: undefined, serviceName: 'praetor-llm', metricIntervalMs: 60000 },
      redaction: {
        url: undefined,
        token: undefined,
        timeoutMs: 60000,
        scoreThreshold: 0.3,
        minOcrConfidence: 60,
        maxPages: 10,
      },
      inference: {
        maxAttempts: 3,
        maxRetriesPerRoute: 1,
        retryBaseDelayMs: 250,
        retryMaxDelayMs: 4000,
        rotationGraceMs: 120000,
      },
      trustProxyHops: 0,
      web: { maxPages: 5, maxPageBytes: 5 * 1024 * 1024, pageTimeoutMs: 15_000, contactUrl: undefined },
      admin: expect.objectContaining({
        insecureDevelopmentKey: true,
        sessionIdleMs: 30 * 60_000,
        sessionMaxMs: 12 * 3_600_000,
        stepUpMs: 10 * 60_000,
        cookieSecure: false,
        loginMaxPerIp: 20,
        loginWindowMs: 15 * 60_000,
        lockoutThreshold: 5,
        lockoutMs: 15 * 60_000,
        mfaIssuer: 'Praetor LLM',
      }),
    });
  });

  describe('platform administrators', () => {
    const prod = { ...DB, ...PORTKEY, NODE_ENV: 'production', PLATFORM_ENVIRONMENT: 'prod' };

    it('requires a real encryption key and secure cookies in production', () => {
      const { ADMIN_ENCRYPTION_KEY: _key, ...withoutKey } = prod;
      expect(() => loadConfig(withoutKey)).toThrow(/ADMIN_ENCRYPTION_KEY: is required/);
      expect(() => loadConfig({ ...prod, ADMIN_ENCRYPTION_KEY: INSECURE_DEVELOPMENT_ADMIN_KEY })).toThrow(
        /development key is not allowed/,
      );
      expect(() => loadConfig({ ...prod, ADMIN_COOKIE_SECURE: 'false' })).toThrow(/ADMIN_COOKIE_SECURE: must be true/);
      const config = loadConfig(prod);
      expect(config.admin.cookieSecure).toBe(true);
      expect(config.admin.insecureDevelopmentKey).toBe(false);
      expect(JSON.stringify(config.admin)).not.toContain(PORTKEY.ADMIN_ENCRYPTION_KEY);
    });

    it('rejects a malformed key without echoing it', () => {
      let message = '';
      try {
        loadConfig({ ...DB, ADMIN_ENCRYPTION_KEY: 'too-short-secret-value' });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(/ADMIN_ENCRYPTION_KEY: must be 32 random bytes/);
      expect(message).not.toContain('too-short-secret-value');
    });
  });

  it('parses explicit values', () => {
    const config = loadConfig({ ...DB, PORT: '8080', LOG_LEVEL: 'debug', PLATFORM_ENVIRONMENT: 'staging' });
    expect(config).toMatchObject({ port: 8080, logLevel: 'debug', platformEnvironment: 'staging' });
  });

  it('returns a frozen object', () => {
    expect(Object.isFrozen(loadConfig({ ...DB }))).toBe(true);
  });

  it('reports every invalid variable by name without echoing values', () => {
    const secretLooking = 'sk-test-fake-0000-should-not-appear';
    let error: unknown;
    try {
      loadConfig({ ...DB, PORT: secretLooking, LOG_LEVEL: secretLooking, HTTP_BODY_LIMIT: secretLooking });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigValidationError);
    const { message, problems } = error as ConfigValidationError;
    expect(problems.map((p) => p.split(':')[0])).toEqual(['PORT', 'LOG_LEVEL', 'HTTP_BODY_LIMIT']);
    expect(message).not.toContain(secretLooking);
    expect(message).toContain('.env.example');
  });

  it('requires an explicit platform environment in production', () => {
    expect(() => loadConfig({ ...DB, NODE_ENV: 'production' })).toThrow(
      /PLATFORM_ENVIRONMENT: is required when NODE_ENV=production/,
    );
    expect(
      loadConfig({ ...DB, ...PORTKEY, NODE_ENV: 'production', PLATFORM_ENVIRONMENT: 'prod' }).platformEnvironment,
    ).toBe('prod');
  });

  it('reports cross-variable rules together with per-variable errors', () => {
    expect(() => loadConfig({ ...DB, ...PORTKEY, NODE_ENV: 'production', PORT: 'abc' })).toThrow(
      expect.objectContaining({
        problems: [expect.stringMatching(/^PORT:/), 'PLATFORM_ENVIRONMENT: is required when NODE_ENV=production'],
      }),
    );
  });

  it('rejects out-of-range ports', () => {
    expect(() => loadConfig({ ...DB, PORT: '70000' })).toThrow(/PORT:/);
  });

  it('requires DATABASE_URL outside tests and never echoes it', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL: is required/);
    expect(loadConfig({ NODE_ENV: 'test' }).databaseUrl).toBeUndefined();
    const bad = 'mysql://user:hunter2@db/x';
    let message = '';
    try {
      loadConfig({ DATABASE_URL: bad });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/DATABASE_URL: must be a postgres/);
    expect(message).not.toContain('hunter2');
  });

  describe('AI gateway', () => {
    it('defaults to the fake gateway outside production and Portkey in production', () => {
      expect(loadConfig({ ...DB }).aiGateway).toEqual({ kind: 'fake' });
      const prod = loadConfig({ ...DB, ...PORTKEY, NODE_ENV: 'production', PLATFORM_ENVIRONMENT: 'prod' });
      expect(prod.aiGateway).toMatchObject({
        kind: 'portkey',
        baseUrl: 'https://api.portkey.ai/v1',
        requestTimeoutMs: 300_000,
      });
    });

    it('refuses the fake gateway in production and requires the inference key for Portkey', () => {
      const env = {
        ...DB,
        NODE_ENV: 'production',
        PLATFORM_ENVIRONMENT: 'prod',
        ADMIN_ENCRYPTION_KEY: PORTKEY.ADMIN_ENCRYPTION_KEY,
      };
      expect(() => loadConfig({ ...env, ...PORTKEY, AI_GATEWAY: 'fake' })).toThrow(/AI_GATEWAY: the fake gateway/);
      expect(() => loadConfig(env)).toThrow(
        expect.objectContaining({
          problems: [
            'PORTKEY_INFERENCE_API_KEY: is required when AI_GATEWAY=portkey',
            'PORTKEY_PROVISIONING_API_KEY: is required when AI_GATEWAY=portkey',
            'PORTKEY_WORKSPACE_ID: is required when AI_GATEWAY=portkey',
          ],
        }),
      );
      expect(() => loadConfig({ ...DB, ...PORTKEY, AI_GATEWAY: 'portkey', PORTKEY_INFERENCE_API_KEY: '' })).toThrow(
        /PORTKEY_INFERENCE_API_KEY: is required/,
      );
      expect(loadConfig({ ...DB, PORTKEY_INFERENCE_API_KEY: '' }).aiGateway).toEqual({ kind: 'fake' });
      // .env.example leaves the Portkey variables empty; the fake gateway must still start.
      expect(
        loadConfig({ ...DB, PORTKEY_INFERENCE_API_KEY: '', PORTKEY_PROVISIONING_API_KEY: '', PORTKEY_WORKSPACE_ID: '' })
          .aiGateway,
      ).toEqual({ kind: 'fake' });
      expect(() => loadConfig({ ...DB, ...PORTKEY, AI_GATEWAY: 'portkey', PORTKEY_WORKSPACE_ID: '' })).toThrow(
        /PORTKEY_WORKSPACE_ID: is required/,
      );
      expect(() => loadConfig({ ...DB, PORTKEY_WORKSPACE_ID: 'bad id!' })).toThrow(/PORTKEY_WORKSPACE_ID: must be/);
    });

    it('trims trailing slashes from the base URL and rejects non-HTTP URLs', () => {
      const config = loadConfig({
        ...DB,
        ...PORTKEY,
        AI_GATEWAY: 'portkey',
        PORTKEY_BASE_URL: 'http://localhost:8787/v1/',
      });
      expect(config.aiGateway).toMatchObject({ baseUrl: 'http://localhost:8787/v1' });
      expect(() => loadConfig({ ...DB, PORTKEY_BASE_URL: 'ftp://x' })).toThrow(/PORTKEY_BASE_URL/);
    });

    it('requires the redactor token when the redactor URL is set', () => {
      expect(() => loadConfig({ ...DB, REDACTOR_URL: 'http://redactor.internal:8080' })).toThrow(
        expect.objectContaining({ problems: ['REDACTOR_TOKEN: is required when REDACTOR_URL is set'] }),
      );
      const config = loadConfig({
        ...DB,
        REDACTOR_URL: 'http://redactor.internal:8080/',
        REDACTOR_TOKEN: 'test-token-0000',
      });
      expect(config.redaction.url).toBe('http://redactor.internal:8080');
      expect(String(config.redaction.token)).toBe('[REDACTED]');
    });

    it('wraps the inference key so it never serializes', () => {
      const config = loadConfig({ ...DB, ...PORTKEY, AI_GATEWAY: 'portkey' });
      expect(JSON.stringify(config)).not.toContain('pk-test-fake');
      expect(config.aiGateway).toMatchObject({ workspaceId: 'ws-test-1234' });
      expect(inspect(config, { depth: 5 })).not.toContain('pk-test-fake');
      expect(`${String(config.aiGateway.kind === 'portkey' && config.aiGateway.inferenceApiKey)}`).toBe('[REDACTED]');
      if (config.aiGateway.kind === 'portkey')
        expect(config.aiGateway.inferenceApiKey.reveal()).toBe('pk-test-fake-0000');
    });

    describe('LiteLLM (ADR 0024)', () => {
      const LITELLM = {
        LITELLM_BASE_URL: 'https://litellm.example.test/',
        LITELLM_INFERENCE_API_KEY: 'sk-litellm-test-fake-0000',
        LITELLM_PROVISIONING_API_KEY: 'sk-litellm-test-fake-admin-0000',
      };

      it('loads the LiteLLM gateway with a trimmed base URL and wrapped keys', () => {
        const config = loadConfig({ ...DB, ...LITELLM, AI_GATEWAY: 'litellm' });
        expect(config.aiGateway).toMatchObject({
          kind: 'litellm',
          baseUrl: 'https://litellm.example.test',
          requestTimeoutMs: 300_000,
        });
        expect(JSON.stringify(config)).not.toContain('sk-litellm-test-fake');
        expect(inspect(config, { depth: 5 })).not.toContain('sk-litellm-test-fake');
        if (config.aiGateway.kind !== 'litellm') return expect.fail('expected the LiteLLM gateway');
        expect(String(config.aiGateway.inferenceApiKey)).toBe('[REDACTED]');
        expect(config.aiGateway.inferenceApiKey.reveal()).toBe(LITELLM.LITELLM_INFERENCE_API_KEY);
        expect(config.aiGateway.provisioningApiKey.reveal()).toBe(LITELLM.LITELLM_PROVISIONING_API_KEY);
      });

      it('is allowed in production and needs no Portkey variables', () => {
        const config = loadConfig({
          ...DB,
          ...LITELLM,
          AI_GATEWAY: 'litellm',
          NODE_ENV: 'production',
          PLATFORM_ENVIRONMENT: 'prod',
          ADMIN_ENCRYPTION_KEY: PORTKEY.ADMIN_ENCRYPTION_KEY,
        });
        expect(config.aiGateway.kind).toBe('litellm');
      });

      it('requires the base URL and both keys, naming variables but never values', () => {
        expect(() => loadConfig({ ...DB, AI_GATEWAY: 'litellm' })).toThrow(
          expect.objectContaining({
            problems: [
              'LITELLM_BASE_URL: is required when AI_GATEWAY=litellm',
              'LITELLM_INFERENCE_API_KEY: is required when AI_GATEWAY=litellm',
              'LITELLM_PROVISIONING_API_KEY: is required when AI_GATEWAY=litellm',
            ],
          }),
        );
        let message = '';
        try {
          loadConfig({ ...DB, ...LITELLM, AI_GATEWAY: 'litellm', LITELLM_PROVISIONING_API_KEY: '' });
        } catch (e) {
          message = (e as Error).message;
        }
        expect(message).toMatch(/LITELLM_PROVISIONING_API_KEY: is required/);
        expect(message).not.toContain('sk-litellm-test-fake');
      });

      it('rejects non-HTTP base URLs and tolerates empty LiteLLM variables for other gateways', () => {
        expect(() => loadConfig({ ...DB, ...LITELLM, AI_GATEWAY: 'litellm', LITELLM_BASE_URL: 'ftp://x' })).toThrow(
          /LITELLM_BASE_URL/,
        );
        // .env.example leaves the LiteLLM variables empty.
        const empty = { LITELLM_BASE_URL: '', LITELLM_INFERENCE_API_KEY: '', LITELLM_PROVISIONING_API_KEY: '' };
        expect(loadConfig({ ...DB, ...empty }).aiGateway).toEqual({ kind: 'fake' });
        expect(loadConfig({ ...DB, ...PORTKEY, ...empty, AI_GATEWAY: 'portkey' }).aiGateway.kind).toBe('portkey');
      });

      it('keeps Portkey as the production default when AI_GATEWAY is unset', () => {
        const config = loadConfig({
          ...DB,
          ...PORTKEY,
          ...LITELLM,
          NODE_ENV: 'production',
          PLATFORM_ENVIRONMENT: 'prod',
        });
        expect(config.aiGateway.kind).toBe('portkey');
      });
    });
  });
});

// @ts-check
import path from 'node:path';
import eslint from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

// ADR 0004: each gateway adapter stays inside its own src/gateway/<name> (Portkey, LiteLLM per
// ADR 0024). Nothing else may import them.
// One project service serves the whole lint run, so every block must pass the same options.
const projectService = { allowDefaultProject: ['vitest.config.ts', 'drizzle.config.ts'] };

const gatewayAdapterBoundary = {
  patterns: [
    {
      group: ['**/gateway/portkey', '**/gateway/portkey/**', 'portkey-ai', 'portkey-ai/**'],
      message: 'Portkey is internal to src/gateway/portkey (ADR 0004). Depend on the GatewayAdapter port instead.',
    },
    {
      group: ['**/gateway/litellm', '**/gateway/litellm/**', 'litellm', 'litellm/**'],
      message: 'LiteLLM is internal to src/gateway/litellm (ADR 0024). Depend on the GatewayAdapter port instead.',
    },
  ],
};

// ADR 0023: the data plane (src/data-plane/**) depends only on its three ports and a few
// language-neutral primitives, so it can run as its own process or be rewritten in another
// language. Imports are checked against an allowlist of repository paths and packages; anything
// else (management modules, other modules' internals) fails the lint. core/ and contracts/ are
// stricter: no framework, database or gateway runtime code.
const DATA_PLANE_SHARED = [
  'src/ai/contracts/', // public AI contracts (types, schemas, errors)
  'src/common/tenancy-primitives.ts',
  'src/common/api-key-format.ts',
  'src/common/tenant-claims.ts',
  'src/observability/telemetry/telemetry.ts',
];
const DATA_PLANE_LAYERS = [
  {
    dirs: ['src/data-plane/core/', 'src/data-plane/contracts/'],
    paths: ['src/data-plane/core/', 'src/data-plane/contracts/', ...DATA_PLANE_SHARED],
    // Gateway types only (the GatewayClient port is defined over them).
    typeOnlyPaths: ['src/gateway/index.ts'],
    packages: ['node:crypto', 'node:timers/promises', 'zod'],
  },
  {
    dirs: ['src/data-plane/'],
    paths: [
      'src/data-plane/',
      ...DATA_PLANE_SHARED,
      'src/gateway/index.ts', // port 2: the gateway adapter (Portkey or LiteLLM)
      'src/database/index.ts', // ports 1 and 3: Postgres
      'src/database/owner-scope.ts',
      'src/tenancy/tenancy.schema.ts', // foreign keys from data-plane.schema.ts only
      'src/config/index.ts',
      'src/common/http/',
      'src/common/auth/data-plane-route.decorator.ts',
    ],
    typeOnlyPaths: [],
    packages: ['node:', '@nestjs/common', '@nestjs/core', 'fastify', 'drizzle-orm', 'zod'],
  },
];

const dataPlaneBoundary = {
  meta: { type: 'problem', schema: [] },
  create(context) {
    const file = path.relative(context.cwd, context.filename).split(path.sep).join('/');
    if (!file.startsWith('src/data-plane/') || /\.spec\.ts$/.test(file)) return {};
    const layer = DATA_PLANE_LAYERS.find((l) => l.dirs.some((d) => file.startsWith(d)));
    const check = (node, source, typeOnly) => {
      if (typeof source !== 'string') return;
      if (!source.startsWith('.')) {
        const ok = layer.packages.some((p) => source === p || source.startsWith(p.endsWith(':') ? p : `${p}/`));
        if (!ok) context.report({ node, message: `Data plane (ADR 0023) must not import package "${source}" here.` });
        return;
      }
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), source)).replace(/\.js$/, '.ts');
      const allowed =
        layer.paths.some((p) => (p.endsWith('/') ? target.startsWith(p) : target === p)) ||
        (typeOnly && layer.typeOnlyPaths.includes(target));
      if (!allowed) {
        context.report({
          node,
          message: `Data plane (ADR 0023) must not import "${target}". It depends only on its ports (snapshot reader, gateway client, usage ledger) and the shared primitives.`,
        });
      }
    };
    const typeOnly = (node) =>
      node.importKind === 'type' ||
      (node.specifiers?.length > 0 && node.specifiers.every((s) => s.importKind === 'type' || s.exportKind === 'type'));
    return {
      ImportDeclaration: (node) => check(node, node.source.value, typeOnly(node)),
      ExportNamedDeclaration: (node) => node.source && check(node, node.source.value, node.exportKind === 'type'),
      ExportAllDeclaration: (node) => check(node, node.source.value, node.exportKind === 'type'),
      ImportExpression: (node) => check(node, node.source.type === 'Literal' ? node.source.value : '<dynamic>', false),
    };
  },
};
const praetorPlugin = { rules: { 'data-plane-boundary': dataPlaneBoundary } };

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'console/dist/**',
      'coverage/**',
      'node_modules/**',
      // Vendored third-party skill, kept byte-identical to upstream (see its UPSTREAM.md).
      '{.agents,.claude,.cursor}/skills/security-audit/**',
    ],
  },
  eslint.configs.recommended,
  {
    files: ['**/*.ts'],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService,
        tsconfigRootDir: import.meta.dirname,
      },
      globals: { ...globals.node },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/no-floating-promises': 'error',
      'no-console': 'error',
      'no-restricted-imports': ['error', gatewayAdapterBoundary],
    },
  },
  {
    files: ['src/data-plane/**/*.ts'],
    plugins: { praetor: praetorPlugin },
    rules: { 'praetor/data-plane-boundary': 'error' },
  },
  {
    // Web console (ADR 0019): browser code with React hooks rules, type-checked against
    // console/tsconfig.json.
    files: ['console/**/*.{ts,tsx}'],
    extends: [tseslint.configs.recommendedTypeChecked, reactHooks.configs.flat.recommended],
    languageOptions: {
      parserOptions: {
        projectService,
        tsconfigRootDir: import.meta.dirname,
      },
      globals: { ...globals.browser },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/no-floating-promises': 'error',
      'no-console': 'error',
      // The console talks to the platform API only; nothing gateway-specific belongs here.
      'no-restricted-imports': ['error', gatewayAdapterBoundary],
      'no-restricted-syntax': [
        'error',
        {
          selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']",
          message: 'Render platform data as text. Never inject HTML (ADR 0019).',
        },
      ],
    },
  },
  {
    files: ['console/**/*.test.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/unbound-method': 'off',
      '@typescript-eslint/require-await': 'off',
    },
  },
  {
    files: ['src/gateway/**/*.ts'],
    rules: { 'no-restricted-imports': 'off' },
  },
  {
    files: ['**/*.spec.ts', 'test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/unbound-method': 'off',
    },
  },
  {
    files: ['**/*.mjs'],
    languageOptions: { globals: { ...globals.node } },
    rules: { 'no-console': 'off' },
  },
  prettier,
);

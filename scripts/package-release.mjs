// Stage only compiled files and migration assets. Never copy a checkout or its environment.
import { execFileSync } from 'node:child_process';
import { cpSync, readFileSync, mkdirSync, mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { build } from 'vite';
import { createHash } from 'node:crypto';
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const { version } = pkg;
const dest = resolve(process.env.RELEASE_DIR ?? 'dist/releases');
mkdirSync(dest, { recursive: true });
mkdirSync('dist', { recursive: true });
const staging = mkdtempSync(resolve('dist', '.stage-'));
const compiler = resolve('node_modules/.bin/tsc');
const artifacts = {};
function pack(name, manifest) {
  const dir = join(staging, name);
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) cpSync(file, join(dir, file));
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: '@praetora/' + name, version, type: 'module', license: pkg.license, ...manifest }, null, 2),
  );
  for (const entry of Object.values(manifest.exports)) {
    for (const file of typeof entry === 'string' ? [entry] : Object.values(entry))
      if (!existsSync(join(dir, file))) throw new Error('Missing export ' + file);
  }
  const archive = execFileSync('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', dest], {
    cwd: dir,
    encoding: 'utf8',
  }).trim();
  artifacts[archive] = createHash('sha256')
    .update(readFileSync(join(dest, archive)))
    .digest('hex');
}
const entry = (path) => ({ types: './' + path + '.d.ts', import: './' + path + '.js' });
const core = join(staging, 'core');
execFileSync(
  compiler,
  ['-p', 'tsconfig.build.json', '--declaration', '--sourceMap', 'false', '--outDir', join(core, 'dist')],
  { stdio: 'inherit' },
);
cpSync('drizzle', join(core, 'drizzle'), { recursive: true, filter: (path) => !path.endsWith('_snapshot.json') });
pack('core', {
  engines: pkg.engines,
  dependencies: pkg.dependencies,
  exports: {
    '.': entry('dist/host-v1'),
    './migrations': entry('dist/database/migrate'),
    './worker': entry('dist/worker-host'),
    './testing': entry('dist/testing'),
  },
});
const out = join(staging, 'console');
await build({
  root: resolve('console'),
  configFile: false,
  oxc: { jsx: { runtime: 'automatic' } },
  build: {
    outDir: out,
    lib: {
      entry: resolve('console/src/host-v1.ts'),
      formats: ['es'],
      fileName: () => 'index.js',
      cssFileName: 'style',
    },
    rolldownOptions: { external: /^(react|react-dom|react-router)(\/|$)/ },
  },
});
const config = join(staging, 'types.json');
writeFileSync(
  config,
  JSON.stringify({
    extends: resolve('console/tsconfig.json'),
    include: [resolve('console/src/host-v1.ts'), resolve('console/src/**/*.d.ts')],
    compilerOptions: {
      noEmit: false,
      emitDeclarationOnly: true,
      declaration: true,
      rootDir: resolve('console/src'),
      outDir: out,
    },
  }),
);
execFileSync(compiler, ['-p', config], { stdio: 'inherit' });
writeFileSync(join(out, 'styles.css.d.ts'), 'export {};\n');
pack('console', {
  peerDependencies: { react: '^19.3.1', 'react-dom': '^19.3.1', 'react-router': '^8.5.1' },
  exports: { '.': { types: './host-v1.d.ts', import: './index.js' }, './style.css': './style.css' },
});
writeFileSync(join(dest, version + '.json'), JSON.stringify(artifacts, null, 2) + '\n');
console.log(artifacts);

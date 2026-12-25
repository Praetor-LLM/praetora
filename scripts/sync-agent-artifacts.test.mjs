import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildArtifacts, parseFrontmatter, syncArtifacts } from './sync-agent-artifacts.mjs';

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'agent-artifacts-'));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const sources = {
  '.agents/rules/always.md': '---\ndescription: Always on\nalwaysApply: true\n---\n\n# Always\n',
  '.agents/rules/scoped.md':
    '---\ndescription: Scoped\nglobs:\n  - src/**\n  - test/**\nalwaysApply: false\n---\n\n# Scoped\n',
  '.agents/skills/demo/SKILL.md': '---\nname: demo\ndescription: Demo skill\n---\n\n# Demo\n',
  '.agents/commands/do-it.md': '---\ndescription: Do it\nargument-hint: X\n---\n\nDo $ARGUMENTS\n',
};

test('parses frontmatter scalars, booleans and lists', () => {
  const { data, body } = parseFrontmatter(sources['.agents/rules/scoped.md']);
  assert.deepEqual(data, { description: 'Scoped', globs: ['src/**', 'test/**'], alwaysApply: false });
  assert.equal(body, '\n# Scoped\n');
});

test('maps rules to Cursor and Claude metadata formats', () => {
  const out = buildArtifacts(fixture(sources));
  assert.match(out.get('.cursor/rules/always.mdc'), /^---\ndescription: Always on\nglobs: \nalwaysApply: true\n---\n/);
  assert.match(out.get('.claude/rules/always.md'), /^<!-- GENERATED/);
  assert.match(out.get('.cursor/rules/scoped.mdc'), /globs: src\/\*\*,test\/\*\*\nalwaysApply: false/);
  assert.match(out.get('.claude/rules/scoped.md'), /^---\npaths:\n {2}- "src\/\*\*"\n {2}- "test\/\*\*"\n---\n/);
});

test('copies skills identically and strips command frontmatter for Cursor', () => {
  const out = buildArtifacts(fixture(sources));
  assert.equal(out.get('.cursor/skills/demo/SKILL.md'), out.get('.claude/skills/demo/SKILL.md'));
  assert.match(out.get('.claude/skills/demo/SKILL.md'), /^---\nname: demo\n/);
  assert.match(out.get('.claude/commands/do-it.md'), /^---\ndescription: Do it\n/);
  assert.match(out.get('.cursor/commands/do-it.md'), /^<!-- GENERATED[^\n]*\n\nDo \$ARGUMENTS\n$/);
});

test('check passes after sync and detects edits, missing and stale files', () => {
  const root = fixture(sources);
  assert.ok(syncArtifacts(root, { check: true }).some((p) => p.startsWith('missing:')));
  assert.deepEqual(syncArtifacts(root), []);
  assert.deepEqual(syncArtifacts(root, { check: true }), []);

  writeFileSync(join(root, '.claude/rules/always.md'), 'hand edit');
  assert.deepEqual(syncArtifacts(root, { check: true }), ['out of date: .claude/rules/always.md']);
  syncArtifacts(root);

  const stale = join(root, '.cursor/commands/old.md');
  writeFileSync(stale, readFileSync(join(root, '.cursor/commands/do-it.md'), 'utf8'));
  assert.deepEqual(syncArtifacts(root, { check: true }), ['stale generated file: .cursor/commands/old.md']);
  assert.deepEqual(syncArtifacts(root), []);
  assert.equal(existsSync(stale), false);
});

test('never deletes hand-written files in generated directories', () => {
  const root = fixture({ ...sources, '.claude/commands/mine.md': 'hand written' });
  assert.deepEqual(syncArtifacts(root), [
    'unmanaged file in generated directory (move it to .agents/): .claude/commands/mine.md',
  ]);
  assert.equal(readFileSync(join(root, '.claude/commands/mine.md'), 'utf8'), 'hand written');
});

test('rejects invalid sources', () => {
  assert.throws(
    () => buildArtifacts(fixture({ '.agents/rules/bad.md': '---\ndescription: x\n---\nbody' })),
    /alwaysApply: true or list globs/,
  );
  assert.throws(
    () => buildArtifacts(fixture({ '.agents/skills/a/SKILL.md': '---\nname: b\ndescription: x\n---\n' })),
    /must match its directory/,
  );
});

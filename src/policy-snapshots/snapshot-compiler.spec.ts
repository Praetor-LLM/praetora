import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config/index.js';
import { type DatabaseConnection } from '../database/index.js';
import { ModelCatalog } from '../model-policy/index.js';
import { SnapshotCompiler } from './snapshot-compiler.js';

function compilerFailingOnceWith(cause: object) {
  const transaction = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(new Error('Failed query', { cause }))
    .mockResolvedValue(undefined);
  const notify = vi.fn(() => Promise.resolve());
  const connection = { db: { transaction }, notify } as unknown as DatabaseConnection;
  const compiler = new SnapshotCompiler(connection, new ModelCatalog(), loadConfig({ NODE_ENV: 'test' }));
  return { compiler, transaction, notify };
}

describe('SnapshotCompiler conflicts', () => {
  it.each([
    ['a serialization failure', { code: '40001' }],
    ['a concurrent first compile', { code: '23505', constraint: 'policy_snapshots_pk' }],
  ])('retries after %s', async (_name, cause) => {
    const { compiler, transaction, notify } = compilerFailingOnceWith(cause);
    await compiler.compileProduct('p1');
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledOnce();
  });

  it('does not retry other unique violations', async () => {
    const { compiler, transaction } = compilerFailingOnceWith({ code: '23505', constraint: 'other' });
    await expect(compiler.compileProduct('p1')).rejects.toThrow('Failed query');
    expect(transaction).toHaveBeenCalledOnce();
  });
});

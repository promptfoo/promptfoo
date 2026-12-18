import { beforeAll, describe, expect, it } from 'vitest';
import { runDbMigrations } from '../../src/migrate';
import ModelAudit from '../../src/models/modelAudit';

describe('model audit identity persistence', () => {
  beforeAll(async () => {
    await runDbMigrations();
  });

  it('atomically reuses unversioned content while preserving the indexed revision', async () => {
    const identity = {
      modelId: 'fixture/model',
      modelPath: 'hf://fixture/model',
      contentHash: 'same-content',
    };
    const original = new ModelAudit({
      ...identity,
      createdAt: Date.now() - 1000,
      revisionSha: 'original-revision',
      results: { files_scanned: 1 },
    });
    await original.save();

    const [first, second] = await Promise.all(
      [2, 3].map((filesScanned) =>
        ModelAudit.create({
          ...identity,
          revisionSha: null,
          reuseUnversionedContent: true,
          results: { files_scanned: filesScanned },
        }),
      ),
    );

    expect(first.id).toBe(second.id);
    expect(first.id).not.toBe(original.id);
    expect(await ModelAudit.findById(first.id)).toMatchObject({
      revisionSha: null,
      contentHash: identity.contentHash,
    });
    expect(
      await ModelAudit.findByRevision(identity.modelId, original.revisionSha, identity.contentHash),
    ).toMatchObject({
      id: original.id,
      revisionSha: 'original-revision',
      results: { files_scanned: 1 },
    });
  });
});

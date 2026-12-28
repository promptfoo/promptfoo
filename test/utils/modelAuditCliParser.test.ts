import { expect, it } from 'vitest';
import { parseModelAuditArgs } from '../../src/util/modelAuditCliParser';

it('omits disabled switches and leaves caching enabled for API callers', () => {
  expect(
    parseModelAuditArgs(['model.pkl'], {
      verbose: false,
      quiet: false,
      strict: false,
      progress: false,
      dryRun: false,
      stream: false,
      cache: true,
    }),
  ).toEqual(['scan', 'model.pkl']);
});

it('accepts sizes from bytes through terabytes, including decimal and spaced units', () => {
  for (const maxSize of ['1024B', '100KB', '500MB', ' 1GB ', '2.5 TB']) {
    expect(() => parseModelAuditArgs(['model.pkl'], { maxSize })).not.toThrow();
  }
});

import { describe, expect, it } from 'vitest';
import { parseImportFile } from '../../src/importers/parse';

describe('parseImportFile', () => {
  it.each([
    ['pretty-printed', JSON.stringify({ evalId: 'eval-1', results: { results: [] } }, null, 2)],
    ['minified', JSON.stringify({ evalId: 'eval-1', results: { results: [] } })],
  ])('imports a %s Promptfoo eval JSON export with a UTF-8 BOM', (_format, exportJson) => {
    expect(parseImportFile(`\uFEFF${exportJson}`)).toEqual({
      source: 'promptfoo-json',
      evalData: { evalId: 'eval-1', results: { results: [] } },
    });
  });

  it('still imports a Promptfoo eval JSON export without a BOM', () => {
    expect(parseImportFile('{"evalId":"eval-1"}')).toEqual({
      source: 'promptfoo-json',
      evalData: { evalId: 'eval-1' },
    });
  });
});

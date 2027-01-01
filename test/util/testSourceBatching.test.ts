import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveConfigs } from '../../src/util/config/load';
import { readTests } from '../../src/util/testCaseReader';
import { createTempDir, removeTempDir } from './utils';

describe('large test source loading', () => {
  const rowCount = 150_000;
  let directory: string;

  beforeAll(() => {
    directory = createTempDir();
    const rows = Array.from({ length: rowCount }, (_, index) => ({ description: `row ${index}` }));
    writeFileSync(path.join(directory, 'large.json'), JSON.stringify(rows));
    writeFileSync(path.join(directory, 'small.json'), JSON.stringify(rows.slice(0, 3)));
    writeFileSync(
      path.join(directory, 'large.jsonl'),
      rows.map((row) => JSON.stringify(row)).join('\n'),
    );
    writeFileSync(
      path.join(directory, 'generator.cjs'),
      `module.exports = () => Array.from({ length: ${rowCount} }, (_, index) => ({ description: 'row ' + index }));`,
    );
  });

  afterAll(() => removeTempDir(directory));

  it('reads a large JSON source between other files without changing row order', async () => {
    const result = await readTests(['small.json', 'large.json', 'small.json'], directory);
    expect(result).toHaveLength(rowCount + 6);
    expect(result[0].description).toBe('row 0');
    expect(result[2].description).toBe('row 2');
    expect(result[3].description).toBe('row 0');
    expect(result[rowCount + 2].description).toBe(`row ${rowCount - 1}`);
    expect(result[rowCount + 3].description).toBe('row 0');
    expect(result.at(-1)?.description).toBe('row 2');
  });

  it.each(['large.jsonl', 'generator.cjs', { path: 'large.json' }])(
    'reads a large source %j in an array',
    async (source) => {
      const result = await readTests([source], directory);
      expect(result).toHaveLength(rowCount);
      expect(result.at(-1)?.description).toBe(`row ${rowCount - 1}`);
    },
  );

  it('resolves a configuration with a large scalar JSON test source', async () => {
    const config = path.join(directory, 'promptfooconfig.json');
    writeFileSync(
      config,
      JSON.stringify({ providers: ['echo'], prompts: ['hello'], tests: 'large.json' }),
    );
    const result = await resolveConfigs({ config: [config] }, {});
    expect(result.testSuite.tests).toHaveLength(rowCount);
  });
});

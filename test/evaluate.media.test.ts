import { readdirSync } from 'node:fs';

import { expect, it, vi } from 'vitest';
import { closeDbIfOpen } from '../src/database';
import { evaluate } from '../src/node/evaluate';
import { setConfigDirectoryPath } from '../src/util/config/manage';
import { createTempDir, removeTempDir } from './util/utils';

vi.mock('../src/telemetry');

it('keeps media inline without creating SQLite files for an in-memory evaluation', async () => {
  const dir = createTempDir();
  const data = Buffer.alloc(2048).toString('base64');
  const response = { output: `data:image/png;base64,${data}`, audio: { data, format: 'wav' } };

  setConfigDirectoryPath(dir);
  vi.stubEnv('IS_TESTING', 'false'); // Exercise file-backed SQLite rather than the test database.
  try {
    const record = await evaluate(
      {
        prompts: ['media'],
        providers: [{ id: () => 'local-media', callApi: async () => response }],
        tests: [{ vars: {} }],
        writeLatestResults: false,
      },
      { cache: false },
    );

    const { results } = await record.toEvaluateSummary();
    expect(results[0]).toMatchObject({ success: true, response });
    expect(readdirSync(dir).filter((name) => name.startsWith('promptfoo.db'))).toEqual([]);
  } finally {
    await closeDbIfOpen();
    vi.unstubAllEnvs();
    setConfigDirectoryPath(undefined);
    removeTempDir(dir);
  }
});

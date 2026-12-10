import { utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../../util/utils';
import { mcpSession } from '../session';

const debug = 'promptfoo-debug-recent.log';
const error = 'promptfoo-error-older.log';
describe('MCP log tools', () => {
  const session = mcpSession();
  let dir: string;
  beforeEach(() => {
    dir = createTempDir();
    const restore = mockProcessEnv({ PROMPTFOO_LOG_DIR: dir });
    return () => {
      restore();
      removeTempDir(dir);
    };
  });
  function seed() {
    writeFileSync(join(dir, error), 'old error\n');
    utimesSync(join(dir, error), 123, 123);
    writeFileSync(join(dir, debug), 'start\n[INFO] request\nError 42\nfinish\n');
    writeFileSync(join(dir, 'unrelated.log'), 'unrelated');
  }

  it('paginates logs by recency and filters before counting', async () => {
    seed();
    const list = await session.call('list_logs', { page: 2, pageSize: 1 });
    expect(list.logs).toMatchObject([
      { name: error, path: join(dir, error), type: 'error', size: 10 },
    ]);
    expect(list.pagination).toEqual({
      page: 2,
      pageSize: 1,
      totalItems: 2,
      totalPages: 2,
      hasNextPage: false,
      hasPreviousPage: true,
    });
    expect(list.summary).toMatchObject({
      logDirectory: dir,
      debugFiles: 1,
      errorFiles: 1,
      totalFiles: 2,
    });
    expect(await session.call('list_logs', { type: 'debug' })).toMatchObject({
      logs: [{ name: debug }],
      summary: { totalFiles: 1, errorFiles: 0 },
    });
  });

  it('reads the tail of the newest log, or the head or another file on request', async () => {
    seed();
    expect(await session.call('read_logs', { lines: 2 })).toMatchObject({
      file: { name: debug },
      content: 'Error 42\nfinish',
      metadata: { linesReturned: 2, readMode: 'tail', truncated: true },
    });
    expect(await session.call('read_logs', { lines: 1, head: true })).toMatchObject({
      content: 'start',
      metadata: { readMode: 'head' },
    });
    expect(await session.call('read_logs', { file: 'older' })).toMatchObject({
      file: { name: error },
      content: 'old error',
    });
    expect(await session.call('read_logs', { type: 'error' })).toMatchObject({
      file: { name: error },
    });
    expect(await session.error('read_logs', { file: join(dir, 'unrelated.log') })).toContain(
      'Log file not found',
    );
  });

  it.each([
    ['^error \\d+$', 'Error 42'],
    ['[info', '[INFO] request'],
  ])('applies case-insensitive grep %s with a literal fallback', async (grep, expected) => {
    seed();
    expect(await session.call('read_logs', { grep })).toMatchObject({
      content: expected,
      metadata: { linesReturned: 1, grepPattern: grep },
    });
  });

  it('reports an empty directory and missing error log', async () => {
    expect(await session.call('list_logs')).toMatchObject({
      logs: [],
      summary: { totalFiles: 0 },
      pagination: { totalPages: 0 },
    });
    expect(await session.error('read_logs', { type: 'error' })).toContain(
      'No error log files found',
    );
  });
});

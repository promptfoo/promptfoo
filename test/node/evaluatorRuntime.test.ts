import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { nodeEvaluatorRuntime } from '../../src/node/evaluatorRuntime';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

import type { TestSuite } from '../../src/types/index';

describe('nodeEvaluatorRuntime', () => {
  afterEach(() => vi.clearAllMocks());

  it.each([
    {
      name: 'ignores credentials from a previous evaluation',
      disabled: false,
      processValue: undefined,
      expected: '{{ env.TEMPO_TOKEN }}',
    },
    {
      name: 'allows explicitly permitted process environment credentials',
      disabled: false,
      processValue: 'current-process-secret',
      expected: 'current-process-secret',
    },
    {
      name: 'respects disabled process environment access',
      disabled: true,
      processValue: 'current-process-secret',
      expected: '{{ env.TEMPO_TOKEN }}',
    },
  ])(
    '$name during programmatic trace-provider resolution',
    ({ disabled, processValue, expected }) => {
      const previousConfig = cliState.config;
      const restoreEnvironment = mockProcessEnv({
        PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: disabled ? 'true' : 'false',
        PROMPTFOO_SELF_HOSTED: 'false',
        TEMPO_TOKEN: processValue,
      });
      cliState.config = {
        env: { TEMPO_TOKEN: 'previous-evaluation-secret' } as NonNullable<TestSuite['env']>,
      };

      try {
        const suite: TestSuite = {
          providers: [],
          prompts: [],
          tracing: {
            enabled: true,
            provider: {
              id: 'tempo',
              endpoint: 'https://tempo.example.com',
              auth: { token: '{{ env.TEMPO_TOKEN }}' },
            },
          },
        };

        const resolved = nodeEvaluatorRuntime.resolveRuntimeTestSuite!(suite);

        expect(resolved.tracing?.provider?.auth?.token).toBe(expected);
        expect(JSON.stringify(resolved.tracing)).not.toContain('previous-evaluation-secret');
      } finally {
        cliState.config = previousConfig;
        restoreEnvironment();
      }
    },
  );

  it('truncates then appends both JSONL files, leaving CSV for its own exporter', async () => {
    const directory = createTempDir();
    try {
      const paths = ['one.jsonl', 'two.JSONL'].map((name) => path.join(directory, name));
      const csv = path.join(directory, 'other.csv');
      for (const file of [...paths, csv]) {
        fs.writeFileSync(file, 'stale\n');
      }
      async function write(output: string, append: boolean) {
        const writers = nodeEvaluatorRuntime.createResultWriters([...paths, csv], { append });
        try {
          for (const writer of writers) {
            await writer.write({ output });
          }
        } finally {
          await Promise.all(writers.map((writer) => writer.close()));
        }
      }
      await write('first', false);
      await write('second', true);
      for (const file of paths) {
        const rows = fs
          .readFileSync(file, 'utf8')
          .trim()
          .split(/\r?\n/)
          .map((line) => JSON.parse(line));
        expect(rows).toEqual([{ output: 'first' }, { output: 'second' }]);
      }
      expect(fs.readFileSync(csv, 'utf8')).toBe('stale\n');
    } finally {
      removeTempDir(directory);
    }
  });
});

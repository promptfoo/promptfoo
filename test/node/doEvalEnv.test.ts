import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getEnvOverrides, getEnvString, isTelemetryDisabled } from '../../src/envars';
import { doEval } from '../../src/node/doEval';
import telemetry from '../../src/telemetry';
import { getEvalConfigFromCloud } from '../../src/util/cloud';
import { mockProcessEnv } from '../util/utils';

vi.mock('../../src/util/cloud', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/util/cloud')>()),
  getEvalConfigFromCloud: vi.fn(),
}));

describe('doEval environment files', () => {
  let tempDir: string;
  let restoreEnv: () => void;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-do-eval-env-'));
    restoreEnv = mockProcessEnv({
      PROMPTFOO_REVIEW_ENV_PROBE: 'host',
      PROMPTFOO_DISABLE_TELEMETRY: 'true',
      PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: 'false',
    });
  });

  afterEach(() => {
    vi.resetAllMocks();
    restoreEnv();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('isolates overlapping env files before cloud loading, provider loading, and evaluation', async () => {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    let arrived = 0;
    const loadedEnv: (string | undefined)[] = [];
    vi.mocked(getEvalConfigFromCloud).mockImplementation(async () => {
      if (++arrived === 2) {
        release();
      }
      await ready;
      loadedEnv.push(getEnvString('PROMPTFOO_REVIEW_ENV_PROBE'));
      return {
        prompts: ['{{env.PROMPTFOO_REVIEW_ENV_PROBE}}'],
        providers: ['echo'],
        tests: [{ vars: {} }],
      };
    });

    const outputs = await Promise.all(
      ['first', 'second'].map(async (value) => {
        const envPath = path.join(tempDir, `${value}.env`);
        fs.writeFileSync(envPath, `PROMPTFOO_REVIEW_ENV_PROBE=${value}\n`);
        const evaluation = await doEval(
          {
            config: ['11111111-1111-4111-8111-111111111111'],
            envPath: [envPath],
            write: false,
            share: false,
            table: false,
            progressBar: false,
          },
          {},
          undefined,
          { eventSource: 'mcp', cache: false },
        );
        const [row] = await evaluation.getResults();
        expect(row.success).toBe(true);
        return row.response?.output;
      }),
    );

    expect(loadedEnv.sort()).toEqual(['first', 'second']);
    expect(outputs).toEqual(['first', 'second']);
    expect(process.env.PROMPTFOO_REVIEW_ENV_PROBE).toBe('host');
  });

  it.each(['invocation', 'configuration'] as const)(
    'retains CLI %s file restrictions alongside suite overrides',
    async (source) => {
      const envPath = path.join(tempDir, 'cli.env');
      fs.writeFileSync(envPath, 'IS_TESTING=true\n');
      const evaluation = await doEval(
        {
          ...(source === 'invocation' ? { envPath: [envPath] } : {}),
          write: false,
          share: false,
          table: false,
          progressBar: false,
        },
        {
          prompts: ['fixture'],
          providers: [
            async () => ({
              output: JSON.stringify({
                file: getEnvOverrides('file')?.IS_TESTING,
                effective: getEnvString('IS_TESTING'),
              }),
            }),
          ],
          tests: [{ vars: {} }],
          env: { IS_TESTING: 'false' },
          ...(source === 'configuration' ? { commandLineOptions: { envPath: [envPath] } } : {}),
        },
        undefined,
        { eventSource: 'cli', cache: false },
      );
      const [row] = await evaluation.getResults();
      expect(row.success).toBe(true);
      expect(JSON.parse(row.response?.output as string)).toEqual({
        file: 'true',
        effective: 'false',
      });
      expect(process.env.IS_TESTING).toBe('true');
    },
  );

  it.each(['suite', 'configuration-file', 'operator'] as const)(
    'applies the %s opt-out before recording evaluation events',
    async (source) => {
      const operator = source === 'operator';
      const restoreTelemetryEnv = mockProcessEnv({ PROMPTFOO_DISABLE_TELEMETRY: String(operator) });
      const envPath = path.join(tempDir, 'telemetry.env');
      fs.writeFileSync(envPath, `PROMPTFOO_DISABLE_TELEMETRY=${!operator}\n`);
      const recordedFlags: boolean[] = [];
      const record = vi.spyOn(telemetry, 'record').mockImplementation((event, properties) => {
        if (
          event === 'command_used' &&
          ['eval', 'eval - started'].includes(String(properties.name))
        ) {
          recordedFlags.push(isTelemetryDisabled());
        }
      });
      try {
        const evaluation = await doEval(
          { write: false, share: false, table: false, progressBar: false },
          {
            prompts: ['fixture'],
            providers: ['echo'],
            tests: [{ vars: {} }],
            ...(source === 'suite'
              ? { env: { PROMPTFOO_DISABLE_TELEMETRY: 'true' } }
              : { commandLineOptions: { envPath: [envPath] } }),
          },
          undefined,
          { eventSource: 'cli', cache: false },
        );
        const [row] = await evaluation.getResults();
        expect(row.success).toBe(true);
        expect(recordedFlags).toEqual([true, true]);
      } finally {
        record.mockRestore();
        restoreTelemetryEnv();
      }
    },
  );

  it.each([
    { source: 'configuration-file', disabled: true, providerFlag: 'false' },
    { source: 'suite', disabled: true, providerFlag: 'false' },
    { source: 'provider', disabled: false, providerFlag: 'true' },
  ])(
    'uses the right telemetry scope during provider construction ($source)',
    async ({ source, disabled, providerFlag }) => {
      const restoreTelemetryEnv = mockProcessEnv({ PROMPTFOO_DISABLE_TELEMETRY: 'false' });
      const envPath = path.join(tempDir, 'telemetry.env');
      fs.writeFileSync(envPath, 'PROMPTFOO_DISABLE_TELEMETRY=true\n');
      const providerEnv = { AWS_REGION: 'us-east-1', PROMPTFOO_DISABLE_TELEMETRY: providerFlag };
      const eligibility: boolean[] = [];
      const stopAfterConstructionEvent = new Error('stop after provider construction event');
      const record = vi.spyOn(telemetry, 'record').mockImplementation((event, properties) => {
        if (event === 'feature_used' && properties.feature === 'sagemaker') {
          eligibility.push(isTelemetryDisabled());
          throw stopAfterConstructionEvent;
        }
      });

      try {
        await expect(
          doEval(
            { write: false, share: false, table: false, progressBar: false },
            {
              prompts: ['fixture'],
              providers: [{ id: 'sagemaker:jumpstart:fixture', env: providerEnv }],
              tests: [{ vars: {} }],
              ...(source === 'suite' && { env: { PROMPTFOO_DISABLE_TELEMETRY: 'true' } }),
              ...(source === 'configuration-file' && { commandLineOptions: { envPath } }),
            },
            undefined,
            { eventSource: 'mcp', cache: false },
          ),
        ).rejects.toThrow(stopAfterConstructionEvent.message);
        expect(eligibility).toEqual([disabled]);
        expect(process.env.PROMPTFOO_DISABLE_TELEMETRY).toBe('false');
      } finally {
        record.mockRestore();
        restoreTelemetryEnv();
      }
    },
  );

  it('restores the caller environment when cloud loading fails', async () => {
    const envPath = path.join(tempDir, 'failed.env');
    fs.writeFileSync(envPath, 'PROMPTFOO_REVIEW_ENV_PROBE=failed\n');
    vi.mocked(getEvalConfigFromCloud).mockRejectedValue(new Error('cloud unavailable'));
    await expect(
      doEval(
        { config: ['11111111-1111-4111-8111-111111111111'], envPath: [envPath] },
        {},
        undefined,
        { eventSource: 'mcp' },
      ),
    ).rejects.toThrow('cloud unavailable');
    expect(getEnvString('PROMPTFOO_REVIEW_ENV_PROBE')).toBe('host');
    expect(process.env.PROMPTFOO_REVIEW_ENV_PROBE).toBe('host');
  });

  it('isolates config-defined env files through concurrent provider calls', async () => {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    let arrived = 0;
    const outputs = await Promise.all(
      ['first', 'second'].map(async (value) => {
        const envPath = path.join(tempDir, `${value}.env`);
        fs.writeFileSync(envPath, `PROMPTFOO_REVIEW_ENV_PROBE=${value}\n`);
        const result = await doEval(
          { write: false, share: false, table: false, progressBar: false },
          {
            prompts: ['hello'],
            providers: [
              async () => {
                if (++arrived === 2) {
                  release();
                }
                await ready;
                return { output: getEnvString('PROMPTFOO_REVIEW_ENV_PROBE') };
              },
            ],
            tests: [{ vars: {} }],
            commandLineOptions: { envPath: [envPath] },
          },
          undefined,
          { eventSource: 'mcp', cache: false },
        );
        const [row] = await result.getResults();
        expect(row.success).toBe(true);
        return row.response?.output;
      }),
    );
    expect(outputs).toEqual(['first', 'second']);
    expect(process.env.PROMPTFOO_REVIEW_ENV_PROBE).toBe('host');
  });
});

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';

it('runs explicit runtimes in a fresh process without Node fallback or migrations', () => {
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'promptfoo-explicit-runtime-'));
  try {
    const startedAt = performance.now();
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'test/fixtures/evaluator/explicitRuntime.ts'],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 20_000,
        env: {
          ...process.env,
          PROMPTFOO_CONFIG_DIR: configDir,
          PROMPTFOO_CACHE_TYPE: 'memory',
          PROMPTFOO_DISABLE_TELEMETRY: '1',
          PROMPTFOO_DISABLE_UPDATE: '1',
        },
      },
    );
    const stdout = result.stdout ?? '';
    const stderr = result.stderr ?? '';
    const errorCode = result.error && 'code' in result.error ? result.error.code : undefined;
    // Only fixed fixture markers and numeric counters enter failure messages.
    // Other child output may contain inherited configuration or provider details.
    const phases = stderr
      .split(/\r?\n/)
      .filter((line) =>
        /^\[explicit-runtime\] (fixture-start|imports-start|imports-complete|evaluations-start|evaluations-complete|resolver-complete|assertions-complete|before-exit|exit) elapsedMs=\d+ timers=\d+ network=\d+ other=\d+$/.test(
          line,
        ),
      )
      .slice(-12);
    const diagnostics = JSON.stringify({
      elapsedMs: Math.round(performance.now() - startedAt),
      error: result.error
        ? {
            name: result.error.name,
            code:
              typeof errorCode === 'string' && /^[A-Z0-9_]{1,40}$/.test(errorCode)
                ? errorCode
                : null,
          }
        : null,
      status: result.status,
      signal: result.signal,
      stdout: {
        bytes: Buffer.byteLength(stdout),
        standalone: stdout.includes('"standalone":true'),
        databaseFilesZero: stdout.includes('"databaseFiles":0'),
      },
      stderr: { bytes: Buffer.byteLength(stderr), phases },
    });
    expect(result.error, diagnostics).toBeUndefined();
    expect(result.status, diagnostics).toBe(0);
    expect(stdout.includes('"standalone":true'), diagnostics).toBe(true);
    expect(stdout.includes('"databaseFiles":0'), diagnostics).toBe(true);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

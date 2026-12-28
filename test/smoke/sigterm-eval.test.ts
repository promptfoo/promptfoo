/**
 * Smoke tests for signal handling during CLI evaluations.
 *
 * SIGTERM and unsaved-run SIGINT end the CLI after bounded provider and tracing cleanup.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { AddressInfo } from 'node:net';

import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { SIGTERM_CLEANUP_TIMEOUT_MS } from '../../src/node/doEval';

const CLI_PATH = path.resolve(__dirname, '../../dist/src/main.js');
const FIXTURE_DIR = path.resolve(__dirname, 'fixtures/sigterm-eval');

type Exit = { code: number | null; signal: NodeJS.Signals | null };

// Windows has no POSIX signals: `kill('SIGTERM')` terminates the child without running handlers.
describe.skipIf(process.platform === 'win32')('CLI signals during an eval', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-sigterm-'));
  let child: ChildProcess | undefined;
  let receiver: http.Server | undefined;
  let run = 0;

  afterEach(async () => {
    // A regression leaves the eval running; never leak it past the test.
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    child = undefined;
    if (receiver) {
      receiver.closeAllConnections();
      await new Promise((resolve) => receiver?.close(resolve));
      receiver = undefined;
    }
  });

  afterAll(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  /**
   * Starts `args` under Node and resolves once the provider has written its "started" marker. The
   * provider runs in the child process, so the marker file is the only sign that its call began.
   */
  async function startUntilProviderCalled(
    args: string[],
    env: NodeJS.ProcessEnv = {},
    onWatching?: () => void,
  ) {
    run += 1;
    const runDir = path.join(workDir, String(run));
    fs.mkdirSync(runDir);
    const startedPath = path.join(runDir, 'started');
    const proc = spawn(
      process.execPath,
      [CLI_PATH, 'eval', '--no-table', '--no-cache', '-c', ...args],
      {
        cwd: FIXTURE_DIR,
        env: {
          ...process.env,
          NO_COLOR: '1',
          PROMPTFOO_CONFIG_DIR: runDir,
          PROMPTFOO_DISABLE_TELEMETRY: '1',
          PROMPTFOO_DISABLE_UPDATE: '1',
          SIGTERM_SMOKE_STARTED_PATH: startedPath,
          ...env,
        },
        stdio: ['ignore', onWatching ? 'pipe' : 'ignore', 'ignore'],
      },
    );
    if (onWatching && proc.stdout) {
      const lines = createInterface({ input: proc.stdout });
      lines.on('line', (line) => {
        if (line.includes('Watching for file changes')) {
          lines.close();
          onWatching();
        }
      });
    }
    child = proc;
    const exited = once(proc, 'exit').then(([code, signal]) => ({ code, signal }) as Exit);
    const started = new Promise<void>((resolve) => {
      fs.watchFile(startedPath, { interval: 50 }, (stat) => {
        if (stat.nlink > 0) {
          resolve();
        }
      });
      if (fs.existsSync(startedPath)) {
        resolve();
      }
    });
    try {
      await Promise.race([
        started,
        exited.then(({ code, signal }) => {
          throw new Error(`process ended (${code ?? signal}) before the provider was called`);
        }),
      ]);
    } finally {
      fs.unwatchFile(startedPath);
    }
    return { proc, exited };
  }

  async function expectSignalExit(
    proc: ChildProcess,
    exited: Promise<Exit>,
    signal: 'SIGINT' | 'SIGTERM' = 'SIGTERM',
  ) {
    const signalledAt = Date.now();
    proc.kill(signal);
    expect(await exited).toEqual({ code: null, signal });
    expect(Date.now() - signalledAt).toBeLessThan(SIGTERM_CLEANUP_TIMEOUT_MS + 2_000);
  }

  const cases = [
    { mode: 'saved', options: [], signal: 'SIGTERM' },
    { mode: 'unsaved', options: ['--no-write'], signal: 'SIGINT' },
  ] as const;
  it.each(cases)(
    'ends the $mode CLI run on $signal while a provider call never returns',
    async ({ options, signal }) => {
      expect(fs.existsSync(CLI_PATH), `Built CLI not found at ${CLI_PATH}`).toBe(true);
      const { proc, exited } = await startUntilProviderCalled(['promptfooconfig.yaml', ...options]);

      await expectSignalExit(proc, exited, signal);
    },
  );

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'preserves %s when a file-triggered no-write watch rerun gets stuck',
    async (signal) => {
      const configPath = path.join(workDir, 'watch.yaml');
      const config = {
        prompts: ['hello'],
        providers: ['echo'],
        tests: [{ description: 'local' }],
        commandLineOptions: { write: false },
      };
      fs.writeFileSync(configPath, JSON.stringify(config));
      const { proc, exited } = await startUntilProviderCalled([configPath, '--watch'], {}, () => {
        fs.writeFileSync(
          configPath,
          JSON.stringify({
            ...config,
            providers: [`file://${path.join(FIXTURE_DIR, 'hanging-provider.mjs')}`],
          }),
        );
      });
      await expectSignalExit(proc, exited, signal);
    },
  );

  /** Starts an OTLP/HTTP stand-in that records every request body, for the CLI's exporter. */
  async function startTraceReceiver() {
    const bodies: Buffer[] = [];
    receiver = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        bodies.push(Buffer.concat(chunks));
        response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      });
    });
    receiver.listen(0, '127.0.0.1');
    await once(receiver, 'listening');
    const { port } = receiver.address() as AddressInfo;
    return {
      env: { PROMPTFOO_OTEL_ENDPOINT: `http://127.0.0.1:${port}/v1/traces` },
      received: (spanName: string) => bodies.some((body) => body.includes(spanName)),
    };
  }

  it('flushes buffered spans before the CLI ends on the signal', async () => {
    const traces = await startTraceReceiver();
    const { proc, exited } = await startUntilProviderCalled(
      ['promptfooconfig.tracing.yaml'],
      traces.env,
    );

    await expectSignalExit(proc, exited);
    // The provider ended this span just before hanging; only the shutdown flush can deliver it.
    expect(traces.received('sigterm-smoke-before-hang')).toBe(true);
  });

  it.each(cases)(
    'exports a span that ends during the $signal drain',
    async ({ signal, options }) => {
      const traces = await startTraceReceiver();
      const { proc, exited } = await startUntilProviderCalled(
        ['promptfooconfig.tracing.yaml', ...options],
        {
          ...traces.env,
          SIGTERM_SMOKE_SETTLE_AFTER_MS: '500',
          SIGTERM_SMOKE_SETTLE_SIGNAL: signal,
        },
      );

      await expectSignalExit(proc, exited, signal);
      expect(traces.received('sigterm-smoke-settled-after-signal')).toBe(true);
    },
  );
});

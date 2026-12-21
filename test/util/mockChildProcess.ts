import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { parseArgs } from 'node:util';
import type { ChildProcess } from 'node:child_process';

import { vi } from 'vitest';

export interface MockChildProcessOptions {
  stdoutData?: string | Buffer[];
  stderrData?: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals;
  error?: Error;
}

export function createMockChildProcess({
  stdoutData = [],
  stderrData,
  exitCode = 0,
  signal,
  error,
}: MockChildProcessOptions = {}): ChildProcess {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  setImmediate(() => {
    const chunks = typeof stdoutData === 'string' ? [stdoutData] : stdoutData;
    for (const chunk of chunks) {
      child.stdout.write(chunk);
    }
    child.stdout.end();
    child.stderr.end(stderrData);
    if (error) {
      child.emit('error', error);
    }
  });
  setImmediate(() => child.emit('close', signal ? null : exitCode, signal ?? null));
  return child as unknown as ChildProcess;
}

export function modelAuditInvocation(args: readonly string[]) {
  const [command, ...rest] = args;
  const string = { type: 'string' } as const;
  const multiple = { ...string, multiple: true };
  const { positionals, values } = parseArgs({
    args: rest,
    strict: false,
    options: {
      blacklist: multiple,
      scanners: multiple,
      'exclude-scanner': multiple,
      output: string,
      format: string,
      'sarif-baseline': string,
      timeout: string,
      sbom: string,
      'max-size': string,
    },
  });
  return { command, paths: positionals, options: values };
}

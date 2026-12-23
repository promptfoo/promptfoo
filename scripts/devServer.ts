import childProcess from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChildProcess, SpawnOptions } from 'node:child_process';

export type DevServerStdio = ['inherit' | 'ignore', 'inherit', 'inherit'];

export interface DevServerOptions {
  execPath?: string;
  isTTY?: boolean;
  spawn?: typeof childProcess.spawn;
  tsxCliPath?: string;
}

const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM'] as const;

/**
 * When `dev:server` runs under `concurrently`, stdin is a non-TTY pipe.
 * On Windows, `tsx watch` attaches a stdin data listener while spawning its
 * watched child with inherited stdio, which stalls server startup. Ignoring
 * non-TTY stdin avoids the hang while keeping interactive Return-key restarts
 * when running directly in a TTY.
 */
export function getDevServerStdio(isTTY?: boolean): DevServerStdio {
  const hasInteractiveStdin =
    arguments.length === 0 ? Boolean(process.stdin.isTTY) : Boolean(isTTY);
  return [hasInteractiveStdin ? 'inherit' : 'ignore', 'inherit', 'inherit'];
}

export function resolveTsxCliPath(): string {
  return fileURLToPath(import.meta.resolve('tsx/cli'));
}

function getExitCode(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) {
    return code;
  }
  if (signal !== null) {
    const signalNumber = os.constants.signals[signal];
    return typeof signalNumber === 'number' ? 128 + signalNumber : 1;
  }
  return 1;
}

function isDirectExecution(entryArg = process.argv[1], moduleUrl = import.meta.url): boolean {
  if (!entryArg) {
    return false;
  }
  const resolvedEntry = path.resolve(entryArg);
  const resolvedModule = path.resolve(fileURLToPath(moduleUrl));
  if (process.platform === 'win32') {
    return resolvedEntry.toLowerCase() === resolvedModule.toLowerCase();
  }
  return resolvedEntry === resolvedModule;
}

export function runDevServer(
  args: readonly string[] = process.argv.slice(2),
  options: DevServerOptions = {},
): Promise<number> {
  const spawnFn = options.spawn ?? childProcess.spawn;
  const execPath = options.execPath ?? process.execPath;
  const tsxCliPath = options.tsxCliPath ?? resolveTsxCliPath();
  const stdio = 'isTTY' in options ? getDevServerStdio(options.isTTY) : getDevServerStdio();
  const spawnOptions: SpawnOptions = { stdio };

  return new Promise<number>((resolve, reject) => {
    const child: ChildProcess = spawnFn(
      execPath,
      [tsxCliPath, 'watch', 'src/server/index.ts', ...args],
      spawnOptions,
    );

    const signalHandlers = new Map<NodeJS.Signals, () => void>();
    const cleanup = () => {
      for (const [signal, handler] of signalHandlers) {
        process.off(signal, handler);
      }
      signalHandlers.clear();
    };

    const forwardSignal = (signal: NodeJS.Signals) => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill(signal);
        } catch (error) {
          if (
            error === null ||
            typeof error !== 'object' ||
            !('code' in error) ||
            error.code !== 'ESRCH'
          ) {
            throw error;
          }
        }
      }
    };

    for (const signal of FORWARDED_SIGNALS) {
      const handler = () => forwardSignal(signal);
      signalHandlers.set(signal, handler);
      process.on(signal, handler);
    }

    let settled = false;
    child.once('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    });

    child.once('exit', (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(getExitCode(code, signal));
    });
  });
}

if (isDirectExecution()) {
  runDevServer()
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}

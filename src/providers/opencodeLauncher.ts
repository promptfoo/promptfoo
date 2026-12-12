import childProcess from 'node:child_process';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { ChildProcess } from 'node:child_process';

import { spawn } from 'cross-spawn';

const MAX_STARTUP_LINE = 64 * 1024;
const STOP_TIMEOUT_MS = 1000;

export interface OpenCodeServer {
  url: string;
  close(): Promise<void>;
}

interface LaunchOptions {
  hostname: string;
  port: number;
  timeout: number;
  config?: Record<string, unknown>;
  env: NodeJS.ProcessEnv;
  onCleanupError?: (error: unknown) => void | Promise<void>;
}

/** cross-spawn reads these two Windows parser inputs from the parent synchronously. */
function withWindowsParserEnv<T>(env: NodeJS.ProcessEnv, launch: () => T): T {
  if (process.platform !== 'win32') {
    return launch();
  }

  const restore: Array<{ name: string; originals: Array<[string, string | undefined]> }> = [];
  try {
    for (const name of ['COMSPEC', 'PATHEXT']) {
      const effectiveKey = Object.keys(env).find((key) => key.toUpperCase() === name);
      if (effectiveKey === undefined) {
        continue;
      }
      const originals = Object.entries(process.env).filter(([key]) => key.toUpperCase() === name);
      restore.push({ name, originals });
      for (const [key] of originals) {
        Reflect.deleteProperty(process.env, key);
      }
      const value = env[effectiveKey];
      if (value !== undefined) {
        Object.assign(process.env, { [originals[0]?.[0] ?? effectiveKey]: value });
      }
    }
    return launch();
  } finally {
    for (const { name, originals } of restore.reverse()) {
      for (const key of Object.keys(process.env)) {
        if (key.toUpperCase() === name) {
          Reflect.deleteProperty(process.env, key);
        }
      }
      Object.assign(process.env, Object.fromEntries(originals));
    }
  }
}

function waitForExit(exited: Promise<void>, timeout: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeout);
    void exited.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

async function stopWindowsTree(child: ChildProcess, windowsDir: string | undefined): Promise<void> {
  if (!child.pid) {
    return;
  }
  if (!windowsDir || !/^[a-z]:[\\/]/i.test(windowsDir) || windowsDir.includes('\0')) {
    throw new Error('Cannot locate the Windows system directory for OpenCode cleanup');
  }
  const systemDir = path.win32.join(path.win32.normalize(windowsDir), 'System32');
  await new Promise<void>((resolve, reject) => {
    childProcess.execFile(
      path.win32.join(systemDir, 'taskkill.exe'),
      ['/pid', String(child.pid), '/t', '/f'],
      {
        cwd: systemDir,
        env: { SystemRoot: windowsDir, WINDIR: windowsDir, PATH: systemDir },
        windowsHide: true,
        timeout: STOP_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      },
      (error) => (error ? reject(error) : resolve()),
    );
  });
}

/** Start only the CLI; the optional SDK's public client modules supply the HTTP API. */
export async function startOpenCodeServer(options: LaunchOptions): Promise<OpenCodeServer> {
  // Serialize before creating a child, and never reintroduce ambient credentials afterward.
  const config = JSON.stringify(options.config ?? {});
  const env = Object.fromEntries(
    Object.entries(options.env).filter(([, value]) => value !== undefined),
  );
  env.OPENCODE_CONFIG_CONTENT = config;
  const args = ['serve', `--hostname=${options.hostname}`, `--port=${options.port}`];
  if (options.config?.logLevel) {
    args.push(`--log-level=${options.config.logLevel}`);
  }
  const windowsDir = process.env.SystemRoot;
  const child = withWindowsParserEnv(options.env, () => spawn('opencode', args, { env }));

  let ended = false;
  let ready = false;
  let settled = false;
  let closing: Promise<void> | undefined;
  let line = '';
  const decoder = new StringDecoder('utf8');
  let resolveExit: () => void;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  let resolveReady: (server: OpenCodeServer) => void;
  let rejectReady: (error: unknown) => void;
  const startup = new Promise<OpenCodeServer>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  function close(): Promise<void> {
    closing ??= Promise.resolve().then(async () => {
      let cleanupError: unknown;
      if (!ended && child.exitCode === null && child.signalCode === null) {
        if (process.platform === 'win32' && child.pid) {
          try {
            await stopWindowsTree(child, windowsDir);
          } catch (error) {
            cleanupError = error;
            child.kill('SIGKILL');
          }
        } else {
          child.kill('SIGTERM');
        }
        if (!(await waitForExit(exited, STOP_TIMEOUT_MS))) {
          child.kill('SIGKILL');
          if (!(await waitForExit(exited, STOP_TIMEOUT_MS))) {
            throw new Error('OpenCode server did not exit after termination');
          }
        }
      }
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (cleanupError) {
        const failure = new Error('Could not confirm OpenCode process-tree cleanup');
        Object.defineProperty(failure, 'cause', { value: cleanupError });
        throw failure;
      }
    });
    return closing;
  }

  function fail(error: Error): void {
    if (settled) {
      return;
    }
    settled = true;
    line = '';
    clearTimeout(timer);
    void close().then(
      () => rejectReady(error),
      (cleanupError) => {
        const failure = new Error(`${error.message}; OpenCode cleanup failed`);
        Object.defineProperties(failure, {
          cause: { value: error },
          errors: { value: [error, cleanupError] },
        });
        rejectReady(failure);
      },
    );
  }

  const timer = setTimeout(
    () =>
      fail(new Error(`Timeout waiting for OpenCode server to start after ${options.timeout}ms`)),
    options.timeout,
  );
  child.on('error', (error) => {
    if (ready) {
      // Keep an error listener after readiness and reap only this owned child.
      void close().catch(async (error) => {
        try {
          await options.onCleanupError?.(error);
        } catch {
          // Diagnostic callbacks must not turn a handled process error into an unhandled rejection.
        }
      });
    } else {
      fail(error);
    }
  });
  child.once('exit', (code) => {
    ended = true;
    resolveExit();
    if (!ready) {
      fail(new Error(`OpenCode server exited with code ${code}`));
    }
  });
  child.once('close', () => {
    ended = true;
    resolveExit();
  });
  child.stdout?.on('data', (chunk: Buffer) => {
    if (settled) {
      return;
    }
    line += decoder.write(chunk);
    let newline: number;
    while ((newline = line.indexOf('\n')) !== -1) {
      const current = line.slice(0, newline).replace(/\r$/, '');
      line = line.slice(newline + 1);
      if (current.length > MAX_STARTUP_LINE) {
        fail(new Error('OpenCode server startup line exceeded the maximum length'));
        return;
      }
      if (current.startsWith('opencode server listening')) {
        const match = current.match(/on\s+(https?:\/\/[^\s]+)/);
        if (!match) {
          fail(new Error('Failed to parse OpenCode server URL from readiness output'));
          return;
        }
        ready = true;
        settled = true;
        line = '';
        clearTimeout(timer);
        resolveReady({ url: match[1], close });
        return;
      }
    }
    if (line.length > MAX_STARTUP_LINE) {
      fail(new Error('OpenCode server startup line exceeded the maximum length'));
    }
  });
  // Never interpret stderr as readiness or expose arbitrary child output (which may contain secrets).
  child.stderr?.on('data', () => {
    // Discard synchronously to avoid buffering and restarting Windows pipe reads.
  });
  return startup;
}

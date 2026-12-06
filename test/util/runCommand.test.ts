import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { realpath } from 'node:fs/promises';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { runCommand } from '../../src/util/runCommand';
import { processIsRunning } from './processIsRunning';
import { createTempDir, removeTempDir } from './utils';

// Node publishes the ChildProcess at creation, before the streams open.
function nextChild() {
  return new Promise<ChildProcessWithoutNullStreams>((resolve) => {
    const capture = (message: unknown) => {
      const child = (message as { process: ChildProcessWithoutNullStreams }).process;
      child.once('spawn', () => resolve(child));
    };
    subscribe('child_process', capture);
    onTestFinished(() => {
      unsubscribe('child_process', capture);
    });
  });
}

function writeError(code: string) {
  return Object.assign(new Error('write \u001b[31m' + code + '\u001b[0m\u0001'), { code });
}

describe('runCommand', () => {
  // Keep child stderr deterministic when Node warns about inherited runtime options.
  const nodeFlags = ['--no-warnings', '-e'];

  function runNode(script: string, options: Parameters<typeof runCommand>[2] = {}) {
    return runCommand(process.execPath, [...nodeFlags, script], options);
  }

  it('passes literal arguments, uses cwd, and strips only one final newline', async () => {
    const cwd = createTempDir('promptfoo-command with spaces-');
    const args = ['with spaces', 'semi;colon', 'double"quote', "single'quote", 'back\\slash'];
    onTestFinished(() => removeTempDir(cwd));
    const report =
      'console.log(JSON.stringify({args: process.argv.slice(1), cwd: process.cwd()})); console.log()';
    const { stdout } = await runCommand(process.execPath, [...nodeFlags, report, ...args], { cwd });
    const actual = JSON.parse(stdout);
    expect(actual.args).toEqual(args);
    // Windows may report the same directory using its short (8.3) path name.
    expect(await realpath(actual.cwd)).toBe(await realpath(cwd));
    expect(stdout).toBe(JSON.stringify(actual) + '\n');
  });

  it.each(['EOF', 'EPIPE', 'ERR_STREAM_DESTROYED'])(
    'delivers text through EOF and keeps the output after %s on stdin',
    async (code) => {
      const started = nextChild();
      const result = runNode(
        'process.stdin.pipe(process.stdout); process.stderr.write("error\\r\\n")',
        { input: 'first\nsecond\r' },
      );
      (await started).stdin.emit('error', writeError(code));
      await expect(result).resolves.toEqual({ stdout: 'first\nsecond\r', stderr: 'error' });
    },
  );

  it('preserves non-UTF8 bytes and strips one final LF in buffer mode', async () => {
    const result = await runCommand(
      process.execPath,
      [...nodeFlags, 'process.stdin.pipe(process.stdout); process.stderr.write("error\\r")'],
      { input: Buffer.from([0, 255, 128, 10, 10]), encoding: 'buffer' },
    );
    expect(result).toEqual({
      stdout: Buffer.from([0, 255, 128, 10]),
      stderr: Buffer.from('error\r'),
    });
  });

  it('captures large output when the child exits without reading a large input', async () => {
    const size = 2 * 1024 * 1024;
    const result = await runNode('process.stdout.write("x".repeat(2 * 1024 * 1024))', {
      input: Buffer.alloc(size),
    });
    expect(result.stdout.length).toBe(size);
  });

  it.each(['stdout', 'stderr'])(
    'rejects and terminates a child that exceeds %s maxBuffer',
    async (stream) => {
      const started = nextChild();
      const script = `process.on('SIGTERM', () => {}); process.${stream}.write('x'.repeat(4096)); setTimeout(() => {}, 5000)`;
      await expect(runNode(script, { maxBuffer: 1024 })).rejects.toMatchObject({
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      });
      expect((await started).signalCode).toBe('SIGKILL');
    },
  );

  it.each(['utf8', 'buffer'] as const)(
    'preserves raw %s output and escapes diagnostics on a failed exit after stdin EOF',
    async (encoding) => {
      const argument = '\u001b[31mcolored\u001b[0m\targument\r\u0001';
      const stdout = '\u001b[32moutput\u001b[0m\u0002';
      const stderr = 'first line\nsecond\tline\r\u0003\u0085\u202e\u2028';
      const script = `process.stdout.write(${JSON.stringify(stdout + '\r\n')}); process.stderr.write(${JSON.stringify(stderr + '\n')}); process.exitCode = 7`;
      const args = [...nodeFlags, script, argument];
      const started = nextChild();
      const result =
        encoding === 'buffer'
          ? runCommand(process.execPath, args, { input: 'input', encoding })
          : runCommand(process.execPath, args, { input: 'input' });

      (await started).stdin.emit('error', writeError('EOF'));
      await expect(result).rejects.toBeInstanceOf(Error);
      await expect(result).rejects.toMatchObject({
        code: 7,
        stdout: encoding === 'buffer' ? Buffer.from(stdout) : stdout,
        stderr: encoding === 'buffer' ? Buffer.from(stderr) : stderr,
        message: expect.stringContaining('colored\\targument\\r\\u0001'),
      });
      await expect(result).rejects.toHaveProperty(
        'message',
        expect.stringContaining('first line\nsecond\\tline\\r\\u0003\\u0085\\u202e\\u2028'),
      );
      await expect(result).rejects.toHaveProperty('message', expect.not.stringContaining('\u001b'));
    },
  );

  it('rejects a missing executable', async () => {
    await expect(runCommand('promptfoo-missing-command-for-test', [])).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('escapes synchronous argument-validation diagnostics before rejecting', async () => {
    const result = runCommand(process.execPath, ['\u0000invalid\u00a0argument\u2028marker']);
    await expect(result).rejects.toMatchObject({
      code: 'ERR_INVALID_ARG_VALUE',
      message: expect.stringContaining('invalid\\u00a0argument\\u2028marker'),
    });
    await expect(result).rejects.toHaveProperty('message', expect.not.stringContaining('\u00a0'));
  });

  it.each(['running', 'exited'])(
    'reports the unexpected stdin error when the child is %s',
    async (phase) => {
      const started = nextChild();
      const print =
        'const fs = require("node:fs"); fs.writeSync(2, "diagnostic"); fs.writeSync(1, "output");';
      const keepAlive = phase === 'running' ? 'setTimeout(() => {}, 5000)' : '';
      const result = runNode(print + keepAlive, { input: 'input' });
      const child = await started;
      const error = writeError('EIO');
      const fail = () => child.stdin.emit('error', error);
      if (phase === 'running') {
        child.stdout.once('data', fail);
      } else {
        child.once('exit', fail);
      }
      await expect(result).rejects.toBe(error);
      expect(error).toMatchObject({
        stdout: 'output',
        stderr: 'diagnostic',
        code: 'EIO',
        message: 'write EIO\\u0001',
      });
      expect(child.signalCode).toBe(phase === 'running' ? 'SIGKILL' : null);
    },
  );

  it('releases settled commands and stops a child ignoring SIGTERM on parent exit', async () => {
    const moduleUrl = new URL('../../src/util/runCommand.ts', import.meta.url).href;
    const parent = `
      import { subscribe } from 'node:diagnostics_channel';
      import { writeSync } from 'node:fs';
      import { runCommand } from ${JSON.stringify(moduleUrl)};

      const run = (script) => runCommand(process.execPath, ['--no-warnings', '-e', script]);
      const listeners = process.listenerCount('SIGTERM');
      await Promise.allSettled([
        run(''),
        run('process.exit(7)'),
        runCommand('promptfoo-missing-command-for-test', []),
      ]);
      if (process.listenerCount('SIGTERM') !== listeners) {
        throw new Error('Leaked signal handler');
      }

      subscribe('child_process', ({ process: child }) => {
        child.once('spawn', () => {
          child.stdout.once('data', pid => {
            writeSync(1, pid);
            process.exit(0);
          });
        });
      });
      await run('process.on("SIGTERM", () => {}); console.log(process.pid); setTimeout(() => {}, 10000)');
    `;
    const { stdout } = await runCommand(process.execPath, [
      '--no-warnings',
      '--input-type=module',
      '-e',
      parent,
    ]);
    const pid = Number(stdout);
    expect(pid).toBeGreaterThan(0);
    await vi.waitFor(() => expect(processIsRunning(pid)).toBe(false));
  });
});

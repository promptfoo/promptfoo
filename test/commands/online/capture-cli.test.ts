import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCapture } from '../../../src/commands/online/capture';
import { MAX_EVENT_BYTES, readJson } from '../../../src/commands/online/store';
import { setConfigDirectoryPath } from '../../../src/util/config/manage';

let directory: string;
const payload = JSON.stringify({ sessionId: 's', turnId: 't', input: 'task', output: 'reply' });
const args = (agent = 'generic') => ['--agent', agent, '--dir', directory];
const stdin = (...chunks: (string | Buffer)[]) =>
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from(chunks) as typeof process.stdin);
const stderr = () => vi.mocked(process.stderr.write).mock.calls.flat().join('');
const failures = async (folder = directory) =>
  (await fs.readFile(path.join(folder, 'capture-errors.log'), 'utf8')).split('\n').slice(0, -1);
const logged = (agent: string, reason: string) =>
  expect.stringMatching(new RegExp(`^\\d{4}-[\\d:.T-]+Z ${agent} ${reason}$`));

beforeEach(async () => {
  vi.resetAllMocks();
  directory = await fs.mkdtemp(path.join(tmpdir(), 'online-capture-cli-'));
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  setConfigDirectoryPath(undefined);
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

describe('capture hook protocol', () => {
  it.each(['argument', 'buffer stdin', 'string stdin'])('captures JSON from %s', async (source) => {
    if (source !== 'argument') {
      stdin(source === 'buffer stdin' ? Buffer.from(payload) : payload);
    }
    await runCapture([...args(), ...(source === 'argument' ? [payload] : [])]);
    expect(process.stdout.write).toHaveBeenCalledExactlyOnceWith('{}\n');
    expect(process.stderr.write).not.toHaveBeenCalled();
    expect(await fs.readdir(directory)).toEqual(['events']);
    const files = await fs.readdir(path.join(directory, 'events'));
    expect(files).toHaveLength(1);
    expect(await readJson(path.join(directory, 'events', files[0]))).toMatchObject({
      input: 'task',
      output: 'reply',
    });
  });

  it('stays quiet for a hook event that holds nothing to grade', async () => {
    stdin(
      JSON.stringify({ hook_event_name: 'Stop', session_id: 's', last_assistant_message: null }),
    );
    await runCapture(args('codex'));
    expect(process.stdout.write).toHaveBeenCalledExactlyOnceWith('{}\n');
    expect(process.stderr.write).not.toHaveBeenCalled();
    expect(await fs.readdir(directory)).toEqual(['prompts']);
  });

  it.each([
    ['malformed JSON', ['{"private-secret'], 'Hook input is not valid JSON'],
    ['an oversized argument', ['x'.repeat(MAX_EVENT_BYTES + 1)], 'Hook input exceeds size limit'],
    ['oversized stdin', Buffer.alloc(MAX_EVENT_BYTES + 1), 'Hook input exceeds size limit'],
    ['a terminal', 'tty', 'Expected a JSON hook event on stdin'],
    ['an unknown option', ['--private-secret'], 'Unexpected capture arguments.*'],
    ['two payloads', [payload, '{"private-secret":1}'], 'Unexpected capture arguments.*'],
  ] as const)('fails open and records the reason for %s', async (_name, input, reason) => {
    if (input === 'tty') {
      const terminal = Readable.from([]) as typeof process.stdin;
      Object.defineProperty(terminal, 'isTTY', { value: true });
      vi.spyOn(process, 'stdin', 'get').mockReturnValue(terminal);
    } else if (Buffer.isBuffer(input)) {
      stdin(input);
    }
    await runCapture([...args(), ...(Array.isArray(input) ? input : [])]);
    expect(process.stdout.write).toHaveBeenCalledExactlyOnceWith('{}\n');
    expect(stderr()).toMatch(new RegExp(`^Promptfoo online capture failed: ${reason}\n$`));
    expect(await fs.readdir(directory)).toEqual(['capture-errors.log']);
    expect(await failures()).toEqual([logged('generic', reason)]);
    expect(stderr() + (await failures())).not.toContain('private-secret');
    if (process.platform !== 'win32') {
      const log = await fs.stat(path.join(directory, 'capture-errors.log'));
      expect(log.mode & 0o777).toBe(0o600);
    }
  });

  it.each([
    [
      'claude-code',
      { hook_event_name: 'Stop', session_id: 's', last_assistant_message: 'private-secret' },
      'No prompt was captured for this reply',
    ],
    [
      'claude-code',
      { hook_event_name: 'private-secret', session_id: 'private-secret'.repeat(40) },
      'Invalid hook data: hook_event_name \\(invalid_value\\), session_id \\(too_big\\)',
    ],
    [
      'claude-code',
      { hook_event_name: 'UserPromptSubmit', session_id: 's', prompt: { text: 'private-secret' } },
      'Invalid hook data: input \\(invalid_type\\)',
    ],
    [
      'codex',
      { type: 'agent-turn-complete', 'thread-id': 1, 'input-messages': ['private-secret', 2] },
      'Invalid hook data: thread-id \\(invalid_type\\), turn-id \\(invalid_type\\), input-messages.1 \\(invalid_type\\)',
    ],
    [
      'generic',
      { 'private-secret': 'private-secret', input: 'private-secret', output: ['private-secret'] },
      'Invalid hook data: sessionId \\(invalid_type\\), turnId \\(invalid_type\\), output \\(invalid_type\\)',
    ],
  ] as const)(
    'never writes hook text to stderr or the error log: %s %j',
    async (agent, event, reason) => {
      await runCapture([...args(agent), JSON.stringify(event)]);
      expect(process.stdout.write).toHaveBeenCalledExactlyOnceWith('{}\n');
      expect(await failures()).toEqual([logged(agent, reason)]);
      expect(stderr() + (await failures())).not.toContain('private-secret');
    },
  );

  it('rejects an unusable agent before reading stdin, with one log line per failure', async () => {
    const input = vi.spyOn(process, 'stdin', 'get');
    await runCapture([...args('private-secret'), payload]);
    await runCapture(['--agnet', 'generic', '--dir', directory, payload]);
    await runCapture(['--dir', directory]);
    expect(input).not.toHaveBeenCalled();
    expect(await failures()).toEqual(
      Array.from({ length: 3 }, () => logged('unknown', 'Unexpected capture arguments.*')),
    );
    expect(stderr() + (await failures())).not.toContain('private-secret');
    expect(process.stdout.write).toHaveBeenCalledTimes(3);
  });

  it('records a failure in the default queue when the arguments do not name one', async () => {
    setConfigDirectoryPath(directory);
    await runCapture(['--agent', 'generic', '--dir']);
    expect(await failures(path.join(directory, 'online'))).toEqual([
      logged('unknown', 'commander.optionMissingArgument'),
    ]);
  });

  it('writes no error log through a link, and records a queue that is not private', async () => {
    if (process.platform === 'win32') {
      return; // Windows has no POSIX modes to check.
    }
    const log = path.join(directory, 'capture-errors.log');
    await fs.symlink(path.join(directory, 'elsewhere'), log);
    await runCapture([...args(), '{']);
    expect(await fs.readdir(directory)).toEqual(['capture-errors.log']);
    await fs.rm(log);
    await fs.chmod(directory, 0o755);
    await runCapture([...args(), payload]);
    expect(vi.mocked(process.stdout.write).mock.calls).toEqual([['{}\n'], ['{}\n']]);
    // The turn is refused, and the reason is still where the user will look for it.
    expect(await fs.readdir(directory)).toEqual(['capture-errors.log']);
    expect(await failures()).toEqual([
      logged('generic', 'Online data directory must have mode 0700'),
    ]);
  });

  it('does not wait for a reader when a pipe stands where the error log goes', async () => {
    if (process.platform === 'win32') {
      return; // A Windows folder cannot hold a named pipe.
    }
    const log = path.join(directory, 'capture-errors.log');
    execFileSync('mkfifo', [log]);
    const capture = runCapture([...args(), '{']).then(() => 'finished');
    const outcome = await Promise.race([capture, sleep(1000, 'waiting', { ref: false })]);
    // A capture that did wait is released here, so it cannot outlive the test.
    const reader = await fs.open(log, constants.O_RDONLY | constants.O_NONBLOCK);
    await capture.finally(() => reader.close());
    expect(outcome).toBe('finished');
    expect(process.stdout.write).toHaveBeenCalledExactlyOnceWith('{}\n');
  });

  it('ignores the turns of a judge that `online watch` started', async () => {
    vi.stubEnv('PROMPTFOO_ONLINE_GRADING', 'true');
    await runCapture([...args(), payload]);
    expect(process.stdout.write).toHaveBeenCalledExactlyOnceWith('{}\n');
    expect(await fs.readdir(directory)).toEqual([]);
  });

  it('bounds a hook whose stdin never closes', async () => {
    vi.useFakeTimers();
    const input = new PassThrough();
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as unknown as typeof process.stdin);
    const capture = runCapture(args());
    await vi.advanceTimersByTimeAsync(5000);
    await capture;
    expect(input.destroyed).toBe(true);
    expect(process.stdout.write).toHaveBeenCalledExactlyOnceWith('{}\n');
    expect(await failures()).toEqual([logged('generic', 'Hook input timed out')]);
  });

  it.each([['--help'], ['-vh'], ['--unknown', '-h']])(
    'shows help without treating it as a failed hook: %j',
    async (...argv) => {
      await runCapture([...argv, '--dir', directory]);
      expect(process.stdout.write).toHaveBeenCalledWith(expect.stringContaining('Usage:'));
      expect(process.stderr.write).not.toHaveBeenCalled();
      expect(await fs.readdir(directory)).toEqual([]);
    },
  );
});

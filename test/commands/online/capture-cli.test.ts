import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { runCapture } from '../../../src/commands/online/capture';
import { MAX_EVENT_BYTES, readJson } from '../../../src/commands/online/store';
import { getConfigDirectoryPath, setConfigDirectoryPath } from '../../../src/util/config/manage';

vi.mock('../../../src/util/config/manage', { spy: true });
let directory: string;
const payload = JSON.stringify({ sessionId: 's', turnId: 't', input: 'task', output: 'reply' });
const args = (agent = 'generic') => ['--agent', agent, '--dir', directory];
const stdin = (chunk: string | Buffer) =>
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from([chunk]) as typeof process.stdin);
/** Run the hook command with an event on stdin. */
function capture(event: string | Buffer, argv = args()) {
  stdin(event);
  return runCapture(argv);
}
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
  it.each([Buffer.from(payload), payload])('captures the event on stdin', async (event) => {
    await capture(event);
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
    const event = { hook_event_name: 'Stop', session_id: 's', turn_id: 't' };
    await capture(JSON.stringify({ ...event, last_assistant_message: null }), args('codex'));
    expect(process.stdout.write).toHaveBeenCalledExactlyOnceWith('{}\n');
    expect(process.stderr.write).not.toHaveBeenCalled();
    expect(await fs.readdir(directory)).toEqual(['prompts']);
  });

  it.each([
    ['malformed JSON', '{"private-secret', [], 'Hook input is not valid JSON'],
    ['oversized input', Buffer.alloc(MAX_EVENT_BYTES + 1), [], 'Hook input exceeds size limit'],
    ['a terminal', undefined, [], 'Expected a JSON hook event on stdin'],
    ['an unknown option', payload, ['--private-secret'], 'Unexpected capture arguments.*'],
    ['an argument', payload, ['{"private-secret":1}'], 'Unexpected capture arguments.*'],
  ] as const)('fails open and records the reason for %s', async (_name, event, extra, reason) => {
    if (event === undefined) {
      const terminal = Readable.from([]) as typeof process.stdin;
      Object.defineProperty(terminal, 'isTTY', { value: true });
      vi.spyOn(process, 'stdin', 'get').mockReturnValue(terminal);
    } else {
      stdin(event);
    }
    await runCapture([...args(), ...extra]);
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
      {
        hook_event_name: 'Stop',
        session_id: 's',
        prompt_id: 'private-secret',
        last_assistant_message: 'private-secret',
      },
      'No prompt was captured for this reply',
    ],
    [
      'claude-code',
      { hook_event_name: 'private-secret', session_id: ['private-secret'] },
      'Invalid hook data: hook_event_name \\(invalid_value\\), session_id \\(invalid_type\\)',
    ],
    [
      'claude-code',
      { hook_event_name: 'UserPromptSubmit', session_id: 's', prompt: { text: 'private-secret' } },
      'Invalid hook data: prompt \\(invalid_type\\)',
    ],
    [
      'codex',
      { hook_event_name: 'Stop', session_id: 's', last_assistant_message: 'private-secret' },
      'The hook event has no turn id.*',
    ],
    [
      'generic',
      { 'private-secret': 'private-secret', input: 'private-secret', output: ['private-secret'] },
      'Invalid hook data: sessionId \\(invalid_type\\), turnId \\(invalid_type\\), output \\(invalid_type\\)',
    ],
  ] as const)(
    'never writes hook text to stderr or the error log: %s %j',
    async (agent, event, reason) => {
      await capture(JSON.stringify(event), args(agent));
      expect(process.stdout.write).toHaveBeenCalledExactlyOnceWith('{}\n');
      expect(await failures()).toEqual([logged(agent, reason)]);
      expect(stderr() + (await failures())).not.toContain('private-secret');
    },
  );

  it('rejects an unusable agent before reading stdin, with one log line per failure', async () => {
    const input = vi.spyOn(process, 'stdin', 'get');
    await runCapture(args('private-secret'));
    await runCapture(['--agnet', 'generic', '--dir', directory]);
    await runCapture(['--dir', directory]);
    expect(input).not.toHaveBeenCalled();
    expect(await failures()).toEqual(
      Array.from({ length: 3 }, () => logged('unknown', 'Unexpected capture arguments.*')),
    );
    expect(stderr() + (await failures())).not.toContain('private-secret');
    expect(process.stdout.write).toHaveBeenCalledTimes(3);
  });

  it.each([
    [[], 'unknown', 'commander.optionMissingArgument'],
    // A hook runs in the agent's project, where a relative folder would end up.
    [['queue'], 'generic', '--dir and PROMPTFOO_CONFIG_DIR must be absolute paths'],
    [['.'], 'generic', '--dir and PROMPTFOO_CONFIG_DIR must be absolute paths'],
    [[''], 'generic', '--dir and PROMPTFOO_CONFIG_DIR must be absolute paths'],
  ] as const)('records an unusable --dir %j in the default queue', async (dir, agent, reason) => {
    setConfigDirectoryPath(directory);
    await runCapture(['--agent', 'generic', '--dir', ...dir]);
    const queue = path.join(directory, 'online');
    expect(await failures(queue)).toEqual([logged(agent, reason)]);
    if (process.platform !== 'win32') {
      expect((await fs.stat(queue)).mode & 0o777).toBe(0o700);
    }
  });

  it('writes nothing to the project when the config directory is relative', async () => {
    const relative = path.basename(directory);
    onTestFinished(() => fs.rm(relative, { recursive: true, force: true }));
    setConfigDirectoryPath(relative);
    await runCapture(['--agent', 'generic']);
    expect(process.stdout.write).toHaveBeenCalledExactlyOnceWith('{}\n');
    expect(stderr()).toContain('PROMPTFOO_CONFIG_DIR must be absolute');
    await expect(fs.stat(relative)).rejects.toThrow('ENOENT');
  });

  it('fails open when there is no home directory to put the queue in', async () => {
    vi.mocked(getConfigDirectoryPath).mockImplementation(() => {
      throw Object.assign(new Error('private-secret'), { code: 'ERR_SYSTEM_ERROR' });
    });
    await runCapture(args());
    expect(process.stdout.write).toHaveBeenCalledExactlyOnceWith('{}\n');
    expect(stderr()).toBe('Promptfoo online capture failed: ERR_SYSTEM_ERROR\n');
  });

  it('writes no error log through a link, and records a queue that is not private', async () => {
    if (process.platform === 'win32') {
      return; // Windows has neither O_NOFOLLOW nor POSIX modes.
    }
    const log = path.join(directory, 'capture-errors.log');
    await fs.symlink(path.join(directory, 'elsewhere'), log);
    await capture('{');
    expect(await fs.readdir(directory)).toEqual(['capture-errors.log']);
    await fs.rm(log);
    await fs.chmod(directory, 0o755);
    await capture(payload);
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
    const finished = capture('{').then(() => 'finished');
    const outcome = await Promise.race([finished, sleep(1000, 'waiting', { ref: false })]);
    // A capture that did wait is released here, so it cannot outlive the test.
    const reader = await fs.open(log, constants.O_RDONLY | constants.O_NONBLOCK);
    await finished.finally(() => reader.close());
    expect(outcome).toBe('finished');
    expect(process.stdout.write).toHaveBeenCalledExactlyOnceWith('{}\n');
  });

  it('ignores the turns of a judge that `online watch` started', async () => {
    vi.stubEnv('PROMPTFOO_ONLINE_GRADING', 'true');
    await capture(payload);
    expect(process.stdout.write).toHaveBeenCalledExactlyOnceWith('{}\n');
    expect(await fs.readdir(directory)).toEqual([]);
  });

  it('bounds a hook whose stdin never closes', async () => {
    vi.useFakeTimers();
    const input = new PassThrough();
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as unknown as typeof process.stdin);
    const finished = runCapture(args());
    await vi.advanceTimersByTimeAsync(5000);
    await finished;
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

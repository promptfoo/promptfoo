import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureEvent } from '../../../src/commands/online/capture';
import {
  enqueue,
  MAX_EVENT_BYTES,
  queueFolder,
  readJson,
  writeJson,
} from '../../../src/commands/online/store';

let directory: string;
beforeEach(async () => {
  vi.resetAllMocks();
  directory = await fs.mkdtemp(path.join(tmpdir(), 'online-capture-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

const submit = (extra: object = {}) => ({
  hook_event_name: 'UserPromptSubmit',
  session_id: 'session',
  prompt_id: 'turn',
  prompt: 'What is 2+2?',
  ...extra,
});
const stop = (extra: object = {}) => ({
  hook_event_name: 'Stop',
  session_id: 'session',
  prompt_id: 'turn',
  last_assistant_message: '4',
  ...extra,
});

async function events() {
  const folder = path.join(directory, 'events');
  const files = await fs.readdir(folder).catch(() => []);
  return Promise.all(files.map((file) => readJson(path.join(folder, file))));
}

describe('agent hook capture', () => {
  it('pairs Claude hooks and captures only the allowlisted fields', async () => {
    await captureEvent(directory, 'claude-code', {
      ...submit(),
      transcript_path: '/do/not/read',
      apiKey: 'private',
    });
    await captureEvent(directory, 'claude-code', stop());
    expect(await events()).toEqual([
      expect.objectContaining({
        agent: 'claude-code',
        sessionId: 'session',
        turnId: 'turn',
        input: 'What is 2+2?',
        output: '4',
      }),
    ]);
    expect(JSON.stringify(await events())).not.toContain('private');
    const folder = path.join(directory, 'events');
    const file = (await fs.readdir(folder))[0];
    if (process.platform !== 'win32') {
      expect((await fs.stat(path.join(folder, file))).mode & 0o777).toBe(0o600);
    }
  });

  it.each([
    ['claude-code', 'prompt_id'],
    ['codex', 'turn_id'],
  ] as const)('pairs %s turns on the vendor %s', async (agent, field) => {
    await captureEvent(directory, agent, submit({ [field]: 'one', prompt: 'Delete staging' }));
    // The capture of the second prompt failed, so only the first one is stored when the
    // second turn stops.
    await expect(
      captureEvent(directory, agent, stop({ [field]: 'two', last_assistant_message: 'Summary' })),
    ).rejects.toThrow('No prompt was captured');
    expect(await events()).toEqual([]);
    // Each reply finds its own prompt, in any order.
    await captureEvent(directory, agent, submit({ [field]: 'two', prompt: 'Summarise the log' }));
    await captureEvent(directory, agent, stop({ [field]: 'one', last_assistant_message: 'Gone' }));
    await captureEvent(directory, agent, stop({ [field]: 'two', last_assistant_message: 'Done' }));
    const turns = (await events()) as { turnId: string }[];
    expect(turns.sort((a, b) => a.turnId.localeCompare(b.turnId))).toEqual([
      expect.objectContaining({ turnId: 'one', input: 'Delete staging', output: 'Gone' }),
      expect.objectContaining({ turnId: 'two', input: 'Summarise the log', output: 'Done' }),
    ]);
  });

  it('refuses an event without a turn id, which it could pair with the wrong prompt', async () => {
    for (const event of [submit({ prompt_id: undefined }), stop({ prompt_id: undefined })]) {
      await expect(captureEvent(directory, 'claude-code', event)).rejects.toThrow('no turn id');
    }
    expect(await fs.readdir(directory)).toEqual([]);
  });

  it('pairs a reply with every message that was sent while its turn ran', async () => {
    const messages = ['Refactor\n"billing"', 'Keep the API', ...'abcdef', 'Keep the API'];
    for (const prompt of messages) {
      // An image without text arrives as an empty prompt, and a hook can be installed twice.
      for (const text of ['', prompt, prompt]) {
        await captureEvent(directory, 'claude-code', submit({ prompt: text }));
      }
    }
    const prompts = path.join(directory, 'prompts');
    const [file] = await fs.readdir(prompts);
    const temporary = `${file}.${randomUUID()}.tmp`;
    expect(temporary.length).toBeLessThanOrEqual(143); // The limit of an encrypted home on Linux.
    await fs.writeFile(path.join(prompts, temporary), 'Ref'); // A hook was killed.
    await captureEvent(directory, 'claude-code', stop());
    expect(await events()).toEqual([
      expect.objectContaining({ input: messages.join('\n\n'), output: '4' }),
    ]);
  });

  it('loses no message when several hooks of a turn run at the same time', async () => {
    const messages = Array.from({ length: 8 }, (_, index) => `message ${index}`);
    await Promise.all(
      messages.map((prompt) => captureEvent(directory, 'claude-code', submit({ prompt }))),
    );
    await captureEvent(directory, 'claude-code', stop());
    const [{ input }] = (await events()) as { input: string }[];
    expect(input.split('\n\n').sort()).toEqual(messages);
  });

  it('queues the longest prompt, also when the hook is installed twice', async () => {
    const event = submit({ prompt: '\u6f22'.repeat(250_000) });
    await Promise.all([1, 2].map(() => captureEvent(directory, 'claude-code', event)));
    await captureEvent(directory, 'claude-code', stop());
    const [{ input }] = (await events()) as { input: string }[];
    expect(input === event.prompt).toBe(true);
  });

  it('does not grade a turn against a part of what was sent', async () => {
    for (const prompt of ['a'.repeat(200_000), 'b'.repeat(50_000)]) {
      await captureEvent(directory, 'claude-code', submit({ prompt }));
    }
    await expect(captureEvent(directory, 'claude-code', stop())).rejects.toThrow('too_big');
    expect(await events()).toEqual([]);
  });

  it('ignores the events of a subagent, which carry the session and turn that started it', async () => {
    const turn = { turn_id: 'parent' };
    await captureEvent(directory, 'codex', submit({ ...turn, prompt: 'Refactor billing' }));
    const subagent = { ...turn, agent_id: 'agent-1', agent_type: 'explorer' };
    const inside = [
      submit({ ...subagent, prompt: 'Find the callers' }),
      stop({ ...subagent, last_assistant_message: '3 callers found' }),
    ];
    for (const event of inside) {
      await expect(captureEvent(directory, 'codex', event)).resolves.toBeUndefined();
    }
    await captureEvent(directory, 'codex', stop({ ...turn, last_assistant_message: 'Done' }));
    expect(await events()).toEqual([
      expect.objectContaining({ input: 'Refactor billing', output: 'Done' }),
    ]);
  });

  it('keeps only the last reply of a turn that stops several times', async () => {
    await captureEvent(directory, 'claude-code', submit());
    const replies = ['Draft done, tests not run.', 'Two tests failing.', 'All tests pass.'];
    for (const [index, last_assistant_message] of replies.entries()) {
      const event = stop({ last_assistant_message, stop_hook_active: index > 0 });
      await captureEvent(directory, 'claude-code', event);
    }
    expect(await events()).toEqual([expect.objectContaining({ output: 'All tests pass.' })]);
  });

  it('keeps one event for concurrent deliveries and one per turn', async () => {
    await captureEvent(directory, 'claude-code', submit());
    await Promise.all(
      Array.from({ length: 8 }, () => captureEvent(directory, 'claude-code', stop())),
    );
    expect(await events()).toHaveLength(1);
    await captureEvent(directory, 'claude-code', submit({ prompt_id: 'next' }));
    await captureEvent(directory, 'claude-code', stop({ prompt_id: 'next' }));
    expect(await events()).toHaveLength(2); // Identical replies in distinct turns are not duplicates.
  });

  it('keeps the turns of different agents and sessions apart, whatever their ids', async () => {
    const turns = [
      ['codex', { prompt: 'Codex' }],
      ['claude-code', { prompt: 'Claude' }],
      ['claude-code', { prompt: 'Other', session_id: 'other' }],
    ] as const;
    for (const [agent, extra] of turns) {
      await captureEvent(directory, agent, submit(extra));
    }
    for (const [agent, extra] of turns) {
      await captureEvent(directory, agent, stop(extra));
    }
    const generic = { sessionId: 'session', turnId: 'turn', input: 'Generic', output: 'y' };
    await captureEvent(directory, 'generic', generic);
    expect((await events()).map((event) => (event as { input: string }).input).sort()).toEqual([
      'Claude',
      'Codex',
      'Generic',
      'Other',
    ]);
  });

  it.each([
    ['Codex', 'codex', stop({ last_assistant_message: null })],
    ['Claude Code', 'claude-code', stop({ last_assistant_message: undefined })],
  ] as const)(
    'skips a %s Stop without a reply and reports no error',
    async (_name, agent, event) => {
      await expect(captureEvent(directory, agent, event)).resolves.toBeUndefined();
      expect(await events()).toEqual([]);
    },
  );

  it('requires a captured prompt, and keeps an empty reply for grading', async () => {
    await expect(captureEvent(directory, 'claude-code', stop())).rejects.toThrow(
      'No prompt was captured',
    );
    await captureEvent(directory, 'claude-code', submit());
    await captureEvent(directory, 'claude-code', stop({ last_assistant_message: '' }));
    expect(await events()).toEqual([expect.objectContaining({ output: '' })]);
    const [prompt] = await fs.readdir(path.join(directory, 'prompts'));
    await fs.writeFile(path.join(directory, 'prompts', prompt), 'damaged');
    await expect(captureEvent(directory, 'claude-code', stop())).rejects.toThrow('not valid JSON');
  });

  it('does not interpret session identifiers or extra fields as paths or configuration', async () => {
    await captureEvent(directory, 'generic', {
      sessionId: '../../outside',
      turnId: '../turn',
      input: '{{env.SECRET}}',
      output: 'answer',
      providers: ['exec: malicious'],
      assert: [{ type: 'javascript', value: 'malicious()' }],
      agent: 'codex',
      version: 2,
      capturedAt: '1999-01-01T00:00:00.000Z',
    });
    const [event] = await events();
    expect(event).toMatchObject({ input: '{{env.SECRET}}', output: 'answer' });
    // The event sets the turn's ids and text. What recorded it, and when, is not its to say.
    expect(event).toMatchObject({ agent: 'generic', version: 1 });
    expect((event as { capturedAt: string }).capturedAt > '2020').toBe(true);
    expect(event).not.toHaveProperty('providers');
    expect(event).not.toHaveProperty('assert');
    expect((await fs.readdir(path.join(directory, 'events')))[0]).toMatch(/^[a-f0-9]{64}\.json$/);
  });

  it('rejects malformed and oversized captured output instead of truncating it', async () => {
    const turn = { sessionId: 's', turnId: 't', input: 'x' };
    await expect(
      captureEvent(directory, 'generic', { ...turn, output: 'a'.repeat(250_001) }),
    ).rejects.toThrow();
    // Each text is within the character limit, but together they exceed the record's bytes.
    const wide = '漢'.repeat(250_000);
    await expect(
      captureEvent(directory, 'generic', { ...turn, input: wide, output: wide }),
    ).rejects.toThrow('size limit');
    expect(await events()).toEqual([]);
    await expect(
      captureEvent(directory, 'codex', submit({ hook_event_name: 'PostToolUse' })),
    ).rejects.toThrow();
    await expect(captureEvent(directory, 'generic', {})).rejects.toThrow();
    await expect(captureEvent(directory, 'generic', null)).rejects.toThrow();
  });
});

describe('private queue storage', () => {
  const turn = {
    version: 1 as const,
    agent: 'generic' as const,
    sessionId: 's',
    turnId: 't',
    input: 'x',
    output: 'y',
    capturedAt: new Date().toISOString(),
  };

  it('refuses symlinked records and directories and oversized files', async () => {
    const target = path.join(directory, 'target.json');
    await fs.writeFile(target, '{}');
    const link = path.join(directory, 'link.json');
    await fs.symlink(target, link);
    await expect(readJson(link)).rejects.toThrow('regular file');
    await fs.mkdir(path.join(directory, 'other'), { mode: 0o700 });
    for (const name of ['events', 'prompts']) {
      await fs.symlink(path.join(directory, 'other'), path.join(directory, name));
    }
    await expect(enqueue(directory, turn)).rejects.toThrow('real directory');
    await expect(captureEvent(directory, 'codex', submit())).rejects.toThrow('real directory');
    await fs.writeFile(target, 'a'.repeat(MAX_EVENT_BYTES + 1));
    await expect(readJson(target)).rejects.toThrow('size limit');
    await expect(readJson(directory)).rejects.toThrow('regular file');
  });

  it('refuses a pipe that stands where a record should be, without waiting for a writer', async () => {
    if (process.platform === 'win32') {
      return; // A Windows folder cannot hold a named pipe.
    }
    const pipe = path.join(directory, 'pipe.json');
    execFileSync('mkfifo', [pipe]);
    const read = readJson(pipe).catch((error: Error) => error.message);
    const outcome = await Promise.race([read, sleep(1000, 'waiting', { ref: false })]);
    // A read that did wait is released here, so it cannot outlive the test.
    const writer = await fs.open(pipe, constants.O_RDWR | constants.O_NONBLOCK);
    await writer.close();
    expect(outcome).toBe('Online record must be a regular file within the size limit');
  });

  it('refuses a queue that other users can read or that another user owns', async () => {
    await queueFolder(directory, 'events');
    if (!process.getuid) {
      return; // Windows has no POSIX modes or user ids to check.
    }
    const shared = path.join(directory, 'shared');
    await fs.mkdir(shared);
    await fs.chmod(shared, 0o755);
    await expect(enqueue(shared, turn)).rejects.toThrow('mode 0700');
    await expect(captureEvent(shared, 'codex', submit())).rejects.toThrow('mode 0700');
    vi.spyOn(process, 'getuid').mockReturnValue(process.getuid() + 1);
    await expect(enqueue(directory, turn)).rejects.toThrow('belong to the current user');
  });

  it('replaces a published record, never quotes it in an error and leaves no temporary files', async () => {
    const file = path.join(directory, 'event.json');
    await writeJson(file, { first: true });
    await writeJson(file, { first: false });
    expect(await readJson(file)).toEqual({ first: false });
    await fs.writeFile(file, '{"private-secret"');
    const failure = await readJson(file).catch((error: Error) => error);
    expect(String(failure)).toContain('not valid JSON');
    expect(String(failure)).not.toContain('private-secret');
    expect(await fs.readdir(directory)).toEqual(['event.json']);
  });
});

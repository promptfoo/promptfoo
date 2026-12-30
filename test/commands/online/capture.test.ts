import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureEvent } from '../../../src/commands/online/capture';
import {
  enqueue,
  MAX_EVENT_BYTES,
  prepareDirectory,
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
  prompt: 'What is 2+2?',
  ...extra,
});
const stop = (extra: object = {}) => ({
  hook_event_name: 'Stop',
  session_id: 'session',
  last_assistant_message: '4',
  ...extra,
});
const notify = (extra: object = {}) => ({
  type: 'agent-turn-complete',
  'thread-id': 'thread',
  'turn-id': 'turn',
  'input-messages': ['First', 'Second'],
  'last-assistant-message': 'Done',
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
    // A second prompt arrives while the first turn is still running: each reply finds its own.
    await captureEvent(directory, agent, submit({ [field]: 'two', prompt: 'Summarise the log' }));
    await captureEvent(directory, agent, stop({ [field]: 'one', last_assistant_message: 'Gone' }));
    await captureEvent(directory, agent, stop({ [field]: 'two', last_assistant_message: 'Done' }));
    const turns = (await events()) as { turnId: string }[];
    expect(turns.sort((a, b) => a.turnId.localeCompare(b.turnId))).toEqual([
      expect.objectContaining({ turnId: 'one', input: 'Delete staging', output: 'Gone' }),
      expect.objectContaining({ turnId: 'two', input: 'Summarise the log', output: 'Done' }),
    ]);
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

  it.each([
    ['claude-code', {}],
    ['claude-code', { prompt_id: 'prompt' }],
    ['codex', { turn_id: 'turn' }],
  ] as const)(
    'keeps only the last reply of a %s turn that stops several times: %j',
    async (agent, id) => {
      await captureEvent(directory, agent, submit(id));
      const replies = ['Draft done, tests not run.', 'Two tests failing.', 'All tests pass.'];
      const ids = [];
      for (const [index, last_assistant_message] of replies.entries()) {
        const event = stop({ ...id, last_assistant_message, stop_hook_active: index > 0 });
        ids.push(await captureEvent(directory, agent, event));
      }
      expect(new Set(ids).size).toBe(1);
      expect(await events()).toEqual([expect.objectContaining({ output: 'All tests pass.' })]);
      expect(await fs.readdir(path.join(directory, 'events'))).toEqual([`${ids[0]}.json`]);
    },
  );

  it('keeps one event for concurrent deliveries and one per turn', async () => {
    await captureEvent(directory, 'claude-code', submit());
    const ids = await Promise.all(
      Array.from({ length: 8 }, () => captureEvent(directory, 'claude-code', stop())),
    );
    expect(new Set(ids).size).toBe(1);
    expect(await events()).toHaveLength(1);
    await captureEvent(directory, 'claude-code', submit());
    await captureEvent(directory, 'claude-code', stop());
    expect(await events()).toHaveLength(2); // Identical replies in distinct turns are not duplicates.
  });

  it('keeps agents and sessions apart and one prompt per session', async () => {
    await captureEvent(directory, 'codex', submit({ turn_id: 'one', prompt: 'Codex' }));
    await captureEvent(directory, 'claude-code', submit({ prompt: 'Claude' }));
    await captureEvent(directory, 'claude-code', submit({ session_id: 'other', prompt: 'Other' }));
    await captureEvent(directory, 'claude-code', stop({ session_id: 'other' }));
    await captureEvent(directory, 'claude-code', stop());
    await captureEvent(directory, 'codex', stop({ turn_id: 'one' }));
    // The same ids from another agent are another turn.
    const generic = { sessionId: 'session', turnId: 'one', input: 'Generic', output: 'y' };
    await captureEvent(directory, 'generic', generic);
    expect((await events()).map((event) => (event as { input: string }).input).sort()).toEqual([
      'Claude',
      'Codex',
      'Generic',
      'Other',
    ]);
    expect(await fs.readdir(path.join(directory, 'prompts'))).toHaveLength(3);
  });

  it('supports the Codex notify JSON contract without a stored prompt', async () => {
    await captureEvent(directory, 'codex', notify({ cwd: '/project', client: 'codex-tui' }));
    expect(await events()).toEqual([
      expect.objectContaining({ input: 'First\n\nSecond', output: 'Done', turnId: 'turn' }),
    ]);
  });

  it.each([
    ['a Codex notify without a reply', 'codex', notify({ 'last-assistant-message': null })],
    ['a Codex notify without input', 'codex', notify({ 'input-messages': [] })],
    [
      'a Codex notify whose messages were omitted',
      'codex',
      notify({ 'input-messages': [], 'last-assistant-message': null, 'messages-omitted': true }),
    ],
    [
      'a Codex Stop with a null reply',
      'codex',
      stop({ turn_id: 't', last_assistant_message: null }),
    ],
    ['a Claude Stop without a reply', 'claude-code', stop({ last_assistant_message: undefined })],
  ] as const)('treats %s as nothing to grade, not as an error', async (_name, agent, event) => {
    await expect(captureEvent(directory, agent, event)).resolves.toBeUndefined();
    expect(await events()).toEqual([]);
  });

  it('requires a captured prompt, and keeps an empty reply for grading', async () => {
    await expect(captureEvent(directory, 'claude-code', stop())).rejects.toThrow(
      'No prompt was captured',
    );
    await captureEvent(directory, 'claude-code', submit());
    await captureEvent(directory, 'claude-code', stop({ last_assistant_message: '' }));
    expect(await events()).toEqual([expect.objectContaining({ output: '' })]);
    await expect(
      captureEvent(directory, 'claude-code', stop({ session_id: 'another' })),
    ).rejects.toThrow('No prompt was captured');
  });

  it('does not pair a reply with the previous prompt when the new prompt is invalid', async () => {
    await captureEvent(directory, 'claude-code', submit());
    await expect(captureEvent(directory, 'claude-code', submit({ prompt: '' }))).rejects.toThrow();
    await expect(captureEvent(directory, 'claude-code', stop())).rejects.toThrow(
      'No prompt was captured',
    );
    expect(await events()).toEqual([]);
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
    await expect(readJson(link)).rejects.toThrow();
    await fs.mkdir(path.join(directory, 'other'), { mode: 0o700 });
    await fs.symlink(path.join(directory, 'other'), path.join(directory, 'events'));
    await expect(enqueue(directory, turn)).rejects.toThrow('real directory');
    await fs.writeFile(target, 'a'.repeat(MAX_EVENT_BYTES + 1));
    await expect(readJson(target)).rejects.toThrow('size limit');
    await expect(readJson(directory)).rejects.toThrow();
  });

  it('refuses a queue that other users can read or that another user owns', async () => {
    await prepareDirectory(directory);
    if (!process.getuid) {
      return; // Windows has no POSIX modes or user ids to check.
    }
    const shared = path.join(directory, 'shared');
    await fs.mkdir(shared);
    await fs.chmod(shared, 0o755);
    await expect(enqueue(shared, turn)).rejects.toThrow('mode 0700');
    vi.spyOn(process, 'getuid').mockReturnValue(process.getuid() + 1);
    await expect(prepareDirectory(directory)).rejects.toThrow('belong to the current user');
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

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '../..');
const cli = path.join(root, 'dist/src/entrypoint.js');
let directory: string;
let project: string; // Where the agent's hooks and the worker run.
let queue: string;
function run(args: string[], input?: string, cwd = project) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      PROMPTFOO_CONFIG_DIR: path.join(directory, 'runtime'),
      PROMPTFOO_DISABLE_UPDATE: 'true',
      PROMPTFOO_DISABLE_TELEMETRY: 'true',
      PROMPTFOO_DISABLE_SHARING: 'true',
      // The vitest setup selects an in-memory database; `export` must read what `watch` stored.
      IS_TESTING: '',
    },
  });
}
function capture(agent: string, event: object | string, commonOptions: string[] = []) {
  const args = [...commonOptions, 'online', 'capture', '--agent', agent, '--dir', queue];
  return run(args, typeof event === 'string' ? event : JSON.stringify(event));
}
const watch = (config: string, ...flags: string[]) =>
  run(['online', 'watch', '--dir', queue, '-c', config, '--once', ...flags]);
const queued = (folder: string) => fs.readdirSync(path.join(queue, folder));
function write(name: string, value: object | string) {
  const file = path.join(project, name);
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}
/** The rows of the most recent eval, as `promptfoo export` writes them. */
function latestRows() {
  const file = path.join(directory, 'export.json');
  const exported = run(['export', 'eval', 'latest', '-o', file], undefined, directory);
  expect(exported.status, exported.stdout + exported.stderr).toBe(0);
  return JSON.parse(fs.readFileSync(file, 'utf8')).results.results;
}
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(tmpdir(), 'online-smoke-'));
  project = path.join(directory, 'project');
  queue = path.join(directory, 'queue');
  fs.mkdirSync(project);
});
afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('online CLI', () => {
  it.each([[], ['--verbose', '--env-path', 'missing.env']])(
    'isolates capture with common options %j',
    (...commonOptions) => {
      write('promptfooconfig.js', "throw new Error('must not execute project config');");
      write('.env', 'PROMPTFOO_CONFIG_DIR=/must-not-use\n');
      const submit = capture(
        'claude-code',
        { hook_event_name: 'UserPromptSubmit', session_id: 's', prompt: 'task' },
        commonOptions,
      );
      const stop = capture(
        'claude-code',
        { hook_event_name: 'Stop', session_id: 's', last_assistant_message: 'reply' },
        commonOptions,
      );
      expect(submit.status, submit.stderr).toBe(0);
      expect(stop.status, stop.stderr).toBe(0);
      expect(submit.stdout).toBe('{}\n');
      expect(stop.stdout).toBe('{}\n');
      expect(fs.existsSync(path.join(directory, 'runtime'))).toBe(false);
      expect(queued('events')).toHaveLength(1);

      const invalid = capture('claude-code', '{"secret":"do-not-echo",invalid', commonOptions);
      expect(invalid.status).toBe(0);
      expect(invalid.stdout).toBe('{}\n');
      expect(invalid.stderr).toBe(
        'Promptfoo online capture failed: Hook input is not valid JSON\n',
      );
      expect(fs.readFileSync(path.join(queue, 'capture-errors.log'), 'utf8')).toMatch(
        /^\S+ claude-code Hook input is not valid JSON\n$/,
      );
    },
  );

  it('grades the queued turns as one eval, each prompt as text, and does not grade them again', () => {
    const inputs = ['file://*.json', 'package:absent-fixture:grader', '{{marker}}', 'say OK'];
    // Every reply repeats its prompt, except the last one, which is empty.
    const reply = (input: string) => (input === 'say OK' ? '' : input);
    const notification = {
      type: 'agent-turn-complete',
      'thread-id': 's',
      'turn-id': 't',
      'input-messages': [inputs[0]],
      'last-assistant-message': reply(inputs[0]),
    };
    const notified = run([
      'online',
      'capture',
      '--agent',
      'codex',
      '--dir',
      queue,
      JSON.stringify(notification),
    ]);
    expect(notified.status, notified.stderr).toBe(0);
    for (const input of inputs.slice(1)) {
      const turn = { sessionId: 's', turnId: input, input, output: reply(input) };
      expect(capture('generic', turn).status).toBe(0);
    }
    write('promptfooconfig.js', "throw new Error('must not load implicit project config');");
    write('rubric.json', {
      assert: [
        { type: 'equals', value: '{{input}}' },
        {
          type: 'javascript',
          value: 'output === context.vars.input && "{{input}}" === "{{" + "input}}"',
        },
      ],
      vars: { marker: 'fixture' },
    });
    const config = write('grading.json', {
      prompts: ['{{input}}'],
      providers: ['echo'],
      defaultTest: 'file://rubric.json',
    });
    const result = watch(config);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toMatch(/Online eval \S+: 3 passed, 1 failed, 0 not graded/);
    type Row = {
      vars: { input: string };
      prompt: { raw: string };
      response: { output: string };
      success: boolean;
    };
    expect(
      latestRows().map((row: Row) => [
        row.vars.input,
        row.prompt.raw,
        row.response.output,
        row.success,
      ]),
    ).toEqual(inputs.map((input) => [input, input, reply(input), reply(input) === input]));
    for (const folder of ['events', 'processing', 'failed']) {
      expect(queued(folder)).toEqual([]);
    }
    expect(fs.readdirSync(queue).sort()).toEqual(['events', 'failed', 'processing', 'prompts']);
    const again = watch(config);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).not.toContain('Online eval');
  });
});

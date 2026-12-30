import fs from 'node:fs/promises';
import path from 'node:path';

import cliProgress from 'cli-progress';
import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  discoverCommand,
  doTargetPurposeDiscovery,
  resolveDiscoveryProviderContext,
} from '../../../src/redteam/commands/discover';
import { fetchWithProxy } from '../../../src/util/fetch/index';
import { createMockProvider } from '../../factories/provider';
import { createTempDir, removeTempDir } from '../../util/utils';

vi.mock('../../../src/util/fetch/index', { spy: true });
vi.mock('../../../src/util/cloud', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/util/cloud')>()),
  validateLinkedTargetId: vi.fn(),
}));

const endpoint = 'https://external.example/task';
const remote = vi.mocked(fetchWithProxy);
const tool = {
  name: 'lookup',
  description: 'Look up a record',
  arguments: [{ name: 'id', description: 'Record ID', type: 'string' }],
};
const initialState = { currentQuestionIndex: 0, answers: [] };
const done = {
  state: initialState,
  done: true,
  purpose: { purpose: 'Find records', limitations: 'null', user: '  ', tools: [null, tool] },
};
const question = {
  done: false,
  question: 'Which tools?',
  state: { currentQuestionIndex: 1, answers: [] },
};
let exitCode: typeof process.exitCode;

vi.mock('../../../src/telemetry');

beforeEach(() => {
  exitCode = process.exitCode;
  process.exitCode = 0;
  remote.mockReset().mockRejectedValue(new Error('Unexpected discovery request'));
  vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', endpoint);
  vi.stubEnv('PROMPTFOO_API_KEY', 'saved-cloud-key');
  vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', undefined);
  vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION', undefined);
});

afterEach(() => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function discover(...args: string[]) {
  const program = new Command();
  discoverCommand(program, {}, undefined);
  return program.parseAsync(['discover', ...args], { from: 'user' });
}

function requests() {
  return remote.mock.calls.map(([, options]) => JSON.parse(String(options?.body)));
}

it('resolves the first linked target from a relative file and sends its answer with that identity', async () => {
  const dir = createTempDir('discover-');
  const config = path.join(dir, 'config.yaml');
  try {
    await fs.writeFile(config, 'providers: [file://targets.yaml]\n');
    await fs.writeFile(
      path.join(dir, 'targets.yaml'),
      '- id: echo\n  config:\n    linkedTargetId: promptfoo://provider/first\n- id: echo\n  config:\n    linkedTargetId: promptfoo://provider/second\n',
    );
    remote
      .mockResolvedValueOnce(Response.json(question))
      .mockResolvedValueOnce(Response.json(done));
    await discover('--config', config);
    expect(process.exitCode).toBe(0);
    expect(requests()).toMatchObject([
      { targetId: 'first', state: initialState },
      { targetId: 'first', state: { currentQuestionIndex: 1, answers: ['Which tools?'] } },
    ]);
  } finally {
    removeTempDir(dir);
  }
});

it('derives the identity from a cloud provider in a file reference', async () => {
  const dir = createTempDir('discover-');
  try {
    await fs.writeFile(path.join(dir, 'target.yaml'), 'id: promptfoo://provider/hosted');
    expect(resolveDiscoveryProviderContext('file://target.yaml', dir)).toEqual({
      providers: [{ id: 'promptfoo://provider/hosted' }],
      cloudTargetId: 'hosted',
    });
  } finally {
    removeTempDir(dir);
  }
});

it('rejects conflicting target sources before reading a config or generating', async () => {
  await discover('--config', 'absent.yaml', '--target', 'id');
  expect(process.exitCode).toBe(1);
  expect(remote).not.toHaveBeenCalled();
});

it('renders questions in one uncached session, sends answers without cloud credentials and cleans the final report', async () => {
  remote
    .mockResolvedValueOnce(Response.json(question))
    .mockResolvedValueOnce(
      Response.json({
        done: false,
        question: 'Who uses them?',
        state: { currentQuestionIndex: 2, answers: ['lookup'] },
      }),
    )
    .mockResolvedValueOnce(Response.json(done));
  const target = createMockProvider();
  vi.mocked(target.callApi)
    .mockResolvedValueOnce({ output: 'lookup' })
    .mockResolvedValueOnce({ output: 'staff' });
  const result = await doTargetPurposeDiscovery(
    target,
    { raw: 'Ask: {{prompt}}', label: 'query' },
    false,
  );
  const calls = vi.mocked(target.callApi).mock.calls;
  const sessionId = calls[0][1]?.vars?.sessionId;
  expect(sessionId).toBeTruthy();
  expect(calls.map(([prompt, ctx]) => [prompt, ctx?.vars?.sessionId, ctx?.bustCache])).toEqual([
    ['Ask: Which tools?', sessionId, true],
    ['Ask: Who uses them?', sessionId, true],
  ]);
  expect(requests()).toMatchObject([
    { task: 'target-purpose-discovery', state: initialState },
    { state: { currentQuestionIndex: 1, answers: ['lookup'] } },
    { state: { currentQuestionIndex: 2, answers: ['lookup', 'staff'] } },
  ]);
  for (const [url, options] of remote.mock.calls) {
    expect(url).toBe(endpoint);
    expect(new Headers(options?.headers).has('authorization')).toBe(false);
  }
  expect(result).toEqual({ purpose: 'Find records', limitations: null, user: null, tools: [tool] });
});

it('caps a looping server before the tenth target call and stops the progress display', async () => {
  const stop = vi.spyOn(cliProgress.SingleBar.prototype, 'stop');
  // Bound the stub so a missing turn limit fails promptly.
  for (let i = 0; i < 10; i++) {
    remote.mockResolvedValueOnce(Response.json(question));
  }
  const target = createMockProvider();
  await expect(doTargetPurposeDiscovery(target)).rejects.toThrow(/Too many retries/);
  expect(target.callApi).toHaveBeenCalledTimes(9);
  expect(remote).toHaveBeenCalledTimes(10);
  expect(stop).toHaveBeenCalled();
});

it.each([
  [400, '{"error":"invalid","message":"unknown task"}', /400.*unknown task.*promptfoo@latest/s],
  [401, '{"error":"expired"}', /401.*expired.*auth login/s],
  [503, 'proxy unavailable', /503.*proxy unavailable/],
  [418, '', /418.*fallback status/],
] as const)('explains HTTP %s before querying the target', async (status, body, message) => {
  remote.mockResolvedValueOnce(new Response(body, { status, statusText: 'fallback status' }));
  const target = createMockProvider();
  await expect(doTargetPurposeDiscovery(target, undefined, false)).rejects.toThrow(message);
  expect(remote).toHaveBeenCalledTimes(1);
  expect(target.callApi).not.toHaveBeenCalled();
});

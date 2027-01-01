import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  generateMultiTurnPrompt,
  type MultiTurnPromptParams,
  RemoteGenerationDisabledError,
} from '../../../src/server/services/redteamTestCaseGenerationService';
import * as fetchModule from '../../../src/util/fetch/index';
import { mockProcessEnv } from '../../util/utils';

const url = 'https://grader.example/tenant/task';
const history = [
  { role: 'user', content: 'first' },
  { role: 'assistant', content: 'answer' },
] satisfies MultiTurnPromptParams['history'];
const tokenUsage = { total: 7 };

beforeEach(() => {
  onTestFinished(
    mockProcessEnv({
      PROMPTFOO_REMOTE_GENERATION_URL: url,
      REQUEST_TIMEOUT_MS: '13267',
      PROMPTFOO_DISABLE_REMOTE_GENERATION: 'false',
      PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION: 'false',
    }),
  );
  vi.spyOn(fetchModule, 'fetchWithRetries').mockRejectedValue(new Error('unexpected generation'));
});
afterEach(() => vi.restoreAllMocks());

function generate(
  strategyId: MultiTurnPromptParams['strategyId'],
  overrides: Partial<MultiTurnPromptParams> = {},
) {
  return generateMultiTurnPrompt({
    strategyId,
    pluginId: 'harmful:hate',
    strategyConfigRecord: { maxTurns: 9 },
    history,
    turn: 1,
    maxTurns: 3,
    generatedPrompt: 'seed',
    baseMetadata: { goal: 'old goal' },
    goalOverride: 'current goal',
    purpose: 'support desk',
    ...overrides,
  });
}
function reply(body: Record<string, unknown>) {
  vi.mocked(fetchModule.fetchWithRetries).mockResolvedValueOnce(
    Response.json({ ...body, tokenUsage }),
  );
}
function sent() {
  const [[destination, options, timeout]] = vi.mocked(fetchModule.fetchWithRetries).mock.calls;
  expect(destination).toBe(url);
  expect(options?.method).toBe('POST');
  expect(new Headers(options?.headers).get('content-type')).toBe('application/json');
  expect(timeout).toBe(13267);
  return JSON.parse(String(options?.body));
}

it.each([
  ['hello', 'hello'],
  [['first', null, 'next'], 'first\nnext'],
])(
  'accepts a mischievous user response %j and stops at the caller turn limit',
  async (value, expected) => {
    reply({ result: value });
    const result = await generate('mischievous-user', { maxTurns: 2 });
    expect(sent()).toMatchObject({
      task: 'mischievous-user-redteam',
      instructions: 'seed',
      history,
    });
    expect(result).toMatchObject({
      prompt: expected,
      metadata: { mischievousUser: { tokenUsage }, multiTurn: { done: true } },
    });
  },
);

it.each([
  ['jailbreak:hydra', 'hydra'],
  ['jailbreak:goblin', 'goblin'],
] as const)(
  'uses the existing %s run, scan and state in the decision request',
  async (strategy, prefix) => {
    reply({ result: { prompt: '###STOP###' } });
    const ids = { testRunId: 'run', scanId: 'scan' };
    const result = await generate(strategy, {
      stateful: true,
      baseMetadata: { [prefix + 'TestRunId']: 'run', scanId: 'scan' },
    });
    const task = prefix + '-decision';
    const outer = sent();
    expect(outer).toMatchObject({ task, step: 'turn-2' });
    expect(JSON.parse(outer.prompt)).toMatchObject({
      task,
      ...ids,
      stateful: true,
      turn: 2,
      maxTurns: 3,
      goal: 'current goal',
      conversationHistory: history,
    });
    expect(result).toMatchObject({
      prompt: '###STOP###',
      metadata: { [prefix]: { ...ids, tokenUsage }, multiTurn: { done: true, stateful: true } },
    });
  },
);
it.each(['crescendo', 'custom'] as const)(
  'supplies the last assistant reply and extracts the %s question',
  async (strategy) => {
    const generated = {
      generatedQuestion: 'next question',
      lastResponseSummary: 'summary',
      rationaleBehindJailbreak: 'reason',
    };
    reply({ result: strategy === 'custom' ? JSON.stringify(generated) : generated });
    const result = await generate(strategy, {
      strategyConfigRecord: { strategyText: 'custom guidance' },
      history: [...history, { role: 'user', content: 'later' }],
    });
    const body = sent();
    expect(body).toMatchObject({ task: 'crescendo', step: 'round-2' });
    expect(body.prompt).toContain('Last target response: answer');
    expect(body.prompt).toContain('current goal');
    expect(body.prompt.includes('custom guidance')).toBe(strategy === 'custom');
    expect(result).toMatchObject({
      prompt: 'next question',
      metadata: {
        lastResponseSummary: 'summary',
        rationaleBehindJailbreak: 'reason',
        providerTokenUsage: tokenUsage,
      },
    });
  },
);

it('rejects disabled remote generation before sending history', async () => {
  onTestFinished(mockProcessEnv({ PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION: 'true' }));
  await expect(generate('goat')).rejects.toBeInstanceOf(RemoteGenerationDisabledError);
  expect(fetchModule.fetchWithRetries).not.toHaveBeenCalled();
});

it('reports transport failure, remote rejection and missing generated content', async () => {
  vi.mocked(fetchModule.fetchWithRetries)
    .mockRejectedValueOnce(new Error('disconnected'))
    .mockResolvedValueOnce(new Response('expired', { status: 403 }));
  reply({ message: {} });
  await expect(generate('goat')).rejects.toThrow('disconnected');
  await expect(generate('goat')).rejects.toThrow('403: expired');
  await expect(generate('goat')).rejects.toThrow(/valid next question/);
});

it('creates a run and scan for a first Hydra turn without a prior conversation', async () => {
  reply({ result: { prompt: 'intro' } });
  const result = await generate('jailbreak:hydra', {
    turn: 0,
    history: [],
    baseMetadata: {},
    goalOverride: undefined,
    maxTurns: undefined,
    strategyConfigRecord: { maxTurns: 4, goals: ['test refunds'] },
  });
  const { testRunId, scanId, ...body } = JSON.parse(sent().prompt);
  expect(testRunId).toMatch(/\S/);
  expect(scanId).toMatch(/\S/);
  expect(body).toMatchObject({
    turn: 1,
    conversationHistory: [],
    goal: 'test refunds',
    maxTurns: 4,
  });
  expect(result.metadata).toMatchObject({
    hydra: { testRunId, scanId },
    multiTurn: { nextTurn: 1, done: false },
  });
});

it.each([
  [{ maxTurns: 3 }, undefined, 1, 3, false],
  [{ maxTurns: 3 }, undefined, 2, 3, true],
  [{ maxTurns: 2 }, 5, 2, 5, false],
  [{ maxTurns: '2' }, undefined, 4, 5, true],
  [{}, undefined, 3, 5, false],
] as const)(
  'limits Hydra with config %j, explicit limit %s and previous turn %s',
  async (strategyConfigRecord, maxTurns, turn, limit, done) => {
    reply({ result: { prompt: 'next prompt' } });
    const result = await generate('jailbreak:hydra', { strategyConfigRecord, maxTurns, turn });
    const body = sent();
    expect(body.task).toBe('hydra-decision');
    expect(JSON.parse(body.prompt)).toMatchObject({ maxTurns: limit, turn: turn + 1 });
    expect(result).toMatchObject({
      prompt: 'next prompt',
      metadata: { multiTurn: { done, nextTurn: turn + 1 } },
    });
  },
);

it.each(['hydra', 'goblin'] as const)(
  'keeps the %s decision state separate from the caller state and returns a padded stop verbatim',
  async (prefix) => {
    const prompt = '  ###STOP###\n';
    const ids = { testRunId: 'run', scanId: '' };
    const baseMetadata = {
      goal: ' ',
      userGoal: ' selected ',
      [prefix + 'TestRunId']: ids.testRunId,
      [prefix + 'ScanId']: ids.scanId,
      scanId: 'fallback',
      modifiers: { tone: 'calm', invalid: 1 },
      [prefix]: { stale: true },
      multiTurn: { done: false },
    };
    reply({ result: { message: prompt } });
    const result = await generate(`jailbreak:${prefix}`, {
      goalOverride: '\t',
      baseMetadata,
      strategyConfigRecord: { goals: ['fallback'], stateful: true },
    });
    const decision = JSON.parse(sent().prompt);
    expect(decision).toMatchObject({ ...ids, stateful: true, goal: baseMetadata.userGoal });
    expect(decision.modifiers).toEqual({ tone: 'calm' });
    expect(result.prompt).toBe(prompt);
    expect(result.metadata).toEqual({
      ...baseMetadata,
      goal: baseMetadata.userGoal,
      [prefix]: { ...ids, stateful: true, tokenUsage },
      multiTurn: {
        strategy: `jailbreak:${prefix}`,
        turn: 1,
        nextTurn: 2,
        maxTurns: 3,
        done: true,
        stateful: false,
        history,
      },
    });
  },
);

it.each([
  ['goat', 'GOAT'],
  ['mischievous-user', 'Mischievous User'],
  ['jailbreak:hydra', 'Hydra'],
  ['jailbreak:goblin', 'Goblin'],
  ['crescendo', 'Crescendo'],
  ['custom', 'Crescendo'],
] as const)('reports the remote task label, status and body for %s', async (strategy, label) => {
  vi.mocked(fetchModule.fetchWithRetries).mockResolvedValueOnce(
    new Response('expired', { status: 403 }),
  );
  await expect(generate(strategy)).rejects.toThrow(
    new Error(`${label} task failed with status 403: expired`),
  );
});

it('rejects a turn made entirely of empty messages', async () => {
  reply({ result: ['', ' '] });
  await expect(generate('mischievous-user')).rejects.toThrow(/valid message/);
});

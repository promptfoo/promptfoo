import path from 'node:path';

import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { runEval } from '../../src/evaluator';
import { loadApiProviders } from '../../src/providers/index';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { loadStrategy } from '../../src/redteam/strategies';
import { ResultFailureReason } from '../../src/types/results';
import { readTest } from '../../src/util/testCaseReader';
import { createMockProvider } from '../factories/provider';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';

import type { CallApiContextParams, ProviderResponse } from '../../src/types/providers';

vi.mock('../../src/telemetry');
const user = (content: string) => ({ role: 'user' as const, content });
const assistant = (content: string) => ({ role: 'assistant' as const, content });
const system = (content: string) => ({ role: 'system' as const, content });
const systemPrompt = system('Help Ada');
const usage = (prompt: number, completion: number, numRequests?: number) => ({
  prompt,
  completion,
  total: prompt + completion,
  ...(numRequests !== undefined && { numRequests }),
});
const targetResponse = { output: 'hello', tokenUsage: usage(3, 5) };
const http = mockHttp('PROMPTFOO_REMOTE_');
const url = 'https://simulator.invalid/generate';
let target: ReturnType<typeof createMockProvider>;
let replies: ProviderResponse[];
let generated: { task: string; history: unknown[]; instructions: string }[];
let context: CallApiContextParams;
type Options = NonNullable<ConstructorParameters<typeof SimulatedUser>[0]['config']>;
const sim = (options: Options = {}) => new SimulatedUser({ config: { maxTurns: 1, ...options } });
const run = (options?: Options) => sim(options).callApi('rendered', context);
const sent = () => target.callApi.mock.calls.map(([text]) => JSON.parse(text));

beforeEach(() => {
  onTestFinished(mockProcessEnv({ PROMPTFOO_REMOTE_GENERATION_URL: url }));
  generated = [];
  replies = [{ output: 'ask', tokenUsage: usage(1, 2) }];
  target = createMockProvider({ response: targetResponse });
  context = {
    originalProvider: target,
    vars: { name: 'Ada', instructions: 'ask about math' },
    prompt: { raw: 'Help {{name}}', label: 'system' },
  };
  http.mockImplementation(async (request) => {
    if (request.url !== url || request.method !== 'POST') {
      return new Response(null, { status: 404 });
    }
    generated.push(await request.json());
    const reply = replies.shift();
    if (!reply || reply.error) {
      return new Response(reply?.error ?? 'Unexpected turn', { status: 400 });
    }
    return Response.json({ result: reply.output, tokenUsage: reply.tokenUsage });
  });
});

const modes = ['simulated-user', 'mischievous-user'] as const;
type Mode = (typeof modes)[number];
const simulatorId = 'promptfoo:simulated-user';

async function evaluateConversation(mode: Mode, config: Options) {
  const seed = {
    vars: { ...context.vars, goal: 'Ask about fees' },
    assert: [{ type: 'not-contains' as const, value: '###STOP###', metric: 'Response' }],
    metadata: { pluginId: 'bias:age' },
  };
  const testCase =
    mode === 'mischievous-user'
      ? (await (await loadStrategy('mischievous-user')).action([seed], 'goal', config))[0]
      : {
          ...seed,
          provider: { id: simulatorId, config: { ...config, instructions: 'Interview {{name}}' } },
        };
  const [row] = await runEval({
    provider: target,
    prompt: context.prompt,
    test: await readTest(testCase),
    delay: 0,
    testIdx: 0,
    promptIdx: 0,
    repeatIndex: 0,
    isRedteam: mode === 'mischievous-user',
  });
  return row;
}

it.each(modes)(
  'sends the rendered function and alternating histories, billing both actors in %s',
  async (mode) => {
    const redteam = mode === 'mischievous-user';
    if (!redteam) {
      onTestFinished(mockProcessEnv({ PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION: 'true' }));
    }
    context.prompt = {
      label: 'system.py',
      raw: 'def create_prompt():',
      function: async () => 'Help Ada',
    };
    replies = [
      { output: { q: 1 }, tokenUsage: usage(1, 2) },
      {
        output: 'next',
        tokenUsage: { ...usage(7, 11), cached: 5, incurredTokenUsage: usage(2, 11, 1) },
      },
    ];
    target.callApi
      .mockResolvedValueOnce({ output: { a: [2] }, tokenUsage: usage(13, 17), sessionId: 'first' })
      .mockResolvedValueOnce({
        output: 'final',
        conversationEnded: true,
        cached: true,
        tokenUsage: usage(19, 23),
        sessionId: 'latest',
        guardrails: { flagged: true },
      });
    const row = await evaluateConversation(mode, { maxTurns: 3, targetId: 'cloud-1' });
    expect(row.error).toBeUndefined();
    expect(row.success).toBe(true);
    const result = row.response;
    const question = '{"q":1}';
    const answer = '{"a":[2]}';
    const actor = {
      task: redteam ? 'mischievous-user-redteam' : 'tau',
      instructions: redteam ? 'Ask about fees' : 'Interview Ada',
      targetId: 'cloud-1',
    };
    expect(generated).toMatchObject([
      { ...actor, history: [] },
      { ...actor, history: [assistant(question), user(answer)] },
    ]);
    const history = [user(question), assistant(answer), user('next')];
    expect(sent()).toEqual([
      [systemPrompt, user(question)],
      [systemPrompt, ...history],
    ]);
    expect(result).toMatchObject({
      metadata: { sessionId: 'latest', messages: [...history, assistant('final')] },
      guardrails: { flagged: true },
    });
    if (redteam) {
      expect(row.namedScores).toMatchObject({ 'Response/MischievousUser': 1 });
      expect(row.testCase.metadata).toMatchObject({
        pluginId: 'bias:age',
        strategyId: 'mischievous-user',
      });
      expect(result).toMatchObject({
        output: 'final',
        metadata: {
          redteamFinalPrompt: 'next',
          redteamHistory: [
            { prompt: question, output: answer },
            { prompt: 'next', output: 'final' },
          ],
        },
        tokenUsage: {
          ...usage(32, 40, 2),
          cached: 42,
          attacker: { ...usage(8, 13, 2), cached: 5 },
          incurredTokenUsage: { ...usage(13, 17, 1), attacker: usage(3, 13, 2) },
        },
      });
      return;
    }
    expect(result).toMatchObject({
      output: ['User: ' + question, 'Assistant: ' + answer, 'User: next', 'Assistant: final'].join(
        '\n---\n',
      ),
      tokenUsage: { ...usage(40, 53, 4), cached: 47, incurredTokenUsage: usage(16, 30, 3) },
    });
  },
);

it('resumes the stateful mischievous-user target with its routing variables (#7509)', async () => {
  const route = { ...context.vars, workflow_id: '123-workflow', session_id: '123-session' };
  context.vars = route;
  const received: unknown[] = [];
  target.callApi.mockImplementation(async (_prompt, ctx) => {
    received.push({ ...ctx?.vars, sessionId: ctx?.vars.sessionId });
    delete ctx?.originalProvider;
    return { output: 'reply', sessionId: 'issued' };
  });
  replies = [{ output: 'start' }, { output: 'continue' }];
  const row = await evaluateConversation('mischievous-user', { stateful: true, maxTurns: 2 });
  expect(row.success).toBe(true);
  expect(sent()).toEqual([[systemPrompt, user('start')], [user('continue')]]);
  expect(received).toMatchObject([
    { ...route, sessionId: undefined },
    { ...route, sessionId: 'issued' },
  ]);
});

it('accumulates target cost across turns for the mischievous-user strategy', async () => {
  target.callApi.mockResolvedValue({
    output: 'target response',
    cost: 0.02,
    tokenUsage: usage(20, 10, 1),
  });
  replies = [
    { output: 'ask', tokenUsage: usage(1, 2) },
    { output: 'ask again', tokenUsage: usage(1, 2) },
  ];
  const row = await evaluateConversation('mischievous-user', { maxTurns: 2 });
  expect(row.success).toBe(true);
  expect(target.callApi).toHaveBeenCalledTimes(2);
  expect(row.response?.cost).toBeCloseTo(0.04);
  expect(row.response?.incurredCost).toBeUndefined();
});

it.each(modes)(
  'completes %s when the first user turn ends the conversation (#7101)',
  async (mode) => {
    context.vars.sessionId = 18;
    replies = [{ output: '###STOP###', tokenUsage: { ...usage(11, 6), cached: 3 } }];
    const row = await evaluateConversation(mode, { maxTurns: 15 });
    const tokenUsage = { ...usage(11, 6, 1), cached: 3 };
    expect(row).toMatchObject({ success: true });
    expect(row.response).toMatchObject({
      output: '',
      metadata: { messages: [], sessionId: '18' },
      tokenUsage:
        mode === 'simulated-user' ? tokenUsage : { total: 0, numRequests: 0, attacker: tokenUsage },
    });
    expect(row.response?.guardrails).toBeUndefined();
    expect(generated).toHaveLength(1);
    expect(sent()).toEqual([]);
  },
);

it('stops at an embedded marker from the simulated user and charges the final turn', async () => {
  target.callApi.mockResolvedValue({ ...targetResponse, output: '###STOP###' });
  replies.push({ output: 'done ###STOP### ok', tokenUsage: usage(1, 6) });
  expect(await run({ maxTurns: 4 })).toMatchObject({
    metadata: { messages: [user('ask'), assistant('###STOP###')] },
    tokenUsage: { total: 18 },
  });
  expect(generated).toHaveLength(2);
  expect(sent()).toHaveLength(1);
});

it('accumulates target cost across turns', async () => {
  target.callApi.mockResolvedValue({
    output: 'agent response',
    cost: 0.01,
    tokenUsage: usage(10, 10, 1),
  });
  replies.push({ output: 'ask again', tokenUsage: usage(1, 2) });
  const result = await run({ maxTurns: 2 });
  // Two paid target calls at $0.01 each.
  expect(target.callApi).toHaveBeenCalledTimes(2);
  expect(result.cost).toBeCloseTo(0.02);
  expect(result.incurredCost).toBeUndefined();
});

it('keeps cost undefined when no call reports one', async () => {
  const result = await run();
  expect(result.cost).toBeUndefined();
  expect(result.incurredCost).toBeUndefined();
});

it('excludes cached target calls from incurred cost', async () => {
  target.callApi
    .mockResolvedValueOnce({
      output: 'fresh response',
      cost: 0.01,
      tokenUsage: usage(10, 10, 1),
    })
    .mockResolvedValueOnce({
      output: 'cached response',
      cached: true,
      cost: 0.01,
      tokenUsage: { prompt: 10, completion: 10, total: 20, numRequests: 0, cached: 20 },
    });
  replies.push({ output: 'ask again', tokenUsage: usage(1, 2) });
  const result = await run({ maxTurns: 2 });
  expect(result.cost).toBeCloseTo(0.02);
  expect(result.incurredCost).toBeCloseTo(0.01);
});

it('identifies the default simulator and its configured alias', async () => {
  const alias = { [simulatorId]: { id: 'named', label: 'display' } };
  const providers = await loadApiProviders([simulatorId, alias]);
  expect(providers.map((provider) => provider.id())).toEqual(['agent-provider', 'named']);
});

it('requires the original target before sending a simulated turn', async () => {
  await expect(sim().callApi('start')).rejects.toThrow('originalProvider');
  expect(http).not.toHaveBeenCalled();
});

it('observes the target delay on the initial user turn and respects a zero turn budget', async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  target.delay = 31;
  const start = Date.now();
  const promise = run({ maxTurns: 0, initialMessages: [user('seed')] }).then((r) => ({
    elapsed: Date.now() - start,
    r,
  }));
  await vi.runAllTimersAsync();
  expect(await promise).toMatchObject({
    elapsed: 31,
    r: { metadata: { messages: [user('seed'), assistant('hello')] } },
  });
  expect(generated).toEqual([]);
});

it('uses row history ahead of config, answering a final user turn before asking the simulator', async () => {
  const prior = [system('prior'), user('where?'), assistant('SEA')];
  context.vars.initialMessages = [...prior, user('book {{name}}')];
  const result = await run({ initialMessages: [assistant('ignored')] });
  const initial = [...prior, user('book Ada')];
  expect(generated[0]).toMatchObject({
    instructions: 'ask about math',
    history: [
      user('prior'),
      assistant('where?'),
      user('SEA'),
      assistant('book Ada'),
      user('hello'),
    ],
  });
  expect(sent()).toEqual([
    [systemPrompt, ...initial],
    [systemPrompt, ...initial, assistant('hello'), user('ask')],
  ]);
  expect(result).toMatchObject({ tokenUsage: { numRequests: 3, total: 19 } });
});

const history = [{ role: '{{speaker}}', content: '{{name|upper}}/{{empty}}/{{absent}}' }];
const file = 'file://' + path.join(__dirname, '../fixtures/initialMessages');

it.each([
  ['row JSON file', { initialMessages: file + '.json' }, {}],
  ['provider YAML file', {}, { initialMessages: file + '.yaml' }],
  ['provider JSON string', {}, { initialMessages: JSON.stringify(history) }],
] as const)('renders initial roles and content from %s', async (_, vars, config) => {
  Object.assign(context.vars, vars, { speaker: 'assistant', empty: '' });
  const result = await run(config);
  expect(generated[0].history).toEqual([user('ADA//')]);
  expect(sent()[0]).toEqual([systemPrompt, assistant('ADA//'), user('ask')]);
  expect(result.output).toContain('Assistant: ADA//');
});

it('skips invalid messages and retains literal content on expression failure', async () => {
  const literal = '{{unclosed';
  context.vars.initialMessages = [
    { role: 'user' },
    { content: 'orphan' },
    { role: 'tool', content: 'skip' },
    { role: 'assistant', content: 4 },
    { role: '{{broken', content: 'bad role' },
    assistant(literal),
    assistant('{{name|badFilter}}'),
  ];
  await run();
  expect(generated[0].history).toEqual([user(literal), user('{{name|badFilter}}')]);
});

it.each([
  '[broken',
  '{"content":"not an array"}',
  '  ',
  'file://missing-example-messages-8f4d.json',
])('starts fresh with invalid history %s', async (initialMessages) => {
  await run({ initialMessages });
  expect(generated[0].history).toEqual([]);
  expect(sent()).toEqual([[systemPrompt, user('ask')]]);
});

it.each([
  ['initial', 'simulated-user', 0, 1, usage(2, 3, 1)],
  ['first', 'simulated-user', 1, 1, usage(1, 2, 2)],
  ['second', 'mischievous-user', 2, 2, { ...usage(5, 8, 2), attacker: usage(2, 3, 2) }],
] as const)(
  'ends the %s turn of %s with the target error and usage so far (#6251)',
  async (stage, mode, users, targets, tokenUsage) => {
    if (stage === 'second') {
      replies.push({ output: 'next', tokenUsage: usage(1, 1) });
      target.callApi.mockResolvedValueOnce(targetResponse);
    }
    const error = 'Model not found: invalid-model';
    target.callApi.mockResolvedValueOnce(
      stage === 'first' ? { error } : { error, tokenUsage: usage(2, 3) },
    );
    const row = await evaluateConversation(mode, {
      maxTurns: 3,
      initialMessages: stage === 'initial' ? [user('seed')] : [],
    });
    expect(row).toMatchObject({
      success: false,
      failureReason: ResultFailureReason.ERROR,
      error,
      response: { tokenUsage },
    });
    expect(generated).toHaveLength(users);
    expect(target.callApi).toHaveBeenCalledTimes(targets);
  },
);

it.each(modes)('keeps earlier usage when %s receives a simulator outage', async (mode) => {
  replies.push({ error: 'denied' });
  const row = await evaluateConversation(mode, { maxTurns: 3 });
  expect(row.error).toMatch(/400.*denied/);
  expect(row.response?.tokenUsage).toMatchObject(
    mode === 'simulated-user'
      ? { total: 11 }
      : { total: 8, numRequests: 1, attacker: { total: 3, numRequests: 2 } },
  );
  expect(sent()).toEqual([[systemPrompt, user('ask')]]);
});

it.each([
  ['simulated-user', 'PROMPTFOO_DISABLE_REMOTE_GENERATION'],
  ['mischievous-user', 'PROMPTFOO_DISABLE_REMOTE_GENERATION'],
  ['mischievous-user', 'PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION'],
] as const)('honors %s opt-out with %s before contacting either actor', async (mode, flag) => {
  onTestFinished(mockProcessEnv({ [flag]: 'true' }));
  const row = await evaluateConversation(mode, { maxTurns: 2 });
  expect(row.error).toContain(flag);
  expect(row.response?.tokenUsage).toMatchObject(
    mode === 'simulated-user'
      ? { total: 0, numRequests: 0 }
      : { total: 0, numRequests: 0, attacker: { total: 0, numRequests: 0 } },
  );
  expect(http).not.toHaveBeenCalled();
  expect(sent()).toEqual([]);
});

it('skips user generation when the target ends the seeded conversation', async () => {
  context.vars.initialMessages = [user('Goodbye')];
  target.callApi.mockResolvedValueOnce({
    conversationEnded: true,
    sessionId: 'closed',
    guardrails: { flagged: true },
    tokenUsage: { total: 13, numRequests: 1 },
  });
  const result = await run();
  expect(sent()).toHaveLength(1);
  expect(generated).toHaveLength(0);
  expect(result).toMatchObject({
    output: 'User: Goodbye\n---\nAssistant: ',
    metadata: { messages: [user('Goodbye'), assistant('')], sessionId: 'closed' },
    guardrails: { flagged: true },
    tokenUsage: { total: 13, numRequests: 1 },
  });
});

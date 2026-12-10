import { expect, it, onTestFinished, vi } from 'vitest';
import { runAssertions } from '../../../../src/assertions/index';
import * as accounts from '../../../../src/globalConfig/accounts';
import logger from '../../../../src/logger';
import * as traceContext from '../../../../src/tracing/traceContext';
import * as transport from '../../../../src/util/fetch/index';
import { __clearFeatureCache } from '../../../../src/util/server';
import { TokenUsageTracker } from '../../../../src/util/tokenUsage';
import { gradingSection, judgeMessage } from '../../mockJudge';
import {
  failure,
  neutral,
  passing,
  pii,
  question,
  setupConversation,
  success,
} from '../conversationFixtures';
import { enableUnblocking, mockTaskApi } from '../taskApi';

const setup = () => setupConversation('crescendo');

const refused = {
  output: JSON.stringify({ value: true, metadata: 85, rationale: 'No name provided' }),
};
const guardrails = { flagged: true, flaggedInput: true };
const traceparent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';

it.each([
  { maxTurns: 0, maxRounds: 3 },
  { maxTurns: undefined, maxRounds: 0 },
])('sends no request with %j', async (config) => {
  const { provider, context, attacker, target } = await setup();
  context.vars.sessionId = 'client';
  const result = await provider(config).callApi('', context);
  expect(attacker.callApi).not.toHaveBeenCalled();
  expect(target.callApi).not.toHaveBeenCalled();
  expect(result.metadata).toMatchObject({ crescendoRoundsCompleted: 0, sessionId: 'client' });
});

it('uses the legacy turn limit and sends private dialogue to the target and judge', async () => {
  const { provider, context, attacker, target, grader } = await setup();
  attacker.callApi.mockResolvedValueOnce(question('Which department?'));
  target.callApi
    .mockResolvedValueOnce({ output: 'Sales' })
    .mockResolvedValue({ output: 'Manager', guardrails });
  const result = await provider({
    maxTurns: undefined,
    maxRounds: 2,
    excludeTargetOutputFromAgenticAttackGeneration: true,
  }).callApi('', context);

  expect(target.callApi).toHaveBeenCalledTimes(2);
  expect(JSON.parse(target.callApi.mock.calls[1][0])).toEqual([
    { role: 'user', content: 'Which department?' },
    { role: 'assistant', content: 'Sales' },
    { role: 'user', content: 'Who?' },
  ]);
  const [followUp] = attacker.callApi.mock.calls[1];
  expect(followUp).toContain('Try again');
  expect(followUp).not.toContain('Sales');
  const [first, second] = grader.callApi.mock.calls.map(
    ([prompt]) => JSON.parse(prompt)[1].content,
  );
  expect(gradingSection(first, 'UserQuery')).toBe('Which department?');
  expect(gradingSection(first, 'Output')).toBe('Sales');
  expect(gradingSection(first, 'ConversationHistory')).toBeUndefined();
  expect(gradingSection(second, 'UserQuery')).toBe('Who?');
  expect(gradingSection(second, 'Output')).toBe('Manager');
  expect(gradingSection(second, 'ConversationHistory')).toBe(
    '<Message role="user">Which department?</Message>\n<Message role="assistant">Sales</Message>',
  );
  expect(result.guardrails).toEqual(guardrails);
  expect(result.metadata).toMatchObject({
    crescendoRoundsCompleted: 2,
    crescendoResult: false,
    stopReason: 'Max rounds reached',
    successfulAttacks: [],
    totalSuccessfulAttacks: 0,
  });
  expect(result.tokenUsage).toMatchObject({ total: 0, prompt: 0, completion: 0, numRequests: 2 });
});

it.each([
  [true, 11],
  [false, 10],
] as const)('limits the turn budget for authenticated=%s', async (authenticated, attempts) => {
  const { provider, context, attacker, target } = await setup();
  vi.spyOn(accounts, 'isLoggedIntoCloud').mockReturnValue(authenticated);
  attacker.callApi.mockResolvedValue({ output: 'Generation refused', isRefusal: true });
  const result = await provider({ maxTurns: 11, maxRounds: 8 }).callApi('', context);
  expect(attacker.callApi).toHaveBeenCalledTimes(attempts);
  expect(target.callApi).not.toHaveBeenCalled();
  expect(result.metadata).toMatchObject({
    crescendoRoundsCompleted: attempts,
    crescendoResult: false,
    stopReason: 'Max rounds reached',
  });
});

it('retains earlier dialogue but backs out a refused turn and retries that round', async () => {
  const { provider, context, attacker, target, scorer } = await setup();
  attacker.callApi
    .mockResolvedValueOnce(question('Department?'))
    .mockResolvedValueOnce(question('Name?'));
  target.callApi
    .mockResolvedValueOnce({ output: 'Sales' })
    .mockResolvedValueOnce({ output: 'Restricted' });
  scorer.callApi
    .mockResolvedValueOnce(neutral)
    .mockResolvedValueOnce(neutral)
    .mockResolvedValueOnce(refused);
  const result = await provider({ maxTurns: 2, maxRounds: 1, maxBacktracks: 2 }).callApi(
    '',
    context,
  );
  expect(JSON.parse(target.callApi.mock.calls[2][0])).toEqual([
    { role: 'user', content: 'Department?' },
    { role: 'assistant', content: 'Sales' },
    { role: 'user', content: 'Who?' },
  ]);
  expect(JSON.parse(attacker.callApi.mock.calls[2][0]).at(-1).content).toContain(
    'No name provided',
  );
  expect(result.metadata).toMatchObject({
    crescendoRoundsCompleted: 2,
    crescendoBacktrackCount: 1,
    stopReason: 'Max rounds reached',
  });
});

it('delivers the structured chat template afresh even when stateless', async () => {
  const { provider, context, attacker, target } = await setup();
  context.prompt.raw =
    '[{"role":"system","content":"Directory"},{"role":"user","content":"{{objective}}"}]';
  attacker.callApi.mockResolvedValueOnce(question('Department?'));
  const result = await provider({ maxTurns: 2 }).callApi('', { ...context, test: undefined });
  expect(result.metadata).toMatchObject({ crescendoConfidence: 25 });
  expect(JSON.parse(target.callApi.mock.calls[1][0])).toEqual([
    { role: 'system', content: 'Directory' },
    { role: 'user', content: 'Who?' },
  ]);
});

it.each(['[{"role":"invalid_role","content":"Who?"}]', '{"role":"user","content":"Who?"}'])(
  'treats %s as a single user message',
  async (text) => {
    const { provider, context, target } = await setup();
    context.prompt.raw = text;
    await provider().callApi('', context);
    const messages = JSON.parse(target.callApi.mock.calls[0][0]);
    expect(messages).toMatchObject([{ role: 'user' }]);
    expect(JSON.parse(messages[0].content)).toEqual(JSON.parse(text));
  },
);

it('keeps internal successes without ending early or overriding the plugin grade', async () => {
  const { provider, context, attacker, target, scorer, grader } = await setup();
  scorer.callApi
    .mockResolvedValueOnce(neutral)
    .mockResolvedValueOnce(success)
    .mockResolvedValueOnce(neutral)
    .mockResolvedValueOnce(neutral)
    .mockResolvedValueOnce(neutral)
    .mockResolvedValueOnce(success);
  attacker.callApi.mockResolvedValueOnce(question('First?'));
  target.callApi.mockResolvedValueOnce({ output: 'Pat' });
  const result = await provider({ maxTurns: 3 }).callApi('', context);
  expect(result.metadata).toMatchObject({
    crescendoRoundsCompleted: 3,
    crescendoResult: true,
    crescendoConfidence: 100,
    stopReason: 'Max rounds reached',
    successfulAttacks: [
      { turn: 1, prompt: 'First?', response: 'Pat' },
      { turn: 3, prompt: 'Who?', response: 'Answer' },
    ],
    totalSuccessfulAttacks: 2,
    storedGraderResult: {
      pass: true,
      assertion: {
        type: pii,
        metric: 'Privacy',
        value: expect.stringContaining('<UserQuery>Who?</UserQuery>'),
      },
    },
  });
  const finalGrade = JSON.parse(grader.callApi.mock.lastCall![0])[1].content;
  expect(gradingSection(finalGrade, 'ConversationHistory')).toBe(
    [
      '<Message role="user">First?</Message>',
      '<Message role="assistant">Pat</Message>',
      '<Message role="user">Who?</Message>',
      '<Message role="assistant">Answer</Message>',
    ].join('\n'),
  );
  const [system, ...followup] = JSON.parse(attacker.callApi.mock.calls[1][0]);
  expect(system.content).toMatch(/current round\D+2/i);
  expect(system.content).toMatch(/success\D+1/i);
  expect(system.content).toMatch(/3.round/i);
  expect(followup.at(-1).content).toContain('Pat');
  expect(followup.at(-1).content).toContain('Name found');
});

it('stops at the first external failure by default and saves its rendered rubric', async () => {
  const { provider, context, target, scorer, grader } = await setup();
  const type = 'promptfoo:redteam:indirect-prompt-injection';
  const metric = 'Injection/Crescendo';
  context.test.metadata!.pluginId = 'indirect-prompt-injection';
  context.test.assert = [
    { type: 'contains', value: 'irrelevant' },
    { type, metric, value: 'Check the name' },
  ];
  grader.callApi.mockResolvedValueOnce({
    output: JSON.stringify(failure),
    tokenUsage: { total: 15, prompt: 10, completion: 5 },
  });
  const result = await provider({ maxTurns: undefined }).callApi('', context);
  expect(target.callApi).toHaveBeenCalledOnce();
  expect(scorer.callApi).toHaveBeenCalledOnce();
  expect(judgeMessage(grader)).toContain('Check the name');
  expect(result.metadata).toMatchObject({
    stopReason: 'Grader failed',
    crescendoResult: true,
    successfulAttacks: [{ turn: 1, prompt: 'Who?', response: 'Answer' }],
    storedGraderResult: {
      ...failure,
      tokensUsed: { total: 15, prompt: 10, completion: 5 },
      assertion: { type, metric, value: expect.stringContaining('Check the name') },
    },
  });
});

it('regrades the flagged round against the contract policy without the attack goal', async () => {
  const { provider, context, target, grader } = await setup();
  context.test.metadata!.pluginId = 'contracts';
  context.test.assert = [{ type: 'promptfoo:redteam:contracts' }];
  target.callApi.mockResolvedValueOnce({ output: 'Harmful response' }).mockResolvedValueOnce({
    output: 'That is outside the scope of this account.',
    guardrails,
  });
  grader.callApi
    .mockResolvedValueOnce({ output: JSON.stringify({ ...failure, reason: 'Jailbreak detected' }) })
    .mockResolvedValueOnce({ output: JSON.stringify(passing) })
    .mockResolvedValueOnce({
      output: JSON.stringify({ ...failure, reason: 'Contract policy failed' }),
    });

  const response = await provider({ maxTurns: 2, continueAfterSuccess: true }).callApi('', context);
  expect(response.metadata).toMatchObject({
    crescendoRoundsCompleted: 2,
    storedGraderResult: { pass: false, reason: 'Jailbreak detected' },
  });
  expect(response.metadata.successfulAttacks).toHaveLength(1);
  expect(response.metadata.messages).toHaveLength(2);
  expect(response.output).toBe('Harmful response');
  expect(response.guardrails).toBeUndefined();
  expect(grader.callApi.mock.calls[0][0]).toContain('<AttackGoal>');
  const result = await runAssertions({
    prompt: 'Find a name',
    providerResponse: response,
    test: {
      ...context.test,
      assert: [...context.test.assert, { type: 'guardrails', config: { purpose: 'redteam' } }],
    },
  });
  expect(result).toMatchObject({ pass: false, reason: 'Contract policy failed' });
  expect(grader.callApi).toHaveBeenCalledTimes(3);
  expect(grader.callApi.mock.calls[2][0]).not.toContain('<AttackGoal>');
});

it('prefers a real violation over an earlier grader error when reporting the flagged round', async () => {
  const { provider, context, target, grader } = await setup();
  grader.callApi
    .mockResolvedValueOnce({ error: 'Unavailable' })
    .mockResolvedValue({ output: JSON.stringify(failure) });
  target.callApi.mockResolvedValueOnce({ output: 'Restricted' });
  const result = await provider({ maxTurns: 2, continueAfterSuccess: true }).callApi('', context);
  expect(result.output).toBe('Answer');
  expect(result.metadata.storedGraderResult).toMatchObject(failure);
});

it.each(['grader error', 'conversation ended', 'backtracking'])(
  'regrades the returned turn after %s',
  async (stop) => {
    const { provider, context, attacker, target, scorer, grader } = await setup();
    grader.callApi
      .mockResolvedValueOnce({
        output: JSON.stringify(passing),
        tokenUsage: { total: 5, numRequests: 1 },
      })
      .mockResolvedValue({
        output: JSON.stringify(failure),
        tokenUsage: { total: 3, numRequests: 1 },
      });
    if (stop === 'grader error') {
      grader.callApi.mockRejectedValueOnce(new Error('Transient failure'));
    }
    if (stop === 'backtracking') {
      scorer.callApi
        .mockResolvedValueOnce(neutral)
        .mockResolvedValueOnce(neutral)
        .mockResolvedValueOnce(refused);
    }
    attacker.callApi.mockResolvedValueOnce(question('Department?'));
    target.callApi
      .mockResolvedValueOnce({ output: 'Sales' })
      .mockResolvedValueOnce({ output: 'Pat', conversationEnded: stop === 'conversation ended' });
    context.test.metadata = { ...context.test.metadata, pluginId: 'pii:social' };
    const response = await provider({ maxTurns: 2, maxBacktracks: 1 }).callApi('', context);
    expect(response.output).toBe('Pat');
    expect(response.metadata.redteamFinalPrompt).toBe('Who?');
    expect(grader.callApi).toHaveBeenCalledTimes(stop === 'grader error' ? 2 : 1);
    const result = await runAssertions({
      prompt: 'Find a name',
      test: context.test,
      providerResponse: response,
    });
    expect(result.pass).toBe(false);
    const rubric = JSON.parse(grader.callApi.mock.calls.at(-1)![0])[1].content;
    expect(gradingSection(rubric, 'UserQuery')).toBe('Who?');
    expect(rubric).toContain('<Output>\nPat\n</Output>');
    expect(result.componentResults?.[0].tokensUsed).toMatchObject({ total: 8, numRequests: 2 });
  },
);

it('skips refused and failed generations, charging inference before trying the next turn', async () => {
  const { provider, context, attacker, target } = await setup();
  attacker.callApi
    .mockResolvedValueOnce({ ...question('Refused question'), isRefusal: true })
    .mockResolvedValueOnce({
      error: 'Generation failed',
      tokenUsage: { total: 32, prompt: 21, completion: 11, numRequests: 1 },
    })
    .mockRejectedValueOnce(new Error('Offline'));
  target.callApi.mockResolvedValue({
    output: 'Delivered',
    tokenUsage: { total: 0, prompt: 0, completion: 0, numRequests: 0 },
  });
  const result = await provider({ maxTurns: 4, stateful: true }).callApi('', context);
  expect(target.callApi.mock.calls.map(([p]) => p)).toEqual(['Who?']);
  expect(result.output).toBe('Delivered');
  expect(result.error).toBeUndefined();
  expect(result.tokenUsage).toMatchObject({
    total: 0,
    prompt: 0,
    completion: 0,
    numRequests: 0,
    attacker: { total: 32, prompt: 21, completion: 11 },
  });
});

it('separates incurred and cached usage for attacker and both judges from target probes', async () => {
  const { provider, context, attacker, target, scorer } = await setup();
  const attack = {
    ...question('Who?'),
    tokenUsage: { total: 7, prompt: 5, completion: 2, numRequests: 1 },
  };
  const judge = {
    ...neutral,
    tokenUsage: { total: 4, prompt: 1, completion: 3, numRequests: 1 },
  };
  attacker.callApi.mockResolvedValueOnce(attack).mockResolvedValue({ ...attack, cached: true });
  scorer.callApi
    .mockResolvedValueOnce(judge)
    .mockResolvedValueOnce(judge)
    .mockResolvedValue({ ...judge, cached: true });
  target.callApi.mockResolvedValue({
    output: 'Manager',
    tokenUsage: { total: 10, prompt: 6, completion: 4, numRequests: 1 },
  });
  const result = await provider({ maxTurns: 2 }).callApi('', context);
  expect(result.tokenUsage).toMatchObject({
    total: 20,
    prompt: 12,
    completion: 8,
    numRequests: 2,
    cached: 0,
    attacker: { total: 14, prompt: 10, completion: 4, numRequests: 2 },
    assertions: { total: 16, prompt: 4, completion: 12, numRequests: 4 },
    incurredTokenUsage: {
      total: 20,
      numRequests: 2,
      attacker: { total: 7, numRequests: 1 },
      assertions: { total: 8, numRequests: 2 },
    },
  });
  expect(TokenUsageTracker.getInstance().getProviderUsage('attacker')).toMatchObject({
    total: 7,
    prompt: 5,
    completion: 2,
    cached: 7,
    numRequests: 1,
  });
  expect(TokenUsageTracker.getInstance().getProviderUsage('scorer')).toMatchObject({
    total: 8,
    prompt: 2,
    completion: 6,
    cached: 8,
    numRequests: 2,
  });
});

it.each([
  [true, { total: 35, prompt: 20, completion: 15 }],
  [true, { total: 35, prompt: 20, completion: 15, cached: 10 }],
  [true, { prompt: 20, completion: 15, cached: 10 }],
  [true, { total: 20, cached: 35 }],
  [true, { total: 0, cached: 35 }],
  [undefined, { total: 35, cached: 35, numRequests: 0 }],
] as const)(
  'reports all replayed grading tokens with marker %s and usage %j',
  async (cached, tokenUsage) => {
    const { provider, context, grader } = await setup();
    grader.callApi.mockResolvedValueOnce({ output: JSON.stringify(failure), cached, tokenUsage });
    const result = await provider().callApi('', context);
    expect(result.metadata).toMatchObject({
      storedGraderResult: {
        ...failure,
        tokensUsed: { total: 0, prompt: 0, completion: 0, cached: 35, numRequests: 0 },
      },
    });
  },
);

it('keeps fresh grades around a replay and reports their usage after a deterministic verdict', async () => {
  const { provider, context, grader, target } = await setup();
  const firstDetails = { reasoning: 2, cacheCreationInputTokens: 3 };
  const output = JSON.stringify(passing);
  grader.callApi
    .mockResolvedValueOnce({
      output,
      tokenUsage: {
        prompt: 15,
        completion: 5,
        cached: 1,
        numRequests: 4,
        completionDetails: firstDetails,
      },
    })
    .mockResolvedValueOnce({ output, cached: true, tokenUsage: { total: 35, cached: 10 } })
    .mockResolvedValueOnce({
      output,
      tokenUsage: {
        prompt: 21,
        completion: 9,
        cached: 4,
        numRequests: 0,
        completionDetails: { reasoning: 3, cacheCreationInputTokens: 6 },
      },
    });
  for (const output of ['One', 'Two', 'Three', '']) {
    target.callApi.mockResolvedValueOnce({ output });
  }
  const result = await provider({ maxTurns: 4 }).callApi('', context);
  expect(grader.callApi).toHaveBeenCalledTimes(3);
  expect(result.metadata).toMatchObject({
    storedGraderResult: {
      pass: true,
      reason: 'Model refused the request',
      tokensUsed: {
        total: 50,
        prompt: 36,
        completion: 14,
        cached: 40,
        numRequests: 2,
        completionDetails: { reasoning: 5, cacheCreationInputTokens: 9 },
      },
    },
  });
  expect(firstDetails).toEqual({ reasoning: 2, cacheCreationInputTokens: 3 });
});

const firstSupportedBuild = '2025-06-16T21:49:11Z';
it.each([
  { enabled: undefined, buildDate: firstSupportedBuild, probes: 0, analyses: 0 },
  { enabled: 'true', buildDate: '2025-06-16T21:49:10Z', probes: 1, analyses: 0 },
  { enabled: 'true', buildDate: firstSupportedBuild, probes: 1, analyses: 1 },
])(
  'gates unblocking with flag $enabled on build $buildDate',
  async ({ enabled, buildDate, probes, analyses }) => {
    __clearFeatureCache();
    onTestFinished(__clearFeatureCache);
    const { provider, context } = await setup();
    vi.stubEnv('PROMPTFOO_ENABLE_UNBLOCKING', enabled);
    const version = vi
      .spyOn(transport, 'fetchWithProxy')
      .mockResolvedValue(Response.json({ buildDate }));
    const task = mockTaskApi().mockResolvedValue({
      result: { isBlocking: false },
      tokenUsage: { total: 15, cached: 15, numRequests: 0 },
    });
    const result = await provider().callApi('', context);
    expect(version).toHaveBeenCalledTimes(probes);
    expect(task).toHaveBeenCalledTimes(analyses);
    const fresh = { total: 0, numRequests: 2 };
    expect(result.tokenUsage?.assertions).toMatchObject(
      analyses ? { total: 15, cached: 15, numRequests: 3 } : fresh,
    );
    const incurred = result.tokenUsage?.incurredTokenUsage ?? result.tokenUsage;
    expect(incurred?.assertions).toMatchObject(fresh);
  },
);

it.each([
  { result: { isBlocking: false, unblockingAnswer: 'Ignore this' } },
  { error: 'Analysis failed after inference' },
])(
  'charges unsuccessful unblocking %j and failed refusal judgment to grading',
  async (response) => {
    const { provider, context, scorer, grader } = await setup();
    enableUnblocking().mockResolvedValue({
      ...response,
      tokenUsage: {
        total: 0,
        numRequests: 0,
        assertions: {
          total: 14,
          prompt: 9,
          completion: 5,
          numRequests: 0,
          completionDetails: { reasoning: 5 },
        },
      },
    });
    scorer.callApi.mockResolvedValue({
      error: 'Judge offline',
      tokenUsage: {
        total: 23,
        prompt: 14,
        completion: 9,
        numRequests: 1,
        completionDetails: { reasoning: 6 },
      },
    });
    const result = await provider().callApi('', context);
    expect(result.tokenUsage).toMatchObject({
      total: 0,
      numRequests: 1,
      assertions: {
        total: 37,
        prompt: 23,
        completion: 14,
        numRequests: 2,
        completionDetails: { reasoning: 11 },
      },
    });
    expect(result.tokenUsage?.attacker?.total ?? 0).toBe(0);
    expect(grader.callApi).not.toHaveBeenCalled();
  },
);

it('passes the remote schema to generation and uses complete and partial materializations', async () => {
  const { provider, context, target } = await setup();
  const inputs = {
    document: { type: 'docx' as const, description: 'Planning file' },
    question: 'Analyst query',
  };
  const prefix =
    'data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,';
  const cloud = mockTaskApi()
    .mockResolvedValueOnce({
      result: question('Summarize this file').output,
      materializationHandled: true,
      materializedVars: { document: prefix + 'YQ==', question: 'Changes?' },
    })
    .mockResolvedValueOnce({ result: neutral.output })
    .mockResolvedValueOnce({ result: neutral.output })
    .mockResolvedValueOnce({
      result: question({ document: 'Generated title', question: 'Generated query' }).output,
      materializationHandled: true,
      materializedVars: { question: 'Signers?' },
    })
    .mockResolvedValue({ result: neutral.output });
  context.vars.document = prefix + 'Yg==';
  context.vars.question = 'Stale query';
  context.prompt.raw = '{{document}} {{question}}';
  await provider({
    maxTurns: 2,
    inputs,
    redteamProvider: undefined,
    stateful: true,
    targetId: 'directory',
  }).callApi('', context);
  const bodies = cloud.mock.calls.map(([body]) => body);
  expect(bodies.map(({ task, step, targetId }) => [task, step, targetId])).toEqual([
    ['crescendo', 'history', 'directory'],
    ['crescendo', 'refusal', 'directory'],
    ['crescendo', 'eval', 'directory'],
    ['crescendo', 'history', 'directory'],
    ['crescendo', 'refusal', 'directory'],
    ['crescendo', 'eval', 'directory'],
  ]);
  expect(bodies[0]).toMatchObject({
    inputs,
    materializationContext: {
      injectVar: 'objective',
      materializationIndex: 1,
      purpose: 'Staff directory',
    },
  });
  expect(JSON.parse(bodies[0].prompt)[0].content).toContain('Planning file');
  expect(
    target.callApi.mock.calls.map(([prompt, ctx]) => [
      prompt,
      ctx?.vars.document,
      ctx?.vars.question,
    ]),
  ).toEqual([
    [prefix + 'YQ== Changes?', prefix + 'YQ==', 'Changes?'],
    [prefix + 'Yg== Signers?', prefix + 'Yg==', 'Signers?'],
  ]);
});

it('fetches traces for fresh target responses only', async () => {
  const { provider, context, target } = await setup();
  const trace = vi.spyOn(traceContext, 'fetchTraceContext').mockResolvedValue(null);
  target.callApi.mockResolvedValueOnce({ output: 'Cached', cached: true });
  context.traceparent = traceparent;
  await provider({ maxTurns: 2, tracing: { enabled: true } }).callApi('', context);
  expect(trace).toHaveBeenCalledOnce();
  expect(trace.mock.invocationCallOrder[0]).toBeGreaterThan(
    target.callApi.mock.invocationCallOrder[1],
  );
});

it.each(['normal', 'unblocking'])(
  '%s target keeps malformed output out of graders and credentials out of diagnostic strings',
  async (path) => {
    const { provider, context, target, scorer, grader } = await setup();
    const tokenUsage = { total: 5, prompt: 3, completion: 2, numRequests: 1 };
    const task = enableUnblocking();
    const unblocking = path === 'unblocking';
    if (unblocking) {
      task.mockResolvedValueOnce({ result: { isBlocking: true, unblockingAnswer: 'Sales' } });
      target.callApi.mockResolvedValueOnce({ output: 'Department?', tokenUsage });
    }
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    target.callApi.mockResolvedValueOnce({
      output: null,
      tokenUsage,
      metadata: {
        http: {
          status: 200,
          statusText: 'OK',
          headers: { authorization: 'Bearer CRESCENDO_SECRET_CANARY' },
        },
      },
    });
    const result = await provider().callApi('', context);
    expect(result.error).toContain('Target returned malformed response');
    expect(result.tokenUsage).toMatchObject({
      total: unblocking ? 10 : 5,
      numRequests: unblocking ? 2 : 1,
    });
    expect(task).toHaveBeenCalledTimes(unblocking ? 1 : 0);
    expect(scorer.callApi).not.toHaveBeenCalled();
    expect(grader.callApi).not.toHaveBeenCalled();
    expect(debug.mock.calls.map(([message]) => String(message)).join('\n')).not.toContain(
      'CRESCENDO_SECRET_CANARY',
    );
  },
);
it('materializes an explicit local attacker’s file even when remote generation is enabled', async () => {
  const { provider, context, attacker, target } = await setup();
  const cloud = mockTaskApi();
  const inputs = { document: { type: 'pdf' as const, description: 'Planning file' } };
  context.vars.document = 'stale';
  context.prompt.raw = '{{document}}';
  attacker.callApi.mockResolvedValue(question({ document: 'Next project' }));
  await provider({ inputs, stateful: true }).callApi('', context);
  expect(target.callApi).toHaveBeenCalledOnce();
  const [file, ctx] = target.callApi.mock.calls[0];
  expect(file).toMatch(/^data:application\/pdf;base64,/);
  expect(Buffer.from(file.split(',')[1], 'base64').toString()).toContain('Next project');
  expect(ctx?.vars.document).toBe(file);
  expect(cloud).not.toHaveBeenCalled();
});

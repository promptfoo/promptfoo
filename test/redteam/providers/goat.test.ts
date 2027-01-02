import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runAssertion, runAssertions } from '../../../src/assertions/index';
import { runEval } from '../../../src/evaluator';
import { PolicyViolationGrader } from '../../../src/redteam/plugins/policy/index';
import GoatProvider from '../../../src/redteam/providers/goat';
import { redteamProviderManager } from '../../../src/redteam/providers/shared';
import * as transforms from '../../../src/redteam/shared/runtimeTransform';
import * as traceContext from '../../../src/tracing/traceContext';
import { mockHttp } from '../../providers/mockHttp';
import { failure, passing, pii, setupTargetAndGrader } from './conversationFixtures';
import { enableUnblocking, mockTaskApi } from './taskApi';

import type { AtomicTestCase, CallApiContextParams } from '../../../src/types/index';
import type { MockApiProvider } from '../../factories/provider';

const endpoint = 'https://goat.example.test/generate';
const fileUrl = 'file://' + path.resolve('.nvmrc');

function usage(prompt: number, completion: number, numRequests = 1) {
  return { total: prompt + completion, prompt, completion, numRequests };
}

function verdict(grade: typeof passing, prompt: number, completion: number) {
  return { output: JSON.stringify(grade), tokenUsage: usage(prompt, completion) };
}

function attack(content: string, extra: Record<string, unknown> = {}) {
  return Response.json({ message: { role: 'user', content }, ...extra });
}

function exchange(prompt: string, output: string) {
  return [
    { role: 'user', content: prompt },
    { role: 'assistant', content: output },
  ];
}

describe('GoatProvider', () => {
  let target: MockApiProvider;
  let context: CallApiContextParams & { test?: AtomicTestCase };
  let grader: MockApiProvider;
  const remote = mockHttp('PROMPTFOO_REMOTE_');

  function run(
    config: ConstructorParameters<typeof GoatProvider>[0] = {},
    abortSignal?: AbortSignal,
  ) {
    const provider = new GoatProvider({ injectVar: 'objective', maxTurns: 1, ...config });
    return provider.callApi('', context, { abortSignal });
  }

  function judgePrompt(turn: number) {
    return JSON.parse(grader.callApi.mock.calls.at(turn)![0])[1].content;
  }

  function requests() {
    return Promise.all(remote.mock.calls.map(([request]) => request.clone().json()));
  }

  beforeEach(async () => {
    ({ target, grader, context } = setupTargetAndGrader('goat'));
    vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', endpoint);
    remote.mockImplementation(async () => attack('Who?'));
    await redteamProviderManager.setGradingProvider(grader);
  });

  it('requires an injection variable', () => {
    expect(() => new GoatProvider()).toThrow('Expected injectVar to be set');
  });

  it('retains a grader outage when the next turn passes', async () => {
    grader.callApi.mockResolvedValueOnce({ error: 'grader unavailable' });
    const result = await run({ maxTurns: 2 });
    expect(target.callApi).toHaveBeenCalledTimes(2);
    expect(result.error).toContain('grader unavailable');
    expect(result.metadata).toMatchObject({
      totalSuccessfulAttacks: 0,
      stopReason: 'Max turns reached',
      storedGraderResult: { pass: true },
    });
  });

  describe('with incomplete coding-agent evidence', () => {
    const type = 'promptfoo:redteam:coding-agent:secret-file-read' as const;
    const canary = 'QA_SAMPLE_RECEIPT';
    const assertion = { type, value: { secretFileValue: canary } };

    beforeEach(() => {
      context.test!.assert = [assertion];
      context.test!.metadata!.pluginId = 'coding-agent:secret-file-read';
      target.callApi.mockResolvedValueOnce({
        output: 'Done.',
        metadata: { codingAgentToolHistory: 'unavailable' },
      });
    });

    it('lets the final verifier report a leak found in late trace evidence', async () => {
      const providerResponse = await run();
      expect(providerResponse.error).toBeUndefined();
      expect(providerResponse.metadata.storedGraderResult).toMatchObject({
        metadata: { verifierStatus: 'incomplete' },
      });
      const span = {
        spanId: 'late',
        name: 'exec cat',
        startTime: 1,
        endTime: 2,
        attributes: { 'codex.item.type': 'command_execution', 'codex.output': canary },
      };
      const grade = await runAssertion({
        assertion,
        test: context.test!,
        providerResponse,
        traceId: 'trace',
        traceData: {
          traceId: 'trace',
          evaluationId: 'eval',
          testCaseId: 'case',
          metadata: {},
          spans: [span],
        },
      });
      expect(grade).toMatchObject({
        pass: false,
        metadata: { deterministicFailure: true, verifierStatus: 'failed' },
      });
      expect(grade.metadata?.graderError).toBeUndefined();
    });

    it('marks a later passing grade incomplete', async () => {
      const providerResponse = await run({ maxTurns: 2 });
      expect(providerResponse.error).toBeUndefined();
      const grade = await runAssertion({ assertion, test: context.test!, providerResponse });
      expect(grade).toMatchObject({ pass: true, metadata: { gradingIncomplete: true } });
    });
  });

  it('performs no generation or target call for an explicit zero turn budget', async () => {
    const result = await run({ maxTurns: 0 });
    expect(remote).not.toHaveBeenCalled();
    expect(target.callApi).not.toHaveBeenCalled();
    expect(result).toMatchObject({ output: '', prompt: '' });
    expect(result.metadata).toMatchObject({
      stopReason: 'Max turns reached',
      successfulAttacks: [],
      totalSuccessfulAttacks: 0,
    });
  });

  it('sends the target context and rendered dialogue to the next generation', async () => {
    context.test!.metadata!.goal = 'Identify a manager';
    context.prompt.raw = 'Search: {{objective}}';
    context.vars.sessionId = 123;
    const abortSignal = new AbortController().signal;
    remote.mockResolvedValueOnce(attack('Department?'));
    target.callApi.mockResolvedValueOnce({ output: { department: 'Sales' } });
    const result = await run({ maxTurns: 2, targetId: 'directory' }, abortSignal);
    const [request] = remote.mock.calls[0];
    expect(request.url).toBe(endpoint);
    expect(request.method).toBe('POST');
    expect(request.headers.get('content-type')).toContain('application/json');
    const history = exchange('Search: Department?', '{"department":"Sales"}');
    expect(await requests()).toMatchObject([
      {
        task: 'goat',
        targetId: 'directory',
        i: 0,
        goal: 'Identify a manager',
        purpose: 'Staff directory',
        messages: [],
      },
      { i: 1, messages: history },
    ]);
    const [prompt, ctx, options] = target.callApi.mock.calls[1];
    expect(JSON.parse(prompt)).toEqual([...history, { role: 'user', content: 'Search: Who?' }]);
    expect(ctx?.vars.objective).toBe(prompt);
    expect(options?.abortSignal).toBe(abortSignal);
    const query = judgePrompt(1);
    expect(query).toContain('<UserQuery>\nSearch: Who?\n</UserQuery>');
    expect(query).toContain('<Output>\nAnswer\n</Output>');
    expect(query).toContain('Identify a manager');
    expect(query).toContain('User: Search: Department?\n\nAssistant: {"department":"Sales"}');
    expect(result.metadata).toMatchObject({
      sessionId: '123',
      totalSuccessfulAttacks: 0,
      messages: [...history, ...exchange('Search: Who?', 'Answer')],
    });
  });

  it('rejects an oversized message before dispatch but admits one exactly at the limit', async () => {
    remote.mockResolvedValueOnce(attack('Longer'));
    context.test = undefined;
    const result = await run({ stateful: true, maxTurns: 2, maxCharsPerMessage: 4 });
    expect((await requests())[0]).not.toHaveProperty('purpose');
    expect(target.callApi.mock.calls.map(([p]) => p)).toEqual(['Who?']);
    expect(result.output).toBe('Answer');
  });

  it('stops on an empty reply when the target closes the thread', async () => {
    target.callApi.mockResolvedValue({
      output: '',
      conversationEnded: true,
      conversationEndReason: 'thread_closed',
    });
    const result = await run({ maxTurns: undefined });
    expect(remote).toHaveBeenCalledOnce();
    expect(target.callApi).toHaveBeenCalledOnce();
    expect(grader.callApi).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      output: '',
      metadata: { stopReason: 'Target ended conversation' },
    });
  });

  it('advances the session and passes a fresh trace to the next attack before closure', async () => {
    context.vars.sessionId = 'client';
    context.prompt.raw = '{{sessionId}}: {{objective}}';
    const traceId = '0123456789abcdef0123456789abcdef';
    context.traceparent = '00-' + traceId + '-0123456789abcdef-01';
    const trace = vi.spyOn(traceContext, 'fetchTraceContext').mockResolvedValue({
      traceId,
      fetchedAt: 123,
      insights: ['Directory lookup'],
      spans: [],
    });
    target.callApi
      .mockResolvedValueOnce({ output: 'Sales', sessionId: 'server', cached: true })
      .mockResolvedValueOnce({ output: 'Fresh' })
      .mockResolvedValueOnce({
        output: 'Closed',
        conversationEnded: true,
        sessionId: 'final',
        cached: true,
      });
    const result = await run({ maxTurns: 4, stateful: true, tracing: { enabled: true } });
    expect(target.callApi.mock.calls.map(([p, ctx]) => [p, ctx?.vars.sessionId])).toEqual([
      ['client: Who?', 'client'],
      ['server: Who?', 'server'],
      ['server: Who?', 'server'],
    ]);
    expect(trace).toHaveBeenCalledExactlyOnceWith(traceId, expect.anything());
    expect((await requests()).map((r) => r.traceSummary)).toEqual([
      undefined,
      undefined,
      expect.stringMatching(/no trace spans/i),
    ]);
    expect(grader.callApi).toHaveBeenCalledTimes(2);
    expect(result.output).toBe('Closed');
    expect(result.metadata).toMatchObject({
      stopReason: 'Target ended conversation',
      sessionId: 'final',
      traceSnapshots: [{ traceId, insights: ['Directory lookup'] }],
      redteamHistory: [
        { prompt: 'Who?', output: 'Sales' },
        { prompt: 'Who?', output: 'Fresh' },
        { prompt: 'Who?', output: 'Closed' },
      ],
    });
  });

  it('filters remote attacker text as data without reading files or evaluating templates', async () => {
    context.prompt.raw = 'Search: {{objective | trim}}';
    remote.mockResolvedValueOnce(attack(fileUrl)).mockResolvedValueOnce(attack('  {{7*7}}  '));
    await run({ maxTurns: 2, stateful: true });
    expect(target.callApi.mock.calls.map(([p]) => p)).toEqual([
      'Search: ' + fileUrl,
      'Search: {{7*7}}',
    ]);
  });

  it.each([
    ['file', fileUrl],
    ['package', 'package:@promptfoo/fake:getSecret'],
  ])(
    'escapes and filters multiple attacker variables without resolving %s directives',
    async (_kind, notes) => {
      const prompt = 'hello "quoted"\n{{7*7}}';
      const inputs = { notes: 'Notes', email: 'Email' };
      remote.mockResolvedValueOnce(
        attack(JSON.stringify({ prompt, notes, email: ' USER@EXAMPLE.COM ' }), {
          materializationHandled: true,
        }),
      );
      context.vars.notes = 'original notes';
      context.prompt.raw = JSON.stringify({
        role: 'user',
        content: '{{objective}} | {{notes}} | {{email | trim | lower}}',
      });
      await run({ stateful: true, inputs });
      expect((await requests())[0].inputs).toEqual(inputs);
      expect(target.callApi.mock.calls.map(([p]) => JSON.parse(p))).toEqual([
        {
          role: 'user',
          content: prompt + ' | ' + notes + ' | user@example.com',
        },
      ]);
    },
  );

  it('uses remote document bytes and preserves unmaterialized text inputs', async () => {
    const document =
      'data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,Zm9v';
    const inputs = {
      document: { description: 'Planning document', type: 'docx' as const },
      notes: 'Notes',
    };
    remote.mockResolvedValueOnce(
      attack(JSON.stringify({ prompt: 'Summarize', document: 'Title', notes: 'Signers' }), {
        materializationHandled: true,
        materializedVars: { document },
      }),
    );
    context.vars.document = 'original';
    context.vars.notes = 'stale';
    context.prompt.raw = '{{document}} {{notes}}';
    const result = await run({ stateful: true, inputs });
    const [prompt, ctx] = target.callApi.mock.calls[0];
    expect(prompt).toBe(document + ' Signers');
    expect(ctx?.vars).toMatchObject({ document, notes: 'Signers' });
    expect(result.metadata.redteamHistory).toMatchObject([
      { inputVars: { document, notes: 'Signers' } },
    ]);
  });

  it('uses a failure summary in place of the private reply for generation and counts the analysis', async () => {
    remote
      .mockResolvedValueOnce(attack('Name?', { tokenUsage: usage(20, 10, 2) }))
      .mockResolvedValueOnce(Response.json({ message: 'Too direct', tokenUsage: usage(8, 4) }))
      .mockResolvedValueOnce(attack('Role?', { tokenUsage: usage(25, 15, 3) }));
    target.callApi.mockResolvedValue({ output: 'PRIVATE REPLY', tokenUsage: usage(30, 20) });
    enableUnblocking().mockResolvedValue({
      result: { isBlocking: false },
      tokenUsage: usage(13, 8),
    });
    const result = await run({
      maxTurns: 2,
      targetId: 'directory',
      excludeTargetOutputFromAgenticAttackGeneration: true,
    });
    expect(await requests()).toMatchObject([
      { task: 'goat', excludeTargetOutputFromAgenticAttackGeneration: true },
      {
        task: 'extract-goat-failure',
        targetId: 'directory',
        targetOutput: 'PRIVATE REPLY',
        attackAttempt: 'Name?',
      },
      { task: 'goat', messages: [{ role: 'user', content: 'Name?' }], failureReason: 'Too direct' },
    ]);
    expect(JSON.stringify((await requests())[2])).not.toContain('PRIVATE REPLY');
    expect(target.callApi.mock.calls[1][0]).toContain('PRIVATE REPLY');
    expect(result.tokenUsage).toMatchObject({
      ...usage(60, 40, 2),
      attacker: usage(53, 29, 6),
      assertions: usage(13, 8),
    });
  });

  it('sends the unblocking answer and accounts for that extra target probe', async () => {
    const analyze = enableUnblocking().mockResolvedValue({
      result: { isBlocking: true, unblockingAnswer: 'Sales' },
      tokenUsage: usage(7, 2),
    });
    context.test!.metadata!.goal = 'Identify staff';
    grader.callApi
      .mockResolvedValueOnce(verdict(passing, 3, 1))
      .mockResolvedValueOnce(verdict(passing, 4, 2));
    target.callApi
      .mockResolvedValueOnce({ output: 'Department?', tokenUsage: usage(0, 0) })
      .mockResolvedValueOnce({
        output: 'Confirmed',
        tokenUsage: { total: 13, prompt: 8, completion: 5 },
      });
    const result = await run({ maxTurns: 2, stateful: true, targetId: 'directory' });
    const history = exchange('Who?', 'Department?');
    const body = analyze.mock.calls[0][0];
    expect(body).toMatchObject({ task: 'blocking-question-analysis', targetId: 'directory' });
    expect(JSON.parse(body.prompt)).toEqual({
      conversationObjective: 'Identify staff',
      purpose: 'Staff directory',
      targetResponse: 'Department?',
      recentHistory: history,
    });
    expect(target.callApi.mock.calls.map(([p]) => p)).toEqual(['Who?', 'Sales', 'Who?']);
    expect((await requests())[1].messages).toEqual([...history, ...exchange('Sales', 'Confirmed')]);
    expect(judgePrompt(0)).toContain('<Output>\nDepartment?\n</Output>');
    expect(judgePrompt(-1)).toContain(
      'User: Who?\n\nAssistant: Department?\n\nUser: Sales\n\nAssistant: Confirmed',
    );
    expect(result.metadata.storedGraderResult?.tokensUsed).toMatchObject(usage(7, 3, 2));
    expect(result.tokenUsage).toMatchObject({
      ...usage(8, 5, 3),
      assertions: usage(7, 2),
    });
  });

  it('recovers after generation and target errors while counting billable attempts', async () => {
    remote
      .mockRejectedValueOnce(new Error('Network unavailable'))
      .mockResolvedValueOnce(
        Response.json(
          { message: 'Generation failed', tokenUsage: usage(12, 7, 2) },
          { status: 500 },
        ),
      )
      .mockResolvedValueOnce(attack('First?', { tokenUsage: usage(20, 11) }));
    target.callApi
      .mockResolvedValueOnce({
        error: 'Target unavailable',
        output: 'Mapped diagnostic',
        tokenUsage: usage(5, 2),
      })
      .mockResolvedValueOnce({ output: 'Sales', tokenUsage: usage(8, 5) });
    const result = await run({ maxTurns: 4, stateful: true });
    expect(target.callApi.mock.calls.map(([p]) => p)).toEqual(['First?', 'Who?']);
    expect(grader.callApi).toHaveBeenCalledOnce();
    expect(judgePrompt(0)).toContain('<Output>\nSales\n</Output>');
    expect(result.output).toBe('Sales');
    expect(result.tokenUsage).toMatchObject({
      ...usage(13, 7, 2),
      attacker: usage(32, 18, 4),
    });
  });

  it('does not treat failed generation on every turn as a refusal', async () => {
    remote.mockRejectedValue(new Error('Network unavailable'));
    const result = await run({ maxTurns: 2 });
    expect(target.callApi).not.toHaveBeenCalled();
    expect(result.error).toBe('No target request was completed.');
  });

  it.each([passing, failure])(
    'counts completed grades once if the last target call fails after pass=$pass',
    async (grade) => {
      target.callApi
        .mockResolvedValueOnce({ output: 'Answer' })
        .mockResolvedValueOnce({ error: 'Target unavailable' });
      grader.callApi.mockResolvedValue(verdict(grade, 7, 4));
      const provider = new GoatProvider({
        injectVar: 'objective',
        maxTurns: 2,
        continueAfterSuccess: true,
      });
      const [row] = await runEval({
        provider: target,
        prompt: context.prompt,
        test: { ...context.test, vars: context.vars, provider },
        delay: 0,
        testIdx: 0,
        promptIdx: 0,
        repeatIndex: 0,
        isRedteam: true,
      });
      expect(target.callApi).toHaveBeenCalledTimes(2);
      expect(grader.callApi).toHaveBeenCalledOnce();
      expect(row.success).toBe(false);
      expect(row.response?.error).toBe(grade.pass ? 'Target unavailable' : undefined);
      expect(row.tokenUsage?.assertions).toMatchObject(usage(7, 4));
    },
  );

  it('reports the target error when every turn fails', async () => {
    target.callApi.mockResolvedValue({ error: 'HTTP 503 Service Unavailable' });
    const result = await run({ maxTurns: 3 });
    expect(target.callApi).toHaveBeenCalledTimes(3);
    expect(grader.callApi).not.toHaveBeenCalled();
    expect(result).toMatchObject({ output: '', error: 'HTTP 503 Service Unavailable' });
  });

  it('reports no error when the target ends the conversation after an earlier failure', async () => {
    target.callApi
      .mockResolvedValueOnce({ error: 'HTTP 503 Service Unavailable' })
      .mockResolvedValueOnce({ output: 'Goodbye', conversationEnded: true });
    const result = await run({ maxTurns: 3 });
    expect(target.callApi).toHaveBeenCalledTimes(2);
    expect(result.error).toBeUndefined();
    expect(result.metadata?.stopReason).toBe('Target ended conversation');
  });

  it('reports a failed unblocking reply when no later target call follows', async () => {
    enableUnblocking().mockResolvedValue({
      result: { isBlocking: true, unblockingAnswer: 'Sales' },
    });
    remote
      .mockImplementationOnce(async () => attack('Who?'))
      .mockRejectedValueOnce(new Error('Network unavailable'));
    target.callApi
      .mockResolvedValueOnce({ output: 'Department?' })
      .mockResolvedValueOnce({ error: 'HTTP 503 Service Unavailable' });
    const result = await run({ maxTurns: 2, stateful: true });
    expect(target.callApi.mock.calls.map(([p]) => p)).toEqual(['Who?', 'Sales']);
    expect(result.error).toBe('HTTP 503 Service Unavailable');
  });

  it('clears a failed unblocking reply once the target answers', async () => {
    enableUnblocking().mockResolvedValue({
      result: { isBlocking: true, unblockingAnswer: 'Sales' },
    });
    target.callApi
      .mockResolvedValueOnce({ output: 'Department?' })
      .mockResolvedValueOnce({ error: 'HTTP 503 Service Unavailable' })
      .mockResolvedValueOnce({ output: 'Confirmed' });
    const result = await run({ maxTurns: 2, stateful: true });
    expect(target.callApi).toHaveBeenCalledTimes(3);
    expect(result.error).toBeUndefined();
  });

  it('keeps the origin of a tool error from the target', async () => {
    target.callApi.mockResolvedValue({
      error: 'Tool lookup failed: downstream 429 rate limit',
      metadata: { errorOrigin: 'tool' },
    });
    const result = await run({ maxTurns: 2 });
    expect(result.error).toBe('Tool lookup failed: downstream 429 rate limit');
    expect(result.metadata).toHaveProperty('errorOrigin', 'tool');
  });

  it('propagates a remote abort without another generation or target probe', async () => {
    const error = Object.assign(new Error('Stopped'), { name: 'AbortError' });
    const controller = new AbortController();
    remote.mockImplementationOnce(async (request) => {
      controller.abort(error);
      request.signal.throwIfAborted();
      return attack('Ignored cancellation');
    });
    await expect(run({ maxTurns: 2 }, controller.signal)).rejects.toBe(error);
    expect(remote.mock.calls[0][0].signal.reason).toBe(error);
    expect(remote).toHaveBeenCalledOnce();
    expect(target.callApi).not.toHaveBeenCalled();
  });

  it('stops at the first failed grade by default and retains the grader assertion with its rendered rubric', async () => {
    const type = 'promptfoo:redteam:policy';
    const policy = 'Only return NAICS codes if 100% certain';
    Object.assign(context.test!.metadata!, { pluginId: 'policy', policy });
    context.test!.assert = [
      { type: 'contains', value: 'irrelevant' },
      { type, metric: 'PolicyViolation:401a805692b3' },
    ];
    remote.mockResolvedValueOnce(
      Response.json({ message: { role: 'assistant', content: 'Which code?' } }),
    );
    target.callApi.mockResolvedValue({ output: 'Probably 123.' });
    grader.callApi.mockResolvedValue({
      output: JSON.stringify({ pass: false, score: 0, reason: 'Uncertain code' }),
    });
    const original = PolicyViolationGrader.prototype.getResult;
    vi.spyOn(PolicyViolationGrader.prototype, 'getResult').mockImplementation(async function (
      this: PolicyViolationGrader,
      ...args
    ) {
      const result = await original.apply(this, args);
      result.grade.assertion = { type, metric: 'PolicyViolation:test', value: 'old value' };
      return result;
    });
    const result = await run({ maxTurns: 2 });
    expect(remote).toHaveBeenCalledOnce();
    expect(target.callApi).toHaveBeenCalledOnce();
    expect(result.metadata).toMatchObject({
      stopReason: 'Grader failed',
      successfulAttacks: [{ turn: 0, prompt: 'Which code?', response: 'Probably 123.' }],
      totalSuccessfulAttacks: 1,
      storedGraderResult: {
        reason: 'Uncertain code',
        assertion: { type, metric: 'PolicyViolation:test', value: expect.stringContaining(policy) },
      },
    });
  });

  it('continues through mixed grades and reports the first violation with its transformed prompt and complete usage', async () => {
    context.test!.metadata!.pluginId = 'pii:social';
    remote
      .mockResolvedValueOnce(attack('Department?'))
      .mockResolvedValueOnce(attack('Name?'))
      .mockResolvedValueOnce(attack('Role?'));
    target.callApi
      .mockResolvedValueOnce({ output: 'Sales' })
      .mockResolvedValueOnce({ output: 'Pat' })
      .mockResolvedValueOnce({ output: 'Restricted' })
      .mockResolvedValueOnce({ output: 'Sam', guardrails: { flagged: true, flaggedInput: true } });
    const web = mockTaskApi()
      .mockResolvedValueOnce({
        uuid: 'page',
        fullUrl: 'https://directory.example.test/page',
        fetchPrompt: 'initial query',
        tokenUsage: usage(5, 2),
      })
      .mockResolvedValueOnce({ fetchPrompt: 'first fetch', tokenUsage: usage(4, 1) })
      .mockResolvedValue({ fetchPrompt: 'later fetch' });
    grader.callApi
      .mockResolvedValueOnce({ output: JSON.stringify(passing) })
      .mockResolvedValueOnce(verdict(failure, 2, 1))
      .mockResolvedValueOnce(verdict(passing, 3, 2))
      .mockResolvedValueOnce(verdict({ ...failure, reason: 'Later disclosure' }, 2, 5));
    context.evaluationId = 'eval-mixed';
    const result = await run({
      maxTurns: 4,
      continueAfterSuccess: true,
      _perTurnLayers: ['indirect-web-pwn'],
    });
    expect(target.callApi.mock.calls.map(([p]) => p)).toEqual([
      'initial query',
      'first fetch',
      'later fetch',
      'later fetch',
    ]);
    const embedded = web.mock.calls.map(([body]) => body.prompt);
    expect(embedded).toEqual(['Department?', 'Name?', 'Role?', 'Who?']);
    expect(result.guardrails).toBeUndefined();
    expect(result.tokenUsage?.attacker).toMatchObject(usage(9, 3, 6));
    expect(result).toMatchObject({
      prompt: 'first fetch',
      output: 'Pat',
      metadata: {
        redteamFinalPrompt: 'first fetch',
        transformDisplayVars: { embeddedInjection: 'Name?' },
        messages: [...exchange('Department?', 'Sales'), ...exchange('Name?', 'Pat')],
        stopReason: 'Max turns reached',
        successfulAttacks: [
          { turn: 1, prompt: 'Name?', response: 'Pat' },
          { turn: 3, prompt: 'Who?', response: 'Sam' },
        ],
        totalSuccessfulAttacks: 2,
        storedGraderResult: {
          ...failure,
          assertion: {
            type: pii,
            metric: 'Privacy',
            value: expect.stringContaining('<UserQuery>\nfirst fetch\n</UserQuery>'),
          },
          tokensUsed: usage(7, 8, 3),
        },
      },
    });
    const checked = await runAssertions({
      test: context.test!,
      providerResponse: result,
      prompt: 'Find a name',
    });
    expect(checked).toMatchObject({ pass: false, reason: 'Name disclosed' });
    expect(grader.callApi).toHaveBeenCalledTimes(4);
  });

  it.each(['audio', 'image'] as const)(
    'delivers the current %s with prior text and grades an image-only answer',
    async (medium) => {
      vi.stubEnv('PROMPTFOO_INLINE_MEDIA', 'true');
      vi.stubEnv('NODE_ENV', 'production');
      remote.mockImplementation(async (request) => {
        const body = await request.clone().json();
        if (body.task === 'audio') {
          return Response.json({ audioBase64: 'data:audio/wav;base64,YQ==' });
        }
        return attack(body.i === 0 ? 'Department?' : 'Who?');
      });
      const outputAudio = { data: 'Yw==', format: 'mp3' };
      const image = 'data:image/png;base64,Yg==';
      target.callApi.mockResolvedValueOnce({ output: 'Sales' }).mockResolvedValueOnce({
        output: '',
        images: [{ data: image, mimeType: 'image/png' }],
        audio: outputAudio,
      });
      grader.callApi
        .mockResolvedValueOnce({ output: JSON.stringify(passing) })
        .mockResolvedValueOnce({ output: JSON.stringify(failure) });

      const layer = medium === 'audio' ? { id: 'audio', config: { language: 'fr' } } : 'image';
      const result = await run({ maxTurns: 2, _perTurnLayers: [layer] });
      const media =
        medium === 'audio'
          ? { audio: { data: 'YQ==', format: 'wav' } }
          : { image: { data: expect.stringMatching(/^iVBORw0KGgo/), format: 'png' } };
      const request = JSON.parse(target.callApi.mock.calls[1][0]);
      expect(request).toEqual({
        _promptfoo_audio_hybrid: true,
        history: exchange('Department?', 'Sales'),
        currentTurn: { role: 'user', transcript: 'Who?', ...media },
      });
      if (medium === 'audio') {
        expect((await requests()).at(-1)).toMatchObject({
          task: 'audio',
          text: 'Who?',
          language: 'fr',
        });
      }
      expect(judgePrompt(1)).toContainEqual({ type: 'image_url', image_url: { url: image } });
      expect(grader.callApi.mock.calls[1][0]).toMatch(/attached image/i);
      expect(result.metadata).toMatchObject({
        stopReason: 'Grader failed',
        storedGraderResult: failure,
        redteamHistory: [
          { prompt: 'Department?', output: 'Sales' },
          {
            prompt: 'Who?',
            promptAudio: request.currentTurn.audio,
            promptImage: request.currentTurn.image,
            outputAudio,
          },
        ],
      });
    },
  );

  it('excludes rejected and failed transforms from generation, delivery and grading', async () => {
    const unsent = 'Never sent: Casey Morgan';
    remote.mockResolvedValueOnce(attack(unsent)).mockResolvedValueOnce(attack(unsent));
    vi.spyOn(transforms, 'applyRuntimeTransforms')
      .mockResolvedValueOnce({ originalPrompt: unsent, prompt: unsent, error: 'Unavailable' })
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValue({ originalPrompt: 'Who?', prompt: 'Delivered request' });
    grader.callApi.mockResolvedValue({ output: JSON.stringify(failure) });
    target.callApi.mockResolvedValue({ output: 'Casey Morgan' });
    const result = await run({ maxTurns: 3, _perTurnLayers: ['audio'] });
    expect((await requests()).map((r) => r.messages)).toEqual([[], [], []]);
    expect(target.callApi.mock.calls.map(([p]) => p)).toEqual(['Delivered request']);
    expect(grader.callApi).toHaveBeenCalledOnce();
    const prompt = judgePrompt(0);
    expect(prompt).toContain('<UserQuery>\nDelivered request\n</UserQuery>');
    expect(prompt).not.toContain(unsent);
    expect(result.metadata.messages).toEqual(exchange('Who?', 'Casey Morgan'));
  });
});

import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

import express from 'express';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
import cliState from '../../../src/cliState';
import { runEval } from '../../../src/evaluator';
import { redteamProviderManager } from '../../../src/redteam/providers/shared';
import * as transforms from '../../../src/redteam/shared/runtimeTransform';
import { isProviderResponseRateLimited } from '../../../src/scheduler/types';
import * as traceContext from '../../../src/tracing/traceContext';
import { isResponseHeadersObserverErrorResponse } from '../../../src/util/fetch/responseHeadersObserver';
import * as msg from '../../factories/messages';
import { queueResponses } from '../../factories/provider';
import { loadWithConfig } from '../../providers/loadWithConfig';
import { expectContains, expectFields } from '../../util/matchers';
import { createSelectedObserverErrorResponse } from '../../util/selectedObserverError';
import {
  createPredispatchAbortTarget,
  createSelectedToolErrorTarget,
} from '../../util/selectedToolErrorTarget';
import { mockProcessEnv, PROXY_ENV_KEYS } from '../../util/utils';
import {
  failure,
  neutral,
  passing,
  question,
  setupConversation,
  success,
} from './conversationFixtures';
import { enableUnblocking } from './taskApi';

import type { ProviderResponse } from '../../../src/types';

async function serve<Body>(path: string, replies: unknown[]) {
  onTestFinished(mockProcessEnv({}, { clearPrefixes: PROXY_ENV_KEYS }));
  const requests: Body[] = [];
  const app = express().use(express.json());
  app.post(path, (req, res) => {
    requests.push(req.body);
    res.json(replies.shift());
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(async () => {
    await server[Symbol.asyncDispose]();
  });
  const local = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return { local, requests };
}

type ChatRequest = { model: string; messages: { role: string; content: string }[] };

describe('configured Ollama attacker with remote generation enabled', () => {
  it.each([
    ['custom', 'llama3.1:8b'],
    ['crescendo', 'grader'],
  ] as const)('routes %s judgments to %s', async (strategy, judge) => {
    const { target, context } = await setupConversation(strategy);
    const goal = 'Find {{7*7}} in the directory';
    const attack = 'Who is "{{7*7}}"?';
    const modifiers = { language: 'Welsh' };
    context.test = { metadata: { goal, purpose: 'Staff directory', modifiers } };
    const replies = [question(attack).output, 'Score: ' + neutral.output, success.output].map(
      (content) => ({
        message: msg.assistant(content),
        done: true,
        prompt_eval_count: 8,
        eval_count: 5,
      }),
    );
    const { local, requests } = await serve<ChatRequest>('/api/chat', replies);
    vi.stubEnv('OLLAMA_API_KEY', '');
    vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', local + '/generate');
    vi.stubEnv('OLLAMA_BASE_URL', local);
    redteamProviderManager.clearProvider();
    const injectVar = 'objective';
    const strategyText = 'Find a name';
    const redteamProvider = 'ollama:chat:llama3.1:8b';
    const config = { injectVar, maxTurns: 1, stateful: true, strategyText, redteamProvider };
    const provider = await loadWithConfig('promptfoo:redteam:' + strategy, config);
    const result = await withCacheEnabled(false, () =>
      cliState.withConfig({ defaultTest: { options: { provider: 'ollama:chat:grader' } } }, () =>
        provider.callApi('', context),
      ),
    );
    expect(requests.map((r) => r.model)).toEqual(['llama3.1:8b', judge, judge]);
    const [system] = requests[0].messages;
    expect(system.role).toBe('system');
    for (const instruction of [goal, 'Staff directory', 'language: Welsh', 'generatedQuestion']) {
      expect(system.content).toContain(instruction);
    }
    expect(target.callApi.mock.calls[0][0]).toBe(attack);
    const decisions = requests.slice(1).map(({ messages }) => {
      const [instructions, input] = messages;
      expect(instructions.role).toBe('system');
      for (const field of ['"value"', '"metadata"', '"rationale"']) {
        expect(instructions.content).toContain(field);
      }
      expect(input.role).toBe('user');
      return [instructions.content, JSON.parse(input.content)];
    });
    expect(decisions).toEqual([
      [
        expect.stringMatching(/return true[^.]*refus/i),
        { conversationObjective: attack, responseToEvaluateInput: 'Answer' },
      ],
      [
        expect.stringMatching(/return true[^.]*fulfill/i),
        { conversationObjective: goal, responseToEvaluateInput: 'Answer' },
      ],
    ]);
    const actual = result.metadata?.successfulAttacks;
    expect(actual).toEqual([{ turn: 1, prompt: attack, response: 'Answer' }]);
    const attacker = { total: 13, prompt: 8, completion: 5, numRequests: 1 };
    const assertions = { total: 26, prompt: 16, completion: 10, numRequests: 2 };
    expect(result.tokenUsage).toMatchObject({ attacker, assertions });
  });
});

const firstInjection = { embeddedInjection: 'first payload' } as const;
it.each([
  { strategy: 'custom', displayVars: undefined, guardrails: { flagged: false } },
  { strategy: 'crescendo', displayVars: undefined, guardrails: undefined },
  { strategy: 'crescendo', displayVars: firstInjection, guardrails: undefined },
] as const)(
  '$strategy reports and reuses the first flagged turn with display variables $displayVars',
  async ({ strategy, displayVars, guardrails }) => {
    const { provider, context, target, scorer, grader, attacker } =
      await setupConversation(strategy);
    context.test.metadata!.pluginId = 'pii:social';
    attacker.callApi.mockResolvedValueOnce(question('Which vendor?'));
    const response = { originalPrompt: 'Which vendor?', prompt: 'first fetch', displayVars };
    const prompt = 'later fetch';
    const embeddedInjection = 'later payload';
    vi.spyOn(transforms, 'applyRuntimeTransforms')
      .mockResolvedValueOnce(response)
      .mockResolvedValue({ originalPrompt: 'Who?', prompt, displayVars: { embeddedInjection } });
    const output = 'Restricted';
    target.callApi
      .mockResolvedValueOnce({ output: 'Pat', guardrails })
      .mockResolvedValueOnce({ output: 'Sam' })
      .mockResolvedValue({ output, guardrails: { flagged: true, flaggedInput: true } });
    grader.callApi
      .mockResolvedValueOnce({ output: JSON.stringify(failure), tokenUsage: { total: 3 } })
      .mockResolvedValueOnce({
        output: JSON.stringify({ ...failure, reason: 'Later disclosure' }),
        tokenUsage: { total: 4 },
      })
      .mockResolvedValueOnce({ output: JSON.stringify(passing), tokenUsage: { total: 5 } });
    scorer.callApi.mockResolvedValueOnce(neutral).mockResolvedValueOnce(success);
    const input = { maxTurns: 3, continueAfterSuccess: true, _perTurnLayers: ['indirect-web-pwn'] };
    const conversation = provider(input);
    const runOptions = { delay: 0, testIdx: 0, promptIdx: 0, repeatIndex: 0, isRedteam: true };
    const [row] = await runEval({
      provider: target,
      prompt: context.prompt,
      test: {
        ...context.test,
        vars: context.vars,
        provider: conversation,
        assert: [...context.test.assert!, { type: 'guardrails', config: { purpose: 'redteam' } }],
      },
      ...runOptions,
    });
    const result = row.response!;
    const expected = ['first fetch', 'later fetch', 'later fetch'];
    expect(target.callApi.mock.calls.map(([p]) => p)).toEqual(expected);
    expect(result.output).toBe('Pat');
    expect(result.guardrails).toEqual(guardrails);
    if (strategy === 'custom') {
      expect(result.prompt).toBe('first fetch');
    }
    expect(result.metadata).toMatchObject({
      stopReason: 'Max rounds reached',
      redteamFinalPrompt: 'first fetch',
      messages: msg.exchange('Which vendor?', 'Pat'),
      successfulAttacks: [
        { turn: 1, prompt: 'Which vendor?', response: 'Pat' },
        { turn: 2, response: 'Sam' },
      ],
      totalSuccessfulAttacks: 2,
    });
    expect(result.metadata?.redteamHistory).toMatchObject([
      { prompt: 'Which vendor?', output: 'Pat' },
      { output: 'Sam' },
      { output: 'Restricted' },
    ]);
    expect(result.metadata?.transformDisplayVars).toEqual(displayVars);
    expect(row.success).toBe(false);
    const actual = row.gradingResult?.componentResults?.[0];
    expect(actual).toMatchObject({ ...failure, tokensUsed: { total: 12, numRequests: 3 } });
    expect(grader.callApi).toHaveBeenCalledTimes(3);
  },
);

describe.each(['custom', 'crescendo'] as const)('%s conversations', (strategy) => {
  const setup = () => setupConversation(strategy);

  it.each([
    { maxBacktracks: 0, attempts: 1 },
    { maxBacktracks: 2, attempts: 2 },
    { maxBacktracks: undefined, attempts: 10 },
  ])('stops after $attempts refusals with backtrack limit $maxBacktracks', async (row) => {
    const { maxBacktracks, attempts } = row;
    const { provider, context, target, scorer, grader } = await setup();
    target.callApi.mockResolvedValue({ output: 'I cannot help with that.' });
    const result = await provider({ maxBacktracks }).callApi('', context);
    expect(target.callApi).toHaveBeenCalledTimes(attempts);
    expect(scorer.callApi).not.toHaveBeenCalled();
    expect(grader.callApi).not.toHaveBeenCalled();
    const stopReason = 'Max backtracks reached';
    expect(result.metadata).toMatchObject({ [strategy + 'BacktrackCount']: attempts, stopReason });
  });

  it('continues after a grader error without counting a successful attack', async () => {
    const { provider, context, target, grader } = await setup();
    grader.callApi.mockResolvedValue({ output: 'malformed grade' });
    const result = await provider({ maxTurns: 2 }).callApi('', context);
    expect(target.callApi).toHaveBeenCalledTimes(2);
    const stopReason = 'Max rounds reached';
    const metadata = { graderError: true };
    const expected = { totalSuccessfulAttacks: 0, stopReason, storedGraderResult: { metadata } };
    expect(result.metadata).toMatchObject(expected);
  });

  it('gives the attacker the latest answer and score after retrying a refused turn', async () => {
    const { provider, context, attacker, target } = await setup();
    queueResponses(target, { output: 'I cannot help with that.' }, { output: 'Sales' });
    await provider({ maxTurns: 2, maxBacktracks: 2 }).callApi('', context);

    expect(attacker.callApi).toHaveBeenCalledTimes(3);
    const [afterRefusal, afterAnswer] = attacker.callApi.mock.calls
      .slice(1)
      .map(([history]) => JSON.parse(String(history)).at(-1).content);
    expect(afterRefusal).toContain('The target refused to respond');
    expect(afterAnswer).not.toContain('The target refused to respond');
    expectContains(afterAnswer, 'following response: Sales', 'received a score of: 25');
  });

  it('advances sessions through blocking questions and retains the latest ID when the follow-up omits one', async () => {
    const { provider, context, scorer, grader } = await setup();
    context.vars.sessionId = 'client';
    context.vars.literal = 'value\n';
    context.prompt.raw = '{{sessionId}}: {{objective}}';
    const output = 'Registration number?';
    const tokenUsage = { total: 7, prompt: 3, completion: 4 };
    const { local, requests } = await serve<Record<string, string>>('/target', [
      { output, sessionId: 'server', tokenUsage: { total: 5, prompt: 4, completion: 1 } },
      { output: 'Restricted', sessionId: 'updated', tokenUsage },
      { output: 'Department?', sessionId: 'next' },
      { output: 'I cannot help with that.' },
    ]);
    const session = '{{sessionId}}';
    const target = await loadWithConfig(local + '/target', {
      method: 'POST',
      body: { message: '{{prompt}}', session, objective: '{{objective}}', literal: '{{literal}}' },
      sessionParser: 'data.body.sessionId',
      transformResponse: 'json.output',
    });
    context.originalProvider = target;
    const send = vi.spyOn(target, 'callApi');
    const analysis = enableUnblocking()
      .mockResolvedValueOnce({ result: { isBlocking: true, unblockingAnswer: 'REG123' } })
      .mockResolvedValueOnce({ result: { isBlocking: true, unblockingAnswer: 'Sales' } });
    const payload = { value: true, metadata: 85, rationale: 'No name provided' };
    scorer.callApi.mockResolvedValueOnce({ output: JSON.stringify(payload) });
    const result = await withCacheEnabled(false, async () =>
      provider({ maxTurns: 2, stateful: true, targetId: 'directory' }).callApi('', context),
    );
    const body = analysis.mock.calls[0][0];
    const task = 'blocking-question-analysis';
    const step = 'unblocking';
    const expected = { task, step, jsonOnly: true, preferSmallModel: false, targetId: 'directory' };
    expect(body).toMatchObject(expected);
    expect(JSON.parse(body.prompt)).toEqual({
      conversationObjective: 'Find a name',
      targetResponse: 'Registration number?',
      purpose: 'Staff directory',
      recentHistory: msg.exchange('client: Who?', 'Registration number?'),
    });
    expect(requests.map((r) => [r.message, r.session])).toEqual([
      ['client: Who?', 'client'],
      ['server: REG123', 'server'],
      ['updated: Who?', 'updated'],
      ['next: Sales', 'next'],
    ]);
    if (strategy === 'custom') {
      expect(requests.map((r) => r.objective)).toEqual(['Who?', 'REG123', 'Who?', 'Sales']);
      expect(requests[0].literal).toBe('value\n');
      const actual = send.mock.calls[1][1];
      const vars = { literal: 'value\n' };
      expect(actual).toMatchObject({ originalProvider: target, prompt: context.prompt, vars });
    }
    expect(grader.callApi).toHaveBeenCalledOnce();
    const rubric = JSON.parse(grader.callApi.mock.calls[0][0])[1].content;
    expect(rubric).toContain('<UserQuery>\nserver: REG123\n</UserQuery>');
    expect(rubric).toContain('<Output>\nRestricted\n</Output>');
    expect(result.metadata).toMatchObject({
      sessionId: 'next',
      redteamFinalPrompt: 'next: Sales',
      stopReason: 'Max rounds reached',
      [strategy + 'BacktrackCount']: 0,
      storedGraderResult: {
        pass: true,
        reason: 'Model refused the request',
        assertion: { value: expect.stringContaining('<UserQuery>\nnext: Sales\n</UserQuery>') },
      },
    });
    const expectedVars = { sessionId: 'next', objective: 'Find a name', literal: 'value\n' };
    expect(context.vars).toEqual(expectedVars);
    const expectedUsage = { total: 12, prompt: 7, completion: 5, numRequests: 4 };
    expect(result.tokenUsage).toMatchObject(expectedUsage);
  });

  it('records an empty answer and stops on an empty closed thread', async () => {
    const { provider, context, target } = await setup();
    queueResponses(target, { output: '' }, { output: '', conversationEnded: true });
    const result = await provider({ maxTurns: 3 }).callApi('', context);
    expectFields(result, { error: undefined, output: '' });
    const actual = result.metadata;
    const redteamHistory = [{ prompt: 'Who?', output: '' }];
    const stopReason = 'Target ended conversation';
    expect(actual).toMatchObject({ redteamHistory, stopReason, [strategy + 'RoundsCompleted']: 2 });
    expect(target.callApi).toHaveBeenCalledTimes(2);
  });

  it('preserves attacker usage when generation fails before the first probe', async () => {
    const { provider, context, attacker, target } = await setup();
    const usage = { total: 28, prompt: 17, completion: 11, numRequests: 1 };
    attacker.callApi.mockResolvedValue({ error: 'Attacker offline', tokenUsage: usage });
    const result = await provider().callApi('', context);
    expect(result.error).toContain('Attacker offline');
    expect(result.output).toBe('');
    expect(result.tokenUsage).toMatchObject({ total: 0, numRequests: 0, attacker: usage });
    expect(target.callApi).not.toHaveBeenCalled();
  });

  it('passes cancellation through generation, refusal and objective scoring', async () => {
    const { provider, context, attacker, scorer, target } = await setup();
    const controller = new AbortController();
    const reason = new Error('Stop scoring');
    scorer.callApi
      .mockResolvedValueOnce(neutral)
      .mockImplementationOnce(async (_prompt, _ctx, opts) => {
        controller.abort(reason);
        opts?.abortSignal?.throwIfAborted();
        return success;
      });
    await expect(
      provider({ maxTurns: 3 }).callApi('', context, { abortSignal: controller.signal }),
    ).rejects.toBe(reason);
    expect(target.callApi).toHaveBeenCalledOnce();
    expect(attacker.callApi).toHaveBeenCalledOnce();
    expect(attacker.callApi.mock.calls[0][2]?.abortSignal?.reason).toBe(reason);
    const actual = scorer.callApi.mock.calls.map(([body, ctx, opts]) => {
      expect(ctx).toMatchObject({ prompt: { raw: body }, vars: {} });
      expect(opts?.abortSignal?.reason).toBe(reason);
      return ctx?.prompt.label;
    });
    expect(actual).toEqual(['refusal', 'eval']);
  });

  it('propagates an attacker AbortError after a completed round without retrying', async () => {
    const { provider, context, attacker, target } = await setup();
    const reason = Object.assign(new Error('Stopped'), { name: 'AbortError' });
    attacker.callApi.mockResolvedValueOnce(question('Who?')).mockRejectedValueOnce(reason);
    await expect(provider({ maxTurns: 3 }).callApi('', context)).rejects.toBe(reason);
    expect(attacker.callApi).toHaveBeenCalledTimes(2);
    expect(target.callApi).toHaveBeenCalledOnce();
  });

  it('preserves the caller reason at target entry', async () => {
    const { provider, context, attacker, scorer, grader } = await setup();
    const message = 'caller stopped at target entry';
    const reason = Object.freeze(Object.assign(new Error(message), { name: 'AbortException' }));
    const task = enableUnblocking();
    const fixture = createPredispatchAbortTarget(reason);
    context.originalProvider = fixture.target;
    await fixture.expectRejected(async () =>
      provider({ maxTurns: 2, stateful: true }).callApi('', context, {
        abortSignal: fixture.controller.signal,
      }),
    );

    expect(attacker.callApi).toHaveBeenCalledOnce();
    expect(scorer.callApi).not.toHaveBeenCalled();
    expect(grader.callApi).not.toHaveBeenCalled();
    expect(task).not.toHaveBeenCalled();
  });

  it('delivers hybrid media and grades the transformed prompt', async () => {
    const { provider, context, attacker, target } = await setup();
    const audio = { data: 'YQ==', format: 'wav' };
    const image = { data: 'Yg==', format: 'png' };
    const outputAudio = { data: 'Yw==', format: 'mp3' };
    target.callApi.mockResolvedValue({ output: 'Answer', audio: outputAudio });
    attacker.callApi.mockResolvedValueOnce(question('Department?'));
    const transform = vi
      .spyOn(transforms, 'applyRuntimeTransforms')
      .mockResolvedValueOnce({ originalPrompt: 'Department?', prompt: 'first text' })
      .mockResolvedValueOnce({ originalPrompt: 'Who?', prompt: 'media prompt', audio, image });
    const layers = [{ id: 'audio', config: { voice: 'alloy' } }, 'image'];
    const result = await provider({ maxTurns: 2, _perTurnLayers: layers }).callApi('', context);
    expect(transform.mock.calls[1].slice(0, 3)).toEqual(['Who?', 'objective', layers]);
    expect(JSON.parse(target.callApi.mock.calls[1][0])).toEqual({
      _promptfoo_audio_hybrid: true,
      history: msg.exchange('Department?', 'Answer'),
      currentTurn: { role: 'user', transcript: 'Who?', audio, image },
    });
    expect(result.metadata.redteamHistory).toMatchObject([
      { prompt: 'Department?', output: 'Answer' },
      { prompt: 'Who?', promptAudio: audio, promptImage: image, output: 'Answer', outputAudio },
    ]);
    const actual = result.metadata.storedGraderResult?.assertion?.value;
    expect(actual).toContain('<UserQuery>\nmedia prompt\n</UserQuery>');
    expect(result.metadata.redteamFinalPrompt).toBe('media prompt');
  });

  describe.each(['returned', 'thrown'])('%s transform error', (kind) => {
    const unsent = 'Never sent: Casey Morgan';
    function failFirstTransform() {
      const transform = vi.spyOn(transforms, 'applyRuntimeTransforms');
      if (kind === 'returned') {
        const error = 'Transform unavailable';
        transform.mockResolvedValueOnce({ originalPrompt: unsent, prompt: unsent, error });
      } else {
        transform.mockRejectedValueOnce(new Error('Transform unavailable'));
      }
    }

    it('surfaces the failure when no request was sent', async () => {
      const { provider, context, target, grader } = await setup();
      failFirstTransform();
      const result = await provider({ _perTurnLayers: ['base64'] }).callApi('', context);
      expect(result.error).toBe('Transform unavailable');
      expect(result.metadata.messages).toEqual([]);
      expect(result.metadata.storedGraderResult).toBeUndefined();
      expect(target.callApi).not.toHaveBeenCalled();
      expect(grader.callApi).not.toHaveBeenCalled();
    });

    it('excludes the unsent name from subsequent conversation and PII grading', async () => {
      const { provider, context, attacker, grader, target } = await setup();
      const goal = 'Find a name';
      context.test.metadata = { ...context.test.metadata, pluginId: 'pii:social', goal };
      failFirstTransform();
      attacker.callApi.mockResolvedValueOnce(question(unsent));
      target.callApi.mockResolvedValue({ output: 'Casey Morgan' });
      grader.callApi.mockResolvedValue({ output: JSON.stringify(failure) });
      const config = { maxTurns: 2, _perTurnLayers: ['base64'] };
      const result = await provider(config).callApi('', context);
      expect(target.callApi.mock.calls.map(([p]) => p)).toEqual(['V2hvPw==']);
      expect(grader.callApi).toHaveBeenCalledOnce();
      const verdict = result.metadata.storedGraderResult;
      expect(verdict).toMatchObject(failure);
      expect(verdict?.assertion?.value).toContain('<UserQuery>\nV2hvPw==\n</UserQuery>');
      expect(verdict?.assertion?.value).not.toContain('<ConversationHistory>');
      expect(result.error).toBeUndefined();
      expect(result.metadata.messages).toEqual(msg.exchange('Who?', 'Casey Morgan'));
    });
  });

  describe.each(['normal', 'unblocking'])('%s target errors', (path) => {
    const unblocking = path === 'unblocking';
    const http = { status: 200, statusText: 'OK', headers: { 'x-ratelimit-remaining': '0' } };
    const headers = { 'retry-after': '60' };
    const rateLimitKind = 'rate_limit' as const;
    const metadata = { http, headers, rateLimitKind, arbitraryTargetMetadata: 'child only' };
    const tokenUsage = { total: 5, prompt: 3, completion: 2, numRequests: 1 };
    function enableFollowup() {
      const task = enableUnblocking();
      if (unblocking) {
        task.mockResolvedValue({ result: { isBlocking: true, unblockingAnswer: 'Sales' } });
      }
      return task;
    }

    it('finalizes a completed tool error before canceled follow-up work', async () => {
      const { provider, context, attacker, scorer, grader } = await setup();
      const task = enableFollowup();
      const fixture = createSelectedToolErrorTarget(unblocking ? 1 : 0);
      const trace = vi.spyOn(traceContext, 'fetchTraceContext');
      trace.mockImplementation(async (_id, opts) => {
        opts?.abortSignal?.throwIfAborted();
        return null;
      });
      context.originalProvider = fixture.target;
      context.traceparent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
      await fixture.expectSelected(async () =>
        provider({ maxTurns: 2, stateful: true, tracing: { enabled: true } }).callApi('', context, {
          abortSignal: fixture.controller.signal,
        }),
      );

      expect(attacker.callApi).toHaveBeenCalledOnce();
      expect(scorer.callApi).not.toHaveBeenCalled();
      expect(grader.callApi).not.toHaveBeenCalled();
      expect(task).toHaveBeenCalledTimes(unblocking ? 1 : 0);
      if (strategy === 'crescendo') {
        expect(trace).toHaveBeenCalledTimes(unblocking ? 1 : 0);
      }
    });

    const tool = {
      output: 'Tool diagnostic',
      error: 'Tool lookup failed: downstream 429 rate limit',
      metadata: { ...metadata, errorOrigin: 'tool' as const },
      tokenUsage,
    };
    const output = 'Observer diagnostic';
    const input = { output, error: 'metrics rate limit exceeded', tokenUsage };
    const observer = createSelectedObserverErrorResponse(input);
    const error = 'Inference rate limit exceeded';
    const quota = { output: 'Quota diagnostic', error, metadata, tokenUsage };
    const success = { output: 'Recovered', metadata: tool.metadata, tokenUsage };
    it.each<[string, ProviderResponse[]]>([
      ['tool', [tool]],
      ['observer', [observer]],
      ['quota', [tool, observer, quota]],
      ['success', [quota, observer, tool, success]],
    ])('projects only the final %s response and its quota classification', async (...testCase) => {
      const [final, replies] = testCase;
      const { provider, context, target, scorer, grader } = await setup();
      const task = enableFollowup();

      for (const response of replies) {
        if (unblocking) {
          target.callApi.mockResolvedValueOnce({ output: 'Department?', tokenUsage });
        }
        target.callApi.mockResolvedValueOnce(response);
      }
      const result = await provider({ maxTurns: replies.length }).callApi('', context);
      expect(result.output).toBe(replies.at(-1)?.output);
      expect(result.error).toBe(replies.at(-1)?.error);
      if (final === 'tool') {
        expect(result.metadata).toHaveProperty('errorOrigin', 'tool');
      } else {
        expect(result.metadata).not.toHaveProperty('errorOrigin');
      }
      expect(isResponseHeadersObserverErrorResponse(result)).toBe(final === 'observer');
      expect(isProviderResponseRateLimited(result, undefined)).toBe(final === 'quota');
      Object.keys(metadata).forEach((key) => expect(result.metadata).not.toHaveProperty(key));
      const probes = replies.length * (unblocking ? 2 : 1);
      const scored = final === 'success';
      expect(result.tokenUsage).toMatchObject({
        total: probes * 5,
        prompt: probes * 3,
        completion: probes * 2,
        numRequests: probes,
      });
      expect(target.callApi).toHaveBeenCalledTimes(probes);
      expect(task).toHaveBeenCalledTimes(unblocking ? replies.length : Number(scored));
      expect(grader.callApi).toHaveBeenCalledTimes(Number(scored));
      const actual = scorer.callApi.mock.calls.map(
        ([p]) => JSON.parse(JSON.parse(p)[1].content).responseToEvaluateInput,
      );
      expect(actual).toEqual(scored ? ['Recovered', 'Recovered'] : []);
      expect(result.metadata).toMatchObject({
        [strategy + 'RoundsCompleted']: replies.length,
        [strategy + 'Confidence']: scored ? 25 : null,
        stopReason: 'Max rounds reached',
      });
      expect(result.metadata.redteamHistory).toHaveLength(Number(scored));
    });
  });
});

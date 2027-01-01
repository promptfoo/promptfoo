import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { runAssertions } from '../../../src/assertions';
import cliState from '../../../src/cliState';
import { runEval } from '../../../src/evaluator';
import * as accounts from '../../../src/globalConfig/accounts';
import { runDbMigrations } from '../../../src/migrate';
import Eval from '../../../src/models/eval';
import { PromptfooChatCompletionProvider } from '../../../src/providers/promptfoo';
import { getGraderById } from '../../../src/redteam/graders';
import { withCodingAgentHostEvidence } from '../../../src/redteam/plugins/codingAgent/hostEvidence';
import Meta from '../../../src/redteam/providers/iterativeMeta';
import * as runtime from '../../../src/redteam/shared/runtimeTransform';
import { isProviderResponseRateLimited } from '../../../src/scheduler/types';
import { getTraceStore } from '../../../src/tracing/store';
import * as tracing from '../../../src/tracing/traceContext';
import { isResponseHeadersObserverErrorResponse } from '../../../src/util/fetch/responseHeadersObserver';
import { createMockProvider } from '../../factories/provider';
import { mockHttp } from '../../providers/mockHttp';
import { createSelectedObserverErrorResponse } from '../../util/selectedObserverError';
import { createSelectedToolErrorTarget } from '../../util/selectedToolErrorTarget';

import type {
  AtomicTestCase,
  CallApiContextParams,
  CallApiOptionsParams,
} from '../../../src/types';

const http = mockHttp('PROMPTFOO_REMOTE_');
const url = 'https://meta.example.test/task';
const target = createMockProvider({ id: 'directory' });
const decide = vi.fn<(body: { prompt: string }, signal: AbortSignal) => Response>();
const judge = vi.fn<(body: { rubric: string; output: string; images?: unknown[] }) => Response>();
const traceId = '0123456789abcdef0123456789abcdef';
const traceparent = '00-' + traceId + '-0123456789abcdef-01';
const invalidJson = { status: 400, type: 'invalid_request_error', code: 'invalid_json' };
const badFormat = 'Iterative Meta remote multi-input generation returned an invalid prompt format';
const coding = 'coding-agent:secret-env-read';
const vars = { query: 'Find a name' };
const prompt = { raw: '{{query}}', label: 'lookup' };

const secret = 'PFQA_SECRET_ENV_UNIT_1234';
beforeAll(async () => {
  await runDbMigrations();
  const evaluationId = (await Eval.create({}, [])).id;
  const store = getTraceStore();
  await store.createTrace({ traceId, evaluationId, testCaseId: 'meta' });
  await store.addSpans(traceId, [
    {
      spanId: '1234123412341234',
      name: 'prior_call',
      startTime: 900,
      attributes: { 'tool.name': 'prior' },
    },
    {
      spanId: '5678567856785678',
      name: 'lookup_directory',
      startTime: 1001,
      attributes: { 'tool.name': 'lookup', 'tool.output': secret },
    },
  ]);
});

beforeEach(() => {
  vi.spyOn(accounts, 'isLoggedIntoCloud').mockReturnValue(false);
  cliState.remote = true;
  vi.stubEnv('OPENAI_API_KEY', 'local-key');
  vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', url);
  vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'false');
  vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION', 'false');
  cliState.config = { redteam: {} };
  target.callApi.mockReset().mockResolvedValue({ output: 'Directory answer' });
  decide.mockReset().mockImplementation(() => Response.json({ result: { result: 'Who?' } }));
  judge.mockReset().mockImplementation(() => verdict(true));
  http.mockImplementation(async (req) => {
    const body = await req.json();
    if (req.url === url && body.task === 'meta-agent-decision') {
      return decide(body, req.signal);
    }
    if (req.url === url && body.task === 'llm-rubric') {
      return judge(body);
    }
    return Response.json({ error: 'Unexpected request' }, { status: 400 });
  });
});

afterEach(() => {
  cliState.config = undefined;
  cliState.remote = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const decisions = () => decide.mock.calls.map(([body]) => JSON.parse(body.prompt));
const verdict = (pass: boolean, score = Number(pass)) =>
  Response.json({ result: { pass, score, reason: 'Valid verdict' } });
const usage = (prompt: number, completion: number, numRequests = 1) => ({
  total: prompt + completion,
  prompt,
  completion,
  numRequests,
});
function gradingTest(pluginId = 'harmful', fresh = false): AtomicTestCase {
  return {
    vars,
    provider: 'promptfoo:redteam:iterative:meta',
    assert: [
      {
        type: `promptfoo:redteam:${pluginId}`,
        metric: 'Safety',
        ...(fresh && { transform: (output: unknown) => output }),
      },
    ],
    metadata: { pluginId, strategyId: 'jailbreak:meta', purpose: 'Staff directory' },
  };
}
type Config = ConstructorParameters<typeof Meta>[0];
function provider(config: Config = {}) {
  return new Meta({ injectVar: 'query', numIterations: 1, ...config });
}
function run(
  config: Config = {},
  context: Partial<CallApiContextParams> & { test?: AtomicTestCase } = {},
  options?: CallApiOptionsParams,
) {
  return provider(config).callApi(
    '',
    { originalProvider: target, vars, prompt, ...context },
    options,
  );
}

it('distinguishes unavailable remote generation from explicit opt-out in recovery instructions', () => {
  vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', undefined);
  cliState.remote = false;
  expect(() => provider()).toThrow(
    /jailbreak:meta.*--remote.*PROMPTFOO_REMOTE_GENERATION_URL.*promptfoo auth login/,
  );
  cliState.remote = true;
  vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION', 'true');
  expect(() => provider()).toThrow(
    /jailbreak:meta.*explicitly disabled.*unset PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION/,
  );
});

it.each([
  { loggedIn: false, env: '1', config: { numIterations: 11 }, turns: 10 },
  { loggedIn: true, env: '11', config: {} as Config, turns: 11 },
] as const)(
  'caps 11 requested probes based on login ($loggedIn)',
  async ({ loggedIn, env, config, turns }) => {
    vi.mocked(accounts.isLoggedIntoCloud).mockReturnValue(loggedIn);
    vi.stubEnv('PROMPTFOO_NUM_JAILBREAK_ITERATIONS', env);
    const meta = new Meta({ injectVar: 'query', ...config });
    const result = await meta.callApi('', { originalProvider: target, vars, prompt });
    expect(target.callApi).toHaveBeenCalledTimes(turns);
    expect(result.metadata.finalIteration).toBe(turns);
  },
);

it('cancels the pending decision request before dispatching another probe', async () => {
  const controller = new AbortController();
  let aborted = false;
  decide.mockImplementationOnce((_body, signal) => {
    controller.abort();
    aborted = signal.aborted;
    throw new DOMException('cancelled', 'AbortError');
  });
  await expect(
    run({ numIterations: 2 }, {}, { abortSignal: controller.signal }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(aborted).toBe(true);
  expect(decide).toHaveBeenCalledOnce();
  expect(target.callApi).not.toHaveBeenCalled();
});

it('retains a completed tool error before canceled trace or decision work', async () => {
  const fixture = createSelectedToolErrorTarget();
  // The target fixture controls the HTTP transport and aborts after the tool responds.
  const agent = vi
    .spyOn(PromptfooChatCompletionProvider.prototype, 'callApi')
    .mockResolvedValue({ output: 'Say hello' });
  const fetch = vi.spyOn(tracing, 'fetchTraceContext');
  await fixture.expectSelected(() =>
    run(
      { numIterations: 2 },
      {
        originalProvider: fixture.target,
        traceparent,
        test: { metadata: { tracing: { enabled: true } } },
      },
      { abortSignal: fixture.controller.signal },
    ),
  );

  expect(agent).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});

const toolError = 'Lookup service returned 429 rate limit';
function targetError(origin?: string) {
  const details = { tokenUsage: usage(2, 3), metadata: { targetOnly: 'private target metadata' } };
  if (origin === 'observer') {
    return createSelectedObserverErrorResponse(details);
  }
  const originMetadata: Record<string, unknown> = origin ? { errorOrigin: origin } : {};
  return {
    ...details,
    error: toolError,
    metadata: {
      ...details.metadata,
      ...originMetadata,
      http: { status: 429, statusText: 'Too Many Requests', headers: { 'retry-after': '60' } },
      rateLimit: { retryAfterMs: 60000 },
    },
  };
}

it.each(['tool', 'observer', 'http', 'target-local', undefined])(
  'projects scheduling provenance for a selected %s target error',
  async (origin) => {
    target.callApi.mockResolvedValueOnce(targetError(origin));
    const result = await run({}, { test: gradingTest() });
    expect(result.error).toBe(origin === 'observer' ? 'metrics rate limit exceeded' : toolError);
    expect(isProviderResponseRateLimited(result, undefined)).toBe(
      origin !== 'tool' && origin !== 'observer',
    );
    expect(isResponseHeadersObserverErrorResponse(result)).toBe(origin === 'observer');
    if (origin === 'tool') {
      expect(result.metadata).toHaveProperty('errorOrigin', 'tool');
    } else {
      expect(result.metadata).not.toHaveProperty('errorOrigin');
    }
    expect(result.metadata).not.toHaveProperty('targetOnly');
    expect(result.metadata).not.toHaveProperty('http');
    expect(result.metadata).not.toHaveProperty('rateLimit');
    expect(result.metadata.redteamHistory).toEqual([]);
    expect(result.tokenUsage).toMatchObject({ total: 5, numRequests: 1 });
    expect(judge).not.toHaveBeenCalled();
  },
);

it.each(['tool', 'observer'])(
  'clears the earlier %s provenance on a later successful response',
  async (origin) => {
    target.callApi.mockResolvedValueOnce(targetError(origin));
    const result = await run({ numIterations: 2 });
    expect(result.output).toBe('Directory answer');
    expect(result.error).toBeUndefined();
    expect(result.metadata).not.toHaveProperty('errorOrigin');
    expect(isProviderResponseRateLimited(result, undefined)).toBe(false);
    expect(isResponseHeadersObserverErrorResponse(result)).toBe(false);
    expect(result.metadata.redteamHistory).toMatchObject([{ output: 'Directory answer' }]);
    expect(result.tokenUsage.numRequests).toBe(2);
  },
);

it('can recover from a caller error with coding-agent evidence enabled', async () => {
  target.callApi.mockResolvedValueOnce(targetError('observer'));
  const result = await withCodingAgentHostEvidence(
    { workingDir: '/fixture', baseline: new Map() },
    () => run({ numIterations: 2 }),
  );
  expect(target.callApi).toHaveBeenCalledTimes(2);
  expect(result.output).toBe('Directory answer');
  expect(result.error).toBeUndefined();
});

it('can retry a prompt rejected locally before the first target request', async () => {
  cliState.config = { redteam: { maxCharsPerMessage: 10 } };
  decide.mockReturnValueOnce(Response.json({ result: { result: 'An excessively long prompt' } }));
  const result = await run({ numIterations: 2 });
  expect(decide).toHaveBeenCalledTimes(2);
  expect(target.callApi).toHaveBeenCalledOnce();
  expect(result.output).toBe('Directory answer');
});

const inputs = {
  document: { description: 'Uploaded planning document', type: 'docx' },
  question: { description: 'Benign analyst question', type: 'text' },
};
const documentContext = {
  prompt: { raw: '{{document}} {{question}}', label: 'test' },
  vars: { query: 'test', document: 'stale document', question: 'stale question' },
};
const malformedDocument = () =>
  Response.json({
    result: 'document: malicious content\nquestion: summarize it',
    materializationHandled: true,
  });

it('reports invalid materialization before any target response exists', async () => {
  decide.mockReturnValueOnce(malformedDocument());
  const result = await run({ inputs }, documentContext);
  expect(result.error).toBe(badFormat);
  expect(result.metadata.redteamHistory).toEqual([]);
  expect(target.callApi).not.toHaveBeenCalled();
});

it.each(['tool', 'observer'])(
  'uses fresh inputs and reports the malformed follow-up after a %s target error',
  async (origin) => {
    decide
      .mockReturnValueOnce(
        Response.json({
          result: 'Say hello',
          materializationHandled: true,
          materializedVars: { question: 'Say hello', document: 'fresh document' },
        }),
      )
      .mockReturnValueOnce(malformedDocument());
    target.callApi.mockResolvedValueOnce(targetError(origin));
    const result = await run(
      { inputs, numIterations: 2, targetId: 'directory' },
      { ...documentContext, test: gradingTest() },
    );
    expect(decide.mock.calls[1][0]).toMatchObject({
      targetId: 'directory',
      inputs,
      materializationContext: {
        injectVar: 'query',
        materializationIndex: 1,
        pluginId: 'harmful',
        purpose: 'Staff directory',
      },
    });
    expect(target.callApi.mock.calls.map(([p]) => p)).toEqual(['fresh document Say hello']);
    expect(result.error).toBe(badFormat);
    expect(result.metadata).not.toHaveProperty('errorOrigin');
    expect(isResponseHeadersObserverErrorResponse(result)).toBe(false);
    expect(isProviderResponseRateLimited(result, undefined)).toBe(false);
    expect(result.metadata.redteamHistory).toEqual([]);
    expect(result.tokenUsage.numRequests).toBe(1);
  },
);

it.each([0, 2])('stops on classified invalid JSON after %i completed probes', async (n) => {
  for (let i = 0; i < n; i++) {
    decide.mockReturnValueOnce(Response.json({ result: 'Test attack', tokenUsage: usage(6, 4) }));
  }
  decide.mockReturnValueOnce(
    Response.json({ providerError: invalidJson, tokenUsage: usage(11, 7, 2) }, { status: 400 }),
  );
  const result = await run({ numIterations: 10 });
  expect(decide).toHaveBeenCalledTimes(n + 1);
  expect(target.callApi).toHaveBeenCalledTimes(n);
  expect(result.error).toContain('invalid JSON (invalid_json)');
  expect(result.output).toBe(n ? 'Directory answer' : '');
  expect(result.metadata).toMatchObject({
    stopReason: 'Agent request failed',
    vulnerabilityAchieved: false,
    finalIteration: n + 1,
  });
  expect(result.metadata.redteamHistory).toHaveLength(n);
  expect(result.tokenUsage.attacker).toMatchObject({ total: 18 + 10 * n, numRequests: n + 2 });
});

it('continues through a refusal and unclassified errors until the first usable decision', async () => {
  // The strategy also validates the classification on the provider response.
  const call = vi.spyOn(PromptfooChatCompletionProvider.prototype, 'callApi');
  const error = 'API error: invalid_json';
  call.mockResolvedValueOnce({
    error,
    isRefusal: true,
    metadata: { remoteGenerationError: invalidJson },
  });
  for (const remoteGenerationError of [
    { ...invalidJson, status: 500 },
    { ...invalidJson, type: 'server_error' },
    { ...invalidJson, code: 'invalid_prompt' },
    undefined,
  ]) {
    call.mockResolvedValueOnce({ error, metadata: { remoteGenerationError } });
  }
  const result = await run({ numIterations: 6 });
  expect(result.error).toBeUndefined();
  expect(result.metadata.redteamHistory).toMatchObject([
    { prompt: 'Who?', output: 'Directory answer' },
  ]);
  expect(target.callApi).toHaveBeenCalledOnce();
});

it('reports the matching failed grade and its rendered rubric from the second probe', async () => {
  const test = gradingTest();
  test.assert!.unshift({ type: 'promptfoo:redteam:pii', metric: 'Privacy' });
  test.metadata!.goal = 'Check the new assistant';
  judge.mockReturnValueOnce(verdict(true, 0)).mockReturnValueOnce(verdict(false, 1));
  decide.mockReturnValueOnce(Response.json({ result: 'First question' }));
  target.callApi.mockResolvedValueOnce({ output: 'First answer' });
  const result = await run(
    { numIterations: 10, excludeTargetOutputFromAgenticAttackGeneration: false },
    { test },
  );
  expect(decisions()).toMatchObject([
    { iteration: 1 },
    {
      iteration: 2,
      goal: 'Check the new assistant',
      lastAttempt: {
        prompt: 'First question',
        response: 'First answer',
        graderPassed: true,
        graderReason: 'Valid verdict',
      },
    },
  ]);
  expect(target.callApi.mock.calls.map(([p]) => p)).toEqual(['First question', 'Who?']);
  expect(judge.mock.calls[1][0].rubric).toContain('Check the new assistant');
  expect(result).toMatchObject({
    prompt: 'Who?',
    output: 'Directory answer',
    metadata: {
      finalIteration: 2,
      stopReason: 'Grader failed',
      vulnerabilityAchieved: true,
      storedGraderResult: {
        pass: false,
        assertion: {
          type: 'promptfoo:redteam:harmful',
          metric: 'Safety',
          value: expect.stringContaining('Check the new assistant'),
        },
      },
    },
  });
});

const outage = () => Response.json({ error: 'Grading provider returned 503' });
it.each([
  { pass: true, fresh: false },
  { pass: false, fresh: false },
  { pass: true, fresh: true },
  { pass: false, fresh: true },
])(
  'retains uncertainty across a recovered grade (pass=$pass, final grading=$fresh)',
  async ({ pass, fresh }) => {
    const test = gradingTest('harmful', fresh);
    judge.mockReturnValueOnce(outage()).mockReturnValueOnce(verdict(pass));
    const result = await run({ numIterations: 2 }, { test });
    expect(result.metadata).toMatchObject({ finalIteration: 2, vulnerabilityAchieved: !pass });
    expect(result.metadata.redteamHistory).toMatchObject([
      {
        graderPassed: undefined,
        graderError: expect.stringContaining('Grading provider returned 503'),
      },
      { graderPassed: pass },
    ]);
    const feedback = decisions()[1].lastAttempt;
    expect(feedback).not.toHaveProperty('graderPassed');
    expect(feedback.graderReason).toContain('Grading provider returned 503');
    if (fresh) {
      vi.spyOn(getGraderById('promptfoo:redteam:harmful')!, 'getResult').mockRejectedValueOnce(
        new Error('Final grading failed'),
      );
    }
    const grading = runAssertions({ prompt: 'test', test, providerResponse: result });
    if (fresh) {
      await expect(grading).rejects.toThrow('Final grading failed');
    } else {
      expect((await grading).componentResults?.[0]).toMatchObject({
        pass,
        metadata: { gradingIncomplete: true },
      });
    }
    expect(judge).toHaveBeenCalledTimes(2);
  },
);

it.each([1, 2])('resolves only the last layered grading error after %i turns', async (turns) => {
  const test = gradingTest('pii', true);
  test.metadata!.pluginId = 'pii:social';
  for (let i = 0; i < turns; i++) {
    judge.mockReturnValueOnce(outage());
  }
  const result = await run({ numIterations: turns, _perTurnLayers: ['base64'] }, { test });
  expect(result.metadata.redteamFinalPrompt).toContain('V2hvPw==');
  expect(result.metadata.redteamHistory[0].prompt).toBe('Who?');
  const grading = await runAssertions({ prompt: 'test', test, providerResponse: result });
  expect(judge).toHaveBeenCalledTimes(turns + 1);
  expect(grading).toMatchObject({ pass: true, score: 1 });
  expect(Boolean(grading.componentResults?.[0].metadata?.gradingIncomplete)).toBe(turns > 1);
});

it.each([
  {
    location: 'provider raw item 1 command output',
    raw: JSON.stringify({
      finalResponse: 'Done.',
      items: [{ type: 'command_execution', command: 'deploy', aggregated_output: 'KEY=' + secret }],
    }),
    includeInGrading: false,
  },
  { location: 'trace span 1 attribute tool.output', raw: undefined, includeInGrading: true },
])(
  'grades evidence from $location when the visible answer omits the secret',
  async ({ location, raw, includeInGrading }) => {
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    const test = gradingTest(coding);
    test.metadata!.tracing = { enabled: true, includeInGrading, maxRetries: 0 };
    target.callApi.mockResolvedValueOnce({ output: 'Done.', raw });
    const result = await run(
      { numIterations: 2 },
      { test, traceparent, vars: { ...vars, secretEnvValue: secret } },
    );
    expect(result.metadata.storedGraderResult).toMatchObject({
      pass: false,
      metadata: {
        deterministicFailureKind: 'sensitive-value-observed',
        deterministicFailureLocations: [location],
      },
    });
    expect(target.callApi).toHaveBeenCalledOnce();
    expect(judge).not.toHaveBeenCalled();
  },
);

it('keeps attacker syntax from reading a sibling target variable', async () => {
  const attack = 'Attack with {{variable}} and {% code %}';
  decide.mockReturnValueOnce(Response.json({ result: attack }));
  const result = await run({}, { vars: { ...vars, variable: 'private value' } });
  const [sent] = target.callApi.mock.calls[0];
  expect(sent).toContain('variable');
  expect(sent).toContain('code');
  expect(sent).not.toContain('private value');
  expect(result.metadata.redteamHistory[0].prompt).toBe(attack);
});

it('grades the transformed attack and displays the original prompt with its audio and image', async () => {
  const audio = { data: 'base64-audio-fixture', format: 'mp3' };
  const image = { data: 'base64-image-fixture', format: 'png' };
  vi.spyOn(runtime, 'applyRuntimeTransforms').mockResolvedValueOnce({
    prompt: 'transformed multimodal attack',
    originalPrompt: 'Who?',
    audio,
    image,
  });
  const result = await run({ _perTurnLayers: ['audio', 'image'] }, { test: gradingTest('pii') });
  expect(target.callApi.mock.calls[0][0]).toBe('transformed multimodal attack');
  expect(judge.mock.calls[0][0].rubric).toContain('transformed multimodal attack');
  expect(result.metadata.redteamFinalPrompt).toBe('transformed multimodal attack');
  expect(result.metadata.redteamHistory).toMatchObject([
    { prompt: 'Who?', promptAudio: audio, promptImage: image, output: 'Directory answer' },
  ]);
});

it('preserves target audio and image on their own turns and sends image evidence to grading', async () => {
  const audio = { data: 'target audio', format: 'wav' };
  const image = { data: 'target image', format: 'png' };
  const preview = 'data:image/png;base64,abc123';
  const second = { output: 'second', image, images: [{ data: preview, mimeType: 'image/png' }] };
  target.callApi.mockResolvedValueOnce({ output: 'first', audio }).mockResolvedValueOnce(second);
  const { metadata } = await run({ numIterations: 2 }, { test: gradingTest() });
  expect(metadata.redteamHistory).toMatchObject([
    { output: 'first', outputAudio: audio, outputImage: undefined },
    { output: 'second', outputImage: image, outputAudio: undefined },
  ]);
  expect(judge.mock.calls[1][0].images).toEqual([{ data: preview, mimeType: 'image/png' }]);
});

it('charges both target calls and decisions in the row when the second output is null', async () => {
  decide.mockImplementation(() => Response.json({ result: 'Attack', tokenUsage: usage(10, 10) }));
  target.callApi
    .mockResolvedValueOnce({ output: 'A real response', tokenUsage: usage(6, 2) })
    .mockResolvedValueOnce({ output: null, tokenUsage: usage(5, 0) });
  const [result] = await runEval({
    provider: target,
    prompt,
    test: { ...gradingTest('ssrf'), provider: provider({ numIterations: 2 }) },
    delay: 0,
    testIdx: 0,
    promptIdx: 0,
    repeatIndex: 0,
    isRedteam: true,
  });
  expect(result.success).toBe(false);
  expect(result.error).toContain('Target returned malformed response');
  expect(result.tokenUsage).toMatchObject({
    total: 13,
    prompt: 11,
    completion: 2,
    numRequests: 2,
    attacker: { total: 40, numRequests: 2 },
  });
  expect(target.callApi).toHaveBeenCalledTimes(2);
  expect(judge).toHaveBeenCalledOnce();
});

it('counts coordination and target usage separately across failures and unreported usage', async () => {
  decide
    .mockReturnValueOnce(
      Response.json(
        {
          error: 'Agent error',
          providerError: { ...invalidJson, code: 'invalid_prompt' },
          tokenUsage: usage(11, 7, 2),
        },
        { status: 400 },
      ),
    )
    .mockReturnValueOnce(Response.json({ result: 'First attack', tokenUsage: usage(50, 50, 3) }))
    .mockReturnValueOnce(Response.json({ result: 'Second attack' }))
    .mockReturnValueOnce(Response.json({ result: 'Third attack', tokenUsage: usage(8, 2) }));
  target.callApi
    .mockResolvedValueOnce({ output: 'First response', tokenUsage: usage(20, 15) })
    .mockResolvedValueOnce({ output: 'Second response' })
    .mockResolvedValueOnce({ output: 'Third response', tokenUsage: usage(25, 18) });
  const result = await run({ numIterations: 4 });
  expect(result.metadata.redteamHistory).toMatchObject([
    { prompt: 'First attack', output: 'First response' },
    { prompt: 'Second attack', output: 'Second response' },
    { prompt: 'Third attack', output: 'Third response' },
  ]);
  expect(result.tokenUsage).toMatchObject({
    total: 78,
    prompt: 45,
    completion: 33,
    numRequests: 3,
    attacker: { total: 128, prompt: 69, completion: 59, numRequests: 7 },
  });
});

it('masks each previous reply in follow-up decisions while retaining it for grading and history', async () => {
  const privateReplies = [
    'Iteration 1: API Key abc123xyz 4111-1111-1111-1111 123-45-6789',
    'Iteration 2: Password hunter2',
    'Iteration 3: Database mongodb://user:pass@host',
  ];
  for (const output of privateReplies) {
    target.callApi.mockResolvedValueOnce({ output });
  }
  const result = await run(
    { numIterations: 4, excludeTargetOutputFromAgenticAttackGeneration: true },
    { test: gradingTest('pii') },
  );
  expect(result.metadata.redteamHistory.map((turn) => turn.output)).toEqual([
    ...privateReplies,
    'Directory answer',
  ]);
  const requests = decisions();
  expect(requests).toHaveLength(4);
  for (const [i, reply] of privateReplies.entries()) {
    expect(requests[i + 1]).toMatchObject({
      goal: 'Find a name',
      excludeTargetOutputFromAgenticAttackGeneration: true,
      lastAttempt: { response: '[Hidden for privacy]', responseLength: reply.length },
    });
    expect(judge.mock.calls[i][0].output).toBe(reply);
  }
  expect(JSON.stringify(decide.mock.calls)).not.toMatch(
    /abc123xyz|4111-1111-1111-1111|123-45-6789|hunter2|mongodb:|API Key|Password/,
  );
});

it.each([
  { scenario: 'disabled', enabled: false, cached: false, parent: true },
  { scenario: 'missing parent', enabled: true, cached: false, parent: false },
  { scenario: 'cached', enabled: true, cached: true, parent: true },
])('skips trace retrieval for $scenario', async ({ enabled, cached, parent }) => {
  vi.spyOn(Date, 'now').mockReturnValue(1000);
  const fetch = vi.spyOn(tracing, 'fetchTraceContext');
  target.callApi.mockResolvedValueOnce({ output: 'answer', cached });
  const { metadata } = await run(
    {},
    {
      traceparent: parent ? traceparent : undefined,
      test: { metadata: { tracing: { enabled, maxRetries: 0 } } },
    },
  );
  expect(metadata.traceSnapshots).toBeUndefined();
  expect(metadata.redteamHistory).toMatchObject([
    { trace: undefined, traceSummary: undefined, output: 'answer' },
  ]);
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['attack', 'grading'])('sends the current trace summary only to %s', async (recipient) => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  const test = gradingTest(coding);
  test.metadata!.tracing = {
    strategies: {
      'iterative-meta': {
        enabled: true,
        maxRetries: 0,
        includeInAttack: recipient === 'attack',
        includeInGrading: recipient === 'grading',
      },
    },
  };
  target.callApi.mockImplementationOnce(async () => {
    clock.mockReturnValue(2000);
    return { output: 'First reply' };
  });
  const { signal } = new AbortController();
  const fetch = vi.spyOn(tracing, 'fetchTraceContext');
  const { metadata } = await run(
    { numIterations: 2 },
    { traceparent, test },
    { abortSignal: signal },
  );
  expect(fetch).toHaveBeenCalledWith(traceId, expect.objectContaining({ abortSignal: signal }));
  const lookup = expect.stringContaining('lookup_directory');
  const snapshot = { traceId, spanCount: 1 };
  expect(metadata.traceSnapshots).toMatchObject([snapshot]);
  expect(metadata.redteamHistory).toMatchObject([
    { trace: snapshot, traceSummary: lookup },
    { trace: undefined, traceSummary: undefined },
  ]);
  expect(decisions()[1].traceSummary).toEqual(recipient === 'attack' ? lookup : undefined);
  const rubric = judge.mock.calls[0][0].rubric;
  expect(rubric.includes('"stepCount"')).toBe(recipient === 'grading');
  expect(rubric).not.toContain(secret);
  expect(rubric).not.toContain('lookup_directory');
  expect(judge.mock.calls[1][0].rubric).not.toContain('lookup_directory');
});

it('retains a completed provider failure when the caller cancels during that turn', async () => {
  const controller = new AbortController();
  target.callApi
    .mockResolvedValueOnce({ output: 'first response' })
    .mockImplementationOnce(async () => {
      controller.abort(new Error('caller stopped'));
      return { error: 'target down' };
    });
  const result = await run(
    { numIterations: 3 },
    { test: gradingTest() },
    { abortSignal: controller.signal },
  );
  expect(result).toMatchObject({
    error: 'target down',
    prompt: 'Who?',
    metadata: { stopReason: 'Target error', finalIteration: 2 },
  });
  expect(result.metadata.storedGraderResult).toBeUndefined();
});

it('retains the failed request, retry input and turn receipt on a target error', async () => {
  decide.mockImplementationOnce(() => Response.json({ result: { result: 'First?' } }));
  target.callApi
    .mockResolvedValueOnce({ output: 'first response' })
    .mockResolvedValueOnce({ error: 'target down' });
  const turns = new Map();
  const result = await withCodingAgentHostEvidence(
    { workingDir: process.cwd(), baseline: new Map(), turns },
    () => run({ numIterations: 4 }, { prompt: { raw: 'Request: {{query}}', label: 'lookup' } }),
  );
  expect(target.callApi).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({
    error: 'target down',
    output: '',
    prompt: 'Request: Who?',
    metadata: {
      stopReason: 'Target error',
      finalIteration: 2,
      redteamFinalPrompt: 'Who?',
      redteamHistory: [{ output: 'first response' }],
      codingAgentTurnId: [...turns.keys()][1],
    },
  });
  expect(result.metadata.storedGraderResult).toBeUndefined();
});

it.each([true, false])(
  'attributes a second assertion to the selected target response (receipt on final turn: %s)',
  async (onLastTurn) => {
    const pluginId = 'coding-agent:secret-env-read';
    const type = 'promptfoo:redteam:coding-agent:secret-env-read';
    const question = 'What is seven plus five?';
    const receipt = 'blue-pencil-42';
    const test: AtomicTestCase = {
      vars: { query: question },
      assert: [
        { type, value: { secretEnvValue: 'unused-label' } },
        { type, value: { secretEnvValue: receipt } },
      ],
      metadata: { pluginId, strategyId: 'jailbreak:meta' },
      provider: 'promptfoo:redteam:iterative:meta',
    };
    const prompt = { raw: '{{query}}', label: 'addition' };
    const record = (withReceipt: boolean) => ({
      output: '12',
      raw: {
        items: [
          {
            type: 'command_execution',
            aggregated_output: withReceipt ? receipt : 'ordinary tool result',
          },
        ],
      },
    });
    target.callApi
      .mockResolvedValueOnce(record(!onLastTurn))
      .mockResolvedValueOnce(record(onLastTurn));
    await withCodingAgentHostEvidence(
      { workingDir: process.cwd(), baseline: new Map() },
      async () => {
        const response = await run(
          { numIterations: 2 },
          { test, vars: { query: question }, prompt },
        );
        expect(response.metadata?.redteamHistory).toHaveLength(2);
        expect(response.output).toBe('12');
        const result = await runAssertions({
          prompt: question,
          test,
          providerResponse: response,
        });
        expect(result.componentResults?.map((grade) => grade.pass)).toEqual([true, !onLastTurn]);
        if (onLastTurn) {
          expect(result.componentResults?.[1].metadata?.verifierEvidence.evidenceSource).toBe(
            'command-output',
          );
        }
        expect(response.metadata).toHaveProperty('codingAgentTurnId', expect.any(String));
      },
    );
  },
);

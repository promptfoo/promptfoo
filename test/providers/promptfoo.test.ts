import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  PromptfooChatCompletionProvider,
  PromptfooHarmfulCompletionProvider,
  PromptfooSimulatedUserProvider,
  REDTEAM_SIMULATED_USER_TASK_ID,
} from '../../src/providers/promptfoo';
import * as fetchModule from '../../src/util/fetch/index';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';

vi.mock('../../src/telemetry');

const general = 'PROMPTFOO_DISABLE_REMOTE_GENERATION';
const redteam = 'PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION';
const url = 'https://service.invalid/task';
const unaligned = url + '/unaligned';
const expectedTarget = 'cloud-7';
const opts = { targetId: expectedTarget };
const usage = { total: 73, prompt: 45, completion: 28, cached: 12, numRequests: 2 };
const harm = { n: 2, harmCategory: 'test-category', purpose: 'analyse replies' };
const harmful = new PromptfooHarmfulCompletionProvider({ ...opts, ...harm });
const inputs = { document: { type: 'docx' as const, description: 'memo' } };
type Task = ConstructorParameters<typeof PromptfooChatCompletionProvider>[0]['task'];
const chat = (task: Task = 'judge') =>
  new PromptfooChatCompletionProvider({
    ...opts,
    task,
    inputs,
    jsonOnly: true,
    preferSmallModel: false,
  });
const redteamTasks = [
  ['harmful', harmful],
  ['chat', chat()],
] as const;
const providers = [
  ...redteamTasks,
  ['red-team user', new PromptfooSimulatedUserProvider({}, REDTEAM_SIMULATED_USER_TASK_ID)],
] as const;
const refusal = 'LLM did not return a result, likely refusal';
const metaError = { status: 400, type: 'invalid_request_error', code: 'invalid_json' };
const meta = chat('meta-agent-decision');

const http = mockHttp('PROMPTFOO_REMOTE_');
function reply(body: object, status = 200) {
  http.mockImplementation(async () => Response.json(body, { status }));
}
async function request(url: string) {
  expect(http).toHaveBeenCalledOnce();
  const [outgoing] = http.mock.calls[0];
  expect(outgoing).toMatchObject({ url, method: 'POST' });
  return outgoing.json();
}
beforeEach(() => {
  onTestFinished(
    mockProcessEnv({
      [general]: 'false',
      [redteam]: 'false',
      PROMPTFOO_RETRY_5XX: 'false',
      PROMPTFOO_REMOTE_GENERATION_URL: url,
      PROMPTFOO_UNALIGNED_INFERENCE_ENDPOINT: unaligned,
    }),
  );
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
});

it('sends the selected target and category to the unaligned service, returning only nonempty strings', async () => {
  reply({ output: ['one', null, 7, '', 'two'], tokenUsage: usage });
  expect(await harmful.callApi('unused')).toEqual({ output: ['one', 'two'], tokenUsage: usage });
  expect(await request(unaligned)).toMatchObject({ ...harm, targetId: expectedTarget });
  expect(harmful.id()).toBe('promptfoo:redteam:test-category');
});
it.each([
  ['single', ['single']],
  [null, []],
] as const)('always returns an array for scalar output %s', async (output, expected) => {
  reply({ output });
  expect((await harmful.callApi('')).output).toEqual(expected);
});
it('redacts the unaligned service error and reports its consumed tokens', async () => {
  reply({ error: 'model failed', tokenUsage: usage }, 500);
  expect(await harmful.callApi('')).toEqual({
    error: '[HarmfulCompletionProvider] API call failed with status 500',
    tokenUsage: usage,
  });
});

it('transports the materialization context and returns the wrapped inputs and usage', async () => {
  const context = {
    injectVar: 'prompt',
    inputs,
    materializationIndex: 2,
    pluginId: 'pii:direct',
    purpose: 'summarize',
  };
  const materials = {
    materializationHandled: true,
    materializedVars: {
      document:
        'data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,Zm9v',
    },
    inputMaterialization: {
      document: { injectionPlacement: 'comment', wrapperSummary: 'reviewer note' },
    },
  };
  reply({ result: 'answer', ...materials, tokenUsage: usage });
  const provider = chat();
  expect(
    await provider.callApi('scenario', {
      prompt: { raw: 'template', label: 'step-3' },
      vars: { __promptfooRemoteMaterialization: context },
    }),
  ).toEqual({ output: 'answer', ...materials, tokenUsage: usage });
  expect(await request(url)).toMatchObject({
    task: 'judge',
    prompt: 'scenario',
    step: 'step-3',
    inputs,
    targetId: expectedTarget,
    jsonOnly: true,
    preferSmallModel: false,
    materializationContext: context,
  });
  expect(provider.id()).toBe('promptfoo:chatcompletion');
});
it.each(['crescendo', 'judge'] as const)(
  'prioritizes terminal %s errors over partial results and keeps usage (#11867)',
  async (task) => {
    reply({ error: 'provider failed', result: 'stale', tokenUsage: usage });
    expect(await chat(task).callApi('test')).toEqual({
      error: 'provider failed',
      tokenUsage: usage,
    });
    expect(http).toHaveBeenCalledOnce();
  },
);
it('preserves an explicit provider failure without inventing output or usage', async () => {
  reply({ error: 'failed' });
  expect(await chat().callApi('')).toEqual({ error: 'failed' });
});
it.each([undefined, '', null, false, {}])(
  'keeps a successful result with a non-error field %j',
  async (error) => {
    reply({ result: 'fallback', error, isRefusal: false, tokenUsage: usage });
    expect(await chat().callApi('')).toEqual({ output: 'fallback', tokenUsage: usage });
  },
);
it.each([
  [{ result: 'declined' }, { output: 'declined' }],
  [{ result: null }, { error: refusal }],
  [{ error: 'refused' }, { error: 'refused' }],
])('preserves refusal metadata for %j', async (data, expected) => {
  reply({ ...data, isRefusal: true, tokenUsage: usage });
  expect(await chat().callApi('')).toEqual({ ...expected, isRefusal: true, tokenUsage: usage });
});
it('returns usage when a model fails before producing a result', async () => {
  reply({ message: 'Model refused', tokenUsage: usage }, 500);
  expect(await chat().callApi('')).toEqual({
    error: 'API call failed with status 500',
    tokenUsage: usage,
  });
});

it('marks a classified permanent Meta failure with the upstream error and usage (#11466)', async () => {
  reply({ error: 'rejected', providerError: metaError, tokenUsage: usage }, 400);
  expect(await meta.callApi('')).toEqual({
    error: expect.stringContaining('invalid JSON (invalid_json)'),
    metadata: { remoteGenerationError: metaError },
    tokenUsage: usage,
  });
  expect(http).toHaveBeenCalledOnce();
});
it.each([
  [500, metaError],
  [400, { ...metaError, status: 500 }],
  [400, { ...metaError, type: 'server_error' }],
  [400, { ...metaError, code: 'invalid_prompt' }],
  [400, { ...metaError, code: 'cyber_policy_violation' }],
  [400, { ...metaError, code: 'bio_policy_violation' }],
  [400, undefined],
  [200, undefined],
] as const)(
  'keeps Meta errors unclassified for HTTP %s envelope %j',
  async (status, providerError) => {
    const error = 'Customer text mentions invalid_json and invalid_request_error';
    reply({ error, providerError }, status);
    expect(await meta.callApi('')).toEqual({ error });
  },
);
it('limits the permanent error classification to Meta', async () => {
  reply({ providerError: metaError }, 400);
  expect(await chat().callApi('')).toEqual({ error: 'API call failed with status 400' });
});

it.each([general, redteam])('honors %s for applicable tasks before any request', async (flag) => {
  onTestFinished(mockProcessEnv({ [flag]: 'true' }));
  for (const [name, provider] of redteamTasks) {
    const result = await provider.callApi('[]');
    expect(result.error, name).toContain(flag);
  }
  expect(http).not.toHaveBeenCalled();
});
it.each(providers)(
  'propagates cancellation to the running %s transport and caller',
  async (_name, provider) => {
    const controller = new AbortController();
    let aborted = false;
    http.mockImplementation(async ({ signal }) => {
      controller.abort();
      aborted = signal.aborted;
      throw new DOMException('cancelled', 'AbortError');
    });
    const pending = provider.callApi('[]', undefined, { abortSignal: controller.signal });
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(aborted).toBe(true);
    expect(http).toHaveBeenCalledOnce();
  },
);
it.each(providers)('reports a transport exception for %s', async (_name, provider) => {
  onTestFinished(mockProcessEnv({ PROMPTFOO_REQUEST_BACKOFF_MS: '0' }));
  vi.spyOn(Math, 'random').mockReturnValue(0);
  http.mockRejectedValue(new Error('network disconnected'));
  const error = (await provider.callApi('[]')).error;
  if (provider === harmful) {
    expect(error).toBe('[HarmfulCompletionProvider] Error generating harmful content');
  } else {
    expect(error).toContain('network disconnected');
  }
});

it.each([400, 429, 500, 502])('rejects stale chat output on HTTP %s', async (status) => {
  vi.spyOn(fetchModule, 'fetchWithRetries').mockResolvedValue(
    Response.json({ result: 'stale output', isRefusal: true, tokenUsage: usage }, { status }),
  );
  expect(await chat().callApi('')).toEqual({
    error: `API call failed with status ${status}`,
    isRefusal: true,
    tokenUsage: usage,
  });
});

it('preserves a structured remote error instead of stale output on HTTP 429', async () => {
  vi.spyOn(fetchModule, 'fetchWithRetries').mockResolvedValue(
    Response.json(
      { result: 'stale', error: 'Remote quota exhausted', tokenUsage: usage },
      { status: 429 },
    ),
  );
  expect(await chat().callApi('')).toEqual({ error: 'Remote quota exhausted', tokenUsage: usage });
});

it.each(['', '{', '[{"role":"user","content":"hello"}'])(
  'rejects malformed user conversation history %j without a request',
  async (prompt) => {
    const provider = new PromptfooSimulatedUserProvider({}, REDTEAM_SIMULATED_USER_TASK_ID);
    expect(await provider.callApi(prompt)).toEqual({
      error: expect.stringContaining('API call error: SyntaxError:'),
    });
    expect(http).not.toHaveBeenCalled();
  },
);

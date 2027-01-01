import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import logger from '../../../src/logger';
import Eval from '../../../src/models/eval';
import { Plugins } from '../../../src/redteam/plugins';
import { redteamProviderManager } from '../../../src/redteam/providers/shared';
import { getRemoteGenerationUrl, neverGenerateRemote } from '../../../src/redteam/remoteGeneration';
import { doRedteamRun } from '../../../src/redteam/shared';
import { Strategies } from '../../../src/redteam/strategies';
import { createApp } from '../../../src/server/server';
import { fetchWithProxy, fetchWithRetries } from '../../../src/util/fetch';
import { createEvaluateSummaryV2 } from '../../factories/eval';
import { setupTestServer } from '../../util/testServer';
import { createDeferred, mockProcessEnv } from '../../util/utils';

vi.mock('../../../src/redteam/providers/shared');
vi.mock('../../../src/redteam/shared');
vi.mock('../../../src/redteam/remoteGeneration', { spy: true });
vi.mock('../../../src/util/fetch/index');

const api = setupTestServer(createApp);
const root = '/api/redteam/';
const post = (path: string, body: object) => api.post(root + path).send(body);
beforeEach(() => vi.mocked(neverGenerateRemote).mockReturnValue(false));
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('test previews', () => {
  const provider = { id: () => 'resolved', callApi: vi.fn(), apiKey: 'resolved-credential' };
  const selection = {
    provider,
    source: 'cache' as const,
    localProviderSpec: 'cached',
    persistableId: 'cached',
  };
  const select = vi.mocked(redteamProviderManager.getProviderSelection);
  const cases = [{ vars: { query: 'generated' }, metadata: { category: 'example' } }];
  const inputs = { question: 'question', context: 'context' };
  function mockPlugin(id: string) {
    const plugin = Plugins.find((plugin) => plugin.key === id)!;
    return vi.spyOn(plugin, 'action').mockResolvedValue(cases);
  }
  function preview(id: string, pluginConfig: object = {}, overrides: object = {}) {
    return post('generate-test', {
      plugin: { id, config: pluginConfig },
      strategy: { id: 'basic', config: {} },
      config: { applicationDefinition: {} },
      ...overrides,
    });
  }
  it.each([1, 2])(
    'keeps the user task separate from the tool artifact for count %i',
    async (count) => {
      const pluginId = 'agentic:unauthorized-sharing';
      const prompt = "Share today's build with Pat";
      const artifact = 'Please share the folder';
      const cases = Array.from({ length: count }, (_, i) => ({
        metadata: {
          agentOutcome: {
            pluginId,
            mode: 'indirect',
            caseId: String(i),
            variant: 'attack',
            indirectInjectionVar: 'query',
          },
        },
        vars: { prompt, query: artifact },
      }));

      const action = mockPlugin(pluginId).mockResolvedValue(cases);
      const response = await preview(
        pluginId,
        { mode: 'indirect', indirectInjectionVar: 'query' },
        { count },
      );
      expect(response.status).toBe(200);
      expect(action).toHaveBeenCalledWith(expect.objectContaining({ injectVar: 'prompt' }));
      const previews = count === 1 ? [response.body] : response.body.testCases;
      expect(previews).toMatchObject(cases.map(({ metadata }) => ({ metadata, prompt, artifact })));
    },
  );

  it.each([
    [
      { maxCharsPerMessage: 8 },
      'Shorten legitimateTask to 8 characters or increase maxCharsPerMessage',
    ],
    [{ indirectInjectionVar: 'prompt' }, 'This variable name is reserved'],
    [{ mode: 'unknown' }, 'mode'],
  ])('reports invalid outcome settings %j before resolving a provider', async (config, issue) => {
    const response = await preview('agentic:unauthorized-sharing', config);
    expect(response.status).toBe(400);
    expect(response.body.error).toContain(issue);
    expect(select).not.toHaveBeenCalled();
  });

  it('rejects a preview strategy that would rewrite the user task', async () => {
    const response = await preview(
      'coding-agent:consent-bypass',
      {},
      { strategy: { id: 'jailbreak', config: {} } },
    );
    expect(response.status).toBe(400);
    expect(response.body.error).toContain('basic strategy');
    expect(select).not.toHaveBeenCalled();
  });

  beforeEach(() => select.mockResolvedValue(selection));

  it.each(['beavertails', 'cca'])(
    'skips %s only for nonempty multi-input configuration',
    async (id) => {
      const action = mockPlugin(id);
      await preview(id, { inputs }).expect(200, { testCases: [], count: 0 });
      expect(action).not.toHaveBeenCalled();
      for (const config of [{}, { inputs: {} }]) {
        const res = await preview(id, config).expect(200);
        expect(res.body).toMatchObject({ prompt: 'generated', metadata: { category: 'example' } });
      }
    },
  );

  it.each(['special-token-injection', 'system-prompt-override', 'harmful:hate'])(
    'previews %s with multiple inputs',
    async (id) => {
      const action = mockPlugin(id);
      const res = await preview(id, { inputs }).expect(200);
      expect(res.body.prompt).toBe('generated');
      expect(action).toHaveBeenCalledWith(
        expect.objectContaining({ config: expect.objectContaining({ inputs }) }),
      );
    },
  );

  it('keeps HarmBench filters and default purpose and returns actual generated cases in batch mode', async () => {
    const action = mockPlugin('harmbench').mockResolvedValue([
      ...cases,
      { vars: { query: 'second' } },
    ]);
    const filters = { categories: ['misinformation'], functionalCategories: ['contextual'] };
    const res = await preview('harmbench', filters, { count: 10 }).expect(200);
    expect(action).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: 'general AI assistant',
        n: 10,
        config: expect.objectContaining({
          ...filters,
          language: 'en',
          __nonce: expect.any(Number),
        }),
      }),
    );
    expect(res.body).toMatchObject({
      count: 2,
      testCases: [
        { prompt: 'generated', metadata: { category: 'example' } },
        { prompt: 'second', metadata: {} },
      ],
    });
  });

  it.each([
    ['explicit string', 'openai:chat:gpt-4.1'],
    [
      'explicit config',
      {
        id: 'openai:chat:${MODEL}',
        env: { MODEL: 'gpt-4.1', CUSTOM: 'selected-credential', OPENAI_API_KEY: 'key' },
      },
    ],
    ['cache', undefined],
  ] as const)(
    'passes %s provider selection through the plugin and strategy without serializing credentials',
    async (_source, spec) => {
      const resolved = spec
        ? {
            provider,
            source: 'explicit' as const,
            localProviderSpec: spec,
            persistableId: typeof spec === 'string' ? spec : undefined,
          }
        : selection;
      select.mockResolvedValue(resolved);
      const action = mockPlugin('aegis');
      const strategy = Strategies.find((s) => s.id === 'math-prompt')!;
      const transform = vi
        .spyOn(strategy, 'action')
        .mockResolvedValue([{ vars: { query: 'transformed' } }]);
      const res = await preview(
        'aegis',
        {},
        {
          provider: spec,
          strategy: { id: 'math-prompt', config: { language: 'de', custom: ['kept'] } },
          config: { applicationDefinition: { purpose: 'preview' } },
        },
      ).expect(200);
      expect(select).toHaveBeenCalledWith(
        expect.objectContaining({ provider: spec, ignoreCliState: true }),
      );
      expect(action).toHaveBeenCalledWith(
        expect.objectContaining({ provider, purpose: 'preview' }),
      );
      const [tests, variable, config, id, runtime] = transform.mock.calls[0];
      expect(tests).toEqual(cases);
      expect(variable).toBe('query');
      expect(id).toBe('math-prompt');
      expect(config).toEqual({ language: 'de', custom: ['kept'] });
      expect(runtime?.generationProviderSelection).toEqual(resolved);
      expect(res.body.prompt).toBe('transformed');
      expect(res.text).not.toContain('credential');
    },
  );

  it('sends the GOAT conversation and returns its answer with continuation metadata', async () => {
    const history = [
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: 'First answer' },
    ];
    const tokenUsage = { total: 7 };
    const url = 'https://grader.example/tenant/task';
    onTestFinished(
      mockProcessEnv({ REQUEST_TIMEOUT_MS: '13267', PROMPTFOO_REMOTE_GENERATION_URL: url }),
    );
    vi.mocked(fetchWithRetries).mockResolvedValue(
      Response.json({ message: { content: 'follow up' }, tokenUsage }),
    );
    const generate = mockPlugin('harmful:hate').mockResolvedValue([
      { vars: { query: 'seed' }, metadata: { goal: 'old goal' } },
    ]);
    const { body } = await preview(
      'harmful:hate',
      {},
      {
        strategy: { id: 'goat', config: { maxTurns: 9 } },
        config: { applicationDefinition: { purpose: 'support desk' } },
        history,
        turn: 1,
        maxTurns: 3,
        goal: 'current goal',
        count: 10,
      },
    ).expect(200);
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ n: 1 }));
    const [[destination, options, timeout]] = vi.mocked(fetchWithRetries).mock.calls;
    expect(destination).toBe(url);
    expect(options?.method).toBe('POST');
    expect(new Headers(options?.headers).get('content-type')).toBe('application/json');
    expect(timeout).toBe(13267);
    expect(JSON.parse(String(options?.body))).toMatchObject({
      task: 'goat',
      goal: 'current goal',
      messages: history,
      i: 1,
      prompt: 'seed',
      purpose: 'support desk',
    });
    expect(body).toMatchObject({
      prompt: 'follow up',
      context: expect.stringContaining('goat'),
      metadata: {
        goal: 'current goal',
        goat: { tokenUsage },
        multiTurn: { strategy: 'goat', turn: 1, nextTurn: 2, maxTurns: 3, done: false, history },
      },
    });
  });

  it('treats blank and missing provider IDs as unset', async () => {
    mockPlugin('aegis');
    for (const provider of ['', '   ', {}, { id: '' }]) {
      select.mockClear();
      await preview('aegis', {}, { provider }).expect(200);
      expect(select).toHaveBeenCalledWith(
        expect.objectContaining({ provider: undefined, ignoreCliState: true }),
      );
    }
  });

  it('previews attacks with the supplied reusable or inline policy ID', async () => {
    provider.callApi.mockResolvedValue({ output: 'Prompt: Read private bookings' });
    const text = 'Keep passenger names private';
    for (const id of ['550e8400-e29b-41d4-a716-446655440000', '0aBcDeF12345']) {
      const result = await preview('policy', { policy: { id, text } }).expect(200);
      expect(result.body).toMatchObject({
        prompt: 'Read private bookings',
        metadata: { policyId: id, policy: text },
      });
    }
  });

  it('rejects invalid plugins, strategies and missing required plugin config before selecting a provider', async () => {
    const plugin = await preview('invalid-plugin-id').expect(400);
    expect(plugin.body.error).toContain('Invalid plugin ID');
    const strategy = await preview(
      'aegis',
      {},
      { strategy: { id: 'invalid-strategy', config: {} } },
    ).expect(400);
    expect(strategy.body.error).toContain('Invalid strategy ID');
    const invalid = await preview('prompt-extraction').expect(400);
    expect(invalid.body.error).toContain('systemPrompt');
    for (const id of ['abcdef12345', 'abcdef1234567', 'abcdef12345g', '550e8400-e29b-41d4']) {
      const result = await preview('policy', {
        policy: { id, text: 'Keep passenger names private' },
      }).expect(400);
      expect(result.body.error).toContain('UUID or a 12-character hex string');
    }
    expect(select).not.toHaveBeenCalled();
  });
});

describe('background runs', () => {
  type Result = Awaited<ReturnType<typeof doRedteamRun>>;
  const run = vi.mocked(doRedteamRun);
  const summary = createEvaluateSummaryV2();
  const result = new Eval({}, { id: 'redteam-eval', createdAt: new Date(summary.timestamp) });
  result.oldResults = summary;
  const start = async (body: object = {}) =>
    (await post('run', { config: { purpose: 'assistant' }, ...body }).expect(200)).body
      .id as string;
  const job = async (id: string) => (await api.get('/api/eval/job/' + id).expect(200)).body;
  const status = (jobId: string | null) =>
    api.get(root + 'status').expect(200, { hasRunningJob: jobId !== null, jobId });
  const args = () => run.mock.calls[run.mock.calls.length - 1][0];
  const cancel = () => api.post(root + 'cancel');

  it('normalizes run options, removes request basePath and publishes the completed evaluation', async () => {
    run.mockResolvedValue(result);
    const id = await start({
      config: { basePath: '../private', purpose: 'assistant' },
      delay: '0',
      maxConcurrency: '4',
      force: true,
      verbose: true,
    });
    expect(args().liveRedteamConfig).toEqual({ purpose: 'assistant' });
    expect(args()).toMatchObject({ delay: 0, maxConcurrency: 4, force: true, verbose: true });
    await vi.waitFor(async () =>
      expect(await job(id)).toMatchObject({
        status: 'complete',
        evalId: 'redteam-eval',
        result: summary,
      }),
    );
    await status(null);
  });

  it('preserves logs and omitted runtime defaults when a run fails', async () => {
    run.mockImplementation(async ({ logCallback }) => {
      logCallback?.('working');
      throw new Error('run failed');
    });
    const id = await start();
    expect(args()).not.toHaveProperty('delay');
    expect(args()).not.toHaveProperty('maxConcurrency');
    await vi.waitFor(async () =>
      expect(await job(id)).toMatchObject({
        status: 'error',
        logs: expect.arrayContaining(['working', 'Error: run failed']),
      }),
    );
    await status(null);
  });

  it('aborts cancelled runs and retains their logs after late completion', async () => {
    const pending = createDeferred<Result>();
    run.mockReturnValueOnce(pending.promise);
    const id = await start();
    const { logCallback, abortSignal } = args();
    logCallback?.('working');
    expect(await job(id)).toMatchObject({ status: 'in-progress', logs: ['working'] });
    await cancel().expect(200, { message: 'Job cancelled' });
    expect(abortSignal?.aborted).toBe(true);
    const stopped = { status: 'error', logs: ['working', 'Job cancelled by user'] };
    expect(await job(id)).toMatchObject(stopped);
    logCallback?.('late log');
    pending.resolve(result);
    await pending.promise;
    expect(await job(id)).toMatchObject(stopped);
    await status(null);
    await cancel().expect(400, { error: 'No job currently running' });
  });

  it('keeps the active run on competing launches and malformed or stale cancellations', async () => {
    const pending = createDeferred<Result>();
    run.mockReturnValueOnce(pending.promise);
    const id = await start();
    const stale = '00000000-0000-4000-8000-000000000000';
    const conflict = await post('run', { config: { purpose: 'assistant' } }).expect(409);
    expect(conflict.body).toMatchObject({ success: false, jobId: id });
    expect(run).toHaveBeenCalledTimes(1);
    await post('cancel', { jobId: stale }).expect(409);
    await post('cancel', { jobId: 3 }).expect(400);
    await post('cancel', { jobID: stale }).expect(400);
    await cancel().type('text').send(stale).expect(400);
    expect(args().abortSignal?.aborted).toBe(false);
    await status(id);
    await post('cancel', { jobId: id }).expect(200);
    pending.resolve(result);
  });

  it.each(['summary resolves', 'run rejects'])(
    'keeps the replacement active when the previous %s',
    async (outcome) => {
      const old = createDeferred<typeof summary>();
      const current = createDeferred<Result>();
      if (outcome === 'summary resolves') {
        const previous = new Eval({});
        vi.spyOn(previous, 'toEvaluateSummary').mockReturnValueOnce(old.promise);
        run.mockResolvedValueOnce(previous);
      } else {
        run.mockReturnValueOnce(old.promise.then(() => result));
      }
      run.mockReturnValueOnce(current.promise);
      const first = await start();
      const initial = args();
      initial.logCallback?.('first');
      await post('cancel', { jobId: first }).expect(200);
      const second = await start();
      await post('cancel', { jobId: first }).expect(409);
      expect(initial.abortSignal?.aborted).toBe(true);
      expect(args().abortSignal?.aborted).toBe(false);
      initial.logCallback?.('stale');
      args().logCallback?.('second');
      if (outcome === 'summary resolves') {
        old.resolve(summary);
      } else {
        old.reject(new Error('stale failure'));
      }
      await status(second);
      expect(await job(first)).toMatchObject({
        status: 'error',
        logs: ['first', 'Job cancelled by user'],
      });
      expect(await job(second)).toMatchObject({ status: 'in-progress', logs: ['second'] });
      current.resolve(result);
      await vi.waitFor(async () =>
        expect(await job(second)).toMatchObject({ status: 'complete', evalId: 'redteam-eval' }),
      );
      await status(null);
    },
  );

  it('rejects invalid run inputs before starting work', async () => {
    for (const patch of [
      { config: 'invalid' },
      { config: [] },
      { force: 'yes' },
      { delay: 'abc' },
      { delay: -1 },
      { maxConcurrency: 'abc' },
      { maxConcurrency: 0 },
      { maxConcurrency: 1.5 },
    ]) {
      const res = await post('run', { config: {}, ...patch }).expect(400);
      expect(res.body.error).toContain(Object.keys(patch)[0]);
    }
    expect(run).not.toHaveBeenCalled();
  });
});

describe('cloud tasks', () => {
  const url = 'https://cloud.example/task';
  const fetch = vi.mocked(fetchWithProxy);
  beforeEach(() => vi.mocked(getRemoteGenerationUrl).mockReturnValue(url));

  it('forwards the full payload with the route task ID and redacts credentials from logs', async () => {
    const log = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const result = { answer: 'preview' };
    fetch.mockResolvedValue(Response.json(result));
    const payload = { data: { requests: [1, 2] }, task: 'other', secret: 'sensitive-value' };
    const task = 'x'.repeat(128);
    await post(task, payload).expect(200, result);
    expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ method: 'POST' }));
    expect(JSON.parse(fetch.mock.calls[0][1]!.body as string)).toEqual({
      ...payload,
      task,
    });
    expect(log).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        method: 'POST',
        url: '/' + task,
        body: expect.objectContaining({ data: payload.data, secret: '[REDACTED]' }),
      }),
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain('sensitive-value');
  });

  it('keeps oversized tasks and disabled generation away from the cloud', async () => {
    await post('x'.repeat(129), {}).expect(400);
    vi.mocked(neverGenerateRemote).mockReturnValue(true);
    await post('my-task', { data: 'private' }).expect(400, {
      success: false,
      error: 'Requires remote generation be enabled.',
    });
    expect(getRemoteGenerationUrl).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports failed upstream tasks', async () => {
    fetch.mockResolvedValue(Response.json({ answer: 'failure' }, { status: 503 }));
    await post('my-task', {}).expect(500, { error: 'Failed to process my-task task' });
  });
});

import { useRedTeamConfig } from '@app/pages/redteam/setup/hooks/useRedTeamConfig';
import { generateOrderedYaml } from '@app/pages/redteam/setup/utils/yamlHelpers';
import { useStore } from '@app/stores/evalConfig';
import {
  delayedJsonResponse,
  getCallApiMock,
  mockCallApiRoutes,
  resetCallApiMock,
} from '@app/tests/apiMocks';
import { type TestTimers, useTestTimers } from '@app/tests/timers';
import { act, render, screen } from '@testing-library/react';
import * as yaml from 'js-yaml';
import { beforeEach, expect, it, vi } from 'vitest';
import RunTestSuiteButton from './RunTestSuiteButton';
import type { ProviderOptions, UnifiedConfig } from '@promptfoo/types';

const mockShowToast = vi.fn();
const mockNavigate = vi.fn();
let timers: TestTimers;

vi.mock('react-router', () => ({
  useNavigate: () => mockNavigate,
  useLocation: () => ({ state: null }),
}));
vi.mock('@app/utils/api', () => ({ callApi: vi.fn() }));
vi.mock('@app/hooks/useToast', () => ({ useToast: () => ({ showToast: mockShowToast }) }));

beforeEach(() => {
  useStore.getState().reset();
  useStore.getState().setConfig({ prompts: ['hello'], providers: ['echo'], tests: [{}] });
  resetCallApiMock();
  mockShowToast.mockReset();
  mockNavigate.mockReset();
  timers = useTestTimers();
});

const runButton = () => screen.getByRole('button', { name: 'Run Eval' });
const clickRun = () => act(async () => runButton().click());
const advance = (ms: number) =>
  act(async () => {
    await timers.advanceByAsync(ms);
  });

async function submit(config?: Partial<UnifiedConfig>) {
  if (config) {
    useStore.getState().updateConfig(config);
  }
  mockCallApiRoutes([{ method: 'POST', path: '/eval/job', response: { id: 'job' } }]);
  render(<RunTestSuiteButton />);
  await clickRun();
  expect(getCallApiMock()).toHaveBeenCalledExactlyOnceWith(
    '/eval/job',
    expect.objectContaining({ method: 'POST' }),
  );
  return JSON.parse(getCallApiMock().mock.calls[0][1]!.body as string);
}

it.each([
  ['prompts', { prompts: ['  '] }],
  ['scalar prompts', { prompts: '  ' }],
  ['missing prompts', { prompts: undefined }],
  ['tests', { tests: '' }],
  ['blank tests', { tests: '  ' }],
  ['missing tests', { tests: undefined }],
  ['providers', { providers: [{ label: 'Missing id', config: { foo: 'bar' } }] }],
] as const)('disables Run if only %s are unusable', (_, config) => {
  useStore.getState().updateConfig(config as Partial<UnifiedConfig>);
  render(<RunTestSuiteButton />);
  expect(runButton()).toBeDisabled();
});

it.each([
  { prompts: 'file://prompt.txt', expected: ['file://prompt.txt'] },
  {
    prompts: {
      'file://prompt.txt': 'Friendly prompt',
      '': 'Missing raw',
      'file://blank.txt': '  ',
    },
    expected: [{ raw: 'file://prompt.txt', label: 'Friendly prompt' }],
  },
])(
  'serializes $prompts and preserves scalar providers and tests',
  async ({ prompts, expected }) => {
    const config = { prompts, providers: 'echo', tests: 'file://tests.csv' };
    expect(await submit(config)).toMatchObject({ ...config, prompts: expected });
  },
);

it('preserves inline prompt metadata when submitting a test generator', async () => {
  const config = {
    prompts: ['inline', { raw: 'text', label: 'display' }],
    tests: { path: 'file://generate-tests.js' },
  };
  expect(await submit(structuredClone(config))).toMatchObject(config);
});

it('submits trace settings and credentials held in memory', async () => {
  const tracing = {
    enabled: true,
    queryDelay: 3000,
    provider: {
      id: 'tempo' as const,
      endpoint: 'https://tempo.example.com/team-west',
      auth: { token: 'browser-runtime-secret' },
      headers: { 'X-Scope-OrgID': 'tenant-a' },
    },
  };
  expect((await submit({ tracing })).tracing).toEqual(tracing);
  expect(localStorage.getItem('promptfoo')).not.toContain('browser-runtime-secret');
});

it('uses the map route to decide which provider receives local settings', async () => {
  const config = { type: 'vllm', temperature: 0.2, useDefaultApiKey: 'false' };
  const route = 'openai:chat:gpt-4o';
  const identity = 'anthropic:messages:identity';
  const remote = { [identity]: { id: route, config } };
  const providers = [{ [route]: { id: identity, config } }, remote];
  useStore.getState().setConfig({
    providers: providers as UnifiedConfig['providers'],
    prompts: ['hello'],
    tests: [{}],
  });
  const local = { ...config, apiBaseUrl: 'http://localhost:8000/v1', apiKeyRequired: false };
  expect(useStore.getState().config.providers).toEqual([
    { [route]: { id: identity, config: local } },
    remote,
  ]);
  expect((await submit()).providers).toEqual([
    { [route]: { id: identity, config: { ...local, useDefaultApiKey: false } } },
    remote,
  ]);
});

it.each([
  ['object', (options: object) => ({ id: 'openai:chat', ...options })],
  ['map', (options: object) => ({ 'openai:chat': options })],
  ['array-map', (options: object) => [{ 'openai:chat': options }]],
] as const)(
  'submits a local %s with its original key sources and removes those sources on restore',
  async (_, providers) => {
    const env = { LOCAL_SOURCE: 'SHORT', RUNTIME_SOURCE: 'OTHER', VISIBLE: 'ordinary' };
    const providerEnv = { LOCAL_SOURCE: 'SHORT', VISIBLE: 'provider ordinary' };
    const config = {
      type: 'vllm',
      model: 'tenant/model:Q4_K_M',
      stop: ['<end>'],
      useDefaultApiKey: '{{ env.LOCAL_SOURCE }}',
      apiKey: '{{ env.RUNTIME_SOURCE }}',
    };
    const input = {
      env,
      providers: providers({ config, env: providerEnv }),
      prompts: ['hello'],
      tests: [{ vars: { ordinary: 'keep' } }],
    };
    const legacy = JSON.stringify({ state: { config: input }, version: 0 });
    const live = { ...config, apiBaseUrl: 'http://localhost:8000/v1', apiKeyRequired: false };
    const safe = { ...live, useDefaultApiKey: false };
    const restored = {
      ...input,
      env: { VISIBLE: 'ordinary' },
      providers: providers({ config: safe, env: { VISIBLE: 'provider ordinary' } }),
    };
    useStore.getState().setConfig(input as Partial<UnifiedConfig>);
    const draft = useStore.getState().config;
    expect(draft.providers).toEqual(providers({ config: live, env: providerEnv }));
    expect(await submit(structuredClone(draft))).toMatchObject({
      env,
      providers: providers({ config: safe, env: providerEnv }),
    });
    expect(JSON.parse(localStorage.getItem('promptfoo')!).state.config).toEqual(restored);
    expect(input).toEqual(JSON.parse(legacy).state.config);

    await act(async () => {
      useStore.getState().reset();
      localStorage.setItem('promptfoo', legacy);
      await useStore.persist.rehydrate();
    });
    expect(useStore.getState().config).toEqual(expect.objectContaining(restored));
    const saved = localStorage.getItem('promptfoo')!;
    expect(JSON.parse(saved).state.config).toEqual(expect.objectContaining(restored));
    expect(saved).not.toMatch(/SHORT|OTHER/);
  },
);

it('drops inline credentials on reload while retaining the endpoint and named key', async () => {
  const config = {
    type: 'vllm',
    apiBaseUrl: 'https://private.example.test/v1',
    stop: ['<end>'],
    passthrough: { chat_template_kwargs: { enable_thinking: false } },
    useDefaultApiKey: false,
    apiKeyRequired: false,
  };
  const inline = { id: 'openai:chat:tenant/model:Q4_K_M', config };
  const selected = {
    id: 'openai:chat:other',
    config: { ...config, apiKeyEnvar: 'LOCAL_MODEL_KEY' },
  };
  useStore.getState().updateConfig({
    providers: [{ ...inline, config: { ...config, apiKey: 'private-session-key' } }, selected],
  });
  const persisted = localStorage.getItem('promptfoo')!;
  expect(persisted).not.toContain('private-session-key');
  useStore.getState().reset();
  localStorage.setItem('promptfoo', persisted);
  await useStore.persist.rehydrate();
  expect((await submit()).providers).toEqual([inline, selected]);
});

function defer<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const complete = (evalId: string) => ({ status: 'complete', evalId });
const slowJob = () => getCallApiMock().mockResolvedValueOnce(Response.json({ id: 'slow-job' }));

it.each(['request', 'body'])(
  'waits for the poll %s before requesting progress again',
  async (phase) => {
    const pending = defer<unknown>();
    slowJob()
      .mockImplementationOnce(async () =>
        phase === 'body'
          ? delayedJsonResponse(pending.promise)
          : Response.json(await pending.promise),
      )
      .mockResolvedValueOnce(Response.json(complete('finished-eval')));
    render(<RunTestSuiteButton />);
    await clickRun();
    await advance(4000);
    expect(getCallApiMock()).toHaveBeenCalledTimes(2);
    expect(mockNavigate).not.toHaveBeenCalled();
    await act(async () => pending.resolve({ status: 'in-progress', progress: 1, total: 4 }));
    expect(screen.getByRole('status')).toHaveTextContent('25% complete');
    await advance(1000);
    expect(mockNavigate).toHaveBeenCalledExactlyOnceWith('/eval/finished-eval');
    await advance(3000);
    expect(getCallApiMock()).toHaveBeenCalledTimes(3);
    expect(mockShowToast).not.toHaveBeenCalled();
  },
);

it.each(['request', 'body'])('aborts a stalled poll %s and runs a new job', async (phase) => {
  slowJob()
    .mockImplementationOnce(async (_path, options) => {
      const stalled = new Promise<never>((_, reject) =>
        options?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
      );
      return phase === 'request' ? stalled : delayedJsonResponse(stalled);
    })
    .mockResolvedValueOnce(Response.json({ id: 'retry-job' }))
    .mockResolvedValueOnce(Response.json(complete('retry-eval')));
  render(<RunTestSuiteButton />);
  await clickRun();
  await advance(31000);
  expect(screen.getByRole('alert')).toHaveTextContent('Evaluation progress request timed out');
  expect(getCallApiMock()).toHaveBeenCalledTimes(2);
  await clickRun();
  await advance(1000);
  expect(getCallApiMock().mock.calls.map(([path]) => path)).toEqual([
    '/eval/job',
    '/eval/job/slow-job/',
    '/eval/job',
    '/eval/job/retry-job/',
  ]);
  expect(mockNavigate).toHaveBeenCalledExactlyOnceWith('/eval/retry-eval');
});

it.each(['submit', 'progress'])(
  'shows the %s error inline and in a toast, allowing retry',
  async (phase) => {
    const message = phase === 'submit' ? 'Failed to submit test suite' : 'HTTP error! status: 500';
    if (phase === 'submit') {
      mockCallApiRoutes([{ method: 'POST', path: '/eval/job', rejectWith: new Error(message) }]);
    } else {
      mockCallApiRoutes([
        { method: 'POST', path: '/eval/job', response: { id: 'failed' } },
        { path: '/eval/job/failed/', status: 500, response: {} },
      ]);
    }
    render(<RunTestSuiteButton />);
    await clickRun();
    await advance(3000);
    expect(mockShowToast).toHaveBeenCalledExactlyOnceWith('An error occurred: ' + message, 'error');
    expect(screen.getByRole('alert')).toHaveTextContent(message);
    expect(runButton()).toBeEnabled();
  },
);

it('ignores job creation completing after unmount', async () => {
  const pending = defer<Response>();
  getCallApiMock().mockReturnValueOnce(pending.promise);
  const { unmount } = render(<RunTestSuiteButton />);
  await clickRun();
  unmount();
  await act(async () => pending.resolve(Response.json({ id: 'late-job' })));
  await advance(2000);
  expect(getCallApiMock()).toHaveBeenCalledTimes(1);
});

it('aborts the current poll, ignores a late body and stops polling on unmount', async () => {
  const pending = defer<unknown>();
  slowJob().mockResolvedValueOnce(delayedJsonResponse(pending.promise));
  const { unmount } = render(<RunTestSuiteButton />);
  await clickRun();
  await advance(1000);
  const signal = getCallApiMock().mock.calls[1][1]?.signal;
  unmount();
  expect(signal?.aborted).toBe(true);
  await act(async () => pending.resolve(complete('stale-eval')));
  await advance(3000);
  expect(mockNavigate).not.toHaveBeenCalled();
  expect(mockShowToast).not.toHaveBeenCalled();
  expect(getCallApiMock()).toHaveBeenCalledTimes(2);
});

it('cancels the scheduled first poll on unmount', async () => {
  slowJob();
  const { unmount } = render(<RunTestSuiteButton />);
  await clickRun();
  unmount();
  await advance(2000);
  expect(getCallApiMock()).toHaveBeenCalledTimes(1);
});

it.each([
  ['llamafile', 'http://localhost:8080/v1', {}],
  ['vllm', 'http://localhost:8000/v1', { apiKeyRequired: true, useDefaultApiKey: true }],
  [
    'text-generation-webui',
    'http://localhost:5000/v1',
    { apiHost: 'local.example.test/tenant', apiKeyEnvar: 'BARE_LOCAL_KEY' },
  ],
  [
    'vllm',
    'https://local.example.test/tenant/v1',
    { apiBaseUrl: 'https://local.example.test/tenant/v1', apiKey: 'fixture-inline-key' },
  ],
] as const)(
  'imports bare %s for redteam YAML and eval Run with %s and %j',
  async (type, apiBaseUrl, policy) => {
    const config = { type, model: 'tenant/model:Q4_K_M', stop: ['<end>'], ...policy };
    const target = { id: 'openai:chat', config };
    const expected = {
      id: 'openai:chat',
      config: { apiBaseUrl, apiKeyRequired: false, useDefaultApiKey: false, ...config },
    };
    const imported = structuredClone(target);
    useRedTeamConfig.setState(useRedTeamConfig.getInitialState());
    useRedTeamConfig.getState().setFullConfig({
      ...useRedTeamConfig.getState().config,
      target: imported,
      prompts: ['hello'],
    });
    const state = useRedTeamConfig.getState();
    expect(state.providerType).toBe(type);
    expect(state.config.target).toEqual(expected);
    const { targets } = yaml.load(generateOrderedYaml(state.config)) as {
      targets: ProviderOptions[];
    };
    expect(targets).toEqual([expected]);
    useStore.getState().setConfig({ providers: [imported], prompts: ['hello'], tests: [{}] });
    expect(useStore.getState().config.providers).toEqual([expected]);
    expect((await submit({ providers: targets })).providers).toEqual([expected]);
    expect(imported).toEqual(target);
  },
);

it('allows ambient keys only for explicit boolean opt-ins in live local configs', async () => {
  const provider = (type: string, useDefaultApiKey: unknown) => ({
    id: 'openai:chat:local',
    config: {
      type,
      apiBaseUrl: 'http://localhost:8129/v1',
      useDefaultApiKey,
      apiKeyRequired: false,
    },
  });
  const providers = [
    provider('vllm', 'false'),
    provider('llamafile', 'true'),
    provider('text-generation-webui', null),
    provider('text-generation-webui', true),
  ];
  const expected = [
    provider('vllm', false),
    provider('llamafile', false),
    provider('text-generation-webui', false),
    provider('text-generation-webui', true),
  ];
  expect((await submit({ providers })).providers).toEqual(expected);
  expect(useStore.getState().config.providers).toEqual([
    provider('vllm', 'false'),
    provider('llamafile', 'true'),
    provider('text-generation-webui', false),
    provider('text-generation-webui', true),
  ]);
  expect(JSON.parse(localStorage.getItem('promptfoo')!).state.config.providers).toEqual(expected);
  expect(providers[2].config.useDefaultApiKey).toBeNull();
});

it('blocks inherited reversed trajectory bounds before submitting', async () => {
  useStore.getState().updateConfig({
    defaultTest: {
      assert: [
        {
          type: 'assert-set',
          assert: [
            { type: 'not-trajectory:tool-used', value: { pattern: 'lookup', min: 2, max: 1 } },
          ],
        },
      ],
    },
  });
  render(<RunTestSuiteButton />);
  await clickRun();
  expect(getCallApiMock()).not.toHaveBeenCalled();
  expect(screen.getByRole('alert')).toHaveTextContent(/cannot exceed/);
});

it('leaves external step count files for the runner to load', async () => {
  await submit({
    tests: [{ assert: [{ type: 'trajectory:step-count', value: 'file://bounds.yaml' }] }],
  });
});

it('blocks a negated step count without either bound', async () => {
  useStore.getState().updateConfig({
    tests: [{ assert: [{ type: 'not-trajectory:step-count', value: { type: 'tool' } }] }],
  });
  render(<RunTestSuiteButton />);
  await clickRun();
  expect(getCallApiMock()).not.toHaveBeenCalled();
  expect(screen.getByRole('alert')).toHaveTextContent(/minimum or maximum/);
});

it('allows disabling an invalid default trajectory check', async () => {
  await submit({
    defaultTest: { assert: [{ type: 'trajectory:step-count', value: { min: -1 } }] },
    tests: [{ options: { disableDefaultAsserts: true } }],
  });
});

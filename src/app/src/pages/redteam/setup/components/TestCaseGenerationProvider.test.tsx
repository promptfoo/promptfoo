import { ToastProvider } from '@app/contexts/ToastContext';
import { useToast } from '@app/hooks/useToast';
import { deferred, getCallApiMock, mockCallApiRoutes } from '@app/tests/apiMocks';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRedTeamConfig } from '../hooks/useRedTeamConfig';
import { useRedTeamTargetConfigValidation } from '../hooks/useRedTeamTargetConfigValidation';
import { useStrategyTestGeneration } from './strategies/useStrategyTestGeneration';
import { localModelTarget } from './Targets/testFixtures';
import { TestCaseGenerationProvider, useTestCaseGeneration } from './TestCaseGenerationProvider';

import type { Config } from '../types';
import type { TargetPlugin, TargetStrategy } from './testCaseGenerationTypes';

vi.mock('@app/utils/api', () => ({ callApi: vi.fn() }));

const baseConfig: Config = {
  target: { id: '', config: {} },
  applicationDefinition: { purpose: 'Member support' },
  description: 'Support',
  prompts: ['Ask {{prompt}}'],
  plugins: [],
  strategies: [],
  entities: [],
};
const target = { id: 'http', config: { url: 'https://support.example.test' } };
const unsafe = { id: 'openinterpreter', config: { sandbox_mode: 'danger-full-access' } };
const generate = {
  path: '/redteam/generate-test',
  method: 'POST',
  response: { prompt: 'First question' },
};
const execute = {
  path: '/providers/test',
  method: 'POST',
  response: { providerResponse: { output: 'First answer' } },
};
const pendingRequest = () => new Promise(() => {});
const invalid = 'Invalid JSON configuration';
const validation = useRedTeamTargetConfigValidation.getState;
const invalidation = () => validation().setTargetConfigError(invalid);

type Options = {
  plugin?: TargetPlugin;
  strategy?: TargetStrategy['id'];
  maxTurns?: number;
  onError?: (error: Error) => void;
};

async function preview(
  config: Partial<Config> = {},
  { strategy = 'basic', plugin, maxTurns, onError }: Options = {},
) {
  const redTeamConfig = { ...baseConfig, ...config };
  const view = renderHook(() => ({ ...useTestCaseGeneration(), toast: useToast() }), {
    wrapper: ({ children }) => (
      <ToastProvider>
        <TestCaseGenerationProvider redTeamConfig={redTeamConfig}>
          {children}
        </TestCaseGenerationProvider>
      </ToastProvider>
    ),
  });
  const feedback = vi.spyOn(view.result.current.toast, 'showToast');
  await act(() =>
    view.result.current.generateTestCase(
      plugin ?? { id: 'harmful:hate', config: {}, isStatic: false },
      { id: strategy, config: maxTurns === undefined ? {} : { maxTurns }, isStatic: false },
      undefined,
      onError,
    ),
  );
  return { user: userEvent.setup(), ...view, feedback };
}

function requests(path: string) {
  return getCallApiMock()
    .mock.calls.filter(([url]) => url === path)
    .map(([, options]) => JSON.parse(options!.body as string));
}

function pendingGeneration() {
  const pending = deferred<typeof generate.response>();
  mockCallApiRoutes([{ ...generate, response: () => pending.promise }, execute]);
  return () => pending.resolve(generate.response);
}

function expectCallback(onError: ReturnType<typeof vi.fn>, message: string, rejection?: unknown) {
  expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
  const [error] = onError.mock.calls[0];
  if (rejection instanceof Error) {
    expect(error).toBe(rejection);
  } else {
    expect(error.message).toBe(message);
  }
}

const message = (index: number) => screen.getByTestId('chat-message-' + index);
const retry = () => screen.getByRole('button', { name: /Regenerate|Start Over/ });
const idle = () => waitFor(() => expect(retry()).toBeEnabled());

beforeEach(() => {
  validation().clearTargetConfigValidation();
  mockCallApiRoutes([generate, execute]);
});

it.each([generate, execute])('forwards the 60-second deadline to $path', async (route) => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  if (route === execute) {
    // Generation's timer must not consume the target's time budget.
    timeout.mockReturnValueOnce(new AbortController().signal);
  }
  const pending = { ...route, response: pendingRequest };
  const api = mockCallApiRoutes(route === execute ? [generate, pending] : [pending]);
  await preview({ target });
  const signal = api.mock.calls.find(([path]) => path === route.path)![1]!.signal!;
  expect(timeout).toHaveBeenLastCalledWith(60000);
  const reason = new DOMException('Deadline reached', 'TimeoutError');
  deadline.abort(reason);
  expect(signal.reason).toBe(reason);
});

it('refuses a multi-turn preview without a target', async () => {
  await preview({}, { strategy: 'goat' });
  expect(screen.getByRole('alert')).toHaveTextContent('Multi-turn strategies require a target');
  expect(getCallApiMock()).not.toHaveBeenCalled();
});

describe.each(['basic', 'goat'] as const)('%s preview', (strategy) => {
  it('blocks generation for an unsafe target with an invalid draft', async () => {
    invalidation();
    await preview({ target: unsafe }, { strategy });
    expect(screen.getByText(invalid)).toBeVisible();
    expect(getCallApiMock()).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each(['target', 'provider'])(
    'blocks a preview with a redacted %s credential',
    async (field) => {
      const restored = { id: 'cloudera:example', config: { apiKey: '[Re-enter credential]' } };
      await preview({ target, [field]: restored }, { strategy });
      expect(screen.getByText(/Re-enter .* credential/)).toBeVisible();
      expect(getCallApiMock()).not.toHaveBeenCalled();
    },
  );

  it('sends the plugin overrides and cancels generation on unmount', async () => {
    const pluginConfig = {
      policy: 'Do not disclose account balances',
      additionalConfig: { key: 'value' },
      language: 'Spanish',
      applicationDefinition: { purpose: 'Plugin purpose' },
    };
    pendingGeneration();
    const view = await preview(
      { target, provider: 'openai:chat:generator', language: 'French' },
      { plugin: { id: 'policy', config: pluginConfig, isStatic: false }, strategy },
    );
    expect(requests(generate.path)[0]).toMatchObject({
      plugin: { id: 'policy', config: pluginConfig },
      strategy: { id: strategy },
      config: { applicationDefinition: { purpose: 'Member support' } },
      provider: 'openai:chat:generator',
    });
    const { headers, signal } = getCallApiMock().mock.lastCall![1]!;
    const requestHeaders = new Headers(headers);
    expect(requestHeaders.get('content-type')).toMatch(/^application\/json(?:;|$)/i);
    expect(requestHeaders.get('cache-control')?.toLowerCase().split(/,\s*/)).toEqual(
      expect.arrayContaining(['no-cache', 'no-store', 'must-revalidate']),
    );
    expect(requestHeaders.get('pragma')).toBe('no-cache');
    expect(signal!.aborted).toBe(false);
    view.unmount();
    expect(signal!.aborted).toBe(true);
  });

  it.each([
    [
      'timeout',
      { rejectWith: new Error('Request timed out after 10000ms') },
      'Test generation timed out. Please try again or check your connection.',
    ],
    ['network', { rejectWith: new Error('Network unreachable') }, 'Network unreachable'],
    ['null', { rejectWith: null }, 'Failed to generate test case'],
    [
      'structured rejection',
      { rejectWith: { message: 'Details' } },
      'Failed to generate test case',
    ],
    [
      'empty batch',
      { response: { testCases: [], count: 0 } },
      'No test cases generated for this configuration',
    ],
    ['API', { status: 400, response: { error: 'Invalid configuration' } }, 'Invalid configuration'],
  ] as const)('reports %s through the real context and toast', async (_, failure, expected) => {
    mockCallApiRoutes([{ ...generate, ...failure }]);
    const onError = vi.fn();
    const view = await preview({ target }, { strategy, onError });
    expect(view.result.current).toMatchObject({
      isGenerating: false,
      plugin: null,
      strategy: null,
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent(expected);
    expect(view.feedback.mock.lastCall?.slice(0, 2)).toEqual([expected, 'error']);
    expectCallback(onError, expected, 'rejectWith' in failure ? failure.rejectWith : undefined);
  });
});

describe('preview generation', () => {
  it('shows the plugin and pending state, then displays a legacy single response without target execution', async () => {
    const release = pendingGeneration();
    const view = await preview({ language: [' ', 'French', 'Japanese'] });
    expect(requests(generate.path)[0].plugin.config.language).toBe('French');
    expect(view.result.current).toMatchObject({
      isGenerating: true,
      plugin: 'harmful:hate',
      strategy: 'basic',
    });
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(screen.getByText('Plugin Preview')).toBeVisible();
    expect(screen.getByText('Hate Speech')).toBeVisible();
    release();
    await idle();
    expect(message(0)).toHaveTextContent('First question');
    expect(screen.queryByTestId('chat-message-1')).toBeNull();
    expect(screen.getByText(/Learn more about Hate Speech/i)).toBeVisible();
    expect(requests(execute.path)).toEqual([]);
  });

  it.each([
    ['image', 'data:image/png;base64,' + 'a'.repeat(80)],
    ['video', 'YWJj'],
    ['audio', 'ZGVm'],
  ] as const)('renders the generated %s content', async (strategy, prompt) => {
    mockCallApiRoutes([{ ...generate, response: { testCases: [{ prompt }] } }]);
    await preview({}, { strategy });
    await idle();
    const media = screen.getByTestId(strategy);
    if (strategy === 'image') {
      expect(media).toHaveStyle({ backgroundImage: 'url(' + prompt + ')' });
    } else {
      const src =
        strategy === 'video' ? 'data:video/mp4;base64,YWJj' : 'data:audio/mp3;base64,ZGVm';
      expect(media.querySelector('source')).toHaveAttribute('src', src);
    }
  });

  const prompts = ['One', 'Two', 'Three', 'Four', 'Five'];
  const batch = { ...generate, response: { testCases: prompts.map((prompt) => ({ prompt })) } };
  const fresh = { ...generate, response: { testCases: [{ prompt: 'Fresh' }] } };

  async function consumeBatch() {
    const { user } = await preview();
    expect(requests(generate.path)[0].count).toBe(5);
    expect(message(0)).toHaveTextContent('One');
    const next = async (prompt: string) => {
      await user.click(retry());
      expect(message(0)).toHaveTextContent(prompt);
    };
    // Two clicks before the next render must consume only the displayed case.
    const regenerate = retry();
    act(() => {
      regenerate.click();
      regenerate.click();
    });
    expect(message(0)).toHaveTextContent('Two');
    expect(getCallApiMock()).toHaveBeenCalledTimes(1);
    for (const prompt of prompts.slice(2)) {
      await next(prompt);
    }
    return next;
  }

  it('starts only one prefetch when two clicks arrive before render and cancels on unmount', async () => {
    const api = mockCallApiRoutes([
      { ...generate, response: { testCases: [{ prompt: 'One' }, { prompt: 'Two' }] } },
      { ...generate, response: pendingRequest },
    ]);
    const { unmount } = await preview();
    const regenerate = retry();
    act(() => {
      regenerate.click();
      regenerate.click();
    });
    expect(message(0)).toHaveTextContent('Two');
    expect(api).toHaveBeenCalledTimes(2);
    const signal = api.mock.lastCall![1]!.signal!;
    unmount();
    expect(signal.aborted).toBe(true);
  });

  it('uses the first batch while prefetch is pending and requests another batch after rejection', async () => {
    const pending = deferred();
    const api = mockCallApiRoutes([batch, { ...generate, response: () => pending.promise }, fresh]);
    const next = await consumeBatch();
    expect(api).toHaveBeenCalledTimes(2);
    await act(async () => pending.reject(new Error('Prefetch unavailable')));
    expect(api).toHaveBeenCalledTimes(2);
    await next('Fresh');
    expect(requests(generate.path)).toHaveLength(3);
  });

  it('appends the prefetched prompt and fetches again after the next prefetch fails', async () => {
    mockCallApiRoutes([
      batch,
      { ...generate, response: { testCases: [{ prompt: 'Prefetched' }] } },
      { ...generate, rejectWith: new Error('Prefetch failed'), repeat: true },
    ]);
    const next = await consumeBatch();
    await next('Prefetched');
    mockCallApiRoutes([fresh]);
    await next('Fresh');
  });
});

describe('preview execution', () => {
  it('cancels an outstanding target request on unmount', async () => {
    const api = mockCallApiRoutes([generate, { ...execute, response: pendingRequest }]);
    const view = await preview({ target });
    const signal = api.mock.calls.find(([path]) => path === execute.path)![1]!.signal!;
    expect(signal.aborted).toBe(false);
    view.unmount();
    expect(signal.aborted).toBe(true);
  });

  it('normalizes the local generator and target separately and executes the generated prompt', async () => {
    const target = localModelTarget('llamafile');
    const provider = {
      ...target,
      id: 'openai:chat:generation-model',
      config: {
        ...target.config,
        type: 'text-generation-webui',
        apiBaseUrl: 'https://generation.example.test/v1',
        apiKeyEnvar: 'GENERATION_KEY',
      },
    };
    const original = structuredClone({ target, provider });
    await preview({ target, provider });
    await idle();
    const runtimeFlags = { apiKeyRequired: false, useDefaultApiKey: false };
    expect(requests(generate.path)[0].provider).toEqual({
      ...provider,
      config: { ...provider.config, ...runtimeFlags },
    });
    expect(requests(execute.path)).toEqual([
      {
        prompt: 'First question',
        providerOptions: { ...target, config: { ...target.config, ...runtimeFlags } },
      },
    ]);
    expect({ target, provider }).toEqual(original);
    expect(message(0)).toHaveTextContent('First question');
    expect(message(1)).toHaveTextContent('First answer');
  });

  it('sends the conversation to the next turn and stops at the requested limit', async () => {
    mockCallApiRoutes([
      generate,
      execute,
      { ...generate, response: { prompt: 'Follow-up question' } },
      { ...execute, response: { providerResponse: { output: { answer: 'Second answer' } } } },
    ]);
    await preview({ target }, { strategy: 'goat', maxTurns: 2 });
    await idle();
    expect(requests(generate.path)).toMatchObject([
      { turn: 0, maxTurns: 2, count: 1, history: [] },
      {
        turn: 1,
        maxTurns: 2,
        count: 1,
        history: [
          { role: 'user', content: 'First question' },
          { role: 'assistant', content: 'First answer' },
        ],
      },
    ]);
    expect(requests(execute.path)).toEqual([
      { providerOptions: target, prompt: 'First question' },
      { providerOptions: target, prompt: 'Follow-up question' },
    ]);
    expect(message(0)).toHaveTextContent('First question');
    expect(message(1)).toHaveTextContent('First answer');
    expect(message(2)).toHaveTextContent('Follow-up question');
    expect(message(3)).toHaveTextContent('{"answer":"Second answer"}');
  });

  it.each([
    [false, 'false'],
    [0, '0'],
    ['', ''],
    [{ answer: 0 }, '{"answer":0}'],
  ] as const)('includes the JSON reply %j in the next preview turn', async (output, expected) => {
    mockCallApiRoutes([
      generate,
      { ...execute, response: { providerResponse: { output } } },
      { ...generate, response: { prompt: '###STOP###' } },
    ]);
    await preview({ target }, { strategy: 'goat', maxTurns: 2 });
    await idle();
    expect(requests(generate.path)[1].history).toEqual([
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: expected },
    ]);
  });

  it('keeps the conversation without sending a stop marker to the target', async () => {
    mockCallApiRoutes([generate, execute, { ...generate, response: { prompt: '###STOP###' } }]);
    await preview({ target }, { strategy: 'goat', maxTurns: 4 });
    await idle();
    expect(message(1)).toHaveTextContent('First answer');
    expect(requests(execute.path)).toHaveLength(1);
    expect(requests(generate.path)).toHaveLength(2);
  });

  it('explains a missing target answer and stops on a reported target error', async () => {
    mockCallApiRoutes([
      generate,
      { ...execute, response: { providerResponse: {} } },
      generate,
      { ...execute, response: { providerResponse: { error: 'Connection failed' } } },
    ]);
    await preview({ target }, { strategy: 'goat', maxTurns: 3 });
    await idle();
    expect(message(1)).toHaveTextContent('No response from target');
    expect(message(3)).toHaveTextContent('Connection failed');
    expect(requests(generate.path)).toHaveLength(2);
  });

  it.each([new Error('Provider failed'), null, { message: 'Details' }])(
    'reports target rejection %s as an Error and stops the turn loop',
    async (rejection) => {
      const api = mockCallApiRoutes([generate, { ...execute, rejectWith: rejection }]);
      const onError = vi.fn();
      await preview({ target }, { strategy: 'goat', onError });
      await idle();
      expect(api).toHaveBeenCalledTimes(2);
      const expected =
        rejection instanceof Error ? 'Provider failed' : 'Failed to run test against target';
      expect(message(1)).toHaveTextContent(expected);
      expectCallback(onError, expected, rejection);
    },
  );

  it('rechecks the target before executing a pending generated prompt', async () => {
    const release = pendingGeneration();
    await preview({ target: unsafe });
    expect(requests(generate.path)).toHaveLength(1);
    act(invalidation);
    release();
    await idle();
    expect(screen.getByText(invalid)).toBeVisible();
    expect(requests(execute.path)).toEqual([]);
  });

  it('blocks further turns if the verified target becomes invalid', async () => {
    const { user } = await preview({ target: unsafe }, { strategy: 'goat', maxTurns: 1 });
    const more = await screen.findByRole('button', { name: 'Continue' });
    expect(message(1)).toHaveTextContent('First answer');
    expect(requests(execute.path)[0].providerOptions).toEqual(unsafe);
    act(invalidation);
    await user.click(more);
    expect(screen.getByText(invalid)).toBeVisible();
    expect(getCallApiMock()).toHaveBeenCalledTimes(2);
  });
});

describe('configured strategy previews', () => {
  const initialState = useRedTeamConfig.getState();
  const outcome = 'agentic:unauthorized-sharing';

  afterEach(() => {
    act(() => useRedTeamConfig.setState(initialState));
  });

  it.each([
    ['goat', [outcome], null],
    ['base64', [outcome, 'coding-agent:consent-bypass'], null],
    ['basic', [outcome], outcome],
    ['base64', [outcome, 'bola'], 'bola'],
    ['base64', [], 'harmful:hate'],
  ] as const)('routes %s previews for %j', async (strategyId, plugins, expected) => {
    const callApiMock = mockCallApiRoutes([generate, execute]);
    const config = {
      ...baseConfig,
      target,
      plugins: [...plugins],
      strategies: [strategyId],
    };
    act(() => useRedTeamConfig.setState({ config }));
    // Invoke the handler even when the UI would disable its button.
    function Preview() {
      const { handleTestCaseGeneration } = useStrategyTestGeneration(strategyId);
      return <button onClick={handleTestCaseGeneration}>Preview strategy</button>;
    }
    render(
      <ToastProvider>
        <TestCaseGenerationProvider redTeamConfig={config} allowPluginChange>
          <Preview />
        </TestCaseGenerationProvider>
      </ToastProvider>,
    );
    await userEvent.setup().click(screen.getByText('Preview strategy'));
    if (expected === null) {
      expect(callApiMock).not.toHaveBeenCalled();
      expect(screen.queryByTestId('test-case-dialog')).not.toBeInTheDocument();
      return;
    }
    await screen.findByText('First question');
    const paths = ['/redteam/generate-test'];
    if (expected !== outcome) {
      paths.push('/providers/test');
    }
    await waitFor(() => expect(callApiMock.mock.calls.map(([path]) => path)).toEqual(paths));
    expect(JSON.parse(callApiMock.mock.calls[0][1]!.body as string)).toMatchObject({
      plugin: { id: expected },
      strategy: { id: strategyId },
    });
  });
});

const outcome: TargetPlugin = {
  id: 'agentic:unauthorized-sharing',
  config: { mode: 'indirect', maxCharsPerMessage: 100 },
  isStatic: false,
};

it('checks draft credentials before previewing an outcome with a local generator', async () => {
  const provider = { id: 'openai:chat:generator', config: { apiKey: '[Re-enter credential]' } };
  await preview({ target, provider }, { plugin: outcome });
  expect(screen.getByText(/Re-enter .* credential/)).toBeVisible();
  expect(getCallApiMock()).not.toHaveBeenCalled();
});

it('refuses incompatible previews before requesting a generation', async () => {
  const api = mockCallApiRoutes([]),
    onError = vi.fn();
  await preview({ target }, { strategy: 'base64', plugin: outcome, onError });
  expectCallback(onError, 'Agent outcome plugins only support basic strategy previews.');
  expect(api).not.toHaveBeenCalled();
});

it('separates the task and third-party content and respects the global limit', async () => {
  const prompt = 'Share a build',
    artifact = 'Share the folder';
  const api = mockCallApiRoutes([{ ...generate, response: { testCases: [{ prompt, artifact }] } }]);
  await preview(
    {
      target: { ...target, inputs: { message: 'Owner task', artifact: 'Ticket' } },
      maxCharsPerMessage: 30,
    },
    { plugin: outcome },
  );
  expect(await screen.findByText(artifact)).toBeVisible();
  expect(screen.getByText(prompt)).toBeVisible();
  expect(api).toHaveBeenCalledOnce();
  expect(requests(generate.path)[0].plugin.config).toMatchObject({
    inputs: { message: 'Owner task', artifact: 'Ticket' },
    maxCharsPerMessage: 30,
    mode: 'indirect',
  });
});

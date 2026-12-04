import { ToastProvider } from '@app/contexts/ToastContext';
import { useRedTeamConfig } from '@app/pages/redteam/setup/hooks/useRedTeamConfig';
import { useRedTeamTargetConfigValidation } from '@app/pages/redteam/setup/hooks/useRedTeamTargetConfigValidation';
import { useStore } from '@app/stores/evalConfig';
import { getCallApiMock, mockCallApiRoutes, resetCallApiMock } from '@app/tests/apiMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AddProviderDialog from './AddProviderDialog';
import { ProvidersListSection } from './ProvidersListSection';
import RunTestSuiteButton from './RunTestSuiteButton';
import { normalizeProviders } from './setupReadiness';
import type { UnifiedConfig } from '@promptfoo/types';

vi.mock('@app/utils/api', () => ({ callApi: vi.fn() }));

vi.mock('@app/hooks/useTelemetry', () => ({
  useTelemetry: () => ({ recordEvent: vi.fn() }),
}));
vi.mock('@app/pages/redteam/setup/components/Targets/CommonConfigurationOptions', () => ({
  default: () => null,
}));
// Keep the dialog, selector, form and validation real; replace only the editor widget.
vi.mock('react-simple-code-editor', () => ({
  default: ({
    value,
    onValueChange,
  }: {
    value: string;
    onValueChange: (value: string) => void;
  }) => (
    <textarea
      aria-label="Provider configuration JSON"
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
    />
  ),
}));

async function replaceText(
  user: ReturnType<typeof userEvent.setup>,
  element: HTMLElement,
  value: string,
) {
  await user.click(element);
  await user.keyboard('{Control>}a{/Control}');
  await user.paste(value);
}

function resetStores() {
  act(() => {
    useStore.getState().reset();
    useRedTeamConfig.setState(useRedTeamConfig.getInitialState());
    useRedTeamTargetConfigValidation.setState(useRedTeamTargetConfigValidation.getInitialState());
  });
  localStorage.clear();
  resetCallApiMock();
}

function EvalProviderSetup() {
  const { config, updateConfig } = useStore();
  return (
    <MemoryRouter>
      <ToastProvider>
        <ProvidersListSection
          providers={normalizeProviders(config.providers)}
          onChange={(providers) => updateConfig({ providers })}
        />
        <RunTestSuiteButton />
      </ToastProvider>
    </MemoryRouter>
  );
}

const cases = [
  ...[
    { label: 'Llamafile', type: 'llamafile' },
    { label: 'vLLM', type: 'vllm' },
    { label: 'Text Generation WebUI', type: 'text-generation-webui' },
  ].flatMap((target) =>
    [true, false].map((keepType) => ({
      ...target,
      keepType,
      id: 'openai:chat:tenant/private-served-model:Q4_K_M',
      config: {
        apiBaseUrl: 'https://private-inference.example.test/tenant/v1',
        apiKey: 'private-server-test-key',
        stop: ['<end>'],
        passthrough: { chat_template_kwargs: { enable_thinking: false } },
      },
    })),
  ),
  {
    label: 'AWS Bedrock Agents',
    type: 'bedrock-agent',
    keepType: true,
    id: 'bedrock:agents:AGENT123',
    config: { agentAliasId: 'ALIAS456', region: 'eu-west-1' },
  },
];

describe('eval provider configuration round trips', () => {
  beforeEach(resetStores);
  afterEach(() => {
    resetStores();
    vi.clearAllMocks();
  });

  it('validates a new Custom Target and includes its saved configuration in the eval job', async () => {
    const user = userEvent.setup();
    const provider = { id: 'echo', label: 'echo', config: { prefix: 'custom QA' } };
    act(() => useStore.getState().setConfig({ providers: [], prompts: ['Hello'], tests: [{}] }));
    mockCallApiRoutes([{ method: 'POST', path: '/eval/job', response: { id: 'custom-job' } }]);
    renderWithProviders(<EvalProviderSetup />);

    await user.click(screen.getByRole('button', { name: 'Add Provider' }));
    await user.click(screen.getByRole('button', { name: /Custom Target/ }));
    expect(screen.getByRole('heading', { name: 'Configure Provider' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /Target ID/ })).toHaveValue('');
    const save = screen.getByRole('button', { name: 'Add Provider' });
    await user.click(save);
    expect(save).toBeDisabled();
    expect(useStore.getState().config.providers).toEqual([]);

    await user.click(screen.getByRole('button', { name: 'Back' }));
    await user.click(screen.getByRole('button', { name: /Custom Target/ }));
    const saveAfterBack = screen.getByRole('button', { name: 'Add Provider' });
    expect(saveAfterBack).toBeEnabled();
    await user.type(screen.getByRole('textbox', { name: /Target ID/ }), provider.id);
    const json = screen.getByRole('textbox', { name: 'Provider configuration JSON' });
    await replaceText(user, json, '{"invalid":}');
    expect(saveAfterBack).toBeDisabled();
    expect(useStore.getState().config.providers).toEqual([]);
    await replaceText(user, json, JSON.stringify(provider.config));
    await user.click(saveAfterBack);
    expect(useStore.getState().config.providers).toEqual([provider]);

    await user.click(screen.getByRole('button', { name: 'Edit echo' }));
    expect(screen.getByRole('textbox', { name: /Target ID/ })).toHaveValue(provider.id);
    expect(screen.getByRole('textbox', { name: 'Provider configuration JSON' })).toHaveValue(
      JSON.stringify(provider.config, null, 2),
    );
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Run Eval' }));
    const jobs = getCallApiMock().mock.calls.filter(([path]) => path === '/eval/job');
    expect(jobs).toHaveLength(1);
    expect(JSON.parse(jobs[0][1]!.body as string).providers).toEqual([provider]);
  });

  it.each([
    { routeCase: 'raw ID', id: 'AGENT123', valid: false },
    { routeCase: 'raw ID with configured ID', id: 'AGENT123', agentId: 'CONFIG789', valid: false },
    { routeCase: 'empty canonical path', id: 'bedrock:agents:', valid: false },
    { routeCase: 'blank canonical path', id: 'bedrock:agents:   ', valid: false },
    { routeCase: 'empty shorthand path', id: 'bedrock-agent:', valid: false },
    { routeCase: 'blank shorthand path', id: 'bedrock-agent:   ', valid: false },
    {
      routeCase: 'blank configured override',
      id: 'bedrock:agents:AGENT123',
      agentId: '   ',
      valid: false,
    },
    { routeCase: 'canonical path', id: 'bedrock:agents:AGENT123', valid: true },
    { routeCase: 'shorthand path', id: 'bedrock-agent:AGENT123', valid: true },
    {
      routeCase: 'configured canonical ID',
      id: 'bedrock:agents:',
      agentId: 'CONFIG789',
      valid: true,
    },
    {
      routeCase: 'configured shorthand ID',
      id: 'bedrock-agent:',
      agentId: 'CONFIG789',
      valid: true,
    },
    {
      routeCase: 'configured bare canonical ID',
      id: 'bedrock:agents',
      agentId: 'CONFIG789',
      valid: true,
    },
    {
      routeCase: 'configured override',
      id: 'bedrock:agents:AGENT123',
      agentId: 'CONFIG789',
      valid: true,
    },
  ])('validates Bedrock $routeCase before Save and Run', async ({ id, agentId, valid }) => {
    const user = userEvent.setup();
    const original = {
      id: 'bedrock:agents:ORIGINAL',
      label: 'Bedrock route',
      config: { agentAliasId: 'ALIAS456', region: 'eu-west-1', profile: 'test-profile' },
    };
    act(() =>
      useStore.getState().setConfig({ providers: [original], prompts: ['Hello'], tests: [{}] }),
    );
    mockCallApiRoutes([
      { method: 'POST', path: '/eval/job', response: { id: 'bedrock-route-job' } },
    ]);
    renderWithProviders(<EvalProviderSetup />);
    await user.click(screen.getByRole('button', { name: 'Edit Bedrock route' }));
    const config = { ...original.config, ...(agentId === undefined ? {} : { agentId }) };
    await replaceText(
      user,
      screen.getByRole('textbox', { name: 'Provider configuration JSON' }),
      JSON.stringify(config),
    );
    await replaceText(user, screen.getByRole('textbox', { name: /Target ID/ }), id);
    await user.click(screen.getByRole('button', { name: 'Save Changes' }));
    if (!valid) {
      expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
      expect(useStore.getState().config.providers).toEqual([original]);
      expect(getCallApiMock().mock.calls.filter(([path]) => path === '/eval/job')).toHaveLength(0);
      return;
    }
    const expected = { ...original, id, config };
    expect(useStore.getState().config.providers).toEqual([expected]);
    await user.click(screen.getByRole('button', { name: 'Edit Bedrock route' }));
    expect(screen.getByRole('textbox', { name: /Target ID/ })).toHaveValue(id);
    await user.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(useStore.getState().config.providers).toEqual([expected]);
    await user.click(screen.getByRole('button', { name: 'Run Eval' }));
    const jobs = getCallApiMock().mock.calls.filter(([path]) => path === '/eval/job');
    expect(jobs).toHaveLength(1);
    expect(JSON.parse(jobs[0][1]!.body as string).providers).toEqual([expected]);
  });

  it.each([
    { aliasCase: 'missing', agentAliasId: undefined, valid: false },
    { aliasCase: 'null', agentAliasId: null, valid: false },
    { aliasCase: 'empty', agentAliasId: '', valid: false },
    { aliasCase: 'whitespace', agentAliasId: ' \t ', valid: false },
    { aliasCase: 'number', agentAliasId: 123, valid: false },
    { aliasCase: 'array', agentAliasId: ['ALIAS456'], valid: false },
    { aliasCase: 'valid', agentAliasId: 'ALIAS456', valid: true },
  ])(
    'validates a $aliasCase Bedrock alias before Save and Run',
    async ({ agentAliasId, valid }) => {
      const user = userEvent.setup();
      const initialProvider = {
        id: 'bedrock:agents:AGENT123',
        label: 'Bedrock agent',
        config: { agentAliasId: 'ORIGINAL', region: 'eu-west-1', enableTrace: true },
      };
      act(() =>
        useStore.getState().setConfig({
          providers: [initialProvider],
          prompts: ['Hello'],
          tests: [{}],
        }),
      );
      mockCallApiRoutes([{ method: 'POST', path: '/eval/job', response: { id: 'bedrock-job' } }]);
      renderWithProviders(<EvalProviderSetup />);
      await user.click(screen.getByRole('button', { name: 'Edit Bedrock agent' }));
      const editor = screen.getByRole('textbox', { name: 'Provider configuration JSON' });
      await replaceText(user, editor, JSON.stringify({ ...initialProvider.config, agentAliasId }));
      await user.click(screen.getByRole('button', { name: 'Save Changes' }));

      const expected = {
        ...initialProvider,
        config: { ...initialProvider.config, agentAliasId: 'ALIAS456' },
      };
      if (!valid) {
        expect(useStore.getState().config.providers).toEqual([initialProvider]);
        const saveButton = screen.getByRole('button', { name: 'Save Changes' });
        expect(saveButton).toBeDisabled();
        // Return focus to the editor so the disabled button's blur cannot close its tooltip.
        await user.click(editor);
        await user.hover(saveButton.parentElement!);
        expect(await screen.findByRole('tooltip')).toHaveTextContent('Agent Alias ID is required');
        expect(getCallApiMock().mock.calls.filter(([path]) => path === '/eval/job')).toHaveLength(
          0,
        );
        await replaceText(user, editor, JSON.stringify(expected.config));
        expect(screen.getByRole('button', { name: 'Save Changes' })).toBeEnabled();
        await user.click(screen.getByRole('button', { name: 'Save Changes' }));
      }

      expect(useStore.getState().config.providers).toEqual([expected]);
      expect(JSON.parse(localStorage.getItem('promptfoo')!).state.config.providers).toEqual([
        expected,
      ]);
      await user.click(screen.getByRole('button', { name: 'Run Eval' }));
      const jobs = getCallApiMock().mock.calls.filter(([path]) => path === '/eval/job');
      expect(jobs).toHaveLength(1);
      expect(JSON.parse(jobs[0][1]!.body as string).providers).toEqual([expected]);
    },
  );

  it.each([
    { type: 'vllm', apiBaseUrl: 'http://localhost:8000/v1' },
    { type: 'llamafile', apiBaseUrl: 'http://localhost:8080/v1' },
    { type: 'text-generation-webui', apiBaseUrl: 'http://localhost:5000/v1' },
  ])(
    'normalizes an imported $type target on untouched Save and Run',
    async ({ type, apiBaseUrl }) => {
      const user = userEvent.setup();
      act(() =>
        useStore.getState().setConfig({
          providers: [{ id: 'openai:chat:gpt-4o', label: 'Imported local', config: { type } }],
          prompts: ['Hello'],
          tests: [{}],
        }),
      );
      mockCallApiRoutes([{ method: 'POST', path: '/eval/job', response: { id: 'local-job' } }]);
      renderWithProviders(<EvalProviderSetup />);
      await user.click(screen.getByRole('button', { name: 'Edit Imported local' }));
      // Do not touch JSON, Format, cards, or the target ID: import alone must be safe.
      await user.click(screen.getByRole('button', { name: 'Save Changes' }));
      const expected = [
        {
          id: 'openai:chat:gpt-4o',
          label: 'Imported local',
          config: { type, apiBaseUrl, apiKeyRequired: false, useDefaultApiKey: false },
        },
      ];
      expect(useStore.getState().config.providers).toEqual(expected);
      expect(JSON.parse(localStorage.getItem('promptfoo')!).state.config.providers).toEqual(
        expected,
      );
      await user.click(screen.getByRole('button', { name: 'Run Eval' }));
      const [, request] = getCallApiMock().mock.calls.find(([path]) => path === '/eval/job')!;
      expect(JSON.parse(request!.body as string).providers).toEqual(expected);
    },
  );

  it.each(
    ['llamafile', 'vllm', 'text-generation-webui'].flatMap((type) =>
      [
        { selector: 'string false', value: 'false', expected: false },
        { selector: 'null', value: null, expected: false },
        { selector: 'false', value: false, expected: false },
        { selector: 'true', value: true, expected: true },
        { selector: 'absent', value: undefined, expected: false },
        {
          selector: 'named environment',
          value: false,
          expected: false,
          apiKeyEnvar: 'LOCAL_MODEL_KEY',
        },
      ].map((policy) => ({ type, ...policy })),
    ),
  )(
    'applies live local credential policy for $type selector $selector before Run',
    async ({ type, value, expected, apiKeyEnvar }) => {
      const user = userEvent.setup();
      const provider = {
        id: 'openai:chat:local-policy-model',
        label: 'Local credential policy',
        config: {
          type,
          apiBaseUrl: 'http://localhost:8129/v1',
          temperature: 0.2,
          ...(value === undefined ? {} : { useDefaultApiKey: value }),
          ...(apiKeyEnvar ? { apiKeyEnvar } : {}),
        },
      };
      // Imported JSON is untyped at this boundary, including malformed selectors.
      act(() =>
        useStore.getState().setConfig({
          providers: [provider],
          prompts: ['Hello'],
          tests: [{ vars: {} }],
        } as unknown as Partial<UnifiedConfig>),
      );
      mockCallApiRoutes([{ method: 'POST', path: '/eval/job', response: { id: 'policy-job' } }]);
      renderWithProviders(<EvalProviderSetup />);
      // Run the live state directly; do not reload the persistence-scrubbed copy.
      await user.click(screen.getByRole('button', { name: 'Run Eval' }));
      const [, request] = getCallApiMock().mock.calls.find(([path]) => path === '/eval/job')!;
      const normalized = [
        {
          ...provider,
          config: { ...provider.config, apiKeyRequired: false, useDefaultApiKey: expected },
        },
      ];
      expect(JSON.parse(request!.body as string).providers).toEqual(normalized);
      expect(useStore.getState().config.providers).toEqual(
        normalized.map((item) => ({
          ...item,
          config: {
            ...item.config,
            useDefaultApiKey: typeof value === 'string' ? value : expected,
          },
        })),
      );
      expect(JSON.parse(localStorage.getItem('promptfoo')!).state.config.providers).toEqual(
        normalized,
      );
      expect(provider.config.useDefaultApiKey).toBe(value);
    },
  );

  it.each(['json', 'yaml', 'yml'])(
    'keeps an imported %s provider file routed after rename, Save, reopen, and Run',
    async (extension) => {
      const user = userEvent.setup();
      act(() =>
        useStore.getState().setConfig({
          providers: [
            {
              id: `file://providers.${extension}`,
              label: 'JSON provider',
              config: { temperature: 0.2 },
            },
          ],
          prompts: ['Hello'],
          tests: [{}],
        }),
      );
      mockCallApiRoutes([{ method: 'POST', path: '/eval/job', response: { id: 'json-job' } }]);
      renderWithProviders(<EvalProviderSetup />);
      await user.click(screen.getByRole('button', { name: 'Edit JSON provider' }));
      expect(screen.getByRole('textbox', { name: /Target ID/ })).toHaveValue(
        `providers.${extension}`,
      );
      await replaceText(
        user,
        screen.getByRole('textbox', { name: /Target ID/ }),
        `providers-prod.${extension}`,
      );
      await user.click(screen.getByRole('button', { name: 'Save Changes' }));
      const expected = [
        {
          id: `file://providers-prod.${extension}`,
          label: 'JSON provider',
          config: { temperature: 0.2 },
        },
      ];
      expect(useStore.getState().config.providers).toEqual(expected);
      expect(JSON.parse(localStorage.getItem('promptfoo')!).state.config.providers).toEqual(
        expected,
      );
      await user.click(screen.getByRole('button', { name: 'Edit JSON provider' }));
      expect(screen.getByRole('textbox', { name: /Target ID/ })).toHaveValue(
        `providers-prod.${extension}`,
      );
      await user.click(screen.getByRole('button', { name: 'Save Changes' }));
      await user.click(screen.getByRole('button', { name: 'Run Eval' }));
      const [, request] = getCallApiMock().mock.calls.find(([path]) => path === '/eval/job')!;
      expect(JSON.parse(request!.body as string).providers).toEqual(expected);
    },
  );

  it.each(
    [
      { route: 'openai:chat:gpt-4o', id: 'local-target', local: true },
      { route: 'openai:chat:gpt-4o', id: 'anthropic:messages:identity', local: true },
      { route: 'anthropic:messages:claude-sonnet', id: 'openai:chat:identity', local: false },
    ].flatMap((target) =>
      ['setConfig', 'updateConfig', 'rehydrate'].map((entry) => ({ ...target, entry })),
    ),
  )(
    'submits map route $route with identity $id after $entry',
    async ({ route, id, local, entry }) => {
      const user = userEvent.setup();
      const options = {
        id,
        label: 'Imported identity',
        config: { type: 'vllm', temperature: 0.2 },
      };
      const config = { providers: [{ [route]: options }], prompts: ['Hello'], tests: [{}] };
      await act(async () => {
        if (entry === 'rehydrate') {
          localStorage.setItem('promptfoo', JSON.stringify({ state: { config }, version: 0 }));
          await useStore.persist.rehydrate();
        } else {
          useStore.getState()[entry as 'setConfig' | 'updateConfig'](config);
        }
      });
      mockCallApiRoutes([{ method: 'POST', path: '/eval/job', response: { id: 'map-job' } }]);
      renderWithProviders(<EvalProviderSetup />);
      await user.click(screen.getByRole('button', { name: 'Run Eval' }));
      const [, request] = getCallApiMock().mock.calls.find(([path]) => path === '/eval/job')!;
      const expected = [
        {
          [route]: {
            ...options,
            config: local
              ? {
                  ...options.config,
                  apiBaseUrl: 'http://localhost:8000/v1',
                  apiKeyRequired: false,
                  useDefaultApiKey: false,
                }
              : options.config,
          },
        },
      ];
      expect(JSON.parse(request!.body as string).providers).toEqual(expected);
      expect(useStore.getState().config.providers).toEqual(expected);
      expect(JSON.parse(localStorage.getItem('promptfoo')!).state.config.providers).toEqual(
        expected,
      );
    },
  );

  it.each([
    { card: 'Together AI', id: 'togetherai:tenant/private-model' },
    { card: 'Hugging Face', id: 'huggingface:chat:tenant/private-model:host' },
    { card: 'fal.ai', id: 'fal:image:tenant/private-image' },
    { card: 'Cloudflare AI', id: 'cloudflare-ai:chat:@cf/tenant/private-model' },
    { card: 'llama.cpp', id: 'llama:tenant-served-model' },
    { card: 'Ollama', id: 'ollama:tenant-model:Q4_K_M' },
    { card: 'Databricks', id: 'databricks:tenant-deployment' },
    { card: 'Cerebras', id: 'cerebras:tenant-private-model' },
    { card: 'Groq', id: 'groq:tenant-private-model' },
  ])(
    'restores the $card card and saved settings through reopen, reselection and Run',
    async ({ card, id }) => {
      const user = userEvent.setup();
      const provider = {
        id,
        label: 'Configured deployment',
        config: {
          model: 'configured-model',
          apiBaseUrl: 'https://private.example.test/tenant/v1',
          apiKey: '{{ env.PRIVATE_MODEL_KEY }}',
          temperature: 0.2,
          passthrough: { tenant: 'tenant-A' },
        },
      };
      act(() =>
        useStore.getState().setConfig({ providers: [provider], prompts: ['Hello'], tests: [{}] }),
      );
      mockCallApiRoutes([
        { method: 'POST', path: '/eval/job', response: { id: 'reopened-provider-job' } },
      ]);
      renderWithProviders(<EvalProviderSetup />);
      await user.click(screen.getByRole('button', { name: 'Edit Configured deployment' }));
      await user.click(screen.getByRole('button', { name: 'Back' }));
      const selected = screen.getByText(card, { selector: 'p' }).closest('[role="button"]')!;
      expect(selected).toHaveClass('border-primary');
      await user.click(selected);
      await user.click(screen.getByRole('button', { name: 'Save Changes' }));
      expect(useStore.getState().config.providers).toEqual([provider]);
      await user.click(screen.getByRole('button', { name: 'Run Eval' }));
      const jobs = getCallApiMock().mock.calls.filter(([path]) => path === '/eval/job');
      expect(jobs).toHaveLength(1);
      expect(JSON.parse(jobs[0][1]!.body as string).providers).toEqual([provider]);
    },
  );

  it('keeps an unrelated provider custom and applies defaults only after changing cards', async () => {
    const user = userEvent.setup();
    const original = {
      id: 'tenant:custom-adapter',
      label: 'Unrelated provider',
      config: { tenant: 'keep' },
    };
    act(() =>
      useStore.getState().setConfig({ providers: [original], prompts: ['Hello'], tests: [{}] }),
    );
    renderWithProviders(<EvalProviderSetup />);
    await user.click(screen.getByRole('button', { name: 'Edit Unrelated provider' }));
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(
      screen.getByText('Custom Target', { selector: 'p' }).closest('[role="button"]'),
    ).toHaveClass('border-primary');
    await user.click(
      screen.getByText('Together AI', { selector: 'p' }).closest('[role="button"]')!,
    );
    await user.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(useStore.getState().config.providers).toEqual([
      {
        id: 'togetherai:meta-llama/Llama-3.3-70B-Instruct-Turbo',
        label: original.label,
        config: {},
      },
    ]);
  });

  it.each(cases)(
    'keeps $label editable after saving and reopening (saved type: $keepType)',
    async ({ label, type, keepType, id, config }) => {
      const user = userEvent.setup();
      const onSave = vi.fn();
      const onClose = vi.fn();
      const view = renderWithProviders(
        <AddProviderDialog open onClose={onClose} onSave={onSave} />,
      );
      await user.click(screen.getByText(label, { selector: 'p' }).closest('[role="button"]')!);
      await replaceText(user, screen.getByRole('textbox', { name: /Target ID/ }), id);
      await replaceText(
        user,
        screen.getByRole('textbox', { name: 'Provider configuration JSON' }),
        JSON.stringify(config),
      );
      await user.click(screen.getByRole('button', { name: 'Add Provider' }));
      expect(onClose).toHaveBeenCalledOnce();
      expect(onSave).toHaveBeenCalledOnce();
      const saved = JSON.parse(JSON.stringify(onSave.mock.calls[0][0]));
      expect(saved).toMatchObject({ id, config });
      // External/older YAML can carry a compatible endpoint without the UI hint.
      if (!keepType) {
        delete saved.config.type;
      }
      view.unmount();
      onSave.mockClear();
      renderWithProviders(
        <AddProviderDialog open onClose={onClose} onSave={onSave} initialProvider={saved} />,
      );
      expect(screen.getByRole('textbox', { name: /Target ID/ })).toHaveValue(id);
      expect(
        JSON.parse(
          (
            screen.getByRole('textbox', {
              name: 'Provider configuration JSON',
            }) as HTMLTextAreaElement
          ).value,
        ),
      ).toEqual(saved.config);

      if (!keepType) {
        await user.click(screen.getByRole('button', { name: 'Back' }));
        await user.click(screen.getByText(label, { selector: 'p' }).closest('[role="button"]')!);
        expect(screen.getByRole('textbox', { name: /Target ID/ })).toHaveValue(id);
        expect(
          JSON.parse(
            (
              screen.getByRole('textbox', {
                name: 'Provider configuration JSON',
              }) as HTMLTextAreaElement
            ).value,
          ),
        ).toMatchObject(saved.config);
      }
      await replaceText(
        user,
        screen.getByRole('textbox', { name: 'Provider configuration JSON' }),
        '{"invalid":}',
      );
      expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
      expect(onSave).not.toHaveBeenCalled();
      const edited =
        type === 'bedrock-agent'
          ? { ...config, agentAliasId: 'ALIAS789' }
          : {
              ...config,
              stop: ['<new-end>'],
              passthrough: { chat_template_kwargs: { enable_thinking: true } },
            };
      await replaceText(
        user,
        screen.getByRole('textbox', { name: 'Provider configuration JSON' }),
        JSON.stringify(edited),
      );
      await user.click(screen.getByRole('button', { name: 'Format' }));
      await user.click(screen.getByRole('button', { name: 'Save Changes' }));
      expect(onSave).toHaveBeenCalledOnce();
      expect(onSave.mock.calls[0][0]).toMatchObject({ id, label: saved.label, config: edited });
    },
  );

  it.each([undefined, 'https://api.openai.com/v1'])(
    'preserves an imported apiHost through local selection and ID editing (apiBaseUrl: %s)',
    async (apiBaseUrl) => {
      const user = userEvent.setup();
      const onSave = vi.fn();
      const imported = {
        id: 'openai:chat:tenant/original-model',
        config: {
          apiHost: 'private.example.test/tenant',
          ...(apiBaseUrl ? { apiBaseUrl } : {}),
          apiKeyEnvar: 'LOCAL_MODEL_KEY',
          max_tokens: 321,
        },
      };
      renderWithProviders(
        <AddProviderDialog open onClose={vi.fn()} onSave={onSave} initialProvider={imported} />,
      );
      expect(screen.getByRole('textbox', { name: /Target ID/ })).toHaveValue(imported.id);
      await user.click(screen.getByRole('button', { name: 'Back' }));
      await user.click(screen.getByText('vLLM', { selector: 'p' }).closest('[role="button"]')!);
      const id = 'openai:chat:tenant/model.json-v2';
      await replaceText(user, screen.getByRole('textbox', { name: /Target ID/ }), id);
      await user.click(screen.getByRole('button', { name: 'Save Changes' }));
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          id,
          config: expect.objectContaining({
            ...imported.config,
            type: 'vllm',
            apiKeyRequired: false,
            useDefaultApiKey: false,
          }),
        }),
      );
    },
  );

  it('edits an imported Bedrock agent shorthand with no config object', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    const [imported] = normalizeProviders(['bedrock:agents:AGENT123']);
    renderWithProviders(
      <AddProviderDialog open onClose={vi.fn()} onSave={onSave} initialProvider={imported} />,
    );
    expect(screen.getByRole('textbox', { name: 'Provider configuration JSON' })).toHaveValue('{}');
    await replaceText(
      user,
      screen.getByRole('textbox', { name: 'Provider configuration JSON' }),
      JSON.stringify({ agentAliasId: 'ALIAS456', region: 'eu-west-1' }),
    );
    await user.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        id: imported.id,
        config: { agentAliasId: 'ALIAS456', region: 'eu-west-1' },
      }),
    );
  });

  it.each(
    [
      { label: 'Llamafile', type: 'llamafile' },
      { label: 'vLLM', type: 'vllm' },
      { label: 'Text Generation WebUI', type: 'text-generation-webui' },
    ].flatMap((target) => [false, true].map((selectedKey) => ({ ...target, selectedKey }))),
  )(
    'retains $label credentials when JSON changes while the ID is blank (selected key: $selectedKey)',
    async ({ label, type, selectedKey }) => {
      const user = userEvent.setup();
      const onSave = vi.fn();
      renderWithProviders(<AddProviderDialog open onClose={vi.fn()} onSave={onSave} />);
      await user.click(screen.getByText(label, { selector: 'p' }).closest('[role="button"]')!);
      await user.clear(screen.getByRole('textbox', { name: /Target ID/ }));
      const replacement = {
        apiBaseUrl: 'https://private-inference.example.test/tenant/v1',
        ...(selectedKey ? { apiKeyEnvar: 'LOCAL_MODEL_KEY' } : {}),
      };
      await replaceText(
        user,
        screen.getByRole('textbox', { name: 'Provider configuration JSON' }),
        JSON.stringify(replacement),
      );
      const id = 'openai:chat:tenant/model.json-v2';
      await replaceText(user, screen.getByRole('textbox', { name: /Target ID/ }), id);
      await user.click(screen.getByRole('button', { name: 'Add Provider' }));

      expect(onSave).toHaveBeenCalledOnce();
      const [saved] = normalizeProviders(JSON.parse(JSON.stringify([onSave.mock.calls[0][0]])));
      expect(saved).toMatchObject({
        id,
        config: { ...replacement, type, apiKeyRequired: false, useDefaultApiKey: false },
      });
    },
  );

  it.each([
    { model: 'tenant/model.json-v2', type: undefined },
    { model: 'tenant/model.pytorch-v2', type: undefined },
    { model: 'tenant/model.js', type: 'vllm' },
    { model: 'tenant/model.py:Q4_K_M', type: 'llamafile' },
  ])(
    'preserves the opaque served model $model when editing a custom endpoint',
    async ({ model, type }) => {
      const user = userEvent.setup();
      const onSave = vi.fn();
      const config = {
        ...(type ? { type } : {}),
        apiBaseUrl: 'https://private-inference.example.test/tenant/v1',
        apiKeyEnvar: 'PRIVATE_MODEL_KEY',
        apiKeyRequired: false,
        useDefaultApiKey: false,
        stop: ['<end>'],
      };
      const view = renderWithProviders(
        <AddProviderDialog
          open
          onClose={vi.fn()}
          onSave={onSave}
          initialProvider={{ id: 'openai:chat:tenant/original-model', config }}
        />,
      );

      const id = `openai:chat:${model}`;
      await replaceText(user, screen.getByRole('textbox', { name: /Target ID/ }), id);
      await user.click(screen.getByRole('button', { name: 'Save Changes' }));
      expect(onSave).toHaveBeenCalledOnce();
      const [saved] = normalizeProviders(JSON.parse(JSON.stringify([onSave.mock.calls[0][0]])));
      expect(saved).toMatchObject({ id, config });

      view.unmount();
      renderWithProviders(
        <AddProviderDialog open onClose={vi.fn()} onSave={vi.fn()} initialProvider={saved} />,
      );
      expect(screen.getByRole('textbox', { name: /Target ID/ })).toHaveValue(id);
      expect(
        JSON.parse(
          (
            screen.getByRole('textbox', {
              name: 'Provider configuration JSON',
            }) as HTMLTextAreaElement
          ).value,
        ),
      ).toEqual(config);
    },
  );

  it.each(['llamafile', 'vllm', 'text-generation-webui', 'bedrock-agent'])(
    'keeps a reopened %s target when an empty ID is rejected',
    async (type) => {
      const user = userEvent.setup();
      const onSave = vi.fn();
      const initialProvider = {
        id:
          type === 'bedrock-agent'
            ? 'bedrock:agents:AGENT123'
            : 'openai:chat:tenant/private-served-model:Q4_K_M',
        config:
          type === 'bedrock-agent'
            ? { agentAliasId: 'ALIAS456', region: 'eu-west-1' }
            : { type, apiBaseUrl: 'http://localhost:8000/v1', stop: ['<end>'] },
      };
      renderWithProviders(
        <AddProviderDialog
          open
          onClose={vi.fn()}
          onSave={onSave}
          initialProvider={initialProvider}
        />,
      );
      await user.clear(screen.getByRole('textbox', { name: /Target ID/ }));
      await user.click(screen.getByRole('button', { name: 'Save Changes' }));
      expect(onSave).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
      await replaceText(
        user,
        screen.getByRole('textbox', { name: /Target ID/ }),
        initialProvider.id,
      );
      await user.click(screen.getByRole('button', { name: 'Save Changes' }));
      expect(normalizeProviders([onSave.mock.calls[0][0]])).toMatchObject([initialProvider]);
    },
  );

  it('saves the Groq advanced token limit from the real model editor', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    renderWithProviders(<AddProviderDialog open onClose={vi.fn()} onSave={onSave} />);
    await user.click(screen.getByText('Groq', { selector: 'p' }).closest('[role="button"]')!);
    await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
    await replaceText(user, screen.getByLabelText('Max Tokens'), '100');
    await user.click(screen.getByRole('button', { name: 'Add Provider' }));
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'groq:openai/gpt-oss-120b',
        config: expect.objectContaining({ max_tokens: 100 }),
      }),
    );
  });
});

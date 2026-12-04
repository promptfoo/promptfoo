/// <reference types="@vitest/browser/matchers" />

import { useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';

import { TooltipProvider } from '@app/components/ui/tooltip';
import { ProvidersListSection } from '@app/pages/eval-creator/components/ProvidersListSection';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { DEFAULT_BEDROCK_TARGET_ID } from '../constants';
import ProviderConfigEditor from './ProviderConfigEditor';
import { getProviderEditorType } from './providerCatalog';

import type { ProviderOptions } from '../../types';

// Keep the parent editor's config updates real while isolating application services.
vi.mock('../../hooks/useRedTeamConfig', () => ({
  useRedTeamConfig: () => ({ config: {}, updateConfig: vi.fn() }),
}));
vi.mock('../../hooks/useRedTeamTargetConfigValidation', () => ({
  useRedTeamTargetConfigValidation: () => ({
    targetConfigError: null,
    targetConfigDraft: null,
    clearTargetConfigValidation: vi.fn(),
  }),
}));
vi.mock('@app/utils/api', () => ({
  callApi: vi.fn(() => {
    throw new Error('Unexpected app API request in provider editor test');
  }),
  getApiBaseUrl: () => '',
  fetchUserEmail: vi.fn(),
  fetchUserId: vi.fn(),
  updateEvalAuthor: vi.fn(),
}));
vi.mock('@app/hooks/useTelemetry', () => ({
  useTelemetry: () => ({ recordEvent: vi.fn() }),
}));
vi.mock('@app/stores/userStore', () => ({
  useUserStore: () => ({ email: null, isLoading: false, fetchEmail: vi.fn(), setEmail: vi.fn() }),
}));

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function Editor({
  initial,
  validate,
  mode,
  providerType,
}: {
  initial: ProviderOptions;
  validate?: boolean;
  mode?: 'eval' | 'redteam';
  providerType?: string;
}) {
  const [target, setTarget] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  return (
    <TooltipProvider>
      <ProviderConfigEditor
        mode={mode}
        provider={target}
        setProvider={setTarget}
        providerType={providerType ?? getProviderEditorType(initial.id)}
        validateAll={validate}
        setError={setError}
      />
      <output data-testid="saved-target">{JSON.stringify(target)}</output>
      {validate && <output data-testid="validation-error">{error}</output>}
    </TooltipProvider>
  );
}

function renderEditor(
  initial: ProviderOptions,
  validate = false,
  mode?: 'eval' | 'redteam',
  providerType?: string,
) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  flushSync(() =>
    root?.render(
      <Editor initial={initial} validate={validate} mode={mode} providerType={providerType} />,
    ),
  );
}

function SavedProviderEditor({ initial }: { initial: ProviderOptions }) {
  const [providers, setProviders] = useState<
    Parameters<typeof ProvidersListSection>[0]['providers']
  >([initial]);
  return (
    <TooltipProvider>
      <ProvidersListSection providers={providers} onChange={setProviders} />
      <output data-testid="saved-target">{JSON.stringify(providers[0])}</output>
    </TooltipProvider>
  );
}

afterEach(() => {
  flushSync(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

it.each([
  ['openai:chat:gpt-4.1', 'max_tokens'],
  ['openai:chat:gpt-6.2-sol', 'max_completion_tokens'],
])('preserves the %s cap when changing to a GPT-6.2 Responses model', async (id, field) => {
  renderEditor({ id, config: { [field]: 256 } });
  await page.getByLabelText('Model ID', { exact: false }).fill('openai:gpt-6.2-astra');
  await expect
    .element(page.getByTestId('saved-target'))
    .toHaveTextContent(
      JSON.stringify({ id: 'openai:gpt-6.2-astra', config: { max_output_tokens: 256 } }),
    );
});

it('starts a new Bedrock target on Responses with the OpenAI Models label', async () => {
  renderEditor({ id: DEFAULT_BEDROCK_TARGET_ID, config: {} });
  await expect
    .element(page.getByLabelText('Bedrock API', { exact: false }))
    .toHaveValue('responses');
  await expect
    .element(page.getByRole('option', { name: 'Responses API (OpenAI Models)', exact: true }))
    .toBeEnabled();
  await expect
    .element(page.getByLabelText('Model ID', { exact: false }))
    .toHaveValue('openai.gpt-5.6-sol');
  await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await expect.element(page.getByLabelText('Max Output Tokens')).toBeVisible();
});

it('groups authentication under Bedrock Settings and persists only the selected credentials', async () => {
  renderEditor({
    id: 'bedrock:responses:openai.gpt-5.6-sol',
    config: { region: 'us-east-2', apiKey: 'old-token' },
  });
  await expect.element(page.getByLabelText('Bedrock Bearer Token')).toHaveValue('old-token');
  const auth = page.getByLabelText('Authentication', { exact: true });
  await auth.selectOptions('keys');
  await page.getByLabelText('AWS Access Key ID').fill('test-access');
  await page.getByLabelText('AWS Secret Access Key').fill('test-secret');
  await page.getByLabelText('AWS Session Token (optional)').fill('test-session');
  await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
  await expect.element(page.getByTestId('saved-target')).toHaveTextContent(
    JSON.stringify({
      id: 'bedrock:responses:openai.gpt-5.6-sol',
      config: {
        region: 'us-east-2',
        accessKeyId: 'test-access',
        secretAccessKey: 'test-secret',
        sessionToken: 'test-session',
      },
    }),
  );
  await page.getByLabelText('Bedrock API', { exact: false }).selectOptions('chat');
  await expect.element(auth).toHaveValue('keys');
  await auth.selectOptions('profile');
  await page.getByLabelText('AWS Profile').fill('work');
  await expect.element(page.getByTestId('saved-target')).toHaveTextContent(
    JSON.stringify({
      id: 'bedrock:mantle:openai.gpt-5.6-sol',
      config: { region: 'us-east-2', profile: 'work' },
    }),
  );
  await auth.selectOptions('bearer');
  await page.getByLabelText('Bedrock Bearer Token').fill('new-token');
  await page.getByRole('button', { name: /Bedrock Settings/ }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await expect.element(page.getByLabelText('Bedrock Bearer Token')).not.toBeInTheDocument();
  await page.getByRole('button', { name: /Bedrock Settings/ }).click();
  await auth.selectOptions('default');
  await expect.element(page.getByTestId('saved-target')).toHaveTextContent(
    JSON.stringify({
      id: 'bedrock:mantle:openai.gpt-5.6-sol',
      config: { region: 'us-east-2' },
    }),
  );
});

it('allows selecting an API before fixing its model ID', async () => {
  const initial = { id: 'bedrock:global.anthropic.claude-sonnet-5', config: { max_tokens: 512 } };
  renderEditor(initial);
  await expect
    .element(page.getByRole('option', { name: 'Responses API (OpenAI Models)' }))
    .toBeEnabled();
  await expect.element(page.getByRole('option', { name: 'Anthropic Messages' })).toBeEnabled();
  await expect.element(page.getByTestId('saved-target')).toHaveTextContent(JSON.stringify(initial));
  await page.getByLabelText('Bedrock API', { exact: false }).selectOptions('responses');
  await expect.element(page.getByRole('alert')).toBeVisible();
  await page.getByLabelText('Model ID', { exact: false }).fill('');
  await userEvent.type(page.getByLabelText('Model ID', { exact: false }), 'gpt-5.6-sol');
  await expect
    .element(page.getByLabelText('Model ID', { exact: false }))
    .toHaveValue('gpt-5.6-sol');
  await expect
    .element(page.getByLabelText('Bedrock API', { exact: false }))
    .toHaveValue('responses');
  await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
  await expect.element(page.getByTestId('saved-target')).toHaveTextContent(
    JSON.stringify({
      id: 'bedrock:responses:openai.gpt-5.6-sol',
      config: { max_output_tokens: 512 },
    }),
  );
});

it('shows an invalid saved target and clears the error only after an explicit edit', async () => {
  const initial = {
    id: 'bedrock:responses:global.anthropic.claude-sonnet-5',
    config: { max_output_tokens: 512, profile: 'work' },
  };
  renderEditor(initial);
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent(
      'Responses requires a bare OpenAI frontier or Grok ID, or a GPT OSS ID without -1:0.',
    );
  await expect.element(page.getByTestId('saved-target')).toHaveTextContent(JSON.stringify(initial));
  await page.getByLabelText('Model ID', { exact: false }).fill('openai.gpt-oss-120b');
  await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
  await expect
    .element(page.getByTestId('saved-target'))
    .toHaveTextContent(JSON.stringify({ ...initial, id: 'bedrock:responses:openai.gpt-oss-120b' }));
});

it.each(['openai.gpt-oss-120b-1:0', 'gpt-oss-120b-1:0'])(
  'keeps InvokeModel selected while typing %s character by character',
  async (model) => {
    renderEditor({ id: 'bedrock:amazon.nova-pro-v1:0', config: { max_tokens: 512 } });
    const input = page.getByLabelText('Model ID', { exact: false });
    await input.fill('');
    await userEvent.type(input, model);
    await expect.element(input).toHaveValue(model);
    await expect
      .element(page.getByLabelText('Bedrock API', { exact: false }))
      .toHaveValue('invoke');
    await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
    await expect.element(page.getByTestId('saved-target')).toHaveTextContent(
      JSON.stringify({
        id: 'bedrock:openai.gpt-oss-120b-1:0',
        config: { max_completion_tokens: 512 },
      }),
    );
  },
);

it('keeps an explicitly chosen incompatible API selected until the user changes it', async () => {
  renderEditor({ id: 'bedrock:responses:openai.gpt-5.6-sol', config: { max_output_tokens: 512 } });
  const api = page.getByLabelText('Bedrock API', { exact: false });
  await api.selectOptions('converse');
  await expect.element(api).toHaveValue('converse');
  await expect.element(page.getByRole('alert')).toBeVisible();
  await page.getByLabelText('Model ID', { exact: false }).fill('amazon.nova-pro-v1:0');
  await expect.element(api).toHaveValue('converse');
  await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
  await expect.element(page.getByTestId('saved-target')).toHaveTextContent(
    JSON.stringify({
      id: 'bedrock:converse:amazon.nova-pro-v1:0',
      config: { max_tokens: 512 },
    }),
  );
});

it('validates GPT shorthand against Messages without changing the selected API', async () => {
  renderEditor({ id: 'bedrock:messages:anthropic.claude-fable-5', config: {} });
  await page.getByLabelText('Model ID', { exact: false }).fill('gpt-5.6-sol');
  await expect
    .element(page.getByLabelText('Bedrock API', { exact: false }))
    .toHaveValue('messages');
  await expect.element(page.getByRole('alert')).toBeVisible();
  await expect.element(page.getByTestId('saved-target')).toHaveTextContent(
    JSON.stringify({
      id: 'bedrock:messages:openai.gpt-5.6-sol',
      config: {},
    }),
  );
});

it('round-trips native, Responses, and Chat Completions configuration in a real browser', async () => {
  const config = { max_tokens: 512, region: 'us-west-2', profile: 'work' };
  await renderEditor({ id: 'bedrock:openai.gpt-oss-120b-1:0', config });
  const api = page.getByLabelText('Bedrock API', { exact: false });
  await api.selectOptions('responses');
  await expect.element(page.getByTestId('saved-target')).toHaveTextContent(
    JSON.stringify({
      id: 'bedrock:responses:openai.gpt-oss-120b',
      config: { region: 'us-west-2', profile: 'work', max_output_tokens: 512 },
    }),
  );
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await page.getByLabelText('Max Output Tokens').fill('2048');
  await api.selectOptions('chat');
  await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(2048);
  await expect
    .element(page.getByLabelText('Model ID', { exact: false }))
    .toHaveValue('openai.gpt-oss-120b');
  await expect.element(page.getByTestId('saved-target')).toHaveTextContent(
    JSON.stringify({
      id: 'bedrock:mantle:openai.gpt-oss-120b',
      config: { region: 'us-west-2', profile: 'work', max_tokens: 2048 },
    }),
  );
  await api.selectOptions('converse');
  await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(2048);
  await expect.element(page.getByTestId('saved-target')).toHaveTextContent(
    JSON.stringify({
      id: 'bedrock:converse:openai.gpt-oss-120b-1:0',
      config: { region: 'us-west-2', profile: 'work', max_tokens: 2048 },
    }),
  );
  await expect.element(page.getByLabelText('API Base URL')).not.toBeInTheDocument();
  await api.selectOptions('invoke');
  await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(2048);
  await expect.element(page.getByTestId('saved-target')).toHaveTextContent(
    JSON.stringify({
      id: 'bedrock:openai.gpt-oss-120b-1:0',
      config: { region: 'us-west-2', profile: 'work', max_completion_tokens: 2048 },
    }),
  );
});

it('resolves a legacy Responses alias without rewriting the saved provider', async () => {
  const initial = { id: 'bedrock:converse:openai.gpt-5.5', config: { max_output_tokens: 512 } };
  await renderEditor(initial);
  await expect
    .element(page.getByLabelText('Bedrock API', { exact: false }))
    .toHaveValue('responses');
  await expect.element(page.getByTestId('saved-target')).toHaveTextContent(JSON.stringify(initial));
  await expect.element(page.getByRole('option', { name: 'Converse' })).toBeEnabled();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await expect.element(page.getByLabelText('Max Output Tokens')).toHaveValue(512);
  await page.getByLabelText('Model ID', { exact: false }).fill('openai.gpt-5.4');
  await expect.element(page.getByTestId('saved-target')).toHaveTextContent(
    JSON.stringify({
      id: 'bedrock:responses:openai.gpt-5.4',
      config: { max_output_tokens: 512 },
    }),
  );
});

it('preserves Messages routing while editing the model and credential profile', async () => {
  await renderEditor({
    id: 'bedrock:messages:us.anthropic.claude-fable-5-2',
    config: { profile: 'work' },
  });
  await expect
    .element(page.getByLabelText('Bedrock API', { exact: false }))
    .toHaveValue('messages');
  await page.getByLabelText('Model ID', { exact: false }).fill('global.anthropic.claude-fable-5-2');
  await page.getByLabelText('AWS Profile').fill('production');
  await expect.element(page.getByTestId('saved-target')).toHaveTextContent(
    JSON.stringify({
      id: 'bedrock:messages:global.anthropic.claude-fable-5-2',
      config: { profile: 'production' },
    }),
  );
  await expect.element(page.getByLabelText('Inference Model Type')).not.toBeInTheDocument();
});

it.each(
  [
    {
      name: 'InvokeModel GPT OSS',
      id: 'bedrock:openai.gpt-oss-120b-1:0',
      mode: 'invoke',
      canonical: 'max_completion_tokens',
      targetMode: 'responses',
      targetId: 'bedrock:responses:openai.gpt-oss-120b',
      targetKey: 'max_output_tokens',
    },
    {
      name: 'Runtime Chat',
      id: 'bedrock:runtime:chat:us.openai.gpt-6-sol',
      mode: 'runtime-chat',
      canonical: 'max_completion_tokens',
      targetMode: 'runtime-responses',
      targetId: 'bedrock:runtime:responses:us.openai.gpt-6-sol',
      targetKey: 'max_output_tokens',
    },
    {
      name: 'Converse',
      id: 'bedrock:converse:openai.gpt-oss-120b-1:0',
      mode: 'converse',
      canonical: 'maxTokens',
      targetMode: 'runtime-chat',
      targetId: 'bedrock:runtime:chat:openai.gpt-oss-120b-1:0',
      targetKey: 'max_completion_tokens',
    },
  ].flatMap((route) =>
    [
      { values: { max_tokens: 512 }, expected: 512 },
      { values: { max_tokens: 0 }, expected: 0 },
      { values: { max_tokens: 512, [route.canonical]: 128 }, expected: 128 },
      { values: { max_tokens: 512, [route.canonical]: 0 }, expected: 0 },
      {
        values: { max_tokens: 512, [route.canonical]: null },
        // Converse's request builder falls through null; Runtime and Invoke preserve it.
        expected: route.mode === 'converse' ? 512 : null,
      },
    ].map((testCase) => ({ ...route, ...testCase })),
  ),
)(
  'preserves $name token caps across API changes: $values',
  async ({ id, mode, canonical, targetMode, targetId, targetKey, values, expected }) => {
    renderEditor({ id, config: values });
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(expected);
    const api = page.getByLabelText('Bedrock API', { exact: false });
    await api.selectOptions(targetMode);
    await expect
      .element(page.getByTestId('saved-target'))
      .toHaveTextContent(JSON.stringify({ id: targetId, config: { [targetKey]: expected } }));
    await api.selectOptions(mode);
    const writeKey = canonical === 'maxTokens' ? 'max_tokens' : canonical;
    await expect
      .element(page.getByTestId('saved-target'))
      .toHaveTextContent(JSON.stringify({ id, config: { [writeKey]: expected } }));
    await page.getByLabelText('Max Tokens').fill('0');
    await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(0);
    await expect
      .element(page.getByTestId('saved-target'))
      .toHaveTextContent(JSON.stringify({ id, config: { [writeKey]: 0 } }));
    await page.getByLabelText('Max Tokens').fill('');
    await expect
      .element(page.getByTestId('saved-target'))
      .toHaveTextContent(JSON.stringify({ id, config: {} }));
  },
);

it.each([128, 0, null, undefined])(
  'preserves the Runtime Responses output cap over unrelated cap fields: %s',
  async (value) => {
    renderEditor({
      id: 'bedrock:runtime:responses:us.openai.gpt-6-sol',
      config: {
        max_output_tokens: value,
        max_completion_tokens: 256,
        max_tokens: 512,
        region: 'us-east-1',
      },
    });
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    await expect.element(page.getByLabelText('Max Output Tokens')).toHaveValue(value ?? null);
    await page.getByLabelText('Bedrock API', { exact: false }).selectOptions('runtime-chat');
    await expect.element(page.getByTestId('saved-target')).toHaveTextContent(
      JSON.stringify({
        id: 'bedrock:runtime:chat:us.openai.gpt-6-sol',
        config: { region: 'us-east-1', max_completion_tokens: value },
      }),
    );
  },
);

it.each([
  { mode: 'runtime-responses', target: 'runtime-chat', config: { max_completion_tokens: 512 } },
  { mode: 'runtime-responses', target: 'runtime-chat', config: { max_tokens: 512 } },
  { mode: 'runtime-chat', target: 'runtime-responses', config: { max_output_tokens: 512 } },
])(
  'retains no cap when switching $mode to $target with stale fields: $config',
  async ({ mode, target, config }) => {
    const model = 'us.openai.gpt-6-sol';
    renderEditor({
      id: `bedrock:runtime:${mode === 'runtime-chat' ? 'chat' : 'responses'}:${model}`,
      config: { ...config, region: 'us-east-1' },
    });
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    await expect
      .element(page.getByRole('spinbutton', { name: /^Max (Output )?Tokens$/ }))
      .toHaveValue(null);
    const api = page.getByLabelText('Bedrock API', { exact: false });
    await api.selectOptions(target);
    await expect.element(page.getByTestId('saved-target')).toHaveTextContent(
      JSON.stringify({
        id: `bedrock:runtime:${target === 'runtime-chat' ? 'chat' : 'responses'}:${model}`,
        config: { region: 'us-east-1' },
      }),
    );
    await expect
      .element(page.getByRole('spinbutton', { name: /^Max (Output )?Tokens$/ }))
      .toHaveValue(null);
  },
);

it('retains no cap when changing InvokeModel to a model with a stale cap field', async () => {
  renderEditor({
    id: 'bedrock:amazon.nova-pro-v1:0',
    config: { max_completion_tokens: 512, region: 'us-east-1' },
  });
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(null);
  await page.getByLabelText('Model ID', { exact: false }).fill('openai.gpt-oss-120b-1:0');
  await expect
    .element(page.getByTestId('saved-target'))
    .toHaveTextContent(
      JSON.stringify({ id: 'bedrock:openai.gpt-oss-120b-1:0', config: { region: 'us-east-1' } }),
    );
  await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(null);
});

it('uses native input validity for nonnegative Bedrock caps and an empty cap', async () => {
  const id = 'bedrock:runtime:chat:us.openai.gpt-6-sol';
  renderEditor({ id, config: { max_completion_tokens: null } });
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  const input = document.getElementById('max-tokens') as HTMLInputElement;
  expect(input.checkValidity()).toBe(true);
  for (const value of [0, -1, 128, undefined]) {
    await page.getByLabelText('Max Tokens').fill(value === undefined ? '' : String(value));
    await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(value ?? null);
    expect(input.checkValidity()).toBe(value !== -1);
    expect(input.validity.rangeUnderflow).toBe(value === -1);
    await expect
      .element(page.getByTestId('saved-target'))
      .toHaveTextContent(JSON.stringify({ id, config: { max_completion_tokens: value } }));
  }
});

it('preserves a non-reasoning Runtime Chat max_tokens cap when switching to InvokeModel', async () => {
  renderEditor({
    id: 'bedrock:runtime:chat:mistral.mistral-large-2407-v1:0',
    config: { max_tokens: 512 },
  });
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(512);
  await page.getByLabelText('Bedrock API', { exact: false }).selectOptions('invoke');
  await expect.element(page.getByTestId('saved-target')).toHaveTextContent(
    JSON.stringify({
      id: 'bedrock:mistral.mistral-large-2407-v1:0',
      config: { max_tokens: 512 },
    }),
  );
});

it('canonicalizes an edited legacy GPT OSS cap without retaining its stale alias', async () => {
  const id = 'bedrock:openai.gpt-oss-120b-1:0';
  renderEditor({ id, config: { max_tokens: 512, region: 'us-west-2' } });
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(512);
  await page.getByLabelText('Max Tokens').fill('256');
  await expect
    .element(page.getByTestId('saved-target'))
    .toHaveTextContent(
      JSON.stringify({ id, config: { region: 'us-west-2', max_completion_tokens: 256 } }),
    );
});

it.each([
  { source: 'bedrock:', target: 'converse', prefix: 'bedrock:converse:', expected: 512 },
  { source: 'bedrock:converse:', target: 'invoke', prefix: 'bedrock:', expected: 128 },
])(
  'uses the source cap when $source and $target share the same UI field',
  async ({ source, target, prefix, expected }) => {
    const model = 'mistral.mistral-large-2407-v1:0';
    renderEditor({ id: source + model, config: { max_tokens: 512, maxTokens: 128 } });
    await page.getByLabelText('Bedrock API', { exact: false }).selectOptions(target);
    await expect
      .element(page.getByTestId('saved-target'))
      .toHaveTextContent(JSON.stringify({ id: prefix + model, config: { max_tokens: expected } }));
  },
);

it.each([512, 0])(
  'preserves the backend Converse null fallback %s across model and API edits',
  async (cap) => {
    renderEditor({
      id: 'bedrock:converse:openai.gpt-oss-120b-1:0',
      config: { maxTokens: null, max_tokens: cap, region: 'us-east-1' },
    });
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(cap);
    await page.getByLabelText('Model ID', { exact: false }).fill('openai.gpt-oss-20b-1:0');
    await expect.element(page.getByTestId('saved-target')).toHaveTextContent(
      JSON.stringify({
        id: 'bedrock:converse:openai.gpt-oss-20b-1:0',
        config: { region: 'us-east-1', max_tokens: cap },
      }),
    );
    await page.getByLabelText('Bedrock API', { exact: false }).selectOptions('runtime-chat');
    await expect.element(page.getByTestId('saved-target')).toHaveTextContent(
      JSON.stringify({
        id: 'bedrock:runtime:chat:openai.gpt-oss-20b-1:0',
        config: { region: 'us-east-1', max_completion_tokens: cap },
      }),
    );
  },
);

it('leaves two null Converse limits unset until the user enters a cap', async () => {
  const id = 'bedrock:converse:openai.gpt-oss-120b-1:0';
  renderEditor({ id, config: { maxTokens: null, max_tokens: null } });
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(null);
  await page.getByLabelText('Max Tokens').fill('64');
  await expect
    .element(page.getByTestId('saved-target'))
    .toHaveTextContent(JSON.stringify({ id, config: { max_tokens: 64 } }));
});

const mcpConfig = {
  enabled: true,
  servers: [{ name: 'local-fixture', url: 'http://127.0.0.1:1/mcp' }],
};

it.each([
  {
    mode: 'runtime-chat',
    id: 'bedrock:runtime:chat:qwen.qwen3-coder-next',
    converseId: 'bedrock:converse:qwen.qwen3-coder-next',
    capKey: 'max_completion_tokens',
  },
  {
    mode: 'chat',
    id: 'bedrock:mantle:openai.gpt-oss-120b',
    converseId: 'bedrock:converse:openai.gpt-oss-120b-1:0',
    capKey: 'max_tokens',
  },
  {
    mode: 'messages',
    id: 'bedrock:messages:us.anthropic.claude-fable-5-2',
    converseId: 'bedrock:converse:us.anthropic.claude-fable-5-2',
    capKey: 'max_tokens',
  },
])(
  'keeps MCP configured across $mode and Converse switches in the parent editor',
  async ({ mode, id, converseId, capKey }) => {
    const config = { region: 'us-west-2', mcp: mcpConfig, [capKey]: 128 };
    renderEditor({ id, config });
    const serverUrl = page.getByLabelText('URL', { exact: true });
    expect(document.getElementById('mcp-server-0-url')).not.toBeNull();
    await expect.element(serverUrl).toHaveValue(mcpConfig.servers[0].url);
    const api = page.getByLabelText('Bedrock API', { exact: false });
    await api.selectOptions('converse');
    await expect.element(api).toHaveValue('converse');
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id: converseId,
      config: { region: 'us-west-2', mcp: mcpConfig, max_tokens: 128 },
    });
    await api.selectOptions(mode);
    await expect.element(api).toHaveValue(mode);
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id,
      config,
    });
    await serverUrl.fill('http://127.0.0.1:2/mcp');
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id,
      config: {
        ...config,
        mcp: { enabled: true, servers: [{ name: 'local-fixture', url: 'http://127.0.0.1:2/mcp' }] },
      },
    });
  },
);

it.each([
  {
    mode: 'invoke',
    source: 'bedrock:runtime:chat:openai.gpt-oss-120b-1:0',
    destination: 'bedrock:openai.gpt-oss-120b-1:0',
  },
  {
    mode: 'responses',
    source: 'bedrock:mantle:openai.gpt-oss-120b',
    destination: 'bedrock:responses:openai.gpt-oss-120b',
  },
  {
    mode: 'runtime-responses',
    source: 'bedrock:runtime:chat:us.openai.gpt-5.6-sol',
    destination: 'bedrock:runtime:responses:us.openai.gpt-5.6-sol',
  },
])(
  'removes client MCP only when switching to unsupported $mode in the parent editor',
  async ({ mode, source, destination }) => {
    renderEditor({ id: source, config: { region: 'us-east-1', mcp: mcpConfig } });
    await page.getByLabelText('Bedrock API', { exact: false }).selectOptions(mode);
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id: destination,
      config: { region: 'us-east-1' },
    });
    await expect.element(page.getByRole('button', { name: /MCP Servers/ })).not.toBeInTheDocument();
  },
);

it('preserves MCP while typing a Converse model ID', async () => {
  const config = { region: 'us-west-2', mcp: mcpConfig, max_tokens: 128 };
  renderEditor({ id: 'bedrock:converse:qwen.qwen3-coder-next', config });
  const model = page.getByLabelText('Model ID', { exact: false });
  await model.fill('');
  await userEvent.type(model, 'openai.gpt-oss-120b-1:0');
  await expect
    .element(page.getByLabelText('Bedrock API', { exact: false }))
    .toHaveValue('converse');
  expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
    id: 'bedrock:converse:openai.gpt-oss-120b-1:0',
    config,
  });
});

it('configures OpenAI Responses from the Vertex form without carrying over other API settings', async () => {
  const googleAuth = {
    credentials: 'file://fixture-credentials.json',
    keyFilename: '/fixture-key.json',
    googleAuthOptions: { quotaProjectId: 'fixture-quota-project' },
    scopes: ['https://www.googleapis.com/auth/cloud-platform'],
  };
  renderEditor({
    id: 'vertex:claude-sonnet-5-5',
    config: {
      ...googleAuth,
      googleAuthOptions: { ...googleAuth.googleAuthOptions, apiKey: 'fixture-key' },
      projectId: 'preview-project',
      region: 'us-central1',
      apiKey: 'not-a-responses-credential',
      apiBaseUrl: 'https://example.com/v1',
      tools: [{ type: 'web_search' }],
      max_tokens: 48,
    },
  });
  await expect.element(page.getByLabelText('Vertex AI API')).toHaveValue('vertex');
  await expect
    .element(page.getByLabelText('Model ID', { exact: false }))
    .toHaveValue('vertex:claude-sonnet-5-5');

  await page.getByLabelText('Vertex AI API').selectOptions('responses');
  await expect.element(page.getByLabelText('Model ID', { exact: false })).toHaveValue('');
  await page.getByLabelText('Model ID', { exact: false }).fill('gpt-6-luna');
  await page.getByLabelText('Google Cloud Project ID').fill('another-preview-project');
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await expect.element(page.getByLabelText('Max Output Tokens')).toHaveValue(48);
  await expect.element(page.getByLabelText('API Key', { exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByLabelText('API Base URL')).not.toBeInTheDocument();

  const saved = page.getByTestId('saved-target');
  expect(JSON.parse((await saved.element()).textContent ?? '{}')).toEqual({
    id: 'vertex:responses',
    config: {
      model: 'gpt-6-luna',
      region: 'global',
      ...googleAuth,
      projectId: 'another-preview-project',
      max_output_tokens: 48,
      store: false,
    },
  });

  await page.getByLabelText('Vertex AI API').selectOptions('vertex');
  expect(JSON.parse((await saved.element()).textContent ?? '{}')).toEqual({
    id: 'vertex:gemini-3.8-flash',
    config: {
      region: 'global',
      ...googleAuth,
      projectId: 'another-preview-project',
      maxOutputTokens: 48,
    },
  });
});

it('validates a saved Vertex provider with a null config', async () => {
  // Eval Creator can load JSON with an explicit null config.
  renderEditor(
    { id: 'vertex:gemini-3.8-flash', config: null } as unknown as ProviderOptions,
    true,
    'eval',
  );
  await expect.element(page.getByTestId('validation-error')).toBeEmptyDOMElement();
});

it.each(['generationConfig', 'generation_config'])(
  'edits and clears a saved Vertex Gemini passthrough.%s cap',
  async (key) => {
    renderEditor(
      {
        id: 'vertex:gemini-3.8-flash',
        config: {
          max_tokens: 12,
          maxOutputTokens: 34,
          generationConfig: { max_output_tokens: 56, stopSequences: ['done'] },
          passthrough: { [key]: { max_output_tokens: 0, stopSequences: ['override'] } },
        },
      },
      true,
    );
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    const cap = page.getByRole('spinbutton', { name: /Max (Output )?Tokens/ });
    await expect.element(cap).toHaveValue(0);
    const error = page.getByTestId('validation-error');
    await expect
      .element(error)
      .toHaveTextContent('Max tokens must be greater than 0 and a whole number');

    await cap.fill('72');
    await expect.element(error).toBeEmptyDOMElement();
    const saved = page.getByTestId('saved-target');
    const { config } = JSON.parse((await saved.element()).textContent ?? '{}');
    expect(config.maxOutputTokens).toBe(34);
    expect(config.generationConfig).toEqual({ max_output_tokens: 56, stopSequences: ['done'] });
    expect(config.passthrough.generation_config).toBeUndefined();
    const { max_output_tokens, maxOutputTokens, ...other } = config.passthrough.generationConfig;
    expect([max_output_tokens, maxOutputTokens].filter((value) => value !== undefined)).toEqual([
      72,
    ]);
    expect(other).toEqual({ stopSequences: ['override'] });

    await cap.fill('');
    expect(JSON.parse((await saved.element()).textContent ?? '{}').config).toEqual({
      generationConfig: { stopSequences: ['done'] },
      passthrough: { generationConfig: { stopSequences: ['override'] } },
    });
  },
);

it('validates the migrated cap against the Vertex Responses minimum', async () => {
  renderEditor({ id: 'vertex:gemini-3.8-flash', config: { maxOutputTokens: 8 } }, true);
  const error = page.getByTestId('validation-error');
  await expect.element(error).toBeEmptyDOMElement();
  await page.getByLabelText('Vertex AI API').selectOptions('responses');
  await page.getByLabelText('Model ID', { exact: false }).fill('gpt-6-luna');
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  const cap = page.getByLabelText('Max Output Tokens');
  await expect.element(cap).toHaveValue(8);
  await expect
    .element(error)
    .toHaveTextContent('Max output tokens must be an integer of at least 16');
  await cap.fill('16');
  await expect.element(error).toBeEmptyDOMElement();
});

it('preserves a native Vertex token template when switching to Responses', async () => {
  const template = '{{ env.MAX_OUTPUT_TOKENS | default(1024) }}';
  renderEditor({ id: 'vertex:gemini-3.8-flash', config: { maxOutputTokens: template } }, true);
  const error = page.getByTestId('validation-error');
  await expect.element(error, { timeout: 1500 }).toBeEmptyDOMElement();
  await page.getByLabelText('Vertex AI API').selectOptions('responses');
  await page.getByLabelText('Model ID', { exact: false }).fill('gpt-6-luna');
  await expect
    .element(error, { timeout: 1500 })
    .toHaveTextContent('Max output tokens must be an integer of at least 16');
  const saved = page.getByTestId('saved-target');
  expect(JSON.parse((await saved.element()).textContent ?? '{}').config.max_output_tokens).toBe(
    template,
  );
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await expect.element(page.getByText(template, { exact: true }), { timeout: 1500 }).toBeVisible();
  await page.getByRole('button', { name: /clear.*(?:cap|token|template)/i }).click();
  expect(JSON.parse(saved.element().textContent!).config).not.toHaveProperty('max_output_tokens');
  await expect.element(error).toBeEmptyDOMElement();
  await page.getByLabelText('Max Output Tokens').fill('16');
  expect(JSON.parse(saved.element().textContent!).config.max_output_tokens).toBe(16);
});

it.each(['vertex:responses:gpt-6-luna', 'vertex:responses'])(
  'validates a saved fractional Vertex Responses cap for %s',
  async (id) => {
    renderEditor(
      {
        id,
        config: {
          ...(id === 'vertex:responses' && { model: 'gpt-6-luna' }),
          max_output_tokens: 16.5,
        },
      },
      true,
    );
    await expect
      .element(page.getByTestId('validation-error'))
      .toHaveTextContent('Max output tokens must be an integer of at least 16');
  },
);

it('accepts an embedding target with an unused generation cap', async () => {
  renderEditor(
    {
      id: 'vertex:embedding:gemini-embedding-2',
      config: { generationConfig: { maxOutputTokens: 0 } },
    },
    true,
  );
  await expect.element(page.getByTestId('validation-error')).toBeEmptyDOMElement();
});

it.each(['google:gemini-3.8-flash', 'google:interactions:gemini-omni-flash-preview'])(
  'edits and clears the Gemini cap after changing from Vertex to %s',
  async (id) => {
    const config = { maxOutputTokens: 64, region: 'us-central1' };
    renderEditor({ id: 'vertex:gemini-3.8-flash', config }, false, 'eval');
    await page.getByLabelText('Model ID', { exact: false }).fill(id);
    const saved = page.getByTestId('saved-target');
    expect(JSON.parse(saved.element().textContent!)).toEqual({ id, config });
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    const cap = page.getByRole('spinbutton', { name: /Max (Output )?Tokens/ });
    await expect.element(cap).toHaveValue(64);
    await cap.fill('72');
    expect(JSON.parse(saved.element().textContent!).config).toEqual({
      ...config,
      maxOutputTokens: 72,
    });
    await cap.fill('');
    expect(JSON.parse(saved.element().textContent!).config).toEqual({ region: 'us-central1' });
  },
);

it.each([false, true])(
  'transfers the winning OpenAI Chat passthrough cap (edit=%s)',
  async (edit) => {
    renderEditor({
      id: 'vertex:gemini-3.8-flash',
      config: { maxOutputTokens: 64, passthrough: { max_tokens: 32, user: 'fixture' } },
    });
    await page.getByLabelText('Model ID', { exact: false }).fill('openai:chat:gpt-4.1');
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    const cap = page.getByRole('spinbutton', { name: 'Max Tokens' });
    await expect.element(cap, { timeout: 1500 }).toHaveValue(32);
    if (edit) {
      await cap.fill('72');
    }
    const expected = edit ? 72 : 32;
    const saved = page.getByTestId('saved-target');
    expect(JSON.parse(saved.element().textContent!).config.passthrough).toEqual({
      max_tokens: expected,
      user: 'fixture',
    });
    await page.getByLabelText('Vertex AI API').selectOptions('responses');
    expect(JSON.parse(saved.element().textContent!).config.max_output_tokens).toBe(expected);
  },
);

it('transfers the active Chat cap when its OpenRouter endpoint is a provider env override', async () => {
  const env = { OPENAI_API_BASE_URL: 'https://openrouter.ai/api/v1' };
  const config = {
    maxOutputTokens: 32,
    max_tokens: 64,
    max_completion_tokens: 32,
    passthrough: { max_tokens: 64 },
  };
  renderEditor({ id: 'vertex:gemini-3.8-flash', config, env }, false, 'eval');
  await page.getByLabelText('Model ID', { exact: false }).fill('openai:chat');
  const saved = page.getByTestId('saved-target');
  const { max_tokens: _legacyCap, ...migratedConfig } = config;
  expect(JSON.parse(saved.element().textContent!)).toEqual({
    id: 'openai:chat',
    config: migratedConfig,
    env,
  });
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await expect.element(page.getByRole('spinbutton', { name: 'Max Tokens' })).toHaveValue(64);
  await page.getByLabelText('Vertex AI API').selectOptions('responses');
  const target = JSON.parse(saved.element().textContent!);
  expect(target.config.max_output_tokens).toBe(64);
  expect(target.env).toEqual(env);
});

it('transfers the active implicit Interactions cap from a retained Vertex editor', async () => {
  renderEditor(
    {
      id: 'google:gemini-omni-flash-preview',
      config: {
        max_tokens: 64,
        maxOutputTokens: 32,
        generationConfig: { maxOutputTokens: 64, max_output_tokens: 32 },
      },
    },
    false,
    'eval',
    'vertex',
  );
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await expect.element(page.getByRole('spinbutton', { name: 'Max Tokens' })).toHaveValue(64);
  await page.getByLabelText('Vertex AI API').selectOptions('responses');
  const target = JSON.parse(page.getByTestId('saved-target').element().textContent!);
  expect(target.config.max_output_tokens).toBe(64);
});

it('edits the Azure cap despite an OpenRouter provider env override', async () => {
  renderEditor(
    {
      id: 'vertex:claude-sonnet-5-5',
      env: { OPENAI_API_BASE_URL: 'https://openrouter.ai/api/v1' },
      config: { max_tokens: 64, passthrough: { max_tokens: 32 } },
    },
    false,
    'eval',
  );
  await page.getByLabelText('Model ID', { exact: false }).fill('azure:chat:gpt-6-luna');
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  const cap = page.getByLabelText('Max Tokens');
  await expect.element(cap, { timeout: 1500 }).toHaveValue(64);
  await cap.fill('72');
  const target = JSON.parse(page.getByTestId('saved-target').element().textContent!);
  expect(target.config.max_completion_tokens).toBe(72);
  expect(target.config.passthrough.max_tokens).toBe(32);
});

it('preserves the Claude cap while typing a GPT-6 Chat ID', async () => {
  renderEditor(
    {
      id: 'vertex:claude-sonnet-5-5',
      config: { max_tokens: 64, passthrough: { max_tokens: 32 } },
    },
    false,
    'eval',
  );
  const model = page.getByLabelText('Model ID', { exact: false });
  await model.fill('');
  await userEvent.type(model, 'openai:chat:gpt-6-luna');
  const target = JSON.parse(page.getByTestId('saved-target').element().textContent!);
  expect(target.config.max_completion_tokens).toBe(64);
  await page.getByLabelText('Vertex AI API').selectOptions('responses');
  expect(
    JSON.parse(page.getByTestId('saved-target').element().textContent!).config.max_output_tokens,
  ).toBe(64);
});

it.each([
  {
    layer: 'top-level',
    config: { max_output_tokens: 0 },
    repaired: { max_output_tokens: 16 },
  },
  {
    layer: 'passthrough',
    config: {
      max_output_tokens: 24,
      passthrough: { max_output_tokens: 0, metadata: { suite: 'test' } },
    },
    repaired: {
      max_output_tokens: 24,
      passthrough: { max_output_tokens: 16, metadata: { suite: 'test' } },
    },
  },
])(
  'repairs the $layer cap for a Vertex Responses ID in the Google foundation editor',
  async ({ config, repaired }) => {
    renderEditor({ id: 'google:gemini-3.8-flash', config }, true, 'eval');
    const error = page.getByTestId('validation-error');
    await expect.element(error).toBeEmptyDOMElement();
    const id = 'vertex:responses:gpt-6-luna';
    await page.getByLabelText('Model ID', { exact: false }).fill(id);
    await expect
      .element(error, { timeout: 1500 })
      .toHaveTextContent('Max output tokens must be an integer of at least 16');
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    const cap = page.getByLabelText('Max Output Tokens');
    await expect.element(cap).toHaveValue(0);
    await cap.fill('16');
    await expect.element(error).toBeEmptyDOMElement();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id,
      config: repaired,
    });
  },
);

it.each([
  { kind: 'object', value: { toString: null } },
  { kind: 'array', value: [64] },
  { kind: 'boolean', value: true },
])('reports an invalid native Vertex cap imported as a $kind', async ({ value }) => {
  renderEditor(
    { id: 'vertex:gemini-3.8-flash', config: { maxOutputTokens: value, max_tokens: 0 } },
    true,
    'eval',
  );
  await expect
    .element(page.getByTestId('validation-error'), { timeout: 1500 })
    .toHaveTextContent('Max tokens must be greater than 0 and a whole number');
});

it.each([
  ['openai:chat:gpt-4.1', 'max_tokens'],
  ['openai:chat:o3', 'max_completion_tokens'],
  ['openai:responses:gpt-6-luna', 'max_output_tokens'],
])('writes the foundation token field when the Vertex model is changed to %s', async (id, key) => {
  renderEditor({ id: 'vertex:gemini-3.8-flash', config: {} }, false, 'eval');
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  const cap = page.getByRole('spinbutton', { name: /Max (Output )?Tokens/ });
  await cap.fill('64');
  await page.getByLabelText('Model ID', { exact: false }).fill(id);
  const saved = page.getByTestId('saved-target');
  expect(JSON.parse((await saved.element()).textContent ?? '{}')).toEqual({
    id,
    config: { maxOutputTokens: 64, [key]: 64 },
  });
  await cap.fill('72');
  expect(JSON.parse((await saved.element()).textContent ?? '{}')).toEqual({
    id,
    config: { maxOutputTokens: 64, [key]: 72 },
  });
  await page.getByLabelText('Vertex AI API').selectOptions('responses');
  expect(JSON.parse((await saved.element()).textContent ?? '{}').config.max_output_tokens).toBe(72);
});

it.each([
  {
    source: 'native cap',
    config: { maxOutputTokens: 8 },
    repaired: { maxOutputTokens: 8, max_output_tokens: 16 },
  },
  {
    source: 'passthrough cap',
    config: {
      maxOutputTokens: 64,
      passthrough: { max_output_tokens: 8, metadata: { suite: 'test' } },
    },
    repaired: {
      maxOutputTokens: 64,
      max_output_tokens: 64,
      passthrough: { max_output_tokens: 16, metadata: { suite: 'test' } },
    },
  },
])(
  'repairs the $source when the Vertex editor changes to OpenAI Responses',
  async ({ config, repaired }) => {
    renderEditor({ id: 'vertex:gemini-3.8-flash', config }, true, 'eval');
    const error = page.getByTestId('validation-error');
    await expect.element(error).toBeEmptyDOMElement();
    await page.getByLabelText('Model ID', { exact: false }).fill('openai:responses:gpt-6-luna');
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    const cap = page.getByLabelText('Max Output Tokens');
    await expect.element(cap, { timeout: 1500 }).toHaveValue(8);
    await expect
      .element(error, { timeout: 1500 })
      .toHaveTextContent('Max output tokens must be an integer of at least 16');
    await cap.fill('16');
    await expect.element(error).toBeEmptyDOMElement();
    expect(
      JSON.parse((await page.getByTestId('saved-target').element()).textContent ?? '{}').config,
    ).toEqual(repaired);
  },
);

it('reopens and edits the canonical output token cap on a saved Vertex Responses provider', async () => {
  renderEditor({
    id: 'vertex:responses:gpt-6-luna',
    config: { max_output_tokens: 48, projectId: 'preview-project' },
  });
  await expect.element(page.getByLabelText('Vertex AI API')).toHaveValue('responses');
  await expect.element(page.getByLabelText('Model ID', { exact: false })).toHaveValue('gpt-6-luna');
  await expect
    .element(page.getByLabelText('Google Cloud Project ID'))
    .toHaveValue('preview-project');
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  const cap = page.getByLabelText('Max Output Tokens');
  await expect.element(cap).toHaveValue(48);
  await cap.fill('64');
  const saved = page.getByTestId('saved-target');
  expect(JSON.parse((await saved.element()).textContent ?? '{}')).toEqual({
    id: 'vertex:responses:gpt-6-luna',
    config: { max_output_tokens: 64, projectId: 'preview-project' },
  });
});

it('flags a different provider route and accepts a full Vertex Responses provider ID', async () => {
  renderEditor(
    { id: 'vertex:responses:gpt-6-luna', config: { projectId: 'preview-project' } },
    true,
  );
  const error = page.getByTestId('validation-error');
  const model = page.getByLabelText('Model ID', { exact: false });

  await model.fill('vertex:gemini-3.8-flash');
  await expect.element(model).toHaveAttribute('aria-invalid', 'true');
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent('Enter a bare OpenAI model ID or a vertex:responses:<model> provider ID.');
  expect((await error.element()).textContent).toContain('Enter a bare OpenAI model ID');

  await model.fill('vertex:responses:gpt-6.2-sol');
  await expect.element(model).toHaveValue('gpt-6.2-sol');
  await expect.element(model).toHaveAttribute('aria-invalid', 'false');
  expect(
    JSON.parse((await page.getByTestId('saved-target').element()).textContent ?? '{}'),
  ).toEqual({
    id: 'vertex:responses:gpt-6.2-sol',
    config: { projectId: 'preview-project' },
  });
});

it('routes a full Responses ID pasted into the standard Vertex editor', async () => {
  renderEditor({
    id: 'vertex:gemini-3.8-flash',
    config: {
      projectId: 'preview-project',
      keyFilename: '/fixture-key.json',
      apiBaseUrl: 'https://example.com/v1',
      max_tokens: 48,
    },
  });
  const model = page.getByLabelText('Model ID', { exact: false });
  await model.fill('vertex:claude-sonnet-5-5');
  const saved = page.getByTestId('saved-target');
  expect(JSON.parse((await saved.element()).textContent ?? '{}')).toEqual({
    id: 'vertex:claude-sonnet-5-5',
    config: {
      projectId: 'preview-project',
      keyFilename: '/fixture-key.json',
      apiBaseUrl: 'https://example.com/v1',
      max_tokens: 48,
    },
  });

  await model.fill('vertex:responses:gpt-6-luna');
  await expect.element(page.getByLabelText('Vertex AI API')).toHaveValue('responses');
  await expect.element(model).toHaveValue('gpt-6-luna');
  expect(JSON.parse((await saved.element()).textContent ?? '{}')).toEqual({
    id: 'vertex:responses:gpt-6-luna',
    config: {
      region: 'global',
      projectId: 'preview-project',
      keyFilename: '/fixture-key.json',
      max_output_tokens: 48,
      store: false,
    },
  });
});

it.each([
  { name: 'default model', id: 'openai:chat', config: {}, expected: 32 },
  { name: 'empty model suffix', id: 'openai:chat:', config: {}, expected: 32 },
  { name: 'configured model', id: 'openai:chat', config: { model: 'gpt-4.1' }, expected: 64 },
  { name: 'blank configured model', id: 'openai:chat', config: { model: '   ' }, expected: 32 },
  { name: 'non-string configured model', id: 'openai:chat', config: { model: {} }, expected: 32 },
  {
    name: 'explicit model before configured model',
    id: 'openai:chat:gpt-4.1',
    config: { model: 'gpt-6-sol' },
    expected: 64,
  },
  {
    name: 'passthrough model before configured model',
    id: 'openai:chat',
    config: { model: 'gpt-4.1', passthrough: { model: 'gpt-6-sol' } },
    expected: 32,
  },
  {
    name: 'non-string passthrough model',
    id: 'openai:chat',
    config: { passthrough: { model: {} } },
    expected: 32,
  },
])(
  'transfers the effective Chat cap with $name in the retained Vertex editor',
  async ({ id, config, expected }) => {
    renderEditor(
      {
        id: 'vertex:gemini-3.8-flash',
        config: {
          maxOutputTokens: 64,
          max_tokens: 32,
          ...config,
          passthrough: { max_completion_tokens: 32, ...config.passthrough },
        },
      },
      false,
      'eval',
    );
    await page.getByLabelText('Model ID', { exact: false }).fill(id);
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    await expect
      .element(page.getByRole('spinbutton', { name: 'Max Tokens' }), { timeout: 1500 })
      .toHaveValue(expected);
    await page.getByLabelText('Vertex AI API').selectOptions('responses');
    await page.getByLabelText('Model ID', { exact: false }).fill('gpt-6-luna');
    expect(
      JSON.parse(page.getByTestId('saved-target').element().textContent!).config.max_output_tokens,
    ).toBe(expected);
  },
);

it.each([
  { id: 'google:gemini-3.8-flash', config: {} },
  { id: 'openai:chat:o3', config: {} },
  { id: 'openai:chat:gpt-4.1', config: { passthrough: { max_tokens: 32 } } },
])(
  'validates the effective external cap for $id in the retained Vertex editor',
  async ({ id, config }) => {
    renderEditor(
      { id: 'vertex:gemini-3.8-flash', config: { maxOutputTokens: 64, ...config } },
      true,
      'eval',
    );
    await page.getByLabelText('Model ID', { exact: false }).fill(id);
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    const cap = page.getByRole('spinbutton', { name: 'Max Tokens' });
    await cap.fill('-1');
    await expect.element(cap).toHaveValue(-1);
    await expect
      .element(page.getByTestId('validation-error'), { timeout: 1500 })
      .toHaveTextContent('Max tokens must be greater than 0 and a whole number');
    await cap.fill('72');
    await expect.element(page.getByTestId('validation-error')).toBeEmptyDOMElement();
  },
);

it.each([
  { id: 'google:gemini-3.8-flash', config: {} },
  { id: 'openai:chat:o3', config: {} },
  { id: 'openai:chat:gpt-4.1', config: { passthrough: { max_tokens: 32 } } },
])(
  'ignores an obsolete external cap for $id in the retained Vertex editor',
  async ({ id, config }) => {
    renderEditor(
      { id: 'vertex:gemini-3.8-flash', config: { maxOutputTokens: 64, max_tokens: 0, ...config } },
      true,
      'eval',
    );
    await page.getByLabelText('Model ID', { exact: false }).fill(id);
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    const cap = page.getByRole('spinbutton', { name: 'Max Tokens' });
    await cap.fill('72');
    await expect.element(cap).toHaveValue(72);
    await expect
      .element(page.getByTestId('validation-error'), { timeout: 1500 })
      .toBeEmptyDOMElement();
  },
);

it.each([
  { name: 'canonical cap', config: {}, input: 'paste', clear: false },
  { name: 'stale legacy cap', config: { max_tokens: 32 }, input: 'paste', clear: false },
  { name: 'stale legacy cap', config: { max_tokens: 32 }, input: 'type', clear: false },
  ...['paste', 'type'].flatMap((input) =>
    [false, true].map((clear) => ({
      name: 'passthrough cap',
      config: {
        max_tokens: 32,
        max_output_tokens: 24,
        passthrough: { max_output_tokens: 40, metadata: { suite: 'retained-foundation' } },
      },
      input,
      clear,
    })),
  ),
])(
  'preserves the $name when leaving Vertex Responses in the foundation editor ($input, clear=$clear)',
  async ({ config, input, clear }) => {
    renderEditor({ id: 'google:gemini-3.8-flash', config }, true, 'eval');
    const model = page.getByLabelText('Model ID', { exact: false });
    await model.fill('vertex:responses:gpt-6-luna');
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    const cap = page.getByLabelText('Max Output Tokens');
    if ('passthrough' in config) {
      await expect.element(cap).toHaveValue(40);
    }
    await cap.fill('64');
    await expect.element(cap).toHaveValue(64);
    if (clear) {
      await cap.fill('');
      await expect.element(cap).toHaveValue(null);
    }

    const destination = 'openai:responses:gpt-6-luna';
    if (input === 'type') {
      await model.fill('');
      await userEvent.type(model, destination);
    } else {
      await model.fill(destination);
    }
    await expect.element(model).toHaveValue(destination);
    const saved = JSON.parse(page.getByTestId('saved-target').element().textContent!);
    expect(saved.id).toBe(destination);
    expect(saved.config).not.toHaveProperty('max_tokens');
    if (clear) {
      expect(saved.config).not.toHaveProperty('max_output_tokens');
      expect(saved.config.passthrough).not.toHaveProperty('max_output_tokens');
      await expect.element(page.getByLabelText('Max Output Tokens')).toHaveValue(null);
    } else if ('passthrough' in config) {
      expect(saved.config.passthrough.max_output_tokens).toBe(64);
    } else {
      expect(saved.config.max_output_tokens).toBe(64);
      await expect.element(page.getByLabelText('Max Output Tokens')).toHaveValue(64);
    }
    if ('passthrough' in config) {
      expect(saved.config.passthrough.metadata).toEqual({ suite: 'retained-foundation' });
    }
    await expect.element(page.getByTestId('validation-error')).toBeEmptyDOMElement();
  },
);

it.each(['vertex', 'google'])(
  'preserves the caret during an external model edit in the %s editor',
  async (family) => {
    renderEditor({ id: `${family}:gemini-3.8-flash`, config: { max_tokens: 64 } }, false, 'eval');
    const model = page.getByLabelText('Model ID', { exact: false });
    await model.fill('openai:chat:gpt-5-mini');
    await model.click();
    await userEvent.keyboard('{End}' + '{ArrowLeft}'.repeat('-mini'.length));
    await userEvent.keyboard('.6');
    const expected = 'openai:chat:gpt-5.6-mini';
    await expect.element(model, { timeout: 1500 }).toHaveValue(expected);
    const input = model.element() as HTMLInputElement;
    expect(input.selectionStart).toBe(expected.indexOf('-mini'));
    expect(input.selectionEnd).toBe(expected.indexOf('-mini'));
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!).id).toBe(expected);
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(64);
  },
);

it.each([false, true])(
  'uses the configured bare Chat model in a retained Vertex editor (remounted=%s)',
  async (remounted) => {
    renderEditor(
      {
        id: remounted ? 'openai:chat:gpt-6-luna' : 'vertex:claude-sonnet-5-5',
        config: {
          model: 'gpt-4.1',
          max_tokens: 64,
          ...(remounted ? { max_completion_tokens: 64 } : {}),
        },
      },
      false,
      'eval',
      'vertex',
    );
    const model = page.getByLabelText('Model ID', { exact: false });
    if (!remounted) {
      await model.fill('openai:chat:gpt-6-luna');
    }
    await model.fill('openai:chat');
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    await page.getByLabelText('Max Tokens').fill('80');
    const saved = JSON.parse(page.getByTestId('saved-target').element().textContent!);
    expect(saved.id).toBe('openai:chat');
    expect(saved.config.max_tokens).toBe(80);
  },
);

it('uses the default bare Chat model after shortening an external ID in the Vertex editor', async () => {
  renderEditor({ id: 'vertex:gemini-3.8-flash', config: { maxOutputTokens: 64 } }, false, 'eval');
  const model = page.getByLabelText('Model ID', { exact: false });
  await model.fill('openai:chat:gpt-6-luna');
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  const cap = page.getByLabelText('Max Tokens');
  await cap.fill('32');
  await model.fill('openai:chat:gpt-4.1');
  await cap.fill('64');
  await model.fill('openai:chat');
  await cap.fill('72');
  expect(
    JSON.parse(page.getByTestId('saved-target').element().textContent!).config
      .max_completion_tokens,
  ).toBe(72);
});

it('retains the source cap while typing an unrecognized external prefix in the Vertex editor', async () => {
  renderEditor({ id: 'vertex:gemini-3.8-flash', config: { maxOutputTokens: 64 } }, false, 'eval');
  const model = page.getByLabelText('Model ID', { exact: false });
  await model.fill('openai:chat:gpt-6-luna');
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  const cap = page.getByLabelText('Max Tokens');
  await cap.fill('32');
  await model.fill('openai:cha');
  await expect.element(cap).toHaveValue(32);
  await cap.fill('72');
  await model.fill('openai:chat');
  expect(
    JSON.parse(page.getByTestId('saved-target').element().textContent!).config
      .max_completion_tokens,
  ).toBe(72);
});

it('transfers the displayed external reasoning cap after the Vertex editor remounts', async () => {
  renderEditor(
    { id: 'openai:chat:o3', config: { max_tokens: 16, max_completion_tokens: 48 } },
    false,
    'eval',
    'vertex',
  );
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(48);
  await page.getByLabelText('Model ID', { exact: false }).fill('openai:responses:gpt-6-luna');
  expect(
    JSON.parse(page.getByTestId('saved-target').element().textContent!).config.max_output_tokens,
  ).toBe(48);
});

it('preserves the Responses cap when typing Chat after the Vertex editor remounts', async () => {
  renderEditor(
    {
      id: 'vertex:claude-sonnet-5-5',
      config: { max_tokens: 64, max_completion_tokens: 32 },
    },
    false,
    'redteam',
  );
  await page.getByLabelText('Model ID', { exact: false }).fill('openai:responses:gpt-6-luna');
  const retained = JSON.parse(page.getByTestId('saved-target').element().textContent!);
  expect(retained.config.max_output_tokens).toBe(64);
  flushSync(() => root?.unmount());
  container?.remove();
  renderEditor(retained, false, 'redteam', 'vertex');
  const model = page.getByLabelText('Model ID', { exact: false });
  await model.fill('');
  await userEvent.type(model, 'openai:chat:gpt-6-luna');
  const saved = JSON.parse(page.getByTestId('saved-target').element().textContent!);
  expect(saved.config.max_completion_tokens).toBe(64);
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(64);
});

it('edits the Azure Astra completion cap instead of an ignored raw cap', async () => {
  renderEditor(
    { id: 'vertex:claude-sonnet-5-5', config: { passthrough: { max_tokens: 32 } } },
    false,
    'eval',
  );
  await page.getByLabelText('Model ID', { exact: false }).fill('azure:chat:gpt-6-astra');
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await page.getByLabelText('Max Tokens').fill('72');
  const saved = JSON.parse(page.getByTestId('saved-target').element().textContent!);
  expect(saved.config.max_completion_tokens).toBe(72);
  expect(saved.config.passthrough.max_tokens).toBe(32);
});

it.each([
  { family: 'azure', clear: false },
  { family: 'azureopenai', clear: true },
])(
  'reopens the edited $family GPT-5 cap without a stale completion alias (clear=$clear)',
  async ({ family, clear }) => {
    renderEditor({ id: 'vertex:claude-sonnet-5-5', config: { max_tokens: 64 } }, false, 'eval');
    const model = page.getByLabelText('Model ID', { exact: false });
    await model.fill(`${family}:chat:gpt-6-luna`);
    await model.fill(`${family}:chat:gpt-5`);
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    await page.getByLabelText('Max Tokens').fill(clear ? '' : '80');
    const saved = JSON.parse(page.getByTestId('saved-target').element().textContent!);
    expect(saved.config).toEqual(clear ? {} : { max_tokens: 80 });
    flushSync(() => root?.unmount());
    container?.remove();
    renderEditor(saved, false, 'eval');
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    const reopened = page.getByLabelText('Max Tokens');
    await expect.element(reopened).toHaveValue(clear ? null : 80);
    await reopened.fill('90');
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!).config).toEqual({
      max_tokens: 90,
    });
  },
);

it('clears an imported dormant completion cap after editing and remounting ordinary Chat', async () => {
  renderEditor(
    { id: 'vertex:claude-sonnet-5-5', config: { max_completion_tokens: 32 } },
    false,
    'redteam',
  );
  await page.getByLabelText('Model ID', { exact: false }).fill('openai:chat:gpt-4.1');
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await page.getByLabelText('Max Tokens').fill('64');
  const retained = JSON.parse(page.getByTestId('saved-target').element().textContent!);
  flushSync(() => root?.unmount());
  container?.remove();
  renderEditor(retained, false, 'redteam', 'vertex');
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await page.getByLabelText('Max Tokens').fill('');
  await page.getByLabelText('Model ID', { exact: false }).fill('openai:chat:gpt-6-luna');
  expect(JSON.parse(page.getByTestId('saved-target').element().textContent!).config).toEqual({});
  await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(null);
});

it('clears an imported dormant Responses cap after editing and remounting GPT-6 Chat', async () => {
  renderEditor(
    { id: 'vertex:claude-sonnet-5-5', config: { max_output_tokens: 32 } },
    false,
    'redteam',
  );
  await page.getByLabelText('Model ID', { exact: false }).fill('openai:chat:gpt-6-luna');
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await page.getByLabelText('Max Tokens').fill('64');
  const retained = JSON.parse(page.getByTestId('saved-target').element().textContent!);
  flushSync(() => root?.unmount());
  container?.remove();
  renderEditor(retained, false, 'redteam', 'vertex');
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await page.getByLabelText('Max Tokens').fill('');
  await page.getByLabelText('Model ID', { exact: false }).fill('openai:responses:gpt-6-luna');
  expect(JSON.parse(page.getByTestId('saved-target').element().textContent!).config).toEqual({});
  await expect.element(page.getByLabelText('Max Output Tokens')).toHaveValue(null);
});

it.each(['openai', 'azure'])(
  'saves and reopens an edited native %s raw fallback in the actual provider dialog',
  async (family) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{
            id: 'vertex:claude-sonnet-5-5',
            label: 'Raw fallback',
            config: { passthrough: { max_tokens: 32, seed: 7 } },
          }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Raw fallback' }).click();
    await page.getByLabelText('Model ID', { exact: false }).fill(`${family}:chat:gpt-6-luna`);
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(32);
    await page.getByLabelText('Max Tokens').fill('72');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    const saved = page.getByTestId('saved-target');
    expect(JSON.parse(saved.element().textContent!).config).toEqual({
      max_completion_tokens: 72,
      passthrough: { max_tokens: 32, seed: 7 },
    });
    await page.getByRole('button', { name: 'Edit Raw fallback' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(72);
    await page.getByLabelText('Max Tokens').fill('90');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(saved.element().textContent!).config).toEqual({
      max_completion_tokens: 90,
      passthrough: { max_tokens: 32, seed: 7 },
    });
    await page.getByRole('button', { name: 'Edit Raw fallback' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    await page.getByLabelText('Max Tokens').fill('');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(saved.element().textContent!).config).toEqual({
      passthrough: { max_tokens: 32, seed: 7 },
    });
  },
);

it.each([
  { name: 'bare Chat', id: 'openai:chat', config: {} },
  { name: 'configured Chat', id: 'openai:chat', config: { model: 'gpt-5' } },
  { name: 'explicit GPT-5', id: 'openai:chat:gpt-5', config: {} },
  { name: 'compatible o1', id: 'openai:chat:o1', config: {} },
])(
  'saves, reopens, edits and clears the normal cap for $name in the actual dialog',
  async ({ id, config }) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const env = { OPENAI_API_BASE_URL: 'https://compat.example/v1' };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{
            id: 'vertex:claude-sonnet-5-5',
            label: 'Chat cap',
            env,
            config: { ...config, max_tokens: 64 },
          }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Chat cap' }).click();
    const model = page.getByLabelText('Model ID', { exact: false });
    await model.fill('openai:chat:gpt-6-luna');
    await model.fill(id);
    await page.getByRole('button', { name: 'Save Changes' }).click();
    const saved = page.getByTestId('saved-target');
    expect(JSON.parse(saved.element().textContent!)).toEqual({
      id,
      label: 'Chat cap',
      env,
      config: { ...config, max_completion_tokens: 64 },
    });
    await page.getByRole('button', { name: 'Edit Chat cap' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    const cap = page.getByLabelText('Max Tokens');
    expect((cap.element() as HTMLInputElement).value).toBe('64');
    await cap.fill('80');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(saved.element().textContent!).config).toEqual({
      ...config,
      max_completion_tokens: 80,
    });
    await page.getByRole('button', { name: 'Edit Chat cap' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('80');
    await page.getByLabelText('Max Tokens').fill('');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(saved.element().textContent!).config).toEqual(config);
  },
);

it.each([
  { external: 'openai:chat:gpt-6-luna', destination: 'google:gemini-3.8-flash' },
  { external: 'openai:chat:gpt-6-luna', destination: 'vertex:gemini-3.8-flash' },
  { external: 'azure:chat:gpt-5', destination: 'google:gemini-3.8-flash' },
])(
  'does not revive a cleared native top-level cap after remounting $external and returning to $destination',
  async ({ external, destination }) => {
    const siblings = {
      temperature: 0.2,
      generationConfig: { temperature: 0.4 },
      passthrough: { seed: 7 },
    };
    renderEditor(
      { id: 'vertex:gemini-3.8-flash', config: { ...siblings, maxOutputTokens: 64 } },
      false,
      'redteam',
    );
    await page.getByLabelText('Model ID', { exact: false }).fill(external);
    const retained = JSON.parse(page.getByTestId('saved-target').element().textContent!);
    flushSync(() => root?.unmount());
    container?.remove();
    renderEditor(retained, false, 'redteam', 'vertex');
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    await page.getByLabelText('Max Tokens').fill('');
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!).config).toEqual(
      siblings,
    );
    await page.getByLabelText('Model ID', { exact: false }).fill(destination);
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!).config).toEqual(
      siblings,
    );
  },
);

it.each([
  'bedrock:responses:openai.gpt-6-luna',
  'bedrock:openai.gpt-6-luna',
  'bedrock:completion:openai.gpt-6-luna',
  'bedrock:converse:openai.gpt-6-luna',
])('saves and reopens the existing output cap for unclassified destination %s', async (id) => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const config = { max_tokens: 64, max_output_tokens: 128, region: 'us-east-1', temperature: 0.25 };
  flushSync(() =>
    root?.render(
      <SavedProviderEditor
        initial={{ id: 'vertex:claude-sonnet-5-5', label: 'Existing cap', config }}
      />,
    ),
  );
  await page.getByRole('button', { name: 'Edit Existing cap' }).click();
  await page.getByLabelText('Model ID', { exact: false }).fill(id);
  await page.getByRole('button', { name: 'Save Changes' }).click();
  expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
    id,
    label: 'Existing cap',
    config,
  });
  await page.getByRole('button', { name: 'Edit Existing cap' }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  expect((page.getByLabelText('Max Output Tokens').element() as HTMLInputElement).value).toBe(
    '128',
  );
});

it.each([
  { source: 'undefined', method: 'paste' },
  { source: 'null', method: 'paste' },
  { source: 'undefined', method: 'type' },
])(
  'preserves a dormant native cap when the $source source returns by $method',
  async ({ source, method }) => {
    const config = {
      generationConfig: { maxOutputTokens: 64, topP: 0.8 },
      temperature: 0.2,
      ...(source === 'null' ? { max_tokens: null, max_output_tokens: null } : {}),
    };
    renderEditor({ id: 'vertex:claude-sonnet-5-5', config }, false, 'redteam');
    const model = page.getByLabelText('Model ID', { exact: false });
    await model.fill('openai:responses:gpt-6-luna');
    if (method === 'type') {
      await model.fill('');
      await userEvent.type(model, 'vertex:gemini-3.8-flash');
    } else {
      await model.fill('vertex:gemini-3.8-flash');
    }
    await userEvent.tab();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!).config).toEqual(
      config,
    );
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
  },
);

it.each([
  { imported: false, explicit: false, method: 'paste' },
  { imported: false, explicit: false, method: 'type' },
  { imported: false, explicit: true, method: 'paste' },
  { imported: false, explicit: true, method: 'type' },
  { imported: true, explicit: false, method: 'paste' },
  { imported: true, explicit: false, method: 'type' },
])(
  'saves and returns without losing an OpenAI cap (imported=$imported, explicit=$explicit, $method)',
  async ({ imported, explicit, method }) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const known = 'openai:chat:gpt-5';
    const unknown = 'openai:openai/gpt-5';
    const config = { max_completion_tokens: 64, temperature: 0.25, seed: 7 };
    const env = { OPENAI_API_BASE_URL: 'https://compat.example/v1' };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{ id: imported ? unknown : known, label: 'Namespace cap', env, config }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Namespace cap' }).click();
    const model = page.getByLabelText('Model ID', { exact: false });
    const destination = imported ? known : explicit ? 'openai:chat:openai/gpt-5' : unknown;
    if (method === 'type') {
      await model.fill('');
      await userEvent.type(model, destination);
    } else {
      await model.fill(destination);
    }
    await page.getByRole('button', { name: 'Save Changes' }).click();
    const saved = page.getByTestId('saved-target');
    expect(JSON.parse(saved.element().textContent!)).toEqual({
      id: destination,
      label: 'Namespace cap',
      env,
      config: imported || explicit ? config : { ...config, max_tokens: 64 },
    });
    await page.getByRole('button', { name: 'Edit Namespace cap' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
    if (!imported && !explicit) {
      await page.getByLabelText('Model ID', { exact: false }).fill(known);
      await page.getByRole('button', { name: 'Save Changes' }).click();
      expect(JSON.parse(saved.element().textContent!)).toEqual({
        id: known,
        label: 'Namespace cap',
        env,
        config,
      });
    }
  },
);

it.each([
  { name: 'negative bare Chat', id: 'openai:chat', value: -1, reject: true },
  { name: 'zero bare Chat', id: 'openai:chat', value: 0, reject: true },
  { name: 'negative GPT-5', id: 'openai:chat:gpt-5', value: -1, reject: true },
  { name: 'negative GPT-6', id: 'openai:chat:gpt-6-luna', value: -1, reject: true },
  {
    name: 'invalid normal with valid raw override',
    id: 'openai:chat:gpt-5',
    value: -1,
    raw: 64,
    reject: true,
  },
  {
    name: 'valid normal with invalid raw override',
    id: 'openai:chat:gpt-5',
    value: 64,
    raw: -1,
    reject: false,
  },
])(
  'validates the visible normal completion cap on Save: $name',
  async ({ id, value, raw, reject }) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const config = {
      max_completion_tokens: 64,
      ...(raw === undefined ? {} : { passthrough: { max_completion_tokens: raw } }),
    };
    flushSync(() =>
      root?.render(<SavedProviderEditor initial={{ id, label: 'Validate cap', config }} />),
    );
    await page.getByRole('button', { name: 'Edit Validate cap' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    await page.getByLabelText('Max Tokens').fill(String(value));
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!).config).toEqual(
      reject ? config : { ...config, max_completion_tokens: value },
    );
    if (reject) {
      await expect.element(page.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
      expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe(
        String(value),
      );
    } else {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    }
  },
);

it.each([null, '{{ token_budget }}', 1.5, Infinity, NaN])(
  'preserves the existing allowed normal completion value %s on Save',
  async (value) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const config = { max_completion_tokens: value };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{ id: 'openai:chat:gpt-5', label: 'Optional cap', config }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Optional cap' }).click();
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!).config).toEqual(
      JSON.parse(JSON.stringify(config)),
    );
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  },
);

it.each([
  'openai:chat:gpt-6-luna',
  'azure:chat:gpt-6-luna',
  'anthropic:messages:claude-sonnet-5-5',
])('clears a naturally produced native cap after saving and reopening as %s', async (external) => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const siblings = {
    temperature: 0.25,
    generationConfig: { temperature: 0.4 },
    passthrough: { seed: 7 },
  };
  flushSync(() =>
    root?.render(
      <SavedProviderEditor
        initial={{
          id: 'vertex:gemini-3.8-flash',
          label: 'Reopened native cap',
          config: siblings,
        }}
      />,
    ),
  );
  await page.getByRole('button', { name: 'Edit Reopened native cap' }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await page.getByLabelText('Max Tokens').fill('80');
  await page.getByLabelText('Model ID', { exact: false }).fill(external);
  await page.getByRole('button', { name: 'Save Changes' }).click();
  const saved = page.getByTestId('saved-target');
  expect(JSON.parse(saved.element().textContent!).config).toEqual({
    ...siblings,
    maxOutputTokens: 80,
    [external.startsWith('anthropic:') ? 'max_tokens' : 'max_completion_tokens']: 80,
  });
  await page.getByRole('button', { name: 'Edit Reopened native cap' }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('80');
  await page.getByLabelText('Max Tokens').fill('');
  await page.getByRole('button', { name: 'Save Changes' }).click();
  expect(JSON.parse(saved.element().textContent!).config).toEqual(siblings);
  await page.getByRole('button', { name: 'Edit Reopened native cap' }).click();
  await page.getByLabelText('Model ID', { exact: false }).fill('vertex:gemini-3.8-flash');
  await page.getByRole('button', { name: 'Save Changes' }).click();
  expect(JSON.parse(saved.element().textContent!).config).toEqual(siblings);
  await page.getByRole('button', { name: 'Edit Reopened native cap' }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('');
});

it.each(['openai:openai/gpt-5', 'openai:chat:openai/gpt-5'])(
  'clears a naturally entered cap after saving the namespaced ID %s',
  async (destination) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const config = { temperature: 0.25, seed: 7 };
    const env = { OPENAI_API_BASE_URL: 'https://compat.example/v1' };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{
            id: 'openai:chat:gpt-5',
            label: 'Clear namespace cap',
            config,
            env,
          }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Clear namespace cap' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    await page.getByLabelText('Max Tokens').fill('80');
    await page.getByLabelText('Model ID', { exact: false }).fill(destination);
    await page.getByRole('button', { name: 'Save Changes' }).click();
    const saved = page.getByTestId('saved-target');
    expect(JSON.parse(saved.element().textContent!).config).toEqual({
      ...config,
      max_completion_tokens: 80,
      ...(destination === 'openai:openai/gpt-5' ? { max_tokens: 80 } : {}),
    });
    await page.getByRole('button', { name: 'Edit Clear namespace cap' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    await page.getByLabelText('Max Tokens').fill('');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(saved.element().textContent!)).toEqual({
      id: destination,
      label: 'Clear namespace cap',
      config,
      env,
    });
    await page.getByRole('button', { name: 'Edit Clear namespace cap' }).click();
    await page.getByLabelText('Model ID', { exact: false }).fill('openai:chat:gpt-5');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(saved.element().textContent!).config).toEqual(config);
    await page.getByRole('button', { name: 'Edit Clear namespace cap' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('');
  },
);

it.each([
  { method: 'paste', openRouter: false },
  { method: 'type', openRouter: false },
  { method: 'paste', openRouter: true },
  { method: 'type', openRouter: true },
])(
  'saves explicit null after replacing a model ID ($method, OpenRouter=$openRouter)',
  async ({ method, openRouter }) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const env = openRouter ? { OPENAI_API_BASE_URL: 'https://openrouter.ai/api/v1' } : {};
    const config = { max_completion_tokens: null, max_tokens: 32, temperature: 0.25, seed: 7 };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{
            id: 'openai:chat:gpt-6-luna',
            label: 'Explicit null cap',
            config,
            env,
          }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Explicit null cap' }).click();
    const model = page.getByLabelText('Model ID', { exact: false });
    if (method === 'type') {
      await model.fill('');
      await userEvent.type(model, 'openai:chat:gpt-6-sol');
    } else {
      await model.fill('openai:chat:gpt-6-sol');
    }
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id: 'openai:chat:gpt-6-sol',
      label: 'Explicit null cap',
      env,
      config: { max_completion_tokens: null, temperature: 0.25, seed: 7 },
    });
    await page.getByRole('button', { name: 'Edit Explicit null cap' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('');
  },
);

it('keeps Bedrock alternate API settings when its normal output cap is cleared', async () => {
  const siblings = {
    maxOutputTokens: 80,
    max_completion_tokens: 32,
    max_tokens: 16,
    passthrough: { max_output_tokens: 24, seed: 7 },
  };
  renderEditor({
    id: 'bedrock:responses:openai.gpt-6-luna',
    config: { ...siblings, max_output_tokens: 64, max_tokens: 16 },
  });
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await page.getByLabelText('Max Output Tokens').fill('');
  expect(JSON.parse(page.getByTestId('saved-target').element().textContent!).config).toEqual(
    siblings,
  );
});

it.each([
  { layer: 'nested', method: 'paste' },
  { layer: 'nested', method: 'type' },
  { layer: 'top', method: 'paste' },
  { layer: 'top', method: 'type' },
])(
  'saves an edited $layer native cap through Claude and Responses by $method',
  async ({ layer, method }) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const initialConfig = {
      projectId: 'fixture-project',
      region: 'global',
      temperature: 0.25,
      ...(layer === 'nested'
        ? { generationConfig: { maxOutputTokens: 32, topP: 0.8 } }
        : { maxOutputTokens: 32 }),
    };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{
            id: 'vertex:gemini-3.8-flash',
            label: 'Native family cap',
            config: initialConfig,
          }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Native family cap' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    await page.getByLabelText('Max Tokens').fill('64');
    const model = page.getByLabelText('Model ID', { exact: false });
    if (method === 'paste') {
      await model.fill('vertex:claude-sonnet-4-5-latest');
    } else {
      await model.fill('');
      await userEvent.type(model, 'vertex:claude-sonnet-4-5-latest');
    }
    await page.getByRole('button', { name: 'Save Changes' }).click();
    const saved = page.getByTestId('saved-target');
    expect(JSON.parse(saved.element().textContent!).config).toEqual({
      projectId: 'fixture-project',
      region: 'global',
      temperature: 0.25,
      ...(layer === 'nested'
        ? {
            generationConfig: { maxOutputTokens: 64, topP: 0.8 },
            max_tokens: 64,
          }
        : { maxOutputTokens: 64 }),
    });
    await page.getByRole('button', { name: 'Edit Native family cap' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
    await page.getByLabelText('Vertex AI API').selectOptions('responses');
    await page.getByLabelText('Model ID', { exact: false }).fill('gpt-6-luna');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(saved.element().textContent!)).toEqual({
      id: 'vertex:responses',
      label: 'Native family cap',
      config: {
        region: 'global',
        projectId: 'fixture-project',
        max_output_tokens: 64,
        store: false,
        model: 'gpt-6-luna',
      },
    });
    await page.getByRole('button', { name: 'Edit Native family cap' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Output Tokens').element() as HTMLInputElement).value).toBe(
      '64',
    );
  },
);

it.each([
  { destination: 'meta/llama-4-maverick-17b-128e-instruct-maas', method: 'paste' },
  { destination: 'meta/llama-4-maverick-17b-128e-instruct-maas', method: 'type' },
  { destination: 'chat-bison', method: 'paste' },
  { destination: 'chat-bison', method: 'type' },
])(
  'saves a supported native destination cap for $destination by $method',
  async ({ destination, method }) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const config = {
      projectId: 'fixture-project',
      region: 'us-east5',
      temperature: 0.25,
      ...(destination === 'chat-bison'
        ? { generationConfig: { maxOutputTokens: 64, topP: 0.8 } }
        : { passthrough: { generationConfig: { maxOutputTokens: 64, topP: 0.8 }, seed: 7 } }),
    };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{ id: 'vertex:gemini-3.8-flash', label: 'Native destination cap', config }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Native destination cap' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
    const model = page.getByLabelText('Model ID', { exact: false });
    if (method === 'paste') {
      await model.fill(`vertex:${destination}`);
    } else {
      await model.fill('');
      await userEvent.type(model, `vertex:${destination}`);
    }
    await page.getByRole('button', { name: 'Save Changes' }).click();
    const saved = page.getByTestId('saved-target');
    expect(JSON.parse(saved.element().textContent!)).toEqual({
      id: `vertex:${destination}`,
      label: 'Native destination cap',
      config: { ...config, maxOutputTokens: 64 },
    });
    await page.getByRole('button', { name: 'Edit Native destination cap' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
    await page.getByLabelText('Vertex AI API').selectOptions('responses');
    await page.getByLabelText('Model ID', { exact: false }).fill('gpt-6-luna');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(saved.element().textContent!)).toEqual({
      id: 'vertex:responses',
      label: 'Native destination cap',
      config: {
        region: 'global',
        projectId: 'fixture-project',
        max_output_tokens: 64,
        store: false,
        model: 'gpt-6-luna',
      },
    });
  },
);

it.each([
  'google:gemini-3.8-flash',
  'google:interactions:gemini-4-hydrogen',
  'google:live:gemini-3.8-live',
])('reopens, edits and clears the effective native cap after saving %s', async (destination) => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const siblings = { temperature: 0.25, generationConfig: { temperature: 0.4 } };
  flushSync(() =>
    root?.render(
      <SavedProviderEditor
        initial={{ id: 'vertex:gemini-3.8-flash', label: 'Google owner cap', config: siblings }}
      />,
    ),
  );
  await page.getByRole('button', { name: 'Edit Google owner cap' }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await page.getByLabelText('Max Tokens').fill('64');
  await page.getByLabelText('Model ID', { exact: false }).fill(destination);
  await page.getByRole('button', { name: 'Save Changes' }).click();
  const saved = page.getByTestId('saved-target');
  expect(JSON.parse(saved.element().textContent!).config).toEqual({
    ...siblings,
    maxOutputTokens: 64,
  });
  await page.getByRole('button', { name: 'Edit Google owner cap' }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
  await page.getByLabelText('Max Tokens').fill('128');
  await page.getByRole('button', { name: 'Save Changes' }).click();
  expect(JSON.parse(saved.element().textContent!).config).toEqual({
    ...siblings,
    maxOutputTokens: 128,
  });
  await page.getByRole('button', { name: 'Edit Google owner cap' }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('128');
  await page.getByLabelText('Max Tokens').fill('');
  await page.getByRole('button', { name: 'Save Changes' }).click();
  expect(JSON.parse(saved.element().textContent!).config).toEqual(siblings);
});

it.each([
  { destination: 'openai:chat:gpt-6-luna', method: 'paste', key: 'max_completion_tokens' },
  { destination: 'openai:chat:gpt-6-luna', method: 'type', key: 'max_completion_tokens' },
  { destination: 'openai:responses:gpt-6-luna', method: 'paste', key: 'max_output_tokens' },
  { destination: 'openai:responses:gpt-6-luna', method: 'type', key: 'max_output_tokens' },
])(
  'keeps a reopened Google edit when switching to $destination by $method',
  async ({ destination, method, key }) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const env = {
      GOOGLE_API_HOST: 'google.example',
      OPENAI_API_BASE_URL: 'https://compat.example/v1',
    };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{
            id: 'google:gemini-3.8-flash',
            label: 'Google onward cap',
            env,
            config: { maxOutputTokens: 64, temperature: 0.25 },
          }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Google onward cap' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    await page.getByLabelText('Max Tokens').fill('128');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    const saved = page.getByTestId('saved-target');
    expect(JSON.parse(saved.element().textContent!).config).toEqual({
      maxOutputTokens: 128,
      temperature: 0.25,
    });
    await page.getByRole('button', { name: 'Edit Google onward cap' }).click();
    const model = page.getByLabelText('Model ID', { exact: false });
    if (method === 'paste') {
      await model.fill(destination);
    } else {
      await model.fill('');
      await userEvent.type(model, destination);
    }
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(saved.element().textContent!)).toEqual({
      id: destination,
      label: 'Google onward cap',
      env,
      config: { [key]: 128, temperature: 0.25 },
    });
  },
);

it('carries a Google passthrough cap into the Live API generation config', async () => {
  renderEditor({
    id: 'google:gemini-3.8-flash',
    config: {
      generationConfig: { topP: 0.8 },
      passthrough: { generationConfig: { maxOutputTokens: 64, temperature: 0.4 } },
    },
  });
  const id = 'google:live:gemini-3.8-live';
  await page.getByLabelText('Model ID', { exact: false }).fill(id);
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(64);
  expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
    id,
    config: {
      maxOutputTokens: 64,
      generationConfig: { topP: 0.8 },
      passthrough: { generationConfig: { maxOutputTokens: 64, temperature: 0.4 } },
    },
  });
});

it.each([
  {
    id: 'google:gemini-3.8-flash',
    config: {
      maxOutputTokens: 16,
      generationConfig: { maxOutputTokens: 32, temperature: 0.4 },
      passthrough: { generationConfig: { maxOutputTokens: 64, topP: 0.8 }, seed: 7 },
    },
    edited: {
      maxOutputTokens: 16,
      generationConfig: { maxOutputTokens: 32, temperature: 0.4 },
      passthrough: { generationConfig: { maxOutputTokens: 128, topP: 0.8 }, seed: 7 },
    },
    cleared: {
      generationConfig: { temperature: 0.4 },
      passthrough: { generationConfig: { topP: 0.8 }, seed: 7 },
    },
  },
  {
    id: 'google:interactions:gemini-4-hydrogen',
    config: {
      maxOutputTokens: 16,
      generationConfig: { max_output_tokens: 32, temperature: 0.4 },
      passthrough: { generation_config: { max_output_tokens: 64, top_p: 0.8 }, seed: 7 },
    },
    edited: {
      maxOutputTokens: 16,
      generationConfig: { max_output_tokens: 32, temperature: 0.4 },
      passthrough: { generation_config: { max_output_tokens: 128, top_p: 0.8 }, seed: 7 },
    },
    cleared: {
      generationConfig: { temperature: 0.4 },
      passthrough: { generation_config: { top_p: 0.8 }, seed: 7 },
    },
  },
  {
    id: 'google:live:gemini-3.8-live',
    config: {
      maxOutputTokens: 16,
      generationConfig: { maxOutputTokens: 64, topP: 0.8 },
      passthrough: { generationConfig: { maxOutputTokens: 90 }, seed: 7 },
    },
    edited: {
      maxOutputTokens: 16,
      generationConfig: { maxOutputTokens: 128, topP: 0.8 },
      passthrough: { generationConfig: { maxOutputTokens: 90 }, seed: 7 },
    },
    cleared: {
      generationConfig: { topP: 0.8 },
      passthrough: { generationConfig: { maxOutputTokens: 90 }, seed: 7 },
    },
  },
])(
  'uses the existing native layer ownership in a reopened $id editor',
  async ({ id, config, edited, cleared }) => {
    renderEditor({ id, config }, false, 'eval');
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    const cap = page.getByLabelText('Max Tokens');
    expect((cap.element() as HTMLInputElement).value).toBe('64');
    await cap.fill('128');
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!).config).toEqual(
      edited,
    );
    await cap.fill('');
    await userEvent.tab();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!).config).toEqual(
      cleared,
    );
  },
);

it.each([0, -1])('keeps the existing positive rule on the visible Google cap %s', async (value) => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const config = { maxOutputTokens: 64, max_tokens: 64 };
  flushSync(() =>
    root?.render(
      <SavedProviderEditor
        initial={{ id: 'google:gemini-3.8-flash', label: 'Google validation', config }}
      />,
    ),
  );
  await page.getByRole('button', { name: 'Edit Google validation' }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await page.getByLabelText('Max Tokens').fill(String(value));
  await page.getByRole('button', { name: 'Save Changes' }).click();
  expect(JSON.parse(page.getByTestId('saved-target').element().textContent!).config).toEqual(
    config,
  );
  await expect.element(page.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
});

it.each([
  { value: 64, raw: -1 },
  { value: null, raw: undefined },
  { value: '{{ limit }}', raw: undefined },
])(
  'preserves allowed Google value $value independently of dormant raw $raw',
  async ({ value, raw }) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const config = { maxOutputTokens: value, ...(raw === undefined ? {} : { max_tokens: raw }) };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{ id: 'google:gemini-3.8-flash', label: 'Allowed Google cap', config }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Allowed Google cap' }).click();
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!).config).toEqual(
      config,
    );
  },
);

it('preserves an explicit custom editor choice for a known Google ID', async () => {
  renderEditor(
    { id: 'google:gemini-3.8-flash', config: { maxOutputTokens: -1 } },
    true,
    'eval',
    'custom',
  );
  await expect.element(page.getByLabelText('Max Tokens')).not.toBeInTheDocument();
  expect(page.getByTestId('validation-error').element().textContent).toBe('');
});

it.each(['paste', 'type'])(
  'keeps the native owner after a saved Google to Vertex %s change',
  async (method) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const siblings = { temperature: 0.25, seed: 7, projectId: 'fixture-project', region: 'global' };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{
            id: 'google:gemini-3.8-flash',
            label: 'Native destination',
            config: { ...siblings, maxOutputTokens: 128 },
          }}
        />,
      ),
    );
    const saved = page.getByTestId('saved-target');
    await page.getByRole('button', { name: 'Edit Native destination' }).click();
    await page.getByRole('button', { name: 'Save Changes' }).click();
    await page.getByRole('button', { name: 'Edit Native destination' }).click();
    const model = page.getByLabelText('Model ID', { exact: false });
    if (method === 'paste') {
      await model.fill('vertex:gemini-3.8-flash');
    } else {
      await model.fill('');
      await userEvent.type(model, 'vertex:gemini-3.8-flash');
    }
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(saved.element().textContent!).config).toEqual({
      ...siblings,
      maxOutputTokens: 128,
    });
    await page.getByRole('button', { name: 'Edit Native destination' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('128');
    await page.getByLabelText('Max Tokens').fill('160');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(saved.element().textContent!).config).toEqual({
      ...siblings,
      maxOutputTokens: 160,
    });
    await page.getByRole('button', { name: 'Edit Native destination' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    await page.getByLabelText('Max Tokens').fill('');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(saved.element().textContent!).config).toEqual(siblings);
  },
);

it.each(['paste', 'type'])(
  'saves supported native null after a plain Google to Vertex %s change',
  async (method) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const config = { maxOutputTokens: null, temperature: 0.25 };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{
            id: 'google:gemini-3.8-flash',
            label: 'Native null',
            config,
          }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Native null' }).click();
    const model = page.getByLabelText('Model ID', { exact: false });
    if (method === 'paste') {
      await model.fill('vertex:gemini-3.8-flash');
    } else {
      await model.fill('');
      await userEvent.type(model, 'vertex:gemini-3.8-flash');
    }
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id: 'vertex:gemini-3.8-flash',
      label: 'Native null',
      config,
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  },
);

it.each([
  { source: 'openai:chat:gpt-4.1', value: 128, method: 'paste' },
  { source: 'openai:chat:gpt-4.1', value: 128, method: 'type' },
  { source: 'anthropic:messages:claude-sonnet-5-5', value: 128, method: 'paste' },
  { source: 'anthropic:messages:claude-sonnet-5-5', value: 128, method: 'type' },
  { source: 'openai:chat:gpt-4.1', value: null, method: 'paste' },
  { source: 'openai:chat:gpt-4.1', value: null, method: 'type' },
])(
  'saves configured native $value from uncapped $source by $method',
  async ({ source, value, method }) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const config = { maxOutputTokens: value, temperature: 0.25, seed: 7 };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{
            id: source,
            label: 'Uncapped source',
            config,
          }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Uncapped source' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('');
    const model = page.getByLabelText('Model ID', { exact: false });
    if (method === 'paste') {
      await model.fill('google:gemini-3.8-flash');
    } else {
      await model.fill('');
      await userEvent.type(model, 'google:gemini-3.8-flash');
    }
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id: 'google:gemini-3.8-flash',
      label: 'Uncapped source',
      config,
    });
    await page.getByRole('button', { name: 'Edit Uncapped source' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe(
      value === null ? '' : String(value),
    );
  },
);

it.each([
  { value: 64.5, valid: false },
  { value: '{{ limit }}', valid: true },
  { value: 0, valid: false },
])(
  'keeps Foundation validation on the native owner after switching with $value',
  async ({ value, valid }) => {
    renderEditor(
      { id: 'google:gemini-3.8-flash', config: { maxOutputTokens: value } },
      true,
      'eval',
    );
    await page.getByLabelText('Model ID', { exact: false }).fill('vertex:gemini-3.8-flash');
    expect(page.getByTestId('validation-error').element().textContent).toBe(
      valid ? '' : 'Max tokens must be greater than 0 and a whole number',
    );
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!).config).toEqual({
      maxOutputTokens: value,
    });
  },
);

it.each([false, true])(
  'edits the native owning layer before the Foundation editor remounts (nested=%s)',
  async (nested) => {
    const generationConfig = { maxOutputTokens: 32, topP: 0.8 };
    renderEditor({
      id: 'google:gemini-3.8-flash',
      config: { maxOutputTokens: 128, ...(nested && { generationConfig }), seed: 7 },
    });
    await page.getByLabelText('Model ID', { exact: false }).fill('vertex:gemini-3.8-flash');
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe(
      nested ? '32' : '128',
    );
    await page.getByLabelText('Max Tokens').fill('160');
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!).config).toEqual(
      nested
        ? {
            maxOutputTokens: 128,
            generationConfig: { ...generationConfig, maxOutputTokens: 160 },
            seed: 7,
          }
        : { maxOutputTokens: 160, seed: 7 },
    );
    await page.getByLabelText('Max Tokens').fill('');
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!).config).toEqual(
      nested ? { generationConfig: { topP: 0.8 }, seed: 7 } : { seed: 7 },
    );
  },
);

it.each([
  { legacy: false, method: 'paste' },
  { legacy: true, method: 'paste' },
  { legacy: false, method: 'type' },
  { legacy: true, method: 'type' },
])(
  'saves a same-Google prompt fallback after $method (legacy=$legacy)',
  async ({ legacy, method }) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const config = {
      maxOutputTokens: 128,
      generationConfig: { maxOutputTokens: 64, topP: 0.8 },
      seed: 7,
    };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{
            id: 'google:gemini-3.8-flash',
            label: 'Prompt fallback',
            config: { ...config, ...(legacy && { max_tokens: 32 }) },
          }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Prompt fallback' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
    const model = page.getByLabelText('Model ID', { exact: false });
    if (method === 'paste') {
      await model.fill('google:gemini-4-argon');
    } else {
      await model.fill('');
      await userEvent.type(model, 'google:gemini-4-argon');
    }
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id: 'google:gemini-4-argon',
      label: 'Prompt fallback',
      config,
    });
    await page.getByRole('button', { name: 'Edit Prompt fallback' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
  },
);

it('clears a typed native fallback before saving an onward OpenAI provider', async () => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const generationConfig = { maxOutputTokens: 64, topP: 0.8 };
  flushSync(() =>
    root?.render(
      <SavedProviderEditor
        initial={{
          id: 'google:gemini-3.8-flash',
          label: 'Onward fallback',
          config: { maxOutputTokens: 128, generationConfig, seed: 7 },
        }}
      />,
    ),
  );
  await page.getByRole('button', { name: 'Edit Onward fallback' }).click();
  const model = page.getByLabelText('Model ID', { exact: false });
  await model.fill('');
  await userEvent.type(model, 'openai:chat:gpt-6-luna');
  await page.getByRole('button', { name: 'Save Changes' }).click();
  const saved = page.getByTestId('saved-target');
  expect(JSON.parse(saved.element().textContent!).config).toEqual({
    maxOutputTokens: 128,
    generationConfig,
    seed: 7,
    max_completion_tokens: 64,
  });
  await page.getByRole('button', { name: 'Edit Onward fallback' }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  await page.getByLabelText('Max Tokens').fill('');
  await page.getByRole('button', { name: 'Save Changes' }).click();
  expect(JSON.parse(saved.element().textContent!).config).toEqual({ generationConfig, seed: 7 });
});

it.each(['paste', 'type'])(
  'saves a same-family Vertex %s edit without inventing a prompt fallback',
  async (method) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const config = {
      projectId: 'fixture-project',
      region: 'global',
      seed: 7,
      generationConfig: { maxOutputTokens: 64, topP: 0.8 },
    };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{
            id: 'vertex:gemini-3.8-flash',
            label: 'Native draft cap',
            config,
          }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Native draft cap' }).click();
    const model = page.getByLabelText('Model ID', { exact: false });
    if (method === 'paste') {
      await model.fill('vertex:chat:gemini-4-argon');
    } else {
      await model.fill('');
      await userEvent.type(model, 'vertex:chat:gemini-4-argon');
    }
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id: 'vertex:chat:gemini-4-argon',
      label: 'Native draft cap',
      config,
    });
    await page.getByRole('button', { name: 'Edit Native draft cap' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
  },
);

it.each([
  { top: 128, method: 'paste' },
  { top: 128, method: 'type' },
  { top: undefined, method: 'paste' },
  { top: undefined, method: 'type' },
])('saves Google fallback $top after a $method native Vertex draft', async ({ top, method }) => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const config = {
    ...(top !== undefined && { maxOutputTokens: top }),
    generationConfig: { maxOutputTokens: 64, topP: 0.8 },
    seed: 7,
    projectId: 'fixture-project',
    region: 'global',
  };
  flushSync(() =>
    root?.render(
      <SavedProviderEditor
        initial={{ id: 'google:gemini-3.8-flash', label: 'Foundation native draft', config }}
      />,
    ),
  );
  await page.getByRole('button', { name: 'Edit Foundation native draft' }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
  const model = page.getByLabelText('Model ID', { exact: false });
  if (method === 'paste') {
    await model.fill('vertex:gemini-4-argon');
  } else {
    await model.fill('');
    await userEvent.type(model, 'vertex:gemini-4-argon');
  }
  await page.getByRole('button', { name: 'Save Changes' }).click();
  expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
    id: 'vertex:gemini-4-argon',
    label: 'Foundation native draft',
    config,
  });
  await page.getByRole('button', { name: 'Edit Foundation native draft' }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
});

it('saves and reopens a completed Foundation native-other draft after blur', async () => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const config = {
    generationConfig: { maxOutputTokens: 64, topP: 0.8 },
    seed: 7,
    projectId: 'fixture-project',
    region: 'global',
  };
  flushSync(() =>
    root?.render(
      <SavedProviderEditor
        initial={{ id: 'google:gemini-3.8-flash', label: 'Completed native draft', config }}
      />,
    ),
  );
  await page.getByRole('button', { name: 'Edit Completed native draft' }).click();
  const model = page.getByLabelText('Model ID', { exact: false });
  await model.fill('');
  await userEvent.type(model, 'vertex:chat-bison');
  await page.getByRole('button', { name: 'Save Changes' }).click();
  expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
    id: 'vertex:chat-bison',
    label: 'Completed native draft',
    config: { ...config, maxOutputTokens: 64 },
  });
  await page.getByRole('button', { name: 'Edit Completed native draft' }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
});

it.each([128, undefined])(
  'saves Google fallback %s after blurring an incomplete Vertex namespace',
  async (top) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const config = {
      ...(top !== undefined && { maxOutputTokens: top }),
      generationConfig: { maxOutputTokens: 64, topP: 0.8 },
      seed: 7,
    };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{ id: 'google:gemini-3.8-flash', label: 'Interrupted native draft', config }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Interrupted native draft' }).click();
    const model = page.getByLabelText('Model ID', { exact: false });
    await model.fill('');
    await userEvent.type(model, 'vertex:');
    await userEvent.tab();
    await model.click();
    await userEvent.keyboard('{End}gemini-4-argon');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id: 'vertex:gemini-4-argon',
      label: 'Interrupted native draft',
      config,
    });
    await page.getByRole('button', { name: 'Edit Interrupted native draft' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
  },
);

it.each([
  { capValue: { toString: null }, displayed: '' },
  { capValue: 64.5, displayed: '64.5' },
])('recovers an invalid imported Google cap ($capValue)', async ({ capValue, displayed }) => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const initial = {
    id: 'google:gemini-3.8-flash',
    label: 'Imported native cap',
    config: { maxOutputTokens: capValue, seed: 7 },
  };
  flushSync(() => root?.render(<SavedProviderEditor initial={initial} />));
  await page.getByRole('button', { name: 'Edit Imported native cap' }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  const cap = page.getByLabelText('Max Tokens');
  expect((cap.element() as HTMLInputElement).value).toBe(displayed);
  const save = page.getByRole('button', { name: 'Save Changes' });
  await save.click();
  expect((save.element() as HTMLButtonElement).disabled).toBe(true);
  expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual(initial);
  await cap.fill('80');
  await save.click();
  expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
    ...initial,
    config: { maxOutputTokens: 80, seed: 7 },
  });
  await page.getByRole('button', { name: 'Edit Imported native cap' }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('80');
});

it.each(['v', 'vertex:', 'vertex:g', 'vertex:gemini-4-argon'])(
  'edits the retained native cap while the Foundation model ID is %s',
  async (prefix) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const config = {
      maxOutputTokens: 128,
      generationConfig: { maxOutputTokens: 64, topP: 0.8 },
      seed: 7,
    };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{ id: 'google:gemini-3.8-flash', label: 'Native draft owner', config }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Native draft owner' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    const cap = page.getByLabelText('Max Tokens');
    expect((cap.element() as HTMLInputElement).value).toBe('64');
    const model = page.getByLabelText('Model ID', { exact: false });
    const destination = 'vertex:gemini-4-argon';
    await model.fill('');
    await userEvent.type(model, prefix);
    await cap.fill('');
    await userEvent.type(cap, '72');
    await model.click();
    await userEvent.keyboard(`{End}${destination.slice(prefix.length)}`);
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id: destination,
      label: 'Native draft owner',
      config: { ...config, generationConfig: { maxOutputTokens: 72, topP: 0.8 } },
    });
    await page.getByRole('button', { name: 'Edit Native draft owner' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('72');
  },
);

it.each([false, true])(
  'saves native Chat layers after typing with an intermediate alias blur=%s',
  async (blur) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const config = { generationConfig: { maxOutputTokens: 64, topP: 0.8 } };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{ id: 'vertex:gemini-3.8-flash', label: 'Native Chat prefix', config }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Native Chat prefix' }).click();
    const model = page.getByLabelText('Model ID', { exact: false });
    await model.fill('');
    await userEvent.type(model, 'vertex:chat:');
    if (blur) {
      await userEvent.tab();
      await model.click();
      await userEvent.keyboard('{End}');
    }
    await userEvent.type(model, 'gemini-3.8-flash');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id: 'vertex:chat:gemini-3.8-flash',
      label: 'Native Chat prefix',
      config,
    });
    await page.getByRole('button', { name: 'Edit Native Chat prefix' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
  },
);

it('saves the draft origin after an optional Chat selector without its final colon', async () => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const config = { generationConfig: { maxOutputTokens: 64, topP: 0.8 } };
  flushSync(() =>
    root?.render(
      <SavedProviderEditor
        initial={{ id: 'vertex:gemini-3.8-flash', label: 'Chat draft origin', config }}
      />,
    ),
  );
  await page.getByRole('button', { name: 'Edit Chat draft origin' }).click();
  const model = page.getByLabelText('Model ID', { exact: false });
  await model.fill('');
  await userEvent.type(model, 'vertex:chat');
  await userEvent.tab();
  await model.click();
  await userEvent.keyboard('{End}:gemini-4-argon');
  await page.getByRole('button', { name: 'Save Changes' }).click();
  expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
    id: 'vertex:chat:gemini-4-argon',
    label: 'Chat draft origin',
    config,
  });
  await page.getByRole('button', { name: 'Edit Chat draft origin' }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
});

it.each(['paste', 'type'])(
  'saves the wrapped Live draft origin through Claude by %s',
  async (method) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const id = 'vertex:gemini-3.8-flash';
    const config = { maxOutputTokens: 128, generationConfig: { maxOutputTokens: 64, topP: 0.8 } };
    flushSync(() =>
      root?.render(<SavedProviderEditor initial={{ id, label: 'Live draft origin', config }} />),
    );
    await page.getByRole('button', { name: 'Edit Live draft origin' }).click();
    const model = page.getByLabelText('Model ID', { exact: false });
    if (method === 'type') {
      await model.fill('');
      await userEvent.type(model, 'google:live:gemini-3.8-live');
    } else {
      await model.fill('google:live:gemini-3.8-live');
    }
    await userEvent.tab();
    await model.fill(id);
    await userEvent.tab();
    await model.fill('vertex:claude-sonnet-5-5');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id: 'vertex:claude-sonnet-5-5',
      label: 'Live draft origin',
      config,
    });
    await page.getByRole('button', { name: 'Edit Live draft origin' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('128');
  },
);

it.each(['paste', 'type'])(
  'saves the ordinary draft origin without activating a dormant cap by %s',
  async (method) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const config = { omitDefaults: true, max_completion_tokens: 64 };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{ id: 'openai:chat:gpt-4.1', label: 'Ordinary draft origin', config }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Ordinary draft origin' }).click();
    const model = page.getByLabelText('Model ID', { exact: false });
    if (method === 'type') {
      await model.fill('');
      await userEvent.type(model, 'openai:chat:gpt-4.1-mini');
    } else {
      await model.fill('openai:chat:gpt-4.1-mini');
    }
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id: 'openai:chat:gpt-4.1-mini',
      label: 'Ordinary draft origin',
      config,
    });
    await page.getByRole('button', { name: 'Edit Ordinary draft origin' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('');
  },
);

it.each(['paste', 'type'])(
  'saves the ordinary draft origin into the selected native layer by %s',
  async (method) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{
            id: 'openai:chat:gpt-4.1',
            label: 'Native owner from ordinary',
            config: {
              max_tokens: 32,
              maxOutputTokens: 128,
              generationConfig: { maxOutputTokens: 64 },
            },
          }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Native owner from ordinary' }).click();
    const model = page.getByLabelText('Model ID', { exact: false });
    if (method === 'type') {
      await model.fill('');
      await userEvent.type(model, 'vertex:gemini-3.8-flash');
    } else {
      await model.fill('vertex:gemini-3.8-flash');
    }
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id: 'vertex:gemini-3.8-flash',
      label: 'Native owner from ordinary',
      config: { maxOutputTokens: 128, generationConfig: { maxOutputTokens: 32 } },
    });
    await page.getByRole('button', { name: 'Edit Native owner from ordinary' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('32');
  },
);

it.each(['paste', 'type'])(
  'saves a configured native-other cap from the draft origin by %s',
  async (method) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const config = { maxOutputTokens: 128, generationConfig: { maxOutputTokens: 64 } };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{
            id: 'google:gemini-3.8-flash',
            label: 'Configured other draft origin',
            config,
          }}
        />,
      ),
    );
    await page.getByRole('button', { name: 'Edit Configured other draft origin' }).click();
    const model = page.getByLabelText('Model ID', { exact: false });
    if (method === 'type') {
      await model.fill('');
      await userEvent.type(model, 'vertex:chat-bison');
    } else {
      await model.fill('vertex:chat-bison');
    }
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id: 'vertex:chat-bison',
      label: 'Configured other draft origin',
      config,
    });
    await page.getByRole('button', { name: 'Edit Configured other draft origin' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('128');
  },
);

it.each([false, true])(
  'retains a Foundation Responses draft origin after remount (same=%s)',
  async (same) => {
    const id = 'vertex:responses:gpt-6-luna';
    const config = same
      ? { maxOutputTokens: 128, generationConfig: { maxOutputTokens: 64 } }
      : { max_tokens: 64 };
    // Redteam can retain this explicit editor choice across persistence/rehydration.
    renderEditor({ id, config }, false, 'redteam', 'google');
    const model = page.getByLabelText('Model ID', { exact: false });
    const destination = same ? id : 'vertex:claude-sonnet-5-5';
    await model.fill('');
    await userEvent.type(model, destination);
    await userEvent.tab();
    const saved = JSON.parse(page.getByTestId('saved-target').element().textContent!);
    expect(saved).toEqual({ id: destination, config });
    flushSync(() => root?.unmount());
    container?.remove();
    renderEditor(saved, false, 'redteam', 'google');
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    const cap = page.getByLabelText(same ? 'Max Output Tokens' : 'Max Tokens');
    expect((cap.element() as HTMLInputElement).value).toBe(same ? '' : '64');
  },
);

it.each([
  { wrapped: false, keyboard: false },
  { wrapped: false, keyboard: true },
  { wrapped: true, keyboard: false },
  { wrapped: true, keyboard: true },
])(
  'commits an unknown draft origin on Save (wrapped=$wrapped, keyboard=$keyboard)',
  async ({ wrapped, keyboard }) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const initial = {
      id: `${wrapped ? 'vertex' : 'google'}:gemini-3.8-flash`,
      label: 'Unknown draft origin',
      config: { maxOutputTokens: 128, generationConfig: { maxOutputTokens: 64, topP: 0.8 } },
    };
    flushSync(() => root?.render(<SavedProviderEditor initial={initial} />));
    await page.getByRole('button', { name: 'Edit Unknown draft origin' }).click();
    const model = page.getByLabelText('Model ID', { exact: false });
    await model.fill('');
    await userEvent.type(model, 'anthropic:messages:claude-sonnet-5-5');
    await userEvent.keyboard('{Enter}');
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual(initial);
    const save = page.getByRole('button', { name: 'Save Changes' });
    if (keyboard) {
      for (let i = 0; i < 60 && document.activeElement !== save.element(); i++) {
        await userEvent.tab();
      }
      expect(document.activeElement).toBe(save.element());
      await userEvent.keyboard('{Enter}');
    } else {
      await save.click();
    }
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      ...initial,
      id: 'anthropic:messages:claude-sonnet-5-5',
      config: { ...initial.config, max_tokens: 64 },
    });
    await page.getByRole('button', { name: 'Edit Unknown draft origin' }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
  },
);

it.each([
  { model: 'gpt-5', method: 'paste' },
  { model: 'gpt-5', method: 'type' },
  { model: 'gpt-4.1', method: 'paste' },
  { model: 'gpt-4.1', method: 'type' },
])('saves a dormant Google completion cap for $model by $method', async ({ model, method }) => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const config = { max_completion_tokens: 64 };
  flushSync(() =>
    root?.render(
      <SavedProviderEditor
        initial={{ id: 'google:gemini-3.8-flash', label: 'Dormant Google cap', config }}
      />,
    ),
  );
  await page.getByRole('button', { name: 'Edit Dormant Google cap' }).click();
  const input = page.getByLabelText('Model ID', { exact: false });
  const id = `openai:chat:${model}`;
  if (method === 'type') {
    await input.fill('');
    await userEvent.type(input, id);
  } else {
    await input.fill(id);
  }
  await page.getByRole('button', { name: 'Save Changes' }).click();
  expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
    id,
    label: 'Dormant Google cap',
    config,
  });
  await page.getByRole('button', { name: 'Edit Dormant Google cap' }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe(
    model === 'gpt-5' ? '64' : '',
  );
});

it.each(['paste', 'type'])(
  'retains a known external owner over dormant native caps after remount by %s',
  async (method) => {
    const config = {
      max_tokens: 48,
      maxOutputTokens: 128,
      generationConfig: { maxOutputTokens: 64 },
    };
    renderEditor({ id: 'openai:chat:gpt-5', config }, false, 'redteam', 'vertex');
    const input = page.getByLabelText('Model ID', { exact: false });
    const id = 'google:gemini-3.8-flash';
    if (method === 'type') {
      await input.fill('');
      await userEvent.type(input, id);
    } else {
      await input.fill(id);
    }
    await userEvent.tab();
    const saved = JSON.parse(page.getByTestId('saved-target').element().textContent!);
    expect(saved).toEqual({ id, config });
    flushSync(() => root?.unmount());
    container?.remove();
    renderEditor(saved, false, 'redteam', 'vertex');
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
  },
);

it.each(
  [
    {
      source: 'google:gemini-3.8-flash',
      id: 'google:gemma-4-31b-it',
      config: { maxOutputTokens: 64 },
      expected: { maxOutputTokens: 64 },
    },
    {
      source: 'google:gemini-3.8-flash',
      id: 'palm:gemini-3.8-flash',
      config: { maxOutputTokens: 64 },
      expected: { maxOutputTokens: 64 },
    },
    {
      source: 'google:gemini-3.8-flash',
      id: 'google:chat-bison',
      config: { generationConfig: { maxOutputTokens: 64, topP: 0.8 } },
      expected: { maxOutputTokens: 64, generationConfig: { maxOutputTokens: 64, topP: 0.8 } },
    },
    {
      source: 'vertex:claude-sonnet-5-5',
      id: 'openai:gpt-5.4-pro',
      config: { max_tokens: 64, max_output_tokens: 128 },
      expected: { max_output_tokens: 64 },
    },
    {
      source: 'openai:responses:gpt-6-luna',
      id: 'openai:chat:gpt-6-luna',
      config: { max_output_tokens: null, max_completion_tokens: 128 },
      expected: { max_completion_tokens: null },
    },
    {
      source: 'openai:chat:gpt-6-luna',
      id: 'openai:responses:gpt-6-luna',
      config: { max_completion_tokens: null, max_output_tokens: 128 },
      expected: { max_output_tokens: null },
    },
    {
      source: 'openai:chat:gpt-6-luna',
      id: 'vertex:claude-sonnet-5-5',
      config: {
        max_tokens: 64,
        max_completion_tokens: null,
        max_output_tokens: 256,
        maxOutputTokens: 512,
      },
      expected: { max_tokens: null, max_output_tokens: 256, maxOutputTokens: 512 },
    },
  ].flatMap((row) => ['paste', 'type'].map((method) => ({ ...row, method }))),
)(
  'saves the canonical provider family owner for $id by $method',
  async ({ source, id, config, expected, method }) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const label = 'Provider family owner';
    flushSync(() => root?.render(<SavedProviderEditor initial={{ id: source, label, config }} />));
    await page.getByRole('button', { name: `Edit ${label}` }).click();
    const input = page.getByLabelText('Model ID', { exact: false });
    if (method === 'type') {
      await input.fill('');
      await userEvent.type(input, id);
    } else {
      await input.fill(id);
    }
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id,
      label,
      config: expected,
    });
    await page.getByRole('button', { name: `Edit ${label}` }).click();
    // The existing palm alias reopens in the custom editor; preserve that editor choice.
    if (!id.startsWith('palm:')) {
      await page.getByRole('button', { name: /Advanced Configuration/ }).click();
      const cap = page.getByLabelText(
        id.startsWith('openai:responses:') || id === 'openai:gpt-5.4-pro'
          ? 'Max Output Tokens'
          : 'Max Tokens',
      );
      const value = id.startsWith('vertex:')
        ? '512'
        : Object.values(expected).includes(64)
          ? '64'
          : '';
      expect((cap.element() as HTMLInputElement).value).toBe(value);
    }
  },
);

it.each(
  [
    {
      id: 'openai:gpt-5.4-pro',
      config: { max_completion_tokens: 64, max_output_tokens: 128 },
      expected: { max_completion_tokens: 64, max_output_tokens: 128 },
    },
    {
      id: 'openai:responses:gpt-6-luna',
      config: { maxOutputTokens: '128' },
      expected: { max_output_tokens: 128 },
    },
  ].flatMap((row) => ['paste', 'type'].map((method) => ({ ...row, method }))),
)(
  'saves the uncapped owner and numeric-string migration contract for $id by $method',
  async ({ id, config, expected, method }) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const label = 'Uncapped owner';
    flushSync(() =>
      root?.render(
        <SavedProviderEditor initial={{ id: 'google:gemini-3.8-flash', label, config }} />,
      ),
    );
    await page.getByRole('button', { name: `Edit ${label}` }).click();
    const input = page.getByLabelText('Model ID', { exact: false });
    if (method === 'type') {
      await input.fill('');
      await userEvent.type(input, id);
    } else {
      await input.fill(id);
    }
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id,
      label,
      config: expected,
    });
    await page.getByRole('button', { name: `Edit ${label}` }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Output Tokens').element() as HTMLInputElement).value).toBe(
      '128',
    );
  },
);

it.each(['paste', 'type'])('saves an ordinary Chat null to Responses by %s', async (method) => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const initial = {
    id: 'openai:chat:gpt-4.1',
    config: { max_tokens: null, max_output_tokens: 128 },
  };
  flushSync(() => root?.render(<SavedProviderEditor initial={initial} />));
  await page.getByRole('button', { name: `Edit ${initial.id}` }).click();
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await expect.element(page.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
  expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual(initial);
  const input = page.getByLabelText('Model ID', { exact: false });
  const id = 'openai:responses:gpt-6-luna';
  if (method === 'type') {
    await input.fill('');
    await userEvent.type(input, id);
  } else {
    await input.fill(id);
  }
  await page.getByRole('button', { name: 'Save Changes' }).click();
  expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
    id,
    label: id,
    config: { max_output_tokens: null },
  });
  await page.getByRole('button', { name: `Edit ${id}` }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  expect((page.getByLabelText('Max Output Tokens').element() as HTMLInputElement).value).toBe('');
});

it.each(['azure', 'azureopenai'])(
  'saves and reopens the Azure effective-model cap for %s',
  async (family) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const label = 'Azure effective model';
    const passthrough = { model: 'gpt-6-luna' };
    flushSync(() =>
      root?.render(
        <SavedProviderEditor
          initial={{
            id: 'vertex:claude-sonnet-5-5',
            label,
            config: { max_tokens: 64, passthrough },
          }}
        />,
      ),
    );
    await page.getByRole('button', { name: `Edit ${label}` }).click();
    const id = `${family}:chat:deployment`;
    await page.getByLabelText('Model ID', { exact: false }).fill(id);
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id,
      label,
      config: { max_completion_tokens: 64, passthrough },
    });
    await page.getByRole('button', { name: `Edit ${label}` }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
    await page.getByLabelText('Max Tokens').fill('128');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id,
      label,
      config: { max_completion_tokens: 128, passthrough },
    });
    await page.getByRole('button', { name: `Edit ${label}` }).click();
    await page.getByRole('button', { name: /Advanced Configuration/ }).click();
    expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('128');
    await page.getByLabelText('Max Tokens').fill('');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      id,
      label,
      config: { passthrough },
    });
  },
);

it.each(
  ['azure:chat:gpt-4.1', 'mistral:mistral-large-latest'].flatMap((source) =>
    ['paste', 'type'].map((method) => ({ source, method })),
  ),
)('saves the ordinary normal owner from $source by $method', async ({ source, method }) => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const config = {
    max_tokens: 64,
    maxOutputTokens: 160,
    generationConfig: { maxOutputTokens: 48 },
  };
  flushSync(() => root?.render(<SavedProviderEditor initial={{ id: source, config }} />));
  await page.getByRole('button', { name: `Edit ${source}` }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
  await page.getByRole('button', { name: 'Save Changes' }).click();
  expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
    id: source,
    label: source,
    config,
  });
  await page.getByRole('button', { name: `Edit ${source}` }).click();
  const input = page.getByLabelText('Model ID', { exact: false });
  const id = 'google:gemini-3.8-flash';
  if (method === 'type') {
    await input.fill('');
    await userEvent.type(input, id);
  } else {
    await input.fill(id);
  }
  await page.getByRole('button', { name: 'Save Changes' }).click();
  expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
    id,
    label: source,
    config: { maxOutputTokens: 160, generationConfig: { maxOutputTokens: 64 } },
  });
  await page.getByRole('button', { name: `Edit ${source}` }).click();
  await page.getByRole('button', { name: /Advanced Configuration/ }).click();
  expect((page.getByLabelText('Max Tokens').element() as HTMLInputElement).value).toBe('64');
});

it.each([false, true])(
  'commits a completed unknown ID from an ordinary normal owner (keyboard=%s)',
  async (keyboard) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const initial = {
      id: 'mistral:mistral-large-latest',
      label: 'Ordinary unknown owner',
      config: { max_tokens: 64, maxOutputTokens: 160, generationConfig: { maxOutputTokens: 48 } },
    };
    flushSync(() => root?.render(<SavedProviderEditor initial={initial} />));
    await page.getByRole('button', { name: `Edit ${initial.label}` }).click();
    const input = page.getByLabelText('Model ID', { exact: false });
    const id = 'custom:model';
    await input.fill('');
    await userEvent.type(input, id);
    await userEvent.keyboard('{Enter}');
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual(initial);
    const save = page.getByRole('button', { name: 'Save Changes' });
    if (keyboard) {
      for (let i = 0; i < 60 && document.activeElement !== save.element(); i++) {
        await userEvent.tab();
      }
      expect(document.activeElement).toBe(save.element());
      await userEvent.keyboard('{Enter}');
    } else {
      await save.click();
    }
    expect(JSON.parse(page.getByTestId('saved-target').element().textContent!)).toEqual({
      ...initial,
      id,
    });
  },
);

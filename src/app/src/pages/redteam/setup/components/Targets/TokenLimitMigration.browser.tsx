/// <reference types="@vitest/browser/matchers" />

import { type ReactElement, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';

import { TooltipProvider } from '@app/components/ui/tooltip';
import { ProvidersListSection } from '@app/pages/eval-creator/components/ProvidersListSection';
import { afterEach, expect, it, vi } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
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
  mount(<Editor initial={initial} validate={validate} mode={mode} providerType={providerType} />);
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

function mount(editor: ReactElement) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root?.render(editor));
}

function renderSavedProvider(initial: ProviderOptions) {
  mount(<SavedProviderEditor initial={initial} />);
}

function unmount() {
  flushSync(() => root?.unmount());
  container?.remove();
}

afterEach(() => {
  unmount();
  root = undefined;
  container = undefined;
});

function savedTarget(): ProviderOptions {
  return JSON.parse(page.getByTestId('saved-target').element().textContent!);
}

const savedConfig = () => savedTarget().config;
const modelId = () => page.getByLabelText('Model ID', { exact: false });
const maxTokens = () => page.getByLabelText('Max Tokens');
const maxOutputTokens = () => page.getByLabelText('Max Output Tokens');
const inputValue = (field: Locator) => (field.element() as HTMLInputElement).value;

const editProvider = (label: string) => page.getByRole('button', { name: `Edit ${label}` }).click();
const openAdvanced = () => page.getByRole('button', { name: /Advanced Configuration/ }).click();
const saveButton = () => page.getByRole('button', { name: 'Save Changes' });

async function replaceModel(value: string, method: string, input = modelId()) {
  if (method === 'type') {
    await input.fill('');
    await userEvent.type(input, value);
  } else {
    await input.fill(value);
  }
}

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
    await openAdvanced();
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
  await modelId().fill('gpt-6-luna');
  await openAdvanced();
  const cap = maxOutputTokens();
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
  await modelId().fill('gpt-6-luna');
  await expect
    .element(error, { timeout: 1500 })
    .toHaveTextContent('Max output tokens must be an integer of at least 16');
  const saved = page.getByTestId('saved-target');
  expect(JSON.parse((await saved.element()).textContent ?? '{}').config.max_output_tokens).toBe(
    template,
  );
  await openAdvanced();
  await expect.element(page.getByText(template, { exact: true }), { timeout: 1500 }).toBeVisible();
  await page.getByRole('button', { name: /clear.*(?:cap|token|template)/i }).click();
  expect(savedConfig()).not.toHaveProperty('max_output_tokens');
  await expect.element(error).toBeEmptyDOMElement();
  await maxOutputTokens().fill('16');
  expect(savedConfig().max_output_tokens).toBe(16);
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
    await modelId().fill(id);
    expect(savedTarget()).toEqual({ id, config });
    await openAdvanced();
    const cap = page.getByRole('spinbutton', { name: /Max (Output )?Tokens/ });
    await expect.element(cap).toHaveValue(64);
    await cap.fill('72');
    expect(savedConfig()).toEqual({
      ...config,
      maxOutputTokens: 72,
    });
    await cap.fill('');
    expect(savedConfig()).toEqual({ region: 'us-central1' });
  },
);

it.each([false, true])(
  'transfers the winning OpenAI Chat passthrough cap (edit=%s)',
  async (edit) => {
    renderEditor({
      id: 'vertex:gemini-3.8-flash',
      config: { maxOutputTokens: 64, passthrough: { max_tokens: 32, user: 'fixture' } },
    });
    await modelId().fill('openai:chat:gpt-4.1');
    await openAdvanced();
    const cap = page.getByRole('spinbutton', { name: 'Max Tokens' });
    await expect.element(cap, { timeout: 1500 }).toHaveValue(32);
    if (edit) {
      await cap.fill('72');
    }
    const expected = edit ? 72 : 32;
    expect(savedConfig().passthrough).toEqual({
      max_tokens: expected,
      user: 'fixture',
    });
    await page.getByLabelText('Vertex AI API').selectOptions('responses');
    expect(savedConfig().max_output_tokens).toBe(expected);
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
  await modelId().fill('openai:chat');
  const { max_tokens: _legacyCap, ...migratedConfig } = config;
  expect(savedTarget()).toEqual({
    id: 'openai:chat',
    config: migratedConfig,
    env,
  });
  await openAdvanced();
  await expect.element(page.getByRole('spinbutton', { name: 'Max Tokens' })).toHaveValue(64);
  await page.getByLabelText('Vertex AI API').selectOptions('responses');
  const target = savedTarget();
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
  await openAdvanced();
  await expect.element(page.getByRole('spinbutton', { name: 'Max Tokens' })).toHaveValue(64);
  await page.getByLabelText('Vertex AI API').selectOptions('responses');
  const target = savedTarget();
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
  await modelId().fill('azure:chat:gpt-6-luna');
  await openAdvanced();
  const cap = maxTokens();
  await expect.element(cap, { timeout: 1500 }).toHaveValue(64);
  await cap.fill('72');
  const target = savedTarget();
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
  const model = modelId();
  await model.fill('');
  await userEvent.type(model, 'openai:chat:gpt-6-luna');
  const target = savedTarget();
  expect(target.config.max_completion_tokens).toBe(64);
  await page.getByLabelText('Vertex AI API').selectOptions('responses');
  expect(savedConfig().max_output_tokens).toBe(64);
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
    await modelId().fill(id);
    await expect
      .element(error, { timeout: 1500 })
      .toHaveTextContent('Max output tokens must be an integer of at least 16');
    await openAdvanced();
    const cap = maxOutputTokens();
    await expect.element(cap).toHaveValue(0);
    await cap.fill('16');
    await expect.element(error).toBeEmptyDOMElement();
    expect(savedTarget()).toEqual({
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
  await openAdvanced();
  const cap = page.getByRole('spinbutton', { name: /Max (Output )?Tokens/ });
  await cap.fill('64');
  await modelId().fill(id);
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
    await modelId().fill('openai:responses:gpt-6-luna');
    await openAdvanced();
    const cap = maxOutputTokens();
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
    await modelId().fill(id);
    await openAdvanced();
    await expect
      .element(page.getByRole('spinbutton', { name: 'Max Tokens' }), { timeout: 1500 })
      .toHaveValue(expected);
    await page.getByLabelText('Vertex AI API').selectOptions('responses');
    await modelId().fill('gpt-6-luna');
    expect(savedConfig().max_output_tokens).toBe(expected);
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
    await modelId().fill(id);
    await openAdvanced();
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
    await modelId().fill(id);
    await openAdvanced();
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
    const model = modelId();
    await model.fill('vertex:responses:gpt-6-luna');
    await openAdvanced();
    const cap = maxOutputTokens();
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
    await replaceModel(destination, input, model);
    await expect.element(model).toHaveValue(destination);
    const saved = savedTarget();
    expect(saved.id).toBe(destination);
    expect(saved.config).not.toHaveProperty('max_tokens');
    if (clear) {
      expect(saved.config).not.toHaveProperty('max_output_tokens');
      expect(saved.config.passthrough).not.toHaveProperty('max_output_tokens');
      await expect.element(maxOutputTokens()).toHaveValue(null);
    } else if ('passthrough' in config) {
      expect(saved.config.passthrough.max_output_tokens).toBe(64);
    } else {
      expect(saved.config.max_output_tokens).toBe(64);
      await expect.element(maxOutputTokens()).toHaveValue(64);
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
    const model = modelId();
    await model.fill('openai:chat:gpt-5-mini');
    await model.click();
    await userEvent.keyboard('{End}' + '{ArrowLeft}'.repeat('-mini'.length));
    await userEvent.keyboard('.6');
    const expected = 'openai:chat:gpt-5.6-mini';
    await expect.element(model, { timeout: 1500 }).toHaveValue(expected);
    const input = model.element() as HTMLInputElement;
    expect(input.selectionStart).toBe(expected.indexOf('-mini'));
    expect(input.selectionEnd).toBe(expected.indexOf('-mini'));
    expect(savedTarget().id).toBe(expected);
    await openAdvanced();
    await expect.element(maxTokens()).toHaveValue(64);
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
    const model = modelId();
    if (!remounted) {
      await model.fill('openai:chat:gpt-6-luna');
    }
    await model.fill('openai:chat');
    await openAdvanced();
    await maxTokens().fill('80');
    const saved = savedTarget();
    expect(saved.id).toBe('openai:chat');
    expect(saved.config.max_tokens).toBe(80);
  },
);

it('uses the default bare Chat model after shortening an external ID in the Vertex editor', async () => {
  renderEditor({ id: 'vertex:gemini-3.8-flash', config: { maxOutputTokens: 64 } }, false, 'eval');
  const model = modelId();
  await model.fill('openai:chat:gpt-6-luna');
  await openAdvanced();
  const cap = maxTokens();
  await cap.fill('32');
  await model.fill('openai:chat:gpt-4.1');
  await cap.fill('64');
  await model.fill('openai:chat');
  await cap.fill('72');
  expect(savedConfig().max_completion_tokens).toBe(72);
});

it('retains the source cap while typing an unrecognized external prefix in the Vertex editor', async () => {
  renderEditor({ id: 'vertex:gemini-3.8-flash', config: { maxOutputTokens: 64 } }, false, 'eval');
  const model = modelId();
  await model.fill('openai:chat:gpt-6-luna');
  await openAdvanced();
  const cap = maxTokens();
  await cap.fill('32');
  await model.fill('openai:cha');
  await expect.element(cap).toHaveValue(32);
  await cap.fill('72');
  await model.fill('openai:chat');
  expect(savedConfig().max_completion_tokens).toBe(72);
});

it('transfers the displayed external reasoning cap after the Vertex editor remounts', async () => {
  renderEditor(
    { id: 'openai:chat:o3', config: { max_tokens: 16, max_completion_tokens: 48 } },
    false,
    'eval',
    'vertex',
  );
  await openAdvanced();
  await expect.element(maxTokens()).toHaveValue(48);
  await modelId().fill('openai:responses:gpt-6-luna');
  expect(savedConfig().max_output_tokens).toBe(48);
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
  await modelId().fill('openai:responses:gpt-6-luna');
  const retained = savedTarget();
  expect(retained.config.max_output_tokens).toBe(64);
  unmount();
  renderEditor(retained, false, 'redteam', 'vertex');
  const model = modelId();
  await model.fill('');
  await userEvent.type(model, 'openai:chat:gpt-6-luna');
  const saved = savedTarget();
  expect(saved.config.max_completion_tokens).toBe(64);
  await openAdvanced();
  await expect.element(maxTokens()).toHaveValue(64);
});

it('edits the Azure Astra completion cap instead of an ignored raw cap', async () => {
  renderEditor(
    { id: 'vertex:claude-sonnet-5-5', config: { passthrough: { max_tokens: 32 } } },
    false,
    'eval',
  );
  await modelId().fill('azure:chat:gpt-6-astra');
  await openAdvanced();
  await maxTokens().fill('72');
  const saved = savedTarget();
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
    const model = modelId();
    await model.fill(`${family}:chat:gpt-6-luna`);
    await model.fill(`${family}:chat:gpt-5`);
    await openAdvanced();
    await maxTokens().fill(clear ? '' : '80');
    const saved = savedTarget();
    expect(saved.config).toEqual(clear ? {} : { max_tokens: 80 });
    unmount();
    renderEditor(saved, false, 'eval');
    await openAdvanced();
    const reopened = maxTokens();
    await expect.element(reopened).toHaveValue(clear ? null : 80);
    await reopened.fill('90');
    expect(savedConfig()).toEqual({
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
  await modelId().fill('openai:chat:gpt-4.1');
  await openAdvanced();
  await maxTokens().fill('64');
  const retained = savedTarget();
  unmount();
  renderEditor(retained, false, 'redteam', 'vertex');
  await openAdvanced();
  await maxTokens().fill('');
  await modelId().fill('openai:chat:gpt-6-luna');
  expect(savedConfig()).toEqual({});
  await expect.element(maxTokens()).toHaveValue(null);
});

it('clears an imported dormant Responses cap after editing and remounting GPT-6 Chat', async () => {
  renderEditor(
    { id: 'vertex:claude-sonnet-5-5', config: { max_output_tokens: 32 } },
    false,
    'redteam',
  );
  await modelId().fill('openai:chat:gpt-6-luna');
  await openAdvanced();
  await maxTokens().fill('64');
  const retained = savedTarget();
  unmount();
  renderEditor(retained, false, 'redteam', 'vertex');
  await openAdvanced();
  await maxTokens().fill('');
  await modelId().fill('openai:responses:gpt-6-luna');
  expect(savedConfig()).toEqual({});
  await expect.element(maxOutputTokens()).toHaveValue(null);
});

it.each(['openai', 'azure'])(
  'saves and reopens an edited native %s raw fallback in the actual provider dialog',
  async (family) => {
    renderSavedProvider({
      id: 'vertex:claude-sonnet-5-5',
      label: 'Raw fallback',
      config: { passthrough: { max_tokens: 32, seed: 7 } },
    });
    await editProvider('Raw fallback');
    await modelId().fill(`${family}:chat:gpt-6-luna`);
    await openAdvanced();
    await expect.element(maxTokens()).toHaveValue(32);
    await maxTokens().fill('72');
    await saveButton().click();
    expect(savedConfig()).toEqual({
      max_completion_tokens: 72,
      passthrough: { max_tokens: 32, seed: 7 },
    });
    await editProvider('Raw fallback');
    await openAdvanced();
    await expect.element(maxTokens()).toHaveValue(72);
    await maxTokens().fill('90');
    await saveButton().click();
    expect(savedConfig()).toEqual({
      max_completion_tokens: 90,
      passthrough: { max_tokens: 32, seed: 7 },
    });
    await editProvider('Raw fallback');
    await openAdvanced();
    await maxTokens().fill('');
    await saveButton().click();
    expect(savedConfig()).toEqual({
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
    const env = { OPENAI_API_BASE_URL: 'https://compat.example/v1' };
    renderSavedProvider({
      id: 'vertex:claude-sonnet-5-5',
      label: 'Chat cap',
      env,
      config: { ...config, max_tokens: 64 },
    });
    await editProvider('Chat cap');
    const model = modelId();
    await model.fill('openai:chat:gpt-6-luna');
    await model.fill(id);
    await saveButton().click();
    expect(savedTarget()).toEqual({
      id,
      label: 'Chat cap',
      env,
      config: { ...config, max_completion_tokens: 64 },
    });
    await editProvider('Chat cap');
    await openAdvanced();
    const cap = maxTokens();
    expect(inputValue(cap)).toBe('64');
    await cap.fill('80');
    await saveButton().click();
    expect(savedConfig()).toEqual({
      ...config,
      max_completion_tokens: 80,
    });
    await editProvider('Chat cap');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('80');
    await maxTokens().fill('');
    await saveButton().click();
    expect(savedConfig()).toEqual(config);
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
    await modelId().fill(external);
    const retained = savedTarget();
    unmount();
    renderEditor(retained, false, 'redteam', 'vertex');
    await openAdvanced();
    await maxTokens().fill('');
    expect(savedConfig()).toEqual(siblings);
    await modelId().fill(destination);
    expect(savedConfig()).toEqual(siblings);
  },
);

it.each([
  'bedrock:responses:openai.gpt-6-luna',
  'bedrock:openai.gpt-6-luna',
  'bedrock:completion:openai.gpt-6-luna',
  'bedrock:converse:openai.gpt-6-luna',
])('saves and reopens the existing output cap for unclassified destination %s', async (id) => {
  const config = { max_tokens: 64, max_output_tokens: 128, region: 'us-east-1', temperature: 0.25 };
  renderSavedProvider({ id: 'vertex:claude-sonnet-5-5', label: 'Existing cap', config });
  await editProvider('Existing cap');
  await modelId().fill(id);
  await saveButton().click();
  expect(savedTarget()).toEqual({
    id,
    label: 'Existing cap',
    config,
  });
  await editProvider('Existing cap');
  await openAdvanced();
  expect(inputValue(maxOutputTokens())).toBe('128');
});

it.each([
  { source: 'undefined', method: 'paste' },
  { source: 'null', method: 'paste' },
  { source: 'undefined', method: 'type' },
])(
  'preserves a dormant native cap when the $source source returns by $method',
  async ({ source, method }) => {
    const config = {
      // Claude honors generationConfig directly. Only Gemini reads its
      // GenerateContent passthrough, so this cap stays dormant until the return.
      passthrough: { generationConfig: { maxOutputTokens: 64, topP: 0.8 } },
      temperature: 0.2,
      ...(source === 'null' ? { max_tokens: null, max_output_tokens: null } : {}),
    };
    renderEditor({ id: 'vertex:claude-sonnet-5-5', config }, false, 'redteam');
    const model = modelId();
    await model.fill('openai:responses:gpt-6-luna');
    await replaceModel('vertex:gemini-3.8-flash', method, model);
    await userEvent.tab();
    expect(savedConfig()).toEqual(config);
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('64');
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
    const known = 'openai:chat:gpt-5';
    const unknown = 'openai:openai/gpt-5';
    const config = { max_completion_tokens: 64, temperature: 0.25, seed: 7 };
    const env = { OPENAI_API_BASE_URL: 'https://compat.example/v1' };
    renderSavedProvider({ id: imported ? unknown : known, label: 'Namespace cap', env, config });
    await editProvider('Namespace cap');
    const destination = imported ? known : explicit ? 'openai:chat:openai/gpt-5' : unknown;
    await replaceModel(destination, method);
    await saveButton().click();
    expect(savedTarget()).toEqual({
      id: destination,
      label: 'Namespace cap',
      env,
      config: imported || explicit ? config : { ...config, max_tokens: 64 },
    });
    await editProvider('Namespace cap');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('64');
    if (!imported && !explicit) {
      await modelId().fill(known);
      await saveButton().click();
      expect(savedTarget()).toEqual({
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
    const config = {
      max_completion_tokens: 64,
      ...(raw === undefined ? {} : { passthrough: { max_completion_tokens: raw } }),
    };
    renderSavedProvider({ id, label: 'Validate cap', config });
    await editProvider('Validate cap');
    await openAdvanced();
    await maxTokens().fill(String(value));
    await saveButton().click();
    expect(savedConfig()).toEqual(reject ? config : { ...config, max_completion_tokens: value });
    if (reject) {
      await expect.element(saveButton()).toBeDisabled();
      expect(inputValue(maxTokens())).toBe(String(value));
    } else {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    }
  },
);

it.each([null, '{{ token_budget }}', 1.5, Infinity, NaN])(
  'preserves the existing allowed normal completion value %s on Save',
  async (value) => {
    const config = { max_completion_tokens: value };
    renderSavedProvider({ id: 'openai:chat:gpt-5', label: 'Optional cap', config });
    await editProvider('Optional cap');
    await saveButton().click();
    expect(savedConfig()).toEqual(JSON.parse(JSON.stringify(config)));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  },
);

it.each([
  'openai:chat:gpt-6-luna',
  'azure:chat:gpt-6-luna',
  'anthropic:messages:claude-sonnet-5-5',
])('clears a naturally produced native cap after saving and reopening as %s', async (external) => {
  const siblings = {
    temperature: 0.25,
    generationConfig: { temperature: 0.4 },
    passthrough: { seed: 7 },
  };
  renderSavedProvider({
    id: 'vertex:gemini-3.8-flash',
    label: 'Reopened native cap',
    config: siblings,
  });
  await editProvider('Reopened native cap');
  await openAdvanced();
  await maxTokens().fill('80');
  await modelId().fill(external);
  await saveButton().click();
  expect(savedConfig()).toEqual({
    ...siblings,
    maxOutputTokens: 80,
    [external.startsWith('anthropic:') ? 'max_tokens' : 'max_completion_tokens']: 80,
  });
  await editProvider('Reopened native cap');
  await openAdvanced();
  expect(inputValue(maxTokens())).toBe('80');
  await maxTokens().fill('');
  await saveButton().click();
  expect(savedConfig()).toEqual(siblings);
  await editProvider('Reopened native cap');
  await modelId().fill('vertex:gemini-3.8-flash');
  await saveButton().click();
  expect(savedConfig()).toEqual(siblings);
  await editProvider('Reopened native cap');
  await openAdvanced();
  expect(inputValue(maxTokens())).toBe('');
});

it.each(['openai:openai/gpt-5', 'openai:chat:openai/gpt-5'])(
  'clears a naturally entered cap after saving the namespaced ID %s',
  async (destination) => {
    const config = { temperature: 0.25, seed: 7 };
    const env = { OPENAI_API_BASE_URL: 'https://compat.example/v1' };
    renderSavedProvider({
      id: 'openai:chat:gpt-5',
      label: 'Clear namespace cap',
      config,
      env,
    });
    await editProvider('Clear namespace cap');
    await openAdvanced();
    await maxTokens().fill('80');
    await modelId().fill(destination);
    await saveButton().click();
    expect(savedConfig()).toEqual({
      ...config,
      max_completion_tokens: 80,
      ...(destination === 'openai:openai/gpt-5' ? { max_tokens: 80 } : {}),
    });
    await editProvider('Clear namespace cap');
    await openAdvanced();
    await maxTokens().fill('');
    await saveButton().click();
    expect(savedTarget()).toEqual({
      id: destination,
      label: 'Clear namespace cap',
      config,
      env,
    });
    await editProvider('Clear namespace cap');
    await modelId().fill('openai:chat:gpt-5');
    await saveButton().click();
    expect(savedConfig()).toEqual(config);
    await editProvider('Clear namespace cap');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('');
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
    const env = openRouter ? { OPENAI_API_BASE_URL: 'https://openrouter.ai/api/v1' } : {};
    const config = { max_completion_tokens: null, max_tokens: 32, temperature: 0.25, seed: 7 };
    renderSavedProvider({
      id: 'openai:chat:gpt-6-luna',
      label: 'Explicit null cap',
      config,
      env,
    });
    await editProvider('Explicit null cap');
    await replaceModel('openai:chat:gpt-6-sol', method);
    await saveButton().click();
    expect(savedTarget()).toEqual({
      id: 'openai:chat:gpt-6-sol',
      label: 'Explicit null cap',
      env,
      config: { max_completion_tokens: null, temperature: 0.25, seed: 7 },
    });
    await editProvider('Explicit null cap');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('');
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
  await openAdvanced();
  await maxOutputTokens().fill('');
  expect(savedConfig()).toEqual(siblings);
});

it.each([
  { layer: 'nested', method: 'paste' },
  { layer: 'nested', method: 'type' },
  { layer: 'top', method: 'paste' },
  { layer: 'top', method: 'type' },
])(
  'saves an edited $layer native cap through Claude and Responses by $method',
  async ({ layer, method }) => {
    const initialConfig = {
      projectId: 'fixture-project',
      region: 'global',
      temperature: 0.25,
      ...(layer === 'nested'
        ? { generationConfig: { maxOutputTokens: 32, topP: 0.8 } }
        : { maxOutputTokens: 32 }),
    };
    renderSavedProvider({
      id: 'vertex:gemini-3.8-flash',
      label: 'Native family cap',
      config: initialConfig,
    });
    await editProvider('Native family cap');
    await openAdvanced();
    await maxTokens().fill('64');
    await replaceModel('vertex:claude-sonnet-4-5-latest', method);
    await saveButton().click();
    expect(savedConfig()).toEqual({
      projectId: 'fixture-project',
      region: 'global',
      temperature: 0.25,
      ...(layer === 'nested'
        ? {
            generationConfig: { maxOutputTokens: 64, topP: 0.8 },
          }
        : { maxOutputTokens: 64 }),
    });
    await editProvider('Native family cap');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('64');
    await page.getByLabelText('Vertex AI API').selectOptions('responses');
    await modelId().fill('gpt-6-luna');
    await saveButton().click();
    expect(savedTarget()).toEqual({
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
    await editProvider('Native family cap');
    await openAdvanced();
    expect(inputValue(maxOutputTokens())).toBe('64');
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
    const config = {
      projectId: 'fixture-project',
      region: 'us-east5',
      temperature: 0.25,
      ...(destination === 'chat-bison'
        ? { generationConfig: { maxOutputTokens: 64, topP: 0.8 } }
        : { passthrough: { generationConfig: { maxOutputTokens: 64, topP: 0.8 }, seed: 7 } }),
    };
    renderSavedProvider({ id: 'vertex:gemini-3.8-flash', label: 'Native destination cap', config });
    await editProvider('Native destination cap');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('64');
    await replaceModel(`vertex:${destination}`, method);
    await saveButton().click();
    expect(savedTarget()).toEqual({
      id: `vertex:${destination}`,
      label: 'Native destination cap',
      config: { ...config, maxOutputTokens: 64 },
    });
    await editProvider('Native destination cap');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('64');
    await page.getByLabelText('Vertex AI API').selectOptions('responses');
    await modelId().fill('gpt-6-luna');
    await saveButton().click();
    expect(savedTarget()).toEqual({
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
  const siblings = { temperature: 0.25, generationConfig: { temperature: 0.4 } };
  renderSavedProvider({
    id: 'vertex:gemini-3.8-flash',
    label: 'Google owner cap',
    config: siblings,
  });
  await editProvider('Google owner cap');
  await openAdvanced();
  await maxTokens().fill('64');
  await modelId().fill(destination);
  await saveButton().click();
  expect(savedConfig()).toEqual({
    ...siblings,
    maxOutputTokens: 64,
  });
  await editProvider('Google owner cap');
  await openAdvanced();
  expect(inputValue(maxTokens())).toBe('64');
  await maxTokens().fill('128');
  await saveButton().click();
  expect(savedConfig()).toEqual({
    ...siblings,
    maxOutputTokens: 128,
  });
  await editProvider('Google owner cap');
  await openAdvanced();
  expect(inputValue(maxTokens())).toBe('128');
  await maxTokens().fill('');
  await saveButton().click();
  expect(savedConfig()).toEqual(siblings);
});

it.each([
  { destination: 'openai:chat:gpt-6-luna', method: 'paste', key: 'max_completion_tokens' },
  { destination: 'openai:chat:gpt-6-luna', method: 'type', key: 'max_completion_tokens' },
  { destination: 'openai:responses:gpt-6-luna', method: 'paste', key: 'max_output_tokens' },
  { destination: 'openai:responses:gpt-6-luna', method: 'type', key: 'max_output_tokens' },
])(
  'keeps a reopened Google edit when switching to $destination by $method',
  async ({ destination, method, key }) => {
    const env = {
      GOOGLE_API_HOST: 'google.example',
      OPENAI_API_BASE_URL: 'https://compat.example/v1',
    };
    renderSavedProvider({
      id: 'google:gemini-3.8-flash',
      label: 'Google onward cap',
      env,
      config: { maxOutputTokens: 64, temperature: 0.25 },
    });
    await editProvider('Google onward cap');
    await openAdvanced();
    await maxTokens().fill('128');
    await saveButton().click();
    expect(savedConfig()).toEqual({
      maxOutputTokens: 128,
      temperature: 0.25,
    });
    await editProvider('Google onward cap');
    await replaceModel(destination, method);
    await saveButton().click();
    expect(savedTarget()).toEqual({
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
  await modelId().fill(id);
  await openAdvanced();
  await expect.element(maxTokens()).toHaveValue(64);
  expect(savedTarget()).toEqual({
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
    await openAdvanced();
    const cap = maxTokens();
    expect(inputValue(cap)).toBe('64');
    await cap.fill('128');
    expect(savedConfig()).toEqual(edited);
    await cap.fill('');
    await userEvent.tab();
    expect(savedConfig()).toEqual(cleared);
  },
);

it.each([0, -1])('keeps the existing positive rule on the visible Google cap %s', async (value) => {
  const config = { maxOutputTokens: 64, max_tokens: 64 };
  renderSavedProvider({ id: 'google:gemini-3.8-flash', label: 'Google validation', config });
  await editProvider('Google validation');
  await openAdvanced();
  await maxTokens().fill(String(value));
  await saveButton().click();
  expect(savedConfig()).toEqual(config);
  await expect.element(saveButton()).toBeDisabled();
});

it.each([
  { value: 64, raw: -1 },
  { value: null, raw: undefined },
  { value: '{{ limit }}', raw: undefined },
])(
  'preserves allowed Google value $value independently of dormant raw $raw',
  async ({ value, raw }) => {
    const config = { maxOutputTokens: value, ...(raw === undefined ? {} : { max_tokens: raw }) };
    renderSavedProvider({ id: 'google:gemini-3.8-flash', label: 'Allowed Google cap', config });
    await editProvider('Allowed Google cap');
    await saveButton().click();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(savedConfig()).toEqual(config);
  },
);

it('preserves an explicit custom editor choice for a known Google ID', async () => {
  renderEditor(
    { id: 'google:gemini-3.8-flash', config: { maxOutputTokens: -1 } },
    true,
    'eval',
    'custom',
  );
  await expect.element(maxTokens()).not.toBeInTheDocument();
  expect(page.getByTestId('validation-error').element().textContent).toBe('');
});

it.each(['paste', 'type'])(
  'keeps the native owner after a saved Google to Vertex %s change',
  async (method) => {
    const siblings = { temperature: 0.25, seed: 7, projectId: 'fixture-project', region: 'global' };
    renderSavedProvider({
      id: 'google:gemini-3.8-flash',
      label: 'Native destination',
      config: { ...siblings, maxOutputTokens: 128 },
    });
    await editProvider('Native destination');
    await saveButton().click();
    await editProvider('Native destination');
    await replaceModel('vertex:gemini-3.8-flash', method);
    await saveButton().click();
    expect(savedConfig()).toEqual({
      ...siblings,
      maxOutputTokens: 128,
    });
    await editProvider('Native destination');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('128');
    await maxTokens().fill('160');
    await saveButton().click();
    expect(savedConfig()).toEqual({
      ...siblings,
      maxOutputTokens: 160,
    });
    await editProvider('Native destination');
    await openAdvanced();
    await maxTokens().fill('');
    await saveButton().click();
    expect(savedConfig()).toEqual(siblings);
  },
);

it.each(['paste', 'type'])(
  'saves supported native null after a plain Google to Vertex %s change',
  async (method) => {
    const config = { maxOutputTokens: null, temperature: 0.25 };
    renderSavedProvider({
      id: 'google:gemini-3.8-flash',
      label: 'Native null',
      config,
    });
    await editProvider('Native null');
    await replaceModel('vertex:gemini-3.8-flash', method);
    await saveButton().click();
    expect(savedTarget()).toEqual({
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
    const config = { maxOutputTokens: value, temperature: 0.25, seed: 7 };
    renderSavedProvider({
      id: source,
      label: 'Uncapped source',
      config,
    });
    await editProvider('Uncapped source');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('');
    await replaceModel('google:gemini-3.8-flash', method);
    await saveButton().click();
    expect(savedTarget()).toEqual({
      id: 'google:gemini-3.8-flash',
      label: 'Uncapped source',
      config,
    });
    await editProvider('Uncapped source');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe(value === null ? '' : String(value));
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
    await modelId().fill('vertex:gemini-3.8-flash');
    expect(page.getByTestId('validation-error').element().textContent).toBe(
      valid ? '' : 'Max tokens must be greater than 0 and a whole number',
    );
    expect(savedConfig()).toEqual({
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
    await modelId().fill('vertex:gemini-3.8-flash');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe(nested ? '32' : '128');
    await maxTokens().fill('160');
    expect(savedConfig()).toEqual(
      nested
        ? {
            maxOutputTokens: 128,
            generationConfig: { ...generationConfig, maxOutputTokens: 160 },
            seed: 7,
          }
        : { maxOutputTokens: 160, seed: 7 },
    );
    await maxTokens().fill('');
    expect(savedConfig()).toEqual(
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
    const config = {
      maxOutputTokens: 128,
      generationConfig: { maxOutputTokens: 64, topP: 0.8 },
      seed: 7,
    };
    renderSavedProvider({
      id: 'google:gemini-3.8-flash',
      label: 'Prompt fallback',
      config: { ...config, ...(legacy && { max_tokens: 32 }) },
    });
    await editProvider('Prompt fallback');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('64');
    await replaceModel('google:gemini-4-argon', method);
    await saveButton().click();
    expect(savedTarget()).toEqual({
      id: 'google:gemini-4-argon',
      label: 'Prompt fallback',
      config,
    });
    await editProvider('Prompt fallback');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('64');
  },
);

it('clears a typed native fallback before saving an onward OpenAI provider', async () => {
  const generationConfig = { maxOutputTokens: 64, topP: 0.8 };
  renderSavedProvider({
    id: 'google:gemini-3.8-flash',
    label: 'Onward fallback',
    config: { maxOutputTokens: 128, generationConfig, seed: 7 },
  });
  await editProvider('Onward fallback');
  const model = modelId();
  await model.fill('');
  await userEvent.type(model, 'openai:chat:gpt-6-luna');
  await saveButton().click();
  expect(savedConfig()).toEqual({
    maxOutputTokens: 128,
    generationConfig,
    seed: 7,
    max_completion_tokens: 64,
  });
  await editProvider('Onward fallback');
  await openAdvanced();
  await maxTokens().fill('');
  await saveButton().click();
  expect(savedConfig()).toEqual({ generationConfig, seed: 7 });
});

it.each(['paste', 'type'])(
  'saves a same-family Vertex %s edit without inventing a prompt fallback',
  async (method) => {
    const config = {
      projectId: 'fixture-project',
      region: 'global',
      seed: 7,
      generationConfig: { maxOutputTokens: 64, topP: 0.8 },
    };
    renderSavedProvider({
      id: 'vertex:gemini-3.8-flash',
      label: 'Native draft cap',
      config,
    });
    await editProvider('Native draft cap');
    await replaceModel('vertex:chat:gemini-4-argon', method);
    await saveButton().click();
    expect(savedTarget()).toEqual({
      id: 'vertex:chat:gemini-4-argon',
      label: 'Native draft cap',
      config,
    });
    await editProvider('Native draft cap');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('64');
  },
);

it.each([
  { top: 128, method: 'paste' },
  { top: 128, method: 'type' },
  { top: undefined, method: 'paste' },
  { top: undefined, method: 'type' },
])('saves Google fallback $top after a $method native Vertex draft', async ({ top, method }) => {
  const config = {
    ...(top !== undefined && { maxOutputTokens: top }),
    generationConfig: { maxOutputTokens: 64, topP: 0.8 },
    seed: 7,
    projectId: 'fixture-project',
    region: 'global',
  };
  renderSavedProvider({ id: 'google:gemini-3.8-flash', label: 'Foundation native draft', config });
  await editProvider('Foundation native draft');
  await openAdvanced();
  expect(inputValue(maxTokens())).toBe('64');
  await replaceModel('vertex:gemini-4-argon', method);
  await saveButton().click();
  expect(savedTarget()).toEqual({
    id: 'vertex:gemini-4-argon',
    label: 'Foundation native draft',
    config,
  });
  await editProvider('Foundation native draft');
  await openAdvanced();
  expect(inputValue(maxTokens())).toBe('64');
});

it('saves and reopens a completed Foundation native-other draft after blur', async () => {
  const config = {
    generationConfig: { maxOutputTokens: 64, topP: 0.8 },
    seed: 7,
    projectId: 'fixture-project',
    region: 'global',
  };
  renderSavedProvider({ id: 'google:gemini-3.8-flash', label: 'Completed native draft', config });
  await editProvider('Completed native draft');
  const model = modelId();
  await model.fill('');
  await userEvent.type(model, 'vertex:chat-bison');
  await saveButton().click();
  expect(savedTarget()).toEqual({
    id: 'vertex:chat-bison',
    label: 'Completed native draft',
    config: { ...config, maxOutputTokens: 64 },
  });
  await editProvider('Completed native draft');
  await openAdvanced();
  expect(inputValue(maxTokens())).toBe('64');
});

it.each([128, undefined])(
  'saves Google fallback %s after blurring an incomplete Vertex namespace',
  async (top) => {
    const config = {
      ...(top !== undefined && { maxOutputTokens: top }),
      generationConfig: { maxOutputTokens: 64, topP: 0.8 },
      seed: 7,
    };
    renderSavedProvider({
      id: 'google:gemini-3.8-flash',
      label: 'Interrupted native draft',
      config,
    });
    await editProvider('Interrupted native draft');
    const model = modelId();
    await model.fill('');
    await userEvent.type(model, 'vertex:');
    await userEvent.tab();
    await model.click();
    await userEvent.keyboard('{End}gemini-4-argon');
    await saveButton().click();
    expect(savedTarget()).toEqual({
      id: 'vertex:gemini-4-argon',
      label: 'Interrupted native draft',
      config,
    });
    await editProvider('Interrupted native draft');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('64');
  },
);

it.each([
  { capValue: { toString: null }, displayed: '' },
  { capValue: 64.5, displayed: '64.5' },
])('recovers an invalid imported Google cap ($capValue)', async ({ capValue, displayed }) => {
  const initial = {
    id: 'google:gemini-3.8-flash',
    label: 'Imported native cap',
    config: { maxOutputTokens: capValue, seed: 7 },
  };
  renderSavedProvider(initial);
  await editProvider('Imported native cap');
  await openAdvanced();
  const cap = maxTokens();
  expect(inputValue(cap)).toBe(displayed);
  const save = saveButton();
  await save.click();
  expect((save.element() as HTMLButtonElement).disabled).toBe(true);
  expect(savedTarget()).toEqual(initial);
  await cap.fill('80');
  await save.click();
  expect(savedTarget()).toEqual({
    ...initial,
    config: { maxOutputTokens: 80, seed: 7 },
  });
  await editProvider('Imported native cap');
  await openAdvanced();
  expect(inputValue(maxTokens())).toBe('80');
});

it.each(['v', 'vertex:', 'vertex:g', 'vertex:gemini-4-argon'])(
  'edits the retained native cap while the Foundation model ID is %s',
  async (prefix) => {
    const config = {
      maxOutputTokens: 128,
      generationConfig: { maxOutputTokens: 64, topP: 0.8 },
      seed: 7,
    };
    renderSavedProvider({ id: 'google:gemini-3.8-flash', label: 'Native draft owner', config });
    await editProvider('Native draft owner');
    await openAdvanced();
    const cap = maxTokens();
    expect(inputValue(cap)).toBe('64');
    const model = modelId();
    const destination = 'vertex:gemini-4-argon';
    await model.fill('');
    await userEvent.type(model, prefix);
    await cap.fill('');
    await userEvent.type(cap, '72');
    await model.click();
    await userEvent.keyboard(`{End}${destination.slice(prefix.length)}`);
    await saveButton().click();
    expect(savedTarget()).toEqual({
      id: destination,
      label: 'Native draft owner',
      config: { ...config, generationConfig: { maxOutputTokens: 72, topP: 0.8 } },
    });
    await editProvider('Native draft owner');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('72');
  },
);

it.each([false, true])(
  'saves native Chat layers after typing with an intermediate alias blur=%s',
  async (blur) => {
    const config = { generationConfig: { maxOutputTokens: 64, topP: 0.8 } };
    renderSavedProvider({ id: 'vertex:gemini-3.8-flash', label: 'Native Chat prefix', config });
    await editProvider('Native Chat prefix');
    const model = modelId();
    await model.fill('');
    await userEvent.type(model, 'vertex:chat:');
    if (blur) {
      await userEvent.tab();
      await model.click();
      await userEvent.keyboard('{End}');
    }
    await userEvent.type(model, 'gemini-3.8-flash');
    await saveButton().click();
    expect(savedTarget()).toEqual({
      id: 'vertex:chat:gemini-3.8-flash',
      label: 'Native Chat prefix',
      config,
    });
    await editProvider('Native Chat prefix');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('64');
  },
);

it('saves the draft origin after an optional Chat selector without its final colon', async () => {
  const config = { generationConfig: { maxOutputTokens: 64, topP: 0.8 } };
  renderSavedProvider({ id: 'vertex:gemini-3.8-flash', label: 'Chat draft origin', config });
  await editProvider('Chat draft origin');
  const model = modelId();
  await model.fill('');
  await userEvent.type(model, 'vertex:chat');
  await userEvent.tab();
  await model.click();
  await userEvent.keyboard('{End}:gemini-4-argon');
  await saveButton().click();
  expect(savedTarget()).toEqual({
    id: 'vertex:chat:gemini-4-argon',
    label: 'Chat draft origin',
    config,
  });
  await editProvider('Chat draft origin');
  await openAdvanced();
  expect(inputValue(maxTokens())).toBe('64');
});

it.each(['paste', 'type'])(
  'saves the wrapped Live draft origin through Claude by %s',
  async (method) => {
    const id = 'vertex:gemini-3.8-flash';
    const config = { maxOutputTokens: 128, generationConfig: { maxOutputTokens: 64, topP: 0.8 } };
    renderSavedProvider({ id, label: 'Live draft origin', config });
    await editProvider('Live draft origin');
    const model = modelId();
    await replaceModel('google:live:gemini-3.8-live', method, model);
    await userEvent.tab();
    await model.fill(id);
    await userEvent.tab();
    await model.fill('vertex:claude-sonnet-5-5');
    await saveButton().click();
    expect(savedTarget()).toEqual({
      id: 'vertex:claude-sonnet-5-5',
      label: 'Live draft origin',
      config,
    });
    await editProvider('Live draft origin');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('64');
  },
);

it.each(['paste', 'type'])(
  'saves the ordinary draft origin without activating a dormant cap by %s',
  async (method) => {
    const config = { omitDefaults: true, max_completion_tokens: 64 };
    renderSavedProvider({ id: 'openai:chat:gpt-4.1', label: 'Ordinary draft origin', config });
    await editProvider('Ordinary draft origin');
    await replaceModel('openai:chat:gpt-4.1-mini', method);
    await saveButton().click();
    expect(savedTarget()).toEqual({
      id: 'openai:chat:gpt-4.1-mini',
      label: 'Ordinary draft origin',
      config,
    });
    await editProvider('Ordinary draft origin');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('');
  },
);

it.each(['paste', 'type'])(
  'saves the ordinary draft origin into the selected native layer by %s',
  async (method) => {
    renderSavedProvider({
      id: 'openai:chat:gpt-4.1',
      label: 'Native owner from ordinary',
      config: {
        max_tokens: 32,
        maxOutputTokens: 128,
        generationConfig: { maxOutputTokens: 64 },
      },
    });
    await editProvider('Native owner from ordinary');
    await replaceModel('vertex:gemini-3.8-flash', method);
    await saveButton().click();
    expect(savedTarget()).toEqual({
      id: 'vertex:gemini-3.8-flash',
      label: 'Native owner from ordinary',
      config: { maxOutputTokens: 128, generationConfig: { maxOutputTokens: 32 } },
    });
    await editProvider('Native owner from ordinary');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('32');
  },
);

it.each(['paste', 'type'])(
  'saves a configured native-other cap from the draft origin by %s',
  async (method) => {
    const config = { maxOutputTokens: 128, generationConfig: { maxOutputTokens: 64 } };
    renderSavedProvider({
      id: 'google:gemini-3.8-flash',
      label: 'Configured other draft origin',
      config,
    });
    await editProvider('Configured other draft origin');
    await replaceModel('vertex:chat-bison', method);
    await saveButton().click();
    expect(savedTarget()).toEqual({
      id: 'vertex:chat-bison',
      label: 'Configured other draft origin',
      config,
    });
    await editProvider('Configured other draft origin');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('128');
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
    const model = modelId();
    const destination = same ? id : 'vertex:claude-sonnet-5-5';
    await model.fill('');
    await userEvent.type(model, destination);
    await userEvent.tab();
    const saved = savedTarget();
    expect(saved).toEqual({ id: destination, config });
    unmount();
    renderEditor(saved, false, 'redteam', 'google');
    await openAdvanced();
    const cap = page.getByLabelText(same ? 'Max Output Tokens' : 'Max Tokens');
    expect(inputValue(cap)).toBe(same ? '' : '64');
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
    const initial = {
      id: `${wrapped ? 'vertex' : 'google'}:gemini-3.8-flash`,
      label: 'Unknown draft origin',
      config: { maxOutputTokens: 128, generationConfig: { maxOutputTokens: 64, topP: 0.8 } },
    };
    renderSavedProvider(initial);
    await editProvider('Unknown draft origin');
    const model = modelId();
    await model.fill('');
    await userEvent.type(model, 'anthropic:messages:claude-sonnet-5-5');
    await userEvent.keyboard('{Enter}');
    expect(savedTarget()).toEqual(initial);
    const save = saveButton();
    if (keyboard) {
      for (let i = 0; i < 60 && document.activeElement !== save.element(); i++) {
        await userEvent.tab();
      }
      expect(document.activeElement).toBe(save.element());
      await userEvent.keyboard('{Enter}');
    } else {
      await save.click();
    }
    expect(savedTarget()).toEqual({
      ...initial,
      id: 'anthropic:messages:claude-sonnet-5-5',
      config: { ...initial.config, max_tokens: 64 },
    });
    await editProvider('Unknown draft origin');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('64');
  },
);

it.each([
  { model: 'gpt-5', method: 'paste' },
  { model: 'gpt-5', method: 'type' },
  { model: 'gpt-4.1', method: 'paste' },
  { model: 'gpt-4.1', method: 'type' },
])('saves a dormant Google completion cap for $model by $method', async ({ model, method }) => {
  const config = { max_completion_tokens: 64 };
  renderSavedProvider({ id: 'google:gemini-3.8-flash', label: 'Dormant Google cap', config });
  await editProvider('Dormant Google cap');
  const id = `openai:chat:${model}`;
  await replaceModel(id, method);
  await saveButton().click();
  expect(savedTarget()).toEqual({
    id,
    label: 'Dormant Google cap',
    config,
  });
  await editProvider('Dormant Google cap');
  await openAdvanced();
  expect(inputValue(maxTokens())).toBe(model === 'gpt-5' ? '64' : '');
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
    const id = 'google:gemini-3.8-flash';
    await replaceModel(id, method);
    await userEvent.tab();
    const saved = savedTarget();
    expect(saved).toEqual({ id, config });
    unmount();
    renderEditor(saved, false, 'redteam', 'vertex');
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('64');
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
    const label = 'Provider family owner';
    renderSavedProvider({ id: source, label, config });
    await editProvider(label);
    await replaceModel(id, method);
    await saveButton().click();
    expect(savedTarget()).toEqual({
      id,
      label,
      config: expected,
    });
    await editProvider(label);
    // The existing palm alias reopens in the custom editor; preserve that editor choice.
    if (!id.startsWith('palm:')) {
      await openAdvanced();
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
      expect(inputValue(cap)).toBe(value);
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
    const label = 'Uncapped owner';
    renderSavedProvider({ id: 'google:gemini-3.8-flash', label, config });
    await editProvider(label);
    await replaceModel(id, method);
    await saveButton().click();
    expect(savedTarget()).toEqual({
      id,
      label,
      config: expected,
    });
    await editProvider(label);
    await openAdvanced();
    expect(inputValue(maxOutputTokens())).toBe('128');
  },
);

it.each(['paste', 'type'])('saves an ordinary Chat null to Responses by %s', async (method) => {
  const initial = {
    id: 'openai:chat:gpt-4.1',
    config: { max_tokens: null, max_output_tokens: 128 },
  };
  renderSavedProvider(initial);
  await editProvider(initial.id);
  await saveButton().click();
  await expect.element(saveButton()).toBeDisabled();
  expect(savedTarget()).toEqual(initial);
  const id = 'openai:responses:gpt-6-luna';
  await replaceModel(id, method);
  await saveButton().click();
  expect(savedTarget()).toEqual({
    id,
    label: id,
    config: { max_output_tokens: null },
  });
  await editProvider(id);
  await openAdvanced();
  expect(inputValue(maxOutputTokens())).toBe('');
});

it.each(['azure', 'azureopenai'])(
  'saves and reopens the Azure effective-model cap for %s',
  async (family) => {
    const label = 'Azure effective model';
    const passthrough = { model: 'gpt-6-luna' };
    renderSavedProvider({
      id: 'vertex:claude-sonnet-5-5',
      label,
      config: { max_tokens: 64, passthrough },
    });
    await editProvider(label);
    const id = `${family}:chat:deployment`;
    await modelId().fill(id);
    await saveButton().click();
    expect(savedTarget()).toEqual({
      id,
      label,
      config: { max_completion_tokens: 64, passthrough },
    });
    await editProvider(label);
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('64');
    await maxTokens().fill('128');
    await saveButton().click();
    expect(savedTarget()).toEqual({
      id,
      label,
      config: { max_completion_tokens: 128, passthrough },
    });
    await editProvider(label);
    await openAdvanced();
    expect(inputValue(maxTokens())).toBe('128');
    await maxTokens().fill('');
    await saveButton().click();
    expect(savedTarget()).toEqual({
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
  const config = {
    max_tokens: 64,
    maxOutputTokens: 160,
    generationConfig: { maxOutputTokens: 48 },
  };
  renderSavedProvider({ id: source, config });
  await editProvider(source);
  await openAdvanced();
  expect(inputValue(maxTokens())).toBe('64');
  await saveButton().click();
  expect(savedTarget()).toEqual({
    id: source,
    label: source,
    config,
  });
  await editProvider(source);
  const id = 'google:gemini-3.8-flash';
  await replaceModel(id, method);
  await saveButton().click();
  expect(savedTarget()).toEqual({
    id,
    label: source,
    config: { maxOutputTokens: 160, generationConfig: { maxOutputTokens: 64 } },
  });
  await editProvider(source);
  await openAdvanced();
  expect(inputValue(maxTokens())).toBe('64');
});

it.each([false, true])(
  'commits a completed unknown ID from an ordinary normal owner (keyboard=%s)',
  async (keyboard) => {
    const initial = {
      id: 'mistral:mistral-large-latest',
      label: 'Ordinary unknown owner',
      config: { max_tokens: 64, maxOutputTokens: 160, generationConfig: { maxOutputTokens: 48 } },
    };
    renderSavedProvider(initial);
    await editProvider(initial.label);
    const input = modelId();
    const id = 'custom:model';
    await input.fill('');
    await userEvent.type(input, id);
    await userEvent.keyboard('{Enter}');
    expect(savedTarget()).toEqual(initial);
    const save = saveButton();
    if (keyboard) {
      for (let i = 0; i < 60 && document.activeElement !== save.element(); i++) {
        await userEvent.tab();
      }
      expect(document.activeElement).toBe(save.element());
      await userEvent.keyboard('{Enter}');
    } else {
      await save.click();
    }
    expect(savedTarget()).toEqual({
      ...initial,
      id,
    });
  },
);

it.each([
  ['google:gemini-3.8-flash', 'max_tokens', 'maxOutputTokens'],
  ['vertex:gemini-3.8-flash', 'max_tokens', 'maxOutputTokens'],
  ['vertex:claude-sonnet-4-6', 'maxOutputTokens', 'max_tokens'],
])('reopens a legacy cap on %s and writes the native field', async (id, alias, key) => {
  renderEditor({ id, config: { [alias]: 48 } });
  await openAdvanced();
  const cap = maxTokens();
  await expect.element(cap).toHaveValue(48);
  await cap.fill('123');
  expect(savedConfig()).toEqual({ [key]: 123 });
});

it('edits and clears a cap in the effective generation config', async () => {
  renderEditor({
    id: 'google:interactions:gemini-4-argon',
    config: {
      max_tokens: 12,
      maxOutputTokens: 24,
      generationConfig: { maxOutputTokens: 48, seed: 5 },
      passthrough: { generation_config: { max_output_tokens: 96, thinking_level: 'low' } },
    },
  });
  await openAdvanced();
  const cap = maxTokens();
  await expect.element(cap).toHaveValue(96);
  await cap.fill('123');
  expect(savedConfig()).toEqual({
    generationConfig: { seed: 5 },
    passthrough: { generation_config: { max_output_tokens: 123, thinking_level: 'low' } },
  });
  await cap.clear();
  await expect.element(cap).toHaveValue(null);
  expect(savedConfig()).toEqual({
    generationConfig: { seed: 5 },
    passthrough: { generation_config: { thinking_level: 'low' } },
  });
});

const apiHost = 'proxy.example.com';
const apiBaseUrl = 'https://gateway.example.com/project';
const vertexInteraction = 'vertex:interactions:gemini-omni-1.1-flash-preview';

it.each([
  [vertexInteraction, { apiHost, apiBaseUrl }, apiBaseUrl],
  [vertexInteraction, { apiHost }, 'https://proxy.example.com'],
  ['google:gemini-3.8-flash', { apiHost, apiBaseUrl }, 'https://proxy.example.com'],
] as const)('edits the effective URL on %s from %j', async (id, config, currentUrl) => {
  renderEditor({ id, config });
  await openAdvanced();
  const endpoint = page.getByLabelText('API Base URL');
  await expect.element(endpoint).toHaveValue(currentUrl);
  await endpoint.fill(`${apiBaseUrl}/v2`);
  expect(savedConfig()).toEqual({ apiBaseUrl: `${apiBaseUrl}/v2` });
});

it('edits the Vertex host and carries the effective Gemini cap into Responses', async () => {
  renderEditor({
    id: 'vertex:gemini-3.8-flash',
    config: {
      max_tokens: 48,
      generationConfig: { maxOutputTokens: 123 },
      apiHost: 'original.example.com',
    },
  });
  await openAdvanced();
  const host = page.getByLabelText('API Host');
  await expect.element(host).toHaveValue('original.example.com');
  await host.fill('https://proxy.example.com/');
  expect(savedConfig().apiHost).toBe('proxy.example.com');
  await page.getByLabelText('Vertex AI API').selectOptions('responses');
  expect(savedConfig()).toEqual({ region: 'global', max_output_tokens: 123, store: false });
});

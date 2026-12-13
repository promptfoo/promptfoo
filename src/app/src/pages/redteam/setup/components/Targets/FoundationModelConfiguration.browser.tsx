/// <reference types="@vitest/browser/matchers" />

import { cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { createDefaultProvider } from './providerCatalog';
import { liveTargetConfig, renderTarget, savedConfig } from './testutils';

import type { ProviderOptions } from '../../types';

afterEach(cleanup);
const field = (name: string) => page.getByLabelText(name, { exact: false });
const api = () => field('Bedrock API');
const model = () => field('Model ID');
const advanced = () => page.getByRole('button', { name: /Advanced Configuration/ }).click();
const saved = (id: string, config: ProviderOptions['config']) =>
  expect(savedConfig().target).toEqual({ id, config, label: 'Target' });
const invalid = (value: boolean) =>
  expect.element(model()).toHaveAttribute('aria-invalid', String(value));
const render = (id: string, config: ProviderOptions['config'] = {}) =>
  renderTarget('bedrock', { id, config });
const responses = 'bedrock:responses:openai.gpt-5.6-sol';
const native = 'bedrock:openai.gpt-oss-120b-1:0';

it('keeps the chosen API while correcting an incompatible model in either direction', async () => {
  renderTarget('bedrock', createDefaultProvider('bedrock', 'Target'));
  await expect.element(api()).toHaveValue('responses');
  await expect.element(model()).toHaveValue('openai.gpt-5.6-sol');
  await expect
    .element(page.getByRole('option', { name: 'Responses API (OpenAI Models)' }))
    .toBeEnabled();
  await advanced();
  await field('Max Output Tokens').fill('512');
  await api().selectOptions('converse');
  await expect.element(api()).toHaveValue('converse');
  await invalid(true);
  await model().fill('amazon.nova-pro-v1:0');
  await invalid(false);
  saved('bedrock:converse:amazon.nova-pro-v1:0', { max_tokens: 512 });
  await api().selectOptions('responses');
  await invalid(true);
  await model().fill('');
  await userEvent.type(model(), 'gpt-5.6-sol');
  await expect.element(model()).toHaveValue('gpt-5.6-sol');
  await expect.element(api()).toHaveValue('responses');
  await invalid(false);
  saved(responses, { max_output_tokens: 512 });
});

it('requires a model correction before clearing the warning on a saved Responses target', async () => {
  const id = 'bedrock:responses:global.anthropic.claude-sonnet-5';
  const config = { max_output_tokens: 512, profile: 'work' };
  render(id, config);
  await expect.element(page.getByText(/Responses requires a bare OpenAI/)).toBeVisible();
  saved(id, config);
  await model().fill('openai.gpt-oss-120b');
  await invalid(false);
  saved('bedrock:responses:openai.gpt-oss-120b', config);
});

it.each(['openai.gpt-oss-120b-1:0', 'gpt-oss-120b-1:0'])(
  'retains InvokeModel while typing %s through intermediate aliases',
  async (id) => {
    render('bedrock:amazon.nova-pro-v1:0', { max_tokens: 512 });
    await model().fill('');
    await userEvent.type(model(), id);
    await expect.element(model()).toHaveValue(id);
    await expect.element(api()).toHaveValue('invoke');
    await invalid(false);
    saved(native, { max_completion_tokens: 512 });
  },
);

it('converts GPT OSS routes and token budgets when switching between native and HTTP APIs', async () => {
  const settings = { region: 'us-west-2', profile: 'work' };
  render(native, { ...settings, max_completion_tokens: 512 });
  await api().selectOptions('responses');
  saved('bedrock:responses:openai.gpt-oss-120b', { ...settings, max_output_tokens: 512 });
  await advanced();
  await field('Max Output Tokens').fill('2048');
  await api().selectOptions('chat');
  saved('bedrock:mantle:openai.gpt-oss-120b', { ...settings, max_tokens: 2048 });
  await expect.element(field('API Base URL')).toBeVisible();
  await api().selectOptions('converse');
  await expect.element(field('Max Tokens')).toHaveValue(2048);
  saved('bedrock:converse:openai.gpt-oss-120b-1:0', { ...settings, max_tokens: 2048 });
  await expect.element(field('API Base URL')).not.toBeInTheDocument();
  await api().selectOptions('invoke');
  await expect.element(field('Max Tokens')).toHaveValue(2048);
  saved(native, { ...settings, max_completion_tokens: 2048 });
});

it('loads a legacy Responses alias verbatim until the user edits its model', async () => {
  const id = 'bedrock:converse:openai.gpt-5.5';
  const config = { max_output_tokens: 512 };
  render(id, config);
  await expect.element(api()).toHaveValue('responses');
  saved(id, config);
  await advanced();
  await expect.element(field('Max Output Tokens')).toHaveValue(512);
  await model().fill('openai.gpt-5.4');
  saved('bedrock:responses:openai.gpt-5.4', config);
});

it('keeps Messages selected for GPT shorthand until corrected to a compatible regional model', async () => {
  render('bedrock:messages:us.anthropic.claude-fable-5-2', { profile: 'work' });
  await model().fill('gpt-5.6-sol');
  await expect.element(api()).toHaveValue('messages');
  await invalid(true);
  saved('bedrock:messages:openai.gpt-5.6-sol', { profile: 'work' });
  await model().fill('global.anthropic.claude-fable-5-2');
  await invalid(false);
  await field('AWS Profile').fill('production');
  saved('bedrock:messages:global.anthropic.claude-fable-5-2', { profile: 'production' });
  await expect.element(field('Inference Model Type')).not.toBeInTheDocument();
});

it('replaces old credentials on method changes and retains the selected keys on an API change', async () => {
  const settings = { region: 'us-east-2', headers: { 'X-Custom': 'value' }, temperature: 0.3 };
  render(responses, {
    ...settings,
    apiKey: 'old-token',
    profile: 'old-profile',
    accessKeyId: 'old-id',
    secretAccessKey: 'old-secret',
    sessionToken: 'old-session',
  });
  const auth = page.getByLabelText('Authentication', { exact: true });
  const token = field('Bedrock Bearer Token');
  await expect.element(token).toHaveValue('old-token');
  await auth.selectOptions('keys');
  expect(liveTargetConfig()).toEqual({ ...settings, accessKeyId: '', secretAccessKey: '' });
  saved(responses, settings);
  await expect.element(page.getByText(/Enter both an AWS access key/)).toBeVisible();
  const accessKeyId = 'test-access',
    secretAccessKey = 'test-secret',
    sessionToken = 'test-session';
  await field('AWS Access Key ID').fill(accessKeyId);
  await field('AWS Secret Access Key').fill(secretAccessKey);
  await field('AWS Session Token').fill(sessionToken);
  for (const name of ['AWS Secret Access Key', 'AWS Session Token']) {
    await expect.element(field(name)).toHaveAttribute('type', 'password');
  }
  await expect.element(page.getByText(/Enter both an AWS access key/)).not.toBeInTheDocument();
  const keys = { ...settings, accessKeyId, secretAccessKey, sessionToken };
  const marker = '[Re-enter API key]';
  const draft = { ...settings, accessKeyId: marker, secretAccessKey: marker, sessionToken: marker };
  expect(liveTargetConfig()).toEqual(keys);
  saved(responses, draft);
  await api().selectOptions('chat');
  const chat = 'bedrock:mantle:openai.gpt-5.6-sol';
  await expect.element(auth).toHaveValue('keys');
  expect(liveTargetConfig()).toEqual(keys);
  saved(chat, draft);
  await auth.selectOptions('profile');
  await expect.element(page.getByText(/Enter an AWS profile name/)).toBeVisible();
  await field('AWS Profile').fill('work');
  saved(chat, { ...settings, profile: 'work' });
  await field('AWS Profile').fill('');
  await expect.element(auth).toHaveValue('profile');
  await auth.selectOptions('bearer');
  await token.fill('new-token');
  await expect.element(token).toHaveAttribute('type', 'password');
  expect(liveTargetConfig()).toEqual({ ...settings, apiKey: 'new-token' });
  saved(chat, { ...settings, apiKey: marker });
  const section = page.getByRole('button', { name: /Bedrock Settings/ });
  await section.click();
  await advanced();
  await expect.element(token).not.toBeInTheDocument();
  await section.click();
  await auth.selectOptions('default');
  saved(chat, settings);
});

it.each([
  ['openai:chat:gpt-4.1', 'max_tokens'],
  ['openai:chat:gpt-6.2-sol', 'max_completion_tokens'],
])('preserves the %s cap when changing to a GPT-6.2 Responses model', async (id, capKey) => {
  renderTarget('openai', { id, config: { [capKey]: 256 } });
  await field('Model ID').fill('openai:gpt-6.2-astra');
  saved('openai:gpt-6.2-astra', { max_output_tokens: 256 });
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
    render(id, values);
    await advanced();
    await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(expected);
    const api = field('Bedrock API');
    await api.selectOptions(targetMode);
    saved(targetId, { [targetKey]: expected });
    await api.selectOptions(mode);
    const writeKey = canonical === 'maxTokens' ? 'max_tokens' : canonical;
    saved(id, { [writeKey]: expected });
    await page.getByLabelText('Max Tokens').fill('0');
    await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(0);
    saved(id, { [writeKey]: 0 });
    await page.getByLabelText('Max Tokens').fill('');
    saved(id, {});
  },
);

it.each([128, 0, null, undefined])(
  'preserves the Runtime Responses output cap over unrelated cap fields: %s',
  async (value) => {
    render('bedrock:runtime:responses:us.openai.gpt-6-sol', {
      max_output_tokens: value,
      max_completion_tokens: 256,
      max_tokens: 512,
      region: 'us-east-1',
    });
    await advanced();
    await expect.element(page.getByLabelText('Max Output Tokens')).toHaveValue(value ?? null);
    await field('Bedrock API').selectOptions('runtime-chat');
    saved('bedrock:runtime:chat:us.openai.gpt-6-sol', {
      region: 'us-east-1',
      max_completion_tokens: value,
    });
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
    render(`bedrock:runtime:${mode === 'runtime-chat' ? 'chat' : 'responses'}:${model}`, {
      ...config,
      region: 'us-east-1',
    });
    await advanced();
    await expect
      .element(page.getByRole('spinbutton', { name: /^Max (Output )?Tokens$/ }))
      .toHaveValue(null);
    const api = field('Bedrock API');
    await api.selectOptions(target);
    saved(`bedrock:runtime:${target === 'runtime-chat' ? 'chat' : 'responses'}:${model}`, {
      region: 'us-east-1',
    });
    await expect
      .element(page.getByRole('spinbutton', { name: /^Max (Output )?Tokens$/ }))
      .toHaveValue(null);
  },
);

it('retains no cap when changing InvokeModel to a model with a stale cap field', async () => {
  render('bedrock:amazon.nova-pro-v1:0', { max_completion_tokens: 512, region: 'us-east-1' });
  await advanced();
  await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(null);
  await field('Model ID').fill('openai.gpt-oss-120b-1:0');
  saved('bedrock:openai.gpt-oss-120b-1:0', { region: 'us-east-1' });
  await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(null);
});

it('uses native input validity for nonnegative Bedrock caps and an empty cap', async () => {
  const id = 'bedrock:runtime:chat:us.openai.gpt-6-sol';
  render(id, { max_completion_tokens: null });
  await advanced();
  const input = document.getElementById('max-tokens') as HTMLInputElement;
  expect(input.checkValidity()).toBe(true);
  for (const value of [0, -1, 128, undefined]) {
    await page.getByLabelText('Max Tokens').fill(value === undefined ? '' : String(value));
    await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(value ?? null);
    expect(input.checkValidity()).toBe(value !== -1);
    expect(input.validity.rangeUnderflow).toBe(value === -1);
    saved(id, { max_completion_tokens: value });
  }
});

it('preserves a non-reasoning Runtime Chat max_tokens cap when switching to InvokeModel', async () => {
  render('bedrock:runtime:chat:mistral.mistral-large-2407-v1:0', { max_tokens: 512 });
  await advanced();
  await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(512);
  await field('Bedrock API').selectOptions('invoke');
  saved('bedrock:mistral.mistral-large-2407-v1:0', { max_tokens: 512 });
});

it('canonicalizes an edited legacy GPT OSS cap without retaining its stale alias', async () => {
  const id = 'bedrock:openai.gpt-oss-120b-1:0';
  render(id, { max_tokens: 512, region: 'us-west-2' });
  await advanced();
  await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(512);
  await page.getByLabelText('Max Tokens').fill('256');
  saved(id, { region: 'us-west-2', max_completion_tokens: 256 });
});

it.each([
  { source: 'bedrock:', target: 'converse', prefix: 'bedrock:converse:', expected: 512 },
  { source: 'bedrock:converse:', target: 'invoke', prefix: 'bedrock:', expected: 128 },
])(
  'uses the source cap when $source and $target share the same UI field',
  async ({ source, target, prefix, expected }) => {
    const model = 'mistral.mistral-large-2407-v1:0';
    render(source + model, { max_tokens: 512, maxTokens: 128 });
    await field('Bedrock API').selectOptions(target);
    saved(prefix + model, { max_tokens: expected });
  },
);

it.each([512, 0])(
  'preserves the backend Converse null fallback %s across model and API edits',
  async (cap) => {
    render('bedrock:converse:openai.gpt-oss-120b-1:0', {
      maxTokens: null,
      max_tokens: cap,
      region: 'us-east-1',
    });
    await advanced();
    await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(cap);
    await field('Model ID').fill('openai.gpt-oss-20b-1:0');
    saved('bedrock:converse:openai.gpt-oss-20b-1:0', { region: 'us-east-1', max_tokens: cap });
    await field('Bedrock API').selectOptions('runtime-chat');
    saved('bedrock:runtime:chat:openai.gpt-oss-20b-1:0', {
      region: 'us-east-1',
      max_completion_tokens: cap,
    });
  },
);

it('leaves two null Converse limits unset until the user enters a cap', async () => {
  const id = 'bedrock:converse:openai.gpt-oss-120b-1:0';
  render(id, { maxTokens: null, max_tokens: null });
  await advanced();
  await expect.element(page.getByLabelText('Max Tokens')).toHaveValue(null);
  await page.getByLabelText('Max Tokens').fill('64');
  saved(id, { max_tokens: 64 });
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
    render(id, config);
    const serverUrl = page.getByLabelText('URL', { exact: true });
    expect(document.getElementById('mcp-server-0-url')).not.toBeNull();
    await expect.element(serverUrl).toHaveValue(mcpConfig.servers[0].url);
    const api = field('Bedrock API');
    await api.selectOptions('converse');
    await expect.element(api).toHaveValue('converse');
    saved(converseId, { region: 'us-west-2', mcp: mcpConfig, max_tokens: 128 });
    await api.selectOptions(mode);
    await expect.element(api).toHaveValue(mode);
    saved(id, config);
    await serverUrl.fill('http://127.0.0.1:2/mcp');
    saved(id, {
      ...config,
      mcp: { enabled: true, servers: [{ name: 'local-fixture', url: 'http://127.0.0.1:2/mcp' }] },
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
    render(source, { region: 'us-east-1', mcp: mcpConfig });
    await field('Bedrock API').selectOptions(mode);
    saved(destination, { region: 'us-east-1' });
    await expect.element(page.getByRole('button', { name: /MCP Servers/ })).not.toBeInTheDocument();
  },
);

it('preserves MCP while typing a Converse model ID', async () => {
  const config = { region: 'us-west-2', mcp: mcpConfig, max_tokens: 128 };
  render('bedrock:converse:qwen.qwen3-coder-next', config);
  const model = field('Model ID');
  await model.fill('');
  await userEvent.type(model, 'openai.gpt-oss-120b-1:0');
  await expect.element(field('Bedrock API')).toHaveValue('converse');
  saved('bedrock:converse:openai.gpt-oss-120b-1:0', config);
});

it('configures OpenAI Responses from the Vertex form without carrying over other API settings', async () => {
  const credentials = 'file://fixture-credentials.json';
  const googleAuth = {
    keyFilename: '/fixture-key.json',
    googleAuthOptions: { quotaProjectId: 'fixture-quota-project' },
    scopes: ['https://www.googleapis.com/auth/cloud-platform'],
  };
  renderTarget('vertex', {
    id: 'vertex:claude-sonnet-5-5',
    config: {
      ...googleAuth,
      credentials,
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
  await expect.element(field('Model ID')).toHaveValue('vertex:claude-sonnet-5-5');

  await page.getByLabelText('Vertex AI API').selectOptions('responses');
  await expect.element(field('Model ID')).toHaveValue('');
  await field('Model ID').fill('gpt-6-luna');
  await page.getByLabelText('Google Cloud Project ID').fill('another-preview-project');
  await advanced();
  await expect.element(page.getByLabelText('Max Output Tokens')).toHaveValue(48);
  await expect.element(page.getByLabelText('API Key', { exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByLabelText('API Base URL')).not.toBeInTheDocument();

  expect(liveTargetConfig().credentials).toBe(credentials);
  saved('vertex:responses', {
    model: 'gpt-6-luna',
    region: 'global',
    ...googleAuth,
    credentials: '[Re-enter API key]',
    projectId: 'another-preview-project',
    max_output_tokens: 48,
    store: false,
  });

  await page.getByLabelText('Vertex AI API').selectOptions('vertex');
  expect(liveTargetConfig().credentials).toBe(credentials);
  saved('vertex:gemini-3.8-flash', {
    region: 'global',
    ...googleAuth,
    credentials: '[Re-enter API key]',
    projectId: 'another-preview-project',
    maxOutputTokens: 48,
  });
});

it('reopens and edits the canonical output token cap on a saved Vertex Responses provider', async () => {
  renderTarget('vertex', {
    id: 'vertex:responses:gpt-6-luna',
    config: { max_output_tokens: 48, projectId: 'preview-project' },
  });
  await expect.element(page.getByLabelText('Vertex AI API')).toHaveValue('responses');
  await expect.element(field('Model ID')).toHaveValue('gpt-6-luna');
  await expect
    .element(page.getByLabelText('Google Cloud Project ID'))
    .toHaveValue('preview-project');
  await advanced();
  const cap = page.getByLabelText('Max Output Tokens');
  await expect.element(cap).toHaveValue(48);
  await cap.fill('64');

  saved('vertex:responses:gpt-6-luna', { max_output_tokens: 64, projectId: 'preview-project' });
});

it('flags a different provider route and accepts a full Vertex Responses provider ID', async () => {
  const { onNext } = renderTarget('vertex', {
    id: 'vertex:responses:gpt-6-luna',
    config: { projectId: 'preview-project' },
  });
  const next = page.getByRole('button', { name: 'Next' });
  const model = field('Model ID');

  await model.fill('vertex:gemini-3.8-flash');
  await expect.element(model).toHaveAttribute('aria-invalid', 'true');
  await expect
    .element(page.getByText(/Enter a bare OpenAI/))
    .toHaveTextContent('Enter a bare OpenAI model ID or a vertex:responses:<model> provider ID.');
  await next.click();
  expect(onNext).not.toHaveBeenCalled();
  await expect.element(next).toBeDisabled();

  await model.fill('vertex:responses:gpt-6.2-sol');
  await expect.element(model).toHaveValue('gpt-6.2-sol');
  await expect.element(model).toHaveAttribute('aria-invalid', 'false');
  saved('vertex:responses:gpt-6.2-sol', { projectId: 'preview-project' });
  await next.click();
  expect(onNext).toHaveBeenCalledOnce();
});

it('routes a full Responses ID pasted into the standard Vertex editor', async () => {
  renderTarget('vertex', {
    id: 'vertex:gemini-3.8-flash',
    config: {
      projectId: 'preview-project',
      keyFilename: '/fixture-key.json',
      apiBaseUrl: 'https://example.com/v1',
      max_tokens: 48,
    },
  });
  const model = field('Model ID');
  await model.fill('vertex:claude-sonnet-5-5');

  saved('vertex:claude-sonnet-5-5', {
    projectId: 'preview-project',
    keyFilename: '/fixture-key.json',
    apiBaseUrl: 'https://example.com/v1',
    max_tokens: 48,
  });

  await model.fill('vertex:responses:gpt-6-luna');
  await expect.element(page.getByLabelText('Vertex AI API')).toHaveValue('responses');
  await expect.element(model).toHaveValue('gpt-6-luna');
  saved('vertex:responses:gpt-6-luna', {
    region: 'global',
    projectId: 'preview-project',
    keyFilename: '/fixture-key.json',
    max_output_tokens: 48,
    store: false,
  });
});

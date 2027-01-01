import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useRedTeamConfig } from '../../hooks/useRedTeamConfig';
import FoundationModelConfiguration from './FoundationModelConfiguration';
import { liveTargetConfig, renderTarget, savedConfig } from './testutils';

import type { ProviderOptions } from '../../types';

const openai = 'openai:chat:gpt-4.1';
const responses = 'bedrock:responses:openai.gpt-5.5';
const native = 'bedrock:amazon.nova-pro-v1:0';
const converse = 'bedrock:converse:amazon.nova-pro-v1:0';
const field = (name: string | RegExp) => screen.getByLabelText(name);
const button = (name: RegExp) => screen.getByRole('button', { name });
const model = () => field(/Model ID/);
const api = () => field(/Bedrock API/);
const saved = () => savedConfig().target;
const bedrock = (id: string, config: ProviderOptions['config'] = {}) =>
  renderTarget('bedrock', { id, config });
const external = (id: string) =>
  act(() => useRedTeamConfig.getState().updateConfig('target', { id, config: {} }));

it('stores advanced model edits, preserving zero sampling values and removing cleared overrides', async () => {
  const initial = {
    temperature: 0.7,
    top_p: 0.9,
    max_tokens: 1024,
    apiKey: 'old-key',
    apiBaseUrl: 'https://proxy.test/v1',
  };
  const { user, replace } = renderTarget('openai', { id: openai, config: initial });
  await user.click(button(/Advanced Configuration/));
  expect(field('Max Tokens')).toHaveAttribute('min', '1');
  for (const [label, key, value] of [
    ['Temperature', 'temperature', 0.8],
    ['Top P', 'top_p', 0.95],
    ['Max Tokens', 'max_tokens', 2048],
    ['API Key', 'apiKey', 'new-key'],
    ['API Base URL', 'apiBaseUrl', 'https://other.test/v2'],
  ] as const) {
    expect(field(label)).toHaveValue(initial[key]);
    await replace(field(label), String(value));
    expect(liveTargetConfig()[key]).toBe(value);
  }
  await user.clear(field('API Base URL'));
  for (const label of ['Temperature', 'Top P']) {
    await user.clear(field(label));
  }
  expect(liveTargetConfig()).toEqual({ apiKey: 'new-key', max_tokens: 2048 });
  for (const label of ['Temperature', 'Top P']) {
    await user.type(field(label), '0');
  }
  expect(liveTargetConfig().apiKey).toBe('new-key');
  expect(saved().config).toEqual({
    temperature: 0,
    top_p: 0,
    max_tokens: 2048,
    apiKey: '[Re-enter credential]',
  });
});

it.each([
  ['openai', 'openai:gpt-6.2-sol, openai:gpt-6-luna, openai:gpt-6.3-astra'],
  ['anthropic', 'anthropic:messages:claude-opus-5-6, anthropic:messages:claude-sonnet-5-6'],
  ['azure', 'azure:responses:your-deployment-name'],
  ['openrouter', 'openrouter:openai/gpt-6.2-sol, openrouter:anthropic/claude-opus-5.5'],
  ['google', 'google:gemini-3.8-flash, google:gemini-3.5-flash-lite'],
  ['vertex', 'vertex:gemini-3.8-flash, vertex:gemini-3.5-flash-lite'],
])('shows provider-specific model examples and docs for %s', (type, example) => {
  renderTarget(type, { id: type + ':private-model', config: {} });
  expect(model()).toHaveAttribute('placeholder', example);
  expect(
    screen.getByRole('link', {
      name: /^(Anthropic|OpenAI|Google|Azure|OpenRouter).* documentation$/i,
    }),
  ).toHaveAttribute('href', 'https://www.promptfoo.dev/docs/providers/' + type);
});

it.each([
  ['bedrock:amazon.ergo-1.0', 'invoke', /requires a cross-region inference profile/],
  ['bedrock:converse:eu.amazon.ergo-1.0', 'converse', /requires a cross-region inference profile/],
  ['bedrock:mantle:us.amazon.ergo-1.0', 'chat', /requires Bedrock Runtime/],
  ['bedrock:', 'invoke', /Enter a model ID/],
  ['bedrock:responses:', 'responses', /Enter a model ID/],
  ['bedrock:responses:openai.gpt-oss-120b-1:0', 'responses', /Responses requires/],
  ['bedrock:messages:openai.gpt-oss-120b', 'messages', /Anthropic Messages adapter/],
  ['bedrock:mantle:openai.gpt-future', 'chat', /requires the Responses API/],
  ['bedrock:completion:anthropic.claude-haiku-4-5', 'invoke', /Select Anthropic Messages/],
  ['bedrock:converse:anthropic.claude-mythos-5', 'converse', /Select Anthropic Messages/],
  ['bedrock:converse:us.anthropic.claude-mythos-5', 'converse', /requires the bare/],
  ['bedrock:mantle:us.xai.grok-4.6', 'chat', /inference-profile ID/],
  ['bedrock:converse:us.xai.grok-4.3', 'converse', /inference-profile ID/],
] as const)(
  'explains the incompatible saved route %s and preserves its configuration',
  (id, mode, error) => {
    const config = { max_tokens: 512, profile: 'work' };
    bedrock(id, config);
    expect(api()).toHaveValue(mode);
    expect(model()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText(error)).toBeVisible();
    expect(saved()).toEqual({ id, config, label: 'Target' });
  },
);

it.each([
  [native, 'invoke', /InvokeModel API on Bedrock Runtime/],
  ['bedrock:converse:us.xai.grok-4.6', 'converse', /Converse API on Bedrock Runtime/],
  ['bedrock:completion:xai.grok-4.3', 'responses', /Responses API.*defaults to the Bedrock Mantle/],
  ['bedrock:google.gemma-4-31b', 'responses', /Responses API.*defaults to the Bedrock Mantle/],
  ['bedrock:mantle:zai.glm-4.6', 'chat', /Chat Completions API.*defaults to the Bedrock Mantle/],
  [
    'bedrock:mantle:openai.gpt-6.1-sol',
    'chat',
    /Chat Completions API.*defaults to the Bedrock Mantle/,
  ],
  ['bedrock:messages:us.anthropic.claude-fable-5-2', 'messages', /Messages API.*Mantle or Runtime/],
  ['bedrock:anthropic.claude-mythos-5', 'messages', /Messages API.*Mantle or Runtime/],
] as const)('presents the actual route for %s with the saved ID intact', (id, mode, help) => {
  bedrock(id);
  expect(api()).toHaveValue(mode);
  expect(api()).toHaveAccessibleDescription(help);
  if (mode === 'chat' || mode === 'messages' || mode === 'converse') {
    expect(button(/MCP Servers/)).toBeVisible();
  } else {
    expect(screen.queryByRole('button', { name: /MCP Servers/ })).toBeNull();
  }
  expect(model()).toHaveAttribute('aria-invalid', 'false');
  expect(saved().id).toBe(id);
});

it('identifies a specialized Bedrock API and directs editing to YAML', () => {
  const id = 'bedrock:kb:example';
  bedrock(id);
  expect(screen.getByText(/specialized API.*YAML/)).toBeVisible();
  expect(screen.queryByLabelText(/Bedrock API/)).toBeNull();
  expect(saved().id).toBe(id);
});

it.each([
  'bedrock:mantle:custom.future-model',
  'bedrock:responses:openai.gpt-oss-120b',
  'bedrock:messages:us.anthropic.claude-fable-5-2',
])('explains a custom endpoint without restricting the model for %s', async (id) => {
  const endpoint = 'https://proxy.test/v1';
  const { user } = bedrock(id, {
    apiBaseUrl: endpoint,
    profile: 'work',
  });
  expect(api()).toHaveAccessibleDescription(/Uses your custom endpoint/);
  expect(model()).toHaveAttribute('aria-invalid', 'false');
  expect(screen.getByText(/model-specific default/)).toBeVisible();
  expect(screen.getByText(/generate refreshable Bedrock tokens/)).toBeVisible();
  await user.click(button(/Advanced Configuration/));
  expect(field('API Base URL')).toHaveValue(endpoint);
  expect(screen.getByText(/Bedrock credentials are sent to this URL/)).toBeVisible();
});

const arn = 'arn:aws:bedrock:us-east-1:123:application-inference-profile/example';
it.each([
  ['gpt-6.2-astra', 'openai.gpt-6.2-astra', false],
  ['gpt-oss-20b-1:0', 'openai.gpt-oss-20b', false],
  ['gpt-oss-120b', 'openai.gpt-oss-120b', false],
  ['gpt-custom', 'gpt-custom', true],
  ['us.openai.gpt-5.6-sol', 'us.openai.gpt-5.6-sol', true],
  [arn, arn, true],
] as const)(
  'keeps the draft %s visible while validating the normalized Responses ID',
  async (draft, canonical, invalid) => {
    const { replace } = bedrock(responses);
    await replace(model(), draft);
    expect(model()).toHaveValue(draft);
    expect(model()).toHaveAttribute('aria-invalid', String(invalid));
    expect(saved().id).toBe('bedrock:responses:' + canonical);
  },
);

it('distinguishes a matching external model string from the normalized ID echoed by the parent', async () => {
  const { replace } = bedrock(responses);
  const draft = 'openai.gpt-oss-120b-1:0';
  await replace(model(), draft);
  expect(saved().id).toBe('bedrock:responses:openai.gpt-oss-120b');
  expect(model()).toHaveAttribute('aria-invalid', 'false');
  external('bedrock:responses:' + draft);
  expect(model()).toHaveValue(draft);
  expect(model()).toHaveAttribute('aria-invalid', 'true');
  external('bedrock:messages:anthropic.claude-fable-5');
  expect(model()).toHaveValue('anthropic.claude-fable-5');
  expect(api()).toHaveValue('messages');
  expect(model()).toHaveAttribute('aria-invalid', 'false');
});

it.each([
  [
    'bedrock:completion:amazon.nova-pro-v1:0',
    'amazon.nova-lite-v1:0',
    'bedrock:amazon.nova-lite-v1:0',
  ],
  ['bedrock:mantle:openai.gpt-oss-120b', 'openai.gpt-oss-20b', 'bedrock:mantle:openai.gpt-oss-20b'],
])('keeps the selected API when editing %s', async (id, draft, expected) => {
  const { replace } = bedrock(id);
  await replace(model(), draft);
  expect(saved().id).toBe(expected);
});

it('stores a Converse MCP server and enables it only while a transport is configured', async () => {
  const { user, replace } = bedrock(converse, { region: 'eu-west-1' });
  expect(field('Inference Model Type')).toBeVisible();
  await user.click(button(/MCP Servers/));
  await user.click(button(/Add MCP Server/));
  const mcp = () => saved().config.mcp;
  expect(mcp()).toEqual({ enabled: false, servers: [{ name: 'server-1', args: [] }] });
  await replace(field('Command'), 'npx');
  expect(mcp()).toEqual({
    enabled: true,
    servers: [{ name: 'server-1', args: [], command: 'npx' }],
  });
  await user.clear(field('Command'));
  expect(mcp()?.enabled).toBe(false);
  await replace(field('URL'), 'https://mcp.test');
  expect(mcp()?.enabled).toBe(true);
  await replace(model(), 'amazon.nova-lite-v1:0');
  expect(saved().id).toBe('bedrock:converse:amazon.nova-lite-v1:0');
  expect(mcp()?.servers[0].url).toBe('https://mcp.test');
  await user.selectOptions(api(), 'invoke');
  expect(saved()).toEqual({
    id: 'bedrock:amazon.nova-lite-v1:0',
    config: { region: 'eu-west-1' },
    label: 'Target',
  });
  expect(screen.queryByText('MCP Servers')).toBeNull();
});

it('keeps imported MCP settings during an edit which stays on InvokeModel', async () => {
  const config = {
    mcp: { enabled: true, servers: [{ name: 'tool', command: 'npx', args: ['server'] }] },
  };
  const { replace } = bedrock(native, config);
  await replace(model(), 'amazon.nova-lite-v1:0');
  expect(saved()).toEqual({ id: 'bedrock:amazon.nova-lite-v1:0', config, label: 'Target' });
});

it.each([
  ['openai:gpt-6.2-astra', 'openai'],
  ['openai:responses:gpt-6.2-sol', 'openai'],
  ['azure:responses:my-production-deployment', 'azure'],
])('edits a Responses output cap for %s', async (id, type) => {
  const { user, replace } = renderTarget(type, { id, config: { max_tokens: 256 } });
  await user.click(button(/Advanced Configuration/));
  const cap = field('Max Output Tokens');
  expect(cap).toHaveValue(256);
  await replace(cap, '512');
  expect(saved()).toEqual({ label: 'Target', id, config: { max_output_tokens: 512 } });
});

it.each([
  ['openai:gpt-4.1-mini', 'max_output_tokens'],
  ['openai:gpt-5.4', 'max_completion_tokens'],
])('edits an imported %s cap using its configured %s field', async (id, key) => {
  const { user, replace } = renderTarget('openai', { id, config: { [key]: 256, max_tokens: 128 } });
  await user.click(button(/Advanced Configuration/));
  const cap = field(/Max (Output )?Tokens/);
  expect(cap).toHaveValue(256);
  await replace(cap, '512');
  expect(saved()).toEqual({ label: 'Target', id, config: { [key]: 512 } });
});

it('keeps the deployment ID when editing its Azure model hint', async () => {
  const id = 'azure:chat:my-production-deployment';
  const { user, replace } = renderTarget('azure', { id, config: {} });
  await user.click(button(/Advanced Configuration/));
  await replace(field('Underlying model'), 'gpt-6.2-astra');
  expect(saved()).toEqual({ label: 'Target', id, config: { modelName: 'gpt-6.2-astra' } });
});

it('allows choosing the API first and validates the model against that choice', async () => {
  const id = 'global.anthropic.claude-sonnet-5';
  const { user } = bedrock('bedrock:' + id);
  await user.selectOptions(api(), 'responses');
  expect(api()).toHaveValue('responses');
  expect(model()).toHaveAttribute('aria-invalid', 'true');
  expect(
    screen.getByText(/Responses requires a bare OpenAI/, {
      selector: '[role=alert]',
      exact: false,
    }),
  ).toBeVisible();
  await user.selectOptions(api(), 'messages');
  expect(model()).toHaveAttribute('aria-invalid', 'false');
  expect(saved().id).toBe('bedrock:messages:' + id);
});

it.each(['chat', 'responses'])(
  'preserves Runtime %s routing when editing a model',
  async (mode) => {
    const prefix = 'bedrock:runtime:' + mode + ':';
    const cap = mode === 'chat' ? 'max_completion_tokens' : 'max_output_tokens';
    const { user, replace } = bedrock(prefix + 'us.openai.gpt-5.6-sol', { [cap]: 512 });
    expect(api()).toHaveValue('runtime-' + mode);
    expect(api()).toHaveAccessibleDescription(/Promptfoo uses the Bedrock Runtime endpoint/);
    await replace(model(), 'global.openai.gpt-5.6-luna');
    await user.click(button(/Advanced Configuration/));
    const limit = field(mode === 'chat' ? 'Max Tokens' : 'Max Output Tokens');
    expect(limit).toHaveValue(512);
    await replace(limit, '256');
    expect(saved()).toEqual({
      id: prefix + 'global.openai.gpt-5.6-luna',
      label: 'Target',
      config: { [cap]: 256 },
    });
  },
);

it('moves a GPT OSS cap through Mantle Responses, Runtime Chat, InvokeModel and Converse', async () => {
  const model = 'openai.gpt-oss-120b';
  const { user } = bedrock('bedrock:responses:' + model, { max_output_tokens: 256 });
  await user.click(button(/Advanced Configuration/));
  for (const [mode, prefix, key] of [
    ['runtime-chat', 'bedrock:runtime:chat:', 'max_completion_tokens'],
    ['invoke', 'bedrock:', 'max_completion_tokens'],
    ['converse', 'bedrock:converse:', 'max_tokens'],
  ]) {
    await user.selectOptions(api(), mode);
    expect(field('Max Tokens')).toHaveValue(256);
    expect(saved()).toEqual({
      label: 'Target',
      id: prefix + model + '-1:0',
      config: { [key]: 256 },
    });
  }
});

it.each([
  'openai.gpt-oss-120b-1:0',
  'openai.gpt-oss-safeguard-20b',
  'arn:aws:bedrock:us-east-1::foundation-model/openai.gpt-oss-120b-1:0',
])('reads and edits the InvokeModel token cap for %s', async (id) => {
  const { user, replace } = bedrock('bedrock:' + id, { max_completion_tokens: 512 });
  await user.click(button(/Advanced Configuration/));
  expect(field('Max Tokens')).toHaveValue(512);
  await replace(field('Max Tokens'), '256');
  expect(saved().config).toEqual({ max_completion_tokens: 256 });
});

it('moves a cap to the native field when changing the InvokeModel family in either direction', async () => {
  const oss = 'openai.gpt-oss-120b-1:0';
  const nova = 'amazon.nova-pro-v1:0';
  const { replace } = bedrock('bedrock:' + oss, {
    max_completion_tokens: 256,
    region: 'us-east-1',
  });
  await replace(model(), nova);
  expect(saved()).toEqual({
    id: 'bedrock:' + nova,
    label: 'Target',
    config: { max_tokens: 256, region: 'us-east-1' },
  });
  await replace(model(), oss);
  expect(saved()).toEqual({
    id: 'bedrock:' + oss,
    label: 'Target',
    config: { max_completion_tokens: 256, region: 'us-east-1' },
  });
});
it.each([
  [
    'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/fixture',
    'application inference profiles',
  ],
  ['openai.gpt-oss-120b-1:0', 'GPT OSS'],
  ['openai.gpt-oss-safeguard-20b', 'GPT OSS'],
  ['openai.gpt-oss-safeguard-120b', 'GPT OSS'],
  ['openai.gpt-5.6-sol', 'require a system inference profile'],
  ['xai.grok-4.6', 'require a system inference profile'],
  ['xai.grok-4.7', 'require a system inference profile'],
  [
    'arn:aws:bedrock:us-east-1::foundation-model/openai.gpt-5.6-sol',
    'require a system inference profile',
  ],
])('shows a Runtime Responses model error for %s', (model, message) => {
  bedrock(`bedrock:runtime:responses:${model}`);
  expect(screen.getByText(message, { selector: '[role=alert]', exact: false })).toBeVisible();
  expect(screen.getByRole('textbox', { name: /Model ID/ })).toHaveAttribute('aria-invalid', 'true');
});

it.each([
  'openai.gpt-5.6-sol',
  'arn:aws:bedrock:us-east-1::foundation-model/openai.gpt-6-sol',
  'xai.grok-4.6',
  'xai.grok-4.7',
])('requires a system profile for Runtime Chat model %s', (model) => {
  bedrock('bedrock:runtime:chat:' + model);
  expect(
    screen.getByText('require a system inference profile', {
      selector: '[role=alert]',
      exact: false,
    }),
  ).toBeVisible();
  expect(screen.getByRole('textbox', { name: /Model ID/ })).toHaveAttribute(
    'placeholder',
    'us.openai.gpt-5.6-sol',
  );
  expect(
    screen.getByText(/Enter a Runtime model ID or system inference profile/),
  ).toBeInTheDocument();
});

it('accepts account-scoped system inference profiles in Runtime Responses', () => {
  bedrock(
    'bedrock:runtime:responses:arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.openai.gpt-5.6-sol',
  );
  expect(model()).toHaveAttribute('aria-invalid', 'false');
  expect(document.getElementById('bedrock-model-error')).toBeNull();
  expect(screen.getByRole('textbox', { name: /Model ID/ })).toHaveAttribute(
    'placeholder',
    'us.openai.gpt-5.6-sol',
  );
  expect(
    screen.getByText(/Enter a Runtime model ID or system inference profile/),
  ).toBeInTheDocument();
});

it.each(['bedrock:openai.gpt-oss-120b-1:0', 'bedrock:runtime:chat:us.openai.gpt-6-sol'])(
  'replaces the effective cap and its stale alias together on %s',
  async (id) => {
    const { user, replace } = bedrock(id, { max_tokens: 512, max_completion_tokens: 0 });
    await user.click(button(/Advanced Configuration/));
    expect(field('Max Tokens')).toHaveValue(0);
    await replace(field('Max Tokens'), '256');
    expect(saved().config).toEqual({ max_completion_tokens: 256 });
  },
);

it.each(['vertex:gemini-2.5-flash', 'vertex:gpt-6.2-sol'])(
  'saves the active route’s endpoint after editing the provider ID to %s',
  async (id) => {
    const { user, replace } = renderTarget('google', {
      id: 'google:gemini-2.5-flash',
      config: { apiHost: 'original.example' },
    });
    await user.click(button(/Advanced Configuration/));
    await replace(model(), id);
    expect(field('API Host')).toHaveValue('original.example');
    await replace(field('API Host'), 'https://next.example/');
    expect(saved().config).toMatchObject({ apiHost: 'next.example' });
    expect(saved().config).not.toHaveProperty('apiBaseUrl');

    await replace(model(), 'google:gemini-2.5-flash');
    expect(field('API Base URL')).toHaveValue('https://next.example');
    await replace(field('API Base URL'), 'https://last.example/proxy');
    expect(saved().config).toMatchObject({ apiBaseUrl: 'https://last.example/proxy' });
    expect(saved().config).not.toHaveProperty('apiHost');
  },
);

it('keeps the Vertex Responses host focused while replacing it and allows removing it', async () => {
  const { user, replace } = renderTarget('google', {
    id: 'google:gemini-2.5-flash',
    config: { apiHost: 'original.example' },
  });
  await user.click(button(/Advanced Configuration/));
  await replace(model(), 'vertex:gpt-6.2-sol');
  const host = field('API Host');
  await user.clear(host);
  expect(host).toHaveFocus();
  await user.keyboard('https://next.example/');
  await user.tab();
  expect(saved().config).toEqual({ apiHost: 'next.example' });

  await user.clear(host);
  await user.tab();
  expect(saved().config).toEqual({});
  expect(field('API Base URL')).toHaveValue('');
});

it.each([
  ['vertex:live:gemini-live-2.5-flash-native-audio', { apiBaseUrl: 'https://proxy.example' }],
  ['vertex:video:veo-3.1-generate-001', { apiBaseUrl: 'https://proxy.example' }],
  ['vertex:live:gemini-live-2.5-flash-native-audio', { apiHost: 'proxy.example' }],
] as const)(
  'requires explicit removal before using the fixed endpoint for %s with %j',
  async (id, endpoint) => {
    const config = { ...endpoint, projectId: 'my-project' };
    const { user, replace, onNext } = renderTarget('google', {
      id: 'google:gemini-2.5-flash',
      config,
    });
    await replace(model(), id);
    expect(saved().config).toEqual(config);
    await user.click(button(/Next/));
    expect(onNext).not.toHaveBeenCalled();
    expect(screen.getByText(/does not support custom endpoints/)).toBeVisible();

    await user.click(button(/Advanced Configuration/));
    expect(screen.queryByLabelText('API Host')).toBeNull();
    expect(screen.queryByLabelText('API Base URL')).toBeNull();
    await user.click(button(/Remove custom endpoint/));
    expect(saved().config).toEqual({ projectId: 'my-project' });
    await user.click(button(/Next/));
    expect(onNext).toHaveBeenCalledOnce();
  },
);

it('keeps a gateway origin when switching from Google to native Vertex', async () => {
  const { replace } = renderTarget('google', {
    id: 'google:gemini-2.5-flash',
    config: { apiBaseUrl: 'https://next.example:8443/' },
  });
  await replace(model(), 'vertex:gemini-2.5-flash');
  expect(saved().config).toEqual({ apiHost: 'next.example:8443' });
});

it('requires a destination when a gateway path cannot move to the native Vertex host field', async () => {
  const { user, replace, onNext } = renderTarget('vertex', {
    id: 'vertex:gemini-robotics-er-2-preview',
    config: { apiBaseUrl: 'https://proxy.example/tenant' },
  });
  await replace(model(), 'vertex:gemini-2.5-flash');
  await user.click(button(/Next/));
  expect(onNext).not.toHaveBeenCalled();
  expect(screen.getByText(/requires an API Host/)).toBeVisible();
  await user.click(button(/Advanced Configuration/));
  await replace(field('API Host'), 'next.example');
  expect(saved().config).toEqual({ apiHost: 'next.example' });
  await user.click(button(/Next/));
  expect(onNext).toHaveBeenCalledOnce();
});

it('preserves the configured Robotics gateway path when editing a Vertex URL', async () => {
  const { user, replace } = renderTarget('vertex', {
    id: 'vertex:gemini-robotics-er-2-preview',
    config: { apiHost: 'unused.example', apiBaseUrl: 'https://proxy.example/project' },
  });
  await user.click(button(/Advanced Configuration/));
  expect(field('API Base URL')).toHaveValue('https://proxy.example/project');
  await replace(field('API Base URL'), 'https://proxy.example/other');
  expect(saved().config).toEqual({ apiBaseUrl: 'https://proxy.example/other' });
});

it('refreshes the guide and model examples when a different provider is loaded', () => {
  renderTarget('openai', { id: 'openai:gpt-6.2-sol', config: {} });
  expect(screen.getByRole('link', { name: /OpenAI documentation/ })).toHaveAttribute(
    'href',
    'https://www.promptfoo.dev/docs/providers/openai',
  );
  act(() =>
    useRedTeamConfig.setState({
      providerType: 'google',
      config: {
        ...useRedTeamConfig.getState().config,
        target: { id: 'google:gemini-3.8-flash', config: {} },
      },
    }),
  );
  expect(model()).toHaveValue('google:gemini-3.8-flash');
  expect(model()).toHaveAttribute(
    'placeholder',
    'google:gemini-3.8-flash, google:gemini-3.5-flash-lite',
  );
  expect(screen.getByRole('link', { name: /Google.*documentation/ })).toHaveAttribute(
    'href',
    'https://www.promptfoo.dev/docs/providers/google',
  );
  expect(screen.queryByRole('link', { name: /OpenAI documentation/ })).toBeNull();
});

describe('FoundationModelConfiguration', () => {
  let mockUpdateCustomTarget: (field: string, value: unknown) => void;

  beforeEach(() => {
    mockUpdateCustomTarget = vi.fn();
  });

  it('preserves Vertex Claude’s effective nested cap when switching to Gemini', async () => {
    const user = userEvent.setup();
    render(
      <FoundationModelConfiguration
        selectedTarget={{
          id: 'vertex:claude-sonnet-5-5',
          config: { max_tokens: 24, generationConfig: { maxOutputTokens: 48, seed: 5 } },
        }}
        updateCustomTarget={mockUpdateCustomTarget}
        providerType="vertex"
      />,
    );
    await user.click(screen.getByLabelText(/Model ID/));
    await user.keyboard('{Control>}a{/Control}');
    await user.paste('vertex:gemini-3.8-flash');
    expect(mockUpdateCustomTarget).toHaveBeenCalledWith('config', {
      generationConfig: { maxOutputTokens: 48, seed: 5 },
    });
  });

  it('edits a Vertex Claude cap without leaving its nested cap in control', async () => {
    const user = userEvent.setup();
    render(
      <FoundationModelConfiguration
        selectedTarget={{
          id: 'vertex:claude-sonnet-5-5',
          config: { max_tokens: 24, generationConfig: { maxOutputTokens: 48, seed: 5 } },
        }}
        updateCustomTarget={mockUpdateCustomTarget}
        providerType="vertex"
      />,
    );
    await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
    const cap = screen.getByLabelText('Max Tokens');
    expect(cap).toHaveValue(48);
    await user.tripleClick(cap);
    await user.paste('96');
    expect(mockUpdateCustomTarget).toHaveBeenLastCalledWith('config', {
      max_tokens: 96,
      generationConfig: { seed: 5 },
    });
  });

  it('shows the effective Vertex endpoint for a Google Interactions target', async () => {
    const user = userEvent.setup();
    render(
      <FoundationModelConfiguration
        selectedTarget={{
          id: 'google:interactions:gemini-omni-flash-preview',
          config: {
            vertexai: true,
            apiHost: 'ignored.example',
            apiBaseUrl: 'https://effective.example/v1',
          },
        }}
        updateCustomTarget={mockUpdateCustomTarget}
        providerType="google"
      />,
    );
    await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
    const endpoint = screen.getByLabelText('API Base URL');
    expect(endpoint).toHaveValue('https://effective.example/v1');
    await user.click(endpoint);
    await user.keyboard('{Control>}a{/Control}');
    await user.paste('https://new.example/v1');
    expect(mockUpdateCustomTarget).toHaveBeenLastCalledWith('apiBaseUrl', 'https://new.example/v1');
  });

  it.each([
    ['vertex:claude-sonnet-5-5', 'max_tokens'],
    ['vertex:meta/llama-4-scout-17b-16e-instruct-maas', 'maxOutputTokens'],
  ])(
    'moves the effective nested Gemini cap to %s without mutating the imported config',
    async (id, field) => {
      const user = userEvent.setup();
      const config = {
        generationConfig: { maxOutputTokens: 24, seed: 5 },
        passthrough: { generationConfig: { maxOutputTokens: 48, seed: 7 } },
      };
      render(
        <FoundationModelConfiguration
          selectedTarget={{ id: 'vertex:gemini-3.8-flash', config }}
          updateCustomTarget={mockUpdateCustomTarget}
          providerType="vertex"
        />,
      );
      await user.click(screen.getByLabelText(/Model ID/));
      await user.keyboard('{Control>}a{/Control}');
      await user.paste(id);
      expect(mockUpdateCustomTarget).toHaveBeenCalledWith('config', {
        [field]: 48,
        generationConfig: { seed: 5 },
        passthrough: { generationConfig: { seed: 7 } },
      });
      expect(config.generationConfig.maxOutputTokens).toBe(24);
      expect(config.passthrough.generationConfig.maxOutputTokens).toBe(48);
    },
  );
});

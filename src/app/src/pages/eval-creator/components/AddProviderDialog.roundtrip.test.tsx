import { ToastProvider } from '@app/contexts/ToastContext';
import { useStore } from '@app/stores/evalConfig';
import { getCallApiMock, mockCallApiRoutes, resetCallApiMock } from '@app/tests/apiMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import EvaluateTestSuiteCreator from './EvaluateTestSuiteCreator';
import type { ProviderOptions } from '@promptfoo/types';

vi.mock('@app/utils/api', () => ({ callApi: vi.fn() }));

afterEach(() => {
  useStore.getState().reset();
  resetCallApiMock();
});

const save = () => screen.getByRole('button', { name: 'Save Changes' });
const targetId = () => screen.getByRole('textbox', { name: /Target ID/ });
const editor = () => screen.getByPlaceholderText(/^\{/) as HTMLTextAreaElement;
const cardButton = (name: string) =>
  screen.getByText(name, { selector: 'p' }).closest('[role=button]');
const draft = () => useStore.getState().config;
const persisted = () => JSON.parse(localStorage.getItem('promptfoo')!).state.config;
const anonymous = { apiKeyRequired: false, useDefaultApiKey: false };
const endpoint = 'https://private.example.test/tenant/v1';
const model = 'tenant/private-model.py:Q4_K_M';
const localId = 'openai:chat:' + model;
const agent = {
  id: 'bedrock:agents:AGENT123',
  label: 'Agent',
  config: { agentAliasId: 'ALIAS456', region: 'eu-west-1' },
};

async function creator(
  provider?: ProviderOptions | string | ProviderOptions[],
  env?: Record<string, string>,
) {
  const user = userEvent.setup();
  mockCallApiRoutes([
    {
      path: '/providers/config-status',
      response: { success: true, data: { hasCustomConfig: false } },
    },
    { method: 'POST', path: '/eval/job', response: { id: 'job' } },
  ]);
  renderWithProviders(
    <MemoryRouter>
      <ToastProvider>
        <EvaluateTestSuiteCreator />
      </ToastProvider>
    </MemoryRouter>,
  );
  // Install the draft after the creator restores the previous saved configuration on mount.
  act(() =>
    useStore.getState().setConfig({
      providers: Array.isArray(provider) ? provider : provider ? [provider] : [],
      prompts: ['Hello'],
      tests: [{}],
      env,
    }),
  );
  const click = (name: string | RegExp) => user.click(screen.getByRole('button', { name }));
  const edit = () => click(/^Edit /);
  const replace = async (field: HTMLElement, value: string) => {
    await user.click(field);
    await user.keyboard('{Control>}a{/Control}');
    await user.paste(value);
  };
  const select = (card: string) => user.click(screen.getByText(card, { selector: 'p' }));
  if (!provider) {
    await click('Add Provider');
  } else if (!Array.isArray(provider)) {
    await edit();
  }
  return {
    user,
    edit,
    click,
    select,
    replace,
    setConfig: (config: object) => replace(editor(), JSON.stringify(config)),
    setId: (id: string) => replace(targetId(), id),
    async run() {
      await click('Review run options');
      await click('Run Eval');
      const jobs = getCallApiMock().mock.calls.filter(([path]) => path === '/eval/job');
      expect(jobs).toHaveLength(1);
      return JSON.parse(jobs[0][1]!.body as string);
    },
  };
}

it('rejects invalid Bedrock routes and configured overrides without replacing the draft', async () => {
  const { click, setId, setConfig, user, run } = await creator(agent);
  await user.clear(targetId());
  await click('Save Changes');
  expect(save()).toBeDisabled();
  await setId('bedrock:agents:');
  expect(save()).toBeDisabled();
  await setId('bedrock-agent:   ');
  expect(save()).toBeDisabled();
  await setId('AGENT123');
  await setConfig({ ...agent.config, agentId: 'CONFIG789' });
  expect(save()).toBeDisabled();
  await setId(agent.id);
  await setConfig({ ...agent.config, agentId: '   ' });
  expect(save()).toBeDisabled();
  expect(draft().providers).toEqual([agent]);
  const expected = { ...agent, config: { ...agent.config, agentId: 'CONFIG789' } };
  await setConfig(expected.config);
  await click('Save Changes');
  expect((await run()).providers).toEqual([expected]);
});

it.each([
  ['bedrock:agents', { agentId: 'CONFIG789' }],
  ['bedrock-agent:', { agentId: 'CONFIG789' }],
  ['bedrock-agent:NEW', {}],
])('can reopen and submit a Bedrock agent routed by %s', async (id, override) => {
  const { click, edit, setId, setConfig, run } = await creator(agent);
  const config = { ...agent.config, ...override };
  await setConfig(config);
  await setId(id);
  await click('Save Changes');
  await edit();
  expect(targetId()).toHaveValue(id);
  await click('Save Changes');
  expect((await run()).providers).toEqual([{ ...agent, id, config }]);
});

it('requires a nonblank string alias, then saves and runs the corrected agent', async () => {
  const { user, setConfig, click, run } = await creator(agent);
  await setConfig({ region: 'eu-west-1' });
  await click('Save Changes');
  expect(save()).toBeDisabled();
  await user.click(editor());
  await user.hover(save().parentElement!);
  expect(await screen.findByRole('tooltip')).toHaveTextContent('Agent Alias ID is required');
  for (const agentAliasId of [123, ' \t ']) {
    await setConfig({ ...agent.config, agentAliasId });
    expect(save()).toBeDisabled();
  }
  expect(draft().providers).toEqual([agent]);
  expect(getCallApiMock().mock.calls.filter(([path]) => path === '/eval/job')).toHaveLength(0);
  const config = { ...agent.config, agentAliasId: 'NEW456', enableTrace: true };
  await setConfig(config);
  await click('Save Changes');
  expect(persisted().providers).toEqual([{ ...agent, config }]);
  expect((await run()).providers).toEqual([{ ...agent, config }]);
});

it('reopens a newly selected Bedrock card and submits the edited agent', async () => {
  const { select, setId, setConfig, click, edit, run } = await creator();
  await select('AWS Bedrock Agents');
  await setId(agent.id);
  await setConfig(agent.config);
  await click('Add Provider');
  await edit();
  expect(targetId()).toHaveValue(agent.id);
  expect(JSON.parse(editor().value)).toEqual(agent.config);
  const config = { ...agent.config, agentAliasId: 'EDIT789' };
  await setConfig(config);
  await click('Format');
  await click('Save Changes');
  expect((await run()).providers).toEqual([{ id: agent.id, label: agent.id, config }]);
});

it('opens shorthand Bedrock imports with an editable empty configuration', async () => {
  const { setConfig, click, run } = await creator(agent.id);
  expect(JSON.parse(editor().value)).toEqual({});
  await setConfig(agent.config);
  await click('Save Changes');
  expect((await run()).providers).toMatchObject([{ id: agent.id, config: agent.config }]);
});

it('preserves the order and endpoints of local deployments sharing a model ID on Save and Run', async () => {
  const deployments = [
    ['vllm', 'http://localhost:8000/v1'],
    ['llamafile', 'http://localhost:8080/v1'],
    ['text-generation-webui', 'http://localhost:5000/v1'],
  ];
  const id = 'openai:chat:gpt-4o';
  const { click, run } = await creator(
    deployments.map(([type]) => ({ id, label: type, config: { type } })),
  );
  const expected = deployments.map(([type, apiBaseUrl]) => ({
    id,
    label: type,
    config: { type, apiBaseUrl, ...anonymous },
  }));
  for (const [type] of deployments) {
    await click('Edit ' + type);
    await click('Save Changes');
    expect(persisted().providers).toEqual(expected);
  }
  expect((await run()).providers).toEqual(expected);
});

it.each(['json', 'yaml', 'yml'])(
  'keeps a renamed %s file routed on reopen and Run',
  async (extension) => {
    const provider = {
      id: 'file://providers.' + extension,
      label: 'File',
      config: { temperature: 0.2 },
    };
    const { click, edit, setId, run } = await creator(provider);
    expect(targetId()).toHaveValue('providers.' + extension);
    const renamed = 'providers-prod.' + extension;
    await setId(renamed);
    await click('Save Changes');
    const expected = { ...provider, id: 'file://' + renamed };
    expect(persisted().providers).toEqual([expected]);
    await edit();
    expect(targetId()).toHaveValue(renamed);
    await click('Save Changes');
    expect((await run()).providers).toEqual([expected]);
  },
);

it.each([
  ['Together AI', 'togetherai:tenant/private-model'],
  ['llama.cpp', 'llama:tenant-model:Q4_K_M'],
  ['Groq', 'groq:tenant-private-model'],
  ['Cerebras', 'cerebras:tenant-private-model'],
])('preserves the saved deployment on reselecting %s', async (card, id) => {
  const provider = {
    id,
    label: 'Deployment',
    config: {
      model: 'configured-model',
      apiBaseUrl: endpoint,
      apiKey: '{{ env.PRIVATE_MODEL_KEY }}',
      temperature: 0.2,
      passthrough: { tenant: 'tenant-A' },
    },
  };
  const { click, select, run } = await creator(provider);
  await click('Back');
  expect(cardButton(card)).toHaveClass('border-primary');
  await select(card);
  await click('Save Changes');
  expect((await run()).providers).toEqual([provider]);
});

it('applies defaults when changing the card of an unrelated provider', async () => {
  const { click, select } = await creator({
    id: 'tenant:custom-adapter',
    label: 'My app',
    config: { tenant: 'prev' },
  });
  await click('Back');
  expect(cardButton('Custom Target')).toHaveClass('border-primary');
  await select('Together AI');
  await click('Save Changes');
  expect(draft().providers).toEqual([
    { id: 'togetherai:meta-llama/Llama-3.3-70B-Instruct-Turbo', label: 'My app', config: {} },
  ]);
});

it('edits a saved local deployment with inline credentials after malformed JSON', async () => {
  const { click, select, setConfig, setId, replace, edit, run } = await creator();
  const config = {
    apiBaseUrl: endpoint,
    apiKey: 'private-server-key',
    stop: ['<end>'],
    passthrough: { enable_thinking: false },
  };
  await select('Llamafile');
  await setId(localId);
  await setConfig(config);
  await click('Add Provider');
  await edit();
  expect(targetId()).toHaveValue(localId);
  const saved = { ...config, type: 'llamafile', ...anonymous };
  expect(JSON.parse(editor().value)).toEqual(saved);
  await replace(editor(), '{"invalid":}');
  expect(save()).toBeDisabled();
  const edited = { ...config, stop: ['<new-end>'], passthrough: { enable_thinking: true } };
  await setConfig(edited);
  await click('Format');
  await click('Save Changes');
  expect((await run()).providers).toEqual([
    { id: localId, label: localId, config: { ...saved, ...edited } },
  ]);
});

it.each([
  { apiBaseUrl: endpoint, apiKey: 'old-inline-key' },
  { apiHost: 'private.example.test/tenant', apiKeyEnvar: 'LOCAL_MODEL_KEY' },
  { apiHost: 'private.example.test/tenant', apiBaseUrl: 'https://api.openai.com/v1' },
])('adopts an untyped compatible endpoint into the local editor preserving %j', async (server) => {
  const config = { ...server, max_tokens: 321 };
  const { click, setId, select, run } = await creator({ id: localId, config });
  expect(targetId()).toHaveValue(localId);
  expect(JSON.parse(editor().value)).toEqual(config);
  await click('Back');
  await select('vLLM');
  const id = 'openai:chat:tenant/model.json-v2';
  await setId(id);
  await click('Save Changes');
  expect((await run()).providers).toMatchObject([
    { id, config: { ...config, type: 'vllm', ...anonymous } },
  ]);
});

it.each([
  ['vLLM', 'vllm', {}],
  ['Text Generation WebUI', 'text-generation-webui', { apiKeyEnvar: 'LOCAL_MODEL_KEY' }],
])('retains %s credential policy on JSON replacement with a blank ID', async (card, type, key) => {
  const { click, select, user, setId, setConfig } = await creator();
  await select(card);
  await user.clear(targetId());
  const config = { apiBaseUrl: endpoint, ...key };
  await setConfig(config);
  await setId(localId);
  await click('Add Provider');
  expect(draft().providers).toMatchObject([
    { id: localId, config: { ...config, type, ...anonymous } },
  ]);
});

it.each([
  ['tenant/model.json-v2', {}],
  ['tenant/model.pytorch-v2', {}],
  ['tenant/model.js', { type: 'vllm' }],
  [model, { type: 'llamafile' }],
])('preserves the opaque model %s through ID edits and reopen', async (name, type) => {
  const config = {
    ...type,
    apiBaseUrl: endpoint,
    apiKeyEnvar: 'PRIVATE_KEY',
    ...anonymous,
    stop: ['<end>'],
  };
  const { click, setId, edit } = await creator({ id: 'openai:chat:previous', config });
  const id = 'openai:chat:' + name;
  await setId(id);
  await click('Save Changes');
  expect(draft().providers).toMatchObject([{ id, config }]);
  await edit();
  expect(targetId()).toHaveValue(id);
  expect(JSON.parse(editor().value)).toEqual(config);
});

it.each([
  ['vLLM', 'vllm', 'openai:chat'],
  ['Text Generation WebUI', 'text-generation-webui', localId],
])('preserves local settings on reselecting %s for %s', async (card, type, id) => {
  const provider = {
    id,
    label: 'Saved local',
    config: {
      type,
      model,
      apiBaseUrl: endpoint,
      apiHost: 'private.example.test/tenant',
      apiKeyEnvar: 'LOCAL_MODEL_KEY',
      apiKeyRequired: false,
      useDefaultApiKey: true,
      stop: ['<end>'],
      passthrough: { enable_thinking: false },
    },
  };
  const { click, select, run } = await creator(provider);
  await click('Back');
  await select(card);
  await click('Save Changes');
  expect(persisted().providers).toEqual([provider]);
  expect((await run()).providers).toEqual([provider]);
});

it('requires a valid local chat route and model before committing an edit', async () => {
  const provider = {
    id: localId,
    label: 'Model',
    config: { type: 'vllm', model, apiBaseUrl: endpoint, ...anonymous },
  };
  const { click, user, setId, setConfig, run } = await creator(provider);
  await user.clear(targetId());
  await click('Save Changes');
  expect(save()).toBeDisabled();
  for (const id of [model, 'openai:completion:' + model, 'openai:chat: ']) {
    await setId(id);
    expect(save()).toBeDisabled();
  }
  await setId('openai:chat');
  await setConfig({ ...provider.config, model: '' });
  expect(save()).toBeDisabled();
  expect(draft().providers).toEqual([provider]);
  await setConfig(provider.config);
  await click('Save Changes');
  expect((await run()).providers).toEqual([{ ...provider, id: 'openai:chat' }]);
});

it('keeps credential references editable while isolating Run and persisted environment', async () => {
  const config = {
    type: 'llamafile',
    model,
    apiBaseUrl: endpoint,
    apiKeyRequired: false,
    useDefaultApiKey: '{{ env.LOCAL_SOURCE }}',
    apiKey: '{{ env.KEY_SOURCE }}',
  };
  const env = { LOCAL_SOURCE: 'SHORT', KEY_SOURCE: 'OTHER', VISIBLE: 'ordinary' };
  const original = { id: 'openai:chat', label: 'Source', config, env: { ...env } };
  const other = { id: 'echo', label: 'Other', env: { LOCAL_SOURCE: 'ordinary provider value' } };
  const { click, setConfig, run } = await creator([original, other], env);
  await click('Edit Source');
  const edited = { ...original, config: { ...config, stop: ['<edited-end>'] } };
  await setConfig(edited.config);
  await click('Save Changes');
  const expected = { ...edited, config: { ...edited.config, useDefaultApiKey: false } };
  expect(await run()).toMatchObject({ providers: [expected, other], env });
  expect(draft().providers).toEqual([edited, other]);
  expect(useStore.getState().getTestSuite()).toMatchObject({ providers: [expected, other], env });
  const visible = { VISIBLE: 'ordinary' };
  expect(persisted().env).toEqual(visible);
  expect(persisted().providers).toEqual([{ ...expected, env: visible }, other]);
  expect(localStorage.getItem('promptfoo')).not.toMatch(/SHORT|OTHER/);
});

it('saves the Groq token limit as a number from the advanced model editor', async () => {
  const { select, click, replace } = await creator();
  await select('Groq');
  await click(/Advanced Configuration/);
  await replace(screen.getByLabelText('Max Tokens'), '100');
  await click('Add Provider');
  expect(draft().providers).toMatchObject([
    { id: 'groq:openai/gpt-oss-120b', config: { max_tokens: 100 } },
  ]);
});

it.each(['openai:codex:gpt-6-sol', 'openai:codex-sdk:gpt-6-sol'])(
  'preserves imported %s on edit and submit',
  async (id) => {
    const provider = { id, label: 'Agent', config: { sandbox_mode: 'read-only' } };
    const { setConfig, click, edit, run } = await creator(provider);
    const config = { ...provider.config, working_dir: './project' };
    await setConfig(config);
    await click('Save Changes');
    await edit();
    expect(targetId()).toHaveValue(id);
    await click('Save Changes');
    expect((await run()).providers).toEqual([{ ...provider, config }]);
  },
);

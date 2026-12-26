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
  const { click, edit, setId, setConfig, user, run } = await creator(agent);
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
  const config = { ...agent.config, agentId: 'CONFIG789' };
  await setConfig(config);
  expect(save()).toBeEnabled();
  await setId('bedrock:agents');
  await click('Save Changes');
  await edit();
  expect(targetId()).toHaveValue('bedrock:agents');
  await click('Save Changes');
  expect((await run()).providers).toEqual([{ ...agent, id: 'bedrock:agents', config }]);
});

it('opens a shorthand agent import and only saves the corrected alias', async () => {
  const { user, setConfig, click, run } = await creator(agent.id);
  expect(JSON.parse(editor().value)).toEqual({});
  await click('Save Changes');
  expect(save()).toBeDisabled();
  await user.click(editor());
  await user.hover(save().parentElement!);
  expect(await screen.findByRole('tooltip')).toHaveTextContent('Agent Alias ID is required');
  for (const agentAliasId of [123, ' \t ']) {
    await setConfig({ ...agent.config, agentAliasId });
    expect(save()).toBeDisabled();
  }
  expect(draft().providers).toEqual([agent.id]);
  const config = { ...agent.config, agentAliasId: 'NEW456', enableTrace: true };
  await setConfig(config);
  await click('Save Changes');
  const expected = [{ id: agent.id, label: agent.id, config }];
  expect(persisted().providers).toEqual(expected);
  expect((await run()).providers).toEqual(expected);
});

it('validates a new Custom Target and submits its saved settings', async () => {
  const { select, click, setId, replace, setConfig, edit, run } = await creator();
  const provider = { id: 'echo', label: 'echo', config: { prefix: 'custom QA' } };
  const add = () => screen.getByRole('button', { name: 'Add Provider' });

  await select('Custom Target');
  expect(screen.getByRole('heading', { name: 'Configure Provider' })).toBeVisible();
  expect(targetId()).toHaveValue('');
  await click('Add Provider');
  expect(add()).toBeDisabled();
  expect(draft().providers).toEqual([]);

  await click('Back');
  await select('Custom Target');
  expect(add()).toBeEnabled();
  await setId(provider.id);
  await replace(editor(), '{"invalid":}');
  expect(add()).toBeDisabled();
  expect(draft().providers).toEqual([]);
  await setConfig(provider.config);
  await click('Add Provider');
  expect(draft().providers).toEqual([provider]);
  expect(persisted().providers).toEqual([provider]);

  await edit();
  expect(targetId()).toHaveValue(provider.id);
  expect(editor()).toHaveValue(JSON.stringify(provider.config, null, 2));
  await click('Save Changes');
  expect((await run()).providers).toEqual([provider]);
});

it('reopens a newly selected Bedrock card and submits the edited agent', async () => {
  const { select, setId, setConfig, click, edit, run } = await creator();
  await select('AWS Bedrock Agents');
  const id = 'bedrock-agent:NEW';
  await setId(id);
  await setConfig(agent.config);
  await click('Add Provider');
  await edit();
  expect(targetId()).toHaveValue(id);
  expect(JSON.parse(editor().value)).toEqual(agent.config);
  const config = { ...agent.config, agentAliasId: 'EDIT789' };
  await setConfig(config);
  await click('Format');
  await click('Save Changes');
  expect((await run()).providers).toEqual([{ id, label: id, config }]);
});

it('edits only the selected deployment when several local servers share the same chat ID', async () => {
  const id = 'openai:chat:gpt-4o';
  const { click, setConfig, run } = await creator(
    ['vllm', 'llamafile', 'text-generation-webui'].map((type) => ({
      id,
      label: type,
      config: { type },
    })),
  );
  await click('Edit llamafile');
  expect(JSON.parse(editor().value).apiBaseUrl).toBe('http://localhost:8080/v1');
  await setConfig({ apiBaseUrl: endpoint });
  await click('Save Changes');
  const expected = [
    ['vllm', 'http://localhost:8000/v1'],
    ['llamafile', endpoint],
    ['text-generation-webui', 'http://localhost:5000/v1'],
  ].map(([type, apiBaseUrl]) => ({ id, label: type, config: { type, apiBaseUrl, ...anonymous } }));
  expect(persisted().providers).toEqual(expected);
  expect((await run()).providers).toEqual(expected);
});

it('reopens and runs a renamed provider file with its file prefix', async () => {
  const provider = { id: 'file://providers.json', label: 'File', config: { temperature: 0.2 } };
  const { click, edit, setId, run } = await creator(provider);
  expect(targetId()).toHaveValue('providers.json');
  await setId('providers-prod.yaml');
  await click('Save Changes');
  const expected = { ...provider, id: 'file://providers-prod.yaml' };
  expect(persisted().providers).toEqual([expected]);
  await edit();
  expect(targetId()).toHaveValue('providers-prod.yaml');
  await click('Save Changes');
  expect((await run()).providers).toEqual([expected]);
});

it.each([
  ['Together AI', 'togetherai:tenant/private-model:revision'],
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
  if (card === 'Cerebras') {
    await click(/Advanced Configuration/);
    expect(screen.getByText(/CEREBRAS_API_KEY/)).toBeVisible();
  }
  await click('Back');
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
  expect(screen.getByRole('button', { name: /^Custom Target/ })).toHaveClass('border-primary');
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

it('uses the private host over a native base URL on import, reopen and local card selection', async () => {
  const config = {
    apiHost: 'private.example.test/tenant',
    apiBaseUrl: 'https://api.openai.com/v1',
    apiKey: 'private-server-key',
    max_tokens: 321,
  };
  const { click, setId, edit, select, run } = await creator({ id: localId, config });
  const id = 'openai:chat:tenant/model.json-v2';
  await setId(id);
  await click('Save Changes');
  await edit();
  expect(targetId()).toHaveValue(id);
  expect(JSON.parse(editor().value)).toEqual(config);
  await click('Back');
  await select('vLLM');
  await click('Save Changes');
  expect((await run()).providers).toMatchObject([
    { id, config: { ...config, type: 'vllm', ...anonymous } },
  ]);
  expect(localStorage.getItem('promptfoo')).not.toContain(config.apiKey);
});

it('keeps local credential isolation when replacing the configuration with a blank ID', async () => {
  const { click, select, user, setId, setConfig, edit } = await creator();
  await select('Text Generation WebUI');
  await user.clear(targetId());
  const config = { apiBaseUrl: endpoint, apiKeyEnvar: 'LOCAL_MODEL_KEY' };
  await setConfig(config);
  const id = 'openai:chat:tenant/model.js';
  await setId(id);
  await click('Add Provider');
  const saved = { ...config, type: 'text-generation-webui', ...anonymous };
  expect(draft().providers).toMatchObject([{ id, config: saved }]);
  await edit();
  expect(targetId()).toHaveValue(id);
  expect(JSON.parse(editor().value)).toEqual(saved);
});

it('preserves the configured model and credential opt-in when reselecting vLLM', async () => {
  const provider = {
    id: 'openai:chat',
    label: 'Saved local',
    config: {
      type: 'vllm',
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
  await select('vLLM');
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

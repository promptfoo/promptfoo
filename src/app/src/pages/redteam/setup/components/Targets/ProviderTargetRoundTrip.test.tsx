import { act, screen } from '@testing-library/react';
import * as yaml from 'js-yaml';
import { beforeEach, expect, it } from 'vitest';
import { useRedTeamConfig } from '../../hooks/useRedTeamConfig';
import { generateOrderedYaml } from '../../utils/yamlHelpers';
import {
  back,
  details,
  editor,
  importTarget,
  next,
  resetWizard,
  settings,
  targetId,
  validation,
  wizard,
} from './wizardTestutils';

import type { ProviderOptions } from '../../types';

beforeEach(resetWizard);
const format = () => screen.getByRole('button', { name: 'Format' });
const target = () => settings().config.target;
const exported = () =>
  (yaml.load(generateOrderedYaml(settings().config)) as { targets: ProviderOptions[] }).targets[0];
const model = 'tenant/served-model.py:Q4_K_M';
const localId = 'openai:chat:' + model;
const connection = {
  model,
  apiKeyRequired: false,
  useDefaultApiKey: true,
  apiBaseUrl: 'https://local.example.test/tenant/v1',
  apiHost: 'private.example.test/tenant',
  apiKeyEnvar: 'LOCAL_MODEL_KEY',
  stop: ['<end>'],
  passthrough: { chat_template_kwargs: { enable_thinking: false } },
};
const endpoint = 'https://private.example.test/custom/v1';
const anonymous = { apiKeyRequired: false, useDefaultApiKey: false };

it('blocks invalid Bedrock agent edits until both the route and alias are corrected', async () => {
  const config = { agentAliasId: 'NEW456', agentId: 'CONFIG789', region: 'eu-west-1' };
  importTarget({
    id: 'bedrock:agents:AGENT123',
    label: 'Agent',
    config: { ...config, agentAliasId: 'OLD456' },
  });
  const { user, replace } = wizard('config');
  await replace(targetId(), 'AGENT123');
  await user.click(next());
  expect(screen.getAllByText(/Bedrock agent ID must use/)[0]).toBeVisible();
  expect(next()).toBeDisabled();

  await replace(targetId(), 'bedrock:agents:AGENT123');
  await replace(editor(), JSON.stringify({ ...config, agentId: '   ' }));
  expect(next()).toBeDisabled();
  expect(screen.getAllByText(/Agent ID is required/)[0]).toBeVisible();
  await replace(editor(), JSON.stringify({ ...config, agentAliasId: 123 }));
  expect(screen.getAllByText('Agent Alias ID is required')[0]).toBeVisible();
  expect(next()).toBeDisabled();

  await replace(targetId(), 'bedrock-agent:');
  await replace(editor(), JSON.stringify(config));
  await user.click(next());
  expect(details()).toBeVisible();
  expect(JSON.parse(localStorage.getItem('redTeamConfig')!).state.config.target).toEqual({
    id: 'bedrock-agent:',
    label: 'Agent',
    config,
  });
});

async function select(name: string) {
  importTarget({ id: 'openai:gpt-6-sol', label: 'Deployment', config: {} });
  const view = wizard();
  await view.user.click(screen.getByText(name));
  await view.user.click(next());
  return view;
}

it('validates the saved model and bare route after reselecting Llamafile', async () => {
  const config = { ...connection, type: 'llamafile' as const };
  const provider = { id: 'openai:chat', label: 'Saved local', config };
  useRedTeamConfig.setState({
    config: { ...settings().config, target: provider },
    providerType: undefined,
  });
  const { user, replace } = wizard();
  expect(settings().providerType).toBe('llamafile');
  await user.click(screen.getByText('Llamafile'));
  await user.click(next());
  expect(screen.getByRole('heading', { name: 'Llamafile' })).toBeVisible();
  expect(targetId()).toHaveValue(provider.id);
  expect(JSON.parse(editor().value)).toEqual(config);

  await replace(targetId(), model);
  await user.click(next());
  expect(next()).toBeDisabled();
  expect(screen.getAllByText(/Local provider ID must be/)[0]).toBeVisible();
  for (const id of ['openai:completion:' + model, 'openai:chat: ']) {
    await replace(targetId(), id);
    expect(next()).toBeDisabled();
  }
  await replace(targetId(), provider.id);
  await replace(editor(), JSON.stringify({ ...config, model: '  ' }));
  expect(next()).toBeDisabled();
  expect(screen.getAllByText(/A served model is required/)[0]).toBeVisible();
  await replace(editor(), JSON.stringify(config));
  await user.click(next());
  expect(details()).toBeVisible();
  expect(JSON.parse(localStorage.getItem('redTeamConfig')!).state.config.target).toEqual(provider);
});

it('advances with an arbitrary custom route', async () => {
  const provider = { id: 'my-custom:opaque/model', label: 'Saved custom', config: connection };
  importTarget(provider);
  const { user } = wizard('config');
  await user.click(next());
  expect(details()).toBeVisible();
  expect(target()).toEqual(provider);
});

it('lets a restored gateway key be replaced in the provider editor', async () => {
  const config = { portkeyApiBaseUrl: endpoint, portkeyApiKey: 'private-test-key' };
  importTarget({ id: 'portkey:example', label: 'Gateway', config });
  await useRedTeamConfig.persist.rehydrate();
  const { replace, user } = wizard('config');
  expect(JSON.parse(editor().value).portkeyApiKey).toBe('[Re-enter credential]');
  const corrected = { ...config, portkeyApiKey: '{{ env.GATEWAY_KEY }}' };
  await replace(editor(), JSON.stringify(corrected));
  await user.click(next());
  expect(details()).toBeVisible();
  expect(exported().config).toEqual(corrected);
});

it('retains the selected server and key isolation after complete JSON and ID replacement', async () => {
  const { user, replace } = await select('Text Generation WebUI');
  const type = 'text-generation-webui';
  const apiBaseUrl = 'http://localhost:5000/v1';
  await user.clear(targetId());
  const draft = '{"apiKeyEnvar":';
  await replace(editor(), draft);
  expect(validation().targetConfigDraft).toBe(draft);
  const config = { apiKeyEnvar: 'LOCAL_MODEL_KEY', max_tokens: 100 };
  await replace(editor(), JSON.stringify(config));
  expect(validation().targetConfigDraft).toBeNull();
  await replace(targetId(), localId);
  const expected = {
    id: localId,
    label: 'Deployment',
    config: { ...config, apiBaseUrl, type, ...anonymous },
  };
  expect(target()).toEqual(expected);
  await user.click(format());
  expect(JSON.parse(editor().value)).toEqual(expected.config);
  expect(exported()).toEqual(expected);
  await replace(editor(), JSON.stringify(connection));
  const saved = { ...expected, config: { ...connection, type } };
  await user.click(back());
  importTarget(exported());
  expect(settings().providerType).toBe(type);
  await user.click(screen.getByText('Text Generation WebUI'));
  await user.click(next());
  expect(screen.getByRole('heading', { name: 'Text Generation WebUI' })).toBeVisible();
  expect(targetId()).toHaveValue(localId);
  expect(JSON.parse(editor().value)).toEqual(saved.config);
  expect(JSON.parse(localStorage.getItem('redTeamConfig')!).state.config.target).toEqual(saved);
});

it('keeps anonymous local edits anonymous while the ID is blank and respects an explicit fallback opt-in', async () => {
  const { user, replace } = await select('vLLM');
  await user.clear(targetId());
  await replace(editor(), JSON.stringify({ apiBaseUrl: endpoint }));
  await replace(targetId(), localId);
  expect(target().config).toEqual({ apiBaseUrl: endpoint, type: 'vllm', ...anonymous });
  const optIn = { apiBaseUrl: endpoint, useDefaultApiKey: true, apiKeyRequired: true };
  await replace(editor(), JSON.stringify(optIn));
  await user.click(format());
  expect(exported().config).toEqual({ ...optIn, type: 'vllm' });
});

it('keeps a key selector editable and exports a boolean credential policy', async () => {
  const env = { LOCAL_SOURCE: 'SHORT', KEY_SOURCE: 'OTHER', VISIBLE: 'ordinary' };
  const initial = { ...settings().config, env };
  settings().setFullConfig(initial);
  const { replace } = await select('vLLM');
  await replace(targetId(), 'openai:chat');
  const defaults = { type: 'vllm', apiBaseUrl: 'http://localhost:8000/v1', apiKeyRequired: false };
  await replace(editor(), '{"useDefaultApiKey":"false"}');
  expect(target().config).toEqual({ ...defaults, useDefaultApiKey: 'false' });
  await replace(editor(), '{"useDefaultApiKey":null}');
  expect(target().config).toEqual({ ...defaults, useDefaultApiKey: false });
  const config = {
    ...connection,
    type: 'vllm',
    useDefaultApiKey: '{{ env.LOCAL_SOURCE }}',
    apiKey: '{{ env.KEY_SOURCE }}',
  };
  await replace(editor(), JSON.stringify(config));
  const live = { id: 'openai:chat', label: 'Deployment', config };
  expect(settings().config).toMatchObject({ target: live, env });
  const stored = localStorage.getItem('redTeamConfig')!;
  expect(JSON.parse(stored).state.config).toMatchObject({
    target: live,
    env: {
      LOCAL_SOURCE: '[Re-enter credential]',
      KEY_SOURCE: '[Re-enter credential]',
      VISIBLE: 'ordinary',
    },
  });
  expect(stored).not.toMatch(/SHORT|OTHER/);
  await act(async () => {
    useRedTeamConfig.setState(useRedTeamConfig.getInitialState());
    localStorage.setItem('redTeamConfig', stored);
    await useRedTeamConfig.persist.rehydrate();
  });
  expect(settings().config).toMatchObject({ target: live, env: { VISIBLE: 'ordinary' } });
  expect(exported()).toEqual({ ...live, config: { ...live.config, useDefaultApiKey: false } });
});

it('keeps native settings literal when switching the ID and config from vLLM to Ollama', async () => {
  const { user, replace } = await select('vLLM');
  await user.clear(targetId());
  await replace(editor(), '{"num_predict":100}');
  await replace(targetId(), 'ollama:tenant/model.py');
  expect(target()).toEqual({
    label: 'Deployment',
    id: 'ollama:tenant/model.py',
    config: { num_predict: 100 },
  });
});

it.each([
  [
    'apiBaseUrl',
    {
      apiBaseUrl: endpoint,
      apiKey: 'private-test-key',
      stop: ['<end>'],
      passthrough: { chat_template_kwargs: { enable_thinking: false } },
    },
  ],
  ['apiHost', { apiHost: 'private.example.test/tenant', apiKeyEnvar: 'LOCAL_MODEL_KEY' }],
] as const)(
  'recovers an untyped %s import, preserving credentials when selecting its local editor',
  async (_field, config) => {
    const saved = { id: localId, label: 'Deployment', config };
    useRedTeamConfig.setState({
      config: { ...settings().config, target: saved },
      providerType: undefined,
    });
    const { user } = wizard();
    expect(settings().providerType).toBe('custom');
    await user.click(next());
    expect(JSON.parse(editor().value)).toEqual(config);
    await user.click(back());
    await user.click(screen.getByText('vLLM'));
    expect(exported()).toEqual({
      ...saved,
      config: { apiBaseUrl: 'http://localhost:8000/v1', ...config, type: 'vllm', ...anonymous },
    });
    await user.click(screen.getByText('Llamafile'));
    expect(target().config).toEqual({
      apiBaseUrl: 'http://localhost:8080/v1',
      type: 'llamafile',
      ...anonymous,
    });
  },
);

it('reopens an exported llama.cpp runtime alias with the original native settings', async () => {
  const id = 'llama:private/model:Q4_K_M';
  const config = { n_predict: 91 };
  const { replace, user } = await select('llama.cpp');
  await replace(targetId(), id);
  await replace(editor(), JSON.stringify(config));
  const saved = exported();
  expect(saved).toEqual({ id, config, label: 'Deployment' });
  await user.click(back());
  importTarget(saved);
  expect(settings().providerType).toBe('llama.cpp');
  await user.click(screen.getByText('llama.cpp'));
  await user.click(next());
  expect(targetId()).toHaveValue(id);
  expect(JSON.parse(editor().value)).toEqual(config);
  const edited = { ...config, temperature: 0.6 };
  await replace(editor(), JSON.stringify(edited));
  expect(target()).toEqual({ ...saved, config: edited });
});

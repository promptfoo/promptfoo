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
function agent() {
  importTarget({
    id: 'bedrock:agents:AGENT123',
    label: 'Agent',
    config: { agentAliasId: 'ALIAS456', region: 'eu-west-1' },
  });
  return wizard('config');
}

it.each([
  ['AGENT123', 'CONFIG789', /Bedrock agent ID must use/],
  ['bedrock:agents:', undefined, /Agent ID is required/],
  ['bedrock-agent:   ', undefined, /Agent ID is required/],
  ['bedrock:agents:AGENT123', '   ', /Agent ID is required/],
] as const)('blocks agent path %j with configured ID %j', async (id, agentId, error) => {
  const { user, replace } = agent();
  await replace(editor(), JSON.stringify({ agentAliasId: 'ALIAS456', agentId }));
  await replace(targetId(), id);
  await user.click(next());
  expect(screen.getAllByText(error)[0]).toBeVisible();
  expect(next()).toBeDisabled();
});

it.each([
  ['bedrock:agents:AGENT123', {}],
  ['bedrock-agent:AGENT123', {}],
  ['bedrock:agents', { agentId: 'CONFIG789' }],
  ['bedrock-agent:', { agentId: 'CONFIG789' }],
] as const)('advances with the effective agent ID for %s', async (id, override) => {
  const config = { agentAliasId: 'ALIAS456', ...override };
  const { user, replace } = agent();
  await replace(targetId(), id);
  await replace(editor(), JSON.stringify(config));
  await user.click(next());
  expect(details()).toBeVisible();
  expect(target()).toEqual({ id, label: 'Agent', config });
});

it('requires a nonblank string alias and persists a corrected Bedrock agent', async () => {
  const { user, replace } = agent();
  for (const agentAliasId of [undefined, 123, ' \t ']) {
    await replace(editor(), JSON.stringify({ agentAliasId }));
    await user.click(next());
    expect(screen.getAllByText('Agent Alias ID is required')[0]).toBeVisible();
    expect(next()).toBeDisabled();
  }
  const config = { agentAliasId: 'NEW456', region: 'us-east-1', enableTrace: true };
  await replace(editor(), JSON.stringify(config));
  await user.click(next());
  expect(details()).toBeVisible();
  expect(JSON.parse(localStorage.getItem('redTeamConfig')!).state.config.target).toEqual({
    id: 'bedrock:agents:AGENT123',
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
  importTarget(exported());
  expect(settings().providerType).toBe(type);
  expect(targetId()).toHaveValue(localId);
  expect(JSON.parse(editor().value)).toEqual(expected.config);
  await replace(editor(), JSON.stringify(connection));
  const saved = { ...expected, config: { ...connection, type } };
  await user.click(back());
  importTarget(exported());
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
  const saved = { id: 'openai:chat', label: 'Deployment', config };
  expect(settings().config).toMatchObject({ target: saved, env });
  const stored = localStorage.getItem('redTeamConfig')!;
  expect(JSON.parse(stored).state.config).toMatchObject({ target: saved, env });
  await act(async () => {
    useRedTeamConfig.setState(useRedTeamConfig.getInitialState());
    localStorage.setItem('redTeamConfig', stored);
    await useRedTeamConfig.persist.rehydrate();
  });
  expect(settings().config).toMatchObject({ target: saved, env });
  expect(exported()).toEqual({ ...saved, config: { ...config, useDefaultApiKey: false } });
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
    const normalized = exported();
    expect(normalized).toMatchObject({
      ...saved,
      config: { ...config, type: 'vllm', ...anonymous },
    });
    importTarget(normalized);
    expect(settings().providerType).toBe('vllm');
    await user.click(screen.getByText('vLLM'));
    await user.click(next());
    expect(targetId()).toHaveValue(localId);
    expect(JSON.parse(editor().value)).toEqual(normalized.config);
    await user.click(back());
    await user.click(screen.getByText('Llamafile'));
    expect(target().config).toEqual({
      apiBaseUrl: 'http://localhost:8080/v1',
      type: 'llamafile',
      ...anonymous,
    });
  },
);

it.each([
  [
    'Together AI',
    'together',
    'togetherai:my-organization/private-model:revision',
    { apiKey: 'private-test-key', apiBaseUrl: endpoint },
  ],
  ['llama.cpp', 'llama.cpp', 'llama:private/model:Q4_K_M', { n_predict: 91 }],
  [
    'AWS Bedrock Agents',
    'bedrock-agent',
    'bedrock:agents:AGENT123',
    { agentAliasId: 'ALIAS456', region: 'eu-west-1' },
  ],
] as const)('keeps %s editable after loading its runtime alias', async (name, type, id, config) => {
  const { replace, user } = await select(name);
  await replace(targetId(), id);
  await replace(editor(), JSON.stringify(config));
  const saved = exported();
  expect(saved).toEqual({ id, config, label: 'Deployment' });
  await user.click(back());
  importTarget(saved);
  expect(settings().providerType).toBe(type);
  await user.click(screen.getByText(name));
  await user.click(next());
  expect(targetId()).toHaveValue(id);
  expect(JSON.parse(editor().value)).toEqual(config);
  const edited = { ...config, temperature: 0.6 };
  await replace(editor(), JSON.stringify(edited));
  expect(target()).toEqual({ ...saved, config: edited });
});

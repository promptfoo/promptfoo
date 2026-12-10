import { resolveObjectURL } from 'node:buffer';

import { ToastContext } from '@app/contexts/ToastContextDef';
import { useStore } from '@app/stores/evalConfig';
import { captureDownloads } from '@app/tests/downloads';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { dump, load } from 'js-yaml';
import { beforeEach, expect, it, vi } from 'vitest';
import YamlEditor from './YamlEditor';

const schema = '# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json';
const config = () => useStore.getState().config;
const button = (name: string) => screen.getByRole('button', { name });

function openEditor(props: React.ComponentProps<typeof YamlEditor> = {}) {
  const user = userEvent.setup();
  const showToast = vi.fn();
  const { unmount } = render(
    <ToastContext.Provider value={{ showToast }}>
      <YamlEditor {...props} />
    </ToastContext.Provider>,
  );
  const editor = screen.getByRole<HTMLTextAreaElement>('textbox', {
    name: props.readOnly ? 'YAML configuration preview' : 'YAML configuration editor',
  });
  async function replace(content: string) {
    await user.click(editor);
    await user.keyboard('{Control>}a{/Control}');
    await user.paste(content);
  }
  return { editor, user, replace, showToast, unmount };
}

function reopenProviders() {
  return (load(openEditor().editor.value) as { providers: unknown }).providers;
}

beforeEach(() => useStore.getState().reset());

it('exports run options, default assertions and derived metrics from the form draft', () => {
  const draft = {
    evaluateOptions: { repeat: 3 },
    defaultTest: { assert: [{ type: 'llm-rubric' as const, value: 'Names the source' }] },
    derivedMetrics: [{ name: 'precision', value: 'tp / (tp + fp)' }],
  };
  useStore.getState().setConfig(draft);
  const { editor } = openEditor();
  expect(editor.value.split('\n')[0]).toBe(schema);
  expect(load(editor.value)).toMatchObject(draft);
});

it('opens an explicit configuration in preference to the form draft', () => {
  const initialConfig = { description: 'Initial config', providers: [{ id: 'echo' }] };
  const { editor } = openEditor({ initialConfig });
  expect(load(editor.value)).toEqual(initialConfig);
});

it('previews and copies the supplied red team YAML without exposing editing actions', async () => {
  const initialYaml = schema + '\n# From review\nproviders: [echo]';
  const { editor, user } = openEditor({ initialYaml, readOnly: true });
  expect(editor).toHaveValue(initialYaml);
  expect(editor).toBeDisabled();
  expect(editor).not.toHaveAttribute('aria-keyshortcuts');
  expect(screen.queryByRole('button', { name: /save|discard|download/i })).toBeNull();
  expect(screen.queryByText('Run in CLI')).toBeNull();
  await user.click(button('Copy YAML configuration'));
  expect(await navigator.clipboard.readText()).toBe(initialYaml);
});

it('saves an incomplete draft with Ctrl+S without adding defaults or dropping fields', async () => {
  const { editor, user, replace, showToast } = openEditor();
  const save = button('Save');
  const discard = button('Discard Changes');
  expect(editor).toHaveAttribute('aria-keyshortcuts', 'Control+S Meta+S');
  expect(save).toBeDisabled();
  expect(discard).toBeDisabled();
  expect(screen.queryByText(/Unsaved changes/)).toBeNull();
  const draft = structuredClone(config());
  const yaml = 'tracing: {otlp: {http: {}}}\nextensions: null\ncustom: keep';
  await replace(yaml);
  expect(config()).toEqual(draft);
  expect(screen.getByText(/Unsaved changes/)).toBeVisible();
  expect(save).toBeEnabled();
  expect(discard).toBeEnabled();

  await user.keyboard('{Control>}s{/Control}');
  expect(config()).toMatchObject({ extensions: null, custom: 'keep' });
  expect(config().tracing).toEqual({ otlp: { http: {} } });
  expect(editor).toHaveValue(yaml);
  expect(save).toBeDisabled();
  expect(discard).toBeDisabled();
  expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/saved/i), 'success');
});

it('retains the authored target alias and comment after saving and discarding a syntax error', async () => {
  const { editor, user, replace, showToast } = openEditor();
  const save = button('Save');
  const discard = button('Discard Changes');
  const yaml = '# Keep my comment\ntargets: [echo]';
  await replace(yaml);
  await user.click(save);
  expect(config().providers).toEqual(['echo']);
  expect(config()).not.toHaveProperty('targets');
  expect(editor).toHaveValue(yaml);
  expect(discard).toBeDisabled();

  await replace('description: [');
  await user.click(save);
  expect(screen.getByText(/Failed to parse YAML/)).toBeVisible();
  expect(save).toBeEnabled();
  expect(config().providers).toEqual(['echo']);
  await user.click(discard);
  expect(editor).toHaveValue(yaml);
  expect(screen.queryByText(/Failed to parse YAML/)).toBeNull();
  expect(discard).toBeDisabled();
  expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/discarded/i), 'info');
});

it.each([
  ['tracing: {enabled: private-value}', /Invalid YAML configuration at tracing.enabled/],
  ['basePath: /private-value\nprompts: [file://prompt.txt]', /basePath.*CLI/],
  ['providers: [echo]\ntargets: [echo]', /not both/],
])('rejects %s without overwriting the saved draft or echoing the value', async (yaml, error) => {
  const draft = { description: 'Keep me' };
  useStore.getState().setConfig(draft);
  const { replace, user, showToast } = openEditor();
  await replace(yaml);
  await user.click(button('Save'));
  expect(config()).toEqual(draft);
  const alert = screen.getByText(error);
  expect(alert).toBeVisible();
  expect(alert).not.toHaveTextContent('private-value');
  expect(showToast).toHaveBeenCalledWith(expect.stringMatching(error), 'error');
  expect(button('Save')).toBeEnabled();
});

it('preserves boolean key selectors in YAML and strips malformed selectors from saved and restored drafts', async () => {
  const provider = (config: Record<string, unknown>) => ({
    id: 'openai:chat:gpt-4o',
    config: { temperature: 0.2, ...config },
  });
  const valid = [
    provider({ useDefaultApiKey: false }),
    provider({ useDefaultApiKey: true }),
    provider({ use_default_api_key: false }),
    provider({ 'use-default-api-key': true }),
  ];
  const secret = 'short-local-secret';
  const invalid = [secret, '{{vars.short_local_secret}}', 1, null, { value: secret }, [secret]];
  const providers = [
    ...valid,
    ...invalid.map((useDefaultApiKey) => provider({ useDefaultApiKey })),
  ];
  const safe = [...valid, ...invalid.map(() => provider({}))];
  const { user, replace, unmount } = openEditor();
  await replace(dump({ providers }));
  await user.click(button('Save'));
  expect(config().providers).toEqual(providers);
  const saved = localStorage.getItem('promptfoo')!;
  expect(JSON.parse(saved).state.config.providers).toEqual(safe);
  expect(saved).not.toMatch(/short[-_]local[-_]secret/);
  unmount();

  useStore.getState().reset();
  localStorage.setItem(
    'promptfoo',
    JSON.stringify({ state: { config: { providers } }, version: 0 }),
  );
  await useStore.persist.rehydrate();
  expect(config().providers).toEqual(safe);
  expect(JSON.parse(localStorage.getItem('promptfoo')!).state.config.providers).toEqual(safe);
  expect(reopenProviders()).toEqual(safe);
});

it('reopens each local model with its own endpoint and credential policy', async () => {
  const explicit = {
    id: 'openai:chat:tenant/model.py:Q4_K_M',
    label: 'Private local',
    config: {
      type: 'vllm',
      apiBaseUrl: 'https://base.example.test/v1',
      apiHost: 'host.example.test',
      apiKey: 'synthetic-inline-key',
      apiKeyEnvar: 'LOCAL_MODEL_KEY',
      apiKeyRequired: true,
      useDefaultApiKey: false,
      model: 'served-model',
      stop: ['<end>'],
      passthrough: { chat_template_kwargs: { enable_thinking: false } },
    },
  };
  const local = {
    id: 'openai:chat:secondary',
    config: { type: 'text-generation-webui', useDefaultApiKey: true },
  };
  const { replace, user, unmount } = openEditor();
  await replace(dump({ providers: [explicit, local] }));
  await user.click(button('Save'));
  unmount();
  expect(reopenProviders()).toEqual([
    explicit,
    {
      ...local,
      config: { ...local.config, apiBaseUrl: 'http://localhost:5000/v1', apiKeyRequired: false },
    },
  ]);
});

it('copies the pending edit and downloads it under the filename used in the CLI command', async () => {
  const files = captureDownloads();
  const { replace, user, showToast } = openEditor();
  const yaml = '# In progress\nprompts: [hello]';
  await replace(yaml);
  await user.click(button('Copy YAML configuration'));
  expect(await navigator.clipboard.readText()).toBe(yaml);
  await user.click(button('Download YAML'));
  expect(files).toMatchObject([{ name: 'promptfooconfig.yaml' }]);
  expect(await files[0].blob?.text()).toBe(yaml);
  expect(resolveObjectURL(files[0].url)).toBeUndefined();
  expect(screen.getByText('promptfoo eval -c promptfooconfig.yaml')).toBeVisible();
  expect(showToast).toHaveBeenCalledWith(
    expect.stringContaining('promptfooconfig.yaml'),
    'success',
  );
});

it('notifies the parent when edits are saved or discarded', async () => {
  const onDirtyChange = vi.fn();
  const { user, replace } = openEditor({ onDirtyChange });
  expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  await replace('description: Draft');
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  await user.click(button('Save'));
  expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  await replace('description: Another draft');
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  await user.click(button('Discard Changes'));
  expect(onDirtyChange).toHaveBeenLastCalledWith(false);
});

it('preserves the previous config and the unsaved text if storage rejects Save', async () => {
  useStore.getState().setConfig({ description: 'Before' });
  const previous = config();
  const { user, editor, replace, showToast } = openEditor();
  await replace('description: After');
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Quota exceeded', 'QuotaExceededError');
  });
  try {
    await user.click(button('Save'));
  } finally {
    write.mockRestore();
  }
  expect(config()).toBe(previous);
  expect(editor).toHaveValue('description: After');
  expect(button('Save')).toBeEnabled();
  expect(showToast).toHaveBeenCalledWith(expect.stringContaining('browser storage'), 'error');
  await user.click(button('Save'));
  expect(config().description).toBe('After');
  expect(button('Save')).toBeDisabled();
});

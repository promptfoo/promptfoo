import { TooltipProvider } from '@app/components/ui/tooltip';
import { ToastContext } from '@app/contexts/ToastContextDef';
import { DEFAULT_CONFIG, useStore } from '@app/stores/evalConfig';
import { getCallApiMock, mockCallApiRoutes } from '@app/tests/apiMocks';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import EvaluateTestSuiteCreator from './EvaluateTestSuiteCreator';
import type { UnifiedConfig } from '@promptfoo/types';

vi.mock('@app/utils/api', () => ({ callApi: vi.fn() }));

const button = (name: string) => screen.getByRole('button', { name });
const config = () => useStore.getState().config;
async function reloadDraft() {
  await act(async () => {
    await useStore.persist.rehydrate();
  });
  return config();
}

async function renderCreator(initial: Partial<UnifiedConfig> = {}) {
  const user = userEvent.setup();
  const showToast = vi.fn();
  useStore.getState().updateConfig(initial);
  mockCallApiRoutes([
    {
      path: '/providers/config-status',
      response: { success: true, data: { hasCustomConfig: false } },
    },
  ]);

  await act(async () => {
    render(
      <MemoryRouter>
        <TooltipProvider>
          <ToastContext.Provider value={{ showToast }}>
            <EvaluateTestSuiteCreator />
          </ToastContext.Provider>
        </TooltipProvider>
      </MemoryRouter>,
    );
  });

  return { user, showToast };
}

afterEach(() => {
  vi.restoreAllMocks();
  useStore.getState().reset();
});

describe('resetting a draft', () => {
  it('keeps the draft when reset is cancelled', async () => {
    const { user } = await renderCreator({ description: 'Keep' });
    await user.click(button('Reset'));
    const dialog = screen.getByRole('dialog', { name: 'Reset evaluation setup?' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(config().description).toBe('Keep');
    expect((await reloadDraft()).description).toBe('Keep');
  });

  it('clears the draft, saved configuration and derived variables on confirmation', async () => {
    const draft = {
      description: 'Test Description',
      providers: [{ id: 'echo' }],
      prompts: ['Hello {{name}}'],
      tests: [{ vars: { name: 'Ada' } }],
      defaultTest: { assert: [{ type: 'equals', value: 'expected' }] },
      derivedMetrics: [{ name: 'precision', value: 'formula' }],
      env: { AWS_BEDROCK_REGION: 'us-west-2' },
      evaluateOptions: { maxConcurrency: 5 },
      scenarios: [{ description: 'Test scenario', config: [], tests: [] }],
      extensions: ['file://extension.py:fn'],
    } satisfies Partial<UnifiedConfig>;
    const { user } = await renderCreator(draft);
    await user.click(button('Test Cases: 1 ready'));
    expect(screen.getByText('Required variables:')).toBeVisible();
    await user.click(button('Reset'));
    expect(config()).toMatchObject(draft);

    const dialog = screen.getByRole('dialog', { name: 'Reset evaluation setup?' });
    await user.click(within(dialog).getByRole('button', { name: 'Reset' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(config()).toEqual(DEFAULT_CONFIG);
    await user.click(button('Add Test Case'));
    expect(screen.getByText(/Add variables to your prompt using/)).toBeVisible();
    expect(screen.queryByRole('textbox', { name: 'name' })).toBeNull();
    expect(await reloadDraft()).toEqual(DEFAULT_CONFIG);
  });
});

describe('setup progress', () => {
  it('guides an empty draft through adding a matching example prompt and case', async () => {
    const { user } = await renderCreator();
    expect(screen.getByText('0 of 3 required steps complete')).toBeVisible();
    expect(screen.getByText('Next up: Choose Providers.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Continue to Providers' })).toBeNull();
    expect(screen.getByRole('button', { name: /Choose Providers Required/i })).toHaveAttribute(
      'aria-current',
      'step',
    );

    await user.click(button('Prompts: Missing'));
    expect(button('Prompts: Missing')).toHaveAttribute('aria-current', 'step');
    await user.click(button('Add Example'));
    expect(button('Prompts: 1 ready')).toBeVisible();
    await user.click(button('Test Cases: Missing'));
    await user.click(button('Add Example'));
    expect(button('Test Cases: 1 ready')).toBeVisible();
    expect(screen.getByText('Required variables:')).toBeVisible();
    expect(screen.queryByText(/Missing variables:/)).toBeNull();
  });

  it('does not count provider options without an id as ready', async () => {
    await renderCreator({ providers: [{ label: 'Missing id', config: { foo: 'bar' } }] });
    expect(screen.getByText('0 of 3 required steps complete')).toBeVisible();
    expect(button('Providers: Missing')).toBeVisible();
  });

  it('counts a provider map and file references as ready and opens the linked YAML', async () => {
    const { user } = await renderCreator({
      providers: [{ 'openai:gpt-4.1': { config: { temperature: 0 } } }],
      prompts: 'file://prompt.txt',
      tests: 'file://tests.csv',
    });
    expect(screen.getByText('Ready to run')).toBeVisible();
    expect(button('Providers: 1 ready')).toBeVisible();
    expect(button('Test Cases: 1 ready')).toBeVisible();
    await user.click(button('Prompts: 1 ready'));
    expect(screen.getByText('Managed in YAML')).toBeVisible();
    expect(screen.getByText('file://prompt.txt')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Add Prompt' })).toBeNull();
    await user.click(button('Edit YAML'));
    expect(screen.getByRole('tab', { name: 'YAML Editor' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(
      screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'YAML configuration editor' }).value,
    ).toContain('file://prompt.txt');
  });

  it('offers fields for the complete variable names extracted from the prompts', async () => {
    const { user } = await renderCreator({
      prompts: [
        '{{{nestedVar}}}',
        '{{ var with spaces }}',
        '{{incomplete',
        { id: '{{unused}}', raw: '{{ complete }}', label: 'display' },
        { id: '{{validVar}}' },
        { raw: '  ', id: '{{fallback}}' },
        { raw: '  ', label: 'Blank' },
        '',
      ],
    });
    expect(button('Prompts: 6 ready')).toBeVisible();
    await user.click(screen.getByRole('button', { name: /add test cases/i }));
    await user.click(button('Add Test Case'));
    expect(screen.getByLabelText('nestedVar')).toBeVisible();
    expect(screen.getByLabelText('complete')).toBeVisible();
    expect(screen.getByLabelText('validVar')).toBeVisible();
    expect(screen.getByLabelText('fallback')).toBeVisible();
    expect(screen.queryByLabelText('unused')).toBeNull();
    expect(screen.queryByLabelText('var with spaces')).toBeNull();
    expect(screen.queryByLabelText('incomplete')).toBeNull();
  });
});

describe('YAML configuration upload', () => {
  const input = () => screen.getByLabelText('Upload YAML configuration');
  async function confirmUpload(user: ReturnType<typeof userEvent.setup>, file: File) {
    await user.upload(input(), file);
    await user.click(await screen.findByRole('button', { name: 'Replace configuration' }));
  }

  it('updates progress when removing a provider and reloading the same file', async () => {
    const { user, showToast } = await renderCreator();
    const yaml = `
description: Uploaded
providers:
  - id: anthropic:messages:claude-sonnet-4
    label: Comparison model
  - id: openai:codex-security:gpt-5.6-luna
    label: Deep repository scan
    config: {operation: deep-security-scan}
`;
    const file = new File([yaml], 'config.yaml');
    const picker = vi.fn();
    input().addEventListener('click', picker);
    await user.click(button('Upload YAML'));
    expect(picker).toHaveBeenCalled();
    await confirmUpload(user, file);
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining('loaded'), 'success'),
    );
    const providers = [
      { id: 'anthropic:messages:claude-sonnet-4', label: 'Comparison model' },
      {
        id: 'openai:codex-security:gpt-5.6-luna',
        label: 'Deep repository scan',
        config: { operation: 'deep-security-scan' },
      },
    ];
    expect(config()).toMatchObject({ description: 'Uploaded', providers });
    expect(screen.getByText('Anthropic')).toBeVisible();
    expect(screen.getByText('Codex Security SDK')).toBeVisible();
    expect(screen.queryByText('OpenAI')).toBeNull();

    expect(screen.getByText('1 of 3 required steps complete')).toBeVisible();
    expect(screen.getByText('Next up: Write Prompts.')).toBeVisible();
    expect(button('Continue to Prompts')).toBeVisible();
    await user.click(button('Delete Deep repository scan'));
    expect(screen.getByRole('dialog', { name: 'Delete provider?' })).toBeVisible();
    expect(config().providers).toEqual(providers);
    await user.click(button('Cancel'));
    expect(config().providers).toEqual(providers);
    await user.click(button('Delete Deep repository scan'));
    await user.click(button('Delete'));
    expect((await reloadDraft()).providers).toEqual([providers[0]]);
    await user.click(button('Delete Comparison model'));
    await user.click(button('Delete'));
    expect(config().providers).toEqual([]);
    expect(button('Providers: Missing')).toBeVisible();
    await confirmUpload(user, file);
    await waitFor(() => expect(config().providers).toEqual(providers));
  });

  it('submits target aliases and derived metrics from an uploaded draft', async () => {
    const { user, showToast } = await renderCreator();
    const yaml = `
targets: [echo]
prompts: {'Hello {{name}}': Greeting}
tests: [{vars: {name: Ada}}, {vars: {name: Bob}}]
derivedMetrics:
  - name: precision
    value: true_positives / (true_positives + false_positives)
`;
    await confirmUpload(user, new File([yaml], 'targets.yaml'));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining('loaded'), 'success'),
    );
    expect(button('Providers: 1 ready')).toBeVisible();
    expect(useStore.getState().getTestSuite().providers).toEqual(['echo']);
    expect(config().targets).toBeUndefined();
    await user.click(button('Test Cases: 2 ready'));
    expect(screen.getByText('Required variables:')).toBeVisible();
    expect(screen.getByText('Ready to run')).toBeVisible();

    await user.click(button('Review run options'));
    expect(screen.queryByRole('button', { name: 'Review run options' })).toBeNull();
    const api = mockCallApiRoutes([{ method: 'POST', path: '/eval/job', response: { id: 'job' } }]);
    await user.click(button('Run Eval'));
    const [url, request] = api.mock.calls[0];
    expect(url).toBe('/eval/job');
    expect(request?.method).toBe('POST');
    expect(JSON.parse(request?.body as string)).toMatchObject({
      providers: ['echo'],
      prompts: [{ raw: 'Hello {{name}}', label: 'Greeting' }],
      derivedMetrics: [
        { name: 'precision', value: 'true_positives / (true_positives + false_positives)' },
      ],
    });
  });

  it.each([
    ['invalid runtime field', 'tracing:\n  enabled: incorrect-value', /tracing\.enabled/],
    ['local base path', 'basePath: /work/config\nprompts: [file://prompt.txt]', /basePath.*CLI/],
    ['syntax error', 'prompts: [', /failed to parse YAML/i],
    ['whitespace', ' \n\t ', /empty/i],
    ['scalar', 'text', /invalid YAML configuration/i],
    ['cycle', 'extra: &loop [*loop]', /circular references/i],
  ])('explains %s and preserves the draft', async (_name, yaml, message) => {
    const { user, showToast } = await renderCreator({ description: 'Keep', prompts: ['Keep'] });
    const previous = structuredClone(config());
    await user.upload(input(), new File([yaml], 'invalid.yaml'));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.stringMatching(message), 'error'),
    );
    expect(config()).toEqual(previous);
    expect(input()).toHaveValue('');
  });
});

it('offers API key settings without a custom server configuration', async () => {
  const { showToast } = await renderCreator();
  expect(getCallApiMock()).toHaveBeenCalledWith('/providers/config-status');
  expect(button('API keys')).toBeVisible();
  expect(showToast).not.toHaveBeenCalled();
});

describe('edits to a YAML draft', () => {
  async function editDraft(user: ReturnType<typeof userEvent.setup>, text: string) {
    await user.click(screen.getByRole('tab', { name: 'YAML Editor' }));
    const editor = screen.getByRole<HTMLTextAreaElement>('textbox', {
      name: 'YAML configuration editor',
    });
    const original = editor.value;
    await user.click(editor);
    await user.keyboard('{Control>}a{/Control}');
    await user.paste(text);
    return { editor, original };
  }

  it('keeps a YAML draft when switching tabs is cancelled and discards it only on confirmation', async () => {
    const { user } = await renderCreator();
    const { editor, original } = await editDraft(user, 'description: Unsaved draft');

    await user.click(screen.getByRole('tab', { name: 'UI Editor' }));
    await user.click(button('Keep editing'));
    expect(editor).toHaveValue('description: Unsaved draft');
    await waitFor(() => expect(screen.getByRole('tab', { name: 'YAML Editor' })).toHaveFocus());
    expect(config().description).toBe('');

    await user.click(screen.getByRole('tab', { name: 'UI Editor' }));
    const dialog = screen.getByRole('dialog', { name: 'Discard unsaved YAML changes?' });
    expect(dialog).toHaveAccessibleDescription(
      'Save your changes in the YAML editor before switching to the UI editor, or discard them to continue.',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Discard changes' }));
    expect(screen.getByRole('tab', { name: 'UI Editor' })).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(screen.getByRole('tab', { name: 'UI Editor' })).toHaveFocus());
    await user.click(screen.getByRole('tab', { name: 'YAML Editor' }));
    expect(screen.getByLabelText('YAML configuration editor')).toHaveValue(original);
  });

  it('allows switching tabs after saving a partial draft and preserves existing fields', async () => {
    const initial = { description: 'Before', futureSetting: { enabled: true } };
    const { user } = await renderCreator(initial);
    await editDraft(user, 'description: Saved draft');
    await user.click(button('Save'));
    await user.click(screen.getByRole('tab', { name: 'UI Editor' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(config()).toMatchObject({ ...initial, description: 'Saved draft' });
  });

  it('preserves unsaved YAML on import cancellation and clears omitted fields on replacement', async () => {
    const { user, showToast } = await renderCreator({
      env: { AWS_BEDROCK_REGION: 'us-west-2' },
      extensions: ['file://old-extension.js'],
      evaluateOptions: { maxConcurrency: 3 },
    });
    const previous = config();
    const { editor } = await editDraft(user, 'description: Unsaved draft');
    const file = new File(['description: Imported draft'], 'config.yaml', {
      type: 'application/yaml',
    });
    await user.upload(screen.getByLabelText('Upload YAML configuration'), file);
    const dialog = await screen.findByRole('dialog', { name: 'Replace evaluation configuration?' });
    expect(dialog).toHaveAccessibleDescription(
      'This replaces the current configuration and any unsaved YAML changes with the uploaded file. Fields missing from the file will be cleared.',
    );
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    await user.click(within(dialog).getByRole('button', { name: 'Replace configuration' }));
    write.mockRestore();
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('browser storage'), 'error');
    expect(config()).toBe(previous);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(editor).toHaveValue('description: Unsaved draft');
    expect(config()).toBe(previous);
    await waitFor(() => expect(button('Upload YAML')).toHaveFocus());

    await user.upload(screen.getByLabelText('Upload YAML configuration'), file);
    await user.click(await screen.findByRole('button', { name: 'Replace configuration' }));
    expect(config()).toEqual({ description: 'Imported draft' });
    expect((await reloadDraft()).extensions).toEqual(DEFAULT_CONFIG.extensions);
    await waitFor(() => expect(button('Upload YAML')).toHaveFocus());
    expect(
      (screen.getByLabelText('YAML configuration editor') as HTMLTextAreaElement).value,
    ).toContain('description: Imported draft');
    expect(button('Save')).toBeDisabled();
    await user.upload(screen.getByLabelText('Upload YAML configuration'), file);
    await screen.findByRole('dialog', { name: 'Replace evaluation configuration?' });
    await user.keyboard('{Escape}');
    await waitFor(() => expect(button('Upload YAML')).toHaveFocus());
  });
});

describe('pending configuration reads', () => {
  function holdReads() {
    const readers: FileReader[] = [];
    vi.spyOn(FileReader.prototype, 'readAsText').mockImplementation(function (this: FileReader) {
      readers.push(this);
    });
    return (index: number, yaml?: string) =>
      act(() => {
        const reader = readers[index];
        if (yaml === undefined) {
          reader.dispatchEvent(new ProgressEvent('error'));
        } else {
          Object.defineProperty(reader, 'result', { value: yaml });
          reader.dispatchEvent(new ProgressEvent('load'));
        }
      });
  }

  const input = () => screen.getByLabelText('Upload YAML configuration');

  it('asks before replacing edits made while reading an upload', async () => {
    const finish = holdReads();
    const { user } = await renderCreator();
    await user.upload(input(), new File([''], 'file.yaml'));
    act(() => useStore.getState().updateConfig({ prompts: ['A new prompt'] }));
    finish(0, 'description: Imported');
    expect(config().prompts).toEqual(['A new prompt']);
    const dialog = screen.getByRole('dialog', { name: 'Replace evaluation configuration?' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(config().prompts).toEqual(['A new prompt']);
  });

  it('ignores a stale read after the latest one finishes', async () => {
    const finish = holdReads();
    const { user } = await renderCreator();
    await user.upload(input(), new File([''], 'first.yaml'));
    await user.upload(input(), new File([''], 'second.yaml'));
    finish(1, 'description: Second');
    finish(0, 'description: First');
    await user.click(button('Replace configuration'));
    expect(config()).toEqual({ description: 'Second' });
  });

  it('ignores an in-flight upload after resetting the form', async () => {
    const finish = holdReads();
    const { user } = await renderCreator({ description: 'Before' });
    await user.upload(input(), new File([''], 'draft.yaml'));
    await user.click(button('Reset'));
    const dialog = screen.getByRole('dialog', { name: 'Reset evaluation setup?' });
    await user.click(within(dialog).getByRole('button', { name: 'Reset' }));
    finish(0, 'description: Outdated upload');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(config()).toEqual(DEFAULT_CONFIG);
  });

  it('preserves the current configuration when the file cannot be read', async () => {
    const finish = holdReads();
    const { user, showToast } = await renderCreator({ description: 'Before' });
    const previous = config();
    await user.upload(input(), new File([''], 'draft.yaml'));
    finish(0);
    expect(showToast).toHaveBeenCalledWith('Failed to read file', 'error');
    expect(config()).toBe(previous);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

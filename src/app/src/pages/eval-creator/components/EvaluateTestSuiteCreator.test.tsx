import { TooltipProvider } from '@app/components/ui/tooltip';
import { ToastContext } from '@app/contexts/ToastContextDef';
import { DEFAULT_CONFIG, useStore } from '@app/stores/evalConfig';
import { deferred, getCallApiMock, mockCallApiRoutes } from '@app/tests/apiMocks';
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

async function renderCreator(
  initial: Partial<UnifiedConfig> = {},
  catalog: Omit<Parameters<typeof mockCallApiRoutes>[0][number], 'path'> = {
    response: { success: true, data: { hasCustomConfig: false, providers: [] } },
  },
) {
  const user = userEvent.setup();
  const showToast = vi.fn();
  useStore.getState().updateConfig(initial);
  mockCallApiRoutes([{ path: '/providers', ...catalog }]);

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

afterEach(() => useStore.getState().reset());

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
    await user.upload(input(), file);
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
    await user.upload(input(), file);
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
    await user.upload(input(), new File([yaml], 'targets.yaml'));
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
  expect(getCallApiMock()).toHaveBeenCalledWith('/providers');
  expect(button('API keys')).toBeVisible();
  expect(showToast).not.toHaveBeenCalled();
});

describe('server provider catalog', () => {
  const provider = { id: 'ui-catalog:fixture', label: 'Fixture' };
  const configured = { success: true, data: { hasCustomConfig: true, providers: [provider] } };
  const invalid = 'Invalid provider catalog response';

  it.each([
    { name: 'an empty response', route: { response: {} }, error: invalid },
    { name: 'an unsuccessful response', route: { response: { success: false } }, error: invalid },
    {
      name: 'an invalid entry',
      route: { response: { success: true, data: { hasCustomConfig: true, providers: [{}] } } },
      error: invalid,
    },
    { name: 'a network error', route: { rejectWith: new Error('offline') }, error: 'offline' },
    { name: 'an HTTP error', route: { status: 503 }, error: 'HTTP 503' },
  ])('keeps the picker restricted after $name', async ({ route, error }) => {
    const { user, showToast } = await renderCreator({}, route);
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        `Failed to load configuration status: ${error}`,
        'error',
      ),
    );
    expect(getCallApiMock()).toHaveBeenCalledWith('/providers');
    expect(screen.queryByRole('button', { name: 'API keys' })).toBeNull();
    await user.click(button('Add Provider'));
    expect(screen.getByText(/No configured providers are available/)).toBeVisible();
  });

  it('offers the configured provider and hides API key settings', async () => {
    const { user, showToast } = await renderCreator({}, { response: configured });
    expect(getCallApiMock()).toHaveBeenCalledWith('/providers');
    await user.click(button('Add Provider'));
    await user.click(await screen.findByRole('button', { name: provider.label }));
    expect(config().providers).toEqual([provider]);
    expect(screen.queryByRole('button', { name: 'API keys' })).toBeNull();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('keeps the picker restricted while the catalog is loading', async () => {
    const pending = deferred<unknown>();
    const { user } = await renderCreator({}, { response: pending.promise });
    expect(screen.queryByRole('button', { name: 'API keys' })).toBeNull();
    await user.click(button('Add Provider'));
    expect(screen.getByText(/No configured providers are available/)).toBeVisible();
    await act(async () => pending.resolve(configured));
    expect(await screen.findByRole('button', { name: provider.label })).toBeVisible();
  });
});

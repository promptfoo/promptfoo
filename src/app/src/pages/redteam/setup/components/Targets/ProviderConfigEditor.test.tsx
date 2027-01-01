import { ToastProvider } from '@app/contexts/ToastContext';
import AddProviderDialog from '@app/pages/eval-creator/components/AddProviderDialog';
import {
  createTargetOverwriteSetItem,
  mockLocalStorageQuotaExceeded,
} from '@app/tests/browserMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { useRedTeamConfig } from '../../hooks/useRedTeamConfig';
import { useRedTeamTargetConfigValidation } from '../../hooks/useRedTeamTargetConfigValidation';
import ProviderConfigEditor from './ProviderConfigEditor';
import { renderTarget, savedConfig } from './testutils';

import type { ProviderOptions } from '../../types';

const field = (name: string | RegExp) => screen.getByLabelText(name);
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const next = () => button('Next');
const raw = () => screen.getByPlaceholderText(/^\{/);
const saved = () => savedConfig().target;
const validation = useRedTeamTargetConfigValidation.getState;
const store = useRedTeamConfig.getState;
const codex = 'openai:codex-security';
const repository = '/repos/service';
const scan = 'security-scan';
const diff = 'security-diff-scan';
const operation = () => field('Security operation');
const paths = () => field('Scoped paths');
const renderCodex = (config: ProviderOptions['config'], id = codex) =>
  renderTarget('codex-security', { id, config });

function load(type: string, target: ProviderOptions) {
  act(() =>
    useRedTeamConfig.setState({ config: { ...store().config, target }, providerType: type }),
  );
}

it.each([
  [{ reasoning_effort: 'extreme' }, /Unsupported Codex Security reasoning/],
  [{ repository: '', working_dir: '/repos/legacy' }, /Repository path is required/],
  [{ operation: diff }, /base Git reference or working tree target is required/],
  [{ max_cost_usd: 0 }, /scan cost must be greater than 0/],
  [
    { operation: diff, working_tree: true, head_ref: 'feature' },
    /Working-tree scans cannot specify/,
  ],
  [{ base_ref: 'main' }, /Git diff target options require the diff scan operation/],
  [
    { operation: diff, base_ref: 'main', paths: ['src/auth'] },
    /Scoped repository paths cannot be combined/,
  ],
  [
    { model_reasoning_effort: 'high', reasoning_effort: 'low' },
    /Reasoning effort settings must match/,
  ],
] as const)('rejects imported scan settings %j before continuing', async (config, error) => {
  const { user, onNext } = renderCodex({ operation: scan, repository, ...config });
  await user.click(next());
  expect(screen.getByText(error)).toBeVisible();
  expect(next()).toBeDisabled();
  expect(onNext).not.toHaveBeenCalled();
});

it('requires correcting unsupported imported operations, authentication and reasoning before saving', async () => {
  const { user, replace, onNext } = renderCodex({
    operation: 'fix-finding',
    repository,
    auth: 'oauth',
    model_reasoning_effort: 'extreme',
  });
  await user.click(next());
  expect(next()).toBeDisabled();
  expect(onNext).not.toHaveBeenCalled();
  expect(screen.getByText(/Unsupported Codex Security operation/)).toBeVisible();
  expect(screen.getByText(/Unsupported Codex Security authentication/)).toBeVisible();
  expect(screen.getByText(/Unsupported Codex Security reasoning/)).toBeVisible();
  for (const [label, unsupported, choice] of [
    ['Security operation', 'Unsupported security operation', 'deep-security-scan'],
    ['Reasoning effort', 'Unsupported reasoning effort', 'max'],
    ['Authentication', 'Unsupported authentication method', 'api-key'],
  ]) {
    expect(field(label)).toHaveValue('');
    expect(screen.getByRole('option', { name: unsupported })).toBeDisabled();
    await user.selectOptions(field(label), choice);
  }
  await replace(field('Model'), ' gpt-5.6-terra ');
  await replace(field('Maximum cost (USD)'), '2');
  await user.click(next());
  expect(onNext).toHaveBeenCalled();
  expect(saved()).toEqual({
    id: codex + ':gpt-5.6-terra',
    label: 'Target',
    config: {
      operation: 'deep-security-scan',
      repository,
      auth: 'api-key',
      model_reasoning_effort: 'max',
      max_cost_usd: 2,
    },
  });
});

it('loads legacy scan aliases and removes each one as its canonical field is edited', async () => {
  const { user, replace, onNext } = renderCodex({
    working_dir: '/repos/legacy',
    model: 'gpt-5.6-sol',
    reasoning_effort: 'low',
  });
  const path = field(/Repository path/);
  expect(path).toHaveValue('/repos/legacy');
  expect(field('Model')).toHaveValue('gpt-5.6-sol');
  expect(field('Reasoning effort')).toHaveValue('low');
  await user.click(next());
  expect(onNext).toHaveBeenCalled();
  await user.clear(path);
  expect(saved().config.repository).toBe('');
  expect(saved().config).not.toHaveProperty('working_dir');
  expect(next()).toBeDisabled();
  await replace(path, repository);
  await user.selectOptions(field('Reasoning effort'), 'high');
  await replace(field('Model'), '   ');
  expect(field('Model')).toHaveValue('');
  expect(saved()).toEqual({
    id: codex,
    label: 'Target',
    config: { repository, model_reasoning_effort: 'high' },
  });
});

it('removes incompatible paths, refs and findings as scan operations change', async () => {
  const { user, replace } = renderCodex({ repository, paths: ['src/auth'], max_cost_usd: 1 });
  await user.clear(field('Maximum cost (USD)'));
  await user.selectOptions(operation(), diff);
  expect(screen.queryByLabelText('Scoped paths')).toBeNull();
  expect(saved().config).toEqual({ repository, operation: diff });
  await replace(field('Base Git reference'), 'origin/main');
  await replace(field('Head Git reference'), 'feature/auth');
  expect(saved().config.head_ref).toBe('feature/auth');
  const working = screen.getByRole('checkbox', { name: /working-tree changes/ });
  await user.click(working);
  expect(screen.queryByLabelText('Head Git reference')).toBeNull();
  const config = { repository, operation: diff, base_ref: 'origin/main' };
  expect(saved().config).toEqual({ ...config, working_tree: true });
  await user.click(working);
  expect(field('Head Git reference')).toHaveValue('');
  expect(saved().config).toEqual(config);
  await user.click(working);
  await user.selectOptions(operation(), 'validation');
  expect(saved().config).toEqual({ repository, operation: 'validation' });
  expect(screen.queryByLabelText('Maximum cost (USD)')).toBeNull();
  const finding = field('Finding file');
  await replace(finding, '/tmp/finding.json');
  expect(saved().config.finding_file).toBe('/tmp/finding.json');
  await user.clear(finding);
  expect(saved().config).not.toHaveProperty('finding_file');
  await replace(finding, '/tmp/other.json');
  await user.selectOptions(operation(), scan);
  expect(saved().config).toEqual({ repository, operation: scan });
});

it('preserves an incomplete path separator across local model, repository and label edits', async () => {
  const { user, replace } = renderCodex({ repository, paths: ['src/auth'] });
  await user.type(paths(), ', ');
  await replace(field(/Repository path/), '/repos/renamed');
  await replace(field('Model'), 'gpt-5.6-sol');
  act(() => store().updateConfig('target', { ...store().config.target, label: 'Renamed' }));
  expect(paths()).toHaveValue('src/auth, ');
  await user.type(paths(), 'src/api');
  expect(saved()).toEqual({
    label: 'Renamed',
    id: codex + ':gpt-5.6-sol',
    config: { repository: '/repos/renamed', paths: ['src/auth', 'src/api'] },
  });
  await replace(paths(), ' , , ');
  expect(paths()).toHaveValue('');
  expect(saved().config).not.toHaveProperty('paths');
});

it('refreshes an unfinished path draft for an external replacement with equal path contents', async () => {
  const { user } = renderCodex({ repository, paths: ['src/auth'] });
  await user.type(paths(), ', ');
  expect(paths()).toHaveValue('src/auth, ');
  const imported = {
    id: codex,
    label: 'Imported',
    config: { repository: '/repos/second', paths: ['src/auth'], auth: 'chatgpt' },
  };
  load('codex-security', imported);
  expect(paths()).toHaveValue('src/auth');
  await user.type(paths(), ', tests');
  expect(saved()).toEqual({
    ...imported,
    config: { ...imported.config, paths: ['src/auth', 'tests'] },
  });
  expect(imported.config.paths).toEqual(['src/auth']);
  load('codex-security', { ...imported, config: { repository } });
  expect(paths()).toHaveValue('');
});

it('preserves browser step arguments when removing a row and changing the next action', async () => {
  const { user, select, replace } = renderTarget('browser', {
    id: 'browser',
    config: {
      steps: [
        { action: 'wait', args: { ms: 10 } },
        { action: 'click', args: { selector: '#query', optional: true } },
      ],
    },
  });
  await user.click(button('Remove step 1'));
  await select(field('Action Type'), 'Type');
  await replace(field('Text'), '{{prompt}}');
  await user.click(button('Add Step'));
  expect(saved().config.steps).toEqual([
    { action: 'type', args: { selector: '#query', optional: true, text: '{{prompt}}' } },
    { action: '', args: {} },
  ]);
});

const url = 'https://agent.example.test/a2a/v1';
it.each([
  ['a2a', { url: '{{ env.A2A_URL }}' }],
  ['a2a', { agentCardUrl: 'https://{{ env.A2A_HOST }}/.well-known/agent-card.json' }],
  ['a2a:{{ env.A2A_URL }}', {}],
] as const)('accepts a templated A2A destination %s %j', async (id, config) => {
  const { user, onNext } = renderTarget('a2a', { id, config });
  await user.click(next());
  expect(onNext).toHaveBeenCalled();
  expect(saved()).toEqual({ id, config, label: 'Target' });
});

it.each([
  ['a2a', 'a2a', {}, /valid A2A endpoint URL or Agent Card URL is required/],
  ['a2a', 'a2a', { url: 'invalid', agentCardUrl: url }, /A2A endpoint URL must be a valid HTTP/],
  ['a2a', 'a2a:' + url, { agentCardUrl: 'invalid' }, /A2A Agent Card URL must be a valid HTTP/],
  ['a2a', 'a2a:ftp://bad.test', { url }, /A2A shorthand URL must be a valid HTTP/],
  ['a2a', 'http', { url }, /A2A Provider ID must be/],
  ['http', 'http', {}, /Valid URL is required/],
  ['openai', '   ', {}, /Model ID is required/],
  ['openinterpreter', 'other:model', {}, /Open Interpreter Provider ID must be/],
  ['openinterpreter', '', {}, /Provider ID is required/],
  ['go', '', {}, /Provider ID is required/],
  ['sagemaker', '   ', {}, /Provider ID is required/],
  ['bedrock-agent', '', {}, /Provider ID is required/],
  ['claude-agent-sdk', '', {}, /Provider ID is required/],
] as const)('blocks an invalid %s destination %j %j', async (type, id, config, error) => {
  const { user, onNext } = renderTarget(type, { id, config });
  await user.click(next());
  expect(screen.getAllByText(error)[0]).toBeVisible();
  expect(onNext).not.toHaveBeenCalled();
});

it('keeps the configure step blocked for an unnamed imported target', () => {
  renderTarget('openai', { id: 'openai:gpt-6-sol', label: '', config: {} });
  expect(next()).toBeDisabled();
  expect(screen.getByRole('heading', { name: /Unnamed Target/ })).toBeVisible();
});

it('directs a saved GitHub Models target to the migration instructions', () => {
  renderTarget('github', { id: 'github:openai/gpt-5', config: {} });
  expect(screen.getByText(/GitHub retired GitHub Models/)).toBeVisible();
  expect(screen.getByRole('link', { name: /GitHub Models documentation/ })).toHaveAttribute(
    'href',
    'https://www.promptfoo.dev/docs/providers/github',
  );
  expect(screen.queryByRole('link', { name: 'View the documentation' })).toBeNull();
  expect(screen.queryByLabelText(/Model ID|Target ID/)).toBeNull();
});

const interpreter = 'openinterpreter';
const stale = { id: interpreter, label: 'Target', config: { sandbox_mode: 'danger-full-access' } };
const corrected = '{"sandbox_mode":"read-only"}';
const malformed = '{"sandbox_mode":"read-only",}';
const invalid = 'Invalid JSON configuration';
const replacement = { id: 'openai:gpt-6-sol', label: 'Replacement', config: {} };

it('blocks each malformed edit without attempting a full config write under storage pressure', async () => {
  const { replace } = renderTarget(interpreter, stale);
  const writes = mockLocalStorageQuotaExceeded('redTeamConfig');
  await replace(raw(), '{');
  await replace(raw(), malformed);
  expect(writes).not.toHaveBeenCalledWith('redTeamConfig', expect.anything());
  expect(saved()).toEqual(stale);
  expect(validation().targetConfigError).toBe(invalid);
  expect(validation().targetConfigDraft).toBe(malformed);
  expect(next()).toBeDisabled();
});

it.each([
  ['JSON correction', malformed, corrected],
  ['provider replacement', malformed, malformed],
  ['provider replacement without an earlier draft', null, '{}'],
] as const)(
  'keeps %s blocked if the durable target is overwritten',
  async (action, initialDraft, expectedDraft) => {
    const { replace } = renderTarget(interpreter, stale);
    if (initialDraft) {
      await replace(raw(), initialDraft);
    }
    const overwrite = createTargetOverwriteSetItem(Storage.prototype.setItem, stale);
    const write = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(overwrite.implementation);
    if (action === 'JSON correction') {
      await replace(raw(), corrected);
    } else {
      load('openai', replacement);
    }
    write.mockRestore();
    expect(overwrite.state.raced).toBe(true);
    expect(saved()).toEqual(stale);
    expect(validation().targetConfigError).toBe(invalid);
    expect(validation().targetConfigDraft).toBe(expectedDraft);
    expect(localStorage.getItem('redTeamTargetConfigValidation')).toMatch(/^invalid-json:/);
    expect(next()).toBeDisabled();
  },
);

it('clears stale raw JSON and its error when the mounted editor changes provider types', async () => {
  const { replace, user, onNext } = renderTarget('http', {
    id: 'http',
    config: { url, body: '{{prompt}}' },
  });
  load(interpreter, stale);
  expect(JSON.parse((raw() as HTMLTextAreaElement).value)).toEqual(stale.config);
  await replace(raw(), malformed);
  expect(next()).toBeDisabled();
  load('openai', replacement);
  expect(field(/Model ID/)).toHaveValue(replacement.id);
  expect(validation().targetConfigDraft).toBeNull();
  expect(validation().targetConfigError).toBeNull();
  await user.click(next());
  expect(onNext).toHaveBeenCalled();
});

it('keeps an invalid eval-creator edit isolated from the red-team draft', async () => {
  validation().replaceTargetConfigValidation(invalid, malformed);
  const user = userEvent.setup();
  const onSave = vi.fn();
  renderWithProviders(
    <ToastProvider>
      <AddProviderDialog open initialProvider={stale} onClose={vi.fn()} onSave={onSave} />
    </ToastProvider>,
  );
  const input = raw() as HTMLTextAreaElement;
  expect(input.value).toContain('danger-full-access');
  await user.clear(input);
  await user.paste('[]');
  expect(button('Save Changes')).toBeDisabled();
  expect(validation().targetConfigError).toBe(invalid);
  expect(validation().targetConfigDraft).toBe(malformed);
  await user.clear(input);
  await user.paste(corrected);
  await user.click(button('Save Changes'));
  expect(onSave).toHaveBeenCalledWith({ ...stale, config: { sandbox_mode: 'read-only' } });
  expect(validation().targetConfigDraft).toBe(malformed);
});

it.each([
  ['custom', 'custom'],
  ['python', 'file://provider.py'],
  ['sagemaker', 'sagemaker:my-endpoint'],
  ['claude-agent-sdk', 'anthropic:claude-agent-sdk'],
])('blocks invalid %s JSON and saves the corrected config', async (type, id) => {
  const { replace, user, onNext } = renderTarget(type, { id, config: { retained: 'original' } });
  expect(JSON.parse((raw() as HTMLTextAreaElement).value)).toEqual({ retained: 'original' });
  await replace(raw(), '{');
  expect(next()).toBeDisabled();
  await replace(raw(), '{"new":"value","apiKey":"live-credential"}');
  expect(validation().targetConfigError).toBeNull();
  expect(useRedTeamConfig.getState().config.target.config.apiKey).toBe('live-credential');
  await user.click(next());
  expect(saved().config).toEqual({ new: 'value', apiKey: '[Re-enter credential]' });
  expect(onNext).toHaveBeenCalled();
});

const rawRequest = 'POST /api HTTP/1.1\nHost: agent.example.test\n\n';
it.each([
  ['body', { url, body: '{"user":"{{prompt}}"}' }, '{"user":"{{variable}}"}'],
  ['request', { request: rawRequest + '{{prompt}}' }, rawRequest + '{{variable}}'],
] as const)(
  'accepts a %s referencing a generated variable once the input is declared',
  async (key, config, value) => {
    const { user, replace, onNext } = renderTarget('http', { id: 'http', config });
    const editor =
      key === 'body'
        ? screen.getByDisplayValue(config.body)
        : screen.getByPlaceholderText(/Enter your HTTP request/);
    await replace(editor, value);
    await user.click(next());
    expect(onNext).not.toHaveBeenCalled();
    expect(next()).toBeDisabled();
    await user.click(button(/Test Generation/));
    await user.click(button('Add Variable'));
    expect(next()).toBeEnabled();
    await replace(editor, value + ' ');
    await user.click(next());
    expect(useRedTeamConfig.getState().config.target).toMatchObject({
      inputs: { variable: '' },
      config: { [key]: value + ' ' },
    });
    expect(saved().inputs).toEqual({ variable: '' });
    expect(onNext).toHaveBeenCalled();
  },
);

it.each([
  ['bedrock:converse:anthropic.claude-3-5-sonnet-20241022-v2:0', 'bedrock:converse:'],
  ['bedrock:runtime:chat:qwen.qwen3-coder-next', 'bedrock:runtime:chat:'],
  ['bedrock:mantle:openai.gpt-oss-120b', 'bedrock:mantle:'],
  ['bedrock:messages:us.anthropic.claude-fable-5-2', 'bedrock:messages:'],
  ['bedrock:anthropic.claude-3-5-sonnet', 'bedrock:'],
  ['bedrock:converse:openai.gpt-5.5', 'bedrock:responses:'],
])('retains the imported MCP configuration when editing the model ID in %s', async (id, prefix) => {
  const config = {
    mcp: { enabled: true, servers: [{ name: 'server-1', command: 'npx', args: ['mcp-server'] }] },
  };
  const { replace } = renderTarget('bedrock', { id, config });
  const replacement = 'anthropic.claude-3-5-sonnet';
  await replace(field(/Model ID/), replacement);
  expect(savedConfig().target).toEqual({ id: prefix + replacement, label: 'Target', config });
});

it.each(
  ['azure', 'azureopenai'].flatMap((family) => [
    { family, normal: -1, passthrough: 64, valid: false },
    { family, normal: 64, passthrough: -1, valid: true },
    { family, normal: null, passthrough: 64, valid: true },
    { family, normal: '{{ budget }}', passthrough: 64, valid: true },
  ]),
)(
  'validates the visible Azure normal cap for $family ($normal, $passthrough)',
  ({ family, normal, passthrough, valid }) => {
    validation().clearTargetConfigValidation();
    const setError = vi.fn();
    let validate: (() => boolean) | undefined;
    renderWithProviders(
      <ProviderConfigEditor
        provider={{
          id: `${family}:chat:deployment`,
          config: {
            max_completion_tokens: normal,
            passthrough: { model: 'gpt-6-luna', max_completion_tokens: passthrough },
          },
        }}
        setProvider={vi.fn()}
        setError={setError}
        providerType="azure"
        onValidationRequest={(validator) => {
          validate = validator;
        }}
      />,
    );
    expect(validate?.()).toBe(valid);
    expect(setError).toHaveBeenLastCalledWith(valid ? null : 'Max tokens must be greater than 0');
  },
);

it.each([
  { name: 'object without primitive conversion', value: { toString: null }, valid: false },
  { name: 'array', value: [64], valid: false },
  { name: 'boolean', value: true, valid: false },
  { name: 'null', value: null, valid: true },
  { name: 'undefined', value: undefined, valid: true },
  { name: 'empty string', value: '', valid: false },
  { name: 'positive numeric string', value: '64', valid: true },
  { name: 'zero numeric string', value: '0', valid: false },
  { name: 'negative numeric string', value: '-1', valid: false },
  { name: 'template', value: '{{ token_budget }}', valid: true },
  { name: 'fraction', value: 1.5, valid: false },
  { name: 'fractional string', value: '1.5', valid: false },
  { name: 'infinity', value: Infinity, valid: false },
  { name: 'NaN', value: NaN, valid: false },
  { name: 'unsafe integer', value: Number.MAX_SAFE_INTEGER + 1, valid: false },
])('validates an imported Google cap safely: $name', ({ value, valid }) => {
  validation().clearTargetConfigValidation();
  const setError = vi.fn();
  let validate: (() => boolean) | undefined;
  renderWithProviders(
    <ProviderConfigEditor
      provider={{ id: 'google:gemini-3.8-flash', config: { maxOutputTokens: value } }}
      setProvider={vi.fn()}
      setError={setError}
      providerType="google"
      onValidationRequest={(validator) => {
        validate = validator;
      }}
    />,
  );
  expect(validate?.()).toBe(valid);
  expect(setError).toHaveBeenLastCalledWith(
    valid ? null : 'Max tokens must be greater than 0 and a whole number',
  );
});

it.each([
  { max_output_tokens: -1, max_tokens: 64, valid: false },
  { max_output_tokens: 64, max_tokens: -1, valid: true },
  { max_output_tokens: null, max_tokens: -1, valid: true },
])('validates the visible Foundation Responses cap ($max_output_tokens)', (row) => {
  const { valid, ...config } = row;
  validation().clearTargetConfigValidation();
  const setError = vi.fn();
  let validate: (() => boolean) | undefined;
  renderWithProviders(
    <ProviderConfigEditor
      provider={{ id: 'openai:responses:gpt-6-luna', config }}
      setProvider={vi.fn()}
      setError={setError}
      providerType="openai"
      onValidationRequest={(validator) => {
        validate = validator;
      }}
    />,
  );
  expect(validate?.()).toBe(valid);
  expect(setError).toHaveBeenLastCalledWith(valid ? null : 'Max tokens must be greater than 0');
});

it.each([
  [{ maxOutputTokens: 0 }, false],
  [{ max_tokens: 0, generationConfig: { maxOutputTokens: 32 } }, true],
] as const)('validates the effective Gemini token limit in %j', (config, valid) => {
  useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
  const onValidate = vi.fn();
  renderWithProviders(
    <ProviderConfigEditor
      providerType="google"
      provider={{ id: 'google:gemini-3.8-flash', config }}
      setProvider={vi.fn()}
      setError={vi.fn()}
      onValidationRequest={onValidate}
    />,
  );
  expect(onValidate.mock.lastCall![0]()).toBe(valid);
});

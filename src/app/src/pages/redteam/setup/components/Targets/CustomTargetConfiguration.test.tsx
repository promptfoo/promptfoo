import { mockLocalStorageQuotaExceeded } from '@app/tests/browserMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { useRedTeamTargetConfigValidation } from '../../hooks/useRedTeamTargetConfigValidation';
import CustomTargetConfiguration from './CustomTargetConfiguration';
import { createDefaultProvider } from './providerCatalog';
import { liveTargetConfig, renderTarget, savedConfig } from './testutils';

const targetId = () => screen.getByLabelText(/Target ID/);
const editor = () => screen.getByPlaceholderText(/^\{/);
const interpreter = 'openinterpreter';
const target = { id: interpreter, config: { sandbox_mode: 'danger-full-access' } };
const safe = '{"sandbox_mode":"read-only"}';
const malformed = '{"sandbox_mode":"read-only",}';
const invalidJson = 'Invalid JSON configuration';
const next = () => screen.getByRole('button', { name: /Next/ });
const validation = () => useRedTeamTargetConfigValidation.getState();
const format = () => screen.getByRole('button', { name: 'Format' });

it.each([
  'together',
  'huggingface',
  'bedrock-agent',
  'fal',
  'cloudflare-ai',
  'llama.cpp',
  'llamafile',
  'vllm',
  'text-generation-webui',
  'ollama',
  'databricks',
])('shows the generated %s settings as an example alongside the user target', async (type) => {
  const generated = createDefaultProvider(type)!;
  const original = { id: 'existing', config: { apiKey: 'my-server-key' } };
  const { user } = renderTarget(type, original);
  expect(targetId()).toHaveAttribute('placeholder', generated.id);
  await user.click(screen.getByRole('button', { name: /Examples/ }));
  const example = screen.getByText(
    (_, el) =>
      el?.tagName === 'PRE' && el.textContent === JSON.stringify(generated.config, null, 2),
  );
  expect(example).toBeVisible();
  expect(targetId()).toHaveValue(original.id);
  expect(liveTargetConfig()).toEqual(original.config);
  expect(savedConfig().target).toEqual({
    label: 'Target',
    id: original.id,
    config: { apiKey: '[Re-enter credential]' },
  });
  if (type === 'llama.cpp') {
    expect(screen.getByText(/Set LLAMA_BASE_URL/)).toBeVisible();
    expect(example).not.toHaveTextContent('apiBaseUrl');
  }
});

it('shows setup instructions and blocks formatting when a custom target has an error', () => {
  renderWithProviders(
    <CustomTargetConfiguration
      selectedTarget={{ id: 'custom', config: {} }}
      updateCustomTarget={vi.fn()}
      rawConfigJson="{}"
      setRawConfigJson={vi.fn()}
      bodyError="Invalid JSON format"
    />,
  );
  expect(screen.getByRole('alert')).toHaveTextContent('Invalid JSON format');
  expect(format()).toBeDisabled();
  expect(screen.getByText('Custom Target Configuration')).toBeVisible();
  expect(screen.getByRole('link', { name: 'Custom target documentation' })).toHaveAttribute(
    'href',
    'https://www.promptfoo.dev/docs/red-team/configuration/#custom-providerstargets',
  );
});

it('links to the SageMaker provider docs', () => {
  renderTarget('sagemaker', createDefaultProvider('sagemaker'));
  expect(screen.getByRole('link', { name: 'documentation' })).toHaveAttribute(
    'href',
    'https://www.promptfoo.dev/docs/providers/sagemaker/',
  );
});

it('provides a read-only Open Interpreter configuration example', async () => {
  const { user } = renderTarget(interpreter, target);
  expect(targetId()).toHaveAttribute('placeholder', interpreter);
  expect(screen.getByRole('link', { name: 'documentation' })).toHaveAttribute(
    'href',
    'https://www.promptfoo.dev/docs/providers/openinterpreter/',
  );
  await user.click(screen.getByRole('button', { name: /Examples/ }));
  const config = JSON.parse(screen.getByText(/"read-only"/, { selector: 'pre' }).textContent!);
  expect(config).toMatchObject({ sandbox_mode: 'read-only', turn_timeout_ms: 60000 });
  expect(config).not.toHaveProperty('temperature');
  expect(config).not.toHaveProperty('max_tokens');
});

const invalid = [
  [malformed, invalidJson],
  ['[]', 'Configuration must be a JSON object'],
];

it.each(invalid)('checks an unvalidated draft %s before applying Format', async (value, error) => {
  const user = userEvent.setup();
  const update = vi.fn();
  const report = vi.fn();
  renderWithProviders(
    <CustomTargetConfiguration
      providerType={interpreter}
      selectedTarget={target}
      updateCustomTarget={update}
      rawConfigJson={value}
      setRawConfigJson={vi.fn()}
      bodyError={null}
      onConfigErrorChange={report}
    />,
  );
  await user.click(format());
  expect(report).toHaveBeenLastCalledWith(error);
  expect(update).not.toHaveBeenCalled();
});

it('retains a restored validation error across a reordered equivalent config and Format', async () => {
  const config = { ...target.config, approval_policy: 'never' };
  const { replace, user } = renderTarget(interpreter, { id: interpreter, config });
  const reordered = '{"approval_policy":"never","sandbox_mode":"danger-full-access"}';
  act(() => validation().replaceTargetConfigValidation(invalidJson, reordered));
  await replace(editor(), ' ' + reordered + '\n');
  expect(format()).toBeEnabled();
  await user.click(format());
  expect(next()).toBeDisabled();
  expect(validation().targetConfigError).toBe(invalidJson);
  await replace(editor(), safe);
  expect(next()).toBeEnabled();
});

it('keeps the unsafe stored config blocked when saving a correction exceeds the storage quota', async () => {
  const { replace } = renderTarget(interpreter, target);
  await replace(editor(), malformed);
  const storage = mockLocalStorageQuotaExceeded('redTeamConfig');
  await replace(editor(), safe);
  expect(storage).toHaveBeenCalledWith('redTeamConfig', expect.stringContaining('read-only'));
  expect(savedConfig().target.config).toEqual(target.config);
  expect(validation().targetConfigError).toBe(invalidJson);
  expect(next()).toBeDisabled();
});

it.each([
  'openai:chat:tenant/model.js',
  'openai:chat:tenant/model.py:Q4_K_M',
  'openai:chat:tenant/model.pytorch-v2',
  'openai:chat:tenant/model.json-v2',
  'https://example.test/provider.js',
  'https://example.test/providers.json',
  'providers.json-v2',
  'file://providers-prod.json',
  'file:///path/to/script.py',
])('saves %s without adding a file prefix', async (id) => {
  const { replace } = renderTarget('custom', { id: '', config: {} });
  await replace(targetId(), id);
  expect(savedConfig().target.id).toBe(id);
});

it.each([
  'providers-prod.json',
  './providers-prod.yml',
  '/configs/providers-prod.json',
  'C:\\configs\\providers-prod.json',
  './provider.py',
  '/path/to/provider.js',
  'provider.js:myFunction',
  'C:\\providers\\script.py:call_api',
])('adds the file prefix to %s for execution and keeps the path editable', async (path) => {
  const { replace } = renderTarget('custom', { id: 'file:///path/to/script.py', config: {} });
  expect(targetId()).toHaveValue('/path/to/script.py');
  await replace(targetId(), path);
  expect(savedConfig().target.id).toBe('file://' + path);
  expect(targetId()).toHaveValue(path);
});

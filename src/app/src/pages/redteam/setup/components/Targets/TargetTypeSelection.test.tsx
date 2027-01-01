import { createTargetOverwriteSetItem } from '@app/tests/browserMocks';
import { screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useRedTeamConfig } from '../../hooks/useRedTeamConfig';
import {
  back,
  editor,
  importTarget,
  next,
  recordEvent,
  resetWizard,
  settings,
  targetId,
  validation,
  wizard,
} from './wizardTestutils';

beforeEach(resetWizard);
const nameInput = () => screen.getByRole('textbox', { name: /Target Name/ });
const unsafe = {
  id: 'openinterpreter',
  label: 'Saved',
  config: { sandbox_mode: 'danger-full-access' },
};
const malformed = '{"sandbox_mode":"read-only",}';
const invalid = 'Invalid JSON configuration';

it('requires both a name and a provider even with a stale HTTP selection', async () => {
  useRedTeamConfig.setState({ providerType: 'http' });
  const { user, replace } = wizard();
  expect(settings().providerType).toBeUndefined();
  expect(screen.getByText('OpenAI')).toBeVisible();
  expect(next()).toBeDisabled();
  await replace(nameInput(), 'Example');
  expect(next()).toBeDisabled();
  await user.click(screen.getByText('OpenAI'));
  expect(next()).toBeEnabled();
  await user.clear(nameInput());
  await user.type(nameInput(), ' ');
  expect(next()).toBeDisabled();
  await user.clear(nameInput());
  await replace(nameInput(), 'Renamed');
  await user.click(next());
  expect(screen.getByRole('textbox', { name: /Model ID/ })).toHaveValue('openai:gpt-6-sol');
  expect(recordEvent).toHaveBeenCalledWith('feature_used', {
    feature: 'redteam_config_target_type_changed',
    target: 'openai:gpt-6-sol',
  });
  expect(recordEvent).toHaveBeenCalledWith('feature_used', {
    feature: 'redteam_config_provider_selected',
    provider_id: 'openai:gpt-6-sol',
    provider_type: 'openai',
    provider_label: 'Renamed',
  });
});

it('keeps a named custom target with an empty ID selected after Back', async () => {
  const { user, replace } = wizard();
  await user.click(screen.getByText('Custom Target'));
  expect(next()).toBeDisabled();
  await replace(nameInput(), 'Custom service');
  await user.click(next());
  expect(screen.getByRole('link', { name: 'Custom target documentation' })).toHaveAttribute(
    'href',
    'https://www.promptfoo.dev/docs/red-team/configuration/#custom-providerstargets',
  );
  expect(targetId()).toHaveValue('');
  await user.click(back());
  expect(nameInput()).toHaveValue('Custom service');
  expect(next()).toBeEnabled();
  await user.click(next());
  expect(targetId()).toHaveValue('');
});

function restoreUnsafeTarget() {
  useRedTeamConfig.setState({
    config: { ...settings().config, target: unsafe },
    providerType: undefined,
  });
  validation().replaceTargetConfigValidation(invalid, malformed);
}

it('keeps an unsafe draft when inferring the provider, clearing it on explicit replacement', async () => {
  restoreUnsafeTarget();
  const { user } = wizard();
  expect(settings().providerType).toBe('openinterpreter');
  await user.click(next());
  expect(editor()).toHaveValue(malformed);
  expect(next()).toBeDisabled();
  expect(settings().config.target).toEqual(unsafe);
  await user.click(back());
  await user.click(screen.getByText('OpenAI'));
  expect(settings().config.target).toEqual({ id: 'openai:gpt-6-sol', label: 'Saved', config: {} });
  expect(validation().targetConfigError).toBeNull();
  expect(validation().targetConfigDraft).toBeNull();
});

it('leaves configuration reachable and blocked if another tab restores the unsafe target during replacement', async () => {
  restoreUnsafeTarget();
  const { user } = wizard();
  const write = Storage.prototype.setItem;
  const overwrite = createTargetOverwriteSetItem(write, unsafe);
  const race = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    // Race the actual target write, after the provider-type write.
    if (
      key === 'redTeamConfig' &&
      JSON.parse(value).state.config.target.id === 'openai:gpt-6-sol'
    ) {
      return overwrite.implementation.call(this, key, value);
    }
    return write.call(this, key, value);
  });
  await user.click(screen.getByText('OpenAI'));
  race.mockRestore();
  expect(settings().config.target.id).toBe('openai:gpt-6-sol');
  expect(JSON.parse(localStorage.getItem('redTeamConfig')!).state.config.target).toEqual(unsafe);
  expect(validation().targetConfigError).toBe(invalid);
  await user.click(next());
  expect(screen.getByRole('textbox', { name: /Model ID/ })).toBeVisible();
  expect(next()).toBeDisabled();
});

it('edits a replacement loaded during type selection without restoring the unsafe target', async () => {
  restoreUnsafeTarget();
  const { replace } = wizard();
  const target = {
    id: 'http',
    label: 'Fresh',
    config: { url: 'https://fresh.test', body: '{{prompt}}' },
  };
  importTarget(target);
  expect(nameInput()).toHaveValue('Fresh');
  await replace(nameInput(), 'Renamed');
  expect(settings().config.target).toEqual({ ...target, label: 'Renamed' });
  expect(validation().targetConfigError).toBeNull();
});

it.each([
  ['openinterpreter', { sandbox_mode: 'read-only', approval_policy: 'on-request' }],
  ['http', { url: 'https://example.test', body: '{{prompt}}' }],
  ['http', { request: 'POST /chat HTTP/1.1\nHost: example.test\n\n{{prompt}}' }],
] as const)('retains a label-less %s target when naming it after a reload', async (id, config) => {
  const target = { id, config };
  useRedTeamConfig.setState({
    config: { ...settings().config, target },
    providerType: id === 'http' ? 'http' : undefined,
  });
  const { replace } = wizard();
  expect(nameInput()).toHaveValue('');
  expect(next()).toBeDisabled();
  await replace(nameInput(), 'Imported');
  expect(settings().providerType).toBe(id);
  expect(settings().config.target).toEqual({ ...target, label: 'Imported' });
  expect(next()).toBeEnabled();
});

it('lets the user name a label-less target imported into an open wizard', async () => {
  restoreUnsafeTarget();
  const { user, replace } = wizard();
  const target = { id: 'openinterpreter', config: { sandbox_mode: 'read-only' } };
  importTarget(target);
  await replace(nameInput(), 'Imported');
  expect(settings().config.target).toEqual({ ...target, label: 'Imported' });
  await user.click(next());
  expect(targetId()).toHaveValue('openinterpreter');
});

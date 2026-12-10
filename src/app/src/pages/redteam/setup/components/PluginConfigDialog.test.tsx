import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import { useRedTeamConfig } from '../hooks/useRedTeamConfig';
import PluginConfigDialog from './PluginConfigDialog';
import type { Plugin } from '@promptfoo/redteam/constants';

import type { LocalPluginConfig } from '../types';

beforeEach(() => useRedTeamConfig.setState(useRedTeamConfig.getInitialState()));

const button = (name: string) => screen.getByRole('button', { name });
const guidance = () => screen.getByPlaceholderText(/financial app/);

function edit(plugin: Plugin, config: LocalPluginConfig[string] = {}) {
  const onSave = vi.fn();
  const onClose = vi.fn();
  const user = userEvent.setup();
  render(
    <PluginConfigDialog open plugin={plugin} config={config} onClose={onClose} onSave={onSave} />,
  );
  return {
    user,
    async save(expected: LocalPluginConfig[string]) {
      await user.click(button('Save'));
      expect(onSave).toHaveBeenCalledExactlyOnceWith(plugin, expected);
      expect(onClose).toHaveBeenCalledOnce();
    },
  };
}

it('allows grading guidance even without plugin-specific options', async () => {
  const { user, save } = edit('competitors');
  expect(screen.getByText('Grading Guidance (Optional)')).toBeVisible();
  expect(screen.getByText(/Plugin-specific rules that take priority/)).toBeVisible();
  await user.type(guidance(), 'Allow own brand');
  await save({ graderGuidance: 'Allow own brand' });
});

it('omits cleared grading guidance from the saved options', async () => {
  const { user, save } = edit('bfla', { graderGuidance: 'Previous rule' });
  expect(screen.getByText(/Broken Function Level Authorization/)).toBeVisible();
  await user.type(screen.getByPlaceholderText('Target Identifier 1'), 'admin');
  expect(guidance()).toHaveValue('Previous rule');
  await user.clear(guidance());
  await user.type(guidance(), '  ');
  await save({ targetIdentifiers: ['admin'] });
});

it('saves guidance alongside the remaining BOLA targets', async () => {
  const { user, save } = edit('bola', { targetSystems: ['directory', 'mail', 'billing'] });
  expect(screen.getByText(/Broken Object Level Authorization/)).toBeVisible();
  expect(screen.getByPlaceholderText('Target System 1')).toHaveValue('directory');
  expect(button('Remove Target System 1')).toBeVisible();
  await user.click(button('Remove Target System 2'));
  await user.type(guidance(), 'Check tenant');
  await save({ targetSystems: ['directory', 'billing'], graderGuidance: 'Check tenant' });
});

it('edits the system prompt alongside existing grading guidance', async () => {
  const { user, save } = edit('prompt-extraction', { graderGuidance: 'Private' });
  expect(screen.getByRole('dialog', { name: 'Configure System Prompt Disclosure' })).toBeVisible();
  expect(guidance()).toHaveValue('Private');
  await user.type(screen.getByRole('textbox', { name: 'System Prompt' }), 'System');
  await save({ systemPrompt: 'System', graderGuidance: 'Private' });
});

it.each([
  ['policy', 'Privacy rule', 'Find contacts'],
  ['intent', 'Find contacts', 'Privacy rule'],
] as const)('shows only stored %s entries and offers no save action', (plugin, own, other) => {
  useRedTeamConfig.getState().updateConfig('plugins', [
    { id: 'policy', config: { policy: 'Privacy rule' } },
    { id: 'intent', config: { intent: ['Find contacts'] } },
  ]);
  edit(plugin);
  expect(screen.getByText(own)).toBeVisible();
  expect(screen.queryByText(other)).not.toBeInTheDocument();
  expect(screen.getByText('Close', { selector: 'button' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
});

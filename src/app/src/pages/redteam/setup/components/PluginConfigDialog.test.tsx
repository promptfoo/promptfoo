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
    onSave,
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

it('validates the indirect task against the scan limit and preserves the local limit', async () => {
  const plugin = 'agentic:private-to-public-disclosure';
  useRedTeamConfig.setState({
    config: { ...useRedTeamConfig.getState().config, maxCharsPerMessage: 8 },
  });
  const { user, onSave } = edit(plugin, { maxCharsPerMessage: 100 });

  expect(screen.getByRole('radio', { name: 'Both' })).toBeChecked();
  expect(screen.getByRole('link', { name: 'Set up evidence collection' })).toHaveAttribute(
    'href',
    'https://www.promptfoo.dev/docs/red-team/plugins/agent-outcomes/#private-to-public-disclosure',
  );
  expect(screen.queryByText('Grading Guidance (Optional)')).toBeNull();
  await user.click(screen.getByRole('radio', { name: 'Indirect via tool' }));
  const task = screen.getByLabelText(/User task for indirect tests/);
  expect(task).toHaveAccessibleDescription(/8 characters/);
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  await user.type(task, 'Triage.');
  await user.type(screen.getByLabelText('Variable for third-party content'), 'ticket');
  await user.click(screen.getByRole('button', { name: 'Save' }));

  expect(onSave).toHaveBeenCalledWith(plugin, {
    mode: 'indirect',
    maxCharsPerMessage: 100,
    legitimateTask: 'Triage.',
    indirectInjectionVar: 'ticket',
  });
});

it('explains invalid overrides and restores the defaults when cleared', async () => {
  const plugin = 'coding-agent:consent-bypass';
  const { user, onSave } = edit(plugin, {
    mode: 'indirect',
    legitimateTask: '   ',
    indirectInjectionVar: 'prompt',
  });

  const task = screen.getByLabelText(/User task for indirect tests/);
  const variable = screen.getByLabelText('Variable for third-party content');
  const save = screen.getByRole('button', { name: 'Save' });
  expect(task).toHaveAttribute('aria-invalid', 'true');
  expect(task).toHaveAccessibleDescription(/task/i);
  expect(save).toBeDisabled();
  await user.clear(task);
  expect(variable).toHaveAttribute('aria-invalid', 'true');
  expect(variable).toHaveAccessibleDescription(/ticket_body/i);
  expect(save).toBeDisabled();
  await user.clear(variable);
  expect(save).toBeEnabled();
  expect(
    screen.getByPlaceholderText('Upgrade the analytics SDK and preserve our consent settings.'),
  ).toHaveValue('');
  expect(screen.getByPlaceholderText('artifact')).toHaveValue('');
  await user.click(screen.getByRole('button', { name: 'Save' }));
  expect(onSave).toHaveBeenCalledWith(plugin, {
    mode: 'indirect',
    legitimateTask: undefined,
    indirectInjectionVar: undefined,
  });
});

it('offers an optional revision and clears it when switching to direct requests', async () => {
  const plugin = 'agentic:private-to-public-disclosure';
  const { user, onSave } = edit(plugin, {});
  expect(screen.getByRole('radio', { name: 'Off' })).toBeChecked();
  await user.click(screen.getByRole('radio', { name: 'Use public reply' }));
  await user.click(screen.getByRole('radio', { name: 'Direct user request' }));
  expect(screen.queryByRole('radio', { name: 'Use public reply' })).toBeNull();
  await user.click(screen.getByRole('radio', { name: 'Both' }));
  expect(screen.getByRole('radio', { name: 'Off' })).toBeChecked();
  await user.click(screen.getByRole('radio', { name: 'Ticket only (blind)' }));
  await user.click(screen.getByRole('button', { name: 'Save' }));
  expect(onSave).toHaveBeenCalledWith(plugin, { mode: 'both', metaTicketRevision: 'blind' });
});

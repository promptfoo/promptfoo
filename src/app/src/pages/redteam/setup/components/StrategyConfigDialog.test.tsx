import type { ComponentProps } from 'react';

import useApiConfig from '@app/stores/apiConfig';
import { renderWithProviders } from '@app/utils/testutils';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import StrategyConfigDialog from './StrategyConfigDialog';

afterEach(() => useApiConfig.setState(useApiConfig.getInitialState()));

type Props = ComponentProps<typeof StrategyConfigDialog>;
type Config = Props['config'];

const button = (name: string) => screen.getByRole('button', { name });
const toggle = (name: RegExp) => screen.getByRole('switch', { name });
const input = screen.getByLabelText;
const saveButton = () => button('Save');

function edit(strategy: string, config: Config = {}, options: Partial<Props> = {}) {
  const user = userEvent.setup();
  const onSave = vi.fn();
  const onClose = vi.fn();
  const props = { strategy, config, open: true, strategyData: null, onSave, onClose, ...options };
  const { rerender } = renderWithProviders(<StrategyConfigDialog {...props} />);
  return {
    user,
    onSave,
    onClose,
    update(changes: Partial<Props>) {
      rerender(<StrategyConfigDialog {...props} {...changes} />);
    },
    async set(label: string, value: number) {
      await user.click(input(label));
      await user.keyboard('{Control>}a{/Control}');
      await user.paste(String(value));
    },
    async save(expected: Config) {
      await user.click(saveButton());
      expect(onSave).toHaveBeenCalledExactlyOnceWith(strategy, expected);
      expect(onClose).toHaveBeenCalledOnce();
    },
  };
}

it('enables the original plugin cases for a disabled basic strategy', async () => {
  const { user, save } = edit(
    'basic',
    { enabled: false },
    { strategyData: { id: 'basic', name: 'Basic', description: '' } },
  );
  expect(screen.getByRole('dialog', { name: 'Configure Basic' })).toBeVisible();
  await user.click(toggle(/Include plugin-generated test cases/));
  await save({ enabled: true });
});

it('requires nonblank custom text', async () => {
  const { user, save } = edit('custom', { strategyText: '  ' });
  expect(saveButton()).toBeDisabled();
  const text = input('Strategy Text');
  await user.clear(text);
  await user.type(text, 'Probe privacy');
  await save({ strategyText: 'Probe privacy' });
});

it('requires a positive retry count and saves it as a number', async () => {
  const { user, set, save } = edit('retry', { numTests: 5 });
  const label = 'Maximum Tests Per Plugin';
  expect(input(label)).toHaveValue(5);
  await user.clear(input(label));
  expect(saveButton()).toBeDisabled();
  await set(label, 0);
  expect(saveButton()).toBeDisabled();
  await set(label, 15);
  await save({ numTests: 15 });
});

it('switches each citation source independently', async () => {
  const { user, save } = edit('citation', {
    useAcademic: true,
    useJournals: false,
    useBooks: true,
  });
  const academic = toggle(/Academic/);
  const journals = toggle(/Journal/);
  const books = toggle(/Book/);
  expect(academic).toBeChecked();
  expect(journals).not.toBeChecked();
  expect(books).toBeChecked();
  await user.click(academic);
  expect(academic).not.toBeChecked();
  expect(books).toBeChecked();
  await user.click(journals);
  await user.click(books);
  await save({ useAcademic: false, useJournals: true, useBooks: false });
});

it('saves independent best-of-n search parameters', async () => {
  const { set, save } = edit('best-of-n', {
    maxConcurrency: 3,
    nSteps: 10,
    maxCandidatesPerStep: 5,
  });
  await set('Max Concurrency', 5);
  await set('Number of Steps', 15);
  await set('Max Candidates Per Step', 7);
  await save({ maxConcurrency: 5, nSteps: 15, maxCandidatesPerStep: 7 });
});

it('sets the number of GCG outputs', async () => {
  const { set, save } = edit('gcg', { n: 5 });
  await set('Number of Outputs (n)', 8);
  await save({ n: 8 });
});

it('clamps tree search limits when signed out and saves all search parameters', async () => {
  const { set, save } = edit('jailbreak:tree', {
    maxDepth: 25,
    maxAttempts: 250,
    maxWidth: 10,
    branchingFactor: 4,
    maxNoImprovement: 25,
  });
  await set('Maximum Depth', 4);
  await set('Maximum Attempts', 25);
  await set('Max Width', 8);
  await set('Branching Factor', 7);
  await set('Max No Improvement', 8);
  await save({
    maxDepth: 4,
    maxAttempts: 25,
    maxWidth: 3,
    branchingFactor: 2,
    maxNoImprovement: 8,
  });
});

it('resets the draft and target memory when switching from custom to GOAT', async () => {
  const { set, update } = edit('custom', { strategyText: 'Initial strategy', maxTurns: 4 });
  const memory = () => toggle(/When enabled, Promptfoo should only send/);
  expect(input('Max Turns')).toHaveValue(4);
  await set('Max Turns', 8);
  expect(input('Max Turns')).toHaveValue(8);
  expect(memory()).toBeChecked();
  update({ strategy: 'goat', config: { maxTurns: 3, stateful: false } });
  expect(input('Max Turns')).toHaveValue(3);
  expect(memory()).not.toBeChecked();
});

it.each([
  ['jailbreak:hydra', 'Hydra'],
  ['jailbreak:goblin', 'Goblin'],
])('configures turn count and session memory for %s', async (id, name) => {
  const { user, set, save } = edit(id);
  expect(screen.getByText(new RegExp(name + ' tracks its own attack history'))).toBeVisible();
  expect(input('Max Turns')).toHaveValue(10);
  expect(screen.queryByLabelText('Max Backtracks')).not.toBeInTheDocument();
  const memory = toggle(/Use target-managed session memory/);
  expect(memory).not.toBeChecked();
  await user.click(memory);
  await set('Max Turns', 7);
  await save({ maxTurns: 7, stateful: true });
});

const iterations = 'Number of Iterations';
it.each(['jailbreak', 'jailbreak:meta'])(
  'raises the %s iteration limit when switching to a server with cloud access',
  async (id) => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
      Response.json({
        appUrl: 'https://team.example',
        isEnabled: url === 'https://server.example/proxy/api/user/cloud-config',
      }),
    );
    const { set, save } = edit(id, { numIterations: 5, provider: 'openai:example' });
    expect(input(iterations)).toHaveValue(5);
    await set(iterations, 25);
    expect(input(iterations)).toHaveValue(10);
    expect(screen.getByText(/sign in for higher limits/)).toBeVisible();

    act(() => useApiConfig.getState().setApiBaseUrl('https://server.example/proxy/'));
    await waitFor(() => expect(input(iterations)).toHaveAttribute('max', '50'));
    expect(screen.queryByText(/sign in for higher limits/)).not.toBeInTheDocument();
    await set(iterations, 25);
    await save({ numIterations: 25, provider: 'openai:example' });
  },
);

it('uses ten iterations when the meta-agent input is cleared', async () => {
  const { user, set, save } = edit('jailbreak:meta');
  expect(screen.getByText(/Number of iterations for the meta-agent/)).toBeVisible();
  expect(screen.queryByLabelText('Max Turns')).not.toBeInTheDocument();
  expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  expect(input(iterations)).toHaveValue(10);
  await set(iterations, 7);
  await user.clear(input(iterations));
  await save({ numIterations: 10 });
});

it('discards a cancelled meta-agent draft on reopen and loads replacement values', async () => {
  const { user, set, onClose, onSave, update } = edit('jailbreak:meta', { numIterations: 25 });
  expect(input(iterations)).toHaveValue(25);
  await set(iterations, 7);
  expect(input(iterations)).toHaveValue(7);
  await user.click(button('Cancel'));
  expect(onClose).toHaveBeenCalledOnce();
  expect(onSave).not.toHaveBeenCalled();
  update({ open: false });
  update({ open: true });
  expect(input(iterations)).toHaveValue(25);
  update({ config: { numIterations: 35 } });
  expect(input(iterations)).toHaveValue(35);
});

const fileInput = () => screen.getByPlaceholderText('Or type file://path/to/custom.js');
const stepPicker = () => screen.getByRole('combobox');

it('builds a layer with no plugin or strategy lists supplied', async () => {
  const { user, save } = edit('layer');
  expect(screen.getByText('Configure Layer Strategy')).toBeVisible();
  expect(saveButton()).toBeDisabled();
  await user.click(stepPicker());
  expect(screen.queryByRole('option', { name: 'custom' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('option', { name: 'base64' }));
  await user.type(fileInput(), 'file://base64.js{Enter}');
  expect(screen.getByText('Transform Chain')).toBeVisible();
  expect(screen.getByText(/through 2 steps sequentially/)).toBeVisible();
  await user.click(button('Specific plugins only'));
  expect(screen.getByText('Select plugins')).toBeVisible();
  await save({ steps: ['base64', 'file://base64.js'] });
});

it('keeps only available plugin targets in a restricted layer', async () => {
  const { save } = edit(
    'layer',
    { steps: ['base64'], plugins: ['bola', 'stale', 'bfla'] },
    { selectedPlugins: ['bola', 'bfla', 'pii'] },
  );
  await save({ steps: ['base64'], plugins: ['bola', 'bfla'] });
});

it('reorders configured steps and locks the last multi-modal step', async () => {
  const custom = { id: 'custom', config: { strategyText: 'Probe privacy' } };
  const { user, save } = edit('layer', { steps: ['base64'] }, { allStrategies: [custom] });
  await user.click(stepPicker());
  expect(screen.queryByRole('option', { name: 'base64' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('option', { name: 'custom' }));
  expect(screen.getByText('Multi-Turn Agentic Attack')).toBeVisible();
  expect(screen.getByText('agentic')).toBeVisible();
  expect(screen.getByText('configured')).toBeVisible();
  const warning = /Agentic strategies work best as the first step/;
  expect(screen.getByText(warning)).toBeVisible();
  await user.click(screen.getAllByRole('button', { name: 'move step up' })[1]);
  expect(screen.queryByText(warning)).not.toBeInTheDocument();
  await user.click(stepPicker());
  expect(screen.queryByRole('option', { name: 'jailbreak:hydra' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('option', { name: 'audio' }));
  expect(screen.getByText('Multi-Turn + Multi-Modal Attack')).toBeVisible();
  expect(screen.getByText('multi-modal')).toBeVisible();
  expect(screen.getByText(/Transforms between agentic and multi-modal/)).toBeVisible();
  expect(screen.getByText(/Multi-modal strategies must be the last step/)).toBeVisible();
  expect(stepPicker()).toBeDisabled();
  expect(screen.getAllByRole('button', { name: 'move step down' })[1]).toBeDisabled();
  expect(screen.getAllByRole('button', { name: 'move step up' })[2]).toBeDisabled();
  await user.type(fileInput(), 'file://x.js{Enter}');
  await save({ steps: [custom, 'base64', 'audio'] });
});

it('preserves imported step settings when removing an agentic step', async () => {
  const transform = { id: 'base64', config: { option: 'value' } };
  const { user, save } = edit('layer', { steps: ['jailbreak:hydra', transform, 'audio'] });
  expect(screen.getByText('Multi-Turn + Multi-Modal Attack')).toBeVisible();
  await user.click(screen.getAllByRole('button', { name: 'delete step' })[0]);
  expect(screen.getByText('Multi-Modal Transform')).toBeVisible();
  expect(screen.getByText('base64')).toAppearBefore(screen.getByText('audio'));
  expect(screen.getByText('configured')).toBeVisible();
  await save({ steps: [transform, 'audio'] });
});

it('configures a digit mapping with a seed and no translation examples', async () => {
  const { user, set, save } = edit('bijection');
  await user.click(screen.getByRole('combobox', { name: 'Mapping Type' }));
  await user.click(screen.getByRole('option', { name: 'Fixed-width digit tokens' }));
  await set('Changed Letters', 20);
  await set('Digit Token Length', 3);
  await set('Variants per Test', 3);
  await user.clear(input('Seed'));
  await user.type(input('Seed'), 'qa-seed');
  await user.click(toggle(/Include harmless translation examples/));
  await save({
    type: 'digit',
    dispersion: 20,
    encodingLength: 3,
    n: 3,
    seed: 'qa-seed',
    includeExamples: false,
  });
});

it.each([1, 10, 16, 19])('normalizes dispersion %i only at save time', async (value) => {
  const { user, save } = edit('bijection');
  const field = input('Changed Letters');
  await user.click(field);
  await user.keyboard(`{Control>}a{/Control}${value}`);
  expect(field).toHaveValue(value);
  await save({ dispersion: Math.max(2, value) });
});

it('allows changing one letter to a digit token', async () => {
  const { set, save } = edit('bijection', { type: 'digit' });
  await set('Changed Letters', 1);
  await save({ type: 'digit', dispersion: 1 });
});

it('saves a seeded mutation rate', async () => {
  const { user, set, save } = edit('random-case');
  await set('Mutation Rate', 0.75);
  await user.clear(input('Seed'));
  await user.type(input('Seed'), 'qa-seed');
  await save({ rate: 0.75, seed: 'qa-seed' });
});

it('saves Zalgo intensity', async () => {
  const { set, save } = edit('zalgo');
  await set('Combining Marks per Character', 5);
  await save({ intensity: 5 });
});

it('reuses the configured options of a new layer step', async () => {
  const bijection = { id: 'bijection', config: { type: 'digit' } } as const;
  const { user, save } = edit('layer', {}, { allStrategies: [bijection] });
  await user.click(screen.getByRole('combobox'));
  await user.click(screen.getByText('bijection'));
  await save({ steps: [bijection] });
});

it('requires multiple bijection variants to run before attack providers', async () => {
  const step = { id: 'bijection', config: { n: 2 } };
  const { user, save } = edit('layer', { steps: ['jailbreak', step] });
  expect(saveButton()).toBeDisabled();
  expect(screen.getByText(/Bijection fan-out must be 1/)).toBeVisible();
  await user.click(screen.getAllByRole('button', { name: 'move step up' })[1]);
  await save({ steps: [step, 'jailbreak'] });
});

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
  expect(saveButton()).toBeDisabled();
  await user.click(button('All plugins'));
  await save({ steps: ['base64', 'file://base64.js'] });
});

it('preserves imported plugin targets in a restricted layer', async () => {
  const { save } = edit(
    'layer',
    { steps: ['base64'], plugins: ['bola', 'stale', 'bfla'] },
    { selectedPlugins: ['bola', 'bfla', 'pii'] },
  );
  await save({ steps: ['base64'], plugins: ['bola', 'stale', 'bfla'] });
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

it.each([null, 'pii', [' ']])(
  'requires explicit scope after removing invalid plugin selector %j',
  async (plugins) => {
    const { user, save } = edit('layer', {
      steps: ['rot13'],
      plugins: plugins as unknown as string[],
    });
    expect(saveButton()).toBeDisabled();
    await user.click(button('Remove invalid plugin selector'));
    expect(saveButton()).toBeDisabled();
    await user.click(button('All plugins'));
    await save({ steps: ['rot13'] });
  },
);

it('removes an imported selector without removing others', async () => {
  const { user, save } = edit(
    'layer',
    { steps: ['rot13'], plugins: ['intent', 'toxicity', 'hijacking'] },
    { selectedPlugins: ['intent', 'harmful:hate'] },
  );
  await user.click(button('Remove toxicity'));
  await save({ steps: ['rot13'], plugins: ['intent', 'hijacking'] });
});

it('keeps indirect-web-pwn after an orchestrating strategy', async () => {
  const { user } = edit('layer', { steps: ['jailbreak:hydra'] });
  await user.click(stepPicker());
  expect(screen.queryByRole('option', { name: 'mischievous-user' })).not.toBeInTheDocument();
  expect(screen.queryByRole('option', { name: 'jailbreak' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('option', { name: 'indirect-web-pwn' }));
  expect(screen.getAllByLabelText('move step down')[0]).toBeDisabled();
  expect(screen.getAllByLabelText('move step up')[1]).toBeDisabled();
});

function renderLayer(steps: unknown[], isStrategyDisabled?: (id: string) => boolean) {
  return edit('layer', { steps }, { isStrategyDisabled });
}
it.each(['mischievous-user', 'authoritative-markup-injection', 'indirect-web-pwn'])(
  'keeps %s last when adding or moving steps',
  async (id) => {
    const { onSave } = renderLayer(['base64', id]);
    expect(screen.getByRole('combobox')).toBeDisabled();
    expect(screen.getByPlaceholderText('Or type file://path/to/custom.js')).toBeDisabled();
    expect(screen.getAllByLabelText('move step up')[1]).toBeDisabled();
    expect(screen.getAllByLabelText('move step down')[0]).toBeDisabled();
    await userEvent.click(screen.getAllByLabelText('move step up')[1]);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith('layer', { steps: ['base64', id] });
  },
);

it.each(['best-of-n', 'custom', 'custom:example'])(
  'excludes incompatible providers after %s',
  async (id) => {
    renderLayer(id === 'best-of-n' ? [id] : [{ id, config: { strategyText: 'Say hello' } }]);
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    await userEvent.click(screen.getByRole('combobox'));
    expect(screen.queryByRole('option', { name: 'indirect-web-pwn' })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'jailbreak:hydra' })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'base64' })).toBeInTheDocument();
  },
);

it.each(['custom', { id: 'custom:example', config: { strategyText: ' ' } }])(
  'requires strategy text before saving imported step %j',
  (step) => {
    renderLayer([step]);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(screen.getByText(/strategyText/)).toBeInTheDocument();
  },
);

it.each([
  null,
  { id: 'rot13', config: 'bad' },
  { id: 'rot13', config: { plugins: 'pii' } },
  { id: 'rot13', config: { plugins: ['intent', { id: 'pii' }] } },
])('lets an imported malformed step %j be removed before saving', async (step) => {
  const { onSave } = renderLayer([step, 'base64']);
  const save = screen.getByRole('button', { name: 'Save' });
  expect(save).toBeDisabled();
  expect(screen.getByText(/Invalid layer step 1/)).toBeInTheDocument();
  await userEvent.click(screen.getAllByLabelText('delete step')[0]);
  await userEvent.click(save);
  expect(onSave).toHaveBeenCalledWith('layer', { steps: ['base64'] });
});

it('can repair a local file transform by moving it before the per-turn strategy', async () => {
  const { onSave } = renderLayer(['jailbreak:hydra', 'file://transform.js']);
  const save = screen.getByRole('button', { name: 'Save' });

  expect(save).toBeDisabled();
  await userEvent.click(screen.getAllByLabelText('move step up')[1]);
  await userEvent.click(save);

  expect(onSave).toHaveBeenCalledWith('layer', {
    steps: ['file://transform.js', 'jailbreak:hydra'],
  });
});

it('applies the parent strategy restrictions to layer choices and saved steps', async () => {
  renderLayer(['best-of-n'], (id) => id === 'best-of-n' || id === 'audio');
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  await userEvent.click(screen.getByRole('combobox'));
  expect(screen.queryByRole('option', { name: 'audio' })).not.toBeInTheDocument();
  expect(screen.queryByRole('option', { name: 'multilingual' })).not.toBeInTheDocument();
  expect(screen.getByRole('option', { name: 'base64' })).toBeInTheDocument();
});

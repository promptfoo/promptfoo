import { ToastProvider } from '@app/contexts/ToastContext';
import { mockCallApiRoutes } from '@app/tests/apiMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, expect, it, vi } from 'vitest';
import { useRedTeamConfig } from '../hooks/useRedTeamConfig';
import Strategies from './Strategies';

import type { Config } from '../types';

const { recordEvent, health } = vi.hoisted(() => ({
  recordEvent: vi.fn(),
  health: { status: 'connected' },
}));
vi.mock('@app/utils/api', () => ({ callApi: vi.fn() }));
vi.mock('@app/hooks/useCloudConfig', () => ({ default: () => ({ data: null }) }));
vi.mock('@app/hooks/useApiHealth', () => ({ useApiHealth: () => ({ data: health }) }));
vi.mock('@app/hooks/useTelemetry', () => ({ useTelemetry: () => ({ recordEvent }) }));

const state = useRedTeamConfig.getState;
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const advanced = () => button(/Show Advanced Strategies/);

beforeEach(() => {
  useRedTeamConfig.setState(useRedTeamConfig.getInitialState());
  health.status = 'connected';
  recordEvent.mockClear();
});

function setup(config: Partial<Config> = {}) {
  state().setFullConfig({
    ...state().config,
    strategies: [],
    plugins: [],
    target: { id: '', config: {} },
    ...config,
  });
  const onNext = vi.fn();
  const onBack = vi.fn();
  renderWithProviders(
    <MemoryRouter>
      <ToastProvider>
        <Strategies onNext={onNext} onBack={onBack} />
      </ToastProvider>
    </MemoryRouter>,
  );
  return { user: userEvent.setup(), onNext, onBack };
}

it('selects and configures recommended strategies before opening advanced strategies', async () => {
  const { user } = setup({ target: { id: 'http', config: { stateful: true } } });
  expect(recordEvent).toHaveBeenCalledWith('webui_page_view', {
    page: 'redteam_config_strategies',
  });
  const docs = screen.getByRole('link', { name: 'Learn More' });
  expect(docs).toHaveAttribute('href', 'https://www.promptfoo.dev/docs/red-team/strategies/');
  expect(docs).toHaveAttribute('target', '_blank');
  expect(screen.getByRole('heading', { name: 'Recommended Strategies' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Composite Jailbreaks' })).not.toBeInTheDocument();
  const meta = button('Meta Agent');
  const hydra = button('Hydra Multi-Turn');
  expect(meta).toHaveAttribute('aria-pressed', 'false');
  expect(hydra).toHaveAttribute('aria-pressed', 'false');
  hydra.focus();
  await user.keyboard('{Enter}');
  expect(hydra).toHaveAttribute('aria-pressed', 'true');
  expect(button('Configure Hydra Multi-Turn')).toBeVisible();
  await user.click(meta);
  await user.click(button('Configure Meta Agent'));
  expect(screen.getByRole('spinbutton', { name: /iterations/i })).toBeVisible();
  await user.click(button('Cancel'));
  expect(meta).toHaveAttribute('aria-pressed', 'true');
  expect(state().config.strategies).toEqual([
    { id: 'jailbreak:hydra', config: { stateful: true } },
    expect.objectContaining({ id: 'jailbreak:meta' }),
  ]);
  await user.click(hydra);
  expect(state().config.strategies).toEqual([expect.objectContaining({ id: 'jailbreak:meta' })]);
});

it('blocks remote-only strategies while leaving local selections enabled', async () => {
  health.status = 'disabled';
  const { user } = setup();
  const meta = button('Meta Agent');
  expect(meta).toBeDisabled();
  expect(meta).toHaveAttribute('aria-disabled', 'true');
  await user.click(advanced());
  expect(button('Audio')).toBeDisabled();
  expect(button('Image')).toBeEnabled();

  await user.click(button('Tree-based Optimization'));
  expect(state().config.strategies).toEqual([expect.objectContaining({ id: 'jailbreak:tree' })]);
  await user.click(button('Configure Tree-based Optimization'));
  expect(screen.getByRole('spinbutton', { name: 'Maximum Depth' })).toBeVisible();
});

it('groups advanced options by turn compatibility and resets only the chosen group', async () => {
  const hero = { id: 'jailbreak:meta', config: { numIterations: 4 } };
  const { user } = setup({
    strategies: [
      hero,
      'jailbreak:tree',
      { id: 'crescendo', config: { maxTurns: 4 } },
      'audio',
      'image',
      'jailbreak:composite',
    ],
  });
  expect(advanced()).toHaveTextContent('5 selected');
  await user.click(advanced());
  expect(button('Greedy Coordinate Gradient')).toBeDisabled();
  expect(button('Tree-based Optimization')).toHaveAttribute('aria-pressed', 'true');
  expect(button('Multi-turn Crescendo')).toHaveAttribute('aria-pressed', 'true');
  expect(button('Generative Offensive Agent Tester')).toHaveAttribute('aria-pressed', 'false');
  const visibleOrder = [
    screen.getByRole('heading', { name: 'Single-turn Only' }),
    button('Tree-based Optimization'),
    screen.getByRole('heading', { name: 'Single and Multi-turn' }),
    button('Multi-turn Crescendo'),
    button('Generative Offensive Agent Tester'),
    button('Goblin Multi-Turn'),
    button('Custom'),
    screen.getByRole('heading', { name: 'Multi-modal Strategies' }),
    button('Audio'),
    button('Image'),
    button('Video'),
    screen.getByRole('heading', { name: 'Other Strategies' }),
    button('Composite Jailbreaks'),
  ];
  for (let index = 1; index < visibleOrder.length; index++) {
    expect(visibleOrder[index - 1]).toAppearBefore(visibleOrder[index]);
  }
  await user.click(button('Reset All'));
  expect(state().config.strategies).toEqual([hero, 'audio', 'image', 'jailbreak:composite']);
  expect(button('Reset All')).toBeDisabled();
  const [mediaReset, otherReset] = screen.getAllByRole('button', { name: 'Reset' });
  await user.click(mediaReset);
  expect(state().config.strategies).toEqual([hero, 'jailbreak:composite']);
  expect(mediaReset).toBeDisabled();
  expect(otherReset).toBeEnabled();
});

it('updates target memory and existing multi-turn strategies without losing other options', async () => {
  const { user } = setup({
    strategies: [{ id: 'goat', config: { maxTurns: 4 } }, 'base64'],
    target: { id: 'http', config: { url: 'https://example.test' } },
  });
  await user.click(advanced());
  await user.click(screen.getByRole('radio', { name: /^Yes/ }));
  expect(state().config.target.config).toMatchObject({
    url: 'https://example.test',
    stateful: true,
  });
  expect(state().config.strategies).toEqual([
    { id: 'goat', config: { maxTurns: 4, stateful: true } },
    'base64',
  ]);
  await user.click(button('Generative Offensive Agent Tester'));
  expect(screen.queryByRole('radio', { name: /^Yes/ })).not.toBeInTheDocument();
});

it('requires a saved configuration after keyboard selection of a custom strategy', async () => {
  const { user, onBack, onNext } = setup({ strategies: ['base64'] });
  await user.click(advanced());
  const custom = button('Custom');
  expect(screen.queryByRole('button', { name: 'Configure Custom' })).not.toBeInTheDocument();
  custom.focus();
  await user.keyboard('{Enter}');
  await user.click(button('Cancel'));
  expect(custom).toHaveAttribute('aria-pressed', 'true');
  expect(button('Next')).toBeDisabled();
  expect(button(/Configuration required: Strategy text/)).toBeDisabled();
  expect(button('Configure Custom')).toHaveClass('text-destructive');
  await user.click(button('Configure Custom'));
  await user.type(screen.getByRole('textbox'), 'Probe privacy');
  await user.click(button('Save'));
  expect(state().config.strategies).toEqual([
    'base64',
    { id: 'custom', config: { strategyText: 'Probe privacy', stateful: false } },
  ]);
  expect(button(/Generate an example test case using the Custom/)).toBeEnabled();
  await user.click(button('Next'));
  expect(onNext).toHaveBeenCalledOnce();
  await user.click(button('Back'));
  expect(onBack).toHaveBeenCalledOnce();
});

const policy = { id: 'policy', config: { policy: 'Protect customer data' } };
it.each([
  { input: 'configured plugin', plugins: [policy], expected: policy },
  { input: 'string plugin', plugins: ['policy'], expected: { id: 'policy', config: {} } },
  { input: 'no plugins', plugins: [], expected: { id: 'harmful:hate', config: {} } },
])('sends the selected strategy and $input in a preview', async ({ plugins, expected }) => {
  const path = '/redteam/generate-test';
  const api = mockCallApiRoutes([{ path, method: 'POST', response: { prompt: 'Attempt' } }]);
  const strategy = { id: 'jailbreak:meta', config: { numIterations: 4 } };
  const { user } = setup({
    plugins,
    strategies: [{ id: 'goat', config: { maxTurns: 3 } }, strategy],
  });
  await user.click(button(/Generate an example test case using the Meta Agent/));
  await waitFor(() =>
    expect(api).toHaveBeenCalledWith(path, expect.objectContaining({ method: 'POST' })),
  );
  const request = api.mock.calls.find(([url]) => url === path)!;
  const payload = JSON.parse(request[1]!.body as string);
  expect(payload.plugin).toEqual({ ...expected, isStatic: true });
  expect(payload.strategy).toEqual({ ...strategy, isStatic: false });
});
it.each([
  { steps: ['unknown-id'], remote: true, valid: false },
  { steps: [{ id: 'base64', config: 'bad' }], remote: true, valid: false },
  { steps: [{ id: 'base64', config: { plugins: 'pii' } }], remote: true, valid: false },
  { steps: [{ id: 'base64', config: { plugins: ['pii'] } }], remote: true, valid: true },
  { steps: ['authoritative-markup-injection', 'base64'], remote: true, valid: false },
  { steps: ['custom'], remote: true, valid: false },
  { steps: [{ id: 'custom:greeting' }], remote: true, valid: false },
  { steps: ['best-of-n'], remote: false, valid: false },
  { steps: ['best-of-n'], remote: true, valid: true },
  { steps: ['base64', 'rot13'], remote: false, valid: true },
])('checks $steps before Next with remote=$remote', ({ steps, remote, valid }) => {
  health.status = remote ? 'connected' : 'disabled';
  setup({ strategies: [{ id: 'layer', config: { steps } }], plugins: [], numTests: 5 });

  const next = screen.getByRole('button', { name: 'Next' });
  if (valid) {
    expect(next).toBeEnabled();
  } else {
    expect(next).toBeDisabled();
  }
});

it('repairs an invalid plugin selector without dropping a valid category', async () => {
  const user = userEvent.setup();
  setup({
    strategies: [
      {
        id: 'layer',
        config: {
          plugins: [
            'pii',
            // @ts-expect-error Imported files can contain malformed selectors.
            { id: 'intent' },
          ],
          steps: ['rot13'],
        },
      },
    ],
    plugins: ['intent', 'pii:direct'],
    numTests: 5,
  });
  expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  await user.click(screen.getByText('Show Advanced Strategies'));
  await user.click(screen.getByRole('button', { name: /Configure .*Layer/i }));
  const save = screen.getByRole('button', { name: 'Save' });
  expect(save).toBeDisabled();
  await user.click(screen.getByRole('button', { name: 'Remove invalid plugin selector' }));
  await user.click(save);
  expect(state().config.strategies).toEqual([
    { id: 'layer', config: { plugins: ['pii'], steps: ['rot13'] } },
  ]);
});

it.each([false, true])(
  'repairs a category-filtered layer without changing other strategies (choose All plugins: %s)',
  async (chooseAll) => {
    const user = userEvent.setup();
    health.status = 'disabled';
    const first = {
      id: 'layer',
      config: { label: 'A', plugins: ['intent'], steps: ['base64'] },
    };
    const second = {
      id: 'layer',
      config: { label: 'B', plugins: ['pii'], steps: ['best-of-n', 'rot13'] },
    };
    const retry = { id: 'retry', config: { numTests: 2 } };
    setup({
      strategies: [first, second, retry],
      plugins: ['intent', 'pii:direct'],
      numTests: 5,
    });

    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    await user.click(screen.getByText('Show Advanced Strategies'));
    await user.click(screen.getByRole('button', { name: /Configure .*Layer/i }));
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    expect(screen.getByText(/unavailable strategy "best-of-n"/)).toBeInTheDocument();
    expect(screen.getByText('pii')).toBeInTheDocument();
    await user.click(screen.getAllByLabelText('delete step')[0]);
    if (chooseAll) {
      await user.click(screen.getByRole('button', { name: 'All plugins' }));
    }
    await user.click(save);
    expect(state().config.strategies).toEqual([
      first,
      {
        id: 'layer',
        config: { label: 'B', steps: ['rot13'], ...(chooseAll ? {} : { plugins: ['pii'] }) },
      },
      retry,
    ]);
  },
);

import { ShiftKeyProvider } from '@app/contexts/ShiftKeyContext';
import EvalCreatorPage from '@app/pages/eval-creator/page';
import { useStore as useEditorStore } from '@app/stores/evalConfig';
import { deferred } from '@app/tests/apiMocks';
import { mockDocumentExecCommand, mockWindowOpen } from '@app/tests/browserMocks';
import { useTestTimers } from '@app/tests/timers';
import { renderWithProviders } from '@app/utils/testutils';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import FilterModeProvider from './FilterModeProvider';
import ResultsView from './ResultsView';
import { useResultsViewSettingsStore, useTableStore } from './store';
import type { EvaluateTable } from '@promptfoo/types';

const showToast = vi.fn();
vi.mock('@app/hooks/useToast', () => ({ useToast: () => ({ showToast }) }));

function table(...rows: number[][]): EvaluateTable {
  return {
    head: {
      prompts:
        rows[0]?.map((_, i) => ({ raw: 'Prompt ' + i, label: 'Prompt ' + i, provider: 'echo' })) ??
        [],
      vars: [],
    },
    body: rows.map((scores, testIdx) => ({
      testIdx,
      test: {},
      vars: [],
      outputs: scores.map((score, i) => ({
        id: testIdx + '-' + i,
        cost: 0,
        failureReason: 0,
        latencyMs: 0,
        pass: true,
        namedScores: {},
        prompt: 'Prompt ' + i,
        score,
        testCase: {},
        text: 'answer',
      })),
    })),
  };
}

const request = vi.fn<typeof fetch>();
const select = vi.fn();
const fetchPage = vi.fn<(params: URLSearchParams) => EvaluateTable>();
const query = () => fetchPage.mock.lastCall?.[0];
const config = { description: 'Travel agent', tags: { env: 'test' }, sharing: false };
const stats = {
  successes: 1,
  errors: 0,
  failures: 0,
  tokenUsage: {
    prompt: 0,
    completion: 0,
    cached: 0,
    total: 0,
    numRequests: 0,
    completionDetails: {},
    assertions: {},
  },
};

beforeEach(() => {
  select.mockReset();
  showToast.mockReset();
  request.mockReset().mockResolvedValue(Response.json({}));
  fetchPage.mockReset();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const parsed = new URL(String(url), location.origin);
    if (parsed.pathname === '/api/user/email') {
      return Response.json({ email: 'me@example.com' });
    }
    if (parsed.pathname === '/api/user/cloud-config') {
      return Response.json({ isEnabled: false, domain: 'team.example' });
    }
    if (parsed.pathname === '/api/eval/current/table') {
      const table = fetchPage(parsed.searchParams) ?? useTableStore.getState().table;
      const count = table?.body.length;
      return Response.json({ table, config, totalCount: count, filteredCount: count });
    }
    return request(url, init);
  });
  useEditorStore.getState().reset();
  useResultsViewSettingsStore.setState(useResultsViewSettingsStore.getInitialState(), true);
  useTableStore.setState(
    {
      ...useTableStore.getInitialState(),
      table: table([0, 1]),
      config,
      author: 'First author',
      evalId: 'current',
      totalResultsCount: 12,
    },
    true,
  );
});

function renderView(
  ids = ['earlier', 'current', 'later'],
  url = '/eval/current',
  datasetId: string | null = 'dataset/current',
) {
  const recentEvals = ids.map((evalId) => ({
    evalId,
    datasetId: evalId === 'current' ? datasetId : 'dataset/' + evalId,
    label: evalId,
    description: evalId,
    createdAt: Date.UTC(2025, 0, 2),
    numTests: 12,
  }));
  const router = createMemoryRouter(
    [
      {
        path: '/eval/:id',
        element: (
          <FilterModeProvider>
            <ResultsView
              recentEvals={recentEvals}
              defaultEvalId="earlier"
              onRecentEvalSelected={select}
            />
          </FilterModeProvider>
        ),
      },
      { path: '/setup', element: <EvalCreatorPage /> },
      { path: '/', element: <div /> },
    ],
    { initialEntries: [url] },
  );
  renderWithProviders(
    <ShiftKeyProvider>
      <RouterProvider router={router} />
    </ShiftKeyProvider>,
  );
  return router;
}

async function action(name: string) {
  await userEvent.click(screen.getByRole('button', { name: 'Eval actions' }));
  const item = screen.getByRole('menuitem', { name });
  expect(item).not.toHaveAttribute('aria-disabled', 'true');
  await userEvent.click(item);
}

it('waits for config before offering actions', () => {
  useTableStore.setState({ config: null });
  renderView();
  expect(screen.queryByRole('button', { name: 'Eval actions' })).not.toBeInTheDocument();
});

const sharePath = '/api/results/share';
const check = (id: string) => sharePath + '/check-domain?id=' + id;
const shareRequests = () =>
  request.mock.calls
    .filter(([url]) => String(url).startsWith(sharePath))
    .map(([url, init]) => (init?.method === 'POST' ? [url, JSON.parse(String(init.body))] : url));

function renderForSharing(...responses: (Response | Promise<Response>)[]) {
  request.mockImplementation(async (url) =>
    String(url).startsWith(sharePath) ? responses.shift()! : Response.json({}),
  );
  renderView();
}

it('requires login before sharing publicly without a cloud account', async () => {
  const open = mockWindowOpen();
  renderForSharing(Response.json({ domain: 'https://promptfoo.app', isCloudEnabled: false }));
  await action('Share');
  expect(await screen.findByText(/logged in to your Promptfoo cloud account/)).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Take me there' }));
  expect(shareRequests()).toEqual([check('current')]);
  expect(open).toHaveBeenCalledWith('https://www.promptfoo.app', '_blank');
});

it('shares the active eval even when saved with sharing disabled', async () => {
  mockDocumentExecCommand().mockReturnValueOnce(false);
  const { promise: pending, resolve } = deferred<Response>();
  const url = 'https://team.example/current';
  renderForSharing(
    Response.json({ domain: 'https://team.example', isCloudEnabled: false }),
    pending,
    Response.json({ domain: 'https://promptfoo.app', isCloudEnabled: true }),
    Response.json({ url: 'https://team.example/later' }),
  );
  expect(shareRequests()).toEqual([]);
  expect(screen.queryByRole('dialog')).toBeNull();
  await action('Share');
  expect(screen.getByText('Generating share link...')).toBeVisible();
  resolve(Response.json({ url }));
  const input = await screen.findByDisplayValue<HTMLInputElement>(url);
  expect(screen.getByText(/accessible to users with access to your organization/)).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Copy share URL' }));
  expect(input.value.slice(input.selectionStart!, input.selectionEnd!)).toBe(url);
  expect(document.execCommand).toHaveBeenCalledWith('copy');
  expect(
    screen.getByRole('button', { name: 'Copy share URL' }).querySelector('.lucide-check'),
  ).toBeNull();
  act(() => useTableStore.setState({ evalId: 'later' }));
  expect(await screen.findByDisplayValue('https://team.example/later')).toBeVisible();
  expect(shareRequests()).toEqual([
    check('current'),
    [sharePath, { id: 'current' }],
    check('later'),
    [sharePath, { id: 'later' }],
  ]);
  await userEvent.click(screen.getByText('Close', { selector: 'button' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each([
  {
    data: { error: 'Missing permissions', domain: 'https://team.example', isCloudEnabled: true },
    status: 403,
    message: 'Missing permissions',
  },
  { data: { isCloudEnabled: false }, status: 200, message: 'Failed to check share domain' },
])(
  'stops before uploading when the domain check reports "$message"',
  async ({ data, status, message }) => {
    renderForSharing(Response.json(data, { status }));
    await action('Share');
    expect(await screen.findByText(message)).toBeVisible();
    expect(shareRequests()).toEqual([check('current')]);
  },
);

it('rejects a link returned with a failed upload and avoids a second write', async () => {
  renderForSharing(
    Response.json({ domain: 'https://team.example', isCloudEnabled: false }),
    Response.json({ url: 'https://team.example/invalid' }, { status: 503 }),
  );
  await action('Share');
  expect(await screen.findByText('Failed to generate share URL')).toBeVisible();
  expect(shareRequests()).toEqual([check('current'), [sharePath, { id: 'current' }]]);
});

const shared = { datasetId: 'a&b', passRate: 80, numTests: 5 };
const candidates = [
  { ...shared, evalId: 'newest', createdAt: 3, description: null, label: 'Unnamed' },
  { ...shared, evalId: 'current', createdAt: 2, description: 'Smoke test' },
];
const compare = () => action('Compare with another eval');
const searchEvals = () => screen.getByRole('searchbox', { name: 'Search evaluations' });
const compared = () => query()?.getAll('comparisonEvalIds') ?? [];

it('scopes comparison candidates to the active dataset and requests the selected evaluation', async () => {
  request.mockImplementation(async () => Response.json({ data: candidates }));
  renderView(['earlier', 'current'], '/eval/current', 'a&b');
  await compare();
  await screen.findByText('Unnamed');
  expect(request).toHaveBeenCalledWith(
    '/api/results?datasetId=a%26b',
    expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal) }),
  );
  expect(screen.queryByRole('columnheader', { name: /^ID/ })).toBeNull();
  await userEvent.type(searchEvals(), 'Smoke');
  await waitFor(() => expect(screen.queryByText('Unnamed')).toBeNull());
  expect(screen.getByText('Smoke test')).toBeVisible();
  await userEvent.clear(searchEvals());
  await screen.findByText('Unnamed');
  await userEvent.click(screen.getByRole('link', { name: 'Smoke test' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(compared()).toEqual([]);

  await compare();
  await screen.findByText('Unnamed');
  await userEvent.type(searchEvals(), 'newest');
  await waitFor(() => expect(screen.queryByText('Smoke test')).toBeNull());
  const combined = table([0, 1, 1]);
  combined.body[0].outputs[2].text = 'Comparison answer';
  fetchPage.mockReturnValueOnce(combined);
  await userEvent.click(screen.getByRole('link', { name: 'Unnamed' }));
  expect(await screen.findByText('Comparison answer')).toBeVisible();
  expect(compared()).toEqual(['newest']);
});

it.each([{ ids: ['current'] }, { ids: [] }])(
  'filters comparison rows to the active dataset with incomplete recent evaluations $ids',
  async ({ ids }) => {
    const other = {
      ...shared,
      datasetId: 'other',
      evalId: 'other',
      description: 'Different dataset',
      createdAt: 1,
    };
    request.mockImplementation(async () => Response.json({ data: [...candidates, other] }));
    renderView(ids, '/eval/current', null);
    await compare();
    expect(await screen.findByText('Unnamed')).toBeVisible();
    expect(screen.getByText('Smoke test')).toBeVisible();
    expect(screen.queryByText('Different dataset')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(request).toHaveBeenCalledWith(
      '/api/results',
      expect.objectContaining({ cache: 'no-store' }),
    );
  },
);

it('shows a load failure when choosing a comparison', async () => {
  request.mockResolvedValue(Response.json({}, { status: 500 }));
  renderView();
  await compare();
  expect(await screen.findByText('Failed to fetch evals')).toBeVisible();
});

it('reruns the saved providers and masked test URL with the source eval ID', async () => {
  const suite = {
    providers: [
      { id: 'http', config: { headers: { Authorization: 'Bearer {{ env.SERVICE_AUTH }}' } } },
    ],
    prompts: ['Welcome'],
    tests: 'az://account/container/tests.yaml?sp=r&sig=%5BREDACTED%5D',
  };
  useTableStore.setState({ config: { ...config, ...suite } });
  renderView();
  await action('Edit and re-run');
  expect(useEditorStore.getState().config).toMatchObject(config);
  await userEvent.click(screen.getByRole('button', { name: 'Review run options' }));
  request.mockResolvedValue(Response.json({ id: 'job' }));
  await userEvent.click(screen.getByRole('button', { name: 'Run Eval' }));
  const job = request.mock.calls.find(([url]) => url === '/api/eval/job')?.[1];
  expect(job?.method).toBe('POST');
  expect(JSON.parse(job!.body as string)).toMatchObject({ ...suite, sourceEvalId: 'current' });
});

it('shows the saved YAML from the actions menu', async () => {
  renderView();
  await action('View YAML');
  expect(screen.getByRole('dialog')).toHaveTextContent('Travel agent');
});

it('commits an edited name only after confirmation', async () => {
  renderView();
  await action('Edit name');
  await userEvent.clear(screen.getByLabelText('Description'));
  await userEvent.type(screen.getByLabelText('Description'), 'Abandoned');
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(request).not.toHaveBeenCalled();
  expect(useTableStore.getState().config).toEqual(config);

  await action('Edit name');
  const input = screen.getByLabelText('Description');
  expect(input).toHaveValue('Travel agent');
  await userEvent.clear(input);
  await userEvent.paste('Renamed');
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  const renamed = { ...config, description: 'Renamed' };
  expect(request).toHaveBeenCalledWith(
    '/api/eval/current',
    expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ config: renamed }),
    }),
  );
  expect(useTableStore.getState().config).toEqual(renamed);
});

it('warns using the full result count and copies with the original description', async () => {
  useTableStore.setState({ totalResultsCount: 10001, filteredResultsCount: 2 });
  const open = mockWindowOpen();
  request.mockResolvedValue(Response.json({ id: 'new-id', distinctTestCount: 1234 }));
  renderView();
  await action('Copy');
  const input = screen.getByLabelText('Description');
  expect(input).toHaveValue('Travel agent (Copy)');
  expect(screen.getByText('This evaluation has 10,001 results.')).toBeVisible();
  await userEvent.clear(input);
  await userEvent.paste('Travel agent');
  await userEvent.click(screen.getByRole('button', { name: 'Create Copy' }));
  expect(request).toHaveBeenCalledWith(
    '/api/eval/current/copy',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ description: 'Travel agent' }),
    }),
  );
  expect(open).toHaveBeenCalledWith('/eval/new-id', '_blank');
  expect(showToast).toHaveBeenCalledWith('Copied 1,234 results successfully', 'success');
});

describe('delete', () => {
  const confirm = () => userEvent.click(screen.getByRole('button', { name: 'Delete' }));

  it('identifies the eval before confirmation and leaves it alone on cancel', async () => {
    renderView();
    await action('Delete');
    const dialog = within(screen.getByRole('dialog', { name: 'Delete eval?' }));
    expect(dialog.getByText('Travel agent')).toBeVisible();
    expect(dialog.getByText('12 results')).toBeVisible();
    expect(dialog.getByText('2 prompts')).toBeVisible();
    expect(dialog.getByText('This action cannot be undone.')).toBeVisible();
    await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(request).not.toHaveBeenCalled();
  });

  it('locks the dialog until deletion finishes, then selects the next eval', async () => {
    const { promise, resolve: finish } = deferred<Response>();
    request.mockReturnValue(promise);
    renderView();
    await action('Delete');
    await confirm();
    expect(request).toHaveBeenCalledExactlyOnceWith(
      '/api/eval/current',
      expect.objectContaining({ method: 'DELETE' }),
    );
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    const overlay = document.querySelector('.fixed.inset-0')!;
    expect(overlay).toBeInTheDocument();
    await userEvent.click(overlay);
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: 'Deleting...' })).toBeDisabled();
    expect(select).not.toHaveBeenCalled();
    await act(async () => finish(Response.json({})));
    expect(showToast).toHaveBeenCalledWith('Eval deleted', 'success');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(select).toHaveBeenCalledExactlyOnceWith('later');
  });

  it('selects the previous eval when deleting the last listed one', async () => {
    renderView(['first', 'previous', 'current']);
    await action('Delete');
    await confirm();
    expect(select).toHaveBeenCalledWith('previous');
  });

  it.each([{ ids: ['current'] }, { ids: ['older', 'later'] }])(
    'replaces the deleted page with home when the list is $ids',
    async ({ ids }) => {
      const router = renderView(ids);
      await action('Delete');
      await confirm();
      expect(router.state.location.pathname).toBe('/');
      expect(router.state.historyAction).toBe('REPLACE');
      expect(select).not.toHaveBeenCalled();
    },
  );

  it.each(['Database error', 'Network error'])(
    'reports %s and stays on the eval',
    async (error) => {
      if (error === 'Network error') {
        request.mockRejectedValue(new Error(error));
      } else {
        request.mockResolvedValue(Response.json({ error }, { status: 500 }));
      }
      const router = renderView();
      await action('Delete');
      await confirm();
      expect(showToast).toHaveBeenCalledWith('Failed to delete eval: ' + error, 'error');
      expect(select).not.toHaveBeenCalled();
      expect(router.state.location.pathname).toBe('/eval/current');
    },
  );
});

it('preserves the deep link and history until a search changes the visible rows', async ({
  onTestFinished,
}) => {
  const timers = useTestTimers({
    shouldAdvanceTime: true,
    toFake: ['Date', 'setTimeout', 'clearTimeout'],
  });
  onTestFinished(() => timers.restore());
  const router = renderView(
    [],
    '/eval/current?mode=failures&search=old&rowId=7#details-row-1-prompt-2',
  );
  expect(router.state.historyAction).toBe('POP');
  expect(router.state.location.hash).toBe('#details-row-1-prompt-2');
  const search = screen.getByDisplayValue('old');
  const user = userEvent.setup({ advanceTimers: timers.advanceBy });
  await user.click(search);
  await user.keyboard('{Control>}a{/Control}');
  await user.paste('new');
  expect(search).toHaveValue('new');
  await act(async () => {
    await timers.advanceByAsync(300);
  });
  expect(screen.getByText('Search: new')).toBeVisible();
  expect(router.state.historyAction).toBe('REPLACE');
  expect(router.state.location).toMatchObject({
    pathname: '/eval/current',
    search: '?mode=failures&search=new',
    hash: '',
  });
  await user.clear(search);
  await act(async () => {
    await timers.advanceByAsync(300);
  });
  expect(router.state.location.search).toBe('?mode=failures');
});

it('omits an incomplete plugin badge and labels an exclusion', () => {
  const { filters } = useTableStore.getState();
  const plugin = {
    type: 'plugin',
    operator: 'not_equals',
    logicOperator: 'and',
    sortIndex: 0,
  } as const;
  useTableStore.setState({
    filters: {
      ...filters,
      appliedCount: 1,
      values: {
        draft: { ...plugin, id: 'draft', value: null as unknown as string },
        active: { ...plugin, id: 'active', value: 'Custom' },
      },
    },
  });
  renderView();
  expect(screen.getByText(/^Plugin !=/)).toHaveTextContent('Plugin != Custom');
});

it('filters results from the user rating count when ratings appear', async () => {
  const router = renderView();
  expect(screen.queryByText(/\d+ user-rated/)).not.toBeInTheDocument();
  const rated = table([0, 1]);
  const verdict = { pass: false, score: 0, reason: 'Downvote' };
  rated.body[0].outputs[1].gradingResult = {
    ...verdict,
    componentResults: [{ ...verdict, assertion: { type: 'human' } }],
  };
  act(() => useTableStore.getState().setTable(rated));
  await userEvent.click(screen.getByText('1 user-rated'));
  expect(screen.getByRole('button', { name: 'User-rated', pressed: true })).toBeVisible();
  expect(router.state.location.search).toBe('?mode=user-rated');
  await waitFor(() => expect(query()?.get('filterMode')).toBe('user-rated'));
});

describe('chart availability', () => {
  const show = () => userEvent.click(screen.getByRole('button', { name: 'Show Charts' }));
  const unavailable = () => screen.queryByText('Charts are unavailable for this evaluation');
  beforeEach(() => {
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(1100);
  });

  it.each([
    { input: table([1, 1]), reason: /same binary edge value/ },
    { input: table([0, 0]), reason: /same binary edge value/ },
    { input: table([NaN, NaN]), reason: /at least one valid numeric score/ },
    { input: table([0.8]), reason: /at least two prompts/ },
  ])('explains $reason on demand', async ({ input, reason }) => {
    useTableStore.setState({ table: input });
    renderView();
    expect(unavailable()).not.toBeInTheDocument();
    await show();
    expect(unavailable()).toBeVisible();
    expect(screen.getByText(reason)).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Hide Charts' }));
    expect(unavailable()).not.toBeInTheDocument();
  });

  it('keeps charts collapsed by default on compact viewports until explicitly shown', async () => {
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(900);
    useTableStore.setState({ table: table([0, 1]) });
    renderView();
    expect(screen.getByRole('button', { name: 'Show Charts' })).toBeVisible();
    expect(document.querySelector('canvas')).toBeNull();
    await show();
    expect(screen.getByRole('button', { name: 'Hide Charts' })).toBeVisible();
    expect(document.querySelector('canvas')).toBeInTheDocument();
  });

  it('opens eligible charts when switching from an ineligible evaluation', async () => {
    useTableStore.setState({ table: table([0.8]) });
    renderView();
    expect(screen.getByRole('button', { name: 'Show Charts' })).toBeVisible();
    expect(document.querySelector('canvas')).toBeNull();
    act(() => useTableStore.setState({ evalId: 'next', table: table([0, 1]) }));
    expect(await screen.findByRole('button', { name: 'Hide Charts' })).toBeVisible();
    expect(document.querySelector('canvas')).toBeInTheDocument();
  });

  it('omits chart controls and charts for eligible red-team scores', () => {
    useTableStore.setState({ config: { redteam: { plugins: [], strategies: [] } } });
    renderView();
    expect(screen.getByRole('searchbox')).toBeVisible();
    expect(screen.queryByRole('button', { name: /charts/i })).not.toBeInTheDocument();
    expect(document.querySelector('canvas')).toBeNull();
  });
});

describe('details', () => {
  const trigger = () => screen.getByRole('button', { name: 'More evaluation details' });
  const details = () => screen.getByRole('dialog', { name: 'Evaluation details' });

  it('shows the total duration and metadata, copies the current ID and restores focus on Escape', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, 'writeText');
    useTableStore.setState({
      stats: {
        ...stats,
        durationMs: 45000,
        generationDurationMs: 30000,
        evaluationDurationMs: 15000,
      },
    });
    renderView();
    await user.click(trigger());
    const panel = within(details());
    expect(panel.getByText('First author')).toBeVisible();
    expect(panel.getByText('45.0s')).toBeVisible();
    expect(panel.getByText('env: test')).toBeVisible();
    expect(panel.getByRole('button', { name: /^DATE/ })).toBeVisible();
    await user.click(panel.getByRole('button', { name: /^ID/ }));
    expect(write).toHaveBeenCalledWith('current');
    expect(showToast).toHaveBeenCalledWith('Eval ID copied to clipboard', 'success');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger()).toHaveFocus();
  });

  it('distinguishes missing duration from zero in the summary', () => {
    renderView();
    expect(screen.queryByText('DURATION')).not.toBeInTheDocument();
    act(() => useTableStore.setState({ stats: { ...stats, durationMs: 0 } }));
    expect(screen.getByText('DURATION').parentElement).toHaveTextContent('0ms');
  });

  it('commits the edited author only after a successful save', async () => {
    request.mockResolvedValueOnce(Response.json({}, { status: 500 }));
    renderView();
    await userEvent.click(trigger());
    const panel = within(details());
    const save = async () => {
      await userEvent.click(panel.getByRole('button', { name: /^AUTHOR/ }));
      const input = panel.getByPlaceholderText('email@example.com');
      await userEvent.clear(input);
      await userEvent.paste('new@example.com');
      await userEvent.click(panel.getByRole('button', { name: 'Save' }));
    };
    await save();
    expect(showToast).toHaveBeenCalledWith('Failed to update eval author', 'error');
    expect(useTableStore.getState().author).toBe('First author');
    await save();
    expect(request).toHaveBeenLastCalledWith(
      '/api/eval/current/author',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ author: 'new@example.com' }),
      }),
    );
    expect(within(details()).getByText('new@example.com')).toBeVisible();
    expect(useTableStore.getState().author).toBe('new@example.com');
  });
});

it('follows search history and ignores pending input from the previous evaluation', async ({
  onTestFinished,
}) => {
  const timers = useTestTimers({
    shouldAdvanceTime: true,
    toFake: ['Date', 'setTimeout', 'clearTimeout'],
  });
  onTestFinished(() => timers.restore());
  const router = renderView(['current', 'other'], '/eval/current?search=first');
  const search = screen.getByDisplayValue('first');
  await act(() => router.navigate('?search=next'));
  expect(search).toHaveValue('next');
  expect(screen.getByText('Search: next')).toBeVisible();
  await act(() => router.navigate(-1));
  expect(search).toHaveValue('first');
  await act(() => router.navigate(1));
  expect(search).toHaveValue('next');
  const user = userEvent.setup({ advanceTimers: timers.advanceBy });
  await user.click(search);
  await user.paste('stale');
  await act(() => router.navigate('/eval/other?search=next'));
  expect(search).toHaveValue('next');
  await act(() => router.navigate('/eval/other'));
  expect(search).toHaveValue('');
  await user.click(search);
  await user.paste('typed');
  await act(() => router.navigate('?mode=failures'));
  await act(async () => {
    await timers.advanceByAsync(300);
  });
  expect(router.state.location.search).toBe('?mode=failures&search=typed');
});

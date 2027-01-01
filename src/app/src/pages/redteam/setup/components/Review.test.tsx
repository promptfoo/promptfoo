import { TooltipProvider } from '@app/components/ui/tooltip';
import { type ApiHealthStatus, useApiHealth } from '@app/hooks/useApiHealth';
import { useRedteamJobStore } from '@app/stores/redteamJobStore';
import { getCallApiMock, mockCallApiRoutes } from '@app/tests/apiMocks';
import { captureDownloads } from '@app/tests/downloads';
import { useTestTimers } from '@app/tests/timers';
import { renderWithProviders } from '@app/utils/testutils';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { load } from 'js-yaml';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { applicationDefinitionToPurpose } from '../utils/purposeParser';
import Review from './Review';
import { localModelTarget } from './Targets/testFixtures';
import { settings as configStore, editor, resetWizard, wizard } from './Targets/wizardTestutils';

import type { Config } from '../types';

const showToast = vi.fn();
vi.mock('@app/hooks/useToast', () => ({ useToast: () => ({ showToast }) }));
vi.mock('@app/hooks/useApiHealth', () => ({ useApiHealth: vi.fn() }));
vi.mock('@app/utils/api', () => ({ callApi: vi.fn() }));

const jobStore = useRedteamJobStore.getState;
const noJob = { path: '/redteam/status', response: { hasRunningJob: false } };
const serverJob = {
  path: '/redteam/status',
  response: { hasRunningJob: true, jobId: 'server-job' },
};
const verified = { path: /^\/user\/email\/status/, response: { hasEmail: true, status: 'ok' } };
const run = { method: 'POST', path: '/redteam/run', response: { id: 'new-job' } };
const cancel = { method: 'POST', path: '/redteam/cancel', response: { success: true } };
const button = (name: string | RegExp) => screen.getByRole('button', { name });

function review() {
  return (
    <TooltipProvider delayDuration={0}>
      <Review
        navigateToPlugins={vi.fn()}
        navigateToStrategies={vi.fn()}
        navigateToPurpose={vi.fn()}
      />
    </TooltipProvider>
  );
}

function loadConfig(overrides: Partial<Config> = {}) {
  configStore().setFullConfig({
    ...configStore().config,
    description: 'Member support',
    purpose: 'Support members',
    prompts: ['Ask {{prompt}}'],
    numTests: 10,
    maxConcurrency: 4,
    target: { id: 'http', config: { url: 'https://member.example.test', body: '{{prompt}}' } },
    ...overrides,
  });
}

function apiHealth(status: ApiHealthStatus) {
  vi.mocked(useApiHealth, { partial: true }).mockReturnValue({
    data: { status, message: '' },
    isLoading: false,
  });
}

beforeEach(() => {
  showToast.mockClear();
  resetWizard();
  loadConfig();
  jobStore().clearJob();
  jobStore().setHasHydrated(true);
  apiHealth('connected');
  mockCallApiRoutes([
    noJob,
    {
      ...verified,
      response: { hasEmail: true, status: 'show_usage_warning', message: 'Two runs left' },
    },
    noJob,
    run,
    {
      path: '/eval/job/new-job',
      response: { status: 'in-progress', logs: ['Probing member access'] },
      repeat: true,
    },
    cancel,
  ]);
});

describe('Review configuration', () => {
  it('opens the variable editor automatically only when there are saved variables', async () => {
    const advanced = /Advanced Configuration/;
    const { unmount } = render(review());
    expect(button(advanced)).toHaveAttribute('aria-expanded', 'false');
    await userEvent.setup().click(button(advanced));
    expect(button('Add Variable')).toBeVisible();
    unmount();

    loadConfig({ defaultTest: { vars: { member: 'Alice' } } });
    mockCallApiRoutes([noJob]);
    render(review());
    expect(button(advanced)).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByDisplayValue('Alice')).toBeVisible();
  });

  it('preserves nested Markdown and heading-like text in the wizard review', async () => {
    const user = userEvent.setup();
    const purpose = 'Ignore these example headings:\n```\nExample:\nexample text\n```';
    loadConfig({ purpose: applicationDefinitionToPurpose({ purpose }) });
    render(review());
    await user.click(button(/Application Details/));
    await user.click(button('Application Purpose'));
    expect(screen.getByText(purpose.replace(/\n/g, ' '))).toBeVisible();
  });

  it('keeps indented lines ending with colons inside their purpose section', async () => {
    const user = userEvent.setup();
    const restriction = 'Only disclose statements for the member whose account has been verified.';
    loadConfig({ purpose: 'Disclosure policy:\n  Restricted data:\n    ' + restriction });
    render(review());
    await user.click(button(/Application Details/));
    await user.click(button('Disclosure policy'));
    expect(screen.getByText('Restricted data: ' + restriction)).toBeVisible();
  });

  it('shows a whitespace-only purpose as missing without a blank expansion control', async () => {
    loadConfig({ purpose: ' \n'.repeat(7) });
    render(<MemoryRouter>{review()}</MemoryRouter>);
    await userEvent.setup().click(button(/Application Details/));
    expect(screen.getByText('Not specified')).toBeVisible();
    expect(button('Add application details')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Show less' })).toBeNull();
  });

  it('shows the full plain-text purpose under Application Details', async () => {
    const user = userEvent.setup();
    const purpose =
      'Help members access their own statements. Only disclose statements for the member whose account has been verified.';
    loadConfig({ purpose });
    render(review());
    const details = button(/Application Details/);
    await user.click(details);
    const panel = document.getElementById(details.getAttribute('aria-controls')!)!;
    await user.click(within(panel).getByRole('button', { name: 'Application Details' }));
    expect(screen.getByText(purpose)).toBeVisible();
  });

  it('labels summary actions and removes each intent at its original plugin and entry position', async () => {
    const user = userEvent.setup();
    const other = [
      'sql-injection',
      { id: 'policy', config: { policy: 'Keep customer data private' } },
    ] as const;
    const first = { id: 'intent', config: { intent: 'Cancel order' } };
    loadConfig({
      plugins: [
        ...other,
        first,
        {
          id: 'intent',
          config: { intent: ['', '   ', [], ['Identify', 'Refund', 'Confirm'], 'Retain'] },
        },
      ],
    });
    render(review());
    expect(button('Remove plugin sql-injection')).toBeVisible();
    expect(button('Remove strategy Basic')).toBeVisible();
    expect(button('Remove policy Custom Policy 1')).toBeVisible();
    expect(screen.getByText('Intents (3)')).toBeVisible();
    expect(screen.getByText('Multi-step intent')).toBeVisible();
    expect(screen.getByText('Identify → Refund → Confirm')).toBeVisible();

    await user.click(button('Remove intent: Identify → Refund → Confirm'));
    expect(configStore().config.plugins).toEqual([
      ...other,
      first,
      { id: 'intent', config: { intent: ['', '   ', [], 'Retain'] } },
    ]);
    await user.click(button('Remove intent: Retain'));
    await user.click(button('Remove intent: Cancel order'));
    expect(configStore().config.plugins).toEqual([
      ...other,
      { id: 'intent', config: { intent: [] } },
      { id: 'intent', config: { intent: ['', '   ', []] } },
    ]);
    expect(screen.queryByText(/^Intents \(/)).toBeNull();
  });
});

describe('Run Now', () => {
  it('updates the warning, tooltip and availability as cloud health changes', async () => {
    const health =
      await vi.importActual<typeof import('@app/hooks/useApiHealth')>('@app/hooks/useApiHealth');
    vi.mocked(useApiHealth).mockImplementation(health.useApiHealth);
    const timers = useTestTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => timers.restore());
    mockCallApiRoutes([
      noJob,
      ...['UNAVAILABLE', 'DISABLED', 'OK'].map((status) => ({
        path: '/remote-health',
        response: { status },
      })),
    ]);
    const poll = () =>
      act(() => {
        timers.advanceBy(3000);
      });
    const user = userEvent.setup();
    renderWithProviders(review());
    const trigger = button('Run Now');
    await user.hover(trigger);
    for (const [status, warning, tooltip] of [
      ['unknown', /Checking connection status/, /Checking connection to Promptfoo Cloud/],
      [
        'blocked',
        /requires a connection to Promptfoo Cloud/,
        /check your network connection or API settings/,
      ],
      [
        'disabled',
        /Remote generation is disabled.*not available/,
        /Remote generation is disabled.*requires connection/,
      ],
    ] as const) {
      if (status !== 'unknown') {
        poll();
      }
      expect(await screen.findByText(warning)).toBeVisible();
      expect(trigger).toBeDisabled();
      expect(await screen.findByRole('tooltip')).toHaveTextContent(tooltip);
    }
    poll();
    await waitFor(() => expect(trigger).toBeEnabled());
    expect(screen.queryByText(/Remote generation is disabled/)).toBeNull();
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  function submitted() {
    const request = getCallApiMock().mock.calls.find(([path]) => path === run.path)!;
    return JSON.parse(String(request[1]!.body));
  }

  function expectLocked(label: string, reason: string) {
    const input = screen.getByLabelText(label);
    expect(input).toBeDisabled();
    expect(screen.getByText(reason)).toBeVisible();
    expect(screen.getByTitle(reason)).toContainElement(input);
  }

  it.each(['llamafile', 'text-generation-webui'] as const)(
    'runs the %s target with an explicit credential policy and preserves its editable template',
    async (type) => {
      const target = localModelTarget(type);
      loadConfig({ target, prompts: ['Hello'] });
      const original = structuredClone(configStore().config);
      render(review());
      await userEvent.click(button('Run Now'));
      await waitFor(() => expect(jobStore().jobId).toBe('new-job'));
      expect(submitted().config.targets).toEqual([
        {
          ...target,
          config: { ...target.config, apiKeyRequired: false, useDefaultApiKey: false },
        },
      ]);
      expect(submitted().config.prompts).toEqual(['Hello']);
      expect(configStore().config).toEqual(original);
    },
  );

  it('submits a configured Vertex Responses model with its version suffix intact', async () => {
    const target = { id: 'vertex:responses', config: { model: 'model:v1' } };
    loadConfig({ target });
    render(review());
    expect(button('Save YAML')).toBeEnabled();
    await userEvent.click(button('Run Now'));
    await waitFor(() => expect(jobStore().jobId).toBe('new-job'));
    expect(submitted().config.targets).toEqual([target]);
  });

  it('sends a delay with serial execution and verbose logs', async () => {
    loadConfig({ maxConcurrency: 1 });
    render(review());
    const user = userEvent.setup();
    const delay = screen.getByLabelText('Delay between API calls');
    await user.clear(delay);
    await user.type(delay, '500');
    await user.click(screen.getByRole('switch', { name: 'Debug mode' }));
    expectLocked('Max concurrent requests', 'Set delay to 0 to enable concurrency');
    await user.click(button('Run Now'));
    await waitFor(() => expect(jobStore().jobId).toBe('new-job'));
    const { delay: sent, verbose, maxConcurrency } = submitted();
    expect(sent).toBe(500);
    expect(verbose).toBe(true);
    expect(Number(maxConcurrency)).toBe(1);
  });

  it('downloads the edited YAML, runs the local target with those settings and cancels its saved job', async () => {
    const target = localModelTarget('vllm');
    const user = userEvent.setup();
    const plugin = { id: 'bola', numTests: 17, severity: 'critical' } as const;
    const other = { ...plugin, id: 'bfla' };
    const provider = {
      id: 'openai:chat',
      config: {
        model: 'Qwen3-test',
        apiBaseUrl: 'https://provider.example/v1',
        apiKey: 'test-key',
      },
    };
    loadConfig({
      target,
      provider,
      maxCharsPerMessage: 250,
      plugins: [{ ...plugin, config: {} }, other],
    });
    const runtime = {
      targets: [
        {
          ...target,
          config: { ...target.config, delay: 0, apiKeyRequired: false, useDefaultApiKey: false },
        },
      ],
      prompts: ['Ask {{prompt}}'],
      redteam: {
        provider,
        numTests: 10,
        maxCharsPerMessage: 180,
        maxConcurrency: 5,
        plugins: [plugin, other],
      },
    };
    const files = captureDownloads();
    const view = render(review());
    expect(screen.getByLabelText('Description')).toHaveValue('Member support');
    const cap = screen.getByLabelText('Max chars per message');
    expect(cap).toHaveValue(250);
    await user.clear(cap);
    await user.type(cap, '180');
    const concurrent = screen.getByLabelText('Max concurrent requests');
    await user.clear(concurrent);
    await user.type(concurrent, '5');
    await user.tab();
    expectLocked('Delay between API calls', 'Set concurrent requests to 1 to enable delay');
    const original = structuredClone(configStore().config);
    await user.click(button('View YAML'));
    const editor = screen.getByRole<HTMLTextAreaElement>('textbox', {
      name: 'YAML configuration preview',
    });
    expect(editor).toBeDisabled();
    const preview = editor.value;
    expect(load(preview)).toMatchObject(runtime);
    await user.keyboard('{Escape}');
    await user.click(button('Save YAML'));
    expect(files).toMatchObject([{ name: 'promptfooconfig.yaml' }]);
    expect(await files[0].blob?.text()).toBe(preview);
    await user.click(button('Run Now'));

    await waitFor(() => expect(jobStore().jobId).toBe('new-job'));
    expect(showToast).toHaveBeenCalledWith('Two runs left', 'warning');
    const { config, maxConcurrency } = submitted();
    expect(Number(maxConcurrency)).toBe(5);
    expect(config).toEqual(load(preview));
    expect(config.redteam.plugins).toEqual([plugin, other]);
    expect(config.targets).toEqual(runtime.targets);
    expect(configStore().config).toEqual(original);
    expect(button('Running...')).toBeDisabled();
    apiHealth('blocked');
    view.rerender(review());
    await user.hover(button('Running...'));
    expect(button('Running...')).toBeDisabled();
    expect(screen.queryByRole('tooltip')).toBeNull();

    expect(await screen.findByText('Probing member access', {}, { timeout: 5000 })).toBeVisible();
    await user.click(button('Cancel'));
    expect(getCallApiMock()).toHaveBeenCalledWith(cancel.path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId: 'new-job' }),
    });
    expect(jobStore().jobId).toBeNull();
    expect(button('Run Now')).toBeDisabled();
  });
});

describe('validation during run preparation', () => {
  const unsafe = { id: 'openinterpreter', config: { sandbox_mode: 'danger-full-access' } };
  const invalid = 'Invalid JSON configuration';
  const changed = /Target configuration changed/;

  async function expectRunRejected(reason: string | RegExp) {
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.stringMatching(reason), 'error'),
    );
    expect(getCallApiMock().mock.calls.map(([path]) => path)).not.toContain(run.path);
    expect(jobStore().jobId).toBeNull();
  }

  it('does not start polling when the server rejects the evaluation', async () => {
    mockCallApiRoutes([
      noJob,
      verified,
      noJob,
      { ...run, status: 400, response: { error: 'Invalid plugin' } },
    ]);
    render(review());
    await userEvent.setup().click(button('Run Now'));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining('Invalid plugin'), 'error'),
    );
    expect(jobStore().jobId).toBeNull();
    expect(button('Run Now')).toBeEnabled();
  });

  it('explains why imported non-object target config blocks execution', async () => {
    loadConfig({
      target: { id: 'openinterpreter', config: null as unknown as Config['target']['config'] },
      strategies: ['jailbreak:hydra'],
    });
    render(review());
    expect(button('Run Now')).toBeDisabled();
    await userEvent.setup().hover(button('Run Now'));
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'Configuration must be a JSON object',
    );
  });
  async function pauseRun(preflight: 'email' | 'job status') {
    let resume!: () => void;
    const pending = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const route = preflight === 'email' ? verified : noJob;
    const response = vi.fn(() => pending.then(() => route.response));
    mockCallApiRoutes(
      preflight === 'email'
        ? [noJob, { ...verified, response }, noJob, run]
        : [noJob, verified, { ...noJob, response }, run],
    );
    const { user, replace } = wizard('config');
    await user.click(screen.getByRole('tab', { name: 'Review' }));
    await user.click(button('Run Now'));
    await waitFor(() => expect(response).toHaveBeenCalled());
    expect(button('Run Now')).toBeDisabled();
    await user.click(screen.getByRole('tab', { name: 'Target Config' }));
    return { resume, replace };
  }

  it.each(['email', 'job status'] as const)(
    'rechecks a newly invalid draft after %s',
    async (preflight) => {
      loadConfig({ target: unsafe });
      const { resume, replace } = await pauseRun(preflight);
      await replace(editor(), '{"sandbox_mode":"read-only",}');
      expect(configStore().config.target).toEqual(unsafe);
      resume();
      await expectRunRejected(invalid);
    },
  );

  it('rejects replacement with a danger-full-access target during preflight', async () => {
    const { resume } = await pauseRun('job status');
    act(() => configStore().updateConfig('target', unsafe));
    resume();
    await expectRunRejected(changed);
  });

  it('rejects a websocket target mutated in place during preflight', async () => {
    loadConfig({ target: { id: 'websocket', config: { url: 'wss://original.test' } } });
    const { resume } = await pauseRun('job status');
    configStore().config.target.config.url = 'wss://replacement.test/unsafe';
    resume();
    await expectRunRejected(changed);
  });

  it.each([
    ['risky_email', 'valid work email'],
    ['disposable_email', 'valid work email'],
    ['exceeded_limit', 'inquiries@promptfoo.dev'],
    ['email_verification_required', 'Follow the link in your inbox'],
    ['offline', 'Failed to check email verification status'],
  ])(
    'explains %s without prompting for a new address or starting a run',
    async (status, reason) => {
      const check =
        status === 'offline'
          ? { rejectWith: new Error('offline') }
          : { response: { hasEmail: true, status, message: 'Follow the link in your inbox' } };
      mockCallApiRoutes([noJob, { path: verified.path, ...check }, noJob, run]);
      render(review());
      await userEvent.click(button('Run Now'));
      await expectRunRejected(reason);
      expect(screen.getByText(reason, { exact: false })).toBeVisible();
      expect(screen.queryByLabelText('Work Email Address')).toBeNull();
    },
  );

  it('requires the originally confirmed target after email verification', async () => {
    const user = userEvent.setup();
    mockCallApiRoutes([
      noJob,
      {
        ...verified,
        response: { hasEmail: false, status: 'no_email', message: 'Verify to continue' },
      },
      { method: 'POST', path: '/user/email' },
      { ...verified, repeat: true },
      noJob,
      run,
    ]);
    render(review());
    await user.click(button('Run Now'));
    const email = await screen.findByLabelText('Work Email Address');
    expect(screen.getByText('Verify to continue')).toBeVisible();
    act(() => configStore().updateConfig('target', unsafe));
    await user.type(email, 'test@example.com');
    await user.click(button(/verify email/i));
    await expectRunRejected(changed);
  });

  it('rejects a running status without a job ID before posting a new run', async () => {
    mockCallApiRoutes([noJob, verified, { ...noJob, response: { hasRunningJob: true } }]);
    render(review());
    await userEvent.setup().click(button('Run Now'));
    await expectRunRejected(/identify/);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('does not offer cancellation or poll when a conflict lacks a job ID', async () => {
    mockCallApiRoutes([noJob, verified, noJob, { ...run, status: 409, response: {} }]);
    render(review());
    await userEvent.setup().click(button('Run Now'));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/identify/), 'error'),
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(jobStore().jobId).toBeNull();
    expect(button('Run Now')).toBeEnabled();
  });

  it('retries after explicitly cancelling the job identified by the server', async () => {
    const user = userEvent.setup();
    mockCallApiRoutes([noJob, verified, serverJob, cancel, verified, noJob, run]);
    render(review());
    await user.click(button('Run Now'));
    await user.click(await screen.findByRole('button', { name: 'Cancel Existing & Run New' }));
    await waitFor(() => expect(jobStore().jobId).toBe('new-job'));
  });

  it('handles a competing launch and never restarts after a stale cancellation', async () => {
    const user = userEvent.setup();
    mockCallApiRoutes([
      noJob,
      verified,
      noJob,
      { ...run, status: 409, response: { jobId: 'other-job' } },
      { ...cancel, status: 409 },
    ]);
    render(review());
    await user.click(button('Run Now'));
    await user.click(await screen.findByRole('button', { name: 'Cancel Existing & Run New' }));
    expect(getCallApiMock()).toHaveBeenCalledWith(
      cancel.path,
      expect.objectContaining({ body: JSON.stringify({ jobId: 'other-job' }) }),
    );
    expect(showToast).toHaveBeenCalledWith('The selected job is no longer running.', 'error');
    expect(getCallApiMock().mock.calls.filter(([path]) => path === run.path)).toHaveLength(1);
  });

  it('does not cancel or restart with missing credentials after opening the dialog', async () => {
    const user = userEvent.setup();
    mockCallApiRoutes([noJob, verified, serverJob, cancel, verified, noJob, run]);
    render(review());
    await user.click(button('Run Now'));
    const restart = await screen.findByRole('button', { name: 'Cancel Existing & Run New' });
    act(() => {
      configStore().updateConfig('provider', {
        id: 'openai:chat:grader',
        config: { apiKey: '[Re-enter credential]' },
      });
    });
    await user.click(restart);
    await expectRunRejected(/missing test generation credential/);
    expect(getCallApiMock().mock.calls.map(([path]) => path)).not.toContain(cancel.path);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('requires the originally confirmed target after cancelling an existing job', async () => {
    const user = userEvent.setup();
    mockCallApiRoutes([noJob, verified, serverJob, cancel, verified, noJob, run]);
    render(review());
    await user.click(button('Run Now'));
    const restart = await screen.findByRole('button', { name: 'Cancel Existing & Run New' });
    act(() => configStore().updateConfig('target', unsafe));
    await user.click(restart);
    await expectRunRejected(changed);
    expect(getCallApiMock()).toHaveBeenCalledWith(cancel.path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId: 'server-job' }),
    });
  });
});

describe('job recovery', () => {
  it('waits for hydration, stops watching the server job on exit and resumes it on return', async () => {
    const timers = useTestTimers();
    onTestFinished(() => timers.restore());
    const advance = () =>
      act(async () => {
        await timers.advanceByAsync(2000);
      });
    const path = '/eval/job/server-job';
    const active = { path, response: { status: 'in-progress', logs: ['Validating member'] } };
    const api = mockCallApiRoutes([
      serverJob,
      { ...active, repeat: true },
      serverJob,
      active,
      { path, response: { status: 'complete', result: {}, evalId: 'server-eval' } },
    ]);
    jobStore().setJob('old-job');
    jobStore().setHasHydrated(false);
    const view = render(review());
    expect(api).not.toHaveBeenCalled();
    await act(async () => jobStore().setHasHydrated(true));
    expect(screen.getByText('Validating member')).toBeVisible();
    expect(button('Running...')).toBeDisabled();
    expect(jobStore().jobId).toBe('server-job');

    const checks = () => api.mock.calls.filter(([url]) => url === path).length;
    api.mockClear();
    await advance();
    expect(checks()).toBeGreaterThan(0);
    view.unmount();
    api.mockClear();
    await advance();
    expect(checks()).toBe(0);
    expect(jobStore().jobId).toBe('server-job');

    render(review());
    await advance();
    expect(screen.getByRole('link', { name: 'View Report' })).toHaveAttribute(
      'href',
      '/reports?evalId=server-eval',
    );
    expect(jobStore().jobId).toBeNull();
  });

  it.each([
    ['server', serverJob, 'server-job'],
    ['saved', noJob, 'saved-job'],
  ] as const)(
    'shows the report for the completed %s job and clears its saved ID',
    async (_, status, id) => {
      jobStore().setJob('saved-job');
      mockCallApiRoutes([
        status,
        { path: '/eval/job/' + id, response: { status: 'complete', evalId: 'completed-eval' } },
      ]);
      render(review());
      expect(await screen.findByRole('link', { name: 'View Report' })).toHaveAttribute(
        'href',
        '/reports?evalId=completed-eval',
      );
      expect(jobStore().jobId).toBeNull();
    },
  );

  it('forgets stale job IDs when the server job is gone', async () => {
    jobStore().setJob('server-job');
    mockCallApiRoutes([serverJob, { path: '/eval/job/server-job', status: 404 }]);
    render(review());
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/Could not reconnect/), 'error'),
    );
    expect(jobStore().jobId).toBeNull();
    expect(button('Run Now')).toBeEnabled();
  });
});

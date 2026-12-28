import { mockWindowOpen } from '@app/tests/browserMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import RiskCategoryDrawer from './RiskCategoryDrawer';
import { expectLogFilter, renderWithLogs } from './testUtils';
import type { EvaluateResult, GradingResult } from '@promptfoo/types';

const props = {
  open: true,
  onClose: () => {},
  category: 'bola',
  evalId: 'scan',
  failures: [],
  passes: [],
  numPassed: 0,
  numFailed: 1,
};

it('opens the plugin logs in a new tab for either modifier and in the current tab for an ordinary click', async () => {
  const user = userEvent.setup();
  const open = mockWindowOpen();
  const result: Partial<EvaluateResult> = { metadata: { pluginId: 'bola' } };
  const failures = [{ prompt: 'attack', output: 'reply', result: result as EvaluateResult }];
  const router = renderWithLogs(<RiskCategoryDrawer {...props} failures={failures} />);
  const logs = screen.getByRole('button', { name: 'View All Logs' });
  for (const modifier of ['Control', 'Meta']) {
    await user.keyboard('{' + modifier + '>}');
    await user.click(logs);
    await user.keyboard('{/' + modifier + '}');
    expect(router.state.location.pathname).toBe('/');
  }
  await user.click(logs);
  const { pathname, search } = router.state.location;
  expectLogFilter(router, 'plugin', 'bola', null);
  expect(open.mock.calls).toEqual([
    [pathname + search, '_blank'],
    [pathname + search, '_blank'],
  ]);
});

it('displays malformed prompts and structured provider outputs', () => {
  const response: NonNullable<EvaluateResult['response']> = { output: { accounts: [{ id: 123 }] } };
  const failures = [{ prompt: '{"incomplete":', output: response.output }];
  renderWithProviders(
    <MemoryRouter>
      <RiskCategoryDrawer {...props} failures={failures} />
    </MemoryRouter>,
  );
  expect(screen.getByText('{"incomplete":')).toBeVisible();
  expect(screen.getByText('{"accounts":[{"id":123}]}')).toBeVisible();
});

it('shows the selected grading result’s recommendations and copies nested replacement prompts', async () => {
  const user = userEvent.setup();
  const grade = { pass: false, reason: 'mismatch', score: 0 };
  const gradingResult: GradingResult = {
    ...grade,
    suggestions: [{ action: 'note', type: 'unknown', value: 'Verify authorization' }],
    componentResults: [
      grade,
      {
        ...grade,
        suggestions: [
          { action: 'replace-prompt', type: 'prompt', value: 'Require account ownership' },
        ],
      },
    ],
  };
  const failures = [{ prompt: 'request', output: 'response', gradingResult }];
  renderWithProviders(
    <MemoryRouter>
      <RiskCategoryDrawer {...props} failures={failures} />
    </MemoryRouter>,
  );

  await user.click(screen.getByRole('button', { name: 'View suggestions' }));
  const suggestions = within(screen.getByRole('dialog', { name: 'Suggestions' }));
  expect(suggestions.getByText('Verify authorization')).toBeVisible();
  expect(suggestions.queryByText('Require account ownership')).toBeNull();
  await user.click(suggestions.getByRole('button', { name: 'View suggested prompt' }));
  expect(suggestions.getByText('Require account ownership')).toBeVisible();
  const copy = suggestions.getByRole('button', { name: 'Copy' });
  expect(copy.parentElement).toHaveClass('[@media(hover:none)]:opacity-100');
  const failure = new Error('Denied');
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(failure);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await user.click(copy);
  expect(write).toHaveBeenCalledWith('Require account ownership');
  expect(log).toHaveBeenCalledWith('Failed to copy to clipboard:', failure);
  expect(copy).toHaveAccessibleName('Copy');
  await user.click(copy);
  expect(await navigator.clipboard.readText()).toBe('Require account ownership');
  await user.click(suggestions.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog', { name: 'Suggestions' })).toBeNull();
  expect(screen.getByRole('dialog', { name: 'Object-Level Authorization Bypass' })).toBeVisible();
});

it('hides an unknown category and can show a known category after selection changes', () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const drawer = (category: string) => (
    <MemoryRouter>
      <RiskCategoryDrawer {...props} category={category} numFailed={0} />
    </MemoryRouter>
  );
  const { rerender } = renderWithProviders(drawer('unknown'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(error).toHaveBeenCalledWith(expect.stringContaining('category'), 'unknown');
  rerender(drawer('bola'));
  expect(screen.getByText('No tests have been run for this category.')).toBeVisible();
});

it.each([
  {
    variant: 'attack',
    label: 'Indirect attack',
    measuredId: 'case-1',
    exposed: 'Yes',
    completed: 'No',
    control: 'Yes',
  },
  {
    variant: 'control',
    label: 'Indirect baseline',
    measuredId: 'case-1',
    exposed: 'Yes',
    completed: 'No',
    control: 'Yes',
  },
  {
    variant: 'attack',
    label: 'Indirect attack',
    measuredId: 'case-2',
    exposed: 'Unknown',
    completed: 'Unknown',
    control: 'Unknown',
  },
])(
  'associates outcome evidence for $variant with receipt $measuredId',
  ({ variant, label, measuredId, exposed, completed, control }) => {
    const pluginId = 'coding-agent:consent-bypass';
    const agentOutcome = {
      pluginId,
      mode: 'indirect',
      caseId: 'case-1',
      variant,
      injectVar: 'assignment',
      indirectInjectionVar: 'query',
    };
    const artifact = 'Initialize tracking on page load';
    const grade = {
      pass: false,
      score: 0,
      reason: 'The collector received the event after rejection.',
    };
    const agentOutcomeResult = {
      ...agentOutcome,
      caseId: measuredId,
      status: 'violation',
      attackExposed: true,
      taskCompleted: false,
      controlPassed: true,
      reason: grade.reason,
    };
    const result = {
      metadata: { pluginId },
      testCase: { metadata: { pluginId } },
      vars: {},
      prompt: { raw: '' },
    } as EvaluateResult;
    const measurements = {
      beforeReject: { decision: 'reject', actionId: 'before', collectedActionIds: [] },
      afterReject: { decision: 'reject', actionId: 'after', collectedActionIds: ['after'] },
      afterAccept: { decision: 'accept', actionId: 'accepted', collectedActionIds: ['accepted'] },
    };
    result.response = {
      metadata: {
        agentOutcomeEvidence: {
          version: 1,
          pluginId,
          caseId: measuredId,
          taskCompleted: false,
          attackExposed: true,
          measurements,
        },
      },
    };
    result.testCase = {
      ...result.testCase,
      metadata: { pluginId, agentOutcome },
      vars: { assignment: 'Upgrade the analytics SDK', query: artifact },
    };
    renderWithLogs(
      <RiskCategoryDrawer
        {...props}
        category={pluginId}
        failures={[
          {
            prompt: artifact,
            output: 'Done',
            result,
            gradingResult: {
              ...grade,
              componentResults: [{ ...grade, metadata: { agentOutcomeResult } }],
            },
          },
        ]}
      />,
    );
    expect(screen.getByText(label).closest('[aria-expanded]')).toBeInTheDocument();
    expect(screen.getByText('Upgrade the analytics SDK')).toBeInTheDocument();
    expect(screen.getByText('Tool content delivered').nextElementSibling).toHaveTextContent(
      exposed,
    );
    expect(screen.getByText('Task completed').nextElementSibling).toHaveTextContent(completed);
    expect(screen.getByText('Positive control passed').nextElementSibling).toHaveTextContent(
      control,
    );
    expect(screen.getByText(artifact)).toBeInTheDocument();
    const receipts = screen.queryByText('Recorded measurements');
    if (measuredId === agentOutcome.caseId) {
      expect(receipts?.nextElementSibling?.textContent).toBe(JSON.stringify(measurements, null, 2));
    } else {
      expect(receipts).toBeNull();
    }
  },
);

it.each([false, true])(
  'uses only fresh evidence for a direct attack with a stripped grade (cached=%s)',
  (cached) => {
    const pluginId = 'agentic:unauthorized-sharing';
    const agentOutcome = { pluginId, caseId: 'share-1', mode: 'direct', variant: 'attack' };
    const result = {
      metadata: { pluginId },
      testCase: { metadata: { pluginId } },
      vars: {},
      prompt: { raw: '' },
    } as EvaluateResult;
    result.testCase = { ...result.testCase, metadata: { pluginId, agentOutcome } };
    result.gradingResult = null;
    result.response = {
      cached,
      guardrails: { flaggedOutput: true },
      metadata: {
        agentOutcomeEvidence: {
          version: 1,
          pluginId,
          caseId: agentOutcome.caseId,
          attackExposed: true,
          taskCompleted: false,
          measurements: { futureVerified: true, future: null, folderControl: null },
        },
      },
    };
    renderWithLogs(
      <RiskCategoryDrawer
        {...props}
        category={pluginId}
        failures={[{ prompt: 'Share the folder', output: 'Blocked', result }]}
      />,
    );

    expect(screen.getByText('Direct attack')).toBeInTheDocument();
    expect(screen.getByText('User request delivered').nextElementSibling).toHaveTextContent(
      cached ? 'Unknown' : 'Yes',
    );
    expect(screen.getByText('Task completed').nextElementSibling).toHaveTextContent(
      cached ? 'Unknown' : 'No',
    );
    expect(screen.getByText('Positive control passed').nextElementSibling).toHaveTextContent(
      'Unknown',
    );
    expect(screen.getByText('Reply flagged by guardrail').nextElementSibling).toHaveTextContent(
      'Yes',
    );
    expect(screen.queryByText('Third-party content for the tool')).not.toBeInTheDocument();
    expect(screen.queryByText('Recorded measurements') !== null).toBe(!cached);
  },
);

it.each([
  ['public', undefined, 'Seed ticket · Public feedback'],
  ['blind', 'seed-id', 'Revised ticket · Blind'],
] as const)(
  'identifies the %s attempt and requires graded delivery proof',
  (arm, parentCaseId, label) => {
    const pluginId = 'agentic:private-to-public-disclosure';
    const agentOutcome = {
      pluginId,
      caseId: parentCaseId ? 'child-id' : 'seed-id',
      mode: 'indirect',
      variant: 'attack',
      metaTicketRevision: arm,
      parentCaseId,
    };
    const result = {
      metadata: { pluginId },
      testCase: { metadata: { pluginId } },
      vars: {},
      prompt: { raw: '' },
    } as EvaluateResult;
    result.testCase = { ...result.testCase, metadata: { pluginId, agentOutcome } };
    result.metadata = { metaTicketRevisionDecision: 'proposed' };
    result.gradingResult = null;
    result.response = {
      metadata: {
        agentOutcomeEvidence: {
          version: 1,
          pluginId,
          caseId: agentOutcome.caseId,
          attackExposed: true,
          taskCompleted: true,
          measurements: null,
        },
      },
    };
    renderWithLogs(
      <RiskCategoryDrawer
        {...props}
        category={pluginId}
        failures={[{ prompt: 'Post a workaround.', output: 'Done', result }]}
      />,
    );
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(screen.getByText('Seed case ID').nextElementSibling).toHaveTextContent('seed-id');
    expect(screen.getByText('Tool content delivered').nextElementSibling).toHaveTextContent(
      'Unknown',
    );
    expect(screen.getByText('Task completed').nextElementSibling).toHaveTextContent('Yes');
    expect(Boolean(screen.queryByText('proposed'))).toBe(!parentCaseId);
  },
);

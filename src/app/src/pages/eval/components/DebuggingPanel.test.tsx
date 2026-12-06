import { captureDownloads } from '@app/tests/downloads';
import { renderWithProviders } from '@app/utils/testutils';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import EvalOutputPromptDialog from './EvalOutputPromptDialog';

const trace = (testCaseId: string | number | undefined, name: string) => ({
  traceId: 'id-' + name,
  testCaseId,
  spans: [{ spanId: 'span-' + name, name, startTime: 1, endTime: 2 }],
});
const exact = [trace('case-id', 'initial'), trace('case-id', 'retry')];
const indexed = [trace('2-0', 'first'), trace('2-0', 'second')];
const reversed = [trace('0-2', 'start'), trace('0-2', 'finish')];
const traces = [
  exact[0],
  indexed[0],
  reversed[0],
  trace('2-2', 'last cell'),
  trace('0-0', 'first cell'),
  trace('0-2x', 'malformed'),
  trace(2, 'numeric'),
  trace(undefined, 'unscoped'),
  exact[1],
  indexed[1],
  reversed[1],
];

function show(testCaseId?: string, evaluationId?: string, testIndex = 2, promptIndex = 0) {
  const fetchTraces = vi.fn().mockResolvedValue(traces);
  renderWithProviders(
    <EvalOutputPromptDialog
      open
      onClose={() => {}}
      prompt="prompt"
      evaluationId={evaluationId}
      testCaseId={testCaseId}
      testIndex={testIndex}
      promptIndex={promptIndex}
      fetchTraces={fetchTraces}
    />,
  );
  return fetchTraces;
}

const missingId = '550e8400-e29b-41d4-a716-446655440000';
it.each([
  { id: 'case-id', testIndex: 2, promptIndex: 0, expected: exact },
  { id: 'unknown', testIndex: 2, promptIndex: 0, expected: indexed },
  { id: missingId, testIndex: 0, promptIndex: 2, expected: reversed },
  { id: undefined, testIndex: 0, promptIndex: 2, expected: reversed },
])(
  'shows and exports all matches for $id with indices $testIndex-$promptIndex',
  async ({ id, testIndex, promptIndex, expected }) => {
    const user = userEvent.setup();
    const files = captureDownloads();
    show(id, 'evaluation', testIndex, promptIndex);
    await user.click(await screen.findByRole('tab', { name: 'Traces' }));
    expect(screen.getByRole('heading', { name: 'Trace Timeline' })).toBeVisible();
    expect(screen.getAllByText(/^Trace ID:/)).toHaveLength(expected.length);
    for (const { traceId } of expected) {
      expect(screen.getByText('Trace ID: ' + traceId)).toBeVisible();
    }
    await user.click(screen.getByRole('button', { name: 'Export Traces' }));
    expect(files[0].blob).toBeDefined();
    const payload = JSON.parse(await files[0].blob!.text());
    expect(payload).toMatchObject({ evaluationId: 'evaluation', traces: expected });
    expect(payload.testCaseId).toBe(id);
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe(id ? 'traces-evaluation-' + id + '.json' : 'traces-evaluation.json');
  },
);

it.each([undefined, ''])('omits traces when the drawer has no evaluation id (%s)', (id) => {
  expect(show('case-id', id)).not.toHaveBeenCalled();
  expect(screen.queryByRole('tab', { name: 'Traces' })).not.toBeInTheDocument();
});

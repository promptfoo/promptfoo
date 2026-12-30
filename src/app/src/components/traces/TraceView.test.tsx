import { renderWithProviders } from '@app/utils/testutils';
import { screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import TraceView, { type Trace } from './TraceView';

function trace(traceId: string, testCaseId?: Trace['testCaseId']) {
  return { traceId, testCaseId, spans: [{ spanId: traceId, name: traceId, startTime: 0 }] };
}

it('distinguishes an empty evaluation from a test case with no matches', () => {
  renderWithProviders(<TraceView evaluationId="eval" testCaseId="case" />);
  expect(screen.getByText('No traces available for this evaluation')).toBeVisible();
});

it('explains missing spans even if another test case has data', () => {
  renderWithProviders(
    <TraceView
      evaluationId="eval"
      testCaseId="case"
      traces={[
        trace('other', 'other'),
        { traceId: 'empty', testCaseId: 'case', spans: [] },
        // @ts-expect-error malformed persisted span data
        { traceId: 'absent', testCaseId: 'case', spans: null },
      ]}
    />,
  );
  expect(screen.getByRole('alert')).toHaveTextContent(
    /traces were created but no spans were received/i,
  );
});

it('shows every timeline without a case filter', () => {
  renderWithProviders(
    <TraceView
      evaluationId="eval"
      traces={[{ traceId: 'empty', spans: [] }, trace('scoped', 'case'), trace('unscoped')]}
    />,
  );
  expect(screen.getByText('No trace data available')).toBeVisible();
  expect(screen.getByText('Trace ID: scoped')).toBeVisible();
  expect(screen.getByText('Trace ID: unscoped')).toBeVisible();
});

it.each([
  [undefined, undefined],
  [-1, 0],
  [0, NaN],
  [NaN, 0],
  [0, -1],
])(
  'keeps missing or invalid indexes (%s, %s) from selecting the first result',
  (testIndex, promptIndex) => {
    renderWithProviders(
      <TraceView
        evaluationId="eval"
        testCaseId="unknown"
        testIndex={testIndex}
        promptIndex={promptIndex}
        traces={[trace('first', '0-0')]}
      />,
    );
    expect(screen.getByText('No traces available for this test case')).toBeVisible();
  },
);

it('prefers matching test and prompt IDs over index fallback', () => {
  renderWithProviders(
    <TraceView
      evaluationId="eval"
      testCaseId="chosen"
      testIndex={2}
      promptIndex={1}
      traces={[
        { ...trace('direct', 'chosen'), metadata: { promptIdx: 1 } },
        { ...trace('sibling', 'chosen'), metadata: { promptIdx: 0 } },
        trace('fallback', '2-1'),
      ]}
    />,
  );
  expect(screen.getByText('Trace ID: direct')).toBeVisible();
  expect(screen.queryByText(/Trace ID: (sibling|fallback)/)).toBeNull();
});

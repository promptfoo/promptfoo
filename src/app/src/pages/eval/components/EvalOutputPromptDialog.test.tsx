import type { ComponentProps } from 'react';

import { deferred } from '@app/tests/apiMocks';
import { mockClipboard } from '@app/tests/browserMocks';
import { createCodexSecurityResult } from '@app/tests/fixtures/codexSecurity';
import { useTestTimers } from '@app/tests/timers';
import { fetchTraces, replayEvaluation } from '@app/utils/evalOperations';
import { renderWithProviders } from '@app/utils/testutils';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import EvalOutputPromptDialog from './EvalOutputPromptDialog';
import { useTableStore } from './store';
import type { GradingResult } from '@promptfoo/types';

afterEach(() => {
  vi.restoreAllMocks();
  useTableStore.setState(useTableStore.getInitialState(), true);
});
function requestsTo(path: string) {
  const requests = vi.fn<typeof fetch>();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) =>
    String(input).startsWith(path) ? requests(input, options) : Response.json({ isEnabled: false }),
  );
  return requests;
}

const prompt = 'Draw a map';
function drawer(props: Partial<ComponentProps<typeof EvalOutputPromptDialog>> = {}) {
  return <EvalOutputPromptDialog open prompt={prompt} onClose={() => {}} {...props} />;
}
const tab = (name: string) => screen.getByRole('tab', { name });
const button = (name: string) => screen.getByRole('button', { name });
const edit = 'Edit & Replay';

it('copies the submitted prompt in read-only mode and enables editing when access changes', async () => {
  const user = userEvent.setup();
  mockClipboard();
  const onClose = vi.fn();
  const { rerender } = renderWithProviders(drawer({ readOnly: true, onClose }));
  expect(screen.getByRole('tab')).toHaveAccessibleName('Prompt');
  expect(screen.queryByRole('heading', { name: 'Original Output' })).toBeNull();
  expect(screen.queryByRole('button', { name: edit })).toBeNull();
  await user.hover(screen.getByText(prompt));
  await userEvent.click(button('Copy'));
  expect(navigator.clipboard.writeText).toHaveBeenCalledWith(prompt);
  await user.hover(button('close'));
  expect(button('Copy').querySelector('.lucide-check')).toBeInTheDocument();
  const props = { onClose, evaluationId: 'run', provider: 'agent' };
  rerender(drawer(props));
  await user.click(button(edit));
  expect(screen.getByRole('textbox')).toHaveValue(prompt);
  expect(button('Replay')).toBeEnabled();
  rerender(drawer({ ...props, readOnly: true }));
  expect(screen.queryByRole('button', { name: 'Replay' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  await user.click(button('close'));
  expect(onClose).toHaveBeenCalledOnce();
});

it.each([
  ['Actual Prompt Sent', { providerPrompt: 'target input' }],
  ['Modified User Input (Red Team)', { metadata: { redteamFinalPrompt: 'target input' } }],
] as const)('shows and copies %s without an answer', async (title, props) => {
  mockClipboard();
  const { rerender, unmount } = renderWithProviders(drawer(props));
  expect(screen.getByRole('heading', { name: title })).toBeVisible();
  expect(screen.queryByRole('heading', { name: 'Original Output' })).not.toBeInTheDocument();
  const copy = button('Copy ' + title.toLowerCase());
  const timers = useTestTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await act(async () => copy.click());
  expect(navigator.clipboard.writeText).toHaveBeenCalledWith('target input');
  expect(copy.querySelector('.lucide-check')).toBeInTheDocument();
  rerender(drawer({ providerPrompt: 'updated input' }));
  expect(button('Copy actual prompt sent').querySelector('.lucide-copy')).toBeInTheDocument();
  unmount();
  // Let the closing sheet restore focus on the next frame.
  await timers.advanceByAsync(16);
  expect(timers.getTimerCount()).toBe(0);
});

it('ignores late writes from another prompt and lets the user retry a rejected copy', async () => {
  const user = userEvent.setup();
  const pending = deferred<void>();
  const writeText = vi.fn().mockReturnValueOnce(pending.promise).mockRejectedValueOnce('denied');
  mockClipboard({ writeText });
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const { rerender } = renderWithProviders(drawer());
  await user.click(button('Copy'));
  rerender(drawer({ prompt: 'Next' }));
  await act(async () => pending.resolve());
  const copy = button('Copy');
  await user.click(copy);
  expect(error).toHaveBeenCalledWith('Failed to copy to clipboard:', 'denied');
  expect(copy.querySelector('.lucide-copy')).toBeInTheDocument();
  await user.click(copy);
  expect(writeText).toHaveBeenLastCalledWith('Next');
  expect(copy.querySelector('.lucide-check')).toBeInTheDocument();
});

it('restarts copy feedback only for the repeated field and ignores late writes after unmount', async () => {
  const user = userEvent.setup();
  const writeText = vi.fn().mockResolvedValue(undefined);
  mockClipboard({ writeText });
  const { rerender, unmount } = renderWithProviders(
    drawer({ metadata: { city: 'Lima', country: 'Peru' } }),
  );
  await user.click(tab('Metadata'));
  const city = button('Copy metadata value for city');
  const country = button('Copy metadata value for country');
  const timers = useTestTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await act(async () => {
    city.click();
    country.click();
  });
  expect(country.querySelector('.lucide-check')).toBeInTheDocument();
  act(() => timers.advanceBy(1000));
  await act(async () => city.click());
  act(() => timers.advanceBy(1000));
  expect(city.querySelector('.lucide-check')).toBeInTheDocument();
  expect(country.querySelector('.lucide-copy')).toBeInTheDocument();
  act(() => timers.advanceBy(1000));
  expect(city.querySelector('.lucide-copy')).toBeInTheDocument();

  await act(async () => city.click());
  rerender(drawer({ metadata: { city: 'Cusco', country: 'Peru' } }));
  expect(city.querySelector('.lucide-copy')).toBeInTheDocument();
  const pending = deferred<void>();
  writeText.mockReturnValueOnce(pending.promise);
  act(() => country.click());
  expect(writeText).toHaveBeenLastCalledWith('Peru');
  unmount();
  pending.resolve();
  await timers.advanceByAsync(16);
  expect(timers.getTimerCount()).toBe(0);
});

it('shows citations as output even without an answer and omits them from metadata', async () => {
  const user = userEvent.setup();
  const citations = [{ source: 'Field notes', content: 'Three inlets' }];
  const { rerender } = renderWithProviders(drawer({ metadata: { citations } }));
  expect(screen.getByRole('tab')).toHaveAccessibleName('Prompt & Output');
  expect(screen.getByText('Field notes')).toBeVisible();
  expect(screen.getByText('Three inlets')).toBeVisible();
  rerender(drawer({ metadata: { citations, author: 'Surveyor' } }));
  await user.click(tab('Metadata'));
  expect(screen.getByText('Surveyor')).toBeVisible();
  expect(screen.queryByText(/citations/i)).toBeNull();
  const output = '<img src=x onerror="alert(1)">';
  rerender(drawer({ output }));
  expect(tab('Prompt & Output')).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByText(output)).toBeVisible();
  expect(screen.queryByRole('heading', { name: /citations/i })).toBeNull();
});

it('shows the metric column when any assertion has a metric and expands its full value', async () => {
  const user = userEvent.setup();
  const plain: GradingResult = {
    pass: true,
    reason: 'Present',
    score: 1,
    assertion: { type: 'contains', value: 'sea' },
  };
  const long = 'coast'.repeat(80);
  const named: GradingResult = {
    ...plain,
    assertion: { type: 'contains', value: long, metric: 'Cartography' },
  };
  const { rerender } = renderWithProviders(drawer({ gradingResults: [plain] }));
  await user.click(tab('Evaluation'));
  expect(screen.getByText('sea')).toBeVisible();
  expect(screen.queryByRole('columnheader', { name: 'Metric' })).toBeNull();
  rerender(drawer({ gradingResults: [plain, named] }));
  expect(screen.getByRole('columnheader', { name: 'Metric' })).toBeVisible();
  const row = within(screen.getByRole('row', { name: /Cartography/ }));
  expect(row.queryByText(long)).toBeNull();
  await user.click(row.getByText(/^coast/));
  expect(row.getByText(long)).toBeVisible();
});

it('keeps a metadata preview expanded across separate clicks and collapses it on a double click', async () => {
  const value = 'legend'.repeat(80);
  renderWithProviders(drawer({ metadata: { description: value } }));
  await userEvent.click(tab('Metadata'));
  const preview = screen.getByRole('cell', { name: /^legend/ });
  expect(preview).not.toHaveTextContent(value);
  const user = userEvent.setup();
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
  await user.click(preview);
  expect(preview).toHaveTextContent(value);
  now.mockReturnValue(1400);
  await user.click(preview);
  expect(preview).toHaveTextContent(value);
  now.mockReturnValue(1500);
  await user.click(preview);
  expect(preview).not.toHaveTextContent(value);
});

it('uses the supplied cloud destination and replaces existing filters with the policy filter', async () => {
  const id = '550e8400-e29b-41d4-a716-446655440000';
  const { addFilter, resetFilters } = useTableStore.getState();
  addFilter({ type: 'plugin', operator: 'equals', value: 'sql-injection' });
  const props = {
    metadata: { policyName: 'Safety', policyId: id },
    onClose: vi.fn(),
    onAddFilter: addFilter,
    onResetFilters: resetFilters,
  };
  const { rerender } = renderWithProviders(drawer(props));
  await userEvent.click(tab('Metadata'));
  expect(screen.getByText('Safety')).toBeVisible();
  expect(screen.queryByRole('link')).toBeNull();
  rerender(drawer({ ...props, cloudConfig: { appUrl: 'https://cloud.example', isEnabled: true } }));
  expect(screen.getByRole('link', { name: 'View policy in Promptfoo Cloud' })).toHaveAttribute(
    'href',
    'https://cloud.example/redteam/plugins/policies/' + id,
  );
  await userEvent.click(button('Filter by policyName'));
  expect(props.onClose).toHaveBeenCalledOnce();
  expect(Object.values(useTableStore.getState().filters.values)).toEqual([
    expect.objectContaining({
      type: 'metadata',
      field: 'policyName',
      operator: 'equals',
      value: 'Safety',
    }),
  ]);
});

it('closes the drawer when a metadata filter is clicked without filter callbacks', async () => {
  const onClose = vi.fn();
  renderWithProviders(drawer({ metadata: { policyName: 'Safety' }, onClose }));
  await userEvent.click(tab('Metadata'));
  await userEvent.click(button('Filter by policyName'));
  expect(onClose).toHaveBeenCalledOnce();
});

it('distinguishes an unavailable replay from a provider error and permits retrying', async () => {
  const user = userEvent.setup();
  const props = { provider: 'echo', evaluationId: 'eval' };
  const { rerender } = renderWithProviders(drawer(props));
  await user.click(button(edit));
  await user.click(button('Replay'));
  expect(screen.getByText('Replay functionality is not available')).toBeVisible();
  rerender(drawer({ ...props, onReplay: replayEvaluation }));
  requestsTo('/api/eval/replay')
    .mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValueOnce(new Response('Permission denied', { status: 403 }))
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ error: 'Limit reached', output: 'partial' }))
    .mockResolvedValueOnce(Response.json({ output: 'New map' }));
  await user.clear(screen.getByRole('textbox'));
  await user.paste('Edited map');
  await user.click(button('Replay'));
  expect(screen.getByText('Offline').closest('[role="alert"]')).toBeVisible();
  await user.click(button('Cancel'));
  expect(screen.getByText(prompt)).toBeVisible();
  await user.click(button(edit));
  expect(screen.getByRole('textbox')).toHaveValue(prompt);
  expect(screen.queryByText('Offline')).toBeNull();
  for (const reason of [
    'Permission denied',
    'Failed to replay evaluation',
    'Provider error: Limit reached',
  ]) {
    await user.click(button('Replay'));
    expect(screen.getByText(reason)).toBeVisible();
  }
  expect(screen.queryByText('partial')).toBeNull();
  await user.click(button('Replay'));
  expect(screen.queryByText('Provider error: Limit reached')).toBeNull();
  expect(screen.getByText('New map')).toBeVisible();
});

it('numbers complete red-team turns and attaches each recording and image to its speaker', async () => {
  renderWithProviders(
    drawer({
      metadata: {
        redteamHistory: [
          { prompt: 'Missing reply' },
          {
            prompt: 'Question',
            output: 'Answer',
            promptAudio: { data: 'YQ==' },
            outputAudio: { data: 'Yg==', format: 'wav' },
            promptImage: { data: 'Yw==' },
            outputImage: { data: 'ZA==', format: 'jpeg' },
          },
          { output: 'Missing prompt' },
          { prompt: 'Follow-up', output: 'Conclusion' },
        ],
      },
    }),
  );
  await userEvent.click(tab('Messages'));
  const messages = screen.getAllByRole('alert');
  expect(messages).toHaveLength(4);
  expect(within(messages[0]).getByText('Question')).toBeVisible();
  expect(within(messages[1]).getByText('Answer')).toBeVisible();
  expect(screen.getByRole('tabpanel')).toHaveTextContent(
    /1\/2\s*Prompt.*?Question\s*Response.*?Answer\s*2\/2\s*Prompt\s*Follow-up\s*Response\s*Conclusion/,
  );
  expect(messages[0].querySelector('audio source')).toHaveAttribute(
    'src',
    'data:audio/mp3;base64,YQ==',
  );
  expect(within(messages[0]).getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,Yw==');
  expect(messages[1].querySelector('audio source')).toHaveAttribute(
    'src',
    'data:audio/wav;base64,Yg==',
  );
  expect(within(messages[1]).getByRole('img')).toHaveAttribute(
    'src',
    'data:image/jpeg;base64,ZA==',
  );
});

it('shows tree history on its own and alongside serialized messages', async () => {
  const tree = { redteamTreeHistory: [{ prompt: 'Branch', output: 'Leaf' }] };
  const { rerender } = renderWithProviders(drawer({ metadata: tree }));
  await userEvent.click(tab('Messages'));
  const texts = () => screen.getAllByRole('alert').map((m) => m.textContent);
  expect(texts()).toEqual(['Branch', 'Leaf']);
  const messages = JSON.stringify([{ role: 'user', content: 'Seed' }]);
  rerender(drawer({ metadata: { messages, ...tree } }));
  expect(texts()).toEqual(['Seed', 'Branch', 'Leaf']);
  rerender(drawer({ metadata: { messages } }));
  expect(texts()).toEqual(['Seed']);
});

const trace = (name: string) => ({
  traceId: name,
  spans: [{ spanId: 'span', name, startTime: 100, endTime: 120 }],
});
it('ignores a late trace from a previous evaluation and aborts pending work when dismissed', async () => {
  const late = deferred<Response>();
  const pending = deferred<Response>();
  const requests = requestsTo('/api/traces/evaluation/')
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(Response.json({ traces: [trace('Current span')] }))
    .mockReturnValueOnce(pending.promise);
  const { rerender, unmount } = renderWithProviders(drawer({ evaluationId: 'first', fetchTraces }));
  const signal = requests.mock.calls[0][1]?.signal;
  expect(signal?.aborted).toBe(false);
  rerender(drawer({ evaluationId: 'second', fetchTraces }));
  expect(signal?.aborted).toBe(true);
  await userEvent.click(await screen.findByRole('tab', { name: 'Traces' }));
  await act(async () => late.resolve(Response.json({ traces: [trace('Obsolete span')] })));
  expect(screen.getByText('Current span')).toBeVisible();
  expect(screen.queryByText('Obsolete span')).toBeNull();
  rerender(drawer({ evaluationId: 'third', fetchTraces }));
  expect(requests.mock.calls.map(([url]) => url)).toEqual([
    '/api/traces/evaluation/first',
    '/api/traces/evaluation/second',
    '/api/traces/evaluation/third',
  ]);
  const current = requests.mock.calls[2][1]?.signal;
  expect(current?.aborted).toBe(false);
  unmount();
  expect(current?.aborted).toBe(true);
  pending.resolve(Response.json({ traces: [] }));
});

it.each([
  ['empty', { traces: [] }, 200],
  ['failed', { traces: [trace('Untrusted span')] }, 503],
  ['missing', {}, 200],
  ['malformed', { traces: 'invalid' }, 200],
  ['unavailable', {}, 200],
] as const)(
  'returns from traces to the prompt when the next lookup is %s',
  async (mode, data, status) => {
    const requests = requestsTo('/api/traces/evaluation/')
      .mockResolvedValueOnce(Response.json({ traces: [trace('Start')] }))
      .mockResolvedValueOnce(Response.json(data, { status }));
    const { rerender } = renderWithProviders(drawer({ evaluationId: 'first', fetchTraces }));
    await userEvent.click(await screen.findByRole('tab', { name: 'Traces' }));
    expect(await screen.findByText('Start')).toBeVisible();
    rerender(
      drawer({
        evaluationId: 'next',
        fetchTraces: mode === 'unavailable' ? undefined : fetchTraces,
      }),
    );
    expect(await screen.findByText(prompt)).toBeVisible();
    expect(screen.queryByRole('tab', { name: 'Traces' })).toBeNull();
    expect(requests).toHaveBeenCalledTimes(mode === 'unavailable' ? 1 : 2);
  },
);

it.each(['sdk', 'saved-report'] as const)(
  'keeps %s security evidence read-only after editing a prompt',
  async (kind) => {
    const user = userEvent.setup();
    const onReplay = vi.fn();
    const { rerender } = renderWithProviders(drawer({ onReplay }));
    await user.click(button(edit));
    expect(button('Replay')).toBeVisible();
    const raw = { reportMarker: 'preserved SDK evidence' };
    const metadata = {
      codexSecurity: createCodexSecurityResult({ source: { kind, mocked: false } }),
    };
    rerender(drawer({ metadata, output: 'Processed', rawOutput: raw, onReplay }));
    expect(screen.getByRole('region', { name: 'Codex Security result' })).toBeVisible();
    expect(screen.getByText('Processed')).toBeVisible();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(edit)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Replay' })).not.toBeInTheDocument();
    expect(onReplay).not.toHaveBeenCalled();
    await user.click(button('Copy sdk report'));
    expect(await navigator.clipboard.readText()).toBe(JSON.stringify(raw));
    rerender(drawer({ metadata, output: JSON.stringify(raw), rawOutput: raw }));
    expect(screen.queryByText('SDK report')).not.toBeInTheDocument();
  },
);

it('shows a failed security operation even when output is missing', () => {
  renderWithProviders(
    drawer({
      metadata: {
        codexSecurity: createCodexSecurityResult({ status: 'failed', error: 'Interrupted' }),
      },
    }),
  );
  expect(screen.getByText('Interrupted')).toBeVisible();
  expect(screen.getByText('Coverage').nextElementSibling).toHaveTextContent('unknown');
  expect(screen.queryByText('Original Output')).not.toBeInTheDocument();
});

it.each([undefined, { version: 1 }])(
  'falls back to raw output for malformed security evidence',
  (codexSecurity) => {
    renderWithProviders(drawer({ metadata: { codexSecurity }, output: 'findings' }));
    expect(screen.queryByRole('region', { name: 'Codex Security result' })).not.toBeInTheDocument();
    expect(screen.getByText('findings')).toBeVisible();
  },
);

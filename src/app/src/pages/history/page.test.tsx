import { captureDownloads } from '@app/tests/downloads';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { parse } from 'csv-parse/browser/esm/sync';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import HistoryPage from './page';

function openHistory(showDatasetColumn = true) {
  render(
    <MemoryRouter>
      <HistoryPage showDatasetColumn={showDatasetColumn} />
    </MemoryRouter>,
  );
}

const record = {
  evalId: 'eval-2',
  datasetId: 'abc123def',
  promptId: 'fed987abc',
  provider: 'agent',
  raw: 'Hi {{name}}',
  metrics: { testPassCount: 7, testFailCount: 2, testErrorCount: 1, score: 0.75 },
};

it('shows the retrieved metrics with links to the full evaluation, dataset and prompt IDs', async () => {
  const data = [
    { ...record, evalId: 'eval-1', metrics: undefined },
    record,
    { ...record, evalId: 'eval-3', metrics: { testPassCount: 0, testFailCount: 0, score: -2.5 } },
  ];
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data }));
  const meta = document.createElement('meta');
  meta.name = 'description';
  document.head.append(meta);
  openHistory();
  meta.remove();
  expect(meta.content).toBe('Evaluation history');
  expect(document.title).toBe('History | promptfoo');
  expect(screen.getByText('Loading data...')).toBeVisible();
  const row = within(await screen.findByRole('row', { name: /eval-2/ }));
  expect(request).toHaveBeenCalledWith('/api/history', expect.anything());
  expect(row.getByRole('link', { name: 'eval-2' })).toHaveAttribute('href', '/eval/eval-2');
  expect(row.getByRole('link', { name: 'abc123' })).toHaveAttribute(
    'href',
    '/datasets?id=abc123def',
  );
  expect(row.getByRole('link', { name: '[fed987]' })).toHaveAttribute(
    'href',
    '/prompts?id=fed987abc',
  );
  expect(row.getByText('agent')).toBeVisible();
  expect(row.getByText('Hi {{name}}')).toBeVisible();
  const metrics = (id: string) =>
    within(screen.getByRole('row', { name: new RegExp(id) }))
      .getAllByRole('cell')
      .slice(-4)
      .map((cell) => cell.textContent);
  expect(metrics('eval-3')).toEqual(['0.00%', '0', '0', '-2.50']);
  expect(metrics('eval-2')).toEqual(['70.00%', '7', '2+1 err', '0.75']);
  expect(metrics('eval-1')).toEqual(['0.00%', '0', '0', '-']);
});

it('hides the dataset column and its links when requested', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [record] }));
  openHistory(false);
  await screen.findByRole('link', { name: 'eval-2' });
  expect(screen.queryByRole('columnheader', { name: 'Dataset' })).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'abc123' })).not.toBeInTheDocument();
});

it('offers guidance for an empty history', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [] }));
  openHistory();
  expect(await screen.findByText(/Run an evaluation to see results/)).toBeVisible();
});

it('reports a failed history fetch', async () => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
  openHistory();
  expect(await screen.findByText(/Failed to load history/)).toBeVisible();
});

it.each(['CSV', 'JSON'])('counts errors in the %s export pass rate', async (format) => {
  const user = userEvent.setup();
  const files = captureDownloads();
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [record] }));
  openHistory();
  await screen.findByRole('link', { name: 'eval-2' });
  await user.click(screen.getByRole('button', { name: 'Export' }));
  await user.click(screen.getByRole('menuitem', { name: `Export ${format}` }));

  const content = await files[0].blob!.text();
  if (format === 'CSV') {
    expect(parse(content, { columns: true })).toMatchObject([
      { passRate: '70.00', failCount: '3' },
    ]);
  } else {
    expect(JSON.parse(content)).toMatchObject([{ passRate: '70.00', failCount: 3 }]);
  }
});

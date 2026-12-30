import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import Prompts from './Prompts';
import PromptsPage from './page';

function openList(path = '/', showDatasetColumn = true) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <PromptsPage showDatasetColumn={showDatasetColumn} />
    </MemoryRouter>,
  );
}

const prompts = Array.from({ length: 30 }, (_, i) => ({
  id: 'p-' + i,
  prompt: { label: 'Agent ' + i, display: 'Display ' + i, raw: 'Template ' + i + ': {{query}}' },
  recentEvalDate: new Date(2024, 0, i + 1).toISOString(),
  recentEvalId: 'eval-' + i,
  evals: [],
  count: 1,
}));

it('opens the clicked prompt and clears its selection when that row disappears', async () => {
  const view = (data: typeof prompts) => <Prompts data={data} isLoading={false} error={null} />;
  const pair = prompts.slice(0, 2);
  const { rerender } = render(view(pair), { wrapper: MemoryRouter });
  await userEvent.click(screen.getByRole('button', { name: 'View prompt Agent 1' }));
  expect(screen.getByRole('dialog', { name: /Agent 1/ })).toBeVisible();
  rerender(view([pair[1], pair[0]]));
  expect(screen.getByRole('dialog', { name: /Agent 1/ })).toBeVisible();
  rerender(view(pair.slice(0, 1)));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  rerender(view(pair));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('opens the selected prompt after sorting a long list and copies its template', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: prompts }));
  const user = userEvent.setup();
  const copy = vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValueOnce(new Error('Denied'));
  openList('/?id=missing');
  expect(screen.getByText('Loading data...')).toBeVisible();
  await screen.findByText('Agent 3');
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  const row = screen.getAllByRole('row')[27];
  expect(within(row).getByRole('link')).toHaveAttribute('href', '/eval/eval-3');
  await user.click(within(row).getByText('Agent 3'));
  const dialog = within(screen.getByRole('dialog', { name: /Agent 3/ }));
  expect(dialog.getByText('Template 3: {{query}}')).toBeVisible();
  expect(dialog.queryByText('Eval History')).not.toBeInTheDocument();
  await user.click(dialog.getByRole('button', { name: 'Copy' }));
  expect(copy).toHaveBeenCalledWith('Template 3: {{query}}');
  await user.click(dialog.getByRole('button', { name: 'Copy' }));
  expect(await navigator.clipboard.readText()).toBe('Template 3: {{query}}');
  expect(dialog.getByRole('button', { name: 'Copied' })).toBeVisible();
  await user.click(dialog.getAllByRole('button', { name: 'Close' })[0]);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('resolves an ID prefix after loading and shows sorted history with links, counts and scores', async () => {
  const id = 'eval-2025-04-18T12:34:56+05:00-release@preview';
  const data = [
    { id: 'other', prompt: { raw: 'Other template' } },
    {
      id: 'abc123456',
      prompt: { raw: 'Template', display: 'My agent' },
      evals: [
        { id: 'eval-1', datasetId: 'old' },
        {
          id,
          datasetId: 'def456789',
          metrics: { testPassCount: 3, testFailCount: 2, testErrorCount: 1, score: -2.875 },
        },
        { id, datasetId: 'second', metrics: { testPassCount: 1, score: 0 } },
      ],
    },
  ];
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data }));
  const error = vi.spyOn(console, 'error');
  openList('/prompts?id=abc123');
  const dialog = within(await screen.findByRole('dialog', { name: /My agent abc123/ }));
  expect(request).toHaveBeenCalledWith('/api/prompts', expect.anything());
  expect(dialog.getByText('3 evals')).toBeVisible();
  const rows = dialog.getAllByRole('row');
  const texts = (row: HTMLElement, role: string) =>
    within(row)
      .getAllByRole(role)
      .map((cell) => cell.textContent);
  expect(texts(rows[0], 'columnheader')).toEqual([
    'Eval ID',
    'Dataset ID',
    'Raw Score',
    'Pass Rate',
    'Pass Count',
    'Fail Count',
    'Error Count',
  ]);
  expect(rows.slice(1).map((row) => texts(row, 'cell'))).toEqual([
    [id, 'def456', '-2.88', '50.0%', '3', '2', '1'],
    [id, 'second', '0.00', '100.0%', '1', '0', '-'],
    ['eval-1', 'old', '-', '-', '0', '0', '-'],
  ]);
  expect(within(rows[1]).getByRole('link', { name: id })).toHaveAttribute('href', '/eval/' + id);
  expect(dialog.getByRole('link', { name: 'def456' })).toHaveAttribute(
    'href',
    '/datasets?id=def456789',
  );
  expect(error.mock.calls.flat().join(' ')).not.toContain('same key');
});

it('falls back to display then raw for list labels and respects a hidden dataset column in the details', async () => {
  const data = [
    { id: 'display', prompt: { raw: 'Template', label: '', display: 'Legacy label' } },
    {
      id: 'bare',
      prompt: { raw: 'Bare template', label: '' },
      evals: [{ id: 'run', datasetId: 'hidden' }],
    },
  ];
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data }));
  openList('/', false);
  expect(await screen.findByRole('cell', { name: 'Legacy label' })).toBeVisible();
  const cells = screen.getAllByRole('cell', { name: 'Bare template' });
  expect(cells).toHaveLength(2);
  await userEvent.click(cells[0]);
  const dialog = within(screen.getByRole('dialog', { name: /Prompt Details/ }));
  expect(dialog.getByRole('link', { name: 'run' })).toBeVisible();
  expect(dialog.queryByRole('columnheader', { name: 'Dataset ID' })).not.toBeInTheDocument();
  expect(dialog.queryByText('hidden')).not.toBeInTheDocument();
});

it('guides users who have no prompts', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [] }));
  openList();
  expect(await screen.findByText(/Create a prompt to start/)).toBeVisible();
});

it('reports a failed fetch', async () => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
  openList();
  expect(await screen.findByText(/Failed to load prompts/)).toBeVisible();
});

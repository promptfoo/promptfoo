import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import Datasets from './Datasets';
import DatasetsPage from './page';

function openDatasets(path = '/') {
  render(
    <MemoryRouter initialEntries={[path]}>
      <DatasetsPage />
    </MemoryRouter>,
  );
}

const data = Array.from({ length: 24 }, (_, i) => ({
  id: 'id-' + String(i).padStart(3, '0') + '-full',
  recentEvalDate: new Date(2024, 0, i + 1).toISOString(),
  recentEvalId: 'eval-' + i,
  testCases: [{ vars: { prompt: 'dataset ' + i } }],
  prompts: [],
  count: 1,
}));
it('fetches datasets and opens the first one matching the URL prefix', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data }));
  openDatasets('/datasets?id=id-01');
  expect(await screen.findByRole('dialog', { name: /Dataset Details id-010/ })).toBeVisible();
});

// https://github.com/promptfoo/promptfoo/issues/2248
it('opens the dataset belonging to the eleventh sorted row', async () => {
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data }));
  openDatasets();
  await screen.findByText('id-013');
  expect(request).toHaveBeenCalledWith('/api/datasets', expect.anything());
  const user = userEvent.setup();
  const rows = screen.getAllByRole('row');
  for (const index of [23, 13, 0]) {
    const id = data[index].id.slice(0, 6);
    const trigger = within(rows[24 - index]).getByRole('button', {
      name: 'View dataset ' + data[index].id,
    });
    trigger.focus();
    await user.keyboard('{Enter}');
    const dialog = screen.getByRole('dialog', { name: 'Dataset Details ' + id });
    expect(dialog.querySelector('pre')?.textContent).toBe(
      '- vars:\n    prompt: dataset ' + index + '\n',
    );
    await user.keyboard('{Escape}');
    await waitFor(() => expect(trigger).toHaveFocus());
  }
});

it('keeps the selected dataset identity through removal and reordering', async () => {
  const view = (rows: typeof data) => <Datasets data={rows} isLoading={false} error={null} />;
  const { rerender } = render(view([data[0], data[14]]), { wrapper: MemoryRouter });
  await userEvent.click(screen.getByRole('button', { name: 'View dataset id-014-full' }));
  expect(screen.getByRole('dialog', { name: /Dataset Details id-014/ })).toBeVisible();
  rerender(view([data[0]]));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  rerender(view([data[0], data[1]]));
  expect(screen.queryByRole('dialog')).toBeNull();
  rerender(view([data[14], data[1]]));
  expect(screen.getByRole('dialog', { name: /Dataset Details id-014/ })).toBeVisible();
});

it('reports a failed dataset fetch', async () => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
  openDatasets();
  expect(await screen.findByText(/Failed to load datasets/)).toBeVisible();
});

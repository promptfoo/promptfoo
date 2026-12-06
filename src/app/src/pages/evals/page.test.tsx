import { renderWithProviders } from '@app/utils/testutils';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { expect, it, vi } from 'vitest';
import EvalsIndexPage from './page';

const data = [
  { evalId: 'older', description: 'Baseline', createdAt: 1, numTests: 4, passRate: 75 },
  { evalId: 'newer', description: 'Candidate', createdAt: 2, numTests: 8, passRate: 100 },
  { evalId: 'latest', description: 'Control', createdAt: 3, numTests: 4, passRate: 50 },
];

function openIndex() {
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ data }));
  const router = createMemoryRouter([
    { path: '/', element: <EvalsIndexPage /> },
    { path: '/eval/:evalId', element: <div /> },
  ]);
  renderWithProviders(<RouterProvider router={router} />);
  return { request, router };
}

it('opens the evaluation belonging to the selected row', async () => {
  const meta = document.createElement('meta');
  meta.name = 'description';
  document.head.append(meta);
  const { router } = openIndex();
  meta.remove();
  expect(meta.content).toBe('Browse evaluation runs');
  expect(document.title).toBe('Evals | promptfoo');
  await userEvent.click(await screen.findByRole('row', { name: /Candidate/ }));
  expect(router.state.location.pathname).toBe('/eval/newer');
});

it('deletes only the selected IDs after confirmation and preserves the selection on failure', async () => {
  const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
  const { request } = openIndex();
  request
    .mockResolvedValueOnce(Response.json({}, { status: 500 }))
    .mockResolvedValueOnce(Response.json({}));
  const row = (name: RegExp) => screen.getByRole('row', { name });
  const confirm = () =>
    userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
  const ask = () => userEvent.click(screen.getByRole('button', { name: 'Delete (2)' }));

  await screen.findByRole('row', { name: /Baseline/ });
  expect(screen.queryByRole('button', { name: /Delete/ })).not.toBeInTheDocument();
  await userEvent.click(within(row(/Candidate/)).getByRole('checkbox'));
  await userEvent.click(within(row(/Baseline/)).getByRole('checkbox'));
  await ask();
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(request).not.toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ method: 'DELETE' }),
  );

  await ask();
  await confirm();
  expect(alert).toHaveBeenCalledWith('Failed to delete evals');
  expect(screen.getByText('Baseline')).toBeInTheDocument();
  expect(screen.getByText('Candidate')).toBeInTheDocument();
  await confirm();

  const deletes = request.mock.calls.filter(([, options]) => options?.method === 'DELETE');
  expect(deletes).toHaveLength(2);
  for (const [url, options] of deletes) {
    expect(url).toBe('/api/eval');
    expect(new Headers(options?.headers).get('Content-Type')).toBe('application/json');
    expect(JSON.parse(String(options?.body)).ids.sort()).toEqual(['newer', 'older']);
  }
  expect(row(/Control/)).toBeVisible();
  expect(screen.queryByText('Candidate')).not.toBeInTheDocument();
  expect(screen.queryByText('Baseline')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Delete/ })).not.toBeInTheDocument();
});

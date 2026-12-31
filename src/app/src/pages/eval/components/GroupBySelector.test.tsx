import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { beforeEach, expect, it, vi } from 'vitest';
import { GroupBySelector } from './GroupBySelector';
import { useTableStore } from './store';

const request = vi.fn<typeof fetch>();
const options = () => screen.getAllByRole('option').map((option) => option.textContent);

beforeEach(() => {
  useTableStore.setState({ ...useTableStore.getInitialState(), evalId: 'current' }, true);
  request.mockReset();
  vi.spyOn(globalThis, 'fetch').mockImplementation(request);
});

function renderSelector(url = '/eval/current') {
  const router = createMemoryRouter([{ path: '/eval/:id', element: <GroupBySelector /> }], {
    initialEntries: [url],
  });
  render(<RouterProvider router={router} />);
  return router;
}

const trigger = () => screen.getByRole('combobox', { name: 'Group results by metadata key' });

it('loads metadata keys on open and stores the chosen key in the URL', async () => {
  request.mockResolvedValueOnce(Response.json({ keys: ['category', 'citations', 'tier'] }));
  const router = renderSelector('/eval/current?mode=failures');
  expect(trigger()).toHaveTextContent('None');

  await userEvent.click(trigger());
  expect(String(request.mock.calls[0][0])).toContain('/eval/current/metadata-keys');
  // Hidden internal keys such as `citations` are not offered.
  expect(await screen.findByRole('option', { name: 'category' })).toBeInTheDocument();
  expect(options()).toEqual(['None', 'category', 'tier']);

  await userEvent.click(screen.getByRole('option', { name: 'tier' }));
  const params = new URLSearchParams(router.state.location.search);
  expect(params.get('groupBy')).toBe('tier');
  expect(params.get('mode')).toBe('failures');
  expect(router.state.historyAction).toBe('REPLACE');
  expect(trigger()).toHaveTextContent('tier');
});

it('shows the key from the URL before keys load and clears it with None', async () => {
  request.mockResolvedValueOnce(Response.json({ keys: [] }));
  const router = renderSelector('/eval/current?groupBy=category');
  expect(trigger()).toHaveTextContent('category');

  await userEvent.click(trigger());
  await userEvent.click(await screen.findByRole('option', { name: 'None' }));
  expect(new URLSearchParams(router.state.location.search).has('groupBy')).toBe(false);
});

it('uses the same key limits for the URL and the menu, including literal control names', async () => {
  const key = '__promptfoo_no_grouping__';
  useTableStore.setState({ metadataKeys: [key, 'x'.repeat(256), 'x'.repeat(257)] });
  const router = renderSelector('/eval/current?groupBy=__promptfoo');
  expect(trigger()).toHaveTextContent('None');
  await userEvent.click(trigger());
  expect(options()).toEqual(['None', key, 'x'.repeat(256)]);
  await userEvent.click(screen.getByRole('option', { name: key }));
  expect(new URLSearchParams(router.state.location.search).get('groupBy')).toBe(key);
});

it('explains when the eval has no metadata keys', async () => {
  request.mockResolvedValueOnce(Response.json({ keys: [] }));
  renderSelector();
  await userEvent.click(trigger());
  expect(await screen.findByText('No metadata keys in this eval')).toBeInTheDocument();
});

it('does not offer empty or whitespace-only metadata keys', async () => {
  // Radix Select throws when an item has an empty value.
  useTableStore.setState({ metadataKeys: ['', '   ', 'category'] });
  renderSelector();
  await userEvent.click(trigger());
  expect(options()).toEqual(['None', 'category']);
});

it('explains when the eval only has blank metadata keys', async () => {
  useTableStore.setState({ metadataKeys: ['', ' '] });
  renderSelector();
  await userEvent.click(trigger());
  expect(await screen.findByText('No metadata keys in this eval')).toBeInTheDocument();
});

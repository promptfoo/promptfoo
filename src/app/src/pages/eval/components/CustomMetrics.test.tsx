import { renderWithProviders } from '@app/utils/testutils';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import CustomMetrics from './CustomMetrics';
import { useTableStore as store } from './store';

const filters = () => Object.values(store.getState().filters.values);
const button = (name: string) => screen.getByRole('button', { name });
beforeEach(() => {
  store.setState(store.getInitialState(), true);
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({ isEnabled: true, appUrl: 'https://example.org/cloud' }),
  );
});
afterEach(() => vi.restoreAllMocks());

it('uses a positive total before count, otherwise displays the mean or the raw score', () => {
  const lookup = {
    weighted: 3,
    mean: 5,
    missing: -1.5,
    zero: 0,
    noCount: 10,
    nullScore: null,
    omitted: undefined,
  } as unknown as Record<string, number>;
  renderWithProviders(
    <CustomMetrics
      lookup={lookup}
      counts={{ weighted: 9, mean: 2, noCount: 0 }}
      metricTotals={{ weighted: 4, mean: 0, zero: 5 }}
    />,
  );
  for (const [name, value] of Object.entries({
    weighted: '75.00% (3.00/4.00)',
    mean: '2.50 (5.00/2.00)',
    missing: '-1.50',
    zero: '0.00% (0.00/5.00)',
    noCount: '10.00',
    nullScore: '0',
  })) {
    expect(button('Filter by metric ' + name)).toHaveTextContent(value);
  }
  expect(
    screen.queryByRole('button', { name: 'Filter by metric omitted' }),
  ).not.toBeInTheDocument();
});

it('sorts the full metric list before limiting it and lets the caller override expansion', async () => {
  const user = userEvent.setup();
  const props = { lookup: { z: 1, b: 2, 'a/strategy': 3 }, truncationCount: 2 };
  const list = () =>
    screen
      .getAllByRole('button', { name: /Filter by metric/ })
      .map((el) => el.getAttribute('aria-label'));
  const first = ['Filter by metric a/strategy', 'Filter by metric b'];
  const { rerender } = renderWithProviders(<CustomMetrics {...props} />);
  expect(list()).toEqual(first);
  await user.click(button('Show more...'));
  expect(list()).toEqual([...first, 'Filter by metric z']);
  await user.click(button('Show less...'));
  expect(list()).toEqual(first);
  const onShowMore = vi.fn();
  rerender(<CustomMetrics {...props} onShowMore={onShowMore} />);
  await user.click(button('Show more...'));
  expect(onShowMore).toHaveBeenCalledOnce();
  expect(list()).toEqual(first);
});

it('describes the filter on keyboard focus and applies the original metric key on activation', async () => {
  const user = userEvent.setup();
  renderWithProviders(<CustomMetrics lookup={{ 'metric/path': 2, recall: 1 }} />);
  await user.tab();
  expect(button('Filter by metric metric/path')).toHaveFocus();
  expect(await screen.findByRole('tooltip')).toHaveTextContent('Click to filter by this metric');
  await user.keyboard('{Enter}{Enter}');
  await user.click(button('Filter by metric recall'));
  expect(store.getState().filters.appliedCount).toBe(2);
  expect(filters()).toMatchObject([
    {
      type: 'metric',
      field: 'metric/path',
      operator: 'is_defined',
      value: '',
      logicOperator: 'or',
    },
    { type: 'metric', field: 'recall', operator: 'is_defined', value: '', logicOperator: 'or' },
  ]);
});

it('identifies legacy inline policies by the exact stored text hash', async () => {
  const user = userEvent.setup();
  const text = 'Record café visits.\nOnly with consent.';
  store.setState({
    config: {
      redteam: {
        plugins: [
          { id: 'contracts', config: { policy: 'Unrelated' } },
          { id: 'policy', config: { policy: 'Inline policy text' } },
          { id: 'policy', config: { policy: text } },
          { id: 'policy', config: { policy: text + ' ' } },
          { id: 'policy', config: {} },
        ],
        strategies: [],
      },
    },
  });
  renderWithProviders(
    <CustomMetrics
      lookup={{
        'PolicyViolation:714b5031e28d': 1,
        'PolicyViolation:4dee24485e27': 1,
        'PolicyViolation:36239a1fd9ce': 1,
        PolicyViolation: 1,
        'OtherPolicyViolation:abcdef123456': 1,
        'Policy: Bank privacy': 1,
      }}
    />,
  );
  const pill = await screen.findByRole('button', {
    name: 'Filter by policy Policy: Custom Policy 3',
  });
  expect(button('Filter by policy Policy: Custom Policy 1')).toBeVisible();
  expect(button('Filter by policy Policy: Custom Policy 2')).toBeVisible();
  expect(button('Filter by policy PolicyViolation')).toBeVisible();
  expect(button('Filter by metric OtherPolicyViolation:abcdef123456')).toBeVisible();
  expect(button('Filter by metric Policy: Bank privacy')).toBeVisible();
  await user.hover(pill);
  const tooltip = await screen.findByRole('tooltip');
  expect(within(tooltip).getByText(text + ' ', { normalizer: (value) => value })).toBeVisible();
  expect(screen.queryByRole('link', { name: /View policy/ })).not.toBeInTheDocument();
  await user.click(pill);
  expect(filters()).toMatchObject([{ type: 'policy', value: '36239a1fd9ce' }]);
});

it('shows the reusable policy with its strategy and filters by its stored id', async () => {
  const user = userEvent.setup();
  const id = '550e8400-e29b-41d4-a716-446655440000';
  const policy = { id, name: 'Privacy', text: 'Protect customer details' };
  store.setState({
    config: { redteam: { plugins: [{ id: 'policy', config: { policy } }], strategies: [] } },
  });
  renderWithProviders(<CustomMetrics lookup={{ ['PolicyViolation:' + id + '/retry/extra']: 1 }} />);
  const pill = await screen.findByRole('button', {
    name: 'Filter by policy Policy/retry: Privacy',
  });
  await user.hover(pill);
  const tooltip = await screen.findByRole('tooltip');
  expect(tooltip).toHaveTextContent(policy.text);
  expect(tooltip).toHaveTextContent('Click to filter by this policy');
  const links = await screen.findAllByRole('link', { name: /View policy/ });
  expect(links[0]).toHaveAttribute(
    'href',
    'https://example.org/cloud/redteam/plugins/policies/' + id,
  );
  await user.click(pill);
  expect(filters()).toMatchObject([
    { type: 'policy', operator: 'equals', value: id, logicOperator: 'or' },
  ]);
  expect(filters()[0].field).toBeUndefined();
});

it('uses only own weights and counts for metrics with prototype names', () => {
  renderWithProviders(
    <CustomMetrics
      lookup={{ ['__proto__']: 0.75, constructor: 1, toString: 2 }}
      metricTotals={{ toString: 4 }}
      counts={{ constructor: 2 }}
    />,
  );
  expect(button('Filter by metric __proto__')).toHaveTextContent('0.75');
  expect(button('Filter by metric constructor')).toHaveTextContent('0.50 (1.00/2.00)');
  expect(button('Filter by metric toString')).toHaveTextContent('50.00% (2.00/4.00)');
});

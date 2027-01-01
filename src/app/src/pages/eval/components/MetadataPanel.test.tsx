import { renderWithProviders } from '@app/utils/testutils';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { MetadataPanel } from './MetadataPanel';

const props = () => ({
  onCopy: vi.fn(),
  onApplyFilter: vi.fn(),
  onMetadataClick: vi.fn(),
  expandedMetadata: {},
  isCopied: () => false,
});
const hidden = { citations: [], _promptfooFileMetadata: {}, __promptfoo: 'internal' };
const url = 'https://example.com/a%20b?source=read&version=2#details';
const id = '550e8400-e29b-41d4-a716-446655440000';
const cloud = { appUrl: 'https://cloud.example', isEnabled: true };

it('omits internal metadata and sorts the remaining keys with their values', () => {
  const panel = props();
  const { rerender } = renderWithProviders(<MetadataPanel {...panel} metadata={hidden} />);
  expect(screen.queryByRole('table')).not.toBeInTheDocument();
  rerender(<MetadataPanel {...panel} metadata={{ ...hidden, z: null, n: false, a: 0 }} />);
  const rows = screen.getAllByRole('row').slice(1);
  expect(
    rows.map((row) =>
      within(row)
        .getAllByRole('cell')
        .slice(0, 2)
        .map((c) => c.textContent),
    ),
  ).toEqual([
    ['a', '0'],
    ['n', 'false'],
    ['z', 'null'],
  ]);
});

it('links valid URLs with their original path and query and leaves malformed URLs as text', () => {
  renderWithProviders(
    <MetadataPanel {...props()} metadata={{ valid: url, malformed: 'http://' }} />,
  );
  const link = screen.getByRole('link');
  expect(link).toHaveAccessibleName(url);
  expect(link).toHaveAttribute('href', url);
  expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  expect(screen.getByRole('cell', { name: 'http://' })).toBeVisible();
});

it('links only reusable policies with an enabled cloud destination', () => {
  const panel = props();
  const show = (policyId?: string, enabled = true) => (
    <MetadataPanel
      {...panel}
      metadata={{ policyName: 'Review', ...(policyId && { policyId }) }}
      cloudConfig={{ ...cloud, isEnabled: enabled }}
    />
  );
  const { rerender } = renderWithProviders(show(id));
  const link = screen.getByRole('link', { name: 'View policy in Promptfoo Cloud' });
  expect(link).toHaveAttribute('href', 'https://cloud.example/redteam/plugins/policies/' + id);
  expect(link).toHaveAttribute('target', '_blank');
  expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  for (const element of [show('inline'), show(), show(id, false)]) {
    rerender(element);
    expect(screen.getByText('Review')).toBeVisible();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  }
});

it.each([
  'javascript:globalThis.metadataProbe = true',
  ' \u0000JaVaScRiPt:globalThis.metadataProbe = true',
  'java\tscript:globalThis.metadataProbe = true',
  'java\nscript:globalThis.metadataProbe = true',
  'data:text/html,<script>globalThis.metadataProbe = true</script>',
  'file:///private/file',
  'mailto:user@example.com',
  's3://bucket/key',
  'vscode://file/private/file',
  'blob:https://example.com/id',
  'ftp://example.com/file',
  '//example.com/path',
])('renders non-HTTP metadata as text: %j', (value) => {
  renderWithProviders(<MetadataPanel {...props()} metadata={{ source: value }} />);
  expect(screen.getAllByRole('cell')[1].textContent).toBe(value);
  expect(screen.queryByRole('link')).toBeNull();
});

it.each([
  'http://example.com/path?query=value#fragment',
  'http:example.com/path',
  'https:/example.com/path',
  'HTTPS://example.com/path with spaces',
  ' \nhttps://example.com/path\t',
  'ht\ttps://example.com/path',
])('keeps parsed HTTP(S) links clickable: %j', (value) => {
  renderWithProviders(<MetadataPanel {...props()} metadata={{ source: value }} />);
  const link = screen.getByRole('link');
  expect(link.textContent).toBe(value);
  expect(link).toHaveProperty('href', new URL(value).href);
  expect(link).toHaveAttribute('target', '_blank');
  expect(link).toHaveAttribute('rel', 'noopener noreferrer');
});

it.each([
  { payload: { labels: ['x'.repeat(360), 'tail'] } },
  { payload: 'This is a very long string. '.repeat(50) },
  { payload: `data:text/plain,${'x'.repeat(400)}` },
])('copies and filters the full value even when collapsed', async ({ payload }) => {
  const user = userEvent.setup();
  const content = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const panel = { ...props(), metadata: { payload } };
  const { rerender } = renderWithProviders(<MetadataPanel {...panel} />);
  const cell = screen.getAllByRole('cell')[1];
  expect(cell.textContent).toMatch(/\.\.\.$/);
  expect(cell.textContent?.length).toBeLessThanOrEqual(300);
  expect(screen.queryByRole('link')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Copy metadata value for payload' }));
  expect(panel.onCopy).toHaveBeenCalledWith('payload', content);
  await user.click(screen.getByRole('button', { name: 'Filter by payload' }));
  expect(panel.onApplyFilter).toHaveBeenCalledWith('payload', content);
  await user.click(cell);
  expect(panel.onMetadataClick).toHaveBeenCalledWith('payload');
  rerender(
    <MetadataPanel
      {...panel}
      expandedMetadata={{ payload: { expanded: true, lastClickTime: 0 } }}
    />,
  );
  expect(cell.textContent).toBe(content);
});

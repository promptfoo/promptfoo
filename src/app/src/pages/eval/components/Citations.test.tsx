import { deferred } from '@app/tests/apiMocks';
import { mockClipboard } from '@app/tests/browserMocks';
import { restoreTestTimers, useTestTimers } from '@app/tests/timers';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import Citations from './Citations';

afterEach(() => restoreTestTimers());

it('hides empty results and counts individual references in a Bedrock citation', () => {
  const { container, rerender } = render(<Citations citations={null} />);
  expect(container).toBeEmptyDOMElement();
  rerender(<Citations citations={[]} />);
  expect(container).toBeEmptyDOMElement();
  rerender(
    <Citations
      citations={{
        retrievedReferences: [
          {
            content: { text: 'Forecast' },
            location: { type: 'S3', s3Location: { uri: 's3://reports/first.pdf' } },
          },
          { content: { text: 'Bulletin' }, location: { type: 'confluence' } },
        ],
      }}
    />,
  );
  expect(screen.getByRole('heading', { name: /Citations\s*\(2\)/ })).toBeVisible();
  expect(container).toHaveTextContent(/s3:\/\/reports\/first.pdf\s*Forecast/);
  expect(container).toHaveTextContent(/CONFLUENCE\s*Source type: confluence\s*Bulletin/);
});

it.each([
  ['WEB', { webLocation: { url: 'https://docs.example.com/web' } }],
  ['CONFLUENCE', { confluenceLocation: { url: 'https://docs.example.com/confluence' } }],
  ['SALESFORCE', { salesforceLocation: { url: 'https://docs.example.com/salesforce' } }],
  ['SHAREPOINT', { sharePointLocation: { url: 'https://docs.example.com/sharepoint' } }],
  ['ONEDRIVE', { oneDriveLocation: { url: 'https://docs.example.com/onedrive' } }],
  ['GOOGLEDRIVE', { googleDriveLocation: { url: 'https://docs.example.com/googledrive' } }],
  ['KENDRA', { kendraDocumentLocation: { uri: 'https://docs.example.com/kendra' } }],
])('links a Bedrock %s reference to its source', (type, location) => {
  const url = `https://docs.example.com/${type.toLowerCase()}`;
  render(
    <Citations
      citations={{
        retrievedReferences: [{ content: { text: 'Refunds' }, location: { type, ...location } }],
      }}
    />,
  );
  expect(screen.getByRole('link', { name: url })).toHaveAttribute('href', url);
  expect(screen.queryByText(/Source type:/)).toBeNull();
});

it('labels mixed citation sources, preserving the entire link destination and text fallbacks', () => {
  const wind = 'https://wind.example/data';
  const url = 'https://www.example.org/guide?q=' + 'forecast'.repeat(20);
  const { container } = render(
    <Citations
      citations={[
        { source: { title: 'Handbook', url }, quote: 'Cloud cover' },
        { source: wind, content: 'Gusts' },
        'Outlook',
        { source: { title: 'Atlas' }, text: 'Rainfall' },
        { content: 'Summary' },
        { source: 'Addendum' },
        {},
      ]}
    />,
  );
  expect(screen.getByRole('heading', { name: /Citations\s*\(7\)/ })).toBeVisible();
  const link = screen.getByRole('link', { name: /^https:\/\/www\.example\.org\/guide\?q=/ });
  expect(link).toHaveAttribute('href', url);
  expect(link).toHaveAttribute('target', '_blank');
  expect(screen.getByText('example.org')).toBeVisible();
  expect(screen.getByText('Cloud cover')).toBeVisible();
  expect(screen.getByRole('link', { name: wind })).toHaveAttribute('href', wind);
  expect(screen.getByText('Gusts')).toBeVisible();
  expect(container).toHaveTextContent(/Unknown source\s*Outlook/);
  expect(container).toHaveTextContent(/DOCUMENT\s*Atlas\s*Rainfall/);
  expect(container).toHaveTextContent(/Unknown source\s*Summary/);
  expect(screen.getByText('Addendum')).toBeVisible();
  expect(screen.getByText('{}')).toBeVisible();
});

it('copies the chosen reference and clears its confirmation after two seconds', async () => {
  const user = userEvent.setup();
  const { promise: pending, resolve: finishCopy } = deferred<void>();
  mockClipboard({ writeText: vi.fn(() => pending) });
  render(
    <Citations
      citations={[
        { retrievedReferences: [{ content: { text: 'First line' } }] },
        { retrievedReferences: [{ content: { text: 'Second\nline' } }] },
      ]}
    />,
  );
  const copy = screen.getByRole('button', { name: 'Copy citation content 2' });
  await user.click(copy);
  expect(navigator.clipboard.writeText).toHaveBeenCalledWith('Second\nline');
  expect(screen.queryByTestId('CheckIcon')).toBeNull();
  useTestTimers();
  await act(async () => finishCopy());
  act(() => {
    vi.advanceTimersByTime(1999);
  });
  expect(within(copy).getByTestId('CheckIcon')).toBeVisible();
  expect(screen.getAllByTestId('CheckIcon')).toHaveLength(1);
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(screen.queryByTestId('CheckIcon')).toBeNull();
});

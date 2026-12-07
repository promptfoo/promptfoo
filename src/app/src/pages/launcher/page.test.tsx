import useApiConfig from '@app/stores/apiConfig';
import { mockBrowserProperty } from '@app/tests/browserMocks';
import { useTestTimers } from '@app/tests/timers';
import { renderWithProviders } from '@app/utils/testutils';
import { act, screen } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router';
import { expect, it, vi } from 'vitest';
import LauncherPage from './page';

function renderLauncher() {
  const fetchHealth = vi.fn<typeof fetch>();
  mockBrowserProperty(globalThis, 'fetch', fetchHealth);
  useApiConfig.setState({ apiBaseUrl: '', persistApiBaseUrl: false });
  renderWithProviders(
    <MemoryRouter initialEntries={['/launcher']}>
      <Link to="/other">Leave</Link>
      <Routes>
        <Route path="/other" element="Another page" />
        <Route path="/launcher" element={<LauncherPage />} />
        <Route path="/eval" element={<h1>Evaluations</h1>} />
      </Routes>
    </MemoryRouter>,
  );
  return fetchHealth;
}

it('waits for local server startup, retries and opens /eval after connecting', async () => {
  const timers = useTestTimers();
  const advance = (ms: number) =>
    act(async () => {
      await timers.advanceByAsync(ms);
    });
  const fetchHealth = renderLauncher();
  fetchHealth.mockRejectedValue(new Error('Server starting'));

  await advance(2999);
  expect(fetchHealth).not.toHaveBeenCalled();
  await advance(1);
  expect(fetchHealth).toHaveBeenCalledWith(
    'http://localhost:15500/api/remote-health',
    expect.anything(),
  );
  expect(screen.getByText(/Connecting to Promptfoo on localhost:15500/)).toBeVisible();

  fetchHealth.mockResolvedValueOnce(Response.json({ status: 'OK', message: 'Ready' }));
  await advance(2100);
  expect(screen.getByText(/Connected to Promptfoo/)).toBeVisible();
  await advance(1000);
  expect(screen.getByRole('heading', { name: 'Evaluations' })).toBeVisible();
});

it('offers setup commands, installation links and a theme control while waiting', () => {
  renderLauncher();
  expect(screen.getByRole('button', { name: /theme preference/i })).toBeVisible();
  expect(screen.getByText(/^promptfoo view -n/)).toBeVisible();
  expect(screen.getByText(/npx promptfoo@latest view -n/)).toBeVisible();
  expect(screen.getByText(/mkcert -install/)).toBeVisible();
  expect(screen.getByText(/disable Brave Shields/i)).toBeVisible();
  expect(screen.getByRole('link', { name: /installation guide/i })).toHaveAttribute(
    'href',
    'https://promptfoo.dev/docs/installation',
  );
  expect(screen.getByRole('link', { name: /mkcert installation steps/i })).toHaveAttribute(
    'href',
    'https://github.com/FiloSottile/mkcert#installation',
  );
});

it('cancels a pending redirect if a poll disconnects or the user leaves', async () => {
  const timers = useTestTimers();
  const advance = (ms: number) =>
    act(async () => {
      await timers.advanceByAsync(ms);
    });
  let finish!: () => void;
  const startup = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let connected = false;
  const fetchHealth = renderLauncher();
  fetchHealth.mockImplementation(async () => {
    await startup;
    return Response.json({ status: connected ? 'OK' : 'ERROR' });
  });
  await advance(4500);
  expect(screen.getByText(/Connecting to Promptfoo on localhost:15500/)).toBeVisible();
  connected = true;
  finish();
  await advance(100);
  expect(screen.getByText(/Connected to Promptfoo/)).toBeVisible();
  connected = false;
  await advance(500);
  await advance(600);
  expect(screen.getByText(/Connecting to Promptfoo on localhost:15500/)).toBeVisible();
  connected = true;
  await advance(1400);
  expect(screen.getByText(/Connected to Promptfoo/)).toBeVisible();
  act(() => screen.getByRole('link', { name: 'Leave' }).click());
  const calls = fetchHealth.mock.calls.length;
  await advance(5000);
  expect(screen.getByText('Another page')).toBeVisible();
  expect(fetchHealth).toHaveBeenCalledTimes(calls);
});

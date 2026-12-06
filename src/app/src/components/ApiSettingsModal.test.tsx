import useApiConfig from '@app/stores/apiConfig';
import { mockBrowserProperty } from '@app/tests/browserMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import ApiSettingsModal from './ApiSettingsModal';

const fetchHealth = vi.fn<typeof fetch>();
const oldUrl = 'https://old.example';
const newUrl = 'https://new.example/proxy/';
const response = (status: string, message: string) => Response.json({ status, message });

beforeEach(() => {
  fetchHealth.mockReset();
  mockBrowserProperty(globalThis, 'fetch', fetchHealth);
  useApiConfig.setState({ apiBaseUrl: oldUrl, persistApiBaseUrl: false });
});

it('checks the current API when opened and detects a lost connection on manual refresh', async () => {
  const user = userEvent.setup();
  fetchHealth.mockResolvedValueOnce(response('OK', 'Server healthy'));
  const view = renderWithProviders(<ApiSettingsModal open={false} onClose={vi.fn()} />);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(fetchHealth).not.toHaveBeenCalled();

  view.rerender(<ApiSettingsModal open onClose={vi.fn()} />);
  expect(screen.getByRole('dialog', { name: 'API and Sharing Settings' })).toBeVisible();
  expect(screen.getByText(/Checking connection/)).toBeVisible();
  expect(fetchHealth).toHaveBeenCalledTimes(1);
  expect(fetchHealth).toHaveBeenCalledWith(
    'https://old.example/api/remote-health',
    expect.objectContaining({ cache: 'no-store' }),
  );
  expect(await screen.findByText('Connected to promptfoo API')).toBeVisible();
  expect(screen.getByText('Server healthy')).toBeVisible();

  let finish!: (reply: Response) => void;
  fetchHealth.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      finish = resolve;
    }),
  );
  await user.click(screen.getByRole('button', { name: 'Check connection' }));
  expect(fetchHealth).toHaveBeenCalledTimes(2);
  expect(screen.getByText('Connected to promptfoo API')).toBeVisible();
  expect(screen.getByText('Server healthy')).toBeVisible();
  finish(response('ERROR', 'Server unreachable'));
  expect(await screen.findByText('Cannot connect to promptfoo API')).toBeVisible();
  expect(screen.getByText('Server unreachable')).toBeVisible();
});

it('surfaces disabled remote generation with the reason supplied by the server', async () => {
  fetchHealth.mockResolvedValueOnce(response('DISABLED', 'Disabled by policy'));
  renderWithProviders(<ApiSettingsModal open onClose={vi.fn()} />);
  expect(await screen.findByText('Remote generation is disabled')).toBeVisible();
  expect(screen.getByText('Disabled by policy')).toBeVisible();
});

it('explains network errors when no health response arrives', async () => {
  fetchHealth.mockRejectedValueOnce(new Error('offline'));
  renderWithProviders(<ApiSettingsModal open onClose={vi.fn()} />);
  expect(await screen.findByText('Cannot connect to promptfoo API')).toBeVisible();
  expect(screen.getByText('Network error: Unable to check API health')).toBeVisible();
});

it('persists the edited URL and waits for the new server before closing', async () => {
  const user = userEvent.setup();
  const close = vi.fn();
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  fetchHealth.mockResolvedValueOnce(response('OK', 'Old server')).mockReturnValue(pending);
  renderWithProviders(<ApiSettingsModal open onClose={close} />);
  await screen.findByText('Old server');
  const input = screen.getByLabelText('API Base URL');
  const save = screen.getByRole('button', { name: 'Save' });
  expect(input).toHaveValue(oldUrl);
  await user.clear(input);
  await user.paste(newUrl);
  expect(input).toHaveValue(newUrl);
  expect(useApiConfig.getState().apiBaseUrl).toBe(oldUrl);

  await user.click(save);
  expect(fetchHealth).toHaveBeenCalledWith(
    'https://new.example/proxy/api/remote-health',
    expect.objectContaining({ cache: 'no-store' }),
  );
  expect(input).toBeDisabled();
  expect(save).toBeDisabled();
  expect(screen.getByText('Close', { selector: 'button' })).toBeDisabled();
  expect(close).not.toHaveBeenCalled();
  finish(response('OK', 'New server'));
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(JSON.parse(localStorage.getItem('api-config-storage')!).state.apiBaseUrl).toBe(newUrl);
});

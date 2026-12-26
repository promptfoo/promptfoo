import { mockCallApiRoutes } from '@app/tests/apiMocks';
import {
  mockBrowserProperty,
  mockClipboard,
  mockDocumentExecCommand,
} from '@app/tests/browserMocks';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import UpdateBanner from './UpdateBanner';
import type { useVersionCheck } from '@app/hooks/useVersionCheck';

vi.mock('@app/utils/api', () => ({ callApi: vi.fn() }));

const command = 'npm install --save-dev promptfoo@2.0.0';
type VersionInfo = NonNullable<ReturnType<typeof useVersionCheck>['versionInfo']>;

function show(overrides: Partial<VersionInfo> = {}) {
  mockCallApiRoutes([
    {
      path: '/version',
      response: {
        updateAvailable: true,
        latestVersion: '2.0.0',
        currentVersion: '1.9.0',
        updateCommands: { primary: command, alternative: null },
        ...overrides,
      },
    },
  ]);
  render(<UpdateBanner />);
  return screen.findByRole('group', { name: 'Update available' });
}

it('announces the version information politely and offers release notes', async () => {
  await show();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  const status = screen.getByRole('status');
  expect(status).toHaveAttribute('aria-live', 'polite');
  expect(status).toHaveAttribute('aria-atomic', 'true');
  expect(status).toHaveTextContent('Update available: v2.0.0');
  expect(status).toHaveTextContent('(current: v1.9.0)');
  expect(status).not.toContainElement(screen.getByRole('button', { name: 'Copy Update Command' }));
  expect(screen.getByRole('link', { name: 'Release Notes' })).toHaveAttribute(
    'href',
    'https://github.com/promptfoo/promptfoo/releases/latest',
  );
});

it('sets the initial banner height when ResizeObserver is unavailable', async () => {
  mockBrowserProperty(globalThis, 'ResizeObserver', undefined);
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(56);
  try {
    await show();
    await waitFor(() =>
      expect(document.documentElement.style.getPropertyValue('--update-banner-height')).toBe(
        '56px',
      ),
    );
  } finally {
    height.mockRestore();
  }
});

it('copies the supplied command and announces success', async () => {
  const user = userEvent.setup();
  await show({ commandType: 'npm' });
  const button = screen.getByRole('button', { name: 'Copy Update Command' });
  expect(button).toHaveAttribute('title', command);
  expect(screen.queryByText(/copied to clipboard/i)).not.toBeInTheDocument();
  await user.click(button);
  expect(await navigator.clipboard.readText()).toBe(command);
  expect(screen.getByRole('button', { name: 'Copied' })).toBeVisible();
  expect(screen.getByText('Update command copied to clipboard')).toHaveAttribute(
    'aria-live',
    'polite',
  );
});

it('offers the command for manual copy when both clipboard methods fail', async () => {
  const user = userEvent.setup();
  mockClipboard({ writeText: vi.fn().mockRejectedValue(new Error('Clipboard unavailable')) });
  const execCommand = mockDocumentExecCommand().mockReturnValue(false);
  const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await show();
  await user.click(screen.getByRole('button', { name: 'Copy Update Command' }));
  expect(execCommand).toHaveBeenCalledWith('copy');
  expect(alert).toHaveBeenCalledWith('Failed to copy. Command: ' + command);
  expect(screen.queryByRole('button', { name: 'Copied' })).not.toBeInTheDocument();
  expect(screen.queryByText(/copied to clipboard/i)).not.toBeInTheDocument();
});

it('tells users of derived official images to rebuild before redeployment', async () => {
  const primary = 'docker pull ghcr.io/promptfoo/promptfoo:latest';
  await show({ commandType: 'docker', updateCommands: { primary, alternative: null } });
  expect(screen.getByText(/If this is a derived image/i)).toHaveTextContent(
    /update its Promptfoo base and rebuild before redeploying/i,
  );
  expect(screen.getByRole('button', { name: 'Copy Docker Command' })).toHaveAttribute(
    'title',
    primary,
  );
});

it('gives custom images rebuild guidance without a copy action', async () => {
  await show({
    commandType: 'npm',
    updateCommands: { primary: '', alternative: null, isCustomContainer: true },
  });
  expect(
    screen.getByText(/Update the Promptfoo source, dependency, or parent image/i),
  ).toHaveTextContent(/rebuild and redeploy/i);
  expect(screen.queryByRole('button', { name: /copy/i })).not.toBeInTheDocument();
});

import { type Context, useContext } from 'react';

import { useUserStore } from '@app/stores/userStore';
import { render, screen, waitFor } from '@testing-library/react';
import posthog from 'posthog-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PostHogContextType } from './PostHogContext';

let consumerContext: Context<PostHogContextType>;

vi.mock('posthog-js', () => ({
  default: { init: vi.fn(), identify: vi.fn(), capture: vi.fn() },
}));

const mockFetchEmail = vi.fn();
const mockFetchUserId = vi.fn();
vi.mock('@app/stores/userStore');

const enabledUser = {
  email: 'test@example.com',
  telemetryEnabled: true,
  userId: 'user-123',
  fetchEmail: mockFetchEmail,
  fetchUserId: mockFetchUserId,
  isLoading: false,
  authVersion: 0,
  setEmail: vi.fn(),
  setUserId: vi.fn(),
  logout: vi.fn(),
  clearUser: vi.fn(),
};

const TestConsumer = () => {
  const { posthog: posthogInstance, isInitialized } = useContext(consumerContext);
  return (
    <div>
      <div data-testid="is-initialized">{isInitialized.toString()}</div>
      <div data-testid="posthog-instance">{posthogInstance ? 'loaded' : 'null'}</div>
    </div>
  );
};

describe('PostHogProvider', () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    vi.mocked(posthog.init).mockImplementation((_key, config) => {
      queueMicrotask(() => config?.loaded?.(posthog));
      return posthog;
    });
    consumerContext = (await import('./PostHogContext')).PostHogContext;

    vi.mocked(useUserStore).mockReturnValue(enabledUser);
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each(['1', 'true', 'TRUE', 'yes', 'yup', 'yeppers'])(
    'does not initialize PostHog when the disable flag is %s',
    async (flag) => {
      vi.stubEnv('VITE_POSTHOG_KEY', 'test-posthog-key');
      vi.stubEnv('VITE_PROMPTFOO_DISABLE_TELEMETRY', flag);
      const { PostHogProvider } = await import('./PostHogProvider');
      render(
        <PostHogProvider>
          <TestConsumer />
        </PostHogProvider>,
      );

      expect(posthog.init).not.toHaveBeenCalled();
      expect(posthog.identify).not.toHaveBeenCalled();
      expect(posthog.capture).not.toHaveBeenCalled();
      expect(screen.getByTestId('is-initialized')).toHaveTextContent('false');
    },
  );

  it('loads user identity even when telemetry is disabled', async () => {
    vi.stubEnv('VITE_POSTHOG_KEY', 'test-posthog-key');
    vi.stubEnv('VITE_POSTHOG_HOST', 'https://test.posthog.com');
    vi.stubEnv('VITE_PROMPTFOO_DISABLE_TELEMETRY', 'true');
    const { PostHogProvider } = await import('./PostHogProvider');

    render(
      <PostHogProvider>
        <span>Page content</span>
      </PostHogProvider>,
    );

    expect(screen.getByText('Page content')).toBeInTheDocument();
    expect(mockFetchEmail).toHaveBeenCalledTimes(1);
    expect(mockFetchUserId).toHaveBeenCalledTimes(1);
    expect(posthog.init).not.toHaveBeenCalled();
  });

  describe('when the build allows telemetry', () => {
    beforeEach(() => {
      vi.stubEnv('VITE_POSTHOG_KEY', 'test-posthog-key');
      vi.stubEnv('VITE_POSTHOG_HOST', 'https://test.posthog.com');
      vi.stubEnv('VITE_PROMPTFOO_DISABLE_TELEMETRY', 'false');
    });

    it('skips PostHog until the server enables telemetry', async () => {
      vi.mocked(useUserStore).mockReturnValue({ ...enabledUser, telemetryEnabled: false });
      const { PostHogProvider } = await import('./PostHogProvider');
      const { rerender } = render(<PostHogProvider>Page content</PostHogProvider>);
      expect(posthog.init).not.toHaveBeenCalled();

      vi.mocked(useUserStore).mockReturnValue(enabledUser);
      rerender(<PostHogProvider>Page content</PostHogProvider>);
      expect(posthog.init).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(posthog.identify).toHaveBeenCalledTimes(1));
    });

    it.each(['false', '0', '', undefined])(
      'initializes PostHog when the disable flag is %s',
      async (flag) => {
        vi.stubEnv('VITE_PROMPTFOO_DISABLE_TELEMETRY', flag);
        const { PostHogProvider } = await import('./PostHogProvider');

        render(
          <PostHogProvider>
            <TestConsumer />
          </PostHogProvider>,
        );

        expect(mockFetchEmail).toHaveBeenCalledTimes(1);
        expect(mockFetchUserId).toHaveBeenCalledTimes(1);

        expect(posthog.init).toHaveBeenCalledTimes(1);
        expect(posthog.init).toHaveBeenCalledWith(
          'test-posthog-key',
          expect.objectContaining({
            api_host: 'https://test.posthog.com',
            capture_pageview: false,
          }),
        );

        await waitFor(() => {
          expect(screen.getByTestId('is-initialized')).toHaveTextContent('true');
        });

        expect(screen.getByTestId('posthog-instance')).toHaveTextContent('loaded');
      },
    );
  });
});

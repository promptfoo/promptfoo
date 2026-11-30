import { useContext } from 'react';

import { useUserStore } from '@app/stores/userStore';
import { mockBrowserProperty } from '@app/tests/browserMocks';
import { act, render, screen, waitFor } from '@testing-library/react';
import posthog from 'posthog-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('posthog-js', () => {
  const mockPosthogInstance = {
    init: vi.fn((_key, config) => {
      if (config.loaded) {
        setTimeout(() => config.loaded(mockPosthogInstance), 0);
      }
    }),
    identify: vi.fn(),
    capture: vi.fn(),
  };
  return {
    default: mockPosthogInstance,
  };
});

const mockFetchEmail = vi.fn();
const mockFetchUserId = vi.fn();
vi.mock('@app/stores/userStore');

describe('PostHogProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useUserStore).mockReset();

    vi.mocked(useUserStore).mockReturnValue({
      email: 'test@example.com',
      userId: 'user-123',
      fetchEmail: mockFetchEmail,
      fetchUserId: mockFetchUserId,
      isLoading: false,
      setEmail: vi.fn(),
      setUserId: vi.fn(),
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each(['true', '1'])(
    'loads user identity when the build disables telemetry (%s)',
    async (flag) => {
      vi.stubEnv('VITE_POSTHOG_KEY', 'test-posthog-key');
      vi.stubEnv('VITE_POSTHOG_HOST', 'https://test.posthog.com');
      vi.stubEnv('VITE_PROMPTFOO_DISABLE_TELEMETRY', flag);
      const fetch = mockBrowserProperty(globalThis, 'fetch', vi.fn());
      const { PostHogProvider } = await import('./PostHogProvider');

      render(
        <PostHogProvider>
          <span>Page content</span>
        </PostHogProvider>,
      );

      expect(screen.getByText('Page content')).toBeInTheDocument();
      expect(mockFetchEmail).toHaveBeenCalledTimes(1);
      expect(mockFetchUserId).toHaveBeenCalledTimes(1);
      expect(fetch).not.toHaveBeenCalled();
      expect(posthog.init).not.toHaveBeenCalled();
    },
  );

  describe('when the build allows telemetry', () => {
    beforeEach(() => {
      vi.stubEnv('VITE_POSTHOG_KEY', 'test-posthog-key');
      vi.stubEnv('VITE_POSTHOG_HOST', 'https://test.posthog.com');
      vi.stubEnv('VITE_PROMPTFOO_DISABLE_TELEMETRY', 'false');
    });

    it.each([
      ['disabled', async () => Response.json({ enabled: false })],
      ['missing setting', async () => Response.json({})],
      ['invalid setting', async () => Response.json({ enabled: 'true' })],
      ['invalid JSON', async () => new Response('<html>')],
      ['HTTP error', async () => Response.json({ enabled: true }, { status: 500 })],
      ['network error', () => Promise.reject(new Error('offline'))],
    ] as const)('skips PostHog for %s', async (_reason, respond) => {
      vi.stubEnv('DEV', false);
      vi.stubEnv('VITE_PUBLIC_BASENAME', '/promptfoo/');
      vi.stubEnv('VITE_PUBLIC_PROMPTFOO_REMOTE_API_BASE_URL', 'https://other.example');
      const fetch = mockBrowserProperty(globalThis, 'fetch', vi.fn(respond));
      const { PostHogProvider } = await import('./PostHogProvider');

      await act(async () => {
        render(<PostHogProvider>Page content</PostHogProvider>);
      });

      expect(screen.getByText('Page content')).toBeInTheDocument();
      expect(fetch).toHaveBeenCalledWith(
        '/promptfoo/api/telemetry',
        expect.objectContaining({ cache: 'no-store' }),
      );
      expect(posthog.init).not.toHaveBeenCalled();
      expect(posthog.identify).not.toHaveBeenCalled();
    });

    it('should initialize PostHog, fetch user data, and provide context when telemetry is enabled', async () => {
      mockBrowserProperty(
        globalThis,
        'fetch',
        vi.fn().mockResolvedValue(Response.json({ enabled: true })),
      );
      const { PostHogProvider } = await import('./PostHogProvider');
      const { PostHogContext } = await import('./PostHogContext');

      const TestConsumer = () => {
        const { posthog: posthogInstance, isInitialized } = useContext(PostHogContext);
        return (
          <div>
            <div data-testid="is-initialized">{isInitialized.toString()}</div>
            <div data-testid="posthog-instance">{posthogInstance ? 'loaded' : 'null'}</div>
          </div>
        );
      };

      render(
        <PostHogProvider>
          <TestConsumer />
        </PostHogProvider>,
      );

      expect(mockFetchEmail).toHaveBeenCalledTimes(1);
      expect(mockFetchUserId).toHaveBeenCalledTimes(1);

      expect(posthog.init).not.toHaveBeenCalled();
      await waitFor(() => expect(posthog.init).toHaveBeenCalledTimes(1));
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
      expect(posthog.identify).toHaveBeenCalledWith('user-123', { email: 'test@example.com' });
    });
  });
});

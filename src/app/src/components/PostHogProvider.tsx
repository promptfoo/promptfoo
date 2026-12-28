import React, { useEffect, useMemo, useState } from 'react';

import { useUserStore } from '@app/stores/userStore';
import { parseEnvBool } from '@promptfoo/util/parseEnvBool';
import { PostHogContext, type PostHogContextType } from './PostHogContext';

import type telemetryClient from './telemetryClient';

// PostHog configuration - using the same key system as the backend
const POSTHOG_KEY = import.meta.env.VITE_POSTHOG_KEY;
const POSTHOG_HOST = import.meta.env.VITE_POSTHOG_HOST;
const DISABLE_TELEMETRY = import.meta.env.VITE_PROMPTFOO_DISABLE_TELEMETRY;

interface PostHogProviderProps {
  children: React.ReactNode;
}

export const PostHogProvider = ({ children }: PostHogProviderProps) => {
  const [sdk, setSdk] = useState<typeof telemetryClient | null>(null);
  const { email, userId, fetchEmail, fetchUserId, telemetryEnabled } = useUserStore();
  const posthog = telemetryEnabled ? sdk : null;

  // Fetch user email and ID when component mounts
  useEffect(() => {
    fetchEmail();
    fetchUserId();
  }, [fetchEmail, fetchUserId]);

  // Identify user when PostHog is initialized and user data changes
  useEffect(() => {
    if (!posthog || !userId) {
      return;
    }

    posthog.identify(userId, {
      email: email || undefined,
    });
  }, [posthog, email, userId]);

  useEffect(() => {
    if (sdk || !POSTHOG_KEY || !telemetryEnabled || parseEnvBool(DISABLE_TELEMETRY)) {
      return;
    }

    let cancelled = false;
    import('./telemetryClient')
      .then(({ default: client }) => {
        if (cancelled) {
          return;
        }
        client.init(POSTHOG_KEY, {
          api_host: POSTHOG_HOST,
          disable_external_dependency_loading: true,
          // A replay can expose evaluation content even when inputs are masked.
          // Keep it disabled independently of remote settings and telemetry consent.
          disable_session_recording: true,
          before_send: (event) =>
            event?.event !== '$snapshot' && useUserStore.getState().telemetryEnabled ? event : null,
          loaded: () => setSdk(client),
          capture_pageview: false,
          autocapture: {
            dom_event_allowlist: ['click'],
            url_allowlist: [],
          },
          opt_out_capturing_by_default: import.meta.env.DEV,
          advanced_disable_decide: false,
        });
      })
      .catch((error) => console.error('Failed to initialize PostHog:', error));
    return () => {
      cancelled = true;
    };
  }, [sdk, telemetryEnabled]);

  const value: PostHogContextType = useMemo(
    () => ({ posthog, isInitialized: posthog !== null }),
    [posthog],
  );

  if (parseEnvBool(DISABLE_TELEMETRY)) {
    return children;
  }

  return <PostHogContext value={value}>{children}</PostHogContext>;
};

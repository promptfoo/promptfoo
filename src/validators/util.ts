import logger from '../logger';

import type { ApiProvider } from '../types/providers';

export function usesSessionIdTemplate(config: ApiProvider['config']): boolean {
  return /\{\{\s*sessionId\s*\}\}/.test(JSON.stringify(config ?? {}));
}

/**
 * Validates session configuration for both client and server sessions
 * Logs warnings if configuration looks invalid but does not prevent test execution
 */
export function validateSessionConfig({
  provider,
  sessionSource,
  sessionConfig,
}: {
  provider: ApiProvider;
  sessionSource: string;
  sessionConfig?: { sessionSource?: string; sessionParser?: string };
}): void {
  // Both client and server sessions require {{sessionId}} in the config
  if (!usesSessionIdTemplate(provider.config)) {
    const reasonMessage =
      sessionSource === 'client'
        ? 'When using client-side sessions, you should include {{sessionId}} in your request headers or body to send the client-generated session ID.'
        : 'When using server-side or endpoint sessions, you should include {{sessionId}} in your request headers or body to send the session ID in subsequent requests.';

    logger.warn(
      '[testProviderSession] Warning: {{sessionId}} not found in provider configuration. ' +
        reasonMessage,
      {
        providerId: provider.id,
        sessionSource,
      },
    );
  }

  // Server sessions additionally require a sessionParser
  if (sessionSource === 'server') {
    const sessionParser = sessionConfig?.sessionParser || provider.config?.sessionParser;

    if (!sessionParser || sessionParser.trim() === '') {
      logger.warn(
        '[testProviderSession] Warning: Session source is server but no session parser configured. ' +
          'When using server-side sessions, you should configure a session parser to extract the session ID from the response.',
        {
          providerId: provider.id,
        },
      );
    }
  }
}

/**
 * Determines the effective session source based on config and defaults
 */
export function determineEffectiveSessionSource({
  provider,
  sessionConfig,
}: {
  provider: ApiProvider;
  sessionConfig?: { sessionSource?: string; sessionParser?: string };
}): string {
  return (
    sessionConfig?.sessionSource ||
    provider.config?.sessionSource ||
    (sessionConfig?.sessionParser || provider.config?.sessionParser ? 'server' : 'client')
  );
}

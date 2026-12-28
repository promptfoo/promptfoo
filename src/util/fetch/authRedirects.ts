import { getGlobalDispatcher } from 'undici';
import type { Dispatcher } from 'undici';

export class AuthRedirectError extends Error {
  constructor(scope: 'cloud' | 'provider') {
    super(
      scope === 'cloud'
        ? 'Cloud authentication cannot follow a redirect to a different origin. Use the final API URL with promptfoo auth login --host.'
        : 'Provider authentication cannot follow a redirect to a different origin. Configure the final API URL.',
    );
    this.name = scope === 'cloud' ? 'CloudAuthRedirectError' : 'ProviderAuthRedirectError';
  }
}

export function unwrapAuthRedirectError(error: unknown): unknown {
  return error instanceof Error && error.cause instanceof AuthRedirectError ? error.cause : error;
}

function httpOrigin(value?: string | URL) {
  const url = value && URL.parse(value.toString());
  return url && (url.protocol === 'https:' || url.protocol === 'http:') ? url.origin : undefined;
}

/** Keep native fetch's redirect handling, but bind this authenticated request to its initial origin. */
export function restrictAuthRedirects(
  url: string,
  scope: 'cloud' | 'provider',
  dispatcher: Pick<Dispatcher, 'dispatch'> = getGlobalDispatcher(),
): Pick<Dispatcher, 'dispatch'> {
  const origin = httpOrigin(url);
  if (!origin) {
    throw new AuthRedirectError(scope);
  }
  const dispatch: Dispatcher['dispatch'] = (options, handler) => {
    if (httpOrigin(options.origin) !== origin) {
      throw new AuthRedirectError(scope);
    }
    return dispatcher.dispatch(options, handler);
  };
  // Fetch also reads transport metadata, so preserve the caller's dispatcher properties.
  return new Proxy(
    { dispatch },
    {
      get: (_, key) => (key === 'dispatch' ? dispatch : Reflect.get(dispatcher, key)),
    },
  );
}

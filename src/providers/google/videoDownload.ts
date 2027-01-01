import { fetchWithTimeout } from '../../util/fetch/index';
import type { AuthClient } from 'google-auth-library';

export const STUDIO_ORIGIN = 'https://generativelanguage.googleapis.com';
export const STORAGE_ORIGIN = 'https://storage.googleapis.com';
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export function resolveVideoUrl(uri: string, vertex: boolean, endpoint?: string) {
  const url = new URL(uri, endpoint);
  if (url.username || url.password) {
    throw new Error('Untrusted video URL');
  }
  if (vertex && url.protocol === 'gs:') {
    const bucket = encodeURIComponent(url.hostname);
    const object = encodeURIComponent(decodeURIComponent(url.pathname.slice(1)));
    return new URL(`${STORAGE_ORIGIN}/download/storage/v1/b/${bucket}/o/${object}?alt=media`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Untrusted video URL');
  }
  return url;
}

export function isGoogleMediaUrl(url: URL) {
  return (
    url.protocol === 'https:' &&
    !url.port &&
    (url.origin === STORAGE_ORIGIN ||
      url.hostname.endsWith('.storage.googleapis.com') ||
      url.hostname.endsWith('.googleusercontent.com'))
  );
}

type VideoRequest = {
  headers?: Record<string, string>;
  client?: AuthClient;
  timeoutMs: number;
  signal?: AbortSignal;
};

async function requestVideo(url: URL, { client, headers, timeoutMs, signal }: VideoRequest) {
  if (client) {
    // Keep Vertex auth refresh, proxy settings and retries on the SDK transport.
    return client.request<ArrayBuffer>({
      url: url.href,
      method: 'GET',
      responseType: 'arraybuffer',
      timeout: timeoutMs,
      signal,
      redirect: 'manual',
      validateStatus: (status) => status === 200 || REDIRECTS.has(status),
    });
  }
  const response = await fetchWithTimeout(
    url.href,
    {
      method: 'GET',
      headers: { ...headers, 'x-promptfoo-silent': 'true' },
      signal,
      redirect: 'manual',
      skipCloudAuthInjection: true,
    },
    timeoutMs,
  );
  if (response.status !== 200) {
    await response.body?.cancel();
  }
  return {
    status: response.status,
    headers: response.headers,
    data: response.status === 200 ? await response.arrayBuffer() : undefined,
  };
}

export class UntrustedVideoRedirect extends Error {
  constructor(readonly origin: string) {
    super('Untrusted video URL');
  }
}

/** Callers choose credentials for the initial URL. Never restore them after an origin change. */
export async function downloadGoogleVideo(url: URL, request: VideoRequest, maxRedirects = 5) {
  for (let hops = 0; ; hops++) {
    request.signal?.throwIfAborted();
    const { status, headers, data } = await requestVideo(url, request).catch((err) => {
      request.signal?.throwIfAborted();
      // Transport errors can include signed URLs.
      const code = err?.response?.status;
      throw new Error(typeof code === 'number' ? `HTTP ${code}` : 'Network error');
    });
    request.signal?.throwIfAborted();
    // No range was requested. Never store an empty or partial response as a video.
    if (status === 200) {
      if (!data?.byteLength) {
        throw new Error('Empty video');
      }
      return Buffer.from(data);
    }
    if (!REDIRECTS.has(status)) {
      throw new Error(`HTTP ${status}`);
    }
    const location = headers.get('location');
    if (!location || hops >= maxRedirects) {
      throw new Error('Invalid video redirect');
    }
    const next = new URL(location, url);
    if (
      next.username ||
      next.password ||
      (next.protocol !== 'http:' && next.protocol !== 'https:') ||
      (next.origin !== url.origin && !isGoogleMediaUrl(next))
    ) {
      throw new UntrustedVideoRedirect(next.origin);
    }
    if (next.origin !== url.origin) {
      request = { signal: request.signal, timeoutMs: request.timeoutMs };
    }
    url = next;
  }
}

import { LRUCache } from 'lru-cache';
import { getUserEmail } from '../globalConfig/accounts';
import { fetchWithProxy } from '../util/fetch/index';

// Share in-flight discovery across assertions, including when grading the first batch concurrently.
const structuredRubricSupport = new LRUCache<string, boolean>({
  max: 32,
  ttl: 5 * 60_000,
  fetchMethod: checkStructuredRubricSupport,
});

async function checkStructuredRubricSupport(taskUrl: string): Promise<boolean> {
  try {
    const url = new URL(taskUrl);
    url.pathname = url.pathname.replace(/\/?$/, '/version');
    const response = await fetchWithProxy(url.toString(), {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
      disableTransientRetries: true,
    });
    if (!response.ok) {
      return false;
    }
    const info = await response.json();
    return Array.isArray(info?.capabilities) && info.capabilities.includes('structured-rubric');
  } catch {
    return false;
  }
}

export async function prepareRemoteGradingPayload(url: string, payload: Record<string, unknown>) {
  const { policy, taxonomy, ...legacyPayload } = payload;
  const request = { ...legacyPayload, email: getUserEmail() };
  const supported = Boolean(policy && taxonomy && (await structuredRubricSupport.fetch(url)));
  const wirePayload = supported ? { ...request, policy, taxonomy } : request;
  return { supported, wirePayload };
}

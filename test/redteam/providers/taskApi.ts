import { vi } from 'vitest';
import * as transport from '../../../src/util/fetch/index';
import * as server from '../../../src/util/server';

type TaskBody = { prompt: string; task: string; step: string; [key: string]: unknown };

export function mockTaskApi() {
  const endpoint = 'https://task.example.test/generate';
  vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', endpoint);
  const task = vi.fn<(body: TaskBody, signal?: AbortSignal | null) => Promise<unknown>>();
  const send = transport.fetchWithRetries;
  vi.spyOn(transport, 'fetchWithRetries').mockImplementation(async (url, options, ...rest) => {
    // Leave target requests to the target's HTTP fixture.
    if (url !== endpoint) {
      return send(url, options, ...rest);
    }
    return Response.json(await task(JSON.parse(String(options?.body)), options?.signal));
  });
  return task;
}

export function enableUnblocking() {
  vi.stubEnv('PROMPTFOO_ENABLE_UNBLOCKING', 'true');
  vi.spyOn(server, 'checkServerFeatureSupport').mockResolvedValue(true);
  return mockTaskApi().mockResolvedValue({ result: { isBlocking: false } });
}

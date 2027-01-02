import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { N8nProvider } from '../../src/providers/n8n';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import { fetchWithRetries } from '../../src/util/fetch';

vi.mock('../../src/util/fetch');

beforeEach(() => vi.resetAllMocks());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function failAttemptAt(stage: 'request' | 'body', failure: () => Error) {
  vi.mocked(fetchWithRetries).mockImplementationOnce(async () => {
    if (stage === 'request') {
      throw failure();
    }
    return new Response(
      new ReadableStream({
        start(body) {
          body.error(failure());
        },
      }),
      { status: 200, statusText: 'OK' },
    );
  });
}

it.each([
  { stage: 'request', name: 'Error' },
  { stage: 'request', name: 'TimeoutError' },
  { stage: 'body', name: 'Error' },
  { stage: 'body', name: 'TimeoutError' },
] as const)(
  'preserves an independent $stage $name during concurrent caller cancellation',
  async ({ stage, name }) => {
    const provider = new N8nProvider('https://n8n.example.com/webhook/agent');
    const controller = new AbortController();
    const failure = Object.assign(new Error('independent transport failure'), { name });
    failAttemptAt(stage, () => {
      controller.abort(new Error('concurrent caller cancellation'));
      return failure;
    });
    const onTargetResponse = vi.fn();

    const result = await withProviderCallExecutionContext({ onTargetResponse }, () =>
      provider.callApi('hello', undefined, { abortSignal: controller.signal }),
    );

    expect(result.error).toBe(
      stage === 'body'
        ? 'n8n webhook call error: Error reading n8n response body: independent transport failure. HTTP 200 OK'
        : 'n8n webhook call error: independent transport failure',
    );
    expect(onTargetResponse).not.toHaveBeenCalled();
    expect(fetchWithRetries).toHaveBeenCalledOnce();
  },
);

it.each(['request', 'body'] as const)(
  'preserves standalone cancellation error formatting during the %s',
  async (stage) => {
    const provider = new N8nProvider('https://n8n.example.com/webhook/agent');
    const controller = new AbortController();
    failAttemptAt(stage, () => {
      controller.abort(new Error('standalone caller stopped'));
      return new DOMException('Native operation aborted', 'AbortError');
    });

    const result = await provider.callApi('hello', undefined, {
      abortSignal: controller.signal,
    });

    expect(result.error).toBe(
      stage === 'body'
        ? 'n8n webhook call error: Error reading n8n response body: Native operation aborted. HTTP 200 OK'
        : 'n8n webhook call error: Native operation aborted',
    );
    expect(fetchWithRetries).toHaveBeenCalledOnce();
  },
);

it.each(['request', 'body'] as const)(
  'does not propagate an unrelated %s AbortError when the caller remains active',
  async (stage) => {
    const provider = new N8nProvider('https://n8n.example.com/webhook/agent');
    const controller = new AbortController();
    failAttemptAt(stage, () => new DOMException('Unrelated operation aborted', 'AbortError'));
    const onTargetResponse = vi.fn();

    const result = await withProviderCallExecutionContext({ onTargetResponse }, () =>
      provider.callApi('hello', undefined, { abortSignal: controller.signal }),
    );

    expect(result.error).toContain('Unrelated operation aborted');
    expect(controller.signal.aborted).toBe(false);
    expect(onTargetResponse).not.toHaveBeenCalled();
  },
);

it.each([
  { stage: 'request', reason: new Error('caller cancelled the request') },
  { stage: 'body', reason: 'caller cancelled the body' },
] as const)(
  'links the original caller reason when propagating $stage cancellation',
  async ({ stage, reason }) => {
    const provider = new N8nProvider('https://n8n.example.com/webhook/agent');
    const controller = new AbortController();
    failAttemptAt(stage, () => {
      controller.abort(reason);
      return new DOMException('Native operation aborted', 'AbortError');
    });
    const onTargetResponse = vi.fn();

    await expect(
      withProviderCallExecutionContext({ onTargetResponse }, () =>
        provider.callApi('hello', undefined, { abortSignal: controller.signal }),
      ),
    ).rejects.toMatchObject({
      name: 'AbortError',
      message: reason instanceof Error ? reason.message : reason,
      cause: reason,
    });
    expect(onTargetResponse).not.toHaveBeenCalled();
    expect(fetchWithRetries).toHaveBeenCalledOnce();
  },
);

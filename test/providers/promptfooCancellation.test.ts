import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getEnvBool } from '../../src/envars';
import { getUserEmail } from '../../src/globalConfig/accounts';
import { PromptfooSimulatedUserProvider } from '../../src/providers/promptfoo';
import { fetchWithRetries } from '../../src/util/fetch/index';

vi.mock('../../src/cache');
vi.mock('../../src/envars');
vi.mock('../../src/util/fetch/index.ts');
vi.mock('../../src/globalConfig/accounts');
vi.mock('../../src/globalConfig/cloud', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/globalConfig/cloud')>()),
  CloudConfig: class {
    isEnabled() {
      return false;
    }
    getApiHost() {
      return 'https://api.promptfoo.app';
    }
  },
}));

const createGradingResponse = () => ({ result: 'test result', tokenUsage: { total: 100 } });
let provider: PromptfooSimulatedUserProvider;
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getUserEmail).mockReturnValue('test@example.com');
  vi.mocked(getEnvBool).mockReturnValue(false);
  provider = new PromptfooSimulatedUserProvider(
    { id: 'test-agent', instructions: 'test instructions' },
    'test-id',
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it.each([false, true])(
  'preserves an unrelated AbortError without caller cancellation (signal: %s)',
  async (withSignal) => {
    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';
    vi.mocked(fetchWithRetries).mockRejectedValue(abortError);

    await expect(
      provider.callApi(
        JSON.stringify([{ role: 'user', content: 'hello' }]),
        undefined,
        withSignal ? { abortSignal: new AbortController().signal } : undefined,
      ),
    ).rejects.toBe(abortError);
  },
);

it.each(['request', 'body'] as const)(
  'links standalone %s cancellation to the caller reason',
  async (stage) => {
    const controller = new AbortController();
    const reason = new Error('pause simulated-user generation');
    const fail = async () => {
      controller.abort(reason);
      throw stage === 'request'
        ? Object.assign(new Error(reason.message), { name: 'AbortError' })
        : reason;
    };
    if (stage === 'request') {
      vi.mocked(fetchWithRetries).mockImplementation(fail);
    } else {
      const response = Response.json(createGradingResponse());
      vi.spyOn(response, 'json').mockImplementation(fail);
      vi.mocked(fetchWithRetries).mockResolvedValue(response);
    }

    await expect(
      provider.callApi(JSON.stringify([{ role: 'user', content: 'hello' }]), undefined, {
        abortSignal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError', cause: reason });
  },
);

it.each(
  ['Error', 'TimeoutError', 'SyntaxError'].flatMap((errorName) =>
    ['request', 'body'].map((stage) => ({ errorName, stage })),
  ),
)(
  'preserves an independent $errorName from $stage during caller cancellation',
  async ({ errorName, stage }) => {
    const controller = new AbortController();
    const error = Object.assign(new Error('independent upstream failure'), { name: errorName });
    const fail = async () => {
      controller.abort(new Error('concurrent caller pause'));
      throw error;
    };
    if (stage === 'request') {
      vi.mocked(fetchWithRetries).mockImplementation(fail);
    } else {
      const response = Response.json(createGradingResponse());
      vi.spyOn(response, 'json').mockImplementation(fail);
      vi.mocked(fetchWithRetries).mockResolvedValue(response);
    }

    await expect(
      provider.callApi(JSON.stringify([{ role: 'user', content: 'hello' }]), undefined, {
        abortSignal: controller.signal,
      }),
    ).resolves.toEqual({ error: `API call error: ${String(error)}` });
    expect(controller.signal.aborted).toBe(true);
  },
);

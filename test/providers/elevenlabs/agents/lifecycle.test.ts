import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ElevenLabsAgentsProvider } from '../../../../src/providers/elevenlabs/agents';
import { ProviderRegistry } from '../../../../src/providers/providerRegistry';
import { mockHttp } from '../../mockHttp';
import { blockNext } from '../fixtures';

// Process shutdown is terminal. Each test needs its own registry.
let registry: ProviderRegistry;
vi.mock('../../../../src/providers/providerRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/providers/providerRegistry')>()),
  get providerRegistry() {
    return registry;
  },
}));

function createProvider(agentId?: string) {
  return new ElevenLabsAgentsProvider('agent', {
    config: { apiKey: 'secret', agentId, agentConfig: { name: 'Desk', prompt: 'Give advice' } },
  });
}

const root = '/v1/convai/agents/';
function path(request: Request) {
  return new URL(request.url).pathname.replace(root, '');
}

describe('ephemeral ElevenLabs agents', () => {
  const send = mockHttp('ELEVENLABS_');
  let nextId: number;
  const deleteAgent = vi.fn<(request: Request) => Promise<Response>>();
  const simulate = vi.fn<(request: Request) => Promise<Response>>();
  const create = vi.fn<(request: Request) => Promise<Response>>();
  beforeEach(() => {
    registry = new ProviderRegistry(false);
    nextId = 0;
    deleteAgent.mockReset().mockImplementation(async () => new Response(null, { status: 204 }));
    simulate
      .mockReset()
      .mockImplementation(async () =>
        Response.json({ status: 'completed', simulated_conversation: [] }),
      );
    create
      .mockReset()
      .mockImplementation(async () => Response.json({ agent_id: 'owned-' + ++nextId }));
    send.mockImplementation(async (request) => {
      if (request.method === 'DELETE') {
        return deleteAgent(request);
      }
      if (request.method === 'POST' && path(request) === 'create') {
        return create(request);
      }
      if (request.method === 'POST' && path(request).endsWith('/simulate-conversation')) {
        return simulate(request);
      }
      return new Response('unexpected route', { status: 400 });
    });
  });
  afterEach(async () => {
    await registry.shutdownAll();
    vi.restoreAllMocks();
  });

  function deleted() {
    return deleteAgent.mock.calls.map(([request]) => path(request));
  }
  function evaluate(provider: ElevenLabsAgentsProvider) {
    return registry.withEvaluation(() =>
      registry.withProvider(provider, () => provider.callApi('hello')),
    );
  }

  it('creates one agent per instance in an evaluation and releases it before reuse', async () => {
    const first = createProvider();
    await registry.withEvaluation(async () => {
      const results = await Promise.all([
        first.callApi('a'),
        first.callApi('b'),
        createProvider().callApi('c'),
      ]);
      expect(results.map((result) => result.metadata?.agentId)).toEqual([
        'owned-1',
        'owned-1',
        'owned-2',
      ]);
      expect(deleted()).toEqual([]);
    });
    expect(await create.mock.calls[0][0].json()).toMatchObject({
      name: 'Desk',
      conversation_config: { agent: { prompt: { prompt: 'Give advice' } } },
    });
    expect(deleted().sort()).toEqual(['owned-1', 'owned-2']);
    expect((await evaluate(first)).metadata?.agentId).toBe('owned-3');
    expect((await evaluate(createProvider())).metadata?.agentId).toBe('owned-4');
    expect(deleted().slice(2)).toEqual(['owned-3', 'owned-4']);
  });

  it('leaves a supplied agent in place after an evaluation', async () => {
    expect((await evaluate(createProvider('supplied'))).metadata?.agentId).toBe('supplied');
    expect(send).toHaveBeenCalledOnce();
    expect(path(simulate.mock.calls[0][0])).toBe('supplied/simulate-conversation');
  });

  it('lets queued cleanup cancel new callers before sending a create request', async () => {
    const provider = createProvider();
    const calls = [provider.callApi('first'), provider.callApi('second')];
    await Promise.resolve().then(() => provider.cleanup());

    for (const result of await Promise.all(calls)) {
      expect(result.error).toContain('aborted');
    }
    expect(send).not.toHaveBeenCalled();

    expect((await evaluate(provider)).metadata?.agentId).toBe('owned-1');
    expect(create).toHaveBeenCalledOnce();
    expect(deleted()).toEqual(['owned-1']);
  });

  it.each(['creation', 'simulation'] as const)(
    'aborts active %s during cleanup and permits reuse',
    async (stage) => {
      const started = blockNext(stage === 'creation' ? create : simulate);
      const provider = createProvider();
      const pending = provider.callApi('hello');
      const request = await started;
      await provider.cleanup();
      expect(request.signal.aborted).toBe(true);
      expect((await pending).error).toContain('aborted');
      expect(deleted()).toEqual(stage === 'creation' ? [] : ['owned-1']);
      const replacement = stage === 'creation' ? 'owned-1' : 'owned-2';
      expect((await evaluate(provider)).metadata?.agentId).toBe(replacement);
      expect(deleted().at(-1)).toBe(replacement);
    },
  );

  it('starts a fresh creation on immediate retry after caller cancellation', async () => {
    const provider = createProvider();
    const started = blockNext(create);
    const controller = new AbortController();
    const first = provider.callApi('hello', undefined, { abortSignal: controller.signal });
    const request = await started;
    controller.abort();
    expect((await first).error).toContain('aborted');
    expect((await provider.callApi('again')).metadata?.agentId).toBe('owned-1');
    expect(request.signal.aborted).toBe(true);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('cancels only the selected simulation while its sibling uses the same agent', async () => {
    const started = blockNext(simulate);
    const provider = createProvider();
    const controller = new AbortController();
    const first = provider.callApi('first', undefined, { abortSignal: controller.signal });
    const request = await started;
    const second = provider.callApi('second');
    controller.abort();
    expect((await first).error).toContain('aborted');
    expect(request.signal.aborted).toBe(true);
    expect((await second).metadata?.agentId).toBe('owned-1');
    expect(create).toHaveBeenCalledOnce();
  });

  it('retries a failed creation in a later evaluation', async () => {
    create.mockRejectedValueOnce(new Error('request refused'));
    const provider = createProvider();
    expect((await provider.callApi('hello')).error).toContain('request refused');
    expect((await evaluate(provider)).metadata?.agentId).toBe('owned-1');
    expect(deleted()).toEqual(['owned-1']);
  });

  it.each([
    { shutdown: 'shutdownForProcess', recovered: true },
    { shutdown: 'shutdownForProcess', recovered: false },
    { shutdown: 'shutdownAll', recovered: false },
  ] as const)(
    'retries failed idle deletion once at $shutdown (recovered=$recovered)',
    async ({ shutdown, recovered }) => {
      deleteAgent.mockRejectedValueOnce(new Error('unavailable'));
      await evaluate(createProvider());
      expect(deleted()).toEqual(['owned-1']);
      if (!recovered) {
        deleteAgent.mockRejectedValueOnce(new Error('still unavailable'));
      }
      await registry[shutdown]();
      await registry[shutdown]();
      expect(deleted()).toEqual(['owned-1', 'owned-1']);
    },
  );

  it('forgets an agent once the server reports it missing', async () => {
    const provider = createProvider();
    await provider.callApi('hello');
    deleteAgent.mockResolvedValueOnce(new Response('already absent', { status: 404 }));
    await provider.cleanup();
    await provider.cleanup();
    expect(deleted()).toEqual(['owned-1']);
  });

  it('bounds retained deletions by one deadline and retries timed-out agents together', async () => {
    const provider = createProvider();
    await provider.callApi('hello');
    deleteAgent.mockRejectedValueOnce(new Error('ambiguous deletion'));
    await provider.cleanup();
    expect((await provider.callApi('again')).metadata?.agentId).toBe('owned-2');

    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const started = [blockNext(deleteAgent), blockNext(deleteAgent)];
    const pending = provider.cleanup();
    const requests = await Promise.all(started);
    expect(timeout).toHaveBeenCalledExactlyOnceWith(5000);
    deadline.abort();
    await pending;
    expect(requests.every((request) => request.signal.aborted)).toBe(true);
    timeout.mockRestore();
    await provider.cleanup();
    await provider.cleanup();
    expect(deleted()).toEqual(['owned-1', 'owned-1', 'owned-2', 'owned-1', 'owned-2']);
  });
});

import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';

import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { evaluate } from '../../src/evaluator';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { MCPProvider } from '../../src/providers/mcp';
import { ProviderRegistry, providerRegistry } from '../../src/providers/providerRegistry';
import { createDeferred } from '../util/utils';

import type {
  ApiProvider,
  CallApiOptionsParams,
  EvaluateOptions,
  TestCase,
} from '../../src/types/index';

let registry: ProviderRegistry;
const releases: (() => void)[] = [];
const jobs: Promise<unknown>[] = [];
const id = () => 'target';

beforeAll(() => runDbMigrations());
beforeEach(() => {
  registry = new ProviderRegistry(false);
});
afterEach(async () => {
  for (const release of releases.splice(0)) {
    release();
  }
  await Promise.allSettled(jobs.splice(0));
  vi.useRealTimers();
  await providerRegistry.shutdownAll();
  vi.restoreAllMocks();
});

// Release held responses and teardown even if an assertion fails between them.
function heldCall() {
  const started = createDeferred<void>();
  const done = createDeferred<void>();
  releases.push(done.resolve);
  const run = vi.fn(() => {
    started.resolve();
    return done.promise;
  });
  return { run, started: started.promise, finish: done.resolve };
}

function track<T>(call: Promise<T>) {
  jobs.push(call);
  return call;
}

function inEvaluation<T>(run: () => Promise<T>) {
  return track(registry.withEvaluation(run));
}

it.each([true, false])(
  'preserves parent cancellation in nested calls (child signal=%s)',
  async (ownSignal) => {
    const registry = new ProviderRegistry(false);
    const parent = new AbortController();
    const child = ownSignal ? new AbortController().signal : undefined;
    const provider = {
      id: () => 'shared',
      callApi: async () => ({ output: 'ok' }),
      cleanup: vi.fn(),
    };
    await registry.withProvider(
      provider,
      async () => {
        await registry.withProvider(
          provider,
          async () => {
            parent.abort(new Error('parent cancelled'));
            expect(() => registry.throwIfResourceUseAborted()).toThrow('parent cancelled');
          },
          child,
        );
        await expect(registry.useProvider(provider, child)).rejects.toThrow('parent cancelled');
      },
      parent.signal,
    );
  },
);

it.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])(
  'reserves shared resources with borrower first %s and reversed completion %s',
  async (borrowerFirst, reverse) => {
    const registry = new ProviderRegistry(false);
    const provider = {
      id: () => 'shared',
      callApi: async () => ({ output: 'ok' }),
      cleanup: vi.fn(),
      shutdown: vi.fn(async () => {}),
    };
    registry.register(provider);
    const start = (borrow: boolean) => {
      const done = createDeferred<void>();
      const evaluation = registry.withEvaluation(async () => {
        if (borrow) {
          registry.borrowProvider(provider);
        } else {
          registry.ownProvider(provider);
        }
        await done.promise;
        await registry.useProvider(provider);
      });
      return () => {
        done.resolve();
        return evaluation;
      };
    };
    const first = start(borrowerFirst);
    const second = start(!borrowerFirst);
    try {
      await (reverse ? second : first)();
      expect(provider.shutdown).not.toHaveBeenCalled();
    } finally {
      await (reverse ? first : second)();
    }
    expect(provider.cleanup).not.toHaveBeenCalled();
  },
);

it('keeps the registry reusable across nonterminal beforeExit events', async () => {
  const events = new EventEmitter();
  const registry = new ProviderRegistry();
  const resource = { shutdown: vi.fn(async () => {}) };
  for (const round of [1, 2]) {
    vi.stubGlobal('process', events);
    try {
      registry.register(resource);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(events.emit('beforeExit', 0)).toBe(true);
    await vi.waitFor(() => expect(resource.shutdown).toHaveBeenCalledTimes(round));
    await expect(registry.withEvaluation(async () => 'resumed')).resolves.toBe('resumed');
  }
});

it.each(['call', 'borrower', 'transport', 'cleanup'] as const)(
  'keeps terminal shutdown pending until the %s has finished',
  async (last) => {
    const idle = { id, cleanup: vi.fn() };
    await inEvaluation(() => registry.cleanupWhenIdle([idle]));
    const opening = heldCall();
    const pending = {
      call: heldCall(),
      borrower: heldCall(),
      transport: heldCall(),
      cleanup: heldCall(),
    };
    const owned = { id, cleanup: pending.cleanup.run };
    const borrowed = { id, cleanup: vi.fn() };
    const evaluation = inEvaluation(async () => {
      await registry.cleanupWhenIdle([owned]);
      track(
        registry.withProvider(owned, async () => {
          await opening.run();
          registry.register({ shutdown: pending.transport.run });
          await pending.call.run();
        }),
      );
      track(registry.withProvider(borrowed, pending.borrower.run));
      await Promise.all([opening.started, pending.borrower.started]);
    });
    await setImmediate();
    expect(idle.cleanup).toHaveBeenCalledOnce();
    expect(owned.cleanup).not.toHaveBeenCalled();
    await evaluation;
    const finished = vi.fn();
    const shutdown = track(registry.shutdownForProcess().then(finished));
    await pending.cleanup.started;
    opening.finish();
    await pending.transport.started;
    for (const [kind, operation] of Object.entries(pending)) {
      if (kind !== last) {
        operation.finish();
      }
    }
    await setImmediate();
    expect(finished).not.toHaveBeenCalled();
    pending[last].finish();
    await shutdown;
    expect(pending.transport.run).toHaveBeenCalledOnce();
    expect(owned.cleanup).toHaveBeenCalledExactlyOnceWith();
    expect(borrowed.cleanup).not.toHaveBeenCalled();
    expect(idle.cleanup).toHaveBeenCalledOnce();
  },
);

it('drains a second registration during terminal shutdown and rejects new work', async () => {
  const closing = heldCall();
  const resource = {
    shutdown: vi.fn(async () => {
      await closing.run();
      registry.unregister(resource);
    }),
  };
  await registry.shutdownForProcess();
  registry.register(resource);
  await closing.started;
  registry.register(resource);
  const shutdown = track(registry.shutdownForProcess());
  closing.finish();
  await shutdown;
  expect(resource.shutdown).toHaveBeenCalledTimes(2);

  const run = vi.fn();
  await expect(registry.withEvaluation(run)).rejects.toMatchObject({ name: 'AbortError' });
  await expect(registry.withProvider({ id }, run)).rejects.toMatchObject({ name: 'AbortError' });
  expect(run).not.toHaveBeenCalled();
});

it('forces registered shutdown and CLI cleanup while separate idle hooks are held', async () => {
  const idle = heldCall();
  const cli = { id, cleanup: vi.fn(), cleanupAfterEvaluation: idle.run };
  const self = { id, shutdown: vi.fn(), cleanupAfterEvaluation: idle.run };
  const scope = inEvaluation(async () => {
    await registry.cleanupWhenIdle([cli, self]);
    await registry.withProvider(self, async () => registry.register(self));
  });
  await idle.started;
  expect(idle.run).toHaveBeenCalledTimes(2);
  expect(self.shutdown).not.toHaveBeenCalled();
  await registry.shutdownAll();
  expect(self.shutdown).toHaveBeenCalledOnce();
  expect(cli.cleanup).not.toHaveBeenCalled();
  await registry.shutdownForProcess();
  expect(cli.cleanup).toHaveBeenCalledExactlyOnceWith();
  idle.finish();
  await scope;
  expect(self.shutdown).toHaveBeenCalledOnce();
  expect(idle.run).toHaveBeenCalledTimes(2);
});

it('keeps a standalone provider and its lazy resource alive through concurrent evaluation', async () => {
  const call = heldCall();
  const resource = { shutdown: vi.fn() };
  const provider = { id, shutdown: vi.fn() };
  registry.register(provider);
  const solo = track(
    registry.withProvider(provider, () => {
      registry.register(resource);
      return call.run();
    }),
  );
  await call.started;
  await inEvaluation(() => registry.withProvider(provider, async () => {}));
  expect(provider.shutdown).not.toHaveBeenCalled();
  expect(resource.shutdown).not.toHaveBeenCalled();
  call.finish();
  await solo;
  await setImmediate();
  expect(provider.shutdown).toHaveBeenCalledOnce();
  expect(resource.shutdown).toHaveBeenCalledOnce();
});

it('cancels a standalone call and reservation queued on shutdown independently of a sibling', async () => {
  const { provider, close, previous } = await startRegisteredTeardown();
  const abort = new AbortController();
  const reason = new Error('cancelled');
  const stale = vi.fn();
  const live = vi.fn();
  const call = registry.withProvider(provider, stale, abort.signal);
  const reservation = registry.useProvider(provider, abort.signal);
  const sibling = track(registry.withProvider(provider, live));
  abort.abort(reason);
  await Promise.all([expect(call).rejects.toBe(reason), expect(reservation).rejects.toBe(reason)]);
  expect(live).not.toHaveBeenCalled();
  close.finish();
  await Promise.all([sibling, previous]);
  expect(stale).not.toHaveBeenCalled();
  expect(live).toHaveBeenCalledOnce();
  await setImmediate();
  expect(provider.shutdown).toHaveBeenCalledTimes(2);
});

it.each([
  ['provider', 'alone'],
  ['resource', 'alone'],
  ['provider', 'paired'],
  ['resource', 'paired'],
])(
  'cancels acquisition via the %s signal (%s) while a sibling waits for the same resource',
  async (source, mode) => {
    const close = heldCall();
    const resource = { shutdown: close.run };
    const earlier = inEvaluation(async () => registry.register(resource));
    await close.started;
    const abort = new AbortController();
    const peer = mode === 'paired' ? new AbortController().signal : undefined;
    const reason = new Error('step expired');
    const access = inEvaluation(() =>
      registry.withProvider(
        { id },
        async () => {
          await registry.useResource(resource, source === 'resource' ? abort.signal : peer);
          return 'acquired';
        },
        source === 'provider' ? abort.signal : peer,
      ),
    );
    const live = vi.fn();
    const sibling = inEvaluation(async () => {
      await registry.useResource(resource);
      live();
    });
    const other = { shutdown: vi.fn() };
    await inEvaluation(async () => registry.register(other));
    expect(other.shutdown).toHaveBeenCalledOnce();
    abort.abort(reason);
    expect(await Promise.race([access.catch((err) => err), setImmediate()])).toBe(reason);
    expect(live).not.toHaveBeenCalled();
    close.finish();
    await Promise.all([earlier, sibling]);
    expect(live).toHaveBeenCalledOnce();
    expect(resource.shutdown).toHaveBeenCalledOnce();
  },
);

it('releases short nested evaluations independently of an ongoing evaluation', async () => {
  const call = heldCall();
  const owned = { shutdown: vi.fn() };
  const long = inEvaluation(async () => {
    registry.register(owned);
    await call.run();
  });
  await call.started;
  for (const _ of [1, 2]) {
    const short = { shutdown: vi.fn() };
    const provider = { id, cleanup: vi.fn() };
    await inEvaluation(async () => {
      await inEvaluation(async () => {
        await registry.cleanupWhenIdle([provider]);
        await registry.withProvider(provider, async () => registry.register(short));
      });
      expect(short.shutdown).not.toHaveBeenCalled();
      expect(provider.cleanup).not.toHaveBeenCalled();
      await registry.useResource(short);
    });
    expect(short.shutdown).toHaveBeenCalledOnce();
    expect(provider.cleanup).toHaveBeenCalledOnce();
    expect(owned.shutdown).not.toHaveBeenCalled();
  }
  call.finish();
  await long;
  expect(owned.shutdown).toHaveBeenCalledOnce();
});

it.each(['returns', 'attempts another reservation'])(
  'retains early and late resources until the outliving call %s',
  async (outcome) => {
    const close = heldCall();
    const busy = { shutdown: close.run };
    const earlier = inEvaluation(async () => registry.register(busy));
    await close.started;
    const opening = heldCall();
    const response = heldCall();
    const early = { shutdown: vi.fn() };
    const late = { shutdown: vi.fn() };
    const provider = { id, cleanup: vi.fn() };
    let physical!: Promise<string>;
    await inEvaluation(async () => {
      await registry.cleanupWhenIdle([provider]);
      physical = track(
        registry.withProvider(provider, async () => {
          registry.register(early);
          await opening.run();
          registry.register(late);
          await response.run();
          if (outcome !== 'returns') {
            await registry.useResource(busy);
          }
          return 'result';
        }),
      );
      await opening.started;
    });
    opening.finish();
    await response.started;
    const hooks = [provider.cleanup, early.shutdown, late.shutdown];
    for (const hook of hooks) {
      expect(hook).not.toHaveBeenCalled();
    }
    response.finish();
    const settled = await Promise.race([physical.catch((err) => err), setImmediate()]);
    expect(settled).toEqual(
      outcome === 'returns' ? 'result' : expect.objectContaining({ name: 'AbortError' }),
    );
    close.finish();
    await earlier;
    expect(busy.shutdown).toHaveBeenCalledOnce();
    for (const hook of hooks) {
      expect(hook).toHaveBeenCalledOnce();
    }
  },
);

it.each(['owned', 'borrowed'])(
  'blocks reuse of the %s provider through slow cleanup without blocking setup or unrelated work',
  async (ownership) => {
    const idle = heldCall();
    const provider = { id, cleanupAfterEvaluation: idle.run };
    const earlier = inEvaluation(() => registry.cleanupWhenIdle([provider]));
    await idle.started;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const reserved = vi.fn();
    const run = vi.fn();
    const claimed = createDeferred<void>();
    const next = inEvaluation(async () => {
      if (ownership === 'owned') {
        await registry.cleanupWhenIdle([provider]);
      }
      claimed.resolve();
      await Promise.all([
        Promise.resolve(registry.useProvider(provider)).then(reserved),
        registry.withProvider(provider, run),
      ]);
    });
    await claimed.promise;
    const unrelated = { shutdown: vi.fn() };
    await inEvaluation(async () => registry.register(unrelated));
    expect(unrelated.shutdown).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reserved).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    idle.finish();
    await Promise.all([earlier, next]);
    expect(reserved).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
    expect(idle.run).toHaveBeenCalledTimes(ownership === 'owned' ? 2 : 1);
  },
);

it.each(['signal', 'scope'])(
  'abandons a queued call and its setup when the %s ends',
  async (mode) => {
    const release = heldCall();
    const provider = { id, cleanup: release.run };
    const earlier = inEvaluation(() => registry.cleanupWhenIdle([provider]));
    await release.started;
    const run = vi.fn();
    const abort = new AbortController();
    const reason = new Error('step cancelled');
    const waiting = heldCall();
    let attempts!: Promise<unknown[]>;
    const next = inEvaluation(() => {
      attempts = Promise.all([
        registry.withProvider(provider, run, abort.signal).catch((err) => err),
        Promise.resolve(registry.useProvider(provider, abort.signal)).then(run, (err) => err),
      ]);
      return waiting.run();
    });
    await waiting.started;
    if (mode === 'signal') {
      abort.abort(reason);
    } else {
      waiting.finish();
    }
    const errors = await Promise.race([attempts, setImmediate().then(() => undefined)]);
    if (mode === 'signal') {
      expect(errors?.[0]).toBe(reason);
      expect(errors?.[1]).toBe(reason);
    } else {
      expect(errors).toMatchObject([{ name: 'AbortError' }, { name: 'AbortError' }]);
    }
    waiting.finish();
    release.finish();
    await Promise.all([earlier, next]);
    expect(run).not.toHaveBeenCalled();
  },
);

it('drops CLI cleanup ownership if setup fails before a preceding teardown finishes', async () => {
  const release = heldCall();
  const provider = { id, cleanup: release.run };
  const earlier = inEvaluation(() => registry.cleanupWhenIdle([provider]));
  await release.started;
  const failure = new Error('setup failed');
  await expect(
    inEvaluation(async () => {
      await registry.cleanupWhenIdle([provider]);
      throw failure;
    }),
  ).rejects.toBe(failure);
  release.finish();
  await earlier;
  await registry.shutdownForProcess();
  expect(provider.cleanup).toHaveBeenCalledExactlyOnceWith();
});

it('delegates CLI cleanup to self-registered shutdown or its separate idle hook', async () => {
  const legacy = { id, cleanup: vi.fn() };
  const aware = { id, cleanup: vi.fn(), cleanupAfterEvaluation: vi.fn() };
  const registered = {
    id,
    cleanup: vi.fn(),
    shutdown: vi.fn(async () => {
      registered.cleanup();
      registry.unregister(registered);
    }),
  };
  const idle = { id, cleanup: vi.fn(), cleanupAfterEvaluation: vi.fn(), shutdown: vi.fn() };
  registry.register(registered);
  registry.register(idle);
  await inEvaluation(async () => {
    await registry.cleanupWhenIdle([legacy, aware, registered, idle]);
    await registry.withProvider(registered, async () => {});
    await registry.withProvider(idle, async () => {});
  });
  expect(legacy.cleanup).toHaveBeenCalledExactlyOnceWith();
  expect(registered.shutdown).toHaveBeenCalledOnce();
  expect(registered.cleanup).toHaveBeenCalledExactlyOnceWith();
  for (const { cleanup, cleanupAfterEvaluation } of [aware, idle]) {
    expect(cleanup).not.toHaveBeenCalled();
    expect(cleanupAfterEvaluation).toHaveBeenCalledExactlyOnceWith({
      reason: 'evaluation-complete',
    });
  }
  expect(idle.shutdown).not.toHaveBeenCalled();
  await registry.shutdownAll();
  expect(idle.shutdown).toHaveBeenCalledOnce();
  expect(idle.cleanupAfterEvaluation).toHaveBeenCalledOnce();
});

it('reports setup failure even when an owned provider stalls during teardown', async () => {
  const done = heldCall();
  const failed = new Error('setup failed');
  await expect(
    registry.withEvaluation(async () => {
      registry.ownProvider({ id, cleanup: done.run });
      throw failed;
    }),
  ).rejects.toBe(failed);
  expect(done.run).toHaveBeenCalledOnce();
  done.finish();
});

it('keeps delegates alive when a cancelled evaluation returns before its strategy settles', async () => {
  const registry = new ProviderRegistry(false);
  const gate = createDeferred<void>();
  const delegate = { id: () => 'delegate', cleanup: vi.fn() };
  await registry.withEvaluation(async () => {
    registry.ownProvider(delegate);
    void registry.withProvider({ id: () => 'strategy' }, () => gate.promise);
  });
  expect(delegate.cleanup).not.toHaveBeenCalled();
  gate.resolve();
  await vi.waitFor(() => expect(delegate.cleanup).toHaveBeenCalledOnce());
});

async function startRegisteredTeardown() {
  const close = heldCall();
  const provider = {
    id,
    cleanup: vi.fn(),
    shutdown: vi.fn(async () => {
      await close.run();
      provider.cleanup();
      registry.unregister(provider);
    }),
  };
  registry.register(provider);
  const previous = inEvaluation(() => registry.withProvider(provider, async () => {}));
  await close.started;
  return { provider, close, previous };
}

it('does not restore a registration if the queued reuse is canceled', async () => {
  const { provider, close, previous } = await startRegisteredTeardown();
  const abort = new AbortController();
  const reason = new Error('cancel queued reuse');
  const skipped = vi.fn();
  const queued = inEvaluation(() => registry.withProvider(provider, skipped, abort.signal));
  abort.abort(reason);
  await expect(queued).rejects.toBe(reason);
  close.finish();
  await previous;
  await registry.shutdownAll();
  expect(skipped).not.toHaveBeenCalled();
  expect(provider.shutdown).toHaveBeenCalledOnce();
});

it('waits for teardown before restoring a queued reuse for forced shutdown', async () => {
  const { provider, close, previous } = await startRegisteredTeardown();
  const call = heldCall();
  const live = inEvaluation(async () => {
    await registry.cleanupWhenIdle([provider]);
    await registry.withProvider(provider, call.run);
  });
  await setImmediate();
  expect(call.run).not.toHaveBeenCalled();
  close.finish();
  await previous;
  await call.started;
  expect(provider.cleanup).toHaveBeenCalledOnce();
  await registry.shutdownAll();
  expect(provider.shutdown).toHaveBeenCalledTimes(2);
  expect(provider.cleanup).toHaveBeenCalledTimes(2);
  call.finish();
  await live;
  expect(provider.cleanup).toHaveBeenCalledTimes(2);
});

function evaluatePrompt(
  providers: ApiProvider[],
  raw: string,
  options: EvaluateOptions = {},
  test: TestCase = {},
) {
  const prompts = [{ raw, label: raw }];
  const suite = { providers, prompts, tests: [test] };
  return track(Eval.create({}, prompts).then((record) => evaluate(suite, record, options)));
}

it('aborts evaluation setup at its deadline while earlier provider cleanup is held', async () => {
  const close = heldCall();
  const provider = {
    id,
    callApi: vi.fn(async () => ({ output: 'should not start' })),
    cleanupAfterEvaluation: close.run,
  } satisfies ApiProvider;
  const prompts = [{ raw: 'ping', label: 'ping' }];
  const record = await Eval.create({}, prompts);
  const previous = track(
    providerRegistry.withEvaluation(() => providerRegistry.cleanupWhenIdle([provider])),
  );
  await close.started;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const run = track(
    evaluate({ providers: [provider], prompts, tests: [{}] }, record, { maxEvalTimeMs: 100 }),
  );
  const rejection = expect(run).rejects.toMatchObject({ name: 'AbortError' });
  await vi.advanceTimersByTimeAsync(100);
  await rejection;
  expect(provider.callApi).not.toHaveBeenCalled();
  close.finish();
  await previous;
  await setImmediate();
  expect(provider.callApi).not.toHaveBeenCalled();
});

it('holds the underlying MCP target until its timed-out redteam wrapper drains', async () => {
  const response = heldCall();
  const target = new MCPProvider({ config: { enabled: false } });
  const tools = vi.spyOn(target, 'getAvailableTools').mockResolvedValue([]);
  let signal: AbortSignal | undefined;
  vi.spyOn(target, 'callApi').mockImplementation(async (_prompt, _context, options) => {
    signal = options?.abortSignal;
    await response.run();
    signal?.throwIfAborted();
    return { output: 'answer' };
  });
  const cleanup = vi.spyOn(target, 'cleanup');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const run = track(
    providerRegistry.withEvaluation(async () => {
      await providerRegistry.cleanupWhenIdle([target]);
      return evaluatePrompt(
        [target],
        'ping',
        { timeoutMs: 3000 },
        { metadata: { pluginId: 'custom' } },
      );
    }),
  );
  await response.started;
  expect(tools).toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3000);
  await run;
  expect(signal?.aborted).toBe(true);
  expect(cleanup).not.toHaveBeenCalled();
  response.finish();
  await setImmediate();
  expect(cleanup).toHaveBeenCalledOnce();
});

it('closes a constructor-registered provider after each programmatic evaluation', async () => {
  const provider = {
    id,
    callApi: async (prompt: string) => ({ output: prompt }),
    shutdown: vi.fn(async () => providerRegistry.unregister(provider)),
  };
  providerRegistry.register(provider);
  for (const [i, input] of ['first', 'second'].entries()) {
    const result = await evaluatePrompt([provider], input);
    expect(await result.getResults()).toMatchObject([
      { success: true, response: { output: input } },
    ]);
    expect(provider.shutdown).toHaveBeenCalledTimes(i + 1);
  }
});

it.each([
  ['succeeded', { success: true, response: { output: 'target first' } }],
  ['failed', { success: false, error: expect.stringContaining('target failed') }],
  ['aborted', { success: false, error: expect.stringContaining('user aborted') }],
] as const)(
  'keeps active and reserved targets live after a concurrent evaluation has %s',
  async (outcome, expected) => {
    const lazy = { shutdown: vi.fn() };
    const sibling = heldCall();
    const shared = heldCall();
    const separate = heldCall();
    const abort = new AbortController();
    function target(label: string, pending: ReturnType<typeof heldCall>) {
      let closed = false;
      const provider = {
        id,
        label,
        shutdown: vi.fn(async () => {
          closed = true;
        }),
        async callApi(input: string, _context: unknown, options?: CallApiOptionsParams) {
          providerRegistry.register(provider);
          if (input === 'first') {
            providerRegistry.register(lazy);
          }
          await (input === 'first' ? sibling : pending).run();
          options?.abortSignal?.throwIfAborted();
          if (input === 'first' && outcome === 'failed') {
            throw new Error('target failed');
          }
          if (closed) {
            throw new Error('closed mid-request');
          }
          return { output: label + ' ' + input };
        },
      };
      return provider;
    }
    const primary = target('target', shared);
    const slow = target('blocker', separate);
    // This evaluation selects both targets before its first call. Its second
    // target acquires a transport lazily in another evaluation.
    const queued = evaluatePrompt([slow, primary], 'reserved', { maxConcurrency: 1 });
    await separate.started;
    const active = evaluatePrompt([primary], 'shared');
    await shared.started;
    const first = evaluatePrompt([primary], 'first', { abortSignal: abort.signal });
    await sibling.started;
    if (outcome === 'aborted') {
      abort.abort(new Error('user aborted'));
    }
    sibling.finish();
    expect(await (await first).getResults()).toMatchObject([expected]);
    shared.finish();
    expect(await (await active).getResults()).toMatchObject([
      { success: true, response: { output: 'target shared' } },
    ]);
    expect(lazy.shutdown).not.toHaveBeenCalled();
    separate.finish();
    const rows = await (await queued).getResults();
    expect(rows.sort((a, b) => a.promptIdx - b.promptIdx)).toMatchObject([
      { success: true, response: { output: 'blocker reserved' } },
      { success: true, response: { output: 'target reserved' } },
    ]);
    expect(primary.shutdown).toHaveBeenCalledOnce();
    expect(lazy.shutdown).toHaveBeenCalledOnce();
    expect(slow.shutdown).toHaveBeenCalledOnce();
  },
);

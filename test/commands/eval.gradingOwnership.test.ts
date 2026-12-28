import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import chokidar from 'chokidar';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { evaluateWithSource } from '../../src/evaluate';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { doEval } from '../../src/node/doEval';
import { setDefaultCompletionProviders } from '../../src/providers/defaults';
import * as loader from '../../src/providers/index';
import { providerRegistry } from '../../src/providers/providerRegistry';
import * as cloud from '../../src/util/cloud';
import * as configLoader from '../../src/util/config/default';
import { createMockProvider } from '../factories/provider';
import { createDeferred } from '../util/utils';

import type {
  ApiProvider,
  Assertion,
  EvaluateTestSuite,
  UnifiedConfig,
} from '../../src/types/index';

const options = { maxConcurrency: 1, cache: false, showProgressBar: false };
const rubric: Assertion = { type: 'llm-rubric', value: 'the answer is correct' };
const success = { output: '{"pass":true,"score":1,"reason":"correct"}' };
let releases: (() => void)[];
let pending: Promise<unknown>[];

beforeEach(() => {
  pending = [];
  releases = [];
  vi.stubEnv('OPENAI_API_KEY', 'test-default-key');
});
afterEach(async () => {
  for (const release of releases) {
    release();
  }
  await Promise.allSettled(pending);
  vi.useRealTimers();
  await setDefaultCompletionProviders(undefined as unknown as ApiProvider);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function track<T>(promise: Promise<T>) {
  pending.push(promise);
  void promise.catch(() => {});
  return promise;
}

function barrier() {
  const reached = createDeferred<void>();
  const released = createDeferred<void>();
  releases.push(released.resolve);
  return {
    enter: () => {
      reached.resolve();
      return released.promise;
    },
    release: released.resolve,
    wait: (task: Promise<unknown>) =>
      Promise.race([
        reached.promise,
        task.then(() => {
          throw new Error('evaluation finished before reaching the barrier');
        }),
      ]),
  };
}

function suite(provider: ApiProvider, prompt = 'owner') {
  return { providers: [provider], prompts: [prompt], tests: [{ vars: {} }] };
}

// Construct the shared singleton through a file provider. An instance supplied
// directly belongs to the caller and does not transfer cleanup to the CLI.
function fileConfig(config: EvaluateTestSuite) {
  return {
    ...config,
    providers: [config.providers].flat().map((provider) => ({
      id: path.resolve('test/fixtures/providers/cleanup-provider.mjs'),
      config: { create: () => provider },
    })),
  } as Partial<UnifiedConfig>;
}

function command(config: EvaluateTestSuite) {
  return track(doEval({ write: false, table: false }, fileConfig(config), undefined, options));
}

it('expires a public evaluation while another run is shutting down its provider', async ({
  onTestFinished,
}) => {
  const cleanup = barrier();
  const provider = { ...createMockProvider(), shutdown: vi.fn(cleanup.enter) };
  providerRegistry.register(provider);
  onTestFinished(() => providerRegistry.unregister(provider));
  const first = track(evaluateWithSource(suite(provider), options));
  await cleanup.wait(first);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const second = track(
    evaluateWithSource(suite(provider, 'second'), { ...options, maxEvalTimeMs: 50 }),
  );
  const rejected = vi.fn();
  void second.catch(rejected);
  await vi.advanceTimersByTimeAsync(49);
  expect(rejected).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ name: 'AbortError' }));
  cleanup.release();
  await first;
  expect(provider.callApi).toHaveBeenCalledOnce();
  expect(provider.shutdown).toHaveBeenCalledOnce();
});

it('makes concurrent default grade calls wait for a rejected earlier cleanup', async () => {
  const cleanup = barrier();
  const order: string[] = [];
  const shared = createMockProvider({
    id: 'grader',
    callApi: async (prompt) => {
      order.push(prompt === 'owner' ? 'owner' : 'grade');
      return success;
    },
    cleanup: async () => {
      await cleanup.enter();
      order.push('shutdown');
      throw new Error('cleanup failed');
    },
  });
  const owner = command(suite(shared));
  await cleanup.wait(owner);
  await setDefaultCompletionProviders(shared);
  const reserve = vi.spyOn(providerRegistry, 'withProvider');
  const borrower = track(
    evaluate(
      {
        providers: [createMockProvider()],
        prompts: [{ raw: 'test', label: 'test' }],
        tests: [{ assert: [rubric] }, { assert: [rubric] }],
      },
      new Eval({}),
      { maxConcurrency: 2 },
    ),
  );
  await vi.waitFor(() =>
    expect(reserve.mock.calls.filter(([provider]) => provider === shared)).toHaveLength(2),
  );
  expect(order).toEqual(['owner']);
  cleanup.release();
  await owner;
  expect((await borrower).getStats().successes).toBe(2);
  expect(order).toEqual(['owner', 'shutdown', 'grade', 'grade']);
});

it.each([false, true])(
  'holds a resolved CLI target during its next setup, including failure=%s',
  async (fail) => {
    const call = barrier();
    const setup = barrier();
    const provider = createMockProvider({ cleanup: true });
    provider.callApi.mockImplementationOnce(async () => {
      await call.enter();
      return { output: 'owner' };
    });
    const owner = command(suite(provider));
    await call.wait(owner);
    const failure = new Error('permission denied');
    vi.spyOn(cloud, 'checkCloudPermissions').mockImplementation(async () => {
      await setup.enter();
      if (fail) {
        throw failure;
      }
    });
    const grader = createMockProvider({ id: 'borrowed', cleanup: true, response: success });
    const borrower = command({
      ...suite(provider, 'second'),
      defaultTest: { assert: [{ ...rubric, provider: grader }] },
    });
    await setup.wait(borrower);
    call.release();
    expect((await owner).getStats().successes).toBe(1);
    expect(provider.cleanup).not.toHaveBeenCalled();
    setup.release();
    if (fail) {
      await expect(borrower).rejects.toBe(failure);
    } else {
      expect((await borrower).getStats().successes).toBe(1);
    }
    expect(provider.callApi.mock.calls.map(([prompt]) => prompt)).toEqual(
      fail ? ['owner'] : ['owner', 'second'],
    );
    expect(provider.cleanup).toHaveBeenCalledOnce();
    expect(grader.cleanup).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  'protects a process resource during public loading when another run fails, including load failure=%s',
  async (fail) => {
    const setup = barrier();
    const failure = new Error('provider failed during setup');
    const provider = createMockProvider();
    const resource = {
      shutdown: vi.fn(async () => {
        if (fail) {
          throw new Error('shutdown failed');
        }
      }),
    };
    vi.spyOn(loader, 'loadApiProviders').mockImplementationOnce(async () => {
      providerRegistry.register(resource);
      await setup.enter();
      if (fail) {
        throw failure;
      }
      return [provider];
    });
    const loading = track(evaluateWithSource(suite(provider), options));
    try {
      await setup.wait(loading);
      const denied = new Error('permission denied');
      vi.spyOn(cloud, 'checkCloudPermissions').mockRejectedValue(denied);
      await expect(command(suite(createMockProvider()))).rejects.toBe(denied);
      expect(resource.shutdown).not.toHaveBeenCalled();
      setup.release();
      if (fail) {
        await expect(loading).rejects.toBe(failure);
      } else {
        expect((await loading).getStats().successes).toBe(1);
      }
      expect(resource.shutdown).toHaveBeenCalledOnce();
    } finally {
      setup.release();
      await Promise.allSettled([loading]);
      providerRegistry.unregister(resource);
    }
  },
);

it.each(['public default', 'direct failure', 'public abort'])(
  'retains the CLI target while it is also the grader for %s',
  async (mode) => {
    const target = barrier();
    const judge = barrier();
    const controller = new AbortController();
    const provider = createMockProvider({
      id: 'shared',
      cleanup: true,
      callApi: async (prompt) => {
        if (prompt === 'owner') {
          await target.enter();
          return { output: 'ok' };
        }
        await judge.enter();
        controller.signal.throwIfAborted();
        if (mode === 'direct failure') {
          throw new Error('grader unavailable');
        }
        return success;
      },
    });
    const owner = command(suite(provider));
    await target.wait(owner);
    if (mode === 'public default') {
      await setDefaultCompletionProviders(provider);
    }
    const tests = [{ assert: [rubric], options: mode === 'public default' ? {} : { provider } }];
    const other = createMockProvider({ id: 'other' });
    const borrower = track(
      mode === 'direct failure'
        ? evaluate(
            { providers: [other], tests, prompts: [{ raw: 'second', label: 'second' }] },
            new Eval({}),
            options,
          )
        : evaluateWithSource(
            { ...suite(other, 'second'), tests },
            { ...options, abortSignal: controller.signal },
          ),
    );
    await judge.wait(borrower);
    target.release();
    expect((await owner).results).toMatchObject([{ success: true, response: { output: 'ok' } }]);
    expect(provider.cleanup).not.toHaveBeenCalled();
    if (mode === 'public abort') {
      controller.abort(new Error('caller stopped'));
    }
    judge.release();
    const results = (await borrower).results;
    if (mode === 'public default') {
      expect(results).toMatchObject([{ success: true }]);
    } else {
      expect(results).toMatchObject([
        {
          success: false,
          error: expect.stringContaining(
            mode === 'direct failure' ? 'grader unavailable' : 'caller stopped',
          ),
        },
      ]);
    }
    expect(provider.cleanup).toHaveBeenCalledOnce();
  },
);

it('owns the provider and output until the last overlapping watch rerun completes', async ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'promptfoo-shared-watch-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const output = path.join(dir, 'results.json');
  const watcher = new EventEmitter();
  vi.spyOn(chokidar, 'watch').mockReturnValue(watcher as ReturnType<typeof chokidar.watch>);
  const a = barrier();
  const b = barrier();
  const calls: Record<string, ReturnType<typeof barrier>> = { A: a, B: b };
  const provider = createMockProvider({
    id: 'shared',
    cleanup: true,
    callApi: async (prompt) => {
      if (prompt === 'initial' || calls[prompt]) {
        await calls[prompt]?.enter();
        return { output: prompt };
      }
      return success;
    },
  });
  const config = {
    ...suite(provider, 'initial'),
    defaultTest: { options: { provider }, assert: [rubric] },
    outputPath: output,
  };
  const file = path.join(dir, 'config.yaml');
  vi.spyOn(configLoader, 'loadDefaultConfig').mockResolvedValue({
    defaultConfig: fileConfig(config),
    defaultConfigPath: file,
  });
  const initial = await doEval({ watch: true, write: false }, fileConfig(config), file, options);
  expect(initial.getStats().successes).toBe(1);
  const callback = watcher.listeners('change')[0];
  const rerun = async () => callback(file);
  config.prompts[0] = 'A';
  const first = track(rerun());
  await a.wait(first);
  config.prompts[0] = 'B';
  const second = track(rerun());
  await b.wait(second);
  a.release();
  await first;
  const rows = () => JSON.parse(readFileSync(output, 'utf8')).results.results;
  expect(rows()).toMatchObject([{ response: { output: 'A' }, success: true }]);
  expect(provider.cleanup).toHaveBeenCalledOnce();
  b.release();
  await second;
  expect(rows()).toMatchObject([{ response: { output: 'B' }, success: true }]);
  expect(provider.cleanup).toHaveBeenCalledTimes(2);
});

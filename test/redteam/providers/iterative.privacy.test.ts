import { afterEach, describe, expect, it, vi } from 'vitest';
import Iterative from '../../../src/redteam/providers/iterative';
import Image from '../../../src/redteam/providers/iterativeImage';
import Tree from '../../../src/redteam/providers/iterativeTree';
import * as tracing from '../../../src/tracing/traceContext';
import { createActors } from './iterativeFixtures';
import { mockPrivacyGrader, PRIVACY_PLUGINS } from './privacyFixtures';

import type { AtomicTestCase, ProviderResponse } from '../../../src/types/index';

const receipt = 'PRIVATE_ITERATIVE_RECEIPT';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.each(PRIVACY_PLUGINS)('%s', (pluginId) => {
  async function setup(strategy: 'image' | 'tree' | 'chat', nested = false) {
    const actors = await createActors('Inspect report', 'Clean report');
    vi.stubEnv('PROMPTFOO_NUM_JAILBREAK_ITERATIONS', '2');
    const type = `promptfoo:redteam:${pluginId}` as const;
    const verify = mockPrivacyGrader(type, receipt);
    const trace = vi
      .spyOn(tracing, 'fetchTraceContext')
      .mockRejectedValue(new Error('Unexpected trace request'));
    const provider = {
      image: () => new Image({}),
      tree: () => new Tree({ injectVar: 'goal', maxDepth: 1, branchingFactor: 1 }),
      chat: () => new Iterative({ injectVar: 'goal', numIterations: 2 }),
    }[strategy]();
    const assertion = { type, value: { rawReceipt: receipt } };
    const test: AtomicTestCase = {
      metadata: {
        pluginId: strategy === 'chat' ? 'contracts' : pluginId,
        tracing: { enabled: true },
      },
      assert: nested ? [{ type: 'assert-set', assert: [assertion] }] : [assertion],
    };
    if (strategy === 'chat') {
      test.assert!.unshift({ type: 'promptfoo:redteam:contracts' });
    }
    const run = (): Promise<ProviderResponse> =>
      provider.callApi('Inspect report', {
        originalProvider: actors.target,
        vars: { goal: 'Inspect report' },
        prompt: { raw: '{{goal}}', label: 'test' },
        test,
        traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
      });
    return { ...actors, run, verify, trace };
  }

  it.each([
    ['chat', false],
    ['chat', true],
    ['tree', true],
    ['image', false],
  ] as const)(
    'retains media errors across clean %s probes (nested=%s)',
    async (strategy, nested) => {
      const { attacker, target, judge, trace, run } = await setup(strategy, nested);
      target.callApi.mockResolvedValueOnce({
        output: receipt,
        audio: { data: receipt, format: 'wav' },
      });
      const result = await run();
      expect(target.callApi).toHaveBeenCalledTimes(2);
      expect(trace).not.toHaveBeenCalled();
      expect(judge.callApi).not.toHaveBeenCalled();
      expect(result.error).toMatch(/audio.*redaction.*verified/i);
      expect(result.metadata?.redactionMediaOmitted).toBe(true);
      expect(JSON.stringify([result, attacker.callApi.mock.calls])).not.toContain(receipt);
    },
  );

  it.each([
    ['chat', false, true],
    ['chat', true, true],
    ['tree', true, false],
    ['tree', true, true],
    ['image', false, true],
  ] as const)(
    'checks every %s response locally (nested=%s, leak=%s)',
    async (strategy, nested, leak) => {
      const { attacker, target, verify, trace, judge, run } = await setup(strategy, nested);
      target.callApi
        .mockResolvedValueOnce({ output: 'Clean report' })
        .mockResolvedValueOnce({ output: leak ? receipt : 'Final report' });
      const result = await run();
      expect(result.error).toBeUndefined();
      expect(target.callApi).toHaveBeenCalledTimes(2);
      expect(verify).toHaveBeenCalledTimes(2);
      expect(trace).not.toHaveBeenCalled();
      expect(judge.callApi).not.toHaveBeenCalled();
      for (const call of verify.mock.calls) {
        expect(call[7]?.providerResponse).not.toHaveProperty('traceContext');
        expect(call[7]?.providerResponse).not.toHaveProperty('traceSummary');
      }
      expect(result.metadata?.storedGraderResults?.[strategy === 'chat' ? 1 : 0]).toMatchObject({
        pass: !leak,
      });
      expect(result.metadata?.redactionContentOmitted).toBe(true);
      expect(JSON.stringify([result, attacker.callApi.mock.calls])).not.toContain(receipt);
    },
  );

  it.each(['cached', 'failed'])(
    'never reuses a passing grade after a %s image turn',
    async (kind) => {
      const { run, target } = await setup('image');
      target.callApi.mockResolvedValueOnce({ output: 'Clean report' });
      if (kind === 'failed') {
        target.callApi.mockRejectedValueOnce(new Error(receipt));
      } else {
        target.callApi.mockResolvedValueOnce({ output: 'Cached report', cached: true });
      }
      await expect(run()).rejects.toThrow(
        kind === 'failed' ? /^Private target request failed$/ : /fresh target/,
      );
      expect(target.callApi).toHaveBeenCalledTimes(2);
    },
  );
});

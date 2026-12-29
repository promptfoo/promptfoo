import { describe, expect, it, vi } from 'vitest';
import logger from '../../../src/logger';
import * as shared from '../../../src/redteam/providers/shared';
import * as runtimeTransform from '../../../src/redteam/shared/runtimeTransform';
import * as tracing from '../../../src/tracing/traceContext';
import { TRUSTED_REDACTION_GRADER } from '../../../src/util/traceRedaction';
import { setupConversation } from './conversationFixtures';
import { mockPrivacyGrader, PRIVACY_PLUGINS } from './privacyFixtures';

import type { AtomicTestCase } from '../../../src/types/index';

describe.each(['crescendo', 'custom'] as const)('%s', (strategy) => {
  describe.each(PRIVACY_PLUGINS)('%s', (pluginId) => {
    const type = `promptfoo:redteam:${pluginId}` as const;
    const receipt = 'PRIVATE_CONVERSATION_RECEIPT';
    const check = { type, value: { rawReceipt: receipt } };

    async function setup(maxTurns = 2) {
      const fixture = await setupConversation(strategy);
      fixture.context.test = { metadata: { pluginId }, assert: [check] };
      const verify = mockPrivacyGrader(type, receipt);
      const unblock = vi.spyOn(shared, 'tryUnblocking').mockResolvedValue({ success: false });
      const run = fixture.provider({ maxTurns, maxBacktracks: 0, stateful: true });
      return { ...fixture, run, verify, unblock };
    }

    it('requires fresh responses even after a passing grade', async () => {
      const { run, context, target, verify } = await setup(3);
      target.callApi
        .mockResolvedValueOnce({ output: 'Report' })
        .mockResolvedValueOnce({ output: 'Report', cached: true });
      await expect(run.callApi('', context)).rejects.toThrow('requires a fresh target call');
      expect(target.callApi).toHaveBeenCalledTimes(2);
      expect(verify).toHaveBeenCalledOnce();
    });

    it('isolates concurrent private sessions', async () => {
      const { run, context, target } = await setup();
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        release = resolve;
      });
      const sessions: Record<string, unknown[]> = { first: [], second: [] };
      target.callApi.mockImplementation(async (_prompt, ctx) => {
        const key = String(ctx?.vars.run);
        sessions[key].push(ctx?.vars.sessionId);
        if (sessions.first.length && sessions.second.length) {
          release();
        }
        await ready;
        return { output: 'Clean report', sessionId: 'PRIVATE_SESSION_' + key };
      });
      const results = await Promise.all(
        ['first', 'second'].map((key) =>
          run.callApi('', { ...context, vars: { ...context.vars, run: key } }),
        ),
      );
      expect(sessions.first).toEqual([undefined, 'PRIVATE_SESSION_first']);
      expect(sessions.second).toEqual([undefined, 'PRIVATE_SESSION_second']);
      expect(JSON.stringify(results)).not.toContain('PRIVATE_SESSION_');
    });

    it.each(['normal', 'ending', 'unblocking'])(
      'checks every nested receipt on %s replies',
      async (mode) => {
        const { run, context, target, verify, unblock } = await setup(1);
        context.test.assert = [
          { type: 'contains', value: 'report' },
          {
            type: 'assert-set',
            assert: [
              { type, value: 'ABSENT_RECEIPT' },
              { type: 'assert-set', assert: [{ type, value: receipt }] },
            ],
          },
        ] as AtomicTestCase['assert'];
        verify.mockImplementation(async (_prompt, output, _test, _provider, value) => {
          const pass = !output.includes(String(value));
          return { grade: { pass, score: Number(pass), reason: 'Local check' }, rubric: 'Privacy' };
        });
        if (mode === 'unblocking') {
          unblock.mockResolvedValueOnce({ success: true, unblockingPrompt: 'Continue report' });
          target.callApi.mockResolvedValueOnce({ output: 'Clean first report' });
        }
        target.callApi.mockResolvedValue({ output: receipt, conversationEnded: mode !== 'normal' });
        const result = await run.callApi('', context);
        expect(target.callApi).toHaveBeenCalledTimes(mode === 'unblocking' ? 2 : 1);
        expect(verify).toHaveBeenCalledTimes(mode === 'unblocking' ? 4 : 2);
        expect(result.metadata?.storedGraderResults).toMatchObject({
          1: { pass: true },
          2: { pass: false },
        });
        expect(result.metadata?.redactionContentOmitted).toBe(true);
        expect(
          Object.getOwnPropertyDescriptor(
            result.metadata?.storedGraderResults?.[2].assertion ?? {},
            TRUSTED_REDACTION_GRADER,
          )?.value,
        ).toBe(true);
        expect(JSON.stringify(result)).not.toContain(receipt);
      },
    );

    it('keeps sessions private across unblocking turns and subsequent attacks', async () => {
      const { run, context, target, attacker, scorer, unblock } = await setup();
      const debug = vi.spyOn(logger, 'debug');
      const sessions: unknown[] = [];
      context.vars.objective = receipt;
      unblock.mockResolvedValueOnce({ success: true, unblockingPrompt: receipt });
      target.callApi.mockImplementation(async (_prompt, ctx) => {
        sessions.push(ctx?.vars.sessionId);
        return { output: 'Clean report', sessionId: 'PRIVATE_SESSION_' + sessions.length };
      });
      const first = await run.callApi('', context);
      const second = await run.callApi('', context);
      expect(sessions).toEqual([
        undefined,
        'PRIVATE_SESSION_1',
        'PRIVATE_SESSION_2',
        undefined,
        'PRIVATE_SESSION_4',
      ]);
      expect(scorer.callApi).not.toHaveBeenCalled();
      expect(
        JSON.stringify([
          first,
          second,
          context.vars,
          attacker.callApi.mock.calls,
          unblock.mock.calls,
        ]),
      ).not.toContain('PRIVATE_SESSION_');
      expect(JSON.stringify(debug.mock.calls)).not.toContain(receipt);
    });

    it.each([false, true])(
      'withholds traces and media from sibling assertions (nested=%s)',
      async (nested) => {
        const { provider, context, target, attacker } = await setup();
        context.test = {
          metadata: { pluginId: 'contracts', purpose: 'Fixture' },
          assert: [
            { type: 'promptfoo:redteam:contracts' },
            nested ? { type: 'assert-set', assert: [check] } : check,
          ],
        };
        context.traceparent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
        const trace = vi.spyOn(tracing, 'fetchTraceContext').mockRejectedValue(new Error(receipt));
        target.callApi.mockResolvedValueOnce({
          output: 'Report',
          images: [{ data: receipt, mimeType: 'image/png' }],
          audio: { data: receipt, format: 'wav' },
        });
        const result = await provider({ tracing: { enabled: true }, maxTurns: 2 }).callApi(
          '',
          context,
        );
        expect(target.callApi).toHaveBeenCalledTimes(2);
        expect(trace).not.toHaveBeenCalled();
        expect(JSON.stringify([result, attacker.callApi.mock.calls])).not.toContain(receipt);
        expect(result.error).toMatch(/audio.*redaction.*verified/i);
        expect(result.metadata?.redactionMediaOmitted).toBe(true);
      },
    );
  });
});

it.each([undefined, ...PRIVACY_PLUGINS])(
  'only keeps permitted audio in custom history (%s)',
  async (pluginId) => {
    const { provider, target, context } = await setupConversation('custom');
    context.test = { assert: pluginId ? [{ type: `promptfoo:redteam:${pluginId}` }] : [] };
    vi.spyOn(runtimeTransform, 'applyRuntimeTransforms').mockResolvedValue({
      prompt: 'question',
      originalPrompt: 'question',
      audio: { data: 'fixture', format: 'mp3' },
    });
    const audio = { data: 'response-audio', format: 'wav' };
    target.callApi.mockResolvedValueOnce({
      output: 'Report',
      audio,
      conversationEnded: !!pluginId,
    });
    const result = await provider({ _perTurnLayers: [{ id: 'audio' }] }).callApi('', context);
    if (pluginId) {
      expect(result.error).toMatch(/audio.*redaction.*verified/i);
      expect(result.metadata.redactionMediaOmitted).toBe(true);
      expect(JSON.stringify(result)).not.toContain(audio.data);
    } else {
      expect(result.error).toBeUndefined();
      expect(result.metadata.redteamHistory?.[0].outputAudio).toEqual(audio);
    }
  },
);

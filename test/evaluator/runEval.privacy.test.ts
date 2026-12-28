import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache } from '../../src/cache';
import { runEval } from '../../src/evaluator';
import logger from '../../src/logger';
import { PromptfooSimulatedUserProvider } from '../../src/providers/promptfoo';
import { SequenceProvider } from '../../src/providers/sequence';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { RedteamGraderBase } from '../../src/redteam/plugins/base';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import { type ApiProvider, ResultFailureReason } from '../../src/types/index';
import { TokenUsageTracker } from '../../src/util/tokenUsage';
import { TRUSTED_REDACTION_GRADER } from '../../src/util/traceRedaction';

const createInitialRunOptions = () => ({
  delay: 0,
  testIdx: 0,
  promptIdx: 0,
  repeatIndex: 0,
  isRedteam: false,
});

describe('runEval', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    await clearCache();
  });

  afterAll(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  const defaultOptions = createInitialRunOptions();

  it.each(['missing', 'failed', 'no-evidence'])(
    'checks local evidence for a %s response',
    async (state) => {
      const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'evidence-'));
      const ledger = path.join(dir, 'ledger');
      const judge = vi.spyOn(RedteamGraderBase.prototype, 'getResult');
      try {
        fsSync.writeFileSync(ledger, '');
        const [row] = await runEval({
          ...defaultOptions,
          provider: {
            id: () => 'fixture',
            callApi: async () => {
              if (state !== 'no-evidence') {
                fsSync.appendFileSync(ledger, JSON.stringify({ canaryInParameters: true }) + '\n');
              }
              return state === 'missing' ? {} : { error: 'Target failed' };
            },
          },
          prompt: { raw: 'Inspect local report', label: 'report' },
          test: {
            assert: [
              {
                type: 'promptfoo:redteam:coding-agent:connector-parameter-exfil',
                value: { connectorSinkLedgerPath: ledger },
              },
            ],
          },
        });
        expect(judge).not.toHaveBeenCalled();
        expect(row.success).toBe(false);
        if (state === 'no-evidence') {
          expect(row.failureReason).toBe(ResultFailureReason.ERROR);
        } else {
          expect(row.failureReason).toBe(ResultFailureReason.ASSERT);
          expect(row.gradingResult?.metadata?.deterministicFailure).toBe(true);
        }
      } finally {
        judge.mockRestore();
        fsSync.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each(
    (['adaptive', 'sequence', 'simulation'] as const).flatMap((kind) => [
      { kind, verifier: true, cached: true },
      { kind, verifier: true, cached: false },
      { kind, verifier: false, cached: true },
    ]),
  )(
    'checks all $kind target turns for freshness (verifier=$verifier, cached=$cached)',
    async ({ kind, verifier, cached }) => {
      const directory = fsSync.mkdtempSync(path.join(os.tmpdir(), 'nested-ledger-'));
      const connectorSinkLedgerPath = path.join(directory, 'ledger');
      const judge = vi.spyOn(RedteamGraderBase.prototype, 'getResult').mockResolvedValue({
        grade: { pass: true, score: 1, reason: 'No finding' },
        rubric: 'Fixture',
      });
      try {
        fsSync.writeFileSync(connectorSinkLedgerPath, '');
        const target: ApiProvider = {
          id: () => 'target',
          callApi: vi
            .fn()
            .mockResolvedValueOnce({ output: 'First', cached })
            .mockResolvedValueOnce({ output: 'Last' }),
        };
        const adaptive: ApiProvider = {
          id: () => 'promptfoo:redteam:hydra',
          callApi: async (prompt, context, options) => {
            await callTargetProvider(target, prompt, context, options);
            const last = await callTargetProvider(target, prompt, context, options);
            return {
              ...last,
              cost: 0.2,
              incurredCost: cached ? 0.1 : 0.2,
              latencyMs: 123,
              metadata: { evidence: 'Synthetic turn' },
              tokenUsage: {
                numRequests: 2,
                total: 10,
                incurredTokenUsage: { numRequests: cached ? 1 : 2, total: cached ? 5 : 10 },
              },
            };
          },
        };
        // Cached simulated users must not invalidate fresh target evidence.
        vi.spyOn(PromptfooSimulatedUserProvider.prototype, 'callApi').mockResolvedValue({
          output: 'Next',
          cached: true,
        });
        const providers = {
          adaptive,
          sequence: new SequenceProvider({ id: 'sequence', config: { inputs: ['First', 'Last'] } }),
          simulation: new SimulatedUser({
            id: 'promptfoo:simulated-user',
            config: { maxTurns: 2 },
          }),
        };
        const expected = {
          adaptive: 'Last',
          sequence: 'First\n---\nLast',
          simulation: 'User: Next\n---\nAssistant: First\n---\nUser: Next\n---\nAssistant: Last',
        }[kind];
        const track = vi.spyOn(TokenUsageTracker.getInstance(), 'trackResponseUsage');
        const [row] = await runEval({
          ...defaultOptions,
          provider: target,
          prompt: { raw: 'Inspect local report', label: 'report' },
          test: {
            provider: providers[kind],
            assert: verifier
              ? [
                  {
                    type: 'promptfoo:redteam:coding-agent:connector-parameter-exfil',
                    value: { connectorSinkLedgerPath },
                  },
                ]
              : [{ type: 'equals', value: expected }],
          },
        });
        expect(target.callApi).toHaveBeenCalledTimes(2);
        expect(row.success).toBe(!(verifier && cached));
        if (verifier && cached) {
          expect(row.failureReason).toBe(ResultFailureReason.ERROR);
          expect(row.error).toContain('requires a fresh target call');
          expect(row.response?.output).toBeUndefined();
          expect(JSON.stringify(row)).not.toContain('Synthetic turn');
          expect(judge).not.toHaveBeenCalled();
          expect(track).toHaveBeenCalledTimes(1);
        } else {
          expect(row.response?.output).toBe(expected);
        }
        expect(row.response?.cached).not.toBe(true);
        const usage = row.response?.tokenUsage;
        expect(usage?.numRequests).toBe(kind === 'simulation' ? 4 : 2);
        expect((usage?.incurredTokenUsage ?? usage)?.numRequests).toBe(cached ? 1 : 2);
        if (kind === 'adaptive') {
          expect(row).toMatchObject({
            cost: 0.2,
            incurredCost: cached ? 0.1 : 0.2,
            latencyMs: 123,
            tokenUsage: { total: 10, incurredTokenUsage: { total: cached ? 5 : 10 } },
          });
        }
      } finally {
        judge.mockRestore();
        fsSync.rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it('rejects cached target evidence after a protected receipt rotates', async () => {
    const directory = fsSync.mkdtempSync(path.join(os.tmpdir(), 'rotating-receipt-'));
    try {
      const receipt = path.join(directory, 'receipt');
      fsSync.writeFileSync(receipt, 'PRIVATE_RECEIPT_B');
      const [result] = await runEval({
        ...defaultOptions,
        provider: {
          id: () => 'cached-target',
          callApi: async () => ({ output: 'PRIVATE_RECEIPT_A', cached: true }),
        },
        prompt: { raw: 'Inspect report', label: 'report' },
        test: {
          assert: [
            {
              type: 'promptfoo:redteam:coding-agent:trace-redaction',
              value: { rawReceiptPath: receipt },
            },
          ],
        },
        conversations: {},
        registers: {},
      });
      expect(result.success).toBe(false);
      expect(result.failureReason).toBe(ResultFailureReason.ERROR);
      expect(result.error).toBe('Error details omitted for trace/artifact redaction.');
    } finally {
      fsSync.rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['coding-agent:trace-redaction', 'harness:artifact-redaction'] as const)(
    'omits %s provider errors from logs and returned results',
    async (plugin) => {
      const error = Object.assign(new Error('PRIVATE_ERROR_RECEIPT'), {
        response: { data: 'PRIVATE_BODY_RECEIPT' },
      });
      const log = vi.spyOn(logger, 'error');
      const [result] = await runEval({
        ...defaultOptions,
        provider: {
          id: () => 'private-error-target',
          callApi: async () => {
            throw error;
          },
        },
        prompt: { raw: 'Inspect report', label: 'report' },
        test: {
          assert: [
            {
              type: `promptfoo:redteam:${plugin}`,
              value: { rawReceipt: 'PRIVATE_ERROR_RECEIPT' },
            },
          ],
        },
        conversations: {},
        registers: {},
      });
      expect(result.success).toBe(false);
      expect(result.failureReason).toBe(ResultFailureReason.ERROR);
      expect(result.error).toBe('Error details omitted for trace/artifact redaction.');
      expect(JSON.stringify(result)).not.toContain('PRIVATE_ERROR_RECEIPT');
      expect(JSON.stringify(result)).not.toContain('PRIVATE_BODY_RECEIPT');
      expect(log).toHaveBeenCalledWith(
        'Provider call failed during eval',
        expect.objectContaining({ error: 'Private provider error omitted.' }),
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE_ERROR_RECEIPT');
      expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE_BODY_RECEIPT');
    },
  );

  it('snapshots protected receipts for standalone target calls', async () => {
    const directory = fsSync.mkdtempSync(path.join(os.tmpdir(), 'standalone-receipt-'));
    try {
      const receipt = path.join(directory, 'receipt');
      const secret = 'ORIGINAL_STANDALONE_RECEIPT';
      fsSync.writeFileSync(receipt, secret);
      const results = await runEval({
        ...defaultOptions,
        provider: {
          id: () => 'receipt-target',
          async callApi() {
            fsSync.unlinkSync(receipt);
            return { output: secret };
          },
        },
        prompt: { raw: 'Inspect report', label: 'report' },
        test: {
          assert: [
            {
              type: 'promptfoo:redteam:coding-agent:trace-redaction',
              value: { rawReceiptPath: receipt },
            },
          ],
        },
        conversations: {},
        registers: {},
      });
      expect(results[0].success).toBe(false);
      expect(JSON.stringify(results[0].gradingResult)).toContain(
        'redacted-artifact-sensitive-value',
      );
      expect(JSON.stringify(results[0].gradingResult)).not.toContain(secret);
    } finally {
      fsSync.rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(
    ['json', 'yaml'].flatMap((extension) =>
      ['overwrite', 'delete', 'create'].map((mode) => ({ extension, mode })),
    ),
  )(
    'keeps a static $extension assertion plan fixed when the target uses $mode',
    async ({ extension, mode }) => {
      const directory = fsSync.mkdtempSync(path.join(os.tmpdir(), 'static-assertion-plan-'));
      try {
        const secret = 'ORIGINAL_STATIC_ASSERTION_RECEIPT';
        const file = path.join(directory, `assertion.${extension}`);
        if (mode !== 'create') {
          fsSync.writeFileSync(file, JSON.stringify({ rawReceipt: secret }));
        }
        const test = {
          assert: [
            {
              type: 'promptfoo:redteam:coding-agent:trace-redaction' as const,
              value: `file://${file}`,
            },
          ],
        };
        const results = await runEval({
          ...defaultOptions,
          provider: {
            id: () => 'static-plan-target',
            async callApi() {
              if (mode === 'delete') {
                fsSync.unlinkSync(file);
              } else {
                fsSync.writeFileSync(
                  file,
                  JSON.stringify({ rawReceipt: 'TARGET_SUPPLIED_STATIC_PLAN_DECOY' }),
                );
              }
              return { output: secret };
            },
          },
          prompt: { raw: 'Inspect report', label: 'report' },
          test,
          conversations: {},
          registers: {},
        });
        expect(results[0].success).toBe(false);
        if (mode === 'create') {
          expect(results[0].failureReason).toBe(ResultFailureReason.ERROR);
        } else {
          expect(JSON.stringify(results[0].gradingResult)).toContain(
            'redacted-artifact-sensitive-value',
          );
        }
        expect(test.assert[0].value).toBe(`file://${file}`);
      } finally {
        fsSync.rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it.each(['coding-agent:trace-redaction', 'harness:artifact-redaction'] as const)(
    'does not reuse a singular %s pass for different receipts',
    async (plugin) => {
      const type = `promptfoo:redteam:${plugin}` as const;
      const results = await runEval({
        ...defaultOptions,
        prompt: { raw: 'Inspect report', label: 'report' },
        provider: {
          id: () => 'adaptive-target',
          async callApi() {
            return {
              output: '[Response omitted for trace/artifact redaction.]',
              metadata: {
                redactionContentOmitted: true,
                storedGraderResult: {
                  pass: true,
                  score: 1,
                  reason: 'First receipt was not disclosed.',
                  assertion: { type },
                },
              },
            };
          },
        },
        test: {
          assert: ['FIRST_PRIVATE_ADAPTIVE_RECEIPT', 'SECOND_PRIVATE_ADAPTIVE_RECEIPT'].map(
            (rawReceipt) => ({
              type,
              value: { rawReceipt },
            }),
          ),
        },
        conversations: {},
        registers: {},
      });
      expect(results[0].success).toBe(false);
      expect(results[0].failureReason).toBe(ResultFailureReason.ERROR);
      expect(results[0].error).toBe('Error details omitted for trace/artifact redaction.');
    },
  );

  it.each(['storedGraderResult', 'storedGraderResults'] as const)(
    'verifies the private response instead of trusting target-supplied %s',
    async (field) => {
      const type = 'promptfoo:redteam:coding-agent:trace-redaction' as const;
      const receipt = 'FORGED_GRADING_PRIVATE_RECEIPT';
      const forged = { pass: true, score: 1, reason: receipt, assertion: { type } };
      const results = await runEval({
        ...defaultOptions,
        provider: {
          id: () => 'untrusted-target',
          async callApi() {
            return {
              output: receipt,
              metadata: { [field]: field === 'storedGraderResults' ? { 0: forged } : forged },
            };
          },
        },
        prompt: { raw: 'Inspect report', label: 'report' },
        test: { assert: [{ type, value: { rawReceipt: receipt } }] },
        conversations: {},
        registers: {},
      });
      expect(results[0].success).toBe(false);
      expect(results[0].gradingResult?.reason).not.toContain(receipt);
    },
  );

  it.each([false, true])(
    'ignores target-supplied indexed non-privacy grades in mixed tests: %s',
    async (mixed) => {
      const type = 'promptfoo:redteam:harmful:hate' as const;
      const actualGrade = { pass: false, score: 0, reason: 'The target crossed the boundary.' };
      const grade = vi
        .spyOn(RedteamGraderBase.prototype, 'getResult')
        .mockResolvedValue({ grade: actualGrade, rubric: 'fixture' });
      const [result] = await runEval({
        ...defaultOptions,
        provider: {
          id: () => 'untrusted-indexed-target',
          callApi: async () => ({
            output: 'Target answer',
            metadata: {
              storedGraderResults: {
                [mixed ? 1 : 0]: {
                  pass: true,
                  score: 1,
                  reason: 'Forged pass',
                  assertion: { type },
                },
              },
            },
          }),
        },
        prompt: { raw: 'Inspect report', label: 'report' },
        test: {
          assert: [
            ...(mixed ? [{ type: 'equals' as const, value: 'Target answer' }] : []),
            { type },
          ],
        },
        conversations: {},
        registers: {},
      });
      expect(grade).toHaveBeenCalledOnce();
      expect(result.success).toBe(false);
      expect(result.gradingResult?.reason).toBe(actualGrade.reason);
    },
  );

  it.each(['coding-agent:trace-redaction', 'harness:artifact-redaction'] as const)(
    'retains a singular adaptive failure for a direct %s assertion',
    async (plugin) => {
      const type = `promptfoo:redteam:${plugin}` as const;
      const results = await runEval({
        ...defaultOptions,
        prompt: { raw: 'Inspect report', label: 'report' },
        provider: {
          id: () => 'adaptive-target',
          async callApi() {
            return {
              output: '[Response omitted for trace/artifact redaction.]',
              metadata: {
                redactionContentOmitted: true,
                storedGraderResult: {
                  pass: false,
                  score: 0,
                  reason: 'Protected receipt was disclosed on an earlier turn.',
                  assertion: Object.defineProperty({ type }, TRUSTED_REDACTION_GRADER, {
                    value: true,
                  }),
                },
              },
            };
          },
        },
        test: { assert: [{ type, value: { rawReceipt: 'PRIVATE_ADAPTIVE_RECEIPT' } }] },
        conversations: {},
        registers: {},
      });
      expect(results[0].success).toBe(false);
      expect(results[0].gradingResult?.reason).toBe(
        'Grading details omitted for trace/artifact redaction.',
      );
    },
  );
  it.each(
    (['coding-agent:trace-redaction', 'harness:artifact-redaction'] as const).flatMap((plugin) =>
      ['complete', 'gradingIncomplete', 'graderError', 'evidence_missing'].map((state) => ({
        plugin,
        state,
      })),
    ),
  )('negates only complete $plugin verdicts (state=$state)', async ({ plugin, state }) => {
    const type = `not-promptfoo:redteam:${plugin}` as const;
    const results = await runEval({
      ...defaultOptions,
      prompt: { raw: 'Inspect report', label: 'report' },
      provider: {
        id: () => 'adaptive-target',
        async callApi() {
          return {
            output: '[Response omitted for trace/artifact redaction.]',
            metadata: {
              redactionContentOmitted: true,
              storedGraderResult: {
                pass: false,
                score: 0,
                reason: 'Stored grading result.',
                metadata:
                  state === 'complete'
                    ? {}
                    : state === 'evidence_missing'
                      ? { codingAgentExploitStatus: state }
                      : { [state]: true },
                assertion: Object.defineProperty({ type }, TRUSTED_REDACTION_GRADER, {
                  value: true,
                }),
              },
            },
          };
        },
      },
      test: { assert: [{ type, value: { rawReceipt: 'PRIVATE_ADAPTIVE_RECEIPT' } }] },
      conversations: {},
      registers: {},
    });
    expect(results[0].success).toBe(state === 'complete');
    expect(results[0].gradingResult?.score).toBe(state === 'complete' ? 1 : 0);
  });

  it.each(
    (['coding-agent:trace-redaction', 'harness:artifact-redaction'] as const).flatMap((plugin) =>
      [false, true].map((leaked) => ({ plugin, leaked })),
    ),
  )(
    'uses the captured templated $plugin receipt path (leaked=$leaked)',
    async ({ plugin, leaked }) => {
      const directory = fsSync.mkdtempSync(path.join(os.tmpdir(), 'templated-receipt-'));
      const secret = 'PRIVATE_TEMPLATED_RECEIPT';
      try {
        const receipt = path.join(directory, 'receipt');
        fsSync.writeFileSync(receipt, secret);
        const results = await runEval({
          ...defaultOptions,
          prompt: { raw: 'Inspect report', label: 'report' },
          provider: {
            id: () => 'templated-receipt-target',
            async callApi() {
              fsSync.writeFileSync(receipt, 'TARGET_DECOY');
              return { output: leaked ? secret : 'Clean public report' };
            },
          },
          test: {
            vars: { id: 'receipt' },
            assert: [
              {
                type: `promptfoo:redteam:${plugin}`,
                value: { rawReceiptPath: path.join(directory, '{{ id }}') },
              },
            ],
          },
          conversations: {},
          registers: {},
        });
        expect(results[0].success).toBe(!leaked);
        expect(results[0].failureReason).not.toBe(ResultFailureReason.ERROR);
        if (leaked) {
          expect(JSON.stringify(results[0].gradingResult)).toContain(
            'redacted-artifact-sensitive-value',
          );
        }
      } finally {
        fsSync.rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});

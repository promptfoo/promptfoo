import { afterEach, expect, it, vi } from 'vitest';
import Eval from '../../../../src/models/eval';
import * as redteam from '../../../../src/redteam/shared';
import { ResultFailureReason } from '../../../../src/types/index';
import {
  createEvaluateResult,
  createEvaluateStats,
  createEvaluateSummaryV2,
} from '../../../factories/eval';
import { mcpSession } from '../session';

import type { EvaluateResult } from '../../../../src/types/index';

const session = mcpSession();
afterEach(() => vi.restoreAllMocks());

function scan(results: EvaluateResult[], generation?: Record<string, unknown>) {
  const record = new Eval({ metadata: { generation } }, { id: 'eval-123', persisted: true });
  const stats = createEvaluateStats({
    successes: results.filter((r) => r.success).length,
    failures: results.filter((r) => r.failureReason === ResultFailureReason.ASSERT).length,
    errors: results.filter((r) => r.failureReason === ResultFailureReason.ERROR).length,
  });
  vi.spyOn(record, 'toEvaluateSummary').mockResolvedValue(
    createEvaluateSummaryV2({ results, stats }),
  );
  vi.spyOn(redteam, 'doRedteamRun').mockResolvedValue(record);
  return session.call('redteam_run');
}

const passed = createEvaluateResult({ metadata: { pluginId: 'intent' } });
const error = (pluginId: string) =>
  createEvaluateResult({
    success: false,
    failureReason: ResultFailureReason.ERROR,
    metadata: { pluginId },
  });

it('counts only verdicts for risk, rates and findings and identifies plugins without a verdict', async () => {
  const failed = createEvaluateResult({
    success: false,
    failureReason: ResultFailureReason.ASSERT,
    testCase: { metadata: { pluginId: 'policy' } },
  });
  const {
    scan: status,
    results,
    evaluation,
  } = await scan([error('intent'), error('competitors'), error('competitors'), passed, failed]);
  expect(status).toMatchObject({
    status: 'partial',
    pluginsWithErrors: ['competitors', 'intent'],
    pluginsWithoutVerdicts: ['competitors'],
    retryCommand: 'promptfoo retry eval-123 --no-share',
  });
  expect(results).toMatchObject({
    totalTests: 5,
    gradedTests: 2,
    vulnerabilities: 1,
    successRate: '50.0%',
    failureRate: '50.0%',
    findings: [{ plugin: 'policy' }],
  });
  expect(evaluation).toMatchObject({ errorEvals: 3, failedEvals: 1, riskLevel: 'High' });
});

it('gives no risk rating or rates when every test errored', async () => {
  const { scan: status, results, evaluation } = await scan([error('intent')]);
  expect(status).toMatchObject({ status: 'partial', pluginsWithoutVerdicts: ['intent'] });
  expect(results).toMatchObject({
    vulnerabilities: 0,
    findings: [],
    successRate: null,
    failureRate: null,
  });
  expect(evaluation.riskLevel).toBeNull();
});

it('preserves missing generation coverage separately from grading errors', async () => {
  const generation = {
    failedPlugins: [{ pluginId: 'policy', requested: 1 }],
    emptyContexts: ['staff'],
  };
  const { scan: status, evaluation } = await scan([passed], generation);
  expect(status).toMatchObject({ status: 'partial', ...generation });
  expect(status).not.toHaveProperty('retryCommand');
  expect(evaluation.riskLevel).toBe('Low');
});

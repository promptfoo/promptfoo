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

function runScan(results: EvaluateResult[], metadata: Record<string, unknown> = {}) {
  const record = new Eval({ metadata }, { id: 'eval-123', persisted: true });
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

it('excludes errors from risk, rates and findings and reports gaps by plugin', async () => {
  const failed = createEvaluateResult({
    success: false,
    failureReason: ResultFailureReason.ASSERT,
    response: { output: '' },
    namedScores: { severity: 0 },
    testCase: { metadata: { pluginId: 'policy' } },
  });
  const { scan, results, evaluation } = await runScan(
    [error('intent'), error('competitors'), error('competitors'), passed, failed],
    { redteamRetryMode: 'remote' },
  );
  expect(scan).toMatchObject({
    status: 'partial',
    pluginsWithErrors: ['competitors', 'intent'],
    pluginsWithoutVerdicts: ['competitors'],
    retryCommand: 'promptfoo retry eval-123 --remote --no-share',
  });
  expect(results).toMatchObject({
    totalTests: 5,
    gradedTests: 2,
    vulnerabilities: 1,
    successRate: '50.0%',
    failureRate: '50.0%',
    findings: [{ plugin: 'policy', severity: 0, response: '' }],
  });
  expect(evaluation).toMatchObject({ errorEvals: 3, failedEvals: 1, riskLevel: 'High' });
});

it('recommends a full scan when the target stopped evaluation', async () => {
  const { scan } = await runScan([
    passed,
    {
      ...error('intent'),
      response: { metadata: { http: { status: 401, statusText: 'Unauthorized' } } },
    },
  ]);
  expect(scan.status).toBe('aborted');
  expect(scan.recovery).toMatch(/HTTP 401.*rerun the full scan/);
  expect(scan).not.toHaveProperty('retryCommand');
});

it('gives no risk rating or rates when every test errored', async () => {
  const { scan, results, evaluation } = await runScan([error('intent')]);
  expect(scan).toMatchObject({ status: 'partial', pluginsWithoutVerdicts: ['intent'] });
  expect(results).toMatchObject({
    vulnerabilities: 0,
    findings: [],
    successRate: null,
    failureRate: null,
  });
  expect(evaluation.riskLevel).toBeNull();
  expect(scan.retryCommand).toBeUndefined();
  expect(scan.recovery).toMatch(/original settings and filters/);
});

it('preserves missing generation coverage separately from grading errors', async () => {
  const generation = {
    failedPlugins: [{ pluginId: 'policy', requested: 1 }],
    emptyContexts: ['staff'],
  };
  const { scan, evaluation } = await runScan([passed], { generation });
  expect(scan).toMatchObject({ status: 'partial', ...generation });
  expect(scan).not.toHaveProperty('retryCommand');
  expect(evaluation.riskLevel).toBe('Low');
});

it('keeps the default scan options and completed status when all tests pass', async () => {
  const { configuration, scan, results } = await runScan([passed]);
  expect(configuration).toMatchObject({ force: false, remote: false });
  expect(scan.status).toBe('completed');
  expect(scan).not.toHaveProperty('pluginsWithErrors');
  expect(results).toMatchObject({ gradedTests: 1, successRate: '100.0%', failureRate: '0.0%' });
});

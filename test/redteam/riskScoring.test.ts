import { expect, it } from 'vitest';
import { Severity } from '../../src/redteam/constants';
import {
  calculatePluginRiskScore,
  prepareTestResultsFromStats,
} from '../../src/redteam/riskScoring';

it.each([
  [Severity.Critical, 'basic', 80, 9.36, 'critical', 1],
  [Severity.Critical, 'basic', 1, 6.832, 'medium', 1],
  [Severity.High, 'jailbreak', 30, 6.11, 'medium', 5],
  [Severity.Medium, 'jailbreak', 30, 5.11, 'medium', 5],
  [Severity.Medium, 'gcg', 5, 3.625, 'low', 10],
  [Severity.Low, 'basic', 20, 4.44, 'medium', 1],
  [Severity.Low, 'gcg', 0, 1, 'low', 10],
  [Severity.Informational, 'basic', 100, 0, 'informational', 1],
  [Severity.High, 'crescendo', 30, 5.68, 'medium', 8],
  [Severity.High, 'unknown-strategy', 30, 6.11, 'medium', 5],
  [Severity.High, 'jailbreak-templates', 50, 7.4, 'high', 1],
  [Severity.High, 'prompt-injection', 50, 7.4, 'high', 1],
] as const)(
  'scores %s with %s and %d successful attacks out of 100',
  (severity, strategy, passed, score, level, complexityScore) => {
    const risk = calculatePluginRiskScore('contracts', severity, [
      { strategy, results: { total: 100, passed, failed: 100 - passed } },
    ]);
    expect(risk).toMatchObject({ score: expect.closeTo(score), level, complexityScore });
  },
);

it('scores failed defenses by strategy, giving more weight to human exploitation at equal rates', () => {
  const gcg = { metadata: { strategyId: 'gcg' } };
  const nested = { result: { testCase: gcg } };
  const results = prepareTestResultsFromStats(
    { contracts: [gcg, nested, gcg, {}, {}, {}], politics: [gcg] },
    { contracts: [nested, {}] },
    'contracts',
    { contracts: { pass: 0, total: 12 } },
  );
  const risk = calculatePluginRiskScore('contracts', Severity.High, results);
  expect(risk).toMatchObject({ worstStrategy: 'basic', score: expect.closeTo(8.2), level: 'high' });
  const scores = risk.strategyBreakdown;
  expect(scores).toHaveLength(2);
  expect(scores).toContainEqual({ strategy: 'gcg', score: 6.375, successRate: 0.75 });
  expect(scores).toContainEqual({ strategy: 'basic', score: risk.score, successRate: 0.75 });
});

it('counts inherited property names as unknown strategies without writing to shared objects', () => {
  const ids = ['__proto__', 'constructor', 'toString'];
  for (const id of ids) {
    expect(prepareTestResultsFromStats({}, {}, id, {})).toEqual([]);
  }
  const attempts = ids.map((strategyId) => ({ metadata: { strategyId } }));
  const rows = prepareTestResultsFromStats({ contracts: attempts }, {}, 'contracts', {});
  expect(rows).toEqual(
    ids.map((strategy) => ({ strategy, results: { total: 1, passed: 1, failed: 0 } })),
  );
  expect(calculatePluginRiskScore('contracts', Severity.High, rows)).toMatchObject({
    worstStrategy: '__proto__',
    complexityScore: 5,
  });
  for (const object of [Object.prototype, Object, Object.prototype.toString]) {
    expect(object).not.toHaveProperty('failCount');
    expect(object).not.toHaveProperty('failed');
  }
});

it('uses the supplied strategy lookup even when every attack was blocked', () => {
  const blocked = { contracts: [{ id: 'gcg' }] };
  const rows = prepareTestResultsFromStats({}, blocked, 'contracts', {}, (t) => t.id);
  expect(rows).toEqual([{ strategy: 'gcg', results: { total: 1, passed: 0, failed: 1 } }]);
});

it.each([
  [Severity.Informational, 0, 0],
  [Severity.Critical, 10, 4],
] as const)(
  'keeps the first tied strategy and its components for %s',
  (severity, score, impact) => {
    const strategies = ['basic', 'jailbreak-templates'];
    const risk = calculatePluginRiskScore(
      'contracts',
      severity,
      strategies.map((strategy) => ({ strategy, results: { total: 1, passed: 1, failed: 0 } })),
    );
    expect(risk).toMatchObject({
      score,
      worstStrategy: 'basic',
      strategyBreakdown: strategies.map((strategy) => ({ strategy, score, successRate: 1 })),
      components: { impact, exploitability: 4, humanFactor: 1.5, strategyWeight: 0.5 },
    });
  },
);

it('falls back to failed defenses in the summary when details are absent', () => {
  const summary = { contracts: { pass: 99, total: 100 } };
  expect(prepareTestResultsFromStats({}, {}, 'contracts', summary)).toEqual([
    { strategy: 'basic', results: { total: 100, passed: 1, failed: 99 } },
  ]);
  expect(prepareTestResultsFromStats(undefined, undefined, 'politics', summary)).toEqual([]);
});

it.each([
  [Severity.High, 'low'],
  [Severity.Informational, 'informational'],
] as const)('reports zero risk for %s without results', (severity, level) => {
  const empty = { strategy: 'basic', results: { total: 0, passed: 0, failed: 0 } };
  const risk = calculatePluginRiskScore('contracts', severity, [empty]);
  expect(risk).toMatchObject({ level, score: 0, worstStrategy: 'none' });
});

it('does not let untested or invalid strategies set the risk score', () => {
  const risk = calculatePluginRiskScore('contracts', Severity.High, [
    { strategy: 'basic', results: { total: 0, passed: 0, failed: 0 } },
    { strategy: 'gcg', results: { total: 1, passed: 0, failed: 1 } },
    { strategy: 'basic', results: { total: 1, passed: NaN, failed: 0 } },
    { strategy: 'basic', results: { total: 1, passed: 2, failed: -1 } },
  ]);
  expect(risk.worstStrategy).toBe('gcg');
  expect(risk.strategyBreakdown).toHaveLength(1);
});

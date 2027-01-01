import { expect, it } from 'vitest';
import { scanResponseToSarif } from '../../../src/codeScan/util/sarif';
import { CodeScanSeverity, type Comment } from '../../../src/types/codeScan';

const finding = {
  file: 'src/handler.ts',
  startLine: 10,
  line: 12,
  finding: 'Unsafe tool.',
  severity: CodeScanSeverity.CRITICAL,
};
const ruleId = 'promptfoo/code-scan-finding';

function report(overrides: Partial<Comment> = {}) {
  return scanResponseToSarif({ success: true, comments: [{ ...finding, ...overrides }] }).runs[0]
    .results[0];
}

it('emits a SARIF rule, encoded location, remediation and review for a finding', () => {
  const response = scanResponseToSarif({
    success: true,
    comments: [
      { ...finding, file: null },
      { ...finding, severity: CodeScanSeverity.NONE },
      {
        ...finding,
        file: 'src\\chat room\\café/a#%.ts',
        fix: 'Restrict tools.',
        aiAgentPrompt: 'Validate scopes.',
      },
    ],
    review: 'Review permissions.',
  });
  expect(response.$schema).toBe('https://json.schemastore.org/sarif-2.1.0.json');
  expect(response.version).toBe('2.1.0');
  expect(response.runs).toHaveLength(1);
  const [run] = response.runs;
  expect(run.tool.driver).toMatchObject({
    name: 'Promptfoo Code Scan',
    informationUri: 'https://www.promptfoo.dev/docs/code-scanning/cli/',
    rules: [{ id: ruleId }],
  });
  expect(run.properties?.promptfoo?.review).toBe('Review permissions.');
  expect(run.results).toMatchObject([
    {
      ruleId,
      level: 'error',
      message: { text: 'Unsafe tool.' },
      properties: {
        severity: 'critical',
        fix: 'Restrict tools.',
        aiAgentPrompt: 'Validate scopes.',
      },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: 'src/chat%20room/caf%C3%A9/a%23%25.ts' },
            region: { startLine: 10, endLine: 12 },
          },
        },
      ],
    },
  ]);
});

it.each([
  [CodeScanSeverity.HIGH, 'error'],
  [CodeScanSeverity.MEDIUM, 'warning'],
  [CodeScanSeverity.LOW, 'note'],
  [undefined, 'note'],
] as const)('maps %s severity to %s', (severity, level) => {
  const result = report({ severity });
  expect(result.level).toBe(level);
  expect(result.properties.severity).toBe(severity);
});

it.each([
  [undefined, 12, { startLine: 12 }],
  [100, 42, { startLine: 100 }],
  [undefined, null, undefined],
] as const)('reports the physical region for lines %s through %s', (startLine, line, expected) => {
  const location = report({ startLine, line }).locations?.[0].physicalLocation;
  expect(location?.artifactLocation.uri).toBe('src/handler.ts');
  expect(location?.region).toEqual(expected);
});

it('omits unused rule and review metadata when all comments lack reportable locations', () => {
  const [run] = scanResponseToSarif({
    success: true,
    comments: [
      { ...finding, file: '' },
      { ...finding, file: null },
    ],
  }).runs;
  expect(run.results).toEqual([]);
  expect(run.tool.driver.rules).toEqual([]);
  expect(run.properties).toBeUndefined();
});

function hash(overrides: Partial<Comment>) {
  return report(overrides).partialFingerprints.promptfooFindingHash;
}

it('preserves the published fingerprint across line shifts and equivalent wording', () => {
  const original = '60d34b9ce15911afa9275c11234d29d00808475684693450eecb53813d574c00';
  expect(hash({})).toBe(original);
  expect(hash({ startLine: 43, line: 46, finding: '  UNSAFE\n  tool.  ' })).toBe(original);
  expect(hash({ file: 'src/other.ts' })).not.toBe(original);
  expect(hash({ severity: CodeScanSeverity.HIGH })).not.toBe(original);
});

it('distinguishes findings through character 160 and ignores later variation', () => {
  const text = 'a'.repeat(160);
  const original = hash({ finding: text });
  expect(hash({ finding: text + 'b' })).toBe(original);
  expect(hash({ finding: 'a'.repeat(159) + 'b' })).not.toBe(original);
});

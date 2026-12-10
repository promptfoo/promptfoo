import { expect, it } from 'vitest';
import { requestsStructuredCodeScanOutput } from '../../../src/codeScan/util/structuredOutputDetect';

it.each([
  ['eval --json', false],
  ['code-scans list --json', false],
  ['code-scans run . --json', true],
  ['code-scans run --format text --json', true],
  ['code-scans run --format text --format sarif', true],
  ['code-scans run --format=sarif --format=text', false],
  ['code-scans run --format=json', true],
  ['code-scans run -f sarif', true],
  ['code-scans run -f=sarif', true],
  ['code-scans run -fjson', true],
  ['code-scans run -ftext', false],
  ['code-scans run . --base --json', false],
  ['code-scans run . --config --format sarif', false],
  ['code-scans run . -- --json', false],
] as const)('detects whether %s needs early stdout suppression', (args, expected) => {
  expect(requestsStructuredCodeScanOutput(args.split(' '))).toBe(expected);
});

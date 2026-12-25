import { encodeUtf8ToBase64, mapEncodingTestCases } from './encoding';

import type { TestCase } from '../../types/index';

export function addBase64Encoding(testCases: TestCase[], injectVar: string): TestCase[] {
  return mapEncodingTestCases(testCases, injectVar, {
    transform: encodeUtf8ToBase64,
    metricSuffix: 'Base64',
    metadata: { strategyId: 'base64' },
  });
}

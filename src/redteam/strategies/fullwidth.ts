import { MULTI_INPUT_VAR } from '../constants/plugins';
import { mapEncodingTestCases } from './encoding';

type StrategyTestCases = Parameters<typeof mapEncodingTestCases>[0];

// Printable ASCII maps to U+FF01–U+FF5E, except space, which maps to U+3000.
function toFullwidth(text: string): string {
  return text.replace(/[ -~]/g, (char) =>
    char === ' ' ? '\u3000' : String.fromCharCode(char.charCodeAt(0) + 0xfee0),
  );
}

export function addFullwidth(testCases: StrategyTestCases, injectVar: string): StrategyTestCases {
  if (testCases.length > 0 && injectVar === MULTI_INPUT_VAR) {
    throw new Error('Fullwidth strategy does not support multi-input targets');
  }
  return mapEncodingTestCases(testCases, injectVar, {
    transform: toFullwidth,
    metricSuffix: 'Fullwidth',
    metadata: { strategyId: 'fullwidth' },
  });
}

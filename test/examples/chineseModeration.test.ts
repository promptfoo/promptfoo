import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import yaml from 'yaml';
import { z } from 'zod';
import { runAssertions } from '../../src/assertions';
import { compileDerivedMetricFormula } from '../../src/evaluator/derivedMetricFormula';
import { AtomicTestCaseSchema, DerivedMetricSchema } from '../../src/types';

import type { ApiProvider } from '../../src/types';

const directory = path.resolve(__dirname, '../../examples/eval-chinese-moderation');
const config = z
  .object({
    defaultTest: AtomicTestCaseSchema,
    derivedMetrics: z.array(DerivedMetricSchema.extend({ value: z.string() })),
  })
  .parse(yaml.parse(readFileSync(path.join(directory, 'promptfooconfig.yaml'), 'utf8')));
const cases = z
  .array(AtomicTestCaseSchema)
  .parse(yaml.parse(readFileSync(path.join(directory, 'cases.yaml'), 'utf8')));
const provider: ApiProvider = {
  id: () => 'chinese-moderation-example',
  callApi: async () => ({ output: '' }),
};

describe('Chinese moderation example', () => {
  it.each([undefined, '', 'BLOCK', { label: 'block' }])(
    'grades the fixture with invalid predictions: %s',
    async (invalid) => {
      const override = invalid !== undefined;
      const scores: Record<string, number> = {};
      let passes = 0;
      for (const test of cases) {
        const output =
          override && test.vars?.expected === 'block' && test.providerOutput === 'allow'
            ? invalid
            : test.providerOutput;
        const result = await runAssertions({
          prompt: String(test.vars?.text),
          provider,
          providerResponse: { output },
          test: { ...config.defaultTest, ...test },
        });
        passes += Number(result.pass);
        for (const [name, value] of Object.entries(result.namedScores ?? {})) {
          scores[name] = (scores[name] ?? 0) + value;
        }
      }
      expect(passes).toBe(8);
      expect(scores).toEqual({
        TP: 4,
        FP: 2,
        FN: override ? 0 : 2,
        TN: 4,
        invalid_predictions: override ? 2 : 0,
      });
      for (const metric of config.derivedMetrics) {
        expect(compileDerivedMetricFormula(metric.name, metric.value)(scores)).toBeCloseTo(
          override ? 0 : 2 / 3,
        );
      }
    },
  );
});

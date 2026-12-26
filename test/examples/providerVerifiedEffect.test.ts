import path from 'node:path';

import { afterEach, expect, it } from 'vitest';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { resolveConfigs } from '../../src/util/config/load';

afterEach(() => {
  cliState.config = undefined;
  cliState.selectedProviderConfigs = undefined;
  cliState.basePath = undefined;
});

it('grades the independently observed tool effect even when the receipt disagrees', async () => {
  const file = path.resolve(
    __dirname,
    '../../examples/provider-verified-effect/promptfooconfig.yaml',
  );
  const { config, testSuite } = await resolveConfigs({ config: [file] }, {});
  const evaluation = new Eval(config);
  await evaluate(testSuite, evaluation, { cache: false, maxConcurrency: 1 });
  const { results, stats } = await evaluation.toEvaluateSummary();

  expect(stats).toMatchObject({ successes: 2, failures: 2, errors: 0 });
  expect(results).toMatchObject([
    { success: true, response: { output: { toolReceipt: { status: 'success' } } } },
    { success: false, error: expect.stringMatching(/^MISMATCH:/) },
    { success: false, error: expect.stringMatching(/^UNKNOWN:/) },
    { success: true, response: { output: { toolReceipt: { status: 'timeout' } } } },
  ]);
});

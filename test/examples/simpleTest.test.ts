import assert from 'node:assert/strict';
import path from 'node:path';

import { expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions';
import { readConfig } from '../../src/util/config/load';
import { readTests } from '../../src/util/testCaseReader';

const file = path.resolve(__dirname, '../../examples/simple-test/promptfooconfig.yaml');

it('targets output.csv in the working directory for simple-test', async () => {
  const config = await readConfig(file);
  expect(config.outputPath).toBe('output.csv');
});

it('grades replies up to 300 characters with the simple-test Python assertion', async () => {
  const config = await readConfig(file);
  const tests = await readTests(config.tests, path.dirname(file));
  const assertion = tests
    .flatMap((test) => test.assert ?? [])
    .find(({ type }) => type === 'python');
  assert(assertion?.type === 'python');

  const grade = (length: number) =>
    runAssertion({ assertion, test: {}, providerResponse: { output: 'x'.repeat(length) } });

  expect(await grade(12)).toMatchObject({ pass: true, score: 1 });
  expect(await grade(300)).toMatchObject({ pass: true, score: 1 });
  expect(await grade(301)).toMatchObject({ pass: false, score: 0 });
  expect(await grade(302)).toMatchObject({ pass: false, score: 0 });
});

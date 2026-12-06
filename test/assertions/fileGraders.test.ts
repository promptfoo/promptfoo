import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it, onTestFinished } from 'vitest';
import { runAssertion } from '../../src/assertions';
import cliState from '../../src/cliState';
import { createTempDir, removeTempDir } from '../util/utils';

it.each([
  { suffix: '', score: 0.25 },
  { suffix: ':grade', score: 0.75 },
  { suffix: ':grade/safety', score: 0.5 },
])('runs an absolute file grader with suffix "$suffix" in safe mode', async ({ suffix, score }) => {
  const directory = createTempDir();
  onTestFinished(() => removeTempDir(directory));
  const filename = path.join(directory, 'grade.cjs');
  writeFileSync(
    filename,
    `module.exports = () => 0.25;
module.exports.grade = () => 0.75;
module.exports['grade/safety'] = () => 0.5;`,
  );

  const result = await cliState.withSafeMode(true, () =>
    runAssertion({
      assertion: { type: 'javascript', value: `file://${filename}${suffix}` },
      providerResponse: { output: 'hello' },
      test: {},
    }),
  );

  expect(result).toMatchObject({ pass: true, score });
});

it.skipIf(process.platform === 'win32')('reads a data file with colons in its path', async () => {
  const directory = createTempDir('fixtures:');
  onTestFinished(() => removeTempDir(directory));
  const filename = path.join(directory, 'grader.cjs:expected.txt');
  writeFileSync(filename, 'expected output');

  const result = await runAssertion({
    assertion: { type: 'equals', value: `file://${filename}` },
    providerResponse: { output: 'expected output' },
    test: {},
  });

  expect(result).toMatchObject({ pass: true, score: 1 });
});

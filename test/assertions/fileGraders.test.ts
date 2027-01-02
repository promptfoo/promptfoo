import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, it, onTestFinished } from 'vitest';
import { runAssertion } from '../../src/assertions';
import cliState from '../../src/cliState';
import { createTempDir, removeTempDir } from '../util/utils';

const canonicalUrl = (file: string) => decodeURIComponent(pathToFileURL(file).href);

it.each([
  { format: 'native', suffix: '', score: 0.25 },
  { format: 'native', suffix: ':grade/safety', score: 0.5 },
  { format: 'canonical', suffix: ':grade', score: 0.75 },
])(
  'runs a $format file grader with suffix "$suffix" in safe mode',
  async ({ format, suffix, score }) => {
    const directory = createTempDir();
    onTestFinished(() => removeTempDir(directory));
    const filename = path.join(directory, 'grade.cjs');
    writeFileSync(
      filename,
      `module.exports = () => 0.25;
module.exports.grade = () => 0.75;
module.exports['grade/safety'] = () => 0.5;`,
    );

    const reference = format === 'canonical' ? canonicalUrl(filename) : `file://${filename}`;
    const result = await cliState.withSafeMode(true, () =>
      runAssertion({
        assertion: { type: 'javascript', value: `${reference}${suffix}` },
        providerResponse: { output: 'hello' },
        test: {},
      }),
    );

    expect(result).toMatchObject({ pass: true, score });
  },
);

it('enforces threshold on a GradingResult returned by a file grader', async () => {
  const directory = createTempDir();
  onTestFinished(() => removeTempDir(directory));
  const filename = path.join(directory, 'grade.cjs');
  writeFileSync(
    filename,
    `module.exports = () => ({ pass: true, score: 0.4, reason: 'partial match' });`,
  );

  const failed = await runAssertion({
    assertion: { type: 'javascript', value: `file://${filename}`, threshold: 0.8 },
    providerResponse: { output: 'hello' },
    test: {},
  });
  expect(failed).toMatchObject({
    pass: false,
    score: 0.4,
    reason: 'JavaScript score 0.4 is less than threshold 0.8: partial match',
  });

  const passed = await runAssertion({
    assertion: { type: 'javascript', value: `file://${filename}`, threshold: 0.4 },
    providerResponse: { output: 'hello' },
    test: {},
  });
  expect(passed).toMatchObject({
    pass: true,
    score: 0.4,
    reason: 'partial match',
  });
});

it('reads a canonical data file URL with colons in its path', async () => {
  // On Windows the colon occurs in the drive prefix. POSIX also permits colons in filenames.
  const isWindows = process.platform === 'win32';
  const directory = createTempDir(isWindows ? 'fixtures-' : 'fixtures:');
  onTestFinished(() => removeTempDir(directory));
  const filename = path.join(directory, isWindows ? 'expected.txt' : 'grader.cjs:expected.txt');
  writeFileSync(filename, 'expected output');

  const result = await runAssertion({
    assertion: { type: 'equals', value: canonicalUrl(filename) },
    providerResponse: { output: 'expected output' },
    test: {},
  });

  expect(result).toMatchObject({ pass: true, score: 1 });
});

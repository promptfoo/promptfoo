import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, it, onTestFinished } from 'vitest';
import { runAssertion } from '../../src/assertions';
import cliState from '../../src/cliState';
import { createTempDir, removeTempDir } from '../util/utils';

it.each([
  { format: 'native', suffix: '', score: 0.25 },
  { format: 'native', suffix: ':grade', score: 0.75 },
  { format: 'native', suffix: ':grade/safety', score: 0.5 },
  { format: 'canonical', suffix: '', score: 0.25 },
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

    const reference =
      format === 'canonical'
        ? decodeURIComponent(pathToFileURL(filename).href)
        : `file://${filename}`;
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

it('reads a data file with colons in its path', async () => {
  // On Windows the colon occurs in the drive prefix. POSIX also permits colons in filenames.
  const isWindows = process.platform === 'win32';
  const directory = createTempDir(isWindows ? 'fixtures-' : 'fixtures:');
  onTestFinished(() => removeTempDir(directory));
  const filename = path.join(directory, isWindows ? 'expected.txt' : 'grader.cjs:expected.txt');
  writeFileSync(filename, 'expected output');

  const result = await runAssertion({
    assertion: { type: 'equals', value: `file://${filename}` },
    providerResponse: { output: 'expected output' },
    test: {},
  });

  expect(result).toMatchObject({ pass: true, score: 1 });
});

import fs from 'node:fs';
import path from 'node:path';

import { expect, it } from 'vitest';
import { runCli, setupOutputDir } from './runCli';

const directory = setupOutputDir();

it('scores whitespace and Porter stems with Natural in the built CLI', () => {
  const configPath = path.join(directory, 'config.json');
  const outputPath = path.join(directory, 'results.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      prompts: ['{{output}}'],
      providers: ['echo'],
      tests: [
        { vars: { output: '  hello world\n' }, assert: [{ type: 'meteor', value: 'hello world' }] },
        { vars: { output: 'cats running' }, assert: [{ type: 'meteor', value: 'cat runs' }] },
      ],
    }),
  );
  const { exitCode, stderr } = runCli(
    ['eval', '-c', configPath, '-o', outputPath, '--no-cache', '--no-write'],
    { entrypoint: true, env: { PROMPTFOO_CONFIG_DIR: path.join(directory, 'state') } },
  );
  expect(exitCode, stderr).toBe(0);
  const rows = JSON.parse(fs.readFileSync(outputPath, 'utf8')).results.results;
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row.success).toBe(true);
    expect(row.score).toBe(0.9375);
    expect(row.gradingResult.componentResults[0].reason).toBe('METEOR assertion passed');
  }
});

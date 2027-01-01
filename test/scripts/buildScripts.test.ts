import { execFileSync } from 'node:child_process';

import { expect, it } from 'vitest';

it.each(['build:tsdown', 'build:watch'])('starts tsdown via %s in the platform shell', (script) => {
  // Exercise the Windows command interpreter on Windows CI without leaving a watcher running.
  const output = execFileSync(process.execPath, ['--run', script, '--', '--version'], {
    encoding: 'utf8',
  });
  expect(output).toContain('tsdown/');
});

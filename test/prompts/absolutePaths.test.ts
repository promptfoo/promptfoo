import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, it, onTestFinished } from 'vitest';
import { readPrompts } from '../../src/prompts';
import { EchoProvider } from '../../src/providers/echo';
import { createTempDir, removeTempDir } from '../util/utils';

it('loads an absolute named prompt from outside the config directory and labels its source', async () => {
  // The checkout and temporary directory may be on different drives on Windows.
  const basePath = path.join(process.cwd(), 'config');
  const tempDir = createTempDir();
  onTestFinished(() => removeTempDir(tempDir));
  const filename = path.join(tempDir, 'prompt.cjs');
  writeFileSync(filename, 'exports.greet = ({ vars }) => "Hello " + vars.name;');

  const provider = new EchoProvider();
  const urls = new Set([`file://${filename}`, decodeURIComponent(pathToFileURL(filename).href)]);
  for (const url of urls) {
    const [prompt] = await readPrompts(`${url}:greet`, basePath, 'config');
    expect(prompt.label).toBe(`${path.relative(process.cwd(), filename)}:greet`);
    expect(await prompt.function?.({ vars: { name: 'Ada' }, provider })).toBe('Hello Ada');
  }
});

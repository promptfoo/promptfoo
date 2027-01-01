import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, it, onTestFinished } from 'vitest';
import { readPrompts } from '../../src/prompts';
import { loadApiProvider } from '../../src/providers';
import { EchoProvider } from '../../src/providers/echo';
import { relativeFilePath } from '../../src/util/pathUtils';
import { createTempDir, removeTempDir } from './utils';

function scriptFixture(name: string) {
  const directory = createTempDir();
  onTestFinished(() => removeTempDir(directory));
  const filename = path.join(directory, name);
  // Only the script needs to exist. Pick a config root on a different drive
  // even when the checkout and the temp directory are on the same drive.
  const baseRoot =
    process.platform === 'win32'
      ? directory.toUpperCase().startsWith('D:')
        ? 'C:/'
        : 'D:/'
      : process.cwd();
  const basePath = path.join(baseRoot, 'config');
  const canonicalUrl = decodeURIComponent(pathToFileURL(filename).href);
  return { directory, baseRoot, basePath, filename, canonicalUrl };
}

it('loads an absolute named prompt from outside the config directory and labels its source', async () => {
  const { baseRoot, basePath, filename, canonicalUrl } = scriptFixture('prompt.cjs');
  writeFileSync(filename, 'exports.greet = ({ vars }) => "Hello " + vars.name;');

  const provider = new EchoProvider();
  for (const url of new Set([`file://${filename}`, canonicalUrl])) {
    const [prompt] = await readPrompts(`${url}:greet`, basePath, 'config');
    expect(prompt.label).toBe(`${path.relative(baseRoot, filename)}:greet`);
    expect(await prompt.function?.({ vars: { name: 'Ada' }, provider })).toBe('Hello Ada');
  }
});

it.each([
  [
    'provider.py',
    'def reply(prompt, options, context):\n    return {"output": "Hello " + prompt}\n',
  ],
  [
    'provider.rb',
    'def reply(prompt, options, context)\n  { "output" => "Hello " + prompt }\nend\n',
  ],
])('calls the named export in %s outside the config directory', async (name, code) => {
  const { basePath, filename, canonicalUrl } = scriptFixture(name);
  writeFileSync(filename, code);
  const provider = await loadApiProvider(`${canonicalUrl}:reply`, {
    basePath,
    options: { config: { workers: 1 } },
  });
  try {
    await expect(provider.callApi('Ada')).resolves.toMatchObject({ output: 'Hello Ada' });
  } finally {
    await provider.cleanup?.();
  }
});

it('reports the absolute missing Go source in the target module', async () => {
  const { directory, basePath, filename, canonicalUrl } = scriptFixture('missing.go');
  writeFileSync(path.join(directory, 'go.mod'), 'module fixture\n');
  const provider = await loadApiProvider(canonicalUrl, { basePath });
  await expect(provider.callApi('Ada')).rejects.toMatchObject({ code: 'ENOENT', path: filename });
});

it('preserves the target when resolving paths across shares on one host', () => {
  const base = path.normalize('//server/share-a/config');
  const target = path.normalize('//server/share-b/scripts/prompt.cjs');
  expect(path.resolve(base, relativeFilePath(base, target))).toBe(target);
});

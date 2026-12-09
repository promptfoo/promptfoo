import path from 'node:path';

import { expect, it } from 'vitest';
import { createScriptBasedProviderFactory } from '../../src/providers/scriptBasedProvider';
import { ScriptCompletionProvider } from '../../src/providers/scriptCompletion';

const factory = createScriptBasedProviderFactory('runner', 'py', ScriptCompletionProvider);

it('accepts prefixed scripts or matching file URLs with an optional function suffix', () => {
  expect(factory.test('runner:script')).toBe(true);
  expect(factory.test('file://script.py')).toBe(true);
  expect(factory.test('file://script.py:handler')).toBe(true);
  expect(factory.test('file://script.js')).toBe(false);
  expect(factory.test('unrelated:script.py')).toBe(false);
});

it('keeps relative paths local and resolves cloud paths from the working directory', async () => {
  const file = 'runner.py:handler';
  const ctx = { basePath: path.resolve('configs') };
  const local = await factory.create('runner:' + file, {}, ctx);
  const cloud = await factory.create('file://' + file, { config: { isCloudConfig: true } }, ctx);
  expect(local.id()).toBe('exec:' + file);
  expect(cloud.id()).toBe('exec:' + path.resolve(file));
});

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { tsImport } from 'tsx/esm/api';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTempDir, removeTempDir } from '../util/utils';

import type { ApiProvider, ProviderOptions } from '../../src/types/providers';

const formats = [
  'basic/customProvider.js',
  'basic/customProvider.cjs',
  'mjs/customProvider.mjs',
  'typescript/customProvider.ts',
  'embeddings/customProvider.js',
];
const response = {
  choices: [{ message: { content: 'fixture' } }],
  data: [{ embedding: [1, 2] }],
  usage: { total_tokens: 2, prompt_tokens: 1, completion_tokens: 1 },
};

describe.each(formats)('%s environment settings', (file) => {
  let directory: string;
  let Provider: new (options: ProviderOptions) => ApiProvider;

  beforeAll(async () => {
    directory = createTempDir();
    // Load the unmodified example with a local stand-in for the package it imports.
    // This exercises each module format without requiring a built promptfoo package.
    const filename = path.join(directory, path.basename(file));
    fs.copyFileSync(path.resolve('examples/provider-custom', file), filename);
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({
        name: 'promptfoo',
        type: 'commonjs',
        exports: './fixture.cjs',
      }),
    );
    fs.writeFileSync(
      path.join(directory, 'fixture.cjs'),
      `
      const cache = {
        async fetchWithCache(url,init) {
          return {data:await (await fetch(url,init)).json()};
        },
      };
      module.exports = {cache, default:{cache}};
    `,
    );
    const mod = await tsImport(pathToFileURL(filename).href, import.meta.url);
    Provider = typeof mod.default === 'function' ? mod.default : mod.default.default;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  afterAll(() => removeTempDir(directory));

  it.each([
    {
      name: 'prefers config over the scoped key and host key',
      hostKey: 'late-file',
      options: { config: { apiKey: 'explicit' }, env: { OPENAI_API_KEY: 'scoped' } },
      expected: 'explicit',
    },
    {
      name: 'prefers the scoped key over the host key',
      hostKey: 'late-file',
      options: { env: { OPENAI_API_KEY: 'scoped' } },
      expected: 'scoped',
    },
    { name: 'reads the latest host key', options: {}, hostKey: 'late-file', expected: 'late-file' },
    { name: 'rejects a missing key', options: {}, hostKey: undefined },
    {
      name: 'lets a blank scoped key mask the host key',
      hostKey: 'late-file',
      options: { env: { OPENAI_API_KEY: '' } },
    },
    {
      name: 'lets a blank config key mask the scoped and host keys',
      hostKey: 'late-file',
      options: { config: { apiKey: '' }, env: { OPENAI_API_KEY: 'scoped' } },
    },
  ])('$name', async ({ options, hostKey, expected }) => {
    vi.stubEnv('OPENAI_API_KEY', 'initial-host');
    const authorizationHeaders: (string | null)[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      authorizationHeaders.push(new Headers(init.headers).get('authorization'));
      return Response.json(response);
    });
    const provider = new Provider(options);
    vi.stubEnv('OPENAI_API_KEY', hostKey);

    const result = file.startsWith('embeddings/')
      ? await provider.callEmbeddingApi!('fixture')
      : await provider.callApi('fixture');

    if (expected === undefined) {
      expect(result).toEqual({ error: 'OPENAI_API_KEY is required' });
      expect(authorizationHeaders).toHaveLength(0);
    } else {
      expect(authorizationHeaders).toEqual([`Bearer ${expected}`]);
      expect(result).toMatchObject(
        file.startsWith('embeddings/') ? { embedding: [1, 2] } : { output: 'fixture' },
      );
    }
  });
});

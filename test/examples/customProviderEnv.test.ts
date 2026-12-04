import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { transformSync } from 'esbuild';
import { describe, expect, it } from 'vitest';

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

// Load the actual examples without requiring a built or published promptfoo package.
// Only the outgoing request dependencies are replaced.
function loadExample(
  file: string,
  env: NodeJS.ProcessEnv,
  recordRequest: (init: RequestInit) => void,
) {
  const filename = path.resolve('examples/provider-custom', file);
  const source = fs.readFileSync(filename, 'utf8');
  const { code } = transformSync(source, {
    sourcefile: filename,
    loader: file.endsWith('.ts') ? 'ts' : 'js',
    target: 'es2022',
    format: 'cjs',
  });
  const exports = {};
  const module = { exports };
  new vm.Script(code, { filename }).runInNewContext({
    module,
    exports,
    process: { env },
    fetch: async (_url: string, init: RequestInit) => {
      recordRequest(init);
      return Response.json(response);
    },
    require: (name: string) => {
      expect(name).toBe('promptfoo');
      const cache = {
        fetchWithCache: async (_url: string, init: RequestInit) => {
          recordRequest(init);
          return { data: response };
        },
      };
      return { __esModule: true, cache, default: { cache } };
    },
  });
  return (
    typeof module.exports === 'function'
      ? module.exports
      : (module.exports as { default: unknown }).default
  ) as new (
    options: ProviderOptions,
  ) => ApiProvider;
}

describe.each(formats)('%s environment settings', (file) => {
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
    const env: NodeJS.ProcessEnv = { OPENAI_API_KEY: 'initial-host' };
    const authorizationHeaders: (string | null)[] = [];
    const Provider = loadExample(file, env, (init) => {
      authorizationHeaders.push(new Headers(init.headers).get('authorization'));
    });
    const provider = new Provider(options);
    env.OPENAI_API_KEY = hostKey;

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

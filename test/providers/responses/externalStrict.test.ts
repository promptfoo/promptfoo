import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, aroundEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { loadApiProvider } from '../../../src/providers';
import { AzureResponsesProvider } from '../../../src/providers/azure/responses';
import { OpenAiResponsesProvider } from '../../../src/providers/openai/responses';
import { XAIResponsesProvider } from '../../../src/providers/xai/responses';
import { createTempDir, removeTempDir } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { withoutCache } from '../openai/shared';

const http = mockHttp('OPENAI_');
aroundEach(withoutCache);
afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each([AzureResponsesProvider, OpenAiResponsesProvider, XAIResponsesProvider])(
  '%s Responses strict mode',
  (Provider) => {
    function provider(strict: string | boolean | null, fallback?: string) {
      const dir = createTempDir();
      onTestFinished(() => removeTempDir(dir));
      const file = join(dir, 'format.json');
      const json_schema = { name: 'fixture', schema: { type: 'object' }, strict };
      writeFileSync(file, JSON.stringify({ type: 'json_schema', json_schema, strict: fallback }));
      return new Provider('fixture', {
        config: {
          apiBaseUrl: 'https://example.test',
          apiKey: 'fixture',
          response_format: `file://${file}` as const,
        },
      });
    }

    it.each(['{{ env.STRICT_TEST }}', '{{ env.MISSING_STRICT_TEST == "true" }}'])(
      'renders %s without a prompt context unless templating is disabled',
      async (strict) => {
        vi.stubEnv('STRICT_TEST', 'false');
        vi.stubEnv('MISSING_STRICT_TEST', undefined);
        const api = provider(strict);
        http.mockResolvedValueOnce(Response.json({ output: [] }));
        await api.callApi('test');
        const body = await http.mock.calls[0][0].json();
        expect(body.text.format.strict).toBe(false);

        vi.stubEnv('PROMPTFOO_DISABLE_TEMPLATING', 'true');
        await expect(api.callApi('test')).rejects.toThrow('strict must be a boolean');
        expect(http).toHaveBeenCalledTimes(1);
      },
    );

    it('validates a flat strict template only when the nested setting is absent', async () => {
      const fallback = '{{ missing }}';
      http.mockResolvedValueOnce(Response.json({ output: [] }));
      await provider(false, fallback).callApi('test');
      expect((await http.mock.calls[0][0].json()).text.format.strict).toBe(false);

      await expect(provider(null, fallback).callApi('test')).rejects.toThrow(
        'strict must be a boolean',
      );
      expect(http).toHaveBeenCalledTimes(1);
    });

    it('rejects template syntax supplied by a variable without rendering it again', async () => {
      vi.stubEnv('STRICT_TEST', 'false');
      const api = provider('{{ flag }}');
      await expect(
        api.callApi('test', {
          vars: { flag: '{{ env.STRICT_TEST }}' },
          prompt: { raw: 'test', label: 'test' },
        }),
      ).rejects.toThrow('strict must be a boolean');
      expect(http).not.toHaveBeenCalled();
    });
  },
);

it.each(['azure', 'xai'])('does not render %s loader substitutions again', async (vendor) => {
  const literal = '{{ env.CANARY }}';
  vi.stubEnv('CANARY', 'false');
  const load = (strict: boolean | string) =>
    loadApiProvider(`${vendor}:responses:fixture`, {
      options: {
        env: { DESC: literal },
        config: {
          apiKey: 'fixture',
          apiBaseUrl: 'https://example.test',
          response_format: {
            type: 'json_schema',
            strict,
            schema: { type: 'object', description: '{{ env.DESC }}' },
          },
        },
      },
    });
  http.mockResolvedValueOnce(Response.json({ output: [] }));
  await (await load(false)).callApi('test');
  expect((await http.mock.calls[0][0].json()).text.format).toMatchObject({
    strict: false,
    schema: { description: literal },
  });
  const injected = await load('{{ env.DESC }}');
  await expect(injected.callApi('test')).rejects.toThrow('strict must be a boolean');
  expect(http).toHaveBeenCalledTimes(1);
});

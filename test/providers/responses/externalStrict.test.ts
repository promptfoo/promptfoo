import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, aroundEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { loadApiProvider } from '../../../src/providers';
import { AzureResponsesProvider } from '../../../src/providers/azure/responses';
import { OpenAiResponsesProvider } from '../../../src/providers/openai/responses';
import { XAIResponsesProvider } from '../../../src/providers/xai/responses';
import { renderEnvOnlyInObject } from '../../../src/util/render';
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
        http.mockResolvedValueOnce(
          Response.json({
            output: [{ type: 'message', content: [{ type: 'output_text', text: '{}' }] }],
          }),
        );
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

describe.each(['azure', 'openai', 'xai'])('%s inline Responses format', (vendor) => {
  it.each(['direct', 'declared', 'map', 'templated map'])(
    'keeps loader substitutions literal for a %s provider',
    async (source) => {
      vi.stubEnv('FORMAT_CANARY', 'unexpected-second-lookup');
      const literal = '{{ env.FORMAT_CANARY }}';
      vi.stubEnv('FORMAT_DESCRIPTION', literal);
      const fields = {
        name: 'fixture',
        strict: '{{ env.FORMAT_STRICT }}',
        schema: { type: 'object', description: '{{ env.FORMAT_DESCRIPTION }}' },
      };
      const id = `${vendor}:responses:fixture`;
      vi.stubEnv('FORMAT_ROUTE', id);
      const route = source === 'templated map' ? '{{ env.FORMAT_ROUTE }}' : id;
      const options = {
        id,
        env: { FORMAT_STRICT: 'false', FORMAT_KEY: 'fixture' },
        config: {
          apiBaseUrl: 'https://example.test',
          apiKey: '{{ env.FORMAT_KEY }}',
          response_format: {
            type: 'json_schema',
            ...(source.endsWith('map') ? { json_schema: fields } : fields),
          },
        },
      };
      const loaded = source.endsWith('map')
        ? renderEnvOnlyInObject({ [route]: { ...options, id: 'alias' } })[route]
        : renderEnvOnlyInObject(options);
      const provider = await loadApiProvider(route, {
        options: source === 'direct' ? options : loaded,
      });
      expect(provider.config.apiKey).toBe('fixture');
      http.mockResolvedValueOnce(Response.json({ output: [] }));
      const vars = { env: { FORMAT_STRICT: 'true', FORMAT_DESCRIPTION: 'shadowed' } };
      await provider.callApi(
        'test',
        source === 'declared' ? { vars, prompt: { raw: 'test', label: 'test' } } : undefined,
      );
      expect((await http.mock.calls[0][0].json()).text.format).toMatchObject({
        strict: false,
        schema: { description: literal },
      });
    },
  );
});

it('defers a bare openai map key while leaving other providers alone', () => {
  const schema = { type: 'object', description: '{{ env.DESCRIPTION }}' };
  const config = { response_format: { type: 'json_schema', schema } };
  const entry = { id: 'alias', config };
  const result = renderEnvOnlyInObject(
    { openai: entry, 'other:model': entry },
    { DESCRIPTION: 'rendered' },
  );
  expect(result.openai.config.response_format.schema).toEqual(schema);
  expect(result['other:model'].config.response_format.schema.description).toBe('rendered');
});

it('retains explicitly referenced aliases that do not win endpoint selection', async () => {
  const provider = await loadApiProvider('openai:responses:fixture', {
    env: { OPENAI_BASE_URL: 'https://suite.test' },
    options: {
      env: { OPENAI_API_HOST: 'provider.test' },
      config: {
        apiKey: 'fixture',
        response_format: {
          type: 'json_schema',
          schema: { type: 'object', description: '{{ env.OPENAI_BASE_URL }}' },
        },
      },
    },
  });
  http.mockResolvedValueOnce(Response.json({ output: [] }));
  await provider.callApi('test');
  const request = http.mock.calls[0][0];
  expect(request.url).toContain('provider.test');
  expect((await request.json()).text.format.schema.description).toBe('https://suite.test');
});

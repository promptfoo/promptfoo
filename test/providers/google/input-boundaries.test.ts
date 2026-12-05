import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
import cliState from '../../../src/cliState';
import { GeminiProviderOptionsInputSchema } from '../../../src/contracts';
import { runEval } from '../../../src/evaluator';
import { renderPrompt } from '../../../src/evaluatorHelpers';
import { matchesSearchRubric } from '../../../src/matchers/search';
import { loadApiProvider, loadApiProviders } from '../../../src/providers';
import { geminiFormatAndSystemInstructions } from '../../../src/providers/google/util';
import telemetry from '../../../src/telemetry';
import { mockProcessEnv } from '../../util/utils';

import type { GoogleProviderConfig } from '../../../src/providers/google/types';

const fixtures = fileURLToPath(new URL('../../fixtures/google-media/', import.meta.url));
const model = 'gemini-2.5-pro';
const functionCall = { functionCall: { name: 'get_weather', args: { location: 'Boston' } } };
const declarations = [{ name: 'get_weather' }];
type Route = 'Studio' | 'Vertex Express';

describe('Google media and tool-policy input boundaries', () => {
  const fetchMock = vi.fn<typeof fetch>();
  let restoreEnv: () => void;
  let previousBasePath: typeof cliState.basePath;
  let previousConfig: typeof cliState.config;
  let temporaryDirectory: string;

  beforeEach(async () => {
    previousBasePath = cliState.basePath;
    previousConfig = cliState.config;
    cliState.basePath = undefined;
    cliState.config = undefined;
    restoreEnv = mockProcessEnv({
      GOOGLE_API_KEY: undefined,
      GEMINI_API_KEY: undefined,
      GOOGLE_GENERATIVE_AI_API_KEY: undefined,
      PALM_API_KEY: undefined,
      VERTEX_API_KEY: undefined,
      GOOGLE_API_HOST: undefined,
      GOOGLE_API_BASE_URL: undefined,
      VERTEX_API_HOST: undefined,
      GOOGLE_GENAI_API_HOST: undefined,
      GOOGLE_GENAI_USE_VERTEXAI: undefined,
      PROMPTFOO_DISABLE_MULTIMEDIA_AS_BASE64: undefined,
      PROMPTFOO_DISABLE_TELEMETRY: 'true',
      HTTP_PROXY: undefined,
      HTTPS_PROXY: undefined,
      ALL_PROXY: undefined,
      http_proxy: undefined,
      https_proxy: undefined,
      all_proxy: undefined,
    });
    temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'google-input-boundary-'));
    // Keep the telemetry-disabled event outside the provider transport oracle.
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () =>
      Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }),
    );
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    restoreEnv();
    cliState.basePath = previousBasePath;
    cliState.config = previousConfig;
    await rm(temporaryDirectory, { recursive: true, force: true });
  });

  it.each([undefined, 'google_search', 'googleSearch'])(
    'uses the grounded Gemini endpoint for search grading with tool spelling %s',
    async (spelling) => {
      const model = spelling ? 'gemini-2.5-pro' : 'gemini-3.8-flash';
      const verdict = { pass: true, score: 1, reason: 'grounded' };
      fetchMock.mockResolvedValue(
        Response.json({
          candidates: [{ content: { parts: [{ text: JSON.stringify(verdict) }] } }],
        }),
      );
      vi.stubEnv('OPENAI_API_KEY', spelling ? 'competing-key' : undefined);
      vi.stubEnv('ANTHROPIC_API_KEY', undefined);
      vi.stubEnv('AZURE_OPENAI_DEPLOYMENT_NAME', undefined);
      vi.stubEnv('GEMINI_API_KEY', 'google-fixture');
      try {
        const provider = spelling
          ? await loadApiProvider('google:' + model, {
              options: { id: 'grader', config: { tools: [{ [spelling]: {} }] } },
            })
          : undefined;
        const result = await withCacheEnabled(false, () =>
          matchesSearchRubric('current facts', 'answer', { provider }),
        );
        expect(result).toMatchObject(verdict);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(String(url)).toContain(
          'generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent',
        );
        expect(JSON.parse(String(init?.body)).tools).toEqual([{ googleSearch: {} }]);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  async function load(
    route: Route,
    config: GoogleProviderConfig = {},
    id?: string,
    providerPrefix?: 'palm',
  ) {
    const options = {
      id,
      config: {
        apiKey: 'test-input-key',
        ...(route === 'Vertex Express'
          ? { expressMode: true, region: 'global' }
          : { vertexai: false }),
        ...config,
      },
    };
    if (providerPrefix === 'palm') {
      const [provider] = await loadApiProviders([{ id: `palm:${model}`, config: options.config }]);
      return provider;
    }
    return loadApiProvider(
      `${providerPrefix ?? (route === 'Studio' ? 'google' : 'vertex')}:${model}`,
      { options },
    );
  }

  function requestBody(route: Route, streaming = false) {
    const action = streaming ? 'streamGenerateContent' : 'generateContent';
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(
      route === 'Vertex Express'
        ? `https://aiplatform.googleapis.com/v1/publishers/google/models/${model}:${action}`
        : `https://generativelanguage.googleapis.com/v1beta/models/${model}:${action}`,
    );
    expect(options?.method).toBe('POST');
    const headers = new Headers(options?.headers);
    expect(headers.get('x-goog-api-key')).toBe('test-input-key');
    expect(headers.get('content-type')).toBe('application/json');
    expect(typeof options?.body).toBe('string');
    return JSON.parse(options?.body as string);
  }

  describe.each<Route>(['Studio', 'Vertex Express'])('%s', (route) => {
    it('loads template-selected tool files from the portable configuration', async () => {
      const file = path.join(temporaryDirectory, 'tools.json');
      const tools = [{ functionDeclarations: declarations }];
      await writeFile(file, JSON.stringify(tools));
      const vertex = route === 'Vertex Express';
      const options = GeminiProviderOptionsInputSchema.parse({
        id: `${vertex ? 'vertex' : 'google'}:${model}`,
        config: {
          apiKey: 'test-input-key',
          ...(vertex ? { expressMode: true, region: 'global' } : {}),
          tools: vertex ? ['{{ toolFile }}'] : '{{ toolFile }}',
        },
      });
      const provider = await loadApiProvider(options.id, { options });
      const response = await withCacheEnabled(false, () =>
        provider.callApi('Weather', {
          prompt: { raw: 'Weather', label: 'Weather' },
          vars: { toolFile: `file://${file}` },
        }),
      );
      expect(response.error).toBeUndefined();
      expect(requestBody(route).tools).toEqual(tools);
    });

    it.each(
      ['object', 'array'].flatMap((form) =>
        ['willContinue', 'partialArgs'].map((field) => ({ form, field })),
      ),
    )(
      'preserves ordinary JSON $form containing $field in the response',
      async ({ form, field }) => {
        const envelope = {
          functionCall: {
            name: 'example',
            ...(field === 'willContinue'
              ? { willContinue: true }
              : { partialArgs: [{ jsonPath: '$.value', numberValue: 1 }] }),
          },
        };
        const output = JSON.stringify(form === 'array' ? [envelope] : envelope, null, 2);
        fetchMock.mockImplementation(async () =>
          Response.json({
            candidates: [{ content: { parts: [{ text: output }] } }],
            usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 2, totalTokenCount: 10 },
          }),
        );
        const provider = await load(route);
        const response = await withCacheEnabled(false, () =>
          provider.callApi('Explain this example'),
        );
        expect(response.error).toBeUndefined();
        expect(response.output).toBe(output);
        expect(response.tokenUsage).toMatchObject({ prompt: 8, completion: 2, total: 10 });
        expect(response.cost).toEqual(expect.any(Number));
        if (route === 'Vertex Express') {
          expect(response).not.toHaveProperty('raw');
        } else {
          expect(response.raw).toBeDefined();
        }
        expect(response.cached).not.toBe(true);
        requestBody(route);
      },
    );

    it.each(['isom', 'mp42'])(
      'keeps loaded %s M4A provenance when callApi omits the optional test',
      async (brand) => {
        // A BMFF identification prefix proves representation, not audio decoding.
        const bytes = Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex');
        bytes.write(brand, 8, 'ascii');
        const file = path.join(temporaryDirectory, 'recording.m4a');
        await writeFile(file, bytes);
        const encoded = bytes.toString('base64');
        const vars = { alias: '{{audio}}', audio: `file://${file}` };
        const prompt = { raw: '{{alias}}', label: 'loaded-m4a' };
        const provider = await load(route, {}, 'My Gemini');
        const rendered = await renderPrompt(prompt, vars, {}, provider);
        expect(rendered).toBe(encoded);
        expect(Object.keys(vars)).toEqual(['alias', 'audio']);
        expect(JSON.stringify(vars)).toBe(JSON.stringify({ alias: encoded, audio: encoded }));
        expect(JSON.parse(JSON.stringify({ ...vars }))).toEqual({ alias: encoded, audio: encoded });

        const response = await withCacheEnabled(false, () =>
          provider.callApi(rendered, { vars, prompt }),
        );
        expect(response.error).toBeUndefined();
        expect(response.output).toBe('ok');
        const body = requestBody(route);
        expect(body.contents[0].parts[0].inlineData.mimeType).toBe('audio/mp4');
        expect(body).toEqual({
          contents: [
            { role: 'user', parts: [{ inlineData: { mimeType: 'audio/mp4', data: encoded } }] },
          ],
          generationConfig: {},
        });
      },
    );

    it.each([
      ['vorbis-theora.ogg', 'audio/ogg'],
      ['opus-theora.ogg', 'audio/ogg'],
      ['vorbis-ordinary.ogg', 'audio/ogg'],
      ['opus-ordinary.ogg', 'audio/ogg'],
      ['skeleton-vorbis.ogg', 'audio/ogg'],
      ['skeleton-opus.ogg', 'audio/ogg'],
      ['skeleton-theora.ogg', undefined],
      ['webm-4004.webm', 'video/webm'],
      ['webm-84.webm', 'video/webm'],
      ['theora.ogg', undefined],
      ['matroska.mkv', undefined],
    ])('renders real file %s into the exact request part', async (name, mimeType) => {
      const file = path.join(fixtures, name!);
      const encoded = readFileSync(file).toString('base64');
      const originalVars = { media: `file://${file}` };
      const vars = { ...originalVars };
      const prompt = { raw: '{{media}}', label: 'media' };
      const provider = await load(route);
      const rendered = await renderPrompt(prompt, vars, {}, provider);
      expect(rendered).toBe(encoded);
      expect(vars.media).toBe(encoded);
      expect(originalVars.media).toBe(`file://${file}`);

      const response = await withCacheEnabled(false, () =>
        provider.callApi(rendered, { vars, prompt, test: { vars: originalVars } }),
      );
      expect(response.error).toBeUndefined();
      expect(response.output).toBe('ok');
      const parts = mimeType ? [{ inlineData: { mimeType, data: encoded } }] : [{ text: encoded }];
      expect(requestBody(route)).toEqual({
        contents: [{ role: 'user', parts }],
        generationConfig: {},
      });
    });

    it('does not classify an isolated Skeleton metadata page as audio', async () => {
      // The first page contains the 64-byte Skeleton identification packet only.
      const encoded = readFileSync(path.join(fixtures, 'skeleton-vorbis.ogg'))
        .subarray(0, 92)
        .toString('base64');
      const provider = await load(route);

      const response = await withCacheEnabled(false, () =>
        provider.callApi(encoded, {
          vars: { media: encoded },
          prompt: { raw: '{{media}}', label: 'skeleton-metadata' },
        }),
      );

      expect(response.error).toBeUndefined();
      expect(response.output).toBe('ok');
      expect(requestBody(route)).toEqual({
        contents: [{ role: 'user', parts: [{ text: encoded }] }],
        generationConfig: {},
      });
    });

    it.each(
      route === 'Studio'
        ? (['default', 'custom', 'palm'] as const)
        : (['default', 'custom'] as const),
    )('keeps M4A file provenance with %s provider identification', async (identification) => {
      // A bounded BMFF identification fixture tests MIME provenance, not audio decoding.
      const bytes = Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex');
      const file = path.join(temporaryDirectory, 'recording.M4A');
      await writeFile(file, bytes);
      const encoded = bytes.toString('base64');
      const provider = await load(
        route,
        {},
        identification === 'custom' ? 'My Gemini' : undefined,
        identification === 'palm' ? 'palm' : undefined,
      );
      const actualRoute = identification === 'palm' ? 'Studio' : route;
      const originalVars = { media: `file://${file}` };
      const vars = { ...originalVars };
      const prompt = { raw: '{{media}}', label: 'm4a' };
      const rendered = await renderPrompt(prompt, vars, {}, provider);
      expect(rendered).toBe(encoded);
      expect(vars.media).toBe(encoded);
      if (identification === 'custom') {
        expect(provider.id()).toBe('My Gemini');
      }
      const response = await withCacheEnabled(false, () =>
        provider.callApi(rendered, { vars, prompt, test: { vars: originalVars } }),
      );
      expect(response.error).toBeUndefined();
      expect(response.output).toBe('ok');
      expect(requestBody(actualRoute)).toEqual({
        contents: [
          { role: 'user', parts: [{ inlineData: { mimeType: 'audio/mp4', data: encoded } }] },
        ],
        generationConfig: {},
      });
    });

    it.each([
      ['isom', 'file-first'],
      ['isom', 'alias-first'],
      ['mp42', 'file-first'],
      ['mp42', 'alias-first'],
    ])('preserves M4A aliases for %s with %s variables', async (brand, order) => {
      // Only the BMFF identification prefix is needed for this representation boundary.
      const bytes = Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex');
      bytes.write(brand, 8, 'ascii');
      const file = path.join(temporaryDirectory, 'recording.m4a');
      await writeFile(file, bytes);
      const encoded = bytes.toString('base64');
      const originalVars =
        order === 'file-first'
          ? { audio: `file://${file}`, alias: '{{audio}}' }
          : { alias: '{{audio}}', audio: `file://${file}` };
      const vars = { ...originalVars };
      const prompt = { raw: '{{audio}}', label: 'm4a-alias' };
      const provider = await load(route);
      const rendered = await renderPrompt(prompt, vars, {}, provider);
      expect(rendered).toBe(encoded);
      expect(JSON.parse(JSON.stringify(vars))).toEqual({ audio: encoded, alias: encoded });
      expect(originalVars).toEqual({ audio: `file://${file}`, alias: '{{audio}}' });

      const response = await withCacheEnabled(false, () =>
        provider.callApi(rendered, { vars, prompt, test: { vars: originalVars } }),
      );
      expect(response.error).toBeUndefined();
      expect(response.output).toBe('ok');
      const body = requestBody(route);
      expect(body.contents[0].parts[0].inlineData.mimeType).toBe('audio/mp4');
      expect(body).toEqual({
        contents: [
          { role: 'user', parts: [{ inlineData: { mimeType: 'audio/mp4', data: encoded } }] },
        ],
        generationConfig: {},
      });
      expect(JSON.parse(JSON.stringify(vars))).toEqual({ audio: encoded, alias: encoded });
      expect(originalVars).toEqual({ audio: `file://${file}`, alias: '{{audio}}' });
    });

    it.each([
      ['ANY', 'NONE', true, 'native'],
      ['NONE', 'ANY', false, 'native'],
      ['ANY', 'NONE', true, 'JSON object'],
      ['NONE', 'ANY', false, 'JSON object'],
      ['ANY', 'NONE', true, 'JSON array'],
      ['NONE', 'ANY', false, 'JSON array'],
    ] as const)(
      'uses winning passthrough %s over explicit %s (enabled: %s, form: %s)',
      async (mode, explicitMode, enabled, form) => {
        const marker = path.join(temporaryDirectory, 'loaded.txt');
        await writeFile(
          path.join(temporaryDirectory, 'tools.mjs'),
          `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, 'loaded');
export function getTools() { return { functionDeclarations: ${JSON.stringify(declarations)} }; }
`,
        );
        const callback = vi.fn(async () => 'callback:Boston');
        const provider = await load(route, {
          basePath: temporaryDirectory,
          tools: [
            { googleSearch: {} },
            `file://${path.join(temporaryDirectory, 'tools.mjs')}:getTools`,
          ] as GoogleProviderConfig['tools'],
          functionToolCallbacks: { get_weather: callback },
          toolConfig: { functionCallingConfig: { mode: explicitMode } },
          passthrough: { toolConfig: { functionCallingConfig: { mode } } },
        });
        const originalOutput =
          form === 'native'
            ? [functionCall]
            : JSON.stringify(form === 'JSON array' ? [functionCall] : functionCall);
        fetchMock.mockImplementation(async () =>
          Response.json({
            candidates: [
              {
                content: {
                  parts:
                    typeof originalOutput === 'string'
                      ? [{ text: originalOutput }]
                      : originalOutput,
                },
              },
            ],
          }),
        );
        const response = await withCacheEnabled(false, () => provider.callApi('Weather'));
        expect(response.error).toBeUndefined();
        const body = requestBody(route);
        expect(body.toolConfig).toEqual({ functionCallingConfig: { mode } });
        expect(body.tools).toEqual(
          enabled
            ? [{ googleSearch: {} }, { functionDeclarations: declarations }]
            : [{ googleSearch: {} }],
        );
        expect(body).not.toHaveProperty('tool_config');
        expect(body).not.toHaveProperty('functionToolCallbacks');
        if (enabled) {
          expect(readFileSync(marker, 'utf8')).toBe('loaded');
          expect(callback).toHaveBeenCalledExactlyOnceWith('{"location":"Boston"}');
          expect(response.output).toBe('callback:Boston');
        } else {
          expect(() => readFileSync(marker)).toThrow();
          expect(callback).not.toHaveBeenCalled();
          expect(response.output).toEqual(originalOutput);
        }
      },
    );
    it.each([
      [
        'valid partial argument',
        { partialArgs: [{ jsonPath: '$.location', stringValue: 'Boston' }] },
        true,
      ],
      [
        'out-of-bounds array index',
        { partialArgs: [{ jsonPath: '$.items[10001]', stringValue: 'Boston' }] },
        false,
      ],
      ['incomplete argument JSON', { args: '{' }, false],
    ] as const)('validates streamed JSON envelopes: %s', async (_name, fragment, executes) => {
      const callback = vi.fn(async () => 'streamed:Boston');
      const provider = await load(route, {
        streaming: true,
        toolConfig: { functionCallingConfig: { streamFunctionCallArguments: true } },
        functionToolCallbacks: { get_weather: callback },
      });
      const output = JSON.stringify([{ functionCall: { name: 'get_weather', ...fragment } }]);
      fetchMock.mockImplementation(async () =>
        Response.json([{ candidates: [{ content: { parts: [{ text: output }] } }] }]),
      );
      const response = await withCacheEnabled(false, () => provider.callApi('Weather'));
      expect(response.error).toBeUndefined();
      expect(response.output).toBe(executes ? 'streamed:Boston' : output);
      if (executes) {
        expect(callback).toHaveBeenCalledExactlyOnceWith('{"location":"Boston"}');
      } else {
        expect(callback).not.toHaveBeenCalled();
      }
      expect(requestBody(route, true).toolConfig).toEqual({
        functionCallingConfig: { streamFunctionCallArguments: true },
      });
    });

    it.each([
      ['plain text', 'Weather is sunny', false],
      ['malformed JSON', '{"functionCall":', false],
      ['unknown name', JSON.stringify({ functionCall: { name: 'unknown', args: {} } }), false],
      ['non-string name', JSON.stringify({ functionCall: { name: 42, args: {} } }), false],
      [
        'malformed arguments',
        JSON.stringify({ functionCall: { name: 'get_weather', args: '{' } }),
        false,
      ],
      [
        'unconfigured argument stream',
        JSON.stringify({
          functionCall: {
            name: 'get_weather',
            partialArgs: [{ jsonPath: '$.location', stringValue: 'Boston' }],
          },
        }),
        true,
      ],
    ] as const)(
      'preserves %s without executing a JSON callback',
      async (_name, output, hasError) => {
        const callback = vi.fn(async () => 'must not execute');
        const provider = await load(route, { functionToolCallbacks: { get_weather: callback } });
        fetchMock.mockImplementation(async () =>
          Response.json({ candidates: [{ content: { parts: [{ text: output }] } }] }),
        );
        const response = await withCacheEnabled(false, () => provider.callApi('Weather'));
        if (hasError) {
          expect(response.error).toContain('Streamed function-call arguments require');
        } else {
          expect(response.error).toBeUndefined();
          expect(response.output).toBe(output);
        }
        expect(callback).not.toHaveBeenCalled();
        requestBody(route);
      },
    );
  });

  describe.each<Route>(['Studio', 'Vertex Express'])('%s registers', (route) => {
    it.each([
      { brand: 'isom', replacement: 'M4A file' },
      { brand: 'mp42', replacement: 'M4A file' },
      { brand: 'isom', replacement: 'MP4 file' },
      { brand: 'mp42', replacement: 'MP4 file' },
      { brand: 'isom', replacement: 'raw MP4' },
    ])(
      'loads a $replacement $brand register produced by a previous actual runEval',
      async ({ brand, replacement }) => {
        // A BMFF identification prefix proves request representation, not codec decoding.
        const bytes = Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex');
        bytes.write(brand, 8, 'ascii');
        const currentAudio = replacement === 'M4A file';
        const file = path.join(temporaryDirectory, currentAudio ? 'stored.m4a' : 'clip.mp4');
        await writeFile(file, bytes);
        const encoded = bytes.toString('base64');
        const storedOutput = replacement === 'raw MP4' ? encoded : `file://${file}`;
        // The stale original is deliberately absent: replacement must occur before loading.
        const oldFile = path.join(temporaryDirectory, 'old.m4a');
        const originalTest: { vars: Record<string, string> } = currentAudio
          ? { vars: { alias: '{{audio}}' } }
          : { vars: { audio: `file://${oldFile}` } };
        const originalVars = originalTest.vars;
        const originalSnapshot = structuredClone(originalTest);
        const provider = await load(route);
        const registers = {};
        const options = {
          provider,
          registers,
          conversations: {},
          delay: 0,
          testIdx: 0,
          promptIdx: 0,
          repeatIndex: 0,
          isRedteam: false,
        };
        fetchMock.mockImplementationOnce(async () =>
          Response.json({ candidates: [{ content: { parts: [{ text: storedOutput }] } }] }),
        );
        const first = await withCacheEnabled(false, () =>
          runEval({
            ...options,
            prompt: { raw: 'Return the recording path', label: 'producer' },
            test: { options: { storeOutputAs: 'audio' } },
          }),
        );
        expect(first[0].success).toBe(true);
        expect(registers).toEqual({ audio: storedOutput });
        requestBody(route);
        fetchMock.mockClear();

        const second = await withCacheEnabled(false, () =>
          runEval({
            ...options,
            testIdx: 1,
            prompt: { raw: currentAudio ? '{{alias}}' : '{{audio}}', label: 'consumer' },
            test: originalTest,
          }),
        );
        expect(second[0].success).toBe(true);
        expect(second[0].response?.error).toBeUndefined();
        expect(second[0].response?.output).toBe('ok');
        const body = requestBody(route);
        expect(body.contents[0].parts[0].inlineData.mimeType).toBe(
          currentAudio ? 'audio/mp4' : 'video/mp4',
        );
        expect(body).toEqual({
          contents: [
            {
              role: 'user',
              parts: [
                {
                  inlineData: { mimeType: currentAudio ? 'audio/mp4' : 'video/mp4', data: encoded },
                },
              ],
            },
          ],
          generationConfig: {},
        });
        expect(originalTest.vars).toBe(originalVars);
        expect(originalTest).toEqual(originalSnapshot);
        expect(options.registers).toBe(registers);
        expect(registers).toEqual({ audio: storedOutput });
        expect(() => readFileSync(oldFile)).toThrow();
        const expectedVars = currentAudio ? { alias: encoded, audio: encoded } : { audio: encoded };
        expect(Object.fromEntries(Object.entries(second[0].vars))).toEqual(expectedVars);
        expect(JSON.parse(JSON.stringify(second[0])).vars).toEqual(expectedVars);
      },
    );
  });

  it.each(['isom', 'mp42'])('retains loaded %s MIME across copies and rerenders', async (brand) => {
    const bytes = Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex');
    bytes.write(brand, 8, 'ascii');
    const file = path.join(temporaryDirectory, 'recording.m4a');
    await writeFile(file, bytes);
    const encoded = bytes.toString('base64');
    const vars = { audio: `file://${file}` };
    const prompt = { raw: '{{audio}}', label: 'reuse' };
    const provider = await load('Studio');
    await renderPrompt(prompt, vars, {}, provider);
    expect(geminiFormatAndSystemInstructions(encoded, vars).contents[0].parts).toEqual([
      { inlineData: { mimeType: 'audio/mp4', data: encoded } },
    ]);
    expect(
      geminiFormatAndSystemInstructions(encoded, { audio: encoded }).contents[0].parts,
    ).toEqual([{ inlineData: { mimeType: 'video/mp4', data: encoded } }]);
    const copied = { ...{ ...vars } };
    const rendered = await renderPrompt(prompt, copied, {}, provider);
    expect(rendered).toBe(encoded);
    expect(JSON.parse(JSON.stringify(copied))).toEqual({ audio: encoded });
    const response = await withCacheEnabled(false, () =>
      provider.callApi(rendered, { vars: copied, prompt }),
    );
    expect(response.error).toBeUndefined();
    expect(response.output).toBe('ok');
    expect(requestBody('Studio').contents[0].parts).toEqual([
      { inlineData: { mimeType: 'audio/mp4', data: encoded } },
    ]);
  });

  it('prunes replaced MIME values on rerender without changing sibling copies', async () => {
    const bytes = Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex');
    const file = path.join(temporaryDirectory, 'recording.m4a');
    await writeFile(file, bytes);
    const encoded = bytes.toString('base64');
    const vars = { audio: `file://${file}` };
    const prompt = { raw: '{{audio}}', label: 'reuse' };
    const provider = await load('Studio');
    await renderPrompt(prompt, vars, {}, provider);
    const copied = { ...vars, audio: 'Replacement text' };
    await renderPrompt(prompt, copied, {}, provider);
    copied.audio = encoded;
    expect(geminiFormatAndSystemInstructions(encoded, copied).contents[0].parts).toEqual([
      { inlineData: { mimeType: 'video/mp4', data: encoded } },
    ]);
    expect(geminiFormatAndSystemInstructions(encoded, vars).contents[0].parts).toEqual([
      { inlineData: { mimeType: 'audio/mp4', data: encoded } },
    ]);
  });

  it('binds loaded MIME to the original bytes and preserves explicit and native MIME', async () => {
    const bytes = Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex');
    const file = path.join(temporaryDirectory, 'recording.m4a');
    await writeFile(file, bytes);
    const encoded = bytes.toString('base64');
    const vars = { audio: `file://${file}` };
    const provider = await load('Studio');
    await renderPrompt({ raw: '{{audio}}', label: 'provenance' }, vars, {}, provider);
    const otherBytes = Buffer.from(bytes);
    otherBytes.write('mp42', 8, 'ascii');
    vars.audio = otherBytes.toString('base64');
    expect(geminiFormatAndSystemInstructions(vars.audio, vars).contents[0].parts).toEqual([
      { inlineData: { mimeType: 'video/mp4', data: vars.audio } },
    ]);
    vars.audio = `data:video/mp4;base64,${encoded}`;
    expect(geminiFormatAndSystemInstructions(vars.audio, vars).contents[0].parts).toEqual([
      { inlineData: { mimeType: 'video/mp4', data: encoded } },
    ]);
    vars.audio = encoded;
    const parts = [{ inlineData: { mimeType: 'video/mp4', data: encoded } }];
    const native = JSON.stringify([{ role: 'user', parts }]);
    expect(geminiFormatAndSystemInstructions(native, vars).contents[0].parts).toEqual(parts);
  });

  it.each(['no provider', 'non-Gemini provider', 'unknown bytes'])(
    'preserves the raw input contract for %s',
    async (boundary) => {
      const bytes =
        boundary === 'unknown bytes'
          ? Buffer.from('unknown audio content')
          : Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex');
      const file = path.join(temporaryDirectory, 'recording.m4a');
      await writeFile(file, bytes);
      const encoded = bytes.toString('base64');
      const vars = { audio: `file://${file}` };
      const provider =
        boundary === 'no provider'
          ? undefined
          : boundary === 'non-Gemini provider'
            ? { id: () => 'custom', callApi: async () => ({ output: 'unused' }) }
            : await load('Studio');
      const rendered = await renderPrompt({ raw: '{{audio}}', label: 'raw' }, vars, {}, provider);
      expect(rendered).toBe(encoded);
      expect(vars.audio).toBe(encoded);
      expect(geminiFormatAndSystemInstructions(rendered, vars).contents[0].parts).toEqual(
        boundary === 'unknown bytes'
          ? [{ text: encoded }]
          : [{ inlineData: { mimeType: 'video/mp4', data: encoded } }],
      );
    },
  );

  it('preserves explicit MIME and unregistered raw-text behavior', () => {
    const encoded = readFileSync(path.join(fixtures, 'opus-theora.ogg')).toString('base64');
    const dataUrl = `data:audio/ogg;base64,${encoded}`;
    expect(
      geminiFormatAndSystemInstructions(dataUrl, { media: dataUrl }).contents[0].parts,
    ).toEqual([{ inlineData: { mimeType: 'audio/ogg', data: encoded } }]);
    expect(geminiFormatAndSystemInstructions(encoded).contents[0].parts).toEqual([
      { text: encoded },
    ]);
  });

  it.each([20, 27, 28])(
    'leaves an incomplete Ogg identification page of %i bytes as text',
    (length) => {
      const encoded = readFileSync(path.join(fixtures, 'vorbis-ordinary.ogg'))
        .subarray(0, length)
        .toString('base64');
      expect(
        geminiFormatAndSystemInstructions(encoded, { media: encoded }).contents[0].parts,
      ).toEqual([{ text: encoded }]);
    },
  );

  it.each([
    '1a45dfa3a34286810142f28101428240',
    '1a45dfa3a34286810142f2810142824004',
    '1a45dfa3a34286810142f281014282ff7765626d',
  ])('safely leaves an incomplete or unknown EBML size as text: %s', (hex) => {
    const encoded = Buffer.from(hex, 'hex').toString('base64');
    expect(
      geminiFormatAndSystemInstructions(encoded, { media: encoded }).contents[0].parts,
    ).toEqual([{ text: encoded }]);
  });
});

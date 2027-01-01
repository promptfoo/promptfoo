import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled, withCacheNamespace } from '../../../src/cache';
import cliState from '../../../src/cliState';
import { GeminiProviderOptionsInputSchema } from '../../../src/contracts';
import { runEval } from '../../../src/evaluator';
import { renderPrompt } from '../../../src/evaluatorHelpers';
import { loadApiProvider, loadApiProviders } from '../../../src/providers';
import telemetry from '../../../src/telemetry';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';
import { mockHttp } from '../mockHttp';

import type { GoogleProviderConfig } from '../../../src/providers/google/types';
import type { ApiProvider, RunEvalOptions } from '../../../src/types/index';

const http = mockHttp('GOOGLE_');
const routes = ['google', 'vertex'] as const;
type Route = (typeof routes)[number] | 'palm';
type Vars = Record<string, string>;
const model = 'gemini-2.5-pro';
const fixture = (name: string) =>
  path.join(import.meta.dirname, '../../fixtures/google-media', name);
const prompt = (raw: string) => ({ raw, label: 'media' });
const text = (text: string) => ({ text });
const inline = (mimeType: string, data: string) => ({ inlineData: { mimeType, data } });
let dir: string;

function chunk(output: string | readonly unknown[]) {
  const parts = typeof output === 'string' ? [text(output)] : output;
  return { candidates: [{ content: { parts } }] };
}

function reply(payload: unknown) {
  // Service date precedes the December 2026 redirect of gemini-2.5-pro.
  const headers = { date: 'Mon, 30 Nov 2026 12:00:00 GMT' };
  http.mockClear().mockResolvedValueOnce(Response.json(payload, { headers }));
}

aroundEach((run) => withCacheEnabled(false, run));

beforeEach(() => {
  const { basePath, config } = cliState;
  cliState.basePath = undefined;
  cliState.config = undefined;
  const restoreEnv = mockProcessEnv(
    { PROMPTFOO_DISABLE_MULTIMEDIA_AS_BASE64: undefined, PROMPTFOO_DISABLE_TELEMETRY: 'true' },
    { clearPrefixes: ['VERTEX_', 'GEMINI_', 'PALM_'] },
  );
  const record = vi.spyOn(telemetry, 'record').mockImplementation(() => {});
  dir = createTempDir();
  return () => {
    record.mockRestore();
    restoreEnv();
    Object.assign(cliState, { basePath, config });
    removeTempDir(dir);
  };
});

async function load(route: Route, overrides: GoogleProviderConfig = {}, id?: string) {
  const config = {
    apiKey: 'test-input-key',
    ...(route === 'vertex' ? { expressMode: true, region: 'global' } : { vertexai: false }),
    ...overrides,
  };
  const providerPath = `${route}:${model}`;
  if (route === 'palm') {
    const [provider] = await loadApiProviders([{ id: providerPath, config }]);
    return provider;
  }
  return loadApiProvider(providerPath, { options: { config, id } });
}

async function body(route: Route = 'google', streaming = false) {
  const base =
    route === 'vertex'
      ? 'https://aiplatform.googleapis.com/v1/publishers/google/models/'
      : 'https://generativelanguage.googleapis.com/v1beta/models/';
  const action = streaming ? 'streamGenerateContent' : 'generateContent';
  expect(http).toHaveBeenCalledTimes(1);
  const [request] = http.mock.calls[0];
  expect(request.url).toBe(`${base}${model}:${action}`);
  expect(request.method).toBe('POST');
  expect(request.headers.get('x-goog-api-key')).toBe('test-input-key');
  expect(request.headers.get('content-type')?.split(';')[0]).toBe('application/json');
  return request.json();
}

async function parts(route: Route = 'google') {
  const { contents } = await body(route);
  expect(contents).toEqual([{ role: 'user', parts: expect.any(Array) }]);
  return contents[0].parts;
}

async function send(
  provider: ApiProvider,
  value: string,
  vars: Vars = {},
  route: Route = 'google',
) {
  reply(chunk('ok'));
  const response = await provider.callApi(value, { prompt: prompt(value), vars });
  expect(response.error).toBeUndefined();
  expect(response.output).toBe('ok');
  return parts(route);
}

function bmff(brand = 'isom') {
  const bytes = Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex');
  bytes.write(brand, 8, 'ascii');
  return bytes;
}

function recording(bytes: Buffer, name = 'recording.M4A') {
  const file = path.join(dir, name);
  writeFileSync(file, bytes);
  return { file: `file://${file}`, encoded: bytes.toString('base64') };
}

describe('Gemini media requests', () => {
  // In the two audio files named "*-theora", the word occurs only in a comment.
  const clips = [
    ['vorbis-theora.ogg', 'audio/ogg'],
    ['opus-theora.ogg', 'audio/ogg'],
    ['vorbis-ordinary.ogg', 'audio/ogg'],
    ['opus-ordinary.ogg', 'audio/ogg'],
    ['theora.ogg', undefined],
    ['skeleton-vorbis.ogg', 'audio/ogg'],
    ['skeleton-theora.ogg', undefined],
    ['skeleton-opus.ogg', 'audio/ogg'],
    ['webm-4004.webm', 'video/webm'],
    ['matroska.mkv', undefined],
    ['webm-84.webm', 'video/webm'],
  ] as const;
  it.each(routes)(
    '%s sends supported Ogg and WebM files in order and keeps Theora and Matroska as text',
    async (route) => {
      const provider = await load(route);
      const encoded = clips.map(([name]) => readFileSync(fixture(name)).toString('base64'));
      const vars = Object.fromEntries(
        clips.map(([name], index) => ['clip' + index, `file://${fixture(name)}`]),
      );
      const raw = Object.keys(vars)
        .map((name) => `{{${name}}}`)
        .join('\n');
      const rendered = await renderPrompt(prompt(raw), vars, {}, provider);
      expect(rendered).toBe(encoded.join('\n'));
      expect(Object.values(vars)).toEqual(encoded);
      const expected = clips.map(([, mime], index) =>
        mime ? inline(mime, encoded[index]) : text(encoded[index]),
      );
      expect(await send(provider, rendered, vars, route)).toEqual(expected);
    },
  );

  it('sends a standalone Skeleton page, truncated Ogg pages and incomplete EBML sizes as ordinary text', async () => {
    const ogg = readFileSync(fixture('vorbis-ordinary.ogg'));
    const invalid = [
      readFileSync(fixture('skeleton-vorbis.ogg')).subarray(0, 92),
      ...[20, 27, 28].map((length) => ogg.subarray(0, length)),
      Buffer.from('1a45dfa3a34286810142f28101428240', 'hex'),
      Buffer.from('1a45dfa3a34286810142f2810142824004', 'hex'),
      Buffer.from('1a45dfa3a34286810142f281014282ff7765626d', 'hex'),
    ].map((bytes) => bytes.toString('base64'));
    const vars = Object.fromEntries(invalid.map((value, index) => ['clip' + index, value]));
    const joined = invalid.join('\n');
    expect(await send(await load('google'), joined, vars)).toEqual([text(joined)]);
  });

  it('sends a declared Ogg data URL and preserves the same unregistered raw bytes as text', async () => {
    const encoded = readFileSync(fixture('opus-theora.ogg')).toString('base64');
    const provider = await load('google');
    const media = `data:audio/ogg;base64,${encoded}`;
    expect(await send(provider, media, { media })).toEqual([inline('audio/ogg', encoded)]);
    reply(chunk('ok'));
    await provider.callApi(encoded);
    expect(await parts()).toEqual([text(encoded)]);
  });

  it.each([
    ['google', 'isom', 'Custom', true],
    ['vertex', 'mp42', 'Custom', false],
    ['palm', 'mp42', undefined, false],
  ] as const)('%s sends the %s M4A alias as audio', async (route, brand, id, fileFirst) => {
    const { file, encoded } = recording(bmff(brand));
    const provider = await load(route, {}, id);
    if (id) {
      expect(provider.id()).toBe(id);
    }
    const vars = fileFirst
      ? { audio: file, alias: '{{audio}}' }
      : { alias: '{{audio}}', audio: file };
    const rendered = await renderPrompt(prompt('{{alias}}'), vars, {}, provider);
    expect(rendered).toBe(encoded);
    expect(JSON.parse(JSON.stringify(vars))).toEqual({ audio: encoded, alias: encoded });
    expect(await send(provider, rendered, vars, route)).toEqual([inline('audio/mp4', encoded)]);
  });

  it('retains audio on rerender and prunes replaced values only from the changed copy', async () => {
    const provider = await load('google');
    const { file, encoded } = recording(bmff('mp42'));
    const audio = [inline('audio/mp4', encoded)];
    const video = [inline('video/mp4', encoded)];
    const vars = { audio: file };
    const render = (vars: Vars) => renderPrompt(prompt('{{audio}}'), vars, {}, provider);
    await render(vars);
    const copied = { ...{ ...vars } };
    expect(await send(provider, await render(copied), copied)).toEqual(audio);
    const raw = JSON.parse(JSON.stringify(copied));
    expect(raw).toEqual({ audio: encoded });
    expect(await send(provider, encoded, raw)).toEqual(video);
    copied.audio = 'Replacement text';
    await render(copied);
    copied.audio = encoded;
    expect(await send(provider, encoded, copied)).toEqual(video);
    expect(await send(provider, encoded, vars)).toEqual(audio);
  });

  it('preserves native and declared video and binds loaded audio to its original bytes', async () => {
    const provider = await load('google');
    const { file, encoded } = recording(bmff());
    const vars = { audio: file };
    await renderPrompt(prompt('{{audio}}'), vars, {}, provider);
    const changed = bmff('mp42').toString('base64');
    const declared = `data:video/mp4;base64,${encoded}`;
    const video = inline('video/mp4', encoded);
    const native = JSON.stringify([
      { role: 'user', parts: [video, text(declared), text(changed), text(encoded)] },
    ]);
    vars.audio = changed;
    expect(await send(provider, native, { ...vars, declared, original: encoded })).toEqual([
      video,
      video,
      inline('video/mp4', changed),
      inline('audio/mp4', encoded),
    ]);
  });

  it.each([
    ['no provider', undefined, bmff(), 'video/mp4'],
    ['non-Gemini provider', 'echo', bmff(), 'video/mp4'],
    ['unknown bytes', 'google', Buffer.from('unknown audio content'), undefined],
  ] as const)('keeps raw recording bytes for %s', async (_, service, bytes, mime) => {
    const provider = await load('google');
    const loader = service === 'google' ? provider : service && (await loadApiProvider(service));
    const { file, encoded } = recording(bytes);
    const vars = { audio: file };
    const raw = await renderPrompt(prompt('{{audio}}'), vars, {}, loader);
    expect(raw).toBe(encoded);
    expect(vars.audio).toBe(encoded);
    expect(await send(provider, raw, vars)).toEqual([mime ? inline(mime, encoded) : text(encoded)]);
  });

  const row = { delay: 0, promptIdx: 0, repeatIndex: 0, isRedteam: false };
  describe.each(routes)('%s registers', (route) => {
    it('sends an explicitly rendered underscore-prefixed image register as inline data', async () => {
      const provider = await load(route);
      const jpeg = '/9j/4AAQSkZJRgABAQEAYABg';
      const registers = {};
      reply(chunk(jpeg));
      await runEval({
        ...row,
        provider,
        registers,
        prompt: prompt('Generate an image'),
        test: { options: { storeOutputAs: '_image' } },
        testIdx: 0,
      });
      expect(registers).toEqual({ _image: jpeg });
      reply(chunk('ok'));
      await runEval({
        ...row,
        provider,
        registers,
        prompt: prompt('{{_image}}'),
        test: {},
        testIdx: 1,
      });
      expect(await parts(route)).toEqual([inline('image/jpeg', jpeg)]);
    });

    it.each([
      ['stored.m4a', 'mp42', 'audio/mp4'],
      ['configured.m4a', 'mp42', 'audio/mp4'],
      ['clip.mp4', 'isom', 'video/mp4'],
      ['raw', 'mp42', 'video/mp4'],
      ['data URL', 'mp42', 'audio/mp4'],
    ])(
      'uses a preceding evaluation’s %s output before loading stale variables',
      async (name, brand, mime) => {
        const provider = await load(route);
        const registers = {};
        const { file, encoded } = recording(bmff(brand), name);
        const stored =
          name === 'raw' ? encoded : name === 'data URL' ? `data:${mime};base64,${encoded}` : file;
        const alias = mime === 'audio/mp4';
        const vars: Vars = alias
          ? { alias: '{{audio}}' }
          : { audio: `file://${path.join(dir, 'absent.m4a')}` };
        const configured = name === 'configured.m4a';
        if (configured) {
          vars.audio = file;
        }
        const test = { vars: { ...vars } };
        const run = async (raw: string, test: RunEvalOptions['test'], testIdx: number) => {
          const [result] = await runEval({
            ...row,
            provider,
            registers,
            prompt: prompt(raw),
            test,
            testIdx,
          });
          expect(result.response?.error).toBeUndefined();
          expect(result.success).toBe(true);
          expect(registers).toEqual({ audio: stored });
          return result;
        };
        reply(chunk(stored));
        await run('Return the recording path', { options: { storeOutputAs: 'audio' } }, 0);
        await body(route);
        reply(chunk('ok'));
        const result = await run(alias ? '{{alias}}' : '{{audio}}', test, 1);
        // A provider can return inline media. Local files must come from configured variables.
        expect(await parts(route)).toEqual([
          stored === file && !configured ? text(stored) : inline(mime, encoded),
        ]);
        expect(test).toEqual({ vars });
        const rendered = configured ? encoded : stored;
        expect(JSON.parse(JSON.stringify(result)).vars).toEqual(
          alias ? { alias: rendered, audio: rendered } : { audio: rendered },
        );
      },
    );
  });
});

function cachedCall(provider: ApiProvider, raw = 'Weather') {
  return withCacheNamespace(dir, () => withCacheEnabled(true, () => provider.callApi(raw)));
}

const call = { functionCall: { name: 'get_weather', args: { location: 'Boston' } } };
const signedCall = {
  functionCall: { ...call.functionCall, id: 'call-1' },
  thoughtSignature: 'signed',
};
const usageMetadata = { promptTokenCount: 8, candidatesTokenCount: 2, totalTokenCount: 10 };
const partial = { partialArgs: [{ jsonPath: '$.location', stringValue: 'Boston' }] };
const toolConfig = { functionCallingConfig: { streamFunctionCallArguments: true } };

describe.each(routes)('%s function callbacks', (route) => {
  it('loads template-selected tool files from the portable configuration', async () => {
    const file = path.join(dir, 'tools.json');
    const tools = [{ functionDeclarations: [{ name: 'lookup' }] }];
    writeFileSync(file, JSON.stringify(tools));
    const vertex = route === 'vertex';
    const options = GeminiProviderOptionsInputSchema.parse({
      id: route + ':' + model,
      config: {
        apiKey: 'test-input-key',
        ...(vertex ? { expressMode: true, region: 'global' } : {}),
        tools: vertex ? ['{{ toolFile }}'] : '{{ toolFile }}',
      },
    });
    const provider = await loadApiProvider(options.id, { options });
    reply(chunk('Boston'));
    const response = await provider.callApi('Weather', {
      prompt: prompt('Weather'),
      vars: { toolFile: 'file://' + file },
    });
    expect(response.output).toBe('Boston');
    expect((await body(route)).tools).toEqual(tools);
  });

  const value = { jsonPath: '$.value', numberValue: 1 };
  it.each([
    ['willContinue', { functionCall: { name: 'example', willContinue: true } }],
    ['partialArgs', [{ functionCall: { name: 'example', partialArgs: [value] } }]],
  ])('preserves ordinary JSON with %s', async (_, example) => {
    const output = JSON.stringify(example, null, 2);
    const raw = {
      ...chunk(output),
      usageMetadata,
    };
    reply(raw);
    const provider = await load(route);
    const result = await provider.callApi('Explain this example');
    expect(result.output).toBe(output);
    expect(result.tokenUsage).toMatchObject({ prompt: 8, completion: 2, total: 10 });
    expect(result.cost).toBeCloseTo(0.00003, 10);
    expect(result.cached).not.toBe(true);
    if (route === 'google') {
      expect(result.raw).toEqual(raw);
    } else {
      expect(result).not.toHaveProperty('raw');
    }
  });

  it.each([
    { mode: 'ANY', explicit: 'NONE', form: 'native calls', output: [signedCall] },
    { mode: 'NONE', explicit: 'ANY', form: 'native calls', output: [signedCall] },
    { mode: 'ANY', explicit: 'NONE', form: 'a JSON object', output: JSON.stringify(call) },
    { mode: 'NONE', explicit: 'ANY', form: 'a JSON array', output: JSON.stringify([call]) },
    { mode: 'NONE', explicit: 'ANY', form: 'a JSON object', output: JSON.stringify(call) },
    { mode: 'ANY', explicit: 'NONE', form: 'a JSON array', output: JSON.stringify([call]) },
  ] as const)(
    'applies passthrough $mode over $explicit to declarations, imports and $form',
    async ({ mode, explicit, output }) => {
      const marker = path.join(dir, 'loaded');
      const source = path.join(dir, 'tools.mjs');
      const declaration = { functionDeclarations: [{ name: 'get_weather' }] };
      writeFileSync(
        source,
        `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, 'loaded');
export function getTools() { return ${JSON.stringify(declaration)}; }`,
      );
      const search = { googleSearch: {} };
      const callback = vi.fn(async () => 'callback:Boston');
      const policy = { functionCallingConfig: { mode } };
      const provider = await load(route, {
        basePath: dir,
        useAssistantRole: true,
        tools: [search, `file://${source}:getTools`] as GoogleProviderConfig['tools'],
        functionToolCallbacks: { get_weather: callback },
        toolConfig: { functionCallingConfig: { mode: explicit } },
        passthrough: { toolConfig: policy },
      });
      const enabled = mode === 'ANY';
      reply(chunk(output));
      const history = JSON.stringify([
        { role: 'assistant', content: 'Which city?' },
        { role: 'user', content: 'Boston' },
      ]);
      for (const cached of [false, true]) {
        const result = await cachedCall(provider, history);
        expect(result.cached ?? false).toBe(cached);
        expect(result.output).toEqual(enabled ? 'callback:Boston' : output);
        if (Array.isArray(output)) {
          expect(result.metadata?.thoughtSignatures).toEqual(['signed']);
        }
      }
      const sent = await body(route);
      expect(sent.contents[0]).toEqual({ role: 'assistant', parts: [{ text: 'Which city?' }] });
      expect(sent.toolConfig).toEqual(policy);
      expect(sent.tools).toEqual(enabled ? [search, declaration] : [search]);
      expect(sent).not.toHaveProperty('tool_config');
      expect(sent).not.toHaveProperty('functionToolCallbacks');
      expect(existsSync(marker)).toBe(enabled);
      const args = ['{"location":"Boston"}'];
      expect(callback.mock.calls).toEqual(enabled ? [args, args] : []);
    },
  );

  it('assembles streamed native argument fragments before calling the selected function', async () => {
    const lookup = vi.fn(async () => 'ticket found');
    const provider = await load(route, {
      streaming: true,
      tool_choice: { type: 'function', function: { name: 'lookup' } },
      toolConfig,
      tools: [{ functionDeclarations: [{ name: 'lookup' }] }],
      functionToolCallbacks: { lookup },
    });
    const calls = [
      { name: 'lookup', willContinue: true },
      { partialArgs: [{ jsonPath: '$.region', stringValue: 'Seattle' }], willContinue: true },
      {
        partialArgs: [{ jsonPath: '$.ticket', stringValue: 'PF-36', willContinue: true }],
        willContinue: true,
      },
      { partialArgs: [{ jsonPath: '$.ticket', stringValue: '21' }], willContinue: true },
      {},
    ];
    reply([
      { promptFeedback: { safetyRatings: [] } },
      ...calls.map((functionCall) => chunk([{ functionCall }])),
      { usageMetadata },
    ]);
    const result = await provider.callApi('Tickets');
    expect((await body(route, true)).toolConfig).toEqual({
      functionCallingConfig: {
        mode: 'ANY',
        allowedFunctionNames: ['lookup'],
        streamFunctionCallArguments: true,
      },
    });
    expect(lookup).toHaveBeenCalledExactlyOnceWith('{"region":"Seattle","ticket":"PF-3621"}');
    expect(result.output).toBe('ticket found');
    expect(result.cost).toBeCloseTo(0.00003, 10);
  });

  it.each([
    ['valid partial argument', partial, true],
    [
      'out-of-bounds array index',
      { partialArgs: [{ jsonPath: '$.items[10001]', stringValue: 'Boston' }] },
      false,
    ],
    ['incomplete argument JSON', { args: '{' }, false],
  ] as const)('handles a streamed JSON envelope with %s', async (_, fragment, executes) => {
    const callback = vi.fn(async () => 'streamed:Boston');
    const provider = await load(route, {
      streaming: true,
      toolConfig,
      functionToolCallbacks: { get_weather: callback },
    });
    const output = JSON.stringify([{ functionCall: { name: 'get_weather', ...fragment } }]);
    // Split the function name across chunks so the callback needs the complete text.
    const boundary = output.indexOf('weather');
    reply([chunk(output.slice(0, boundary)), chunk(output.slice(boundary))]);
    const result = await provider.callApi('Weather');
    expect(result.error).toBeUndefined();
    expect(result.output).toBe(executes ? 'streamed:Boston' : output);
    expect(callback.mock.calls).toEqual(executes ? [['{"location":"Boston"}']] : []);
    expect((await body(route, true)).toolConfig).toEqual(toolConfig);
  });

  it.each([
    'Weather is sunny',
    '{"functionCall":',
    '{"functionCall":{"name":"unknown","args":{}}}',
    '{"functionCall":{"name":42,"args":{}}}',
    '{"functionCall":{"name":"get_weather","args":"{"}}',
  ])('preserves unmapped or malformed text %s', async (output) => {
    const callback = vi.fn();
    const provider = await load(route, {
      functionToolCallbacks: { get_weather: callback, 42: callback },
    });
    reply(chunk(output));
    expect((await provider.callApi('Weather')).output).toBe(output);
    expect(callback).not.toHaveBeenCalled();
  });

  const fragment = { functionCall: { name: 'get_weather', ...partial } };
  it.each([
    {
      form: 'native batch with usage',
      raw: { ...chunk([call, fragment]), usageMetadata },
      priced: true,
    },
    { form: 'native batch', raw: chunk([call, fragment]), priced: false },
    { form: 'JSON fragment', raw: chunk(JSON.stringify(fragment)), priced: false },
  ])(
    'rejects an unexpected $form before callbacks on the miss and replay',
    async ({ raw, priced }) => {
      const weather = vi.fn();
      const provider = await load(route, { functionToolCallbacks: { get_weather: weather } });
      reply(raw);
      for (const cached of [false, true]) {
        const result = await cachedCall(provider);
        expect(result.error).toContain(
          'Streamed function-call arguments require streaming: true and toolConfig.functionCallingConfig.streamFunctionCallArguments: true.',
        );
        expect(result.output).toBeUndefined();
        expect(result.cached ?? false).toBe(cached);
        expect(result.raw).toEqual(route === 'google' ? raw : undefined);
        if (priced) {
          expect(result.cost).toBeCloseTo(0.00003, 10);
          expect(result.tokenUsage).toMatchObject({
            prompt: 8,
            completion: 2,
            total: 10,
            ...(cached && { cached: 10, numRequests: 0, incurredTokenUsage: {} }),
          });
        } else {
          expect(result.cost).toBeUndefined();
          if (route === 'vertex') {
            expect(result.tokenUsage).toMatchObject({ prompt: 0, completion: 0, total: 0 });
          }
        }
      }
      expect(http).toHaveBeenCalledTimes(1);
      expect(weather).not.toHaveBeenCalled();
    },
  );
});

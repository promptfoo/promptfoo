import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { text as readBody } from 'node:stream/consumers';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import cliState from '../../../src/cliState';
import { importModule } from '../../../src/esm';
import logger from '../../../src/logger';
import { loadApiProvider } from '../../../src/providers';
import { GoogleLiveProvider } from '../../../src/providers/google/live';
import { getGoogleAccessToken } from '../../../src/providers/google/util';
import { validatePythonPath } from '../../../src/python/pythonUtils';
import { fetchWithProxy } from '../../../src/util/fetch/index';
import { createDeferred, createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';
import { flushAsyncEvents, mixedUsage, mockLiveSocket, outputTranscript } from './liveSocket';

const flashLive = 'gemini-3.1-flash-live-preview';
const roboticsModel = 'gemini-robotics-er-2-streaming-preview';
const textConfig = { generationConfig: { response_modalities: ['text'] } };
const audioConfig = { generationConfig: { response_modalities: ['audio'] } };
const transcriptionConfig = {
  generationConfig: { response_modalities: ['audio'], outputAudioTranscription: {} },
};
const addNumbersTool = { functionDeclarations: [{ name: 'addNumbers' }] };

const userTurns = (...messages: string[]) =>
  JSON.stringify(messages.map((content) => ({ role: 'user', content })));
const userInput = (...parts: object[]) => JSON.stringify([{ role: 'user', parts }]);
const inline = (mime_type: string, data: string) => ({ inline_data: { mime_type, data } });
const previewModel = 'gemini-live-2.5-flash-preview-native-audio-09-2025';

const jpeg = inline('image/jpeg', 'ZnJhbWUx');
const png = inline('image/png', 'ZnJhbWUy');

const sampleUsage = usageCounts(100, 20);

const completedTranscription = {
  ...outputTranscript('Done', { turnComplete: true }),
  interactionStatus: 'IDLE',
};

const pricedTranscription = { ...completedTranscription, usageMetadata: mixedUsage };

const mockFetchWithProxy = vi.mocked(fetchWithProxy);

vi.mock('ws');
vi.mock('../../../src/esm', { spy: true });
vi.mock('../../../src/python/pythonUtils', async (importOriginal) => ({
  ...(await importOriginal()),
  validatePythonPath: vi.fn(),
}));
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal()),
  spawn: vi.fn(),
}));
vi.mock('../../../src/util/fetch/index', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    fetchWithProxy: vi.fn(),
  };
});
vi.mock('../../../src/providers/google/util', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    getGoogleAccessToken: vi.fn(),
  };
});

const mockImportModule = vi.mocked(importModule);

const translateModel = 'gemini-3.5-live-translate-preview';
const translationConfig = { targetLanguageCode: 'pl' };
const audioTurn = {
  role: 'user',
  parts: [{ inline_data: { mime_type: 'audio/pcm;rate=16000', data: 'YXVkaW8=' } }],
};
const audioPrompt = JSON.stringify([audioTurn]);
const live = (model: string, config: Record<string, unknown> = {}) =>
  new GoogleLiveProvider(model, {
    config: { apiKey: 'test-api-key', timeoutMs: 500, ...config },
  });
const legacyProvider = (config: Record<string, unknown> = {}) =>
  live('gemini-2.0-flash-exp', { ...textConfig, ...config });
const worker = { file: 'mock-counter-api.py', url: 'http://127.0.0.1:8765/' };
const turnComplete = { serverContent: { turnComplete: true } };
const modelParts = (...parts: object[]) => ({ serverContent: { modelTurn: { parts } } });
const text = (value: string) => modelParts({ text: value });
const toolCall = (...functionCalls: object[]) => ({ toolCall: { functionCalls } });

function usageCounts(
  promptTokenCount: number,
  responseTokenCount: number,
  totalTokenCount = promptTokenCount + responseTokenCount,
) {
  return { promptTokenCount, responseTokenCount, totalTokenCount };
}

function modalityCounts(counts: Record<string, number>) {
  return Object.entries(counts).map(([modality, tokenCount]) => ({ modality, tokenCount }));
}

async function startLiveServer(handler?: RequestListener) {
  const { WebSocketServer, default: Client } = await vi.importActual<typeof import('ws')>('ws');
  const service = createServer(handler);
  const server = new WebSocketServer({ server: service });
  onTestFinished(async () => {
    for (const client of server.clients) {
      client.terminate();
    }
    server.close();
    await new Promise<void>((resolve) => service.close(() => resolve()));
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const { port } = service.address() as AddressInfo;
  vi.mocked(WebSocket).mockImplementation(function () {
    return new Client('ws://127.0.0.1:' + port);
  });
  return {
    url: 'http://127.0.0.1:' + port + '/',
    // Each group follows one client message, starting with the first prompt after setup.
    respond(...responses: object[][]) {
      const received: unknown[] = [];
      server.once('connection', (client) => {
        client.on('message', (data) => {
          const request = JSON.parse(data.toString());
          if (request.setup) {
            client.send(JSON.stringify({ setupComplete: {} }));
            return;
          }
          const frames = responses[received.length] ?? [];
          received.push(request);
          for (const frame of frames) {
            client.send(JSON.stringify(frame));
          }
        });
      });
      return received;
    },
  };
}

const useClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

describe('GoogleLiveProvider', () => {
  let ws: ReturnType<typeof mockLiveSocket>;
  let provider: GoogleLiveProvider;
  const kill = vi.fn();

  beforeEach(() => {
    mockFetchWithProxy.mockReset();
    mockImportModule.mockReset();
    vi.mocked(getGoogleAccessToken).mockReset().mockResolvedValue(undefined);
    vi.mocked(validatePythonPath).mockReset().mockResolvedValue('python3');
    vi.mocked(spawn)
      .mockReset()
      .mockReturnValue({ on: vi.fn(), kill } as unknown as ReturnType<typeof spawn>);
    ws = mockLiveSocket();
    provider = legacyProvider();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  const toolReplies = (sent = ws.sent()) =>
    sent.filter((m) => m.tool_response).map((m) => m.tool_response.function_responses);
  async function startWorker(api = legacyProvider({ functionToolStatefulApi: worker })) {
    useClock();
    const starting = ws.start(api, 'Run the tool');
    await vi.advanceTimersByTimeAsync(1000); // worker startup
    return starting;
  }

  describe('final state retrieval', () => {
    const complete = {
      serverContent: { modelTurn: { parts: [{ text: 'Done.' }] }, turnComplete: true },
      usageMetadata: usageCounts(2, 3),
    };
    const completed = {
      output: { text: 'Done.', toolCall: { functionCalls: [] }, statefulApiState: undefined },
      tokenUsage: { prompt: 2, completion: 3, total: 5 },
    };

    beforeEach(() => {
      const socket = ws;
      socket.close.mockImplementation(() => {
        queueMicrotask(() => {
          socket.readyState = WebSocket.CLOSED;
          socket.onclose?.({ wasClean: true, code: 1000 } as WebSocket.CloseEvent);
        });
      });
    });

    it('allows a full state deadline after streaming and the expected socket close', async () => {
      const state = createDeferred<{ counter: number }>();
      mockFetchWithProxy.mockResolvedValue({ ok: true, json: () => state.promise } as Response);
      const { response } = await startWorker(
        new GoogleLiveProvider(roboticsModel, {
          config: { apiKey: 'test-key', timeoutMs: 500, functionToolStatefulApi: worker },
        }),
      );

      await vi.advanceTimersByTimeAsync(300);
      await ws.emit(text('Mov'));
      await vi.advanceTimersByTimeAsync(300);
      await ws.emit(text('ing. '));
      await vi.advanceTimersByTimeAsync(300);
      expect(mockFetchWithProxy).not.toHaveBeenCalled();
      void ws.emit(complete);
      await flushAsyncEvents();
      expect(ws.readyState).toBe(WebSocket.CLOSED);
      await vi.advanceTimersByTimeAsync(499);
      expect(ws.close).toHaveBeenCalledTimes(1);
      expect(kill).not.toHaveBeenCalled();
      expect(mockFetchWithProxy.mock.calls[0][1]?.signal?.aborted).toBe(false);

      state.resolve({ counter: 7 });
      expect(await response).toMatchObject({
        output: { text: 'Moving. Done.', statefulApiState: { counter: 7 } },
        tokenUsage: completed.tokenUsage,
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(mockFetchWithProxy).toHaveBeenCalledTimes(1);
      expect(kill.mock.calls).toEqual([['SIGTERM']]);
    });

    it.each([
      ['headers', 'timeout'],
      ['body', 'timeout'],
      ['headers', 'socket error'],
      ['body', 'socket error'],
    ])('aborts pending %s on %s even if fetch ignores cancellation', async (stage, reason) => {
      const pending = createDeferred<Response>();
      const json = vi.fn(() => pending.promise.then((r) => r.json()));
      if (stage === 'headers') {
        mockFetchWithProxy.mockReturnValue(pending.promise);
      } else {
        mockFetchWithProxy.mockResolvedValue({ ok: true, json } as unknown as Response);
      }
      const { response } = await startWorker();
      void ws.emit(complete);
      await flushAsyncEvents();
      expect(ws.readyState).toBe(WebSocket.CLOSED);
      await vi.advanceTimersByTimeAsync(499);
      const signal = mockFetchWithProxy.mock.calls[0][1]?.signal;
      expect(json).toHaveBeenCalledTimes(stage === 'body' ? 1 : 0);
      expect(signal?.aborted).toBe(false);
      expect(kill).not.toHaveBeenCalled();

      if (reason === 'timeout') {
        await vi.advanceTimersByTimeAsync(1);
      } else {
        ws.onerror?.({ message: 'Lost socket' } as WebSocket.ErrorEvent);
      }

      expect(signal?.aborted).toBe(true);
      expect(kill.mock.calls).toEqual([['SIGTERM']]);
      const result = await response;
      if (reason === 'timeout') {
        expect(result.error).toBeUndefined();
        expect(result).toMatchObject(completed);
        expect(ws.close).toHaveBeenCalledTimes(1);
      } else {
        expect(result.error).toContain('Lost socket');
      }
      const original = structuredClone(result);
      const sent = ws.sent();
      const closeCount = ws.close.mock.calls.length;
      ws.onclose?.({ code: 1006 } as WebSocket.CloseEvent);
      if (stage === 'headers') {
        pending.reject(new Error('Late failure'));
      } else {
        pending.resolve(Response.json({ counter: 99 }));
      }
      await vi.advanceTimersByTimeAsync(500);
      expect(result).toEqual(original);
      expect(ws.close).toHaveBeenCalledTimes(closeCount);
      expect(ws.sent()).toEqual(sent);
      expect(mockFetchWithProxy).toHaveBeenCalledTimes(1);
      expect(kill).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['network', () => Promise.reject(new Error('Unreachable'))],
      ['HTTP', async () => Response.json({ counter: 99 }, { status: 500 })],
      ['JSON', async () => new Response('truncated')],
    ] as const)('keeps completed output after a state %s failure', async (_failure, fetch) => {
      mockFetchWithProxy.mockImplementation(fetch);
      const { response } = await startWorker();
      await ws.emit(complete);
      const result = await response;
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject(completed);
      await vi.advanceTimersByTimeAsync(500);
      expect(mockFetchWithProxy).toHaveBeenCalledTimes(1);
      expect(kill.mock.calls).toEqual([['SIGTERM']]);
    });
  });

  it.each(['provider', 'prompt'])(
    'reads a %s-owned instruction relative to its basePath',
    async (owner) => {
      const root = createTempDir();
      const providerPath = path.join(root, 'provider');
      const promptPath = path.join(root, 'prompt');
      const systemInstruction = 'file://instruction.txt';
      try {
        fs.mkdirSync(providerPath);
        fs.mkdirSync(promptPath);
        fs.writeFileSync(path.join(providerPath, 'instruction.txt'), 'provider');
        fs.writeFileSync(path.join(promptPath, 'instruction.txt'), 'prompt');
        ws.respond(turnComplete);
        await legacyProvider({ basePath: providerPath, systemInstruction }).callApi('Hello', {
          prompt: {
            raw: 'Hello',
            label: 'Hello',
            config: {
              basePath: promptPath,
              ...(owner === 'prompt' ? { systemInstruction } : {}),
            },
          },
          vars: {},
        });
        expect(ws.sent()[0].setup.systemInstruction).toEqual({ parts: [{ text: owner }] });
      } finally {
        removeTempDir(root);
      }
    },
  );

  describe('authentication', () => {
    const ambientKeys = { GOOGLE_API_KEY: 'ambient-google', GEMINI_API_KEY: 'ambient-gemini' };
    const noKeys = { GOOGLE_API_KEY: undefined, GEMINI_API_KEY: undefined };
    const scopedKeys = { GOOGLE_API_KEY: 'scoped-google', GEMINI_API_KEY: 'scoped-gemini' };
    const credentials = '{"type":"service_account"}';
    let restoreEnv: () => void;
    afterEach(() => restoreEnv());
    it.each([
      [{ config: { apiKey: 'explicit', credentials }, env: scopedKeys }, 'explicit', ambientKeys],
      [{ env: scopedKeys }, 'scoped-google', ambientKeys],
      [{ env: { GEMINI_API_KEY: 'scoped-gemini' } }, 'scoped-gemini', ambientKeys],
      [{ env: { GEMINI_API_KEY: 'scoped-gemini' } }, 'scoped-gemini', noKeys],
      [{}, 'ambient-google', ambientKeys],
    ] as const)(
      'uses %j to connect with %s given ambient keys %j',
      async (options, expected, ambient) => {
        restoreEnv = mockProcessEnv(ambient);
        vi.mocked(getGoogleAccessToken).mockResolvedValue('oauth');
        ws.respond(turnComplete);
        const provider = new GoogleLiveProvider(roboticsModel, options);
        await provider.callApi('Hello');
        expect(WebSocket).toHaveBeenCalledWith(
          'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=' +
            expected,
        );
        expect(getGoogleAccessToken).not.toHaveBeenCalled();
      },
    );

    it.each([
      [ambientKeys, credentials],
      [noKeys, undefined],
    ] as const)(
      'uses OAuth with ambient keys %j and credentials %s',
      async (ambient, credentials) => {
        restoreEnv = mockProcessEnv(ambient);
        vi.mocked(getGoogleAccessToken).mockResolvedValue('oauth');
        ws.respond(completedTranscription);
        await new GoogleLiveProvider('gemini-3.8-live', { config: { credentials } }).callApi(
          'Hello',
        );
        expect(getGoogleAccessToken).toHaveBeenCalledWith(credentials);
        expect(WebSocket).toHaveBeenCalledWith(expect.stringContaining('?access_token=oauth'));
      },
    );

    it.each([
      [ambientKeys, credentials],
      [noKeys, undefined],
    ] as const)(
      'fails closed when OAuth fails with ambient keys %j and credentials %s',
      async (ambient, credentials) => {
        restoreEnv = mockProcessEnv(ambient);
        const provider = new GoogleLiveProvider('gemini-3.8-live', { config: { credentials } });
        await expect(provider.callApi('Hello')).rejects.toThrow(
          'For the Live API, set apiKey in the provider config, GOOGLE_API_KEY, or GEMINI_API_KEY.',
        );
        expect(WebSocket).not.toHaveBeenCalled();
      },
    );

    it('honors a prompt API key over the configured key', async () => {
      restoreEnv = mockProcessEnv(ambientKeys);
      ws.respond(completedTranscription);
      await live('gemini-3.8-live').callApi('Hello', {
        prompt: { raw: 'Hello', label: 'Hello', config: { apiKey: 'prompt-key' } },
        vars: {},
      });
      expect(WebSocket).toHaveBeenCalledWith(expect.stringContaining('?key=prompt-key'));
    });
  });

  describe.each(['gemini-live-1', 'gemini-4-live'])('%s', (model) => {
    const blockingTool = { functionDeclarations: [{ name: 'lookup', behavior: 'BLOCKING' }] };

    it.each([undefined, 'MINIMAL'])(
      'finishes at turnComplete with thinking level %s',
      async (level) => {
        const thinkingConfig = level ? { thinkingLevel: level } : undefined;
        provider = live(model, {
          generationConfig: { thinkingConfig },
          tools: [blockingTool],
        });
        ws.respond(
          {},
          { ...outputTranscript('Paris.', { turnComplete: true }), usageMetadata: mixedUsage },
        );
        const result = await provider.callApi('Capital of France?');
        expect(WebSocket).toHaveBeenCalledWith(
          expect.stringContaining('generativelanguage.v1beta.'),
        );
        const [{ setup }, input] = ws.sent();
        expect(setup).toMatchObject({
          model: `models/${model}`,
          generationConfig: { responseModalities: ['AUDIO'] },
          outputAudioTranscription: {},
          tools: [blockingTool],
        });
        expect(setup.generationConfig.thinkingConfig).toEqual(thinkingConfig);
        expect(input).toEqual({ realtimeInput: { text: 'Capital of France?' } });
        expect(result.output.text).toBe('Paris.');
        expect(result.cost).toBeCloseTo(0.0042, 12);
      },
    );

    it.each(['LOW', 'MEDIUM', 'HIGH'])(
      'waits for IDLE across intermediate turns at %s',
      async (level) => {
        const generationConfig =
          level === 'LOW'
            ? { thinking_config: { thinking_level: 'low', include_thoughts: true } }
            : { thinkingConfig: { thinkingLevel: level, includeThoughts: true } };
        provider = live(model, { generationConfig, tools: [addNumbersTool] });
        ws.respond(
          outputTranscript('Checking. ', { turnComplete: true, interactionStatus: 'IN_PROGRESS' }),
          text('Summary'),
          outputTranscript('Four.', { interactionStatus: 'IDLE' }),
        );
        const result = await provider.callApi('Two plus two?');
        expect(result.output).toMatchObject({ text: 'Checking. Four.', thinking: 'Summary' });
        const { setup } = ws.sent()[0];
        expect(setup.generationConfig).toEqual({
          responseModalities: ['AUDIO'],
          thinkingConfig: { thinkingLevel: level, includeThoughts: true },
        });
        expect(setup.tools).toEqual([
          { functionDeclarations: [{ name: 'addNumbers', behavior: 'NON_BLOCKING' }] },
        ]);
      },
    );

    it('configures a voice and proactive video and marks the finite PCM boundaries', async () => {
      const speechConfig = { voiceConfig: { voice: 'Kore' } };
      provider = live(model, {
        speechConfig,
        generationConfig: { proactivity: { proactiveVideo: true } },
      });
      ws.respond(completedTranscription);
      await provider.callApi(audioPrompt);
      const [{ setup }, ...input] = ws.sent();
      expect(setup).toMatchObject({
        generationConfig: { speechConfig },
        proactivity: { proactiveAudio: true, proactiveVideo: true },
        realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
      });
      expect(input).toEqual([
        { realtimeInput: { activityStart: {} } },
        { realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: 'YXVkaW8=' } } },
        { realtimeInput: { activityEnd: {} } },
      ]);
    });

    it.each([
      [{ thinkingConfig: { thinkingLevel: 'XHIGH' } }, 'MINIMAL, LOW, MEDIUM, or HIGH'],
      [{ thinking_config: { thinking_budget: 0 } }, 'thinkingBudget'],
      [{ proactivity: { proactiveAudio: false } }, 'proactive audio'],
      [{ enableAffectiveDialog: true }, 'enableAffectiveDialog'],
      [{ thinkingConfig: { thinkingLevel: 'LOW' } }, 'NON_BLOCKING'],
    ] as const)(
      'rejects incompatible settings %j without connecting',
      async (generationConfig, message) => {
        provider = live(model, { generationConfig, tools: [blockingTool] });
        expect((await provider.callApi('Hello')).error).toContain(message);
        expect(WebSocket).not.toHaveBeenCalled();
      },
    );
  });

  describe('Gemini 3.8 Live', () => {
    const extendedModel = 'gemini-3.8-live-extended-thinking';

    it.each(['gemini-3.8-live', extendedModel])(
      'defaults %s to audio with transcription and prices mixed tokens',
      async (modelName) => {
        ws.respond(pricedTranscription);
        const result = await live(modelName).callApi('Hello');
        expect(result.output.text).toBe('Done');
        expect(result.cost).toBeCloseTo(0.0042, 12);
        expect(WebSocket).toHaveBeenCalledWith(
          expect.stringContaining('generativelanguage.v1alpha.'),
        );
        expect(ws.sent()[0]).toMatchObject({
          setup: {
            model: `models/${modelName}`,
            generationConfig: { responseModalities: ['AUDIO'] },
            outputAudioTranscription: {},
          },
        });
        expect(ws.sent()[1]).toEqual({
          realtimeInput: { text: 'Hello' },
        });
        const generationConfig = ws.sent()[0].setup.generationConfig;
        if (modelName === extendedModel) {
          expect(generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'LOW' });
        } else {
          expect(generationConfig).not.toHaveProperty('thinkingConfig');
        }
      },
    );

    const lookup = {
      name: 'lookup',
      parameters: {
        type: 'object',
        additionalProperties: false,
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        properties: { code: { type: 'string', default: 'ignored' } },
        required: ['code'],
      },
    };
    const sanitized = {
      name: 'lookup',
      parameters: {
        type: 'OBJECT',
        properties: { code: { type: 'STRING' } },
        required: ['code'],
      },
    };

    it.each(['gemini-3.8-live', extendedModel])(
      'normalizes a snake-case declaration without changing the %s caller schema',
      async (model) => {
        const tool = { function_declarations: [structuredClone(lookup)] };
        const original = structuredClone(tool);
        mockImportModule.mockResolvedValueOnce({ getTools: () => tool });
        ws.respond(completedTranscription);
        const external = model === extendedModel;
        await live(model, { tools: external ? 'file://tools.js:getTools' : [tool] }).callApi(
          'Look up the code',
        );
        expect(ws.sent()[0].setup.tools).toEqual([
          {
            functionDeclarations: [
              external ? { ...sanitized, behavior: 'NON_BLOCKING' } : sanitized,
            ],
          },
        ]);
        expect(tool).toEqual(original);
      },
    );

    const canonical = { functionDeclarations: [{ ...lookup, behavior: 'NON_BLOCKING' }] };
    const alias = { function_declarations: [{ name: 'lookup', behavior: 'BLOCKING' }] };
    it.each([
      ['gemini-3.8-live', [canonical, alias]],
      [extendedModel, [alias, canonical]],
    ] as const)('sends the canonical lookup once on %s', async (model, declarations) => {
      const tools = structuredClone(declarations);
      ws.respond(completedTranscription);
      await live(model, { tools }).callApi('Look up the code');
      expect(ws.sent()[0].setup.tools).toEqual([
        { functionDeclarations: [{ ...sanitized, behavior: 'NON_BLOCKING' }] },
      ]);
      expect(tools).toEqual(declarations);
    });

    it.each(['gemini-3.8-live', extendedModel])(
      'maps TEXT to audio transcription for %s on v1beta',
      async (modelName) => {
        provider = live(modelName, {
          apiVersion: 'v1beta',
          generationConfig: { responseModalities: ['TEXT'] },
        });
        ws.respond(completedTranscription);
        expect((await provider.callApi('Hello')).output).toMatchObject({ text: 'Done' });
        expect(WebSocket).toHaveBeenCalledWith(
          expect.stringContaining('generativelanguage.v1beta.'),
        );
        expect(ws.sent()[0].setup.generationConfig.responseModalities).toEqual(['AUDIO']);
      },
    );

    it('waits for IDLE after filler, reasoning, and tools', async () => {
      const tools = [{ functionDeclarations: [{ name: 'lookup' }] }];
      const provider = live(extendedModel, {
        tools,
        functionToolCallbacks: { lookup: () => ({ code: 'ORCHID' }) },
        generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH' } },
      });
      const { response } = await ws.start(provider, 'Look up the code');
      expect(ws.sent()[0].setup.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'HIGH' });
      expect(tools[0].functionDeclarations[0]).not.toHaveProperty('behavior');
      await ws.emit({
        ...outputTranscript('Checking. ', { turnComplete: true, interactionStatus: 'IN_PROGRESS' }),
        usageMetadata: usageCounts(10, 2),
      });
      await ws.emit({ interactionStatus: 'IN_PROGRESS' });
      expect(ws.close).not.toHaveBeenCalled();
      const call = { id: '1', name: 'lookup', args: {} };
      await ws.emit({ ...toolCall(call), interactionStatus: 'IN_PROGRESS' });
      await ws.emit({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AQACAA==' } }],
          },
          outputTranscription: { text: 'ORCHID' },
          turnComplete: true,
        },
      });
      expect(ws.close).not.toHaveBeenCalled();
      await ws.emit({
        serverContent: { interaction_status: 'IDLE' },
        usageMetadata: {
          promptTokenCount: 12,
          responseTokenCount: 4,
          thoughtsTokenCount: 3,
          totalTokenCount: 19,
        },
      });
      const result = await response;
      expect(result).toMatchObject({
        output: { text: 'Checking. ORCHID', toolCall: { functionCalls: [call] } },
        audio: { transcript: 'Checking. ORCHID' },
        tokenUsage: {
          prompt: 22,
          completion: 6,
          total: 31,
          numRequests: 2,
          completionDetails: { reasoning: 3 },
        },
      });
      expect(result.cost).toBeCloseTo(0.000057, 12);
    });

    it('does not send the next user input until Extended Thinking becomes idle', async () => {
      provider = live(extendedModel);
      const { response } = await ws.start(provider, userTurns('First question', 'Second question'));
      await ws.emit(
        outputTranscript('Working. ', { turnComplete: true, interactionStatus: 'IN_PROGRESS' }),
      );
      expect(ws.send).toHaveBeenCalledTimes(2);
      await ws.emit({
        ...outputTranscript('First. ', { turnComplete: true }),
        interaction_status: 'IDLE',
      });
      expect(ws.send).toHaveBeenCalledTimes(3);
      expect(ws.sent()[2]).toEqual({
        realtimeInput: { text: 'Second question' },
      });
      expect(ws.close).not.toHaveBeenCalled();
      await ws.emit(outputTranscript('Second.', { interactionStatus: 'IDLE' }));

      const result = await response;
      expect(result.output).toMatchObject({ text: 'Working. First. Second.' });
    });

    it('does not truncate standard Live speech when empty or unknown frames arrive', async () => {
      provider = live('gemini-3.8-live');
      const { response } = await ws.start(provider, 'What is the capital of France?');
      await ws.emit(outputTranscript('The capital of '));
      await ws.emit({});
      await ws.emit({ futureMessage: {} });
      expect(ws.close).not.toHaveBeenCalled();
      await ws.emit(outputTranscript('France is Paris.', { turnComplete: true }));

      expect((await response).output).toMatchObject({
        text: 'The capital of France is Paris.',
      });
    });

    it.each(['gemini-3.8-live', extendedModel])(
      'marks finite audio boundaries for %s',
      async (modelName) => {
        provider = live(modelName);
        ws.respond(outputTranscript('Paris', { turnComplete: true, interactionStatus: 'IDLE' }));
        const result = await provider.callApi(
          JSON.stringify([
            {
              role: 'user',
              parts: [
                { inlineData: { mimeType: 'audio/pcm;rate=16000', data: 'AQACAA==' } },
                { text: 'Name the city' },
              ],
            },
          ]),
        );
        expect(result.output).toMatchObject({ text: 'Paris' });
        const sent = ws.sent();
        expect(sent[0].setup.realtimeInputConfig).toEqual({
          automaticActivityDetection: { disabled: true },
        });
        expect(sent.slice(1)).toEqual([
          { realtimeInput: { activityStart: {} } },
          { realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: 'AQACAA==' } } },
          { realtimeInput: { text: 'Name the city' } },
          { realtimeInput: { activityEnd: {} } },
        ]);
      },
    );

    it('waits for the standard Live answer after tool generationComplete and turnComplete', async () => {
      provider = live('gemini-3.8-live', {
        functionToolCallbacks: { lookup: () => ({ code: 'ORCHID' }) },
      });
      const { response } = await ws.start(provider, 'Look up the code');
      await ws.emit({ toolCall: { functionCalls: [{ id: '1', name: 'lookup', args: {} }] } });
      await ws.emit({ serverContent: { generationComplete: true } });
      await ws.emit({ serverContent: { turnComplete: true } });
      expect(ws.close).not.toHaveBeenCalled();
      await ws.emit(outputTranscript('ORCHID'));
      await ws.emit({ serverContent: { generationComplete: true } });
      await ws.emit({ serverContent: { turnComplete: true } });

      expect((await response).output).toMatchObject({ text: 'ORCHID' });
    });

    it('waits for a fresh IDLE after delayed tool output before advancing to the next input', async () => {
      const result = createDeferred<{ code: string }>();
      const callback = vi.fn(() => result.promise);
      provider = live(extendedModel, { functionToolCallbacks: { lookup: callback } });
      const { response } = await ws.start(provider, userTurns('Look up the code', 'Next'));
      const calls = ws.emit(toolCall({ id: '1', name: 'lookup', args: {} }));
      // These frames arrive before the callback starts and while it is still pending.
      const early = ws.emit({ interactionStatus: 'IDLE' });
      await flushAsyncEvents();
      expect(callback).toHaveBeenCalledOnce();
      const stale = ws.emit(outputTranscript('Checking. ', { interaction_status: 'IDLE' }));
      await flushAsyncEvents();
      expect(ws.close).not.toHaveBeenCalled();
      expect(ws.sent()).toHaveLength(2);

      result.resolve({ code: 'ORCHID' });
      await Promise.all([calls, early, stale]);
      await ws.emit({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AQACAA==' } }],
          },
          outputTranscription: { text: 'ORCHID' },
          turnComplete: true,
        },
      });
      expect(ws.sent().slice(2)).toEqual([
        {
          toolResponse: {
            functionResponses: [{ id: '1', name: 'lookup', response: { code: 'ORCHID' } }],
          },
        },
      ]);
      expect(ws.close).not.toHaveBeenCalled();

      await ws.emit({ interactionStatus: 'IDLE', usageMetadata: sampleUsage });
      expect(ws.sent()[3]).toEqual({ realtimeInput: { text: 'Next' } });
      await ws.emit({
        ...outputTranscript(' Done'),
        interactionStatus: 'IDLE',
        usageMetadata: usageCounts(12, 5),
      });
      const final = await response;
      expect(final.output.text).toBe('Checking. ORCHID Done');
      expect(final.tokenUsage).toEqual({ prompt: 112, completion: 25, total: 137, numRequests: 2 });
      expect(Buffer.from(final.audio!.data!, 'base64').subarray(44)).toEqual(
        Buffer.from([1, 0, 2, 0]),
      );
    });

    it('waits for a fresh IDLE after the last response in a tool-call batch', async () => {
      const first = createDeferred<{ code: string }>();
      const second = createDeferred<{ code: string }>();
      const callback = vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      provider = live(extendedModel, { functionToolCallbacks: { lookup: callback } });
      const { response } = await ws.start(provider, 'Look up both codes');
      const calls = ws.emit(
        toolCall(
          { id: '1', name: 'lookup', args: { reservation: 'first' } },
          { id: '2', name: 'lookup', args: { reservation: 'second' } },
        ),
      );
      await flushAsyncEvents();
      first.resolve({ code: 'ORCHID' });
      await flushAsyncEvents();
      expect(ws.sent()).toHaveLength(3);
      const stale = ws.emit({ interactionStatus: 'IDLE' });
      second.resolve({ code: 'LILY' });
      await Promise.all([calls, stale]);
      expect(ws.close).not.toHaveBeenCalled();
      expect(callback).toHaveBeenCalledTimes(2);
      expect(ws.sent().slice(2)).toEqual([
        {
          toolResponse: {
            functionResponses: [{ id: '1', name: 'lookup', response: { code: 'ORCHID' } }],
          },
        },
        {
          toolResponse: {
            functionResponses: [{ id: '2', name: 'lookup', response: { code: 'LILY' } }],
          },
        },
      ]);
      await ws.emit({
        ...outputTranscript('ORCHID and LILY'),
        interactionStatus: 'IDLE',
      });
      expect((await response).output.text).toBe('ORCHID and LILY');
    });

    it('completes a standard Live tool follow-up containing only binary audio', async () => {
      const pcm = Buffer.from([1, 0, 2, 0]);
      provider = live('gemini-3.8-live', {
        functionToolCallbacks: { lookup: () => ({ code: 'ORCHID' }) },
      });
      ws.respond(
        { toolCall: { functionCalls: [{ id: '1', name: 'lookup', args: {} }] } },
        pcm,
        { serverContent: { generationComplete: true } },
        { serverContent: { turnComplete: true } },
      );
      const result = await provider.callApi('Look up the code');
      expect(result.error).toBeUndefined();
      expect(Buffer.from(result.audio!.data!, 'base64').subarray(44)).toEqual(pcm);
    });

    it.each([
      [
        'gemini-3.8-live',
        { thinkingConfig: { thinkingLevel: 'LOW' as const } },
        'gemini-3.8-live does not support thinkingConfig. Use gemini-3.8-live-extended-thinking instead.',
      ],
      [
        extendedModel,
        { thinkingConfig: { thinkingLevel: 'MINIMAL' as const } },
        'gemini-3.8-live-extended-thinking supports thinkingLevel LOW, MEDIUM, or HIGH.',
      ],
      [
        extendedModel,
        { thinkingConfig: { thinkingBudget: 100 } },
        'gemini-3.8-live-extended-thinking does not support thinkingBudget. Use thinkingLevel LOW, MEDIUM, or HIGH.',
      ],
      [
        'gemini-3.8-live',
        { proactivity: { proactiveAudio: false } },
        'Gemini 3.8 Live has permanently enabled proactive audio; proactivity.proactiveAudio cannot be false.',
      ],
      [
        extendedModel,
        { enableAffectiveDialog: true },
        'Gemini 3.8 Live does not support enableAffectiveDialog.',
      ],
    ])(
      'rejects unsupported configuration for %s: %j',
      async (modelName, generationConfig, error) => {
        provider = new GoogleLiveProvider(modelName, {
          config: { apiKey: 'test-api-key', generationConfig },
        });
        expect((await provider.callApi('Hello')).error).toBe(error);
        expect(WebSocket).not.toHaveBeenCalled();
      },
    );

    it('rejects blocking tools for Extended Thinking', async () => {
      provider = live(extendedModel, {
        tools: [{ functionDeclarations: [{ name: 'lookup', behavior: 'BLOCKING' }] }],
      });
      expect((await provider.callApi('Hello')).error).toContain('requires NON_BLOCKING');
      expect(WebSocket).not.toHaveBeenCalled();
    });

    it('reports an error if the connection closes after a filler without IDLE', async () => {
      provider = live(extendedModel);
      const { response } = await ws.start(provider, 'Hello');
      await ws.emit(
        outputTranscript('Working', { turnComplete: true, interactionStatus: 'IN_PROGRESS' }),
      );
      ws.onclose?.({
        code: 1006,
        reason: 'Disconnected',
        wasClean: false,
      } as WebSocket.CloseEvent);

      const result = await response;
      expect(result.error).toContain('closed unexpectedly');
      expect(result.output).toBeUndefined();
    });
  });

  it.each([
    [flashLive, 0.0042],
    ['gemini-2.5-flash-native-audio-latest', 0.003],
    ['gemini-2.5-flash-native-audio-preview-09-2025', 0.00169],
    ['gemini-2.5-flash-native-audio-preview-12-2025', 0.003],
    [previewModel, 0.00284],
  ] as const)('uses v1beta and prices mixed audio and text for %s', async (modelName, cost) => {
    ws.respond(pricedTranscription);
    const result = await live(modelName, textConfig).callApi('test prompt');
    expect(result.cost).toBeCloseTo(cost, 12);
    expect(result.output.text).toBe('Done');

    const sentMessages = ws.sent();
    expect(WebSocket).toHaveBeenCalledWith(
      expect.stringContaining('generativelanguage.v1beta.GenerativeService.BidiGenerateContent'),
    );
    expect(sentMessages[0]).toMatchObject({
      setup: {
        generationConfig: { responseModalities: ['AUDIO'] },
        outputAudioTranscription: {},
      },
    });
    expect(sentMessages[1]).toEqual({ realtimeInput: { text: 'test prompt' } });
  });

  it('defaults Robotics to text and sends both functions and Google Search', async () => {
    const declarations = {
      functionDeclarations: [{ name: 'locate_object', description: 'Locate the cup.' }],
    };
    const provider = live(roboticsModel, { tools: [declarations, { googleSearch: {} }] });
    ws.respond(text('Object centered.'), turnComplete);
    const result = await provider.callApi('Find it');
    const [setup, input] = ws.sent();
    expect(setup.setup).toMatchObject({
      model: 'models/gemini-robotics-er-2-streaming-preview',
      generationConfig: { responseModalities: ['TEXT'] },
    });
    expect(setup.setup.tools).toEqual([declarations, { googleSearch: {} }]);
    expect(setup.setup).not.toHaveProperty('outputAudioTranscription');
    expect(input).toEqual({ realtimeInput: { text: 'Find it' } });
    expect(result.output.text).toBe('Object centered.');
  });

  it('accepts explicit text with a singleton external Robotics search tool', async () => {
    mockImportModule.mockResolvedValue({ getTools: () => ({ google_search: {} }) });
    ws.respond(turnComplete);
    await live(roboticsModel, {
      generationConfig: { responseModalities: ['TEXT'] },
      tools: 'file://tools.js:getTools',
    }).callApi('Find the cup');
    const { setup } = ws.sent()[0];
    expect(setup.tools).toEqual([{ googleSearch: {} }]);
    expect(setup.generationConfig.responseModalities).toEqual(['TEXT']);
    expect(setup).not.toHaveProperty('outputAudioTranscription');
  });

  it.each([
    [{ generationConfig: { response_modalities: [] } }, 'only supports TEXT'],
    [{ generationConfig: { responseModalities: ['AUDIO'] } }, 'only supports TEXT'],
    [{ generationConfig: { response_modalities: ['TEXT', 'AUDIO'] } }, 'only supports TEXT'],
    [{ apiVersion: 'v1alpha' }, 'requires apiVersion v1beta'],
    [{ tools: [{ codeExecution: {} }] }, 'code execution'],
    [{ tools: [{ code_execution: {} }] }, 'code execution'],
    [{ tools: [{ fileSearch: {} }] }, 'file search or computer use'],
    [{ tools: [{ file_search: {} }] }, 'file search or computer use'],
    [{ tools: [{ computerUse: {} }] }, 'file search or computer use'],
    [{ tools: [{ computer_use: {} }] }, 'file search or computer use'],
    [{ tools: [{ googleMaps: {} }] }, 'Google Maps or URL context'],
    [{ tools: [{ urlContext: {} }] }, 'Google Maps or URL context'],
    [
      { tools: [{ googleSearchRetrieval: {} }] },
      'only supports function declarations and Google Search',
    ],
    [
      { tools: [{ google_search_retrieval: {} }] },
      'only supports function declarations and Google Search',
    ],
    [{ tools: [{ retrieval: {} }] }, 'only supports function declarations and Google Search'],
    [
      { tools: [{ mcpServer: { name: 'robot' } }] },
      'only supports function declarations and Google Search',
    ],
    [
      { tools: [{ mcp_server: { name: 'robot' } }] },
      'only supports function declarations and Google Search',
    ],
    [{ tools: [{ customRobotTool: {} }] }, 'only supports function declarations and Google Search'],
    [{ tools: [{}] }, 'only supports function declarations and Google Search'],
    [{ responseSchema: '{"type":"object"}' }, 'structured output'],
    [{ generationConfig: { response_schema: { type: 'OBJECT' } } }, 'structured output'],
    [{ generationConfig: { response_mime_type: 'application/json' } }, 'structured output'],
    [{ generationConfig: { responseSchema: { type: 'OBJECT' } } }, 'structured output'],
    [{ generationConfig: { responseMimeType: 'application/json' } }, 'structured output'],
  ])(
    'rejects Robotics config %j before starting a worker or opening a socket',
    async (config, error) => {
      provider = live(roboticsModel, { functionToolStatefulApi: worker, ...config });
      expect((await provider.callApi('Locate the object.')).error).toContain(error);
      expect(spawn).not.toHaveBeenCalled();
      expect(WebSocket).not.toHaveBeenCalled();
    },
  );

  it.each([{ google_maps: {} }, { url_context: {} }])(
    'rejects external Robotics grounding tool %j before starting a worker',
    async (tool) => {
      mockImportModule.mockResolvedValue({ getTools: () => [tool] });
      provider = live(roboticsModel, {
        functionToolStatefulApi: worker,
        tools: 'file://tools.js:getTools',
      });
      expect((await provider.callApi('Locate the object.')).error).toContain(
        'Google Maps or URL context',
      );
      expect(spawn).not.toHaveBeenCalled();
      expect(WebSocket).not.toHaveBeenCalled();
    },
  );

  describe('Gemini 4 Live Translate', () => {
    const model = 'gemini-4-live-translate';

    it('sends translation instructions and transcript settings on setup and bills only audio', async () => {
      const systemInstruction = 'Keep product names in English.';
      const speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } };
      provider = live(model, {
        systemInstruction,
        generationConfig: {
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          translationConfig,
          speechConfig,
        },
      });
      ws.respond({
        ...outputTranscript('Dzień dobry.', { turnComplete: true }),
        usageMetadata: mixedUsage,
      });
      const result = await provider.callApi(audioPrompt);
      expect(WebSocket).toHaveBeenCalledWith(expect.stringContaining('generativelanguage.v1beta.'));
      const [{ setup }, ...input] = ws.sent();
      expect(setup).toEqual({
        model: 'models/gemini-4-live-translate',
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        systemInstruction: { parts: [{ text: systemInstruction }] },
        generationConfig: { responseModalities: ['AUDIO'], speechConfig, translationConfig },
      });
      expect(input).toEqual([
        { realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: 'YXVkaW8=' } } },
        { realtimeInput: { audioStreamEnd: true } },
      ]);
      expect(result.output.text).toBe('Dzień dobry.');
      expect(result.cost).toBeCloseTo((200 * 3.5 + 100 * 21) / 1e6, 12);
    });

    it.each([
      [{}, audioPrompt, 'requires generationConfig.translationConfig'],
      [{ generationConfig: { translationConfig } }, 'Translate me', 'raw PCM audio'],
      [
        { generationConfig: { translationConfig }, tools: [addNumbersTool] },
        audioPrompt,
        'does not support tools.',
      ],
      [
        {
          generationConfig: { translationConfig },
          speechConfig: { voiceConfig: { voice: 'voice_123' } },
        },
        audioPrompt,
        'preset voices',
      ],
      [
        { generationConfig: { translationConfig, thinkingConfig: {} } },
        audioPrompt,
        'thinkingConfig',
      ],
    ])('rejects unsupported requests %j before connecting', async (config, prompt, message) => {
      expect((await live(model, config).callApi(prompt)).error).toContain(message);
      expect(WebSocket).not.toHaveBeenCalled();
    });

    it('keeps the preview restriction on instructions', async () => {
      provider = live(translateModel, {
        systemInstruction: 'Keep product names in English.',
        generationConfig: { translationConfig },
      });
      expect((await provider.callApi(audioPrompt)).error).toContain('tools or instructions');
      expect(WebSocket).not.toHaveBeenCalled();
    });
  });

  it('should serialize Gemini 3.5 Live Translate setup and raw PCM audio input', async () => {
    provider = live(translateModel, {
      generationConfig: {
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        translationConfig: {
          targetLanguageCode: 'pl',
          echoTargetLanguage: true,
        },
      },
    });
    ws.respond(outputTranscript('Dzien dobry.', { turnComplete: true }));

    const response = await provider.callApi(audioPrompt);

    expect(WebSocket).toHaveBeenCalledWith(
      expect.stringContaining('generativelanguage.v1beta.GenerativeService.BidiGenerateContent'),
    );
    const sentMessages = ws.sent();
    expect(sentMessages[0]).toMatchObject({
      setup: {
        model: 'models/gemini-3.5-live-translate-preview',
        generationConfig: {
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          responseModalities: ['AUDIO'],
          translationConfig: {
            targetLanguageCode: 'pl',
            echoTargetLanguage: true,
          },
        },
      },
    });
    expect(sentMessages[0].setup).not.toHaveProperty('inputAudioTranscription');
    expect(sentMessages[0].setup).not.toHaveProperty('outputAudioTranscription');
    expect(sentMessages.slice(1)).toEqual([
      {
        realtimeInput: {
          audio: { mimeType: 'audio/pcm;rate=16000', data: 'YXVkaW8=' },
        },
      },
      { realtimeInput: { audioStreamEnd: true } },
    ]);
    expect(response.output).toMatchObject({ text: 'Dzien dobry.' });
  });

  describe('finite Live Translate completion', () => {
    const inputEnds = () => ws.sent().filter((m) => m.realtimeInput?.audioStreamEnd);
    async function start(prompt = audioPrompt) {
      useClock();
      provider = live(translateModel, {
        generationConfig: { translationConfig, outputAudioTranscription: {} },
        timeoutMs: 60,
      });
      const turn = await ws.start(provider, prompt);
      expect(inputEnds()).toHaveLength(1);
      return turn;
    }

    it('waits through initial silence, then finishes after the last meaningful transcript', async () => {
      const { response } = await start();
      await vi.advanceTimersByTimeAsync(59);
      await ws.emit(outputTranscript('Dzien '));
      await vi.advanceTimersByTimeAsync(20);
      await ws.emit({
        usageMetadata: usageCounts(2, 3),
      });
      await ws.emit(outputTranscript('dobry.'));
      await vi.advanceTimersByTimeAsync(29);
      expect(ws.close).not.toHaveBeenCalled();
      // Near-zero signed samples must not restart the trailing grace period.
      await ws.emit(Buffer.from([1, 0, 0xff, 0xff]));
      await vi.advanceTimersByTimeAsync(1);
      expect(ws.close).toHaveBeenCalledOnce();
      expect(await response).toMatchObject({
        output: { text: 'Dzien dobry.' },
        tokenUsage: { prompt: 2, completion: 3, total: 5 },
      });
    });

    it('bounds silent PCM even when frames prevent the inactivity timeout', async () => {
      const { response } = await start();
      await vi.advanceTimersByTimeAsync(45);
      await ws.emit(Buffer.alloc(4));
      await vi.advanceTimersByTimeAsync(44);
      expect(ws.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(ws.close).toHaveBeenCalledOnce();
      expect((await response).error).toBe(
        'WebSocket request timed out after 90ms waiting for Live Translate output',
      );
    });

    it('continues receiving binary and inline speech beyond the no-output deadline', async () => {
      const { response } = await start();
      const audible = Buffer.from([0xff, 0x7f, 0, 0]);
      const negative = Buffer.from([0, 0x80, 0, 0]);
      const inlineAudio = modelParts({
        inlineData: { mimeType: 'audio/pcm', data: negative.toString('base64') },
      });
      for (const frame of [audible, inlineAudio, audible, inlineAudio]) {
        await vi.advanceTimersByTimeAsync(25);
        await ws.emit(frame);
      }
      expect(ws.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30);
      expect(ws.close).toHaveBeenCalledOnce();
      const wav = Buffer.from((await response).audio!.data!, 'base64');
      expect(wav.subarray(44)).toEqual(Buffer.concat([audible, negative, audible, negative]));
    });

    it('times out at the idle deadline when there are no frames', async () => {
      const { response } = await start();
      await vi.advanceTimersByTimeAsync(60);
      expect(await response).toEqual({
        error: 'WebSocket request timed out after 60ms of inactivity',
      });
    });

    it('waits for a translation of the second input after the first turn completes', async () => {
      const { response } = await start(JSON.stringify([audioTurn, audioTurn]));
      await ws.emit(outputTranscript('Pierwsze. ', { turnComplete: true }));
      expect(inputEnds()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(31);
      expect(ws.close).not.toHaveBeenCalled();
      await ws.emit(outputTranscript('Drugie.', { turnComplete: true }));
      expect((await response).output.text).toBe('Pierwsze. Drugie.');
    });
  });

  it('should serialize the English default when Live Translate omits a target language', async () => {
    provider = live(translateModel, {
      generationConfig: {
        translationConfig: { echoTargetLanguage: true },
      },
    });
    ws.respond(turnComplete);

    await provider.callApi(audioPrompt);

    const sentMessages = ws.sent();
    expect(sentMessages[0]).toMatchObject({
      setup: {
        generationConfig: {
          translationConfig: {
            targetLanguageCode: 'en',
            echoTargetLanguage: true,
          },
        },
      },
    });
  });

  it.each([
    [{}, 'requires generationConfig.translationConfig'],
    [{ translationConfig: { targetLanguageCode: '   ' } }, 'non-empty targetLanguageCode'],
    [{ translationConfig: { targetLanguageCode: 42 } }, 'non-empty targetLanguageCode'],
    [{ translationConfig, response_modalities: ['IMAGE'] }, 'only supports AUDIO'],
    [{ translationConfig, responseModalities: ['AUDIO', 'IMAGE'] }, 'only supports AUDIO'],
    [{ translationConfig, response_modalities: [] }, 'only supports AUDIO'],
    [{ translationConfig, thinkingConfig: { thinkingBudget: 128 } }, 'thinkingConfig'],
    [{ translationConfig, thinking_config: { thinking_budget: 128 } }, 'thinking_config'],
    [{ translationConfig, response_schema: { type: 'OBJECT' } }, 'structured output'],
    [{ translationConfig, response_mime_type: 'application/json' }, 'structured output'],
  ])(
    'rejects Live Translate generation config %j before opening a socket',
    async (generationConfig, message) => {
      provider = live(translateModel, { generationConfig });
      expect((await provider.callApi(audioPrompt)).error).toContain(message);
      expect(WebSocket).not.toHaveBeenCalled();
    },
  );

  it.each([
    [{ tools: [{ functionDeclarations: [{ name: 'lookup' }] }] }, 'tools or instructions'],
    [{ tool_choice: 'none' }, 'tools or instructions'],
    [{ toolConfig: { functionCallingConfig: { mode: 'NONE' } } }, 'tools or instructions'],
    [{ tool_config: { function_calling_config: { mode: 'NONE' } } }, 'tools or instructions'],
    [{ apiVersion: 'v1alpha' }, 'requires apiVersion v1beta'],
    [{ service_tier: 'flex' }, 'non-standard inference tiers'],
    [{ passthrough: { serviceTier: 'priority' } }, 'non-standard inference tiers'],
    [{ responseSchema: '{"type":"object"}' }, 'structured output'],
  ])(
    'rejects unsupported Live Translate options %j before opening a socket',
    async (config, message) => {
      provider = live(translateModel, {
        generationConfig: { translationConfig },
        ...config,
      });
      expect((await provider.callApi(audioPrompt)).error).toContain(message);
      expect(WebSocket).not.toHaveBeenCalled();
    },
  );

  it.each([
    [{ text: 'Translate me' }, 'only supports raw PCM audio'],
    [
      { text: 'Mixed input', inlineData: { mimeType: 'audio/pcm;rate=16000', data: 'YXVkaW8=' } },
      'only supports raw PCM audio',
    ],
    [{ inline_data: { mime_type: 'audio/pcm', data: 'YXVkaW8=' } }, 'audio/pcm;rate=16000'],
    [
      { inline_data: { mime_type: 'audio/pcm;rate=8000', data: 'YXVkaW8=' } },
      'audio/pcm;rate=16000',
    ],
    [{ inline_data: { mime_type: 'audio/pcm;rate=16000' } }, 'non-empty base64 data'],
    [{ inline_data: { mime_type: 'audio/pcm;rate=16000', data: '' } }, 'non-empty base64 data'],
  ])('rejects invalid Live Translate input %j before opening a socket', async (part, message) => {
    provider = live(translateModel, { generationConfig: { translationConfig } });
    const prompt = JSON.stringify([{ role: 'user', parts: [part] }]);
    expect((await provider.callApi(prompt)).error).toContain(message);
    expect(WebSocket).not.toHaveBeenCalled();
  });

  it.each([
    ['a top-level standard tier', { service_tier: 'standard' }],
    ['replacement passthrough without a tier', { passthrough: { request_id: 'prompt' } }],
  ])(
    'should allow %s to replace provider passthrough tier defaults',
    async (_case, promptConfig) => {
      provider = live(translateModel, {
        passthrough: { serviceTier: 'priority' },
        generationConfig: {
          outputAudioTranscription: {},
          translationConfig: { targetLanguageCode: 'es' },
        },
      });
      ws.respond(outputTranscript('Hola.', { turnComplete: true }));

      const response = await provider.callApi(audioPrompt, {
        prompt: { config: promptConfig },
      } as any);

      expect(response.error).toBeUndefined();
      expect(response.output).toMatchObject({ text: 'Hola.' });
    },
  );

  it('should honor an explicit v1beta Live protocol override for older models', async () => {
    provider = live('gemini-2.0-flash-exp', {
      apiVersion: 'v1beta',
      generationConfig: { response_modalities: ['text'] },
    });
    ws.respond(turnComplete);

    await provider.callApi('test prompt');

    const sentMessages = ws.sent();
    expect(WebSocket).toHaveBeenCalledWith(
      expect.stringContaining('generativelanguage.v1beta.GenerativeService.BidiGenerateContent'),
    );
    expect(sentMessages[1]).toEqual({ realtimeInput: { text: 'test prompt' } });
  });

  it('should serialize Gemini 3.1 Live setup configuration using the v1beta schema', async () => {
    provider = live(flashLive, {
      generationConfig: {
        responseModalities: ['audio'],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } },
          languageCode: 'en-US',
        },
        outputAudioTranscription: { includeTextualContent: true },
        inputAudioTranscription: { autoDetectLanguage: true },
        enableAffectiveDialog: true,
        proactivity: { proactiveAudio: true },
      },
    });
    ws.respond(turnComplete);

    await provider.callApi('test prompt');

    const setup = ws.sent()[0].setup;
    expect(setup.generationConfig).toMatchObject({
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } },
        languageCode: 'en-US',
      },
    });
    expect(setup.outputAudioTranscription).toEqual({ includeTextualContent: true });
    expect(setup.inputAudioTranscription).toEqual({ autoDetectLanguage: true });
    expect(setup.generationConfig).not.toHaveProperty('enableAffectiveDialog');
    expect(setup.generationConfig).not.toHaveProperty('proactivity');
    expect(setup).not.toHaveProperty('proactivity');
    expect(setup).not.toHaveProperty('generation_config');
    expect(setup).not.toHaveProperty('output_audio_transcription');
    expect(setup).not.toHaveProperty('input_audio_transcription');
  });

  it('should honor the documented top-level Gemini Live speech configuration', async () => {
    provider = live(flashLive, {
      generationConfig: { response_modalities: ['audio'] },
      speechConfig: {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Charon' } },
        languageCode: 'en-US',
      },
    });
    ws.respond(turnComplete);

    await provider.callApi('test prompt');

    const setup = ws.sent()[0].setup;
    expect(setup.generationConfig.speechConfig).toEqual({
      voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Charon' } },
      languageCode: 'en-US',
    });
  });

  it('sends the image before text, logs only a count, and prices it as a still', async () => {
    const debug = vi.spyOn(logger, 'debug');
    ws.respond({
      ...turnComplete,
      usageMetadata: {
        ...usageCounts(100, 100),
        promptTokensDetails: modalityCounts({ IMAGE: 100 }),
        responseTokensDetails: modalityCounts({ TEXT: 100 }),
      },
    });
    const response = await live(flashLive, audioConfig).callApi(
      userInput({ text: 'Describe this image.' }, jpeg),
    );
    expect(ws.sent().slice(1)).toEqual([
      { realtimeInput: { video: { mimeType: 'image/jpeg', data: 'ZnJhbWUx' } } },
      { realtimeInput: { text: 'Describe this image.' } },
    ]);
    expect(debug).toHaveBeenCalledWith('WebSocket sent', { messageCount: 2 });
    expect(JSON.stringify(debug.mock.calls)).not.toContain('ZnJhbWUx');
    expect(response.cost).toBeCloseTo(0.00055, 12);
  });

  const recording = inline('audio/pcm', 'AQACAA==');
  const audio = { realtimeInput: { audio: { mimeType: 'audio/pcm', data: 'AQACAA==' } } };
  const end = { realtimeInput: { audioStreamEnd: true } };
  it.each([
    ['terminates finite PCM', [recording], [audio, end]],
    ['accepts mixed PCM field spellings', [{ inlineData: recording.inline_data }], [audio, end]],
    [
      'sends text before ending PCM',
      [{ text: 'Transcribe' }, recording],
      [audio, { realtimeInput: { text: 'Transcribe' } }, end],
    ],
    [
      'joins text parts into one input',
      [{ text: 'First.' }, { text: 'Second.' }],
      [{ realtimeInput: { text: 'First.\nSecond.' } }],
    ],
  ] as const)('3.1 Live %s', async (_, parts, expected) => {
    ws.respond(turnComplete);
    await live(flashLive).callApi(userInput(...parts));
    expect(ws.sent().slice(1)).toEqual(expected);
  });

  it('does not attach an empty WAV when only a transcription arrives without audio bytes', async () => {
    provider = live(flashLive, transcriptionConfig);

    ws.respond({
      serverContent: {
        outputTranscription: { text: 'Silent transcript.' },
        generationComplete: true,
        turnComplete: true,
      },
    });

    const response = await provider.callApi('test prompt');

    expect(response.output).toMatchObject({ text: 'Silent transcript.' });
    // No PCM bytes were received, so there must be no bare 44-byte WAV artifact.
    expect(response.audio).toBeUndefined();
  });

  it('assembles a transcript and both padded PCM chunks from the final binary JSON frame', async () => {
    const frame = {
      serverContent: {
        modelTurn: {
          parts: [
            { text: 'Reasoning.' },
            { inlineData: { mimeType: 'audio/pcm', data: 'AQA=' } },
            { inlineData: { mimeType: 'audio/pcm', data: 'AgA=' } },
          ],
        },
        outputTranscription: { text: 'Answer.' },
        turnComplete: true,
      },
    };
    ws.respond(Buffer.from(JSON.stringify(frame)));
    const response = await live(flashLive, transcriptionConfig).callApi('Why?');
    expect(response.output).toMatchObject({ text: 'Answer.', thinking: 'Reasoning.' });
    expect(response.audio).toMatchObject({ format: 'wav', transcript: 'Answer.' });
    const wav = Buffer.from(response.audio!.data!, 'base64');
    expect(wav.readUInt32LE(24)).toBe(24000);
    expect(wav.readUInt32LE(40)).toBe(4);
    expect(wav.subarray(44)).toEqual(Buffer.from([1, 0, 2, 0]));
  });

  it.each([
    ['video/mp4', 'individual image/jpeg or image/png frames'],
    ['image/webp', 'Unsupported Google Live realtime input MIME type: image/webp'],
    ['audio/wav', 'audio/wav. Audio input must be raw 16-bit PCM'],
    ['audio/mpeg', 'audio/mpeg. Audio input must be raw 16-bit PCM'],
  ])('rejects %s before sending media', async (mimeType, message) => {
    ws.respond();
    const result = await live(flashLive).callApi(userInput(inline(mimeType, 'AQACAA==')));
    expect(result.error).toContain(message);
    expect(ws.sent().slice(1)).toEqual([]);
  });

  it('sends and bills two seconds of video, then allows the normal timeout', async () => {
    useClock();
    provider = live(flashLive);
    const response = provider.callApi(userInput(jpeg, png));
    await flushAsyncEvents();
    ws.open();
    void ws.emit({ setupComplete: {} });
    const first = { realtimeInput: { video: { mimeType: 'image/jpeg', data: 'ZnJhbWUx' } } };
    await vi.advanceTimersByTimeAsync(999);
    expect(ws.sent().slice(1)).toEqual([first]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.sent().slice(1)).toEqual([
      first,
      { realtimeInput: { video: { mimeType: 'image/png', data: 'ZnJhbWUy' } } },
      { clientContent: { turnComplete: true } },
    ]);
    await vi.advanceTimersByTimeAsync(499);
    await ws.emit(text('Saw both.'));
    await ws.emit({
      ...turnComplete,
      usageMetadata: {
        ...usageCounts(516, 100),
        promptTokensDetails: modalityCounts({ VIDEO: 516 }),
      },
    });
    const result = await response;
    expect(result.output.text).toBe('Saw both.');
    expect(result.cost).toBeCloseTo(2 / 30000 + 0.00045, 12);
  });

  const respondWithUsage = (usageMetadata: object) =>
    ws.respond({ ...turnComplete, usageMetadata });
  it('should report Gemini 3.1 Live token usage and modality-aware cost', async () => {
    provider = live(flashLive, textConfig);

    respondWithUsage({
      ...usageCounts(1_000, 500),
      promptTokensDetails: modalityCounts({ TEXT: 600, AUDIO: 200, IMAGE: 100, VIDEO: 100 }),
      responseTokensDetails: modalityCounts({ TEXT: 400, AUDIO: 100 }),
    });

    const response = await provider.callApi('test prompt');

    expect(response.tokenUsage).toEqual({
      prompt: 1_000,
      completion: 500,
      total: 1_500,
      numRequests: 1,
    });
    expect(response.cost).toBeCloseTo(
      (600 * 0.75 + 200 * 3 + 200 * 1 + 400 * 4.5 + 100 * 12) / 1e6,
      12,
    );
  });

  it('bills a still image and two video seconds when three frames were sent', async () => {
    useClock();
    const pending = live(flashLive, textConfig).callApi(
      userInput(inline('image/jpeg', 'c3RpbGw='), jpeg, png),
    );
    await flushAsyncEvents();
    ws.open();
    await ws.emit({ setupComplete: {} });
    await vi.advanceTimersByTimeAsync(2000);
    await ws.emit({
      ...turnComplete,
      usageMetadata: {
        ...usageCounts(784, 100),
        promptTokensDetails: modalityCounts({ IMAGE: 258, VIDEO: 526 }),
      },
    });
    expect((await pending).cost).toBeCloseTo(2 / 30000 + 0.000708, 12);
  });

  it('bills a video second when a frame was sent without modality details', async () => {
    respondWithUsage(usageCounts(10, 100));
    const response = await live(flashLive, textConfig).callApi(userInput(jpeg));
    expect(response.cost).toBeCloseTo(1 / 30000 + 0.0004575, 12);
  });

  it('bills reported Live 1 visual tokens and their cache reads instead of estimating frames', async () => {
    respondWithUsage({
      ...usageCounts(800, 100),
      promptTokensDetails: modalityCounts({ TEXT: 100, IMAGE: 200, VIDEO: 500 }),
      cachedContentTokenCount: 400,
      cacheTokensDetails: modalityCounts({ TEXT: 20, IMAGE: 80, VIDEO: 300 }),
    });
    const result = await live('gemini-live-1').callApi(userInput(jpeg));
    expect(result.tokenUsage).toMatchObject({ prompt: 800, cached: 400 });
    expect(result.cost).toBeCloseTo(
      (80 * 0.75 + 20 * 0.0375 + 320 * 1 + 380 * 0.05 + 100 * 4.5) / 1e6,
      12,
    );
  });

  it.each([
    [undefined, 0.015 / 60],
    [modalityCounts({ TEXT: 10, VIDEO: 0 }), 0],
  ] as const)(
    'estimates Live 1 video cost only for unreported usage (%j)',
    async (details, cost) => {
      respondWithUsage({ ...usageCounts(10, 100), promptTokensDetails: details });
      const result = await live('gemini-live-1').callApi(userInput(jpeg));
      expect(result.cost).toBeCloseTo(cost + (10 * 0.75 + 100 * 4.5) / 1e6, 12);
    },
  );

  it('should not double-bill Gemini Live thinking tokens included in the response count', async () => {
    provider = live(flashLive, textConfig);
    respondWithUsage({
      promptTokenCount: 100,
      responseTokenCount: 80,
      thoughtsTokenCount: 60,
      totalTokenCount: 180,
      promptTokensDetails: modalityCounts({ TEXT: 100 }),
      responseTokensDetails: modalityCounts({ AUDIO: 20 }),
    });

    const response = await provider.callApi('test prompt');

    expect(response.tokenUsage).toEqual({
      prompt: 100,
      completion: 80,
      total: 180,
      numRequests: 1,
      completionDetails: { reasoning: 60 },
    });
    expect(response.cost).toBeCloseTo((100 * 0.75 + 60 * 4.5 + 20 * 12) / 1e6, 12);
  });

  it('uses the first finite count across aliases and prices tool prompts and documents', async () => {
    respondWithUsage({
      promptTokenCount: 'invalid',
      prompt_token_count: 100,
      tool_use_prompt_token_count: 10,
      responseTokenCount: null,
      candidatesTokenCount: 25,
      response_token_count: 30,
      thoughts_token_count: 10,
      total_token_count: 135,
      prompt_tokens_details: [
        { modality: 'DOCUMENT', token_count: 5 },
        { modality: 'AUDIO', tokenCount: -1, token_count: 10 },
      ],
      tool_use_prompt_tokens_details: modalityCounts({ AUDIO: 4 }),
      candidates_tokens_details: modalityCounts({ AUDIO: 5 }),
    });

    const response = await live(flashLive, textConfig).callApi('test prompt');
    expect(response.tokenUsage).toEqual({
      prompt: 110,
      completion: 25,
      total: 135,
      numRequests: 1,
      completionDetails: { reasoning: 10 },
    });
    expect(response.cost).toBeCloseTo((101 * 0.75 + 4 * 3 + 5 * 1 + 20 * 4.5 + 5 * 12) / 1e6, 12);
  });

  it('should apply the Gemini Live cached-input rate and report cached usage', async () => {
    provider = live(previewModel, audioConfig);
    respondWithUsage({
      ...usageCounts(1_000, 500),
      cachedContentTokenCount: 500,
      promptTokensDetails: modalityCounts({ TEXT: 600, AUDIO: 400 }),
      cacheTokensDetails: modalityCounts({ TEXT: 200, AUDIO: 300 }),
      responseTokensDetails: modalityCounts({ AUDIO: 500 }),
    });

    const response = await provider.callApi('test prompt');

    expect(response.tokenUsage).toEqual({
      prompt: 1_000,
      completion: 500,
      total: 1_500,
      cached: 500,
      numRequests: 1,
    });
    expect(response.cost).toBeCloseTo((400 * 0.3 + 500 * 0.075 + 100 * 3 + 500 * 12) / 1e6, 12);
  });

  it('should infer fully cached Gemini Live audio usage without cache modality details', async () => {
    provider = live(previewModel, audioConfig);
    respondWithUsage({
      ...usageCounts(1_000, 500),
      cachedContentTokenCount: 1_000,
      promptTokensDetails: modalityCounts({ AUDIO: 1_000 }),
      responseTokensDetails: modalityCounts({ AUDIO: 500 }),
    });

    const response = await provider.callApi('test prompt');

    expect(response.tokenUsage?.cached).toBe(1_000);
    expect(response.cost).toBeCloseTo((1_000 * 0.075 + 500 * 12) / 1e6, 12);
  });

  it('prices Live Translate audio per turn using details where present and totals otherwise', async () => {
    provider = live(translateModel, { generationConfig: { translationConfig } });
    ws.respond(
      {
        ...turnComplete,
        usageMetadata: {
          ...usageCounts(100, 20),
          promptTokensDetails: modalityCounts({ TEXT: 100 }),
          responseTokensDetails: modalityCounts({ TEXT: 20 }),
        },
      },
      {
        ...turnComplete,
        usageMetadata: usageCounts(200, 40),
      },
      {
        ...turnComplete,
        usageMetadata: {
          ...usageCounts(10, 5),
          promptTokensDetails: [],
          responseTokensDetails: [],
        },
      },
      {
        ...turnComplete,
        usage_metadata: {
          prompt_token_count: 150,
          response_token_count: 50,
          total_token_count: 200,
          prompt_tokens_details: modalityCounts({ TEXT: 100, AUDIO: 50 }),
          response_tokens_details: modalityCounts({ TEXT: 40, AUDIO: 10 }),
        },
      },
    );
    const response = await provider.callApi(
      JSON.stringify([audioTurn, audioTurn, audioTurn, audioTurn]),
    );
    expect(ws.sent().filter((m) => m.realtimeInput?.audioStreamEnd)).toHaveLength(4);
    expect(response.tokenUsage).toMatchObject({
      prompt: 460,
      completion: 115,
      total: 575,
      numRequests: 4,
    });
    // Billable PCM tokens by turn: 0/0, 200/40, 10/5, 50/10 (input/output).
    expect(response.cost).toBeCloseTo((260 * 3.5 + 55 * 21) / 1e6, 12);
  });

  it('applies the audio cost override to detailed and fallback usage in Live Translate', async () => {
    provider = live(translateModel, { generationConfig: { translationConfig }, audioCost: 0.001 });
    ws.respond(
      {
        ...turnComplete,
        usageMetadata: {
          ...sampleUsage,
          promptTokensDetails: modalityCounts({ AUDIO: 100 }),
          responseTokensDetails: modalityCounts({ AUDIO: 20 }),
        },
      },
      { ...turnComplete, usageMetadata: sampleUsage },
    );
    const response = await provider.callApi(JSON.stringify([audioTurn, audioTurn]));
    expect(response.cost).toBeCloseTo(0.24, 12);
  });

  it('bills the tool call and both completed turns once, replacing provisional counts', async () => {
    const call = { id: 't', name: 'addNumbers', args: { a: 5, b: 6 } };
    const generation = { serverContent: { generationComplete: true } };
    const first = {
      ...usageCounts(100, 20, 220),
      toolUsePromptTokenCount: 40,
      thoughtsTokenCount: 60,
      promptTokensDetails: modalityCounts({ TEXT: 100 }),
      responseTokensDetails: modalityCounts({ AUDIO: 20 }),
      toolUsePromptTokensDetails: modalityCounts({ TEXT: 40 }),
    };
    const second = {
      ...usageCounts(140, 30),
      promptTokensDetails: modalityCounts({ TEXT: 140 }),
      responseTokensDetails: modalityCounts({ AUDIO: 30 }),
    };
    const server = await startLiveServer();
    const sent = server.respond(
      [{ ...toolCall(call), usageMetadata: sampleUsage }],
      [text('first'), generation, { ...turnComplete, usageMetadata: first }],
      [
        text('second'),
        { usageMetadata: usageCounts(80, 10) },
        generation,
        { ...turnComplete, usageMetadata: second },
      ],
    );
    const selector = 'google:live:' + flashLive;
    const api = await loadApiProvider(selector, {
      options: { config: { apiKey: 'test-api-key', timeoutMs: 2000, ...textConfig } },
    });
    expect(api.id()).toBe(selector);
    const prompt = userTurns('One', 'Two');
    const addNumbers = vi.fn().mockResolvedValue({ sum: 11 });
    const config = { tools: [addNumbersTool], functionToolCallbacks: { addNumbers } };
    const response = await api.callApi(prompt, {
      prompt: { raw: prompt, label: 'sum', config },
      vars: {},
    });
    expect(addNumbers.mock.calls).toEqual([['{"a":5,"b":6}']]);
    expect(sent).toEqual([
      { realtimeInput: { text: 'One' } },
      {
        toolResponse: {
          functionResponses: [{ id: 't', name: 'addNumbers', response: { sum: 11 } }],
        },
      },
      { realtimeInput: { text: 'Two' } },
    ]);
    expect(response.output).toMatchObject({
      text: 'firstsecond',
      toolCall: { functionCalls: [call] },
    });
    expect(response.tokenUsage).toEqual({
      prompt: 380,
      completion: 70,
      total: 510,
      numRequests: 3,
      completionDetails: { reasoning: 60 },
    });
    expect(response.cost).toBeCloseTo((380 * 0.75 + 50 * 12 + 80 * 4.5) / 1e6, 12);
  });

  it('sends each next prompt only on turnComplete after an audio generation', async () => {
    const debug = vi.spyOn(logger, 'debug');
    provider = live(flashLive, transcriptionConfig);
    const { response } = await ws.start(
      provider,
      userTurns('question A', 'question B', 'question C'),
    );
    const generation = (text: string) => ({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQACAA==' } }] },
        outputTranscription: { text },
        generationComplete: true,
      },
    });
    await ws.emit(generation('One. '));
    expect(ws.sent().slice(1)).toEqual([{ realtimeInput: { text: 'question A' } }]);
    await ws.emit(turnComplete);
    await ws.emit(generation('Two. '));
    expect(ws.sent().slice(2)).toEqual([{ realtimeInput: { text: 'question B' } }]);
    await ws.emit(turnComplete);
    expect(ws.sent().slice(3)).toEqual([{ realtimeInput: { text: 'question C' } }]);
    await ws.emit(generation('Three.'));
    await ws.emit(turnComplete);
    expect((await response).output).toMatchObject({
      text: 'One. Two. Three.',
      toolCall: { functionCalls: [] },
    });
    expect(debug).toHaveBeenCalledWith('WebSocket sent (multi-turn)', { messageCount: 1 });
    const sends = debug.mock.calls.filter(([message]) =>
      String(message).startsWith('WebSocket sent'),
    );
    expect(JSON.stringify(sends)).not.toContain('question B');
  });

  it('reports requested functions without a local callback', async () => {
    const call = { id: '1', name: 'weather', args: { city: 'SF' } };
    ws.respond(toolCall(call), text('Unknown.'), turnComplete);
    const result = await provider.callApi('Weather?');
    expect(result.output).toEqual({ text: 'Unknown.', toolCall: { functionCalls: [call] } });
  });

  it('should ignore a bookkeeping turnComplete after a Gemini Live tool response', async () => {
    const callback = vi.fn().mockResolvedValue({ ok: true });
    provider = live('gemini-2.0-flash-exp', {
      generationConfig: { response_modalities: ['text'] },
      tools: [{ functionDeclarations: [{ name: 'get_weather' }] }],
      functionToolCallbacks: { get_weather: callback },
    });
    const { response: responsePromise } = await ws.start(provider, 'What is the weather?');
    await ws.emit({
      toolCall: {
        functionCalls: [{ id: 'tool-call-1', name: 'get_weather', args: { city: 'SF' } }],
      },
    });
    expect(callback).toHaveBeenCalledWith('{"city":"SF"}');
    await ws.emit({
      serverContent: { turnComplete: true },
      usageMetadata: usageCounts(10, 5),
    });
    expect(ws.close).not.toHaveBeenCalled();
    await ws.emit({ serverContent: { modelTurn: { parts: [{ text: 'It is sunny.' }] } } });
    await ws.emit({
      serverContent: { turnComplete: true },
      usageMetadata: usageCounts(20, 7),
    });

    const response = await responsePromise;

    expect(response.output).toMatchObject({ text: 'It is sunny.' });
    expect(response.tokenUsage).toMatchObject({
      prompt: 30,
      completion: 12,
      total: 42,
      numRequests: 2,
    });
  });

  it('wraps non-object callback results in objects for realtime tool replies', async () => {
    const provider = live(flashLive, {
      functionToolCallbacks: {
        as_text: () => 'done',
        as_number: () => 0,
        as_array: () => ['a', 'b'],
        as_null: () => null,
      },
    });
    ws.respond(
      toolCall(
        { id: 'text-1', name: 'as_text', args: {} },
        { id: 'number-1', name: 'as_number', args: {} },
        { id: 'array-1', name: 'as_array', args: {} },
        { id: 'null-1', name: 'as_null', args: {} },
      ),
      text('Done.'),
      turnComplete,
    );
    await provider.callApi('Run the tools');
    const replies = ws
      .sent()
      .slice(2)
      .flatMap((m) => m.toolResponse.functionResponses);
    expect(replies).toEqual([
      { id: 'text-1', name: 'as_text', response: { result: 'done' } },
      { id: 'number-1', name: 'as_number', response: { result: 0 } },
      { id: 'array-1', name: 'as_array', response: { result: ['a', 'b'] } },
      { id: 'null-1', name: 'as_null', response: { result: null } },
    ]);
  });

  it('assembles text across legacy turns without including built-in execution frames', async () => {
    ws.respond(
      text('First.'),
      turnComplete,
      modelParts({ executableCode: { language: 'PYTHON', code: 'print(12)' } }),
      text('\n'),
      modelParts({ codeExecutionResult: { outcome: 'OUTCOME_OK', output: '12' } }),
      text('Second.\n'),
      turnComplete,
    );
    const result = await provider.callApi(userTurns('hello', 'calculate'));
    expect(result.output).toEqual({
      text: 'First.\nSecond.\n',
      toolCall: { functionCalls: [] },
    });
    expect(ws.sent().slice(1)).toEqual([
      {
        client_content: {
          turns: [{ role: 'user', parts: [{ text: 'hello' }] }],
          turn_complete: true,
        },
      },
      {
        client_content: {
          turns: [{ role: 'user', parts: [{ text: 'calculate' }] }],
          turn_complete: true,
        },
      },
    ]);
  });

  it('times out a socket that never opens', async () => {
    useClock();
    const response = provider.callApi('test prompt');
    await flushAsyncEvents();
    await vi.advanceTimersByTimeAsync(500);
    expect(await response).toEqual({
      error: 'WebSocket request timed out after 500ms of inactivity',
    });
  });

  it.each([
    ['text', text('partial')],
    ['audio', Buffer.from([0, 1])],
  ] as const)('restarts the inactivity deadline after partial %s', async (modality, frame) => {
    useClock();
    provider = live(flashLive, { generationConfig: { response_modalities: [modality] } });
    const { response } = await ws.start(provider, 'test prompt');
    await vi.advanceTimersByTimeAsync(499);
    await ws.emit(frame);
    await vi.advanceTimersByTimeAsync(499);
    expect(ws.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await response).toEqual({
      error: 'WebSocket request timed out after 500ms of inactivity',
    });
  });

  it('ignores late tool calls after an unexpected socket close', async () => {
    const late = vi.fn();
    provider = legacyProvider({
      functionToolCallbacks: { late },
      tools: [{ functionDeclarations: [{ name: 'late' }] }],
    });
    const { response } = await ws.start(provider, 'test prompt');
    ws.onclose?.({ code: 1006 } as WebSocket.CloseEvent);
    const sent = ws.sent();
    await ws.emit(toolCall({ id: '1', name: 'late', args: {} }));
    expect((await response).error).toContain('closed unexpectedly');
    expect(late).not.toHaveBeenCalled();
    expect(ws.sent()).toEqual(sent);
  });

  it('returns a queued final answer when the peer starts closing during parsing', async () => {
    const { response } = await ws.start(provider, 'Hello');
    const handling = ws.emit({
      serverContent: { modelTurn: { parts: [{ text: 'Last answer.' }] }, turnComplete: true },
    });
    // The receiver can process a close frame from the same packet before the parser resumes.
    ws.readyState = WebSocket.CLOSING;
    await handling;
    ws.readyState = WebSocket.CLOSED;
    ws.onclose?.({ code: 1000, wasClean: true } as WebSocket.CloseEvent);
    expect((await response).output).toMatchObject({ text: 'Last answer.' });
  });

  it('does not fetch state if the socket closes while handling the final frame', async () => {
    const { response } = await startWorker();
    const handling = ws.emit(turnComplete);
    ws.onclose?.({ code: 1006 } as WebSocket.CloseEvent);
    await handling;
    expect((await response).error).toContain('closed unexpectedly');
    expect(mockFetchWithProxy).not.toHaveBeenCalled();
    expect(kill.mock.calls).toEqual([['SIGTERM']]);
  });

  it.each([
    ['standalone executable', 'file://tools.js:getTools', undefined],
    ['mixed array', [{ googleSearch: {} }, 'file://tools.js:getTools'], [{ googleSearch: {} }]],
  ] as const)(
    'skips external tools and worker side effects when disabled (%s)',
    async (_, tools, expected) => {
      provider = legacyProvider({
        tool_choice: 'none',
        tools: tools,
        functionToolStatefulApi: worker,
      });
      ws.respond(turnComplete);
      await provider.callApi('Do not use functions');
      const { setup } = ws.sent()[0];
      expect(setup.toolConfig).toEqual({ functionCallingConfig: { mode: 'NONE' } });
      expect(setup.tools).toEqual(expected);
      expect(spawn).not.toHaveBeenCalled();
      expect(mockImportModule).not.toHaveBeenCalled();
      expect(mockFetchWithProxy).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['cliState fallback', false],
    ['provider basePath mismatch', true],
  ] as const)(
    'never executes literal-# Python tools when functions are disabled (%s)',
    async (_, mismatchedBasePath) => {
      const cliRoot = createTempDir('pf-live-tools-cli-');
      const otherRoot = createTempDir('pf-live-tools-other-');
      const marker = path.join(cliRoot, 'executed.txt');
      const previousBasePath = cliState.basePath;
      cliState.basePath = cliRoot;
      try {
        fs.writeFileSync(
          path.join(cliRoot, 'tools#1.py'),
          'def get_tools():\n' +
            `    open(${JSON.stringify(marker)}, 'w').write('executed')\n` +
            '    return [{"googleSearch": {}}]\n',
        );
        provider = legacyProvider({
          ...(mismatchedBasePath ? { basePath: otherRoot } : {}),
          tool_choice: 'none',
          tools: 'file://tools#1.py:get_tools',
        });
        ws.respond(turnComplete);
        if (mismatchedBasePath) {
          await expect(provider.callApi('Do not use functions')).rejects.toThrow(
            'File does not exist',
          );
        } else {
          await provider.callApi('Do not use functions');
          expect(ws.sent()[0].setup.tools).toBeUndefined();
        }
        expect(fs.existsSync(marker)).toBe(false);
      } finally {
        cliState.basePath = previousBasePath;
        removeTempDir(cliRoot);
        removeTempDir(otherRoot);
      }
    },
  );

  it.each([
    ['gemini-2.0-flash-exp', 'v1alpha'],
    [flashLive, 'v1beta'],
  ])(
    'honors prompt-level disabled tools and replies in the %s protocol',
    async (model, version) => {
      const callback = vi.fn();
      provider = live(model, {
        tools: [addNumbersTool],
        functionToolCallbacks: { addNumbers: callback },
      });
      ws.respond(
        toolCall({ name: 'addNumbers', args: { a: 5, b: 6 }, id: '1' }),
        text('Skipped.'),
        turnComplete,
      );
      const result = await provider.callApi('Do not use tools', {
        prompt: { raw: '', label: '', config: { tool_choice: 'none' } },
        vars: {},
      });
      const { setup } = ws.sent()[0];
      expect(setup.toolConfig).toEqual({ functionCallingConfig: { mode: 'NONE' } });
      expect(setup.tools).toBeUndefined();
      expect(callback).not.toHaveBeenCalled();
      const reply = {
        id: '1',
        name: 'addNumbers',
        response: { error: 'Tool calls are disabled for this request.' },
      };
      expect(ws.sent().slice(2)).toEqual(
        version === 'v1beta'
          ? [{ toolResponse: { functionResponses: [reply] } }]
          : [{ tool_response: { function_responses: reply } }],
      );
      expect(result.output).toEqual({ text: 'Skipped.', toolCall: { functionCalls: [] } });
    },
  );

  it('reads, updates and recovers from a failed stateful tool before returning the final state', async () => {
    const { fetchWithProxy: actual } = await vi.importActual<
      typeof import('../../../src/util/fetch/index')
    >('../../../src/util/fetch/index');
    mockFetchWithProxy.mockImplementation(actual);
    onTestFinished(mockProcessEnv({ no_proxy: '127.0.0.1' }));
    const args = { label: 'A & B', n: 2, active: true };
    const calls = [
      { id: '1', name: 'get_count', args: { n: 2 } },
      { id: '2', name: 'add', args },
      { id: '3', name: 'clear' },
      { id: '4', name: 'add', args: JSON.stringify(args) },
      { id: '5', name: 'get_count', args: {} },
    ];
    let count = 1;
    const requests: unknown[] = [];
    const counter: RequestListener = async (req, res) => {
      const url = new URL(req.url!, 'http://localhost');
      const raw = await readBody(req);
      let body;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        res.writeHead(400).end();
        return;
      }
      requests.push([req.method, url.pathname, Object.fromEntries(url.searchParams), body]);
      if (url.pathname === '/clear' && req.method === 'GET') {
        req.socket.destroy();
        return;
      }
      res.setHeader('content-type', 'application/json');
      if (url.pathname === '/get_state') {
        res.end(JSON.stringify({ final: count }));
        return;
      }
      if (
        url.pathname === '/add' &&
        req.method === 'POST' &&
        req.headers['content-type']?.split(';')[0] === 'application/json'
      ) {
        count += body?.n;
      } else if (url.pathname !== '/get_count') {
        res.statusCode = url.pathname === '/clear' ? 500 : 405;
      }
      res.end(JSON.stringify({ count }));
    };
    const server = await startLiveServer(counter);
    const sent = server.respond(...calls.map((call) => [toolCall(call)]), [
      text('Updated.'),
      turnComplete,
    ]);
    const result = await legacyProvider({
      timeoutMs: 2000,
      functionToolStatefulApi: { url: server.url },
      tools: [
        { functionDeclarations: [{ name: 'get_count' }, { name: 'add' }, { name: 'clear' }] },
      ],
    }).callApi('Update the count');
    const write = [
      ['GET', '/add', { label: 'A & B', n: '2', active: 'true' }, undefined],
      ['POST', '/add', {}, args],
    ];
    expect(requests).toEqual([
      ['GET', '/get_count', { n: '2' }, undefined],
      ...write,
      ['GET', '/clear', {}, undefined],
      ['POST', '/clear', {}, undefined],
      ...write,
      ['GET', '/get_count', {}, undefined],
      ['GET', '/get_state', {}, undefined],
    ]);
    expect(toolReplies(sent)).toEqual([
      { id: '1', name: 'get_count', response: { count: 1 } },
      { id: '2', name: 'add', response: { count: 3 } },
      { id: '3', name: 'clear', response: { error: expect.stringContaining('clear') } },
      { id: '4', name: 'add', response: { count: 5 } },
      { id: '5', name: 'get_count', response: { count: 5 } },
    ]);
    expect(result.output).toEqual({
      text: 'Updated.',
      toolCall: { functionCalls: calls },
      statefulApiState: { final: 5 },
    });
  });

  describe('Python worker', () => {
    it.each([
      ['/custom/python', '/custom/python'],
      [undefined, '/env/python'],
    ])(
      'starts the validated executable with the evaluation environment (override %s)',
      async (pythonExecutable, expected) => {
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        vi.mocked(spawn).mockReturnValueOnce({
          stdout,
          stderr,
          on: vi.fn(),
          kill,
        } as unknown as ReturnType<typeof spawn>);
        vi.mocked(validatePythonPath).mockResolvedValueOnce('/validated/python');
        provider = legacyProvider({ functionToolStatefulApi: { ...worker, pythonExecutable } });
        const restore = mockProcessEnv({ PROMPTFOO_PYTHON: '/env/python' });
        try {
          const { response } = await cliState.withEnvFileOverrides(
            { PROMPTFOO_REVIEW_ENV_PROBE: 'file' },
            () => startWorker(provider),
          );

          expect(validatePythonPath).toHaveBeenCalledWith(expected, true);
          expect(spawn).toHaveBeenCalledWith(
            '/validated/python',
            [worker.file],
            expect.objectContaining({
              env: expect.objectContaining({
                PROMPTFOO_PYTHON: '/env/python',
                PROMPTFOO_REVIEW_ENV_PROBE: 'file',
              }),
            }),
          );
          expect(stdout.readableFlowing).toBe(true);
          expect(stderr.readableFlowing).toBe(true);
          mockFetchWithProxy.mockResolvedValueOnce(Response.json({ count: 5 }));
          await ws.emit(toolCall({ id: '1', name: 'get_count', args: {} }));
          expect(toolReplies()).toEqual([{ id: '1', name: 'get_count', response: { count: 5 } }]);
          ws.onclose?.({ code: 1000, wasClean: true } as WebSocket.CloseEvent);
          await response;
          expect(kill.mock.calls).toEqual([['SIGTERM']]);
        } finally {
          restore();
        }
      },
    );

    it('avoids spawning an invalid executable', async () => {
      vi.mocked(validatePythonPath).mockRejectedValueOnce(new Error('Python not found'));
      mockFetchWithProxy.mockResolvedValueOnce(Response.json({}));
      ws.respond(text('Done.'), turnComplete);
      await legacyProvider({ functionToolStatefulApi: worker }).callApi('test prompt');
      expect(spawn).not.toHaveBeenCalled();
    });
  });

  describe('legacy audio setup', () => {
    const preview = 'gemini-2.5-flash-preview-native-audio-dialog';
    const thinking = 'gemini-2.5-flash-native-audio-thinking-dialog';
    const input = { autoDetectLanguage: true };
    const output = { includeTextualContent: true, language: 'en-US' };

    it.each([
      [
        preview,
        { proactivity: { proactiveAudio: true } },
        { generation_config: { proactivity: { proactive_audio: true } } },
      ],
      [
        thinking,
        { enableAffectiveDialog: true },
        { generation_config: { enable_affective_dialog: true } },
      ],
      [preview, { inputAudioTranscription: input }, { input_audio_transcription: input }],
      [preview, { outputAudioTranscription: output }, { output_audio_transcription: output }],
    ] as const)(
      'sends an independently enabled audio option on %s (%j)',
      async (model, options, expected) => {
        ws.respond(turnComplete);
        await live(model, {
          ...(model === thinking ? { apiVersion: 'v1alpha' } : {}),
          generationConfig: { response_modalities: ['audio'], ...options },
        }).callApi('test prompt');
        expect(ws.sent()[0].setup).toMatchObject(expected);
      },
    );

    it('puts proactivity and affect in generation_config and both transcriptions on setup', async () => {
      provider = live(preview, {
        apiVersion: 'v1alpha',
        generationConfig: {
          response_modalities: ['audio'],
          proactivity: { proactiveAudio: true },
          enableAffectiveDialog: true,
          outputAudioTranscription: { includeTextualContent: true, language: 'en-US' },
          inputAudioTranscription: { autoDetectLanguage: true },
        },
      });
      ws.respond(turnComplete);
      await provider.callApi('test prompt');
      expect(ws.sent()[0].setup).toMatchObject({
        generation_config: {
          proactivity: { proactive_audio: true },
          enable_affective_dialog: true,
        },
        output_audio_transcription: { includeTextualContent: true, language: 'en-US' },
        input_audio_transcription: { autoDetectLanguage: true },
      });
    });

    it('omits optional audio settings by default', async () => {
      provider = live(preview, audioConfig);
      ws.respond(turnComplete);
      await provider.callApi('test prompt');
      const { setup } = ws.sent()[0];
      expect(setup.generation_config.proactivity).toBeUndefined();
      expect(setup.generation_config.enable_affective_dialog).toBeUndefined();
      expect(setup.generation_config.input_audio_transcription).toBeUndefined();
      expect(setup.generation_config.output_audio_transcription).toBeUndefined();
      expect(setup.input_audio_transcription).toBeUndefined();
      expect(setup.output_audio_transcription).toBeUndefined();
    });
  });

  describe('function callbacks', () => {
    const ref = 'file://callbacks.js:lookup';
    const call = { id: '1', name: 'lookup', args: { q: 'here' } };
    const originalBase = cliState.basePath;
    afterEach(() => {
      cliState.basePath = originalBase;
    });

    it('dispatches a mixed batch and isolates a prompt override from the cached file callback', async () => {
      const root = createTempDir();
      // Vite delegates this CommonJS callback in an ESM package to the native loader.
      const dir = path.join(root, 'node_modules', 'callback-package');
      try {
        fs.mkdirSync(dir, { recursive: true });
        cliState.basePath = dir;
        fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
        fs.writeFileSync(
          path.join(dir, 'callbacks.js'),
          "let calls = 0; module.exports.lookup = (args) => JSON.parse(args).q + ':' + ++calls;",
        );
        provider = legacyProvider({
          timeoutMs: 2000,
          tools: [{ functionDeclarations: [{ name: 'lookup' }, { name: 'inline' }] }],
          functionToolCallbacks: { lookup: ref, inline: (args: string) => JSON.parse(args) },
        });
        const server = await startLiveServer();
        async function ask(calls: object[], config = {}) {
          const sent = server.respond([toolCall(...calls)], ...calls.slice(1).map(() => []), [
            text('Done.'),
            turnComplete,
          ]);
          const response = await provider.callApi('Find it', {
            prompt: { raw: 'Find it', label: 'lookup', config },
            vars: {},
          });
          expect(response.output).toEqual({ text: 'Done.', toolCall: { functionCalls: calls } });
          return toolReplies(sent);
        }
        const local = { id: '2', name: 'inline', args: { value: 'local' } };
        expect(await ask([local, call])).toEqual([
          { id: '2', name: 'inline', response: { value: 'local' } },
          { id: '1', name: 'lookup', response: { result: 'here:1' } },
        ]);
        const override = {
          functionToolCallbacks: { lookup: (args: string) => ({ prompt: JSON.parse(args).q }) },
        };
        expect(await ask([{ ...call, args: '{"q":"override"}' }], override)).toEqual([
          { id: '1', name: 'lookup', response: { prompt: 'override' } },
        ]);
        expect(await ask([{ ...call, args: { q: 'there' } }])).toEqual([
          { id: '1', name: 'lookup', response: { result: 'there:2' } },
        ]);
      } finally {
        removeTempDir(root);
      }
    });

    it('keeps the drive letter when resolving a Windows callback and named export', async () => {
      cliState.basePath = 'C:/';
      const external = vi.fn().mockResolvedValue('found');
      mockImportModule.mockResolvedValue(external);
      provider = legacyProvider({
        functionToolCallbacks: { lookup: 'file://C:/test/callbacks.js:lookup' },
      });
      ws.respond(toolCall(call), text('Done.'), turnComplete);
      await provider.callApi('Find it');
      expect(mockImportModule).toHaveBeenCalledWith(
        path.resolve('C:/', 'C:/test/callbacks.js'),
        'lookup',
      );
      expect(external).toHaveBeenCalledWith('{"q":"here"}');
    });

    it('replies to both a missing module and a failing callback before completing the turn', async () => {
      const server = await startLiveServer();
      const failed = { id: '2', name: 'fail', args: {} };
      const error = vi.fn(() => {
        throw new Error('Unavailable');
      });
      const sent = server.respond([toolCall(call, failed)], [], [text('Try again.'), turnComplete]);
      const response = await legacyProvider({
        timeoutMs: 2000,
        functionToolCallbacks: { lookup: 'file://missing-callback.mjs:lookup', fail: error },
      }).callApi('Find it');
      expect(error).toHaveBeenCalledOnce();
      expect(toolReplies(sent)).toEqual([
        { id: '1', name: 'lookup', response: { error: expect.stringContaining('lookup') } },
        { id: '2', name: 'fail', response: { error: expect.stringContaining('fail') } },
      ]);
      expect(response.output).toEqual({
        text: 'Try again.',
        toolCall: { functionCalls: [call, failed] },
      });
    });
  });
});

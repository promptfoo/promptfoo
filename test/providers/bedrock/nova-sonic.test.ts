import { TextEncoder } from 'util';

import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { fromSSO } from '@aws-sdk/credential-provider-sso';
import { NodeHttp2Handler } from '@smithy/node-http-handler';
import { afterEach, beforeEach, describe, expect, it, Mock, vi } from 'vitest';
import { disableCache, enableCache } from '../../../src/cache';
import { categorizeError, NovaSonicProvider } from '../../../src/providers/bedrock/nova-sonic';
import { createDeferred, mockProcessEnv } from '../../util/utils';

import type { BedrockAmazonNovaSonicGenerationOptions } from '../../../src/providers/bedrock';

const nodeHttp2HandlerFactory = vi.hoisted(() => ({
  handle: vi.fn(),
}));

const createEndTurnEvent = () => ({
  event: {
    contentEnd: {
      stopReason: 'END_TURN',
    },
  },
});

vi.mock('@smithy/node-http-handler', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    NodeHttp2Handler: vi.fn().mockImplementation(function () {
      return { handle: nodeHttp2HandlerFactory.handle };
    }),
  };
});

vi.mock('@aws-sdk/credential-provider-sso', () => ({
  fromSSO: vi.fn(),
}));

vi.mock('@aws-sdk/client-bedrock-runtime', async (importOriginal) => {
  return {
    ...(await importOriginal()),

    BedrockRuntimeClient: vi.fn().mockImplementation(function () {
      return {
        send: vi.fn(),
      };
    }),

    InvokeModelWithBidirectionalStreamCommand: vi.fn().mockImplementation(function (params) {
      return params;
    }),
  };
});

vi.mock('../../../src/logger', () => ({
  __esModule: true,
  default: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('node:timers', async (importOriginal) => {
  return {
    ...(await importOriginal()),

    setTimeout: vi.fn((callback) => {
      if (typeof callback === 'function') {
        callback();
      }
      return 123;
    }),
  };
});

const encodeChunk = (obj: any) => ({
  chunk: { bytes: new TextEncoder().encode(JSON.stringify(obj)) },
});

function createMockStreamResponse(responseObjects: any[], beforeEvent?: (event: any) => void) {
  return {
    body: (async function* () {
      for (const event of responseObjects) {
        beforeEvent?.(event);
        yield encodeChunk(event);
      }
    })(),
  };
}

function captureSonicRequest(
  mockSend: Mock,
  responseObjects: any[] = standardTextResponse,
  beforeEvent?: (event: any) => void,
) {
  const events: any[] = [];
  let completion: Promise<{ error?: unknown }> | undefined;
  mockSend.mockImplementation(async ({ body }) => {
    const receivedAudio = createDeferred<void>();
    // Consume independently of the response stream: tool errors close that stream
    // before callApi's finally block sends sessionEnd.
    completion = (async () => {
      for await (const value of body) {
        const event = JSON.parse(new TextDecoder().decode(value.chunk.bytes)).event;
        events.push(event);
        if (event.audioInput) {
          receivedAudio.resolve();
        }
        if (event.sessionEnd) {
          return;
        }
      }
      throw new Error('Sonic request ended before sessionEnd');
    })().then(
      () => ({}),
      (error: unknown) => ({ error }),
    );
    await receivedAudio.promise;
    return createMockStreamResponse(responseObjects, beforeEvent);
  });
  return {
    events,
    async waitForCompletion() {
      if (!completion) {
        throw new Error('Sonic request was not sent');
      }
      const outcome = await completion;
      if ('error' in outcome) {
        throw outcome.error;
      }
    },
  };
}

const standardTextResponse = [
  {
    event: {
      textOutput: {
        role: 'ASSISTANT',
        content: 'This is a test response',
      },
    },
  },
  createEndTurnEvent(),
];

const inferenceCases: {
  name: string;
  config: BedrockAmazonNovaSonicGenerationOptions;
  expected: { maxTokens: number; temperature: number; topP: number };
}[] = [
  {
    name: 'documented configuration',
    config: { inferenceConfiguration: { maxTokens: 2048, temperature: 0.4, topP: 0.8 } },
    expected: { maxTokens: 2048, temperature: 0.4, topP: 0.8 },
  },
  {
    name: 'short alias',
    config: { inferenceConfig: { maxTokens: 2048, temperature: 0.4, topP: 0.8 } },
    expected: { maxTokens: 2048, temperature: 0.4, topP: 0.8 },
  },
  {
    name: 'legacy snake case',
    config: { interfaceConfig: { max_new_tokens: 2048, temperature: 0.4, top_p: 0.8 } },
    expected: { maxTokens: 2048, temperature: 0.4, topP: 0.8 },
  },
  {
    name: 'legacy camel case',
    config: { interfaceConfig: { maxTokens: 2048, temperature: 0.4, topP: 0.8 } },
    expected: { maxTokens: 2048, temperature: 0.4, topP: 0.8 },
  },
  {
    name: 'documented spelling precedence without merging lower aliases',
    config: {
      inferenceConfiguration: { temperature: 0 },
      inferenceConfig: { maxTokens: 2048, temperature: 0.2, topP: 0.5 },
      interfaceConfig: { maxTokens: 4096, temperature: 0.3, topP: 0.6 },
    },
    expected: { maxTokens: 1024, temperature: 0, topP: 0.9 },
  },
  {
    name: 'short alias precedence without merging the legacy alias',
    config: {
      inferenceConfig: { temperature: 0 },
      interfaceConfig: { maxTokens: 4096, temperature: 0.3, topP: 0.6 },
    },
    expected: { maxTokens: 1024, temperature: 0, topP: 0.9 },
  },
  {
    name: 'partial legacy configuration',
    config: { interfaceConfig: { top_p: 0 } },
    expected: { maxTokens: 1024, temperature: 0.7, topP: 0 },
  },
  {
    name: 'defaults',
    config: {},
    expected: { maxTokens: 1024, temperature: 0.7, topP: 0.9 },
  },
  {
    name: 'explicit zero values',
    config: { inferenceConfiguration: { maxTokens: 0, temperature: 0, topP: 0 } },
    expected: { maxTokens: 0, temperature: 0, topP: 0 },
  },
  {
    name: 'empty documented configuration precedence',
    config: {
      inferenceConfiguration: {},
      inferenceConfig: { maxTokens: 2048, temperature: 0.2, topP: 0.5 },
      interfaceConfig: { max_new_tokens: 4096, temperature: 0.3, top_p: 0.6 },
    },
    expected: { maxTokens: 1024, temperature: 0.7, topP: 0.9 },
  },
  {
    name: 'legacy camel-case precedence and omission of unsupported fields',
    config: {
      interfaceConfig: {
        maxTokens: 2048,
        max_new_tokens: 4096,
        temperature: 0.4,
        topP: 0,
        top_p: 0.8,
        top_k: 20,
        stopSequences: ['STOP'],
      },
    },
    expected: { maxTokens: 2048, temperature: 0.4, topP: 0 },
  },
];

const _audioResponse = [
  {
    event: {
      textOutput: {
        role: 'ASSISTANT',
        content: 'This is an audio response',
      },
    },
  },
  {
    event: {
      audioOutput: {
        content: 'base64encodedaudiodata',
      },
    },
  },
  createEndTurnEvent(),
];

describe('NovaSonic Provider', () => {
  let mockSend: Mock;
  let bedrockClient: any;
  let provider: NovaSonicProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    nodeHttp2HandlerFactory.handle.mockReset();
    disableCache();

    mockSend = vi.fn().mockResolvedValue(createMockStreamResponse(standardTextResponse));
    bedrockClient = { send: mockSend };

    vi.mocked(BedrockRuntimeClient).mockImplementation(function () {
      return bedrockClient;
    });

    vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockImplementation(async function (
      this: any,
      _prompt,
    ) {
      const sessionId = 'mocked-session-id';

      const session = this.createSession(sessionId);

      session.responseHandlers.set('textOutput', (_data: any) => {});

      session.responseHandlers.set('contentEnd', () => {});

      return {
        output: 'This is a test response\n',
        tokenUsage: { total: 0, prompt: 0, completion: 0 },
        cached: false,
        metadata: {
          functionCallOccurred: false,
        },
      };
    });

    vi.spyOn(NovaSonicProvider.prototype, 'endSession').mockImplementation(function (this: any) {
      return Promise.resolve();
    });

    provider = new NovaSonicProvider('amazon.nova-sonic-v1:0');
    (provider as any).bedrockClient = bedrockClient;
  });

  afterEach(() => {
    enableCache();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('Initialization', () => {
    it('should initialize with correct model and config', () => {
      const config = {
        inference: {
          maxTokens: 2048,
          topP: 0.8,
          temperature: 0.5,
        },
        audio: {
          output: {
            voiceId: 'alloy',
          },
        },
      };

      vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();

      const configuredProvider = new NovaSonicProvider('amazon.nova-sonic-v1:0', { config });

      expect({
        modelName: configuredProvider.modelName,
        config: configuredProvider.config,
      }).toEqual({
        modelName: 'amazon.nova-sonic-v1:0',
        config,
      });
    });

    it('should initialize with default model name if not provided', () => {
      vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();

      const defaultProvider = new NovaSonicProvider();
      expect(defaultProvider.modelName).toBe('amazon.nova-2-5-sonic');
    });

    it('should create the Bedrock client with the correct configuration', async () => {
      vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();

      const testProvider = new NovaSonicProvider('amazon.nova-sonic-v1:0', {
        config: { region: 'us-west-2' },
      });

      // Trigger lazy loading of the client by calling getBedrockClient
      await (testProvider as any).getBedrockClient();

      expect(BedrockRuntimeClient).toHaveBeenCalledWith(
        expect.objectContaining({
          region: 'us-west-2',
          requestHandler: expect.any(Object),
        }),
      );

      expect(NodeHttp2Handler).toHaveBeenCalledWith({
        requestTimeout: 300000,
        sessionTimeout: 300000,
        disableConcurrentStreams: false,
        maxConcurrentStreams: 20,
      });
    });

    it('should force SigV4 while preserving IAM credentials, profiles, endpoints, and the default chain', async () => {
      vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();
      const restoreEnv = mockProcessEnv({
        AWS_BEARER_TOKEN_BEDROCK: 'unsupported-bedrock-api-key',
      });
      const profileCredentials = vi.fn();
      vi.mocked(fromSSO).mockReturnValue(profileCredentials);

      try {
        const explicitCredentialsProvider = new NovaSonicProvider('amazon.nova-sonic-v1:0', {
          config: {
            accessKeyId: 'test-access-key',
            secretAccessKey: 'test-secret-key',
            sessionToken: 'test-session-token',
            endpoint: 'https://bedrock.example.com',
          },
        });
        await (explicitCredentialsProvider as any).getBedrockClient();

        const explicitClientConfig = vi.mocked(BedrockRuntimeClient).mock.calls.at(-1)?.[0];
        expect(explicitClientConfig).toMatchObject({
          authSchemePreference: ['sigv4'],
          credentials: {
            accessKeyId: 'test-access-key',
            secretAccessKey: 'test-secret-key',
            sessionToken: 'test-session-token',
          },
          endpoint: 'https://bedrock.example.com',
        });

        const profileProvider = new NovaSonicProvider('amazon.nova-sonic-v1:0', {
          config: { profile: 'test-profile' },
        });
        await (profileProvider as any).getBedrockClient();

        expect(fromSSO).toHaveBeenCalledWith({ profile: 'test-profile' });
        expect(vi.mocked(BedrockRuntimeClient).mock.calls.at(-1)?.[0]).toMatchObject({
          authSchemePreference: ['sigv4'],
          credentials: profileCredentials,
        });

        const defaultChainProvider = new NovaSonicProvider('amazon.nova-sonic-v1:0');
        await (defaultChainProvider as any).getBedrockClient();

        const defaultClientConfig = vi.mocked(BedrockRuntimeClient).mock.calls.at(-1)?.[0];
        expect(defaultClientConfig).toBeDefined();
        expect(defaultClientConfig).toMatchObject({ authSchemePreference: ['sigv4'] });
        expect(defaultClientConfig).not.toHaveProperty('credentials');
        if (!defaultClientConfig) {
          throw new Error('Expected the Nova Sonic provider to construct a Bedrock client');
        }

        const { BedrockRuntimeClient: ActualBedrockRuntimeClient } = await vi.importActual<
          typeof import('@aws-sdk/client-bedrock-runtime')
        >('@aws-sdk/client-bedrock-runtime');
        const actualClient = new ActualBedrockRuntimeClient(defaultClientConfig);
        expect(await actualClient.config.authSchemePreference()).toEqual(['sigv4']);
        expect(actualClient.config.credentials).toEqual(expect.any(Function));
        actualClient.destroy();
      } finally {
        restoreEnv();
      }
    });

    it('should ignore an inherited Bedrock API key and use the SigV4 default credential chain', async () => {
      vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();
      const apiKeyProvider = new NovaSonicProvider('amazon.nova-sonic-v1:0', {
        config: { apiKey: 'inherited-unused-api-key' },
      });

      const result = await apiKeyProvider.callApi('Test prompt');

      const clientConfig = vi.mocked(BedrockRuntimeClient).mock.calls.at(-1)?.[0];
      expect(clientConfig).toMatchObject({ authSchemePreference: ['sigv4'] });
      expect(clientConfig).not.toHaveProperty('credentials');
      expect(clientConfig).not.toHaveProperty('token');
      expect(mockSend).toHaveBeenCalled();
      expect(result.output).toContain('This is a test response');
    });

    it.each([
      {
        name: 'explicit credentials',
        config: {
          accessKeyId: 'test-access-key',
          secretAccessKey: 'test-secret-key',
          apiKey: 'unused-api-key',
        },
        expectedCredentials: {
          accessKeyId: 'test-access-key',
          secretAccessKey: 'test-secret-key',
        },
      },
      {
        name: 'an AWS profile',
        config: { profile: 'test-profile', apiKey: 'unused-api-key' },
        expectedCredentials: expect.any(Function),
      },
    ])(
      'should preserve $name when an API key is also configured',
      async ({ config, expectedCredentials }) => {
        vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();
        const profileCredentials = vi.fn();
        vi.mocked(fromSSO).mockReturnValue(profileCredentials);
        const mixedCredentialsProvider = new NovaSonicProvider('amazon.nova-sonic-v1:0', {
          config,
        });

        await mixedCredentialsProvider.callApi('Test prompt');

        expect(vi.mocked(BedrockRuntimeClient).mock.calls.at(-1)?.[0]).toMatchObject({
          authSchemePreference: ['sigv4'],
          credentials: config.profile === undefined ? expectedCredentials : profileCredentials,
        });
        expect(mockSend).toHaveBeenCalled();
      },
    );

    it.each(['amazon.nova-2-sonic-v1:0', 'amazon.nova-2-5-sonic'])(
      'should reject %s outside its published in-region endpoints',
      async (model) => {
        vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();
        const testProvider = new NovaSonicProvider(model, {
          config: { region: 'eu-west-1' },
        });

        await expect((testProvider as any).getBedrockClient()).rejects.toThrow(
          'Supported Regions: us-east-1, us-west-2, eu-north-1, ap-northeast-1',
        );
        expect(BedrockRuntimeClient).not.toHaveBeenCalled();
      },
    );

    it('rejects an invalid region before creating or cleaning up a session', async () => {
      vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();
      const testProvider = new NovaSonicProvider('amazon.nova-2-sonic-v1:0', {
        config: { region: 'eu-west-1' },
      });
      const createSession = vi.spyOn(testProvider as any, 'createSession');
      const endSession = vi.spyOn(testProvider as any, 'endSession');
      vi.useFakeTimers();
      try {
        await expect(testProvider.callApi('Test prompt')).rejects.toThrow('Supported Regions:');
        expect(createSession).not.toHaveBeenCalled();
        expect(endSession).not.toHaveBeenCalled();
        expect(BedrockRuntimeClient).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['amazon.nova-2-sonic-v1:0', 'amazon.nova-2-5-sonic'])(
      'should allow %s custom endpoints outside published regions and retain the signing region',
      async (model) => {
        vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();
        const testProvider = new NovaSonicProvider(model, {
          config: {
            region: 'eu-west-1',
            endpoint: 'https://bedrock.internal.example',
          },
        });

        await (testProvider as any).getBedrockClient();

        expect(BedrockRuntimeClient).toHaveBeenCalledWith(
          expect.objectContaining({
            region: 'eu-west-1',
            endpoint: 'https://bedrock.internal.example',
            authSchemePreference: ['sigv4'],
          }),
        );
      },
    );
  });

  describe('API Interactions', () => {
    it('should reach the stream client when constructed without options', async () => {
      vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();
      vi.spyOn(NovaSonicProvider.prototype, 'endSession').mockRestore();
      vi.useFakeTimers();
      const capture = captureSonicRequest(mockSend);
      const defaultProvider = new NovaSonicProvider();

      const request = defaultProvider.callApi('AA==');
      await vi.runAllTimersAsync();
      const result = await request;
      await capture.waitForCompletion();

      expect(BedrockRuntimeClient).toHaveBeenCalled();
      expect(mockSend.mock.calls[0][0]).toEqual(
        expect.objectContaining({ modelId: 'amazon.nova-2-5-sonic' }),
      );
      expect(result).toMatchObject({ output: 'This is a test response\n' });
      expect(capture.events[0]).toEqual({
        sessionStart: {
          inferenceConfiguration: { maxTokens: 1024, temperature: 0.7, topP: 0.9 },
        },
      });
      expect(capture.events.at(-1)).toEqual({ sessionEnd: {} });
      expect((defaultProvider as any).sessions.size).toBe(0);
    });

    it('returns final transcripts after audio END_TURN and retains padded audio chunks', async () => {
      vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();
      vi.spyOn(NovaSonicProvider.prototype, 'endSession').mockRestore();
      vi.useFakeTimers();
      const event = (value: unknown) => ({ event: value });
      const textStart = (contentId: string, generationStage: string) =>
        event({
          contentStart: {
            contentId,
            role: 'ASSISTANT',
            type: 'TEXT',
            additionalModelFields: JSON.stringify({ generationStage }),
          },
        });
      const capture = captureSonicRequest(
        mockSend,
        [
          event({ completionStart: { completionId: 'completion' } }),
          textStart('preview', 'SPECULATIVE'),
          event({
            textOutput: { contentId: 'preview', role: 'ASSISTANT', content: 'Unspoken preview' },
          }),
          event({ contentEnd: { contentId: 'preview', stopReason: 'PARTIAL_TURN' } }),
          textStart('interruption', 'FINAL'),
          event({
            textOutput: {
              contentId: 'interruption',
              role: 'ASSISTANT',
              content: '{ "interrupted": true }',
            },
          }),
          event({ contentEnd: { contentId: 'interruption', stopReason: 'INTERRUPTED' } }),
          event({ audioOutput: { content: Buffer.from([1, 2]).toString('base64') } }),
          event({ audioOutput: { content: Buffer.from([3, 4, 5, 6]).toString('base64') } }),
          event({ contentEnd: { contentId: 'audio', type: 'AUDIO', stopReason: 'END_TURN' } }),
          textStart('spoken', 'FINAL'),
          event({ textOutput: { contentId: 'spoken', role: 'ASSISTANT', content: 'Actual ' } }),
          event({ textOutput: { contentId: 'spoken', role: 'ASSISTANT', content: 'speech' } }),
          event({ contentEnd: { contentId: 'spoken', stopReason: 'END_TURN' } }),
          event({ completionEnd: { stopReason: 'END_TURN' } }),
        ],
        (response) => {
          if (response.event.contentStart?.contentId === 'spoken') {
            // AWS flushes final text only once the input prompt is closed.
            expect(sentEvent).toHaveBeenCalledWith(expect.any(String), {
              event: { promptEnd: { promptName: expect.any(String) } },
            });
            expect(sentEvent).not.toHaveBeenCalledWith(expect.any(String), {
              event: { sessionEnd: {} },
            });
          }
        },
      );
      const provider = new NovaSonicProvider('amazon.nova-2-5-sonic', {
        config: {
          region: 'us-east-1',
          audioOutputConfiguration: {
            audioType: 'SPEECH',
            encoding: 'base64',
            mediaType: 'audio/lpcm',
            sampleRateHertz: 48_000,
            sampleSizeBits: 24,
            channelCount: 2,
          },
        },
      });
      const sentEvent = vi.spyOn(provider as any, 'sendEvent');
      const pending = provider.callApi('AA==');
      await vi.runAllTimersAsync();
      const result = await pending;
      await capture.waitForCompletion();
      expect(result.error).toBeUndefined();
      expect(capture.events.filter((event) => event.promptEnd)).toHaveLength(1);
      expect(result.output).toBe('Actual speech\n');
      expect(result.audio?.transcript).toBe('Actual speech\n');
      const wav = Buffer.from(result.audio!.data!, 'base64');
      expect(wav.readUInt16LE(22)).toBe(2);
      expect(wav.readUInt32LE(24)).toBe(48_000);
      expect(wav.readUInt32LE(28)).toBe(288_000);
      expect(wav.readUInt16LE(32)).toBe(6);
      expect(wav.readUInt16LE(34)).toBe(24);
      expect(wav.subarray(44)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
      expect((provider as any).sessions.size).toBe(0);
    });

    it('should reject turn detection for Nova Sonic v1 before opening a stream', async () => {
      vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();
      const configuredProvider = new NovaSonicProvider('amazon.nova-sonic-v1:0', {
        config: {
          turnDetectionConfiguration: { endpointingSensitivity: 'MEDIUM' },
        },
      });

      await expect(configuredProvider.callApi('Test prompt')).rejects.toThrow(
        'turnDetectionConfiguration is only supported by amazon.nova-2-sonic-v1:0',
      );
      expect(BedrockRuntimeClient).not.toHaveBeenCalled();
      expect(mockSend).not.toHaveBeenCalled();
    });

    it.each(['amazon.nova-2-sonic-v1:0', 'amazon.nova-2-5-sonic'])(
      'retains the latest cumulative usage without summing duplicate events for %s',
      async (model) => {
        vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();
        vi.spyOn(NovaSonicProvider.prototype, 'endSession').mockRestore();
        vi.useFakeTimers();
        const latest = {
          totalInputTokens: 20,
          totalOutputTokens: 10,
          totalTokens: 30,
          details: {
            delta: {
              input: { speechTokens: 5, textTokens: 5 },
              output: { speechTokens: 6, textTokens: 2 },
            },
            total: {
              input: { speechTokens: 15, textTokens: 5 },
              output: { speechTokens: 8, textTokens: 2 },
            },
          },
        };
        const capture = captureSonicRequest(mockSend, [
          {
            event: { usageEvent: { totalInputTokens: 10, totalOutputTokens: 2, totalTokens: 12 } },
          },
          { event: { usageEvent: latest } },
          { event: { usageEvent: latest } },
          {
            event: {
              usageEvent: { totalInputTokens: -1, totalOutputTokens: 'invalid', totalTokens: null },
            },
          },
          ...standardTextResponse,
        ]);
        const configuredProvider = new NovaSonicProvider(model, {
          config: { region: 'us-east-1' },
        });
        const pending = configuredProvider.callApi('AA==');
        await vi.runAllTimersAsync();
        const result = await pending;
        await capture.waitForCompletion();

        expect(result.error).toBeUndefined();
        expect(result.tokenUsage).toEqual({
          prompt: 20,
          completion: 10,
          total: 30,
          numRequests: 1,
        });
        expect(result.cost).toBeUndefined();
        expect(capture.events.filter((event) => event.sessionEnd)).toHaveLength(1);
      },
    );

    it.each([true, false])(
      'preserves reported usage on a failed stream (usage reported: %s)',
      async (reported) => {
        vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();
        vi.spyOn(NovaSonicProvider.prototype, 'endSession').mockRestore();
        vi.useFakeTimers();
        const capture = captureSonicRequest(
          mockSend,
          [
            ...(reported
              ? [
                  {
                    event: {
                      usageEvent: { totalInputTokens: 20, totalOutputTokens: 10, totalTokens: 30 },
                    },
                  },
                ]
              : []),
            { event: { fixtureFailure: {} } },
          ],
          (event) => {
            if (event.event.fixtureFailure) {
              throw new Error('fixture stream failed');
            }
          },
        );
        const pending = provider.callApi('AA==');
        await vi.runAllTimersAsync();
        const result = await pending;
        await capture.waitForCompletion();

        expect(result.error).toBe('fixture stream failed');
        expect(result.output).toBeUndefined();
        expect(result.tokenUsage).toEqual(
          reported ? { prompt: 20, completion: 10, total: 30, numRequests: 1 } : { numRequests: 1 },
        );
        expect(result.cost).toBeUndefined();
        expect((provider as any).sessions.size).toBe(0);
      },
    );

    it('keeps cumulative usage isolated between concurrent calls and preserves reported zero counts', async () => {
      vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();
      vi.useFakeTimers();
      mockSend
        .mockImplementationOnce(() =>
          createMockStreamResponse([
            {
              event: {
                usageEvent: { totalInputTokens: 20, totalOutputTokens: 10, totalTokens: 30 },
              },
            },
            ...standardTextResponse,
          ]),
        )
        .mockImplementationOnce(() =>
          createMockStreamResponse([
            {
              event: { usageEvent: { totalInputTokens: 0, totalOutputTokens: 0, totalTokens: 0 } },
            },
            ...standardTextResponse,
          ]),
        );
      const pending = Promise.all([provider.callApi('AA=='), provider.callApi('AQ==')]);
      const [first, second] = await vi.waitFor(() => pending);

      expect(first.tokenUsage).toEqual({ prompt: 20, completion: 10, total: 30, numRequests: 1 });
      expect(second.tokenUsage).toEqual({ prompt: 0, completion: 0, total: 0, numRequests: 1 });
      expect((provider as any).sessions.size).toBe(0);
    });

    it('counts the request when a successful stream does not report token usage', async () => {
      vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();

      const result = await provider.callApi('Test prompt');

      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(result.tokenUsage).toEqual({ numRequests: 1 });
    });

    it('should successfully call API and handle text response', async () => {
      const result = await provider.callApi('Test prompt');

      expect(result).toEqual({
        output: 'This is a test response\n',
        tokenUsage: { total: 0, prompt: 0, completion: 0 },
        cached: false,
        metadata: {
          functionCallOccurred: false,
        },
      });
    });

    it('should handle JSON array format prompts', async () => {
      const conversationHistory = JSON.stringify([
        {
          role: 'system',
          content: [{ type: 'text', text: 'You are a helpful assistant.' }],
        },
        {
          role: 'user',
          content: [{ type: 'text', text: 'Hello, who are you?' }],
        },
      ]);

      await provider.callApi(conversationHistory);

      expect(provider.callApi).toHaveBeenCalledWith(conversationHistory);
    });

    it('should handle session management correctly', async () => {
      const createSessionSpy = vi.spyOn(provider as any, 'createSession');
      const testPrompt = 'Test prompt';

      await provider.callApi(testPrompt);

      expect(createSessionSpy).toHaveBeenCalledWith('mocked-session-id');
    });

    describe.each(['amazon.nova-sonic-v1:0', 'amazon.nova-2-sonic-v1:0', 'amazon.nova-2-5-sonic'])(
      '%s serialized requests',
      (model) => {
        it.each(inferenceCases)(
          'encodes $name in the session request',
          async ({ config, expected }) => {
            vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();
            vi.spyOn(NovaSonicProvider.prototype, 'endSession').mockRestore();
            vi.useFakeTimers();
            const capture = captureSonicRequest(mockSend);
            const turnDetectionConfiguration =
              model === 'amazon.nova-sonic-v1:0'
                ? undefined
                : { endpointingSensitivity: 'MEDIUM' as const };
            const configuredProvider = new NovaSonicProvider(model, {
              config: { ...config, region: 'us-east-1', turnDetectionConfiguration },
            });

            const request = configuredProvider.callApi('AA==');
            await vi.runAllTimersAsync();
            const result = await request;
            await capture.waitForCompletion();

            expect(mockSend).toHaveBeenCalledTimes(1);
            expect(mockSend.mock.calls[0][0]).toEqual(expect.objectContaining({ modelId: model }));
            const { events } = capture;
            expect(events.map((event) => Object.keys(event))).toEqual(
              [
                'sessionStart',
                'promptStart',
                'contentStart',
                'textInput',
                'contentEnd',
                'contentStart',
                'audioInput',
                'contentEnd',
                'promptEnd',
                'sessionEnd',
              ].map((name) => [name]),
            );
            expect(events[0]).toEqual({
              sessionStart: {
                inferenceConfiguration: expected,
                ...(turnDetectionConfiguration && { turnDetectionConfiguration }),
              },
            });
            const promptName = events[1].promptStart.promptName;
            expect(events[1]).toEqual({
              promptStart: {
                promptName: expect.any(String),
                textOutputConfiguration: { mediaType: 'text/plain' },
                audioOutputConfiguration: {
                  audioType: 'SPEECH',
                  encoding: 'base64',
                  mediaType: 'audio/lpcm',
                  sampleRateHertz: 16000,
                  sampleSizeBits: 16,
                  channelCount: 1,
                  voiceId: 'tiffany',
                },
              },
            });
            const contentName = events[5].contentStart.contentName;
            expect(events[5]).toEqual({
              contentStart: {
                promptName,
                contentName: expect.any(String),
                type: 'AUDIO',
                interactive: true,
                role: 'USER',
                audioInputConfiguration: {
                  audioType: 'SPEECH',
                  encoding: 'base64',
                  mediaType: 'audio/lpcm',
                  sampleRateHertz: 8000,
                  sampleSizeBits: 16,
                  channelCount: 1,
                },
              },
            });
            expect(events[6]).toEqual({ audioInput: { promptName, contentName, content: 'AA==' } });
            expect(events[7]).toEqual({ contentEnd: { promptName, contentName } });
            expect(events[8]).toEqual({ promptEnd: { promptName } });
            expect(events[9]).toEqual({ sessionEnd: {} });
            expect(result).toMatchObject({
              output: 'This is a test response\n',
              tokenUsage: { numRequests: 1 },
              cached: false,
              metadata: { functionCallOccurred: false },
            });
            expect(result.error).toBeUndefined();
            expect((configuredProvider as any).sessions.size).toBe(0);
          },
        );
      },
    );

    it('should forward the published Nova 2 Sonic prompt configuration', async () => {
      vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();
      vi.spyOn(NovaSonicProvider.prototype, 'endSession').mockRestore();
      vi.useFakeTimers();
      const capture = captureSonicRequest(mockSend);
      const configuredProvider = new NovaSonicProvider('amazon.nova-2-sonic-v1:0', {
        config: {
          region: 'us-east-1',
          interfaceConfig: {
            maxTokens: 2048,
            topP: 0.8,
            temperature: 0.5,
          },
          turnDetectionConfiguration: { endpointingSensitivity: 'MEDIUM' },
          textOutputConfiguration: { mediaType: 'text/plain' },
          audioOutputConfiguration: {
            audioType: 'SPEECH',
            encoding: 'base64',
            mediaType: 'audio/lpcm',
            sampleRateHertz: 24000,
            sampleSizeBits: 16,
            channelCount: 1,
            voiceId: 'matthew',
          },
          toolConfig: {
            tools: [
              {
                toolSpec: {
                  name: 'get_weather',
                  description: 'Get weather information',
                  inputSchema: {
                    json: {
                      type: 'object',
                      properties: {},
                      required: [],
                    },
                  },
                },
              },
              {
                toolSpec: {
                  name: 'get_time',
                  description: 'Get the time',
                  inputSchema: { json: '{"type":"object"}' },
                },
              },
            ],
          },
          toolUseOutputConfiguration: { mediaType: 'application/json' },
        },
      });
      const request = configuredProvider.callApi('AA==');
      await vi.runAllTimersAsync();
      const result = await request;
      await capture.waitForCompletion();

      expect(mockSend.mock.calls[0][0]).toEqual(
        expect.objectContaining({ modelId: 'amazon.nova-2-sonic-v1:0' }),
      );
      const promptStart = capture.events[1].promptStart;
      expect(promptStart).toMatchObject({
        textOutputConfiguration: { mediaType: 'text/plain' },
        audioOutputConfiguration: {
          audioType: 'SPEECH',
          encoding: 'base64',
          mediaType: 'audio/lpcm',
          sampleRateHertz: 24000,
          sampleSizeBits: 16,
          channelCount: 1,
          voiceId: 'matthew',
        },
        toolConfiguration: {
          tools: [
            {
              toolSpec: {
                name: 'get_weather',
                inputSchema: { json: '{"type":"object","properties":{},"required":[]}' },
              },
            },
            {
              toolSpec: {
                name: 'get_time',
                inputSchema: { json: '{"type":"object"}' },
              },
            },
          ],
        },
        toolUseOutputConfiguration: { mediaType: 'application/json' },
      });
      expect(capture.events[0]).toEqual({
        sessionStart: {
          inferenceConfiguration: {
            maxTokens: 2048,
            topP: 0.8,
            temperature: 0.5,
          },
          turnDetectionConfiguration: { endpointingSensitivity: 'MEDIUM' },
        },
      });
      expect(capture.events.at(-1)).toEqual({ sessionEnd: {} });
      expect(result.error).toBeUndefined();
      expect((configuredProvider as any).sessions.size).toBe(0);
    });
  });

  describe('Response Handling', () => {
    it('should handle audio content in responses', async () => {
      vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();

      vi.spyOn(provider, 'callApi').mockResolvedValue({
        output: 'This is an audio response\n',
        tokenUsage: { total: 0, prompt: 0, completion: 0 },
        cached: false,
        metadata: {
          audio: {
            data: 'base64encodedaudiodata',
            format: 'lpcm',
            transcript: 'This is an audio response\n',
          },
          functionCallOccurred: false,
          userTranscript: '',
        },
      });

      const result = await provider.callApi('Generate audio');

      expect(result).toEqual({
        output: 'This is an audio response\n',
        tokenUsage: { total: 0, prompt: 0, completion: 0 },
        cached: false,
        metadata: {
          audio: {
            data: 'base64encodedaudiodata',
            format: 'lpcm',
            transcript: 'This is an audio response\n',
          },
          functionCallOccurred: false,
          userTranscript: '',
        },
      });
    });

    it.each([
      { model: 'amazon.nova-sonic-v1:0', content: '{"location":"New York"}' },
      { model: 'amazon.nova-2-sonic-v1:0', content: '{"location":"New York"}' },
      { model: 'amazon.nova-2-sonic-v1:0', content: 'malformed JSON arguments' },
    ])(
      'reports unsupported tool execution for $model and retains $content',
      async ({ model, content }) => {
        vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();
        vi.spyOn(NovaSonicProvider.prototype, 'endSession').mockRestore();
        vi.useFakeTimers();
        try {
          const toolProvider = new NovaSonicProvider(model, {
            config: {
              region: 'us-east-1',
              toolConfig: {
                tools: [
                  {
                    toolSpec: {
                      name: 'get_weather',
                      description: 'Get weather information',
                      inputSchema: {
                        json: {
                          type: 'object',
                          properties: { location: { type: 'string' } },
                          required: ['location'],
                        },
                      },
                    },
                  },
                ],
              },
              toolUseOutputConfiguration: { mediaType: 'application/json' },
            },
          });
          const toolCall = { toolName: 'get_weather', toolUseId: 'tool-123', content };
          const capture = captureSonicRequest(mockSend, [
            { event: { textOutput: { role: 'ASSISTANT', content: 'I will check the weather' } } },
            { event: { toolUse: toolCall } },
            { event: { textOutput: { role: 'ASSISTANT', content: 'Unverified forecast' } } },
            { event: { contentEnd: { stopReason: 'END_TURN' } } },
          ]);

          const responsePromise = toolProvider.callApi('c3BlZWNo');
          await vi.runAllTimersAsync();
          const result = await responsePromise;
          await capture.waitForCompletion();

          expect(mockSend).toHaveBeenCalledTimes(1);
          expect(mockSend.mock.calls[0][0]).toEqual(expect.objectContaining({ modelId: model }));
          expect(result.error).toBe('Tool execution is not supported by the Nova Sonic provider.');
          expect(result.metadata).toMatchObject({
            functionCallOccurred: true,
            toolCalls: [toolCall],
          });
          expect(result.output).toBe('I will check the weather\n');
          expect(result.output).not.toContain('Unverified forecast');
          const { events } = capture;
          expect(
            events.some(
              (event) =>
                event.toolResult ||
                event.contentStart?.type === 'TOOL' ||
                event.contentStart?.role === 'TOOL',
            ),
          ).toBe(false);
          expect(events.slice(-2)).toEqual([
            { promptEnd: { promptName: events[1].promptStart.promptName } },
            { sessionEnd: {} },
          ]);
          expect((toolProvider as any).sessions.size).toBe(0);
        } finally {
          vi.useRealTimers();
        }
      },
    );
  });

  describe('Error Handling', () => {
    it('should handle errors in API calls', async () => {
      vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();

      vi.spyOn(provider, 'callApi').mockRejectedValue(new Error('Bedrock API error'));

      await expect(provider.callApi('Test prompt')).rejects.toThrow('Bedrock API error');
    });

    it('should handle network errors properly', async () => {
      vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();

      vi.spyOn(provider, 'callApi').mockResolvedValue({
        error: 'Network error',
        metadata: {},
      });

      const result = await provider.callApi('Test with network error');

      expect(result.error).toBe('Network error');
      expect(result.metadata).toEqual({});
    });
  });

  describe('Custom Timeout Configuration', () => {
    it('should use custom sessionTimeout and requestTimeout values', async () => {
      vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();

      const customProvider = new NovaSonicProvider('amazon.nova-sonic-v1:0', {
        config: {
          region: 'us-east-1',
          sessionTimeout: 600000,
          requestTimeout: 180000,
        },
      });

      await (customProvider as any).getBedrockClient();

      expect(NodeHttp2Handler).toHaveBeenCalledWith({
        requestTimeout: 180000,
        sessionTimeout: 600000,
        disableConcurrentStreams: false,
        maxConcurrentStreams: 20,
      });
    });

    it('should use default timeouts when not specified', async () => {
      vi.spyOn(NovaSonicProvider.prototype, 'callApi').mockRestore();

      const defaultProvider = new NovaSonicProvider('amazon.nova-sonic-v1:0', {
        config: { region: 'us-east-1' },
      });

      await (defaultProvider as any).getBedrockClient();

      expect(NodeHttp2Handler).toHaveBeenCalledWith({
        requestTimeout: 300000,
        sessionTimeout: 300000,
        disableConcurrentStreams: false,
        maxConcurrentStreams: 20,
      });
    });
  });
});

describe('categorizeError', () => {
  it('should categorize connection errors (ECONNREFUSED)', () => {
    const error = new Error('connect ECONNREFUSED 127.0.0.1:443');
    const result = categorizeError(error);

    expect(result.type).toBe('connection');
    expect(result.message).toBe(
      'Failed to connect to AWS Bedrock. Check your network and AWS configuration.',
    );
    expect(result.originalError).toBe(error);
  });

  it('should categorize connection errors (ENOTFOUND)', () => {
    const error = new Error('getaddrinfo ENOTFOUND bedrock.us-east-1.amazonaws.com');
    const result = categorizeError(error);

    expect(result.type).toBe('connection');
    expect(result.message).toBe(
      'Failed to connect to AWS Bedrock. Check your network and AWS configuration.',
    );
  });

  it('should categorize timeout errors', () => {
    const error = new Error('Request timeout after 30000ms');
    const result = categorizeError(error);

    expect(result.type).toBe('timeout');
    expect(result.message).toBe('Request timed out. The operation took too long to complete.');
  });

  it('should categorize timed out errors', () => {
    const error = new Error('Connection timed out');
    const result = categorizeError(error);

    expect(result.type).toBe('timeout');
  });

  it('should categorize aborted errors as timeout', () => {
    const error = new Error('Request aborted');
    const result = categorizeError(error);

    expect(result.type).toBe('timeout');
  });

  it('should categorize session errors', () => {
    const error = new Error('Session not found');
    const result = categorizeError(error);

    expect(result.type).toBe('session');
    expect(result.message).toBe(
      'Session error. The bidirectional stream session may have been invalidated.',
    );
  });

  it('should categorize parsing errors (JSON)', () => {
    const error = new Error('Unexpected token in JSON at position 0');
    const result = categorizeError(error);

    expect(result.type).toBe('parsing');
    expect(result.message).toBe(
      'Failed to parse response from Bedrock. The response format was unexpected.',
    );
  });

  it('should categorize parsing errors (parse)', () => {
    const error = new Error('Failed to parse response');
    const result = categorizeError(error);

    expect(result.type).toBe('parsing');
  });

  it('should categorize API/auth errors (access)', () => {
    const error = new Error('Access denied to bedrock:InvokeModel');
    const result = categorizeError(error);

    expect(result.type).toBe('api');
    expect(result.message).toBe(
      'AWS authentication error. Check your credentials and permissions.',
    );
  });

  it('should categorize API/auth errors (credential)', () => {
    const error = new Error('Invalid credential provided');
    const result = categorizeError(error);

    expect(result.type).toBe('api');
  });

  it('should categorize API/auth errors (auth)', () => {
    const error = new Error('Authentication failed');
    const result = categorizeError(error);

    expect(result.type).toBe('api');
  });

  it('should return unknown for unrecognized errors', () => {
    const error = new Error('Some random error occurred in the system');
    const result = categorizeError(error);

    expect(result.type).toBe('unknown');
    expect(result.message).toBe('Some random error occurred in the system');
    expect(result.originalError).toBe(error);
  });

  it('should handle non-Error objects', () => {
    const result = categorizeError('string error');

    expect(result.type).toBe('unknown');
    expect(result.message).toBe('string error');
  });

  it('should handle null/undefined', () => {
    const result = categorizeError(null);

    expect(result.type).toBe('unknown');
    expect(result.message).toBe('null');
  });
});

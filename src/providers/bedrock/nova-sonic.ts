import { Buffer } from 'node:buffer';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import logger from '../../logger';
import {
  getAwsCredentialProviderOptions,
  getAwsSdkProfile,
  resolveAwsCredentials,
} from '../awsCredentials';
import { encodePcmToWav } from '../pcm';
import { createEnvironmentScopedState, destroyScopedClient } from '../scopedState';
import { AwsBedrockGenericProvider } from './base';
import { novaParseMessages } from './util';
import type {
  BedrockRuntimeClient,
  InvokeModelWithBidirectionalStreamInput,
} from '@aws-sdk/client-bedrock-runtime';
import type { BedrockAmazonNovaSonicGenerationOptions } from '.';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
  ProviderResponse,
  TokenUsage,
} from '../../types/providers';

// Error categorization for Nova Sonic (added for better error handling)
export interface NovaSonicError {
  type: 'connection' | 'timeout' | 'api' | 'parsing' | 'session' | 'unknown';
  message: string;
  originalError?: Error;
}

export function categorizeError(error: unknown): NovaSonicError {
  const err = error instanceof Error ? error : new Error(String(error));
  const message = err.message.toLowerCase();

  if (message.includes('econnrefused') || message.includes('enotfound')) {
    return {
      type: 'connection',
      message: 'Failed to connect to AWS Bedrock. Check your network and AWS configuration.',
      originalError: err,
    };
  }
  if (message.includes('timeout') || message.includes('timed out') || message.includes('aborted')) {
    return {
      type: 'timeout',
      message: 'Request timed out. The operation took too long to complete.',
      originalError: err,
    };
  }
  if (message.includes('session') || message.includes('not found')) {
    return {
      type: 'session',
      message: 'Session error. The bidirectional stream session may have been invalidated.',
      originalError: err,
    };
  }
  if (message.includes('json') || message.includes('parse') || message.includes('unexpected')) {
    return {
      type: 'parsing',
      message: 'Failed to parse response from Bedrock. The response format was unexpected.',
      originalError: err,
    };
  }
  if (message.includes('access') || message.includes('credential') || message.includes('auth')) {
    return {
      type: 'api',
      message: 'AWS authentication error. Check your credentials and permissions.',
      originalError: err,
    };
  }

  return {
    type: 'unknown',
    message: err.message,
    originalError: err,
  };
}

// Configuration types
interface SessionState {
  events: Readable;
  input: AsyncIterable<InvokeModelWithBidirectionalStreamInput>;
  upload: AbortController;
  promptEnded?: boolean;
  responseHandlers: Map<string, (data: any) => void>;
  isActive: boolean;
  completed: boolean;
  audioContentId: string;
  promptName: string;
}

const DEFAULT_CONFIG = {
  inference: {
    maxTokens: 1024,
    topP: 0.9,
    temperature: 0.7,
  },
  audio: {
    input: {
      audioType: 'SPEECH',
      encoding: 'base64',
      mediaType: 'audio/lpcm',
      sampleRateHertz: 8000,
      sampleSizeBits: 16,
      channelCount: 1,
    },
    output: {
      audioType: 'SPEECH',
      encoding: 'base64',
      mediaType: 'audio/lpcm',
      sampleRateHertz: 16000,
      sampleSizeBits: 16,
      channelCount: 1,
      voiceId: 'tiffany',
    },
  },
  text: {
    mediaType: 'text/plain',
  },
};

const NOVA_2_SONIC_REGIONS = ['us-east-1', 'us-west-2', 'eu-north-1', 'ap-northeast-1'] as const;
const TOOL_EXECUTION_UNSUPPORTED_ERROR =
  'Tool execution is not supported by the Nova Sonic provider.';

// Keep input events in protocol order. The SDK pulls paced audio while callApi
// consumes the response. A queued promptEnd follows the audio contentEnd.
async function* encodeInputEvents(events: Readable, signal: AbortSignal) {
  const encoder = new TextEncoder();
  const encode = (message: unknown) => ({
    chunk: { bytes: encoder.encode(JSON.stringify(message)) },
  });
  for await (const message of events) {
    const audio = message.event.audioInput;
    if (!audio) {
      yield encode(message);
      continue;
    }
    for (const [content] of audio.content.matchAll(/.{1,1024}/g)) {
      if (signal.aborted) {
        break;
      }
      yield encode({ event: { audioInput: { ...audio, content } } });
      try {
        await delay(30, undefined, { signal });
      } catch {
        break;
      }
    }
  }
}

function serializeToolConfiguration(config: BedrockAmazonNovaSonicGenerationOptions['toolConfig']) {
  if (!config?.tools) {
    return config;
  }
  const tools = config.tools.map((tool) => {
    const schema = tool.toolSpec?.inputSchema?.json;
    if (typeof schema !== 'object') {
      return tool;
    }
    // Sonic's promptStart event carries the JSON schema as a string.
    return {
      ...tool,
      toolSpec: { ...tool.toolSpec, inputSchema: { json: JSON.stringify(schema) } },
    };
  });
  return { ...config, tools };
}

export class NovaSonicProvider extends AwsBedrockGenericProvider implements ApiProvider {
  private sessions = new Map<string, SessionState>();
  private bedrockClient?: BedrockRuntimeClient;
  private readonly getClientState = createEnvironmentScopedState(
    () => ({
      client: undefined as BedrockRuntimeClient | undefined,
      initialization: undefined as Promise<BedrockRuntimeClient> | undefined,
    }),
    (state) =>
      destroyScopedClient(state.client, state.initialization, (error) =>
        logger.warn('Error destroying late SDK client', { error }),
      ),
  );
  private readonly inferenceConfiguration: typeof DEFAULT_CONFIG.inference;
  config: BedrockAmazonNovaSonicGenerationOptions;

  constructor(modelName: string = 'amazon.nova-2-5-sonic', options: ProviderOptions = {}) {
    super(modelName, options);
    this.config = options.config ?? {};
    const inference: BedrockAmazonNovaSonicGenerationOptions['interfaceConfig'] =
      this.config?.inferenceConfiguration ??
      this.config?.inferenceConfig ??
      this.config?.interfaceConfig;
    this.inferenceConfiguration = {
      maxTokens:
        inference?.maxTokens ?? inference?.max_new_tokens ?? DEFAULT_CONFIG.inference.maxTokens,
      temperature: inference?.temperature ?? DEFAULT_CONFIG.inference.temperature,
      topP: inference?.topP ?? inference?.top_p ?? DEFAULT_CONFIG.inference.topP,
    };
  }

  private async getBedrockClient(): Promise<BedrockRuntimeClient> {
    if (this.bedrockClient) {
      return this.bedrockClient;
    }
    const state = this.getClientState();
    if (state.client) {
      return state.client;
    }
    return (state.initialization ??= (async () => {
      const region = this.getRegion();
      this.validateRegionConfig(region);

      // Use configurable timeouts (defaults: session=300000ms, request=300000ms)
      const sessionTimeout = this.config?.sessionTimeout ?? 300000;
      const requestTimeout = this.config?.requestTimeout ?? 300000;

      // Bidirectional streaming requires IAM credentials, even when a bearer
      // token is present. Keep explicit configuration ahead of scoped discovery.
      const credentials = await resolveAwsCredentials(this.config, this.env);
      const profile = getAwsSdkProfile(this.config, this.env);
      const sdkOptions = { ...getAwsCredentialProviderOptions(this.env), profile };
      const endpointOptions = await this.getScopedEndpointOptions('Bedrock Runtime', {
        ...sdkOptions,
        endpoint: this.config.endpoint,
      });
      try {
        const { BedrockRuntimeClient } = await import('@aws-sdk/client-bedrock-runtime');
        const { NodeHttp2Handler } = await import('@smithy/node-http-handler');

        state.client = new BedrockRuntimeClient({
          region,
          authSchemePreference: ['sigv4'],
          ...endpointOptions,
          ...(this.config.endpoint ? { endpoint: this.config.endpoint } : {}),
          ...getAwsCredentialProviderOptions(this.env),
          ...(credentials ? { credentials } : {}),
          ...(profile === undefined ? {} : { profile }),
          requestHandler: new NodeHttp2Handler({
            requestTimeout,
            sessionTimeout,
            disableConcurrentStreams: false,
            maxConcurrentStreams: 20,
          }),
        });

        return state.client;
      } catch (err) {
        const categorized = categorizeError(err);
        logger.error(`Error loading AWS SDK packages: ${categorized.message}`, { error: err });
        throw new Error(
          'The @aws-sdk/client-bedrock-runtime and @smithy/node-http-handler packages are required for Nova Sonic provider. Please install them: npm install @aws-sdk/client-bedrock-runtime @smithy/node-http-handler',
        );
      }
    })().catch((error) => {
      state.initialization = undefined;
      throw error;
    }));
  }

  private createSession(
    sessionId: string = crypto.randomUUID(),
    signal?: AbortSignal,
  ): SessionState {
    if (this.sessions.has(sessionId)) {
      throw new Error(`Session ${sessionId} already exists`);
    }

    const events = new Readable({ objectMode: true, read() {} });
    const upload = new AbortController();
    const session: SessionState = {
      events,
      input: encodeInputEvents(
        events,
        signal ? AbortSignal.any([signal, upload.signal]) : upload.signal,
      ),
      upload,
      responseHandlers: new Map(),
      isActive: true,
      completed: false,
      audioContentId: crypto.randomUUID(),
      promptName: crypto.randomUUID(),
    };

    this.sessions.set(sessionId, session);
    return session;
  }

  private sendEvent(sessionId: string, event: any) {
    if (Object.keys(event.event)[0] !== 'audioInput') {
      logger.debug('sendEvent: ' + Object.keys(event.event)[0]);
    }
    const session = this.sessions.get(sessionId);
    if (!session?.isActive || session.events.destroyed) {
      logger.error(`Session ${sessionId} is not active`);
      return;
    }

    session.events.push(event);
  }

  private endPrompt(sessionId: string, session: SessionState) {
    if (!session.promptEnded) {
      this.sendEvent(sessionId, { event: { promptEnd: { promptName: session.promptName } } });
      session.promptEnded = true;
    }
  }

  async endSession(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session ${sessionId} not found`);
    }
    // A successful terminal event can arrive while the SDK is still pulling audio.
    // Let the reader drain queued input in order; discard remaining audio only on failure.
    if (!session.completed) {
      session.upload.abort();
    }
    if (!session.isActive || session.events.destroyed) {
      session.isActive = false;
      logger.debug(`Session ${sessionId} is not active`);
      return;
    }

    this.endPrompt(sessionId, session);
    this.sendEvent(sessionId, { event: { sessionEnd: {} } });

    session.isActive = false;
    // EOF follows the queued terminators, even if the transport is still reading.
    session.events.push(null);

    logger.debug('Session closed');
  }

  async sendTextMessage(sessionId: string, role: 'USER' | 'ASSISTANT' | 'SYSTEM', prompt: string) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session ${sessionId} not found`);
    }
    const textPromptID = crypto.randomUUID();
    logger.debug('sendTextMessage: ' + prompt);
    this.sendEvent(sessionId, {
      event: {
        contentStart: {
          promptName: session.promptName,
          contentName: textPromptID,
          type: 'TEXT',
          interactive: false,
          role,
          textInputConfiguration: this.config?.textInputConfiguration || DEFAULT_CONFIG.text,
        },
      },
    });

    // Text input content for system prompt
    this.sendEvent(sessionId, {
      event: {
        textInput: {
          promptName: session.promptName,
          contentName: textPromptID,
          content: prompt,
        },
      },
    });

    // Text content end
    this.sendEvent(sessionId, {
      event: {
        contentEnd: {
          promptName: session.promptName,
          contentName: textPromptID,
        },
      },
    });
  }

  async sendSystemPrompt(sessionId: string, prompt: string) {
    return await this.sendTextMessage(sessionId, 'SYSTEM', prompt);
  }

  async sendChatTextHistory(sessionId: string, role: 'USER' | 'ASSISTANT', prompt: string) {
    return this.sendTextMessage(sessionId, role, prompt);
  }

  private validateRegionConfig(region = this.getRegion()): void {
    if (
      ['amazon.nova-2-sonic-v1:0', 'amazon.nova-2-5-sonic'].includes(this.modelName) &&
      !this.config.endpoint &&
      !NOVA_2_SONIC_REGIONS.includes(region as (typeof NOVA_2_SONIC_REGIONS)[number])
    ) {
      throw new Error(
        `Amazon Bedrock model "${this.modelName}" is not available in AWS region "${region}". ` +
          `Supported Regions: ${NOVA_2_SONIC_REGIONS.join(', ')}.`,
      );
    }
  }

  private validateModelConfig(): void {
    if (this.modelName === 'amazon.nova-sonic-v1:0' && this.config.turnDetectionConfiguration) {
      throw new Error(
        'turnDetectionConfiguration is only supported by amazon.nova-2-sonic-v1:0 and amazon.nova-2-5-sonic; ' +
          'it is not supported by amazon.nova-sonic-v1:0.',
      );
    }
  }

  private async enqueuePrompt(
    sessionId: string,
    session: SessionState,
    prompt: string,
    systemOverride?: string,
  ) {
    const send = (event: object) => this.sendEvent(sessionId, { event });
    const { promptName, audioContentId } = session;
    send({
      sessionStart: {
        inferenceConfiguration: this.inferenceConfiguration,
        turnDetectionConfiguration: this.config.turnDetectionConfiguration,
      },
    });
    send({
      promptStart: {
        promptName,
        textOutputConfiguration: this.config.textOutputConfiguration || DEFAULT_CONFIG.text,
        audioOutputConfiguration:
          this.config.audioOutputConfiguration || DEFAULT_CONFIG.audio.output,
        toolUseOutputConfiguration: this.config.toolUseOutputConfiguration,
        toolConfiguration: serializeToolConfiguration(this.config.toolConfig),
      },
    });

    const conversation = prompt.trimStart().startsWith('[') ? novaParseMessages(prompt) : undefined;
    const systemPrompt =
      systemOverride ?? conversation?.system?.map((block) => block.text).join('\n') ?? '';
    await this.sendSystemPrompt(sessionId, systemPrompt);

    let promptText = prompt;
    const messages = conversation?.extractedMessages ?? [];
    for (const [index, { role, content }] of messages.entries()) {
      const block = typeof content === 'string' ? { text: content } : content[0];
      const text = block && 'text' in block ? block.text : '';
      if (index === messages.length - 1) {
        promptText = text;
      } else {
        await this.sendTextMessage(sessionId, role.toUpperCase() as 'USER' | 'ASSISTANT', text);
      }
    }

    const ids = { promptName, contentName: audioContentId };
    send({
      contentStart: {
        ...ids,
        type: 'AUDIO',
        interactive: true,
        role: 'USER',
        audioInputConfiguration: this.config.audioInputConfiguration || DEFAULT_CONFIG.audio.input,
      },
    });
    send({ audioInput: { ...ids, content: promptText } });
    send({ contentEnd: ids });
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    this.validateModelConfig();
    this.validateRegionConfig();

    const controller = new AbortController();
    const signal = options?.abortSignal
      ? AbortSignal.any([controller.signal, options.abortSignal])
      : controller.signal;
    const sessionId = crypto.randomUUID();
    const session = this.createSession(sessionId, signal);

    let assistantTranscript = '';
    let userTranscript = '';
    const audioChunks: Buffer[] = [];
    const tokenUsage: TokenUsage = { numRequests: 1 };
    let hasCompletionStart = false;
    const textBlocks = new Map<string, { role: string; stage?: string; text: string }>();
    const toolCalls: { toolUseId: string; toolName: string; content: string }[] = [];

    logger.debug('prompt: ' + prompt.slice(0, 1000));
    // Set up event handlers
    session.responseHandlers.set('completionStart', () => {
      hasCompletionStart = true;
    });
    session.responseHandlers.set('usageEvent', (data) => {
      // Nova reports session-wide cumulative totals, not per-event increments.
      for (const [key, value] of [
        ['prompt', data.totalInputTokens],
        ['completion', data.totalOutputTokens],
        ['total', data.totalTokens],
      ] as const) {
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
          tokenUsage[key] = value;
        }
      }
    });
    session.responseHandlers.set('contentStart', (data) => {
      if (data.type === 'TEXT') {
        const fields = data.additionalModelFields ? JSON.parse(data.additionalModelFields) : {};
        textBlocks.set(data.contentId, {
          role: data.role,
          stage: fields.generationStage,
          text: '',
        });
      }
    });
    session.responseHandlers.set('textOutput', (data) => {
      logger.debug('textOutput: ' + JSON.stringify(data));
      const block = textBlocks.get(data.contentId);
      if (block) {
        block.text += data.content;
        return;
      }
      // Retain compatibility with transports that omit content framing.
      if (data.role === 'USER') {
        userTranscript += data.content + '\n';
      } else if (data.role === 'ASSISTANT') {
        assistantTranscript += data.content + '\n';
      }
    });

    session.responseHandlers.set('contentEnd', (data) => {
      logger.debug('contentEnd');
      const block = textBlocks.get(data.contentId);
      if (block?.text && block.stage !== 'SPECULATIVE' && data.stopReason !== 'INTERRUPTED') {
        if (block.role === 'USER') {
          userTranscript += block.text + '\n';
        } else if (block.role === 'ASSISTANT') {
          assistantTranscript += block.text + '\n';
        }
      }
      textBlocks.delete(data.contentId);
      if (data.stopReason === 'END_TURN') {
        if (hasCompletionStart) {
          // Closing the input prompt flushes FINAL transcripts and completionEnd.
          // Keep reading the response until those events have been processed.
          this.endPrompt(sessionId, session);
        } else {
          session.completed = true;
        }
      }
    });
    session.responseHandlers.set('completionEnd', () => {
      session.completed = true;
    });

    session.responseHandlers.set('audioOutput', (data) => {
      logger.debug('audioOutput');
      // Each event is independently encoded and may contain base64 padding.
      audioChunks.push(Buffer.from(data.content, 'base64'));
    });

    session.responseHandlers.set('toolUse', (data) => {
      logger.debug('toolUse');
      toolCalls.push({
        toolUseId: data.toolUseId,
        toolName: data.toolName,
        content: data.content,
      });
    });

    try {
      // Get the Bedrock client and command class
      const bedrockClient = await this.getBedrockClient();
      const { InvokeModelWithBidirectionalStreamCommand } = await import(
        '@aws-sdk/client-bedrock-runtime'
      );

      await this.enqueuePrompt(sessionId, session, prompt, context?.test?.metadata?.systemPrompt);
      signal.throwIfAborted();
      const response = await bedrockClient.send(
        new InvokeModelWithBidirectionalStreamCommand({
          modelId: this.modelName,
          body: session.input,
        }),
        { abortSignal: signal },
      );

      const decoder = new TextDecoder();
      for await (const event of response.body ?? []) {
        if (!session.isActive) {
          break;
        }
        if (!event.chunk?.bytes) {
          continue;
        }
        const data = JSON.parse(decoder.decode(event.chunk.bytes));
        const eventType = Object.keys(data.event || {})[0];
        logger.debug('processing eventType: ' + eventType);
        session.responseHandlers.get(eventType)?.(data.event[eventType]);
        if (session.completed || toolCalls.length > 0) {
          break;
        }
      }

      signal.throwIfAborted();
      if (!session.completed && !toolCalls.length) {
        throw new Error('Nova Sonic response stream ended before completionEnd');
      }

      const audioConfig = this.config?.audioOutputConfiguration || DEFAULT_CONFIG.audio.output;
      let audioOutput;
      if (audioChunks.some((chunk) => chunk.length > 0)) {
        const pcm = Buffer.concat(audioChunks);
        const { sampleRateHertz = 8_000, sampleSizeBits, channelCount } = audioConfig;
        audioOutput = {
          audio: {
            data: encodePcmToWav(pcm, sampleRateHertz, {
              bitsPerSample: sampleSizeBits,
              channels: channelCount,
            }).toString('base64'),
            format: 'wav',
            transcript: assistantTranscript,
          },
          userTranscript,
        };
      }

      return {
        ...(toolCalls.length > 0 ? { error: TOOL_EXECUTION_UNSUPPORTED_ERROR } : {}),
        output: assistantTranscript || '[No response received from API]',
        ...audioOutput,
        tokenUsage,
        cached: false,
        metadata: {
          ...audioOutput,
          functionCallOccurred: toolCalls.length > 0,
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
        },
      };
    } catch (error) {
      controller.abort();
      // Use error categorization for better error messages
      const categorized = categorizeError(error);
      logger.error(`Nova Sonic provider error [${categorized.type}]: ${categorized.message}`, {
        error,
      });
      return {
        error: categorized.message,
        tokenUsage,
        metadata: {
          errorType: categorized.type,
          ...(toolCalls.length > 0 ? { functionCallOccurred: true, toolCalls } : {}),
        },
      };
    } finally {
      await this.endSession(sessionId);
      this.sessions.delete(sessionId);
    }
  }
}

import os from 'os';
import path from 'path';

import dedent from 'dedent';
import { getEnvString, getProviderEnvString } from '../envars';
import { getExplicitProviderEnv, setExplicitProviderEnv } from '../envOverrides';
import { importModule } from '../esm';
import logger from '../logger';
import { isJavascriptFile } from '../util/fileExtensions';
import { A2AProvider } from './a2a';
import { createAbliterationProvider } from './abliteration';
import { AI21ChatCompletionProvider } from './ai21';
import { AlibabaChatCompletionProvider, AlibabaEmbeddingProvider } from './alibaba';
import { AnthropicCompletionProvider } from './anthropic/completion';
import { AnthropicMessagesProvider } from './anthropic/messages';
import { ANTHROPIC_SHORTHAND_MODEL_IDS, looksLikeClaudeModelId } from './anthropic/util';
import { createAtlasCloudProvider } from './atlascloud';
import { AzureAssistantProvider } from './azure/assistant';
import { AzureChatCompletionProvider } from './azure/chat';
import { AzureCompletionProvider } from './azure/completion';
import { AzureEmbeddingProvider } from './azure/embedding';
import { AzureFoundryAgentProvider } from './azure/foundry-agent';
import { AzureImageProvider } from './azure/image';
import { AzureModerationProvider } from './azure/moderation';
import { AzureRealtimeProvider } from './azure/realtime';
import { AzureResponsesProvider } from './azure/responses';
import { AzureVideoProvider } from './azure/video';
import { getBedrockTextRoute } from './bedrock/routing';
import { BrowserProvider } from './browser';
import { ClouderaAiChatCompletionProvider } from './cloudera';
import {
  CohereChatCompletionProvider,
  CohereEmbeddingProvider,
  CohereTranscriptionProvider,
} from './cohere';
import { DatabricksMosaicAiChatCompletionProvider } from './databricks';
import { createDeepSeekProvider } from './deepseek';
import { EchoProvider } from './echo';
import {
  ElevenLabsAgentsProvider,
  ElevenLabsAlignmentProvider,
  ElevenLabsHistoryProvider,
  ElevenLabsIsolationProvider,
  ElevenLabsSTTProvider,
  ElevenLabsTTSProvider,
} from './elevenlabs';
import { FalImageGenerationProvider } from './fal';
import { createGitHubProvider } from './github/index';
import { GolangProvider } from './golangCompletion';
import { determineGoogleVertexMode, usesNativeGoogleInteractionsAuth } from './google/auth';
import { GroqProvider, GroqResponsesProvider } from './groq/index';
import { HeliconeGatewayProvider } from './helicone';
import { HttpProvider } from './http';
import {
  HuggingfaceChatCompletionProvider,
  HuggingfaceFeatureExtractionProvider,
  HuggingfaceSentenceSimilarityProvider,
  HuggingfaceTextClassificationProvider,
  HuggingfaceTextGenerationProvider,
  HuggingfaceTokenExtractionProvider,
} from './huggingface';
import { JfrogMlChatCompletionProvider } from './jfrog';
import { LlamaProvider } from './llama';
import { createLlamaApiProvider } from './llamaApi';
import {
  LocalAiChatProvider,
  LocalAiCompletionProvider,
  LocalAiEmbeddingProvider,
} from './localai';
import { ManualInputProvider } from './manualInput';
import { MCPProvider } from './mcp/index';
import { createMetaProvider } from './meta';
import { createMiniMaxProvider } from './minimax';
import { MistralChatCompletionProvider, MistralEmbeddingProvider } from './mistral';
import { MlflowGatewayChatCompletionProvider } from './mlflow-gateway';
import { createMoonshotProvider } from './moonshot';
import { createN8nProvider } from './n8n';
import { OllamaChatProvider, OllamaCompletionProvider, OllamaEmbeddingProvider } from './ollama';
import { resolveOpenAiApiUrl } from './openai';
import { loadOpenAiAgentsModule } from './openai/agents-availability';
import { OpenAiAssistantProvider } from './openai/assistant';
import { OpenAiChatCompletionProvider } from './openai/chat';
import { OpenAiCompletionProvider } from './openai/completion';
import { OpenAiEmbeddingProvider } from './openai/embedding';
import { OpenAiImageProvider } from './openai/image';
import { OpenAiModerationProvider } from './openai/moderation';
import { OpenAiRealtimeProvider } from './openai/realtime';
import { createOpenAiTextProvider, OpenAiResponsesProvider } from './openai/responses';
import { shouldDefaultToOpenAiResponses } from './openai/routing';
import { OpenAiTtsProvider } from './openai/tts';
import {
  assertOpenAiApiModel,
  assertOpenAiModelEndpointCompatibility,
  getRetiredOpenAiModelRoute,
  isOpenAiFirstPartyApiUrl,
  OPENAI_DAYBREAK_ALIASES,
} from './openai/util';
import { OpenAiVideoProvider } from './openai/video';
import { createOpenRouterProvider } from './openrouter';
import { createOrcaRouterProvider } from './orcarouter';
import { parsePackageProvider } from './packageParser';
import { createPerplexityProvider } from './perplexity';
import { PortkeyChatCompletionProvider } from './portkey';
import { PromptfooModelProvider } from './promptfooModel';
import { PythonProvider } from './pythonCompletion';
import {
  ReplicateImageProvider,
  ReplicateModerationProvider,
  ReplicateProvider,
} from './replicate';
import { RubyProvider } from './rubyCompletion';
import { createScriptBasedProviderFactory } from './scriptBasedProvider';
import { ScriptCompletionProvider } from './scriptCompletion';
import { SequenceProvider } from './sequence';
import { modelNameFromProviderPath } from './shared';
import { SimulatedUser } from './simulatedUser';
import { loadSlackProviderModule } from './slack-availability';
import { createSnowflakeProvider } from './snowflake';
import { TransformersEmbeddingProvider, TransformersTextGenerationProvider } from './transformers';
import { createTrueFoundryProvider } from './truefoundry';
import { createVercelProvider } from './vercel';
import { VoyageEmbeddingProvider } from './voyage';
import { WatsonXChatProvider, WatsonXProvider } from './watsonx';
import { WebhookProvider } from './webhook';
import { WebSocketProvider } from './websocket';
import { createXAIProvider } from './xai/chat';
import { createXAIImageProvider } from './xai/image';
import { createXAIResponsesProvider } from './xai/responses';
import { createXAITextProvider } from './xai/text';
import { createXAIVideoProvider } from './xai/video';
import { createXAIVoiceProvider } from './xai/voice';

import type { LoadApiProviderContext } from '../types/index';
import type { ApiProvider, ProviderOptions } from '../types/providers';
import type { ProviderFactory, ProviderFamily } from './registryTypes';

const CODEX_CLI_PROVIDER_PATH = /^openai:(?:codex|codex-sdk|codex-app-server|codex-desktop)(?::|$)/;

/** Aliases read together by these providers must keep their original scope priority. */
function getProviderEnvAliasGroups(
  providerPath: string,
  config?: ProviderOptions['config'],
  env?: ProviderOptions['env'],
): readonly (readonly string[])[] {
  const isGeminiImage =
    /^(?:google|palm):(?:image:)?(?:[^:]*-image|gemini-nano-banana-(?:2\.1|3)$)/.test(providerPath);
  if (
    (isGeminiImage && determineGoogleVertexMode(config ?? {}, env)) ||
    (config?.vertexai === true &&
      /^(?:google|palm):(?:interactions:)?gemini-omni-(?:flash-preview|1\.2-flash)$/.test(
        providerPath,
      ))
  ) {
    return [
      ['VERTEX_API_KEY', 'GOOGLE_API_KEY'],
      ['VERTEX_PROJECT_ID', 'GOOGLE_PROJECT_ID', 'GOOGLE_CLOUD_PROJECT'],
      isGeminiImage
        ? ['VERTEX_REGION', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_LOCATION']
        : ['VERTEX_REGION', 'GOOGLE_CLOUD_LOCATION'],
    ];
  }
  if (CODEX_CLI_PROVIDER_PATH.test(providerPath)) {
    return [['OPENAI_API_KEY', 'CODEX_API_KEY']];
  }
  if (/^(?:openclaw|clawdbot)(?::|$)/.test(providerPath)) {
    return [
      [
        'OPENCLAW_GATEWAY_TOKEN',
        'CLAWDBOT_GATEWAY_TOKEN',
        'OPENCLAW_GATEWAY_PASSWORD',
        'CLAWDBOT_GATEWAY_PASSWORD',
      ],
    ];
  }
  if (providerPath.startsWith('huggingface:') || providerPath.startsWith('hf:')) {
    return [['HF_TOKEN', 'HF_API_TOKEN']];
  }
  if (providerPath.startsWith('replicate:')) {
    return [['REPLICATE_API_KEY', 'REPLICATE_API_TOKEN']];
  }
  if (providerPath.startsWith('nscale:')) {
    return [['NSCALE_SERVICE_TOKEN', 'NSCALE_API_KEY']];
  }
  if (providerPath.startsWith('sagemaker:')) {
    return [['AWS_REGION', 'AWS_DEFAULT_REGION']];
  }
  if (providerPath.startsWith('bedrock:')) {
    const mode = getBedrockTextRoute(providerPath)?.apiMode;
    return mode === 'chat' ||
      mode === 'messages' ||
      mode === 'responses' ||
      mode === 'runtime-chat' ||
      mode === 'runtime-responses'
      ? [['AWS_BEDROCK_REGION', 'AWS_REGION', 'AWS_DEFAULT_REGION']]
      : [];
  }
  if (/^(?:google|palm):live:/.test(providerPath)) {
    return [['GOOGLE_API_KEY', 'GEMINI_API_KEY']];
  }
  if (isGeminiImage || /^(?:google|palm):image:/.test(providerPath)) {
    return [
      [
        'GOOGLE_API_KEY',
        'GOOGLE_GENERATIVE_AI_API_KEY',
        'GEMINI_API_KEY',
        ...(isGeminiImage ? ['PALM_API_KEY'] : []),
      ],
      ['VERTEX_PROJECT_ID', 'GOOGLE_PROJECT_ID', 'GOOGLE_CLOUD_PROJECT'],
      ['VERTEX_REGION', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_LOCATION'],
    ];
  }
  if (/^(?:google|palm):video:/.test(providerPath)) {
    return [
      ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'PALM_API_KEY'],
      ['VERTEX_PROJECT_ID', 'GOOGLE_PROJECT_ID', 'GOOGLE_CLOUD_PROJECT'],
      ['VERTEX_REGION', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_LOCATION'],
    ];
  }
  if (providerPath.startsWith('vertex:')) {
    return [
      ['VERTEX_API_KEY', 'GOOGLE_API_KEY'],
      ['VERTEX_PROJECT_ID', 'GOOGLE_PROJECT_ID', 'GOOGLE_CLOUD_PROJECT'],
      providerPath.startsWith('vertex:video:')
        ? ['VERTEX_REGION', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_LOCATION']
        : ['VERTEX_REGION', 'GOOGLE_CLOUD_LOCATION'],
    ];
  }
  if (usesNativeGoogleInteractionsAuth(providerPath)) {
    return [['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'PALM_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY']];
  }
  if (/^(?:google|palm):/.test(providerPath)) {
    return [['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'PALM_API_KEY']];
  }
  if (/^(?:azure|azureopenai):/.test(providerPath)) {
    return [
      providerPath.split(':')[1] === 'moderation'
        ? ['AZURE_CONTENT_SAFETY_API_KEY', 'AZURE_API_KEY', 'AZURE_OPENAI_API_KEY']
        : ['AZURE_API_KEY', 'AZURE_OPENAI_API_KEY'],
      [
        'AZURE_API_HOST',
        'AZURE_OPENAI_API_HOST',
        'AZURE_API_BASE_URL',
        'AZURE_OPENAI_API_BASE_URL',
        'AZURE_OPENAI_BASE_URL',
      ],
    ];
  }
  return [];
}

function getProviderEndpointAliases(providerPath: string): readonly string[] {
  if (providerPath.startsWith('openai:') && !CODEX_CLI_PROVIDER_PATH.test(providerPath)) {
    return ['OPENAI_API_HOST', 'OPENAI_API_BASE_URL', 'OPENAI_BASE_URL'];
  }
  if (providerPath.startsWith('mistral:')) {
    return ['MISTRAL_API_HOST', 'MISTRAL_API_BASE_URL'];
  }
  if (/^(?:google|palm):/.test(providerPath)) {
    return ['GOOGLE_API_HOST', 'PALM_API_HOST', 'GOOGLE_API_BASE_URL'];
  }
  if (/^(?:openclaw|clawdbot)(?::|$)/.test(providerPath)) {
    return ['OPENCLAW_GATEWAY_URL', 'CLAWDBOT_GATEWAY_URL'];
  }
  return [];
}

/** Merge low-to-high priority scopes without letting a lower-priority key alias win. */
export function mergeProviderEnv(
  provider: string | { id: string; config?: ProviderOptions['config']; preserveAliases?: boolean },
  ...layers: (NonNullable<ProviderOptions['env']> | undefined)[]
): NonNullable<ProviderOptions['env']> | undefined {
  const providerPath = typeof provider === 'string' ? provider : provider.id;
  const config = typeof provider === 'string' ? undefined : provider.config;
  const aliasGroups =
    typeof provider !== 'string' && provider.preserveAliases
      ? []
      : [
          ...getProviderEnvAliasGroups(
            providerPath,
            config,
            Object.fromEntries(
              layers
                .flatMap((layer) => Object.entries(layer ?? {}))
                .filter(([, value]) => value !== undefined),
            ),
          ),
          getProviderEndpointAliases(providerPath),
        ];
  const isWindowsOpenCode = os.platform() === 'win32' && /^opencode(?::|$)/.test(providerPath);
  let merged: NonNullable<ProviderOptions['env']> | undefined;
  const explicitLayers = layers.map(getExplicitProviderEnv);
  const explicit: NonNullable<ProviderOptions['env']> = {};
  for (const [index, layer] of layers.entries()) {
    if (!layer) {
      continue;
    }
    merged ??= {};
    for (const aliases of aliasGroups) {
      // Empty entries retain their existing per-variable meaning; a non-empty
      // alias selects this scope without retaining a conflicting lower alias.
      if (aliases.some((key) => layer[key])) {
        for (const key of aliases) {
          delete merged[key];
          delete explicit[key];
        }
      }
    }
    for (const [key, value] of Object.entries(layer)) {
      if (value === undefined) {
        continue;
      }
      const isExplicit = explicitLayers[index]?.[key] !== undefined;
      if (isWindowsOpenCode) {
        for (const existingKey of Object.keys(merged)) {
          if (existingKey !== key && existingKey.toUpperCase() === key.toUpperCase()) {
            // Keep earlier spellings available to case-sensitive provider templates.
            // The server environment later collapses aliases with this same value.
            merged[existingKey] = value;
            explicit[existingKey] = isExplicit ? value : undefined;
          }
        }
      }
      merged[key] = value;
      explicit[key] = isExplicit ? value : undefined;
    }
  }
  if (merged && layers.some((layer, index) => layer !== explicitLayers[index])) {
    setExplicitProviderEnv(merged, explicit);
  }
  return merged;
}

function getConfiguredOpenAiModel(providerOptions: ProviderOptions): string | undefined {
  const configuredModel = providerOptions.config?.model;
  return typeof configuredModel === 'string' && configuredModel.trim().length > 0
    ? configuredModel
    : undefined;
}

function configuredProviderFactory(
  prefix: string,
  getCreateProvider: () => (
    providerPath: string,
    options: { config: ProviderOptions; env: LoadApiProviderContext['env'] },
  ) => ApiProvider,
): ProviderFactory {
  return {
    test: (providerPath: string) => providerPath.startsWith(prefix),
    create: async (providerPath, providerOptions, context) =>
      getCreateProvider()(providerPath, { config: providerOptions, env: context.env }),
  };
}

const gatewayRoutes = new Map(
  Object.entries({
    chat: OpenAiChatCompletionProvider,
    responses: OpenAiResponsesProvider,
    completion: OpenAiCompletionProvider,
    embedding: OpenAiEmbeddingProvider,
    embeddings: OpenAiEmbeddingProvider,
  }),
);

function openAiGatewayFactory(gateway: 'aimlapi' | 'cometapi', key: string): ProviderFactory {
  const origin = `https://api.${gateway}.com`;
  return {
    test: (path) => path.startsWith(`${gateway}:`),
    create: async (path, { config = {}, env, id }, context) => {
      const [, type, ...parts] = path.split(':');
      const Provider =
        gateway === 'cometapi' && type === 'image' ? OpenAiImageProvider : gatewayRoutes.get(type);
      const model = Provider ? parts.join(':') : path.slice(gateway.length + 1);
      if (!model.trim() || model.startsWith(':')) {
        throw new Error(`Use a model ID from the ${gateway} catalog.`);
      }
      const apiBaseUrl = resolveOpenAiApiUrl({
        apiHost: config.apiHost,
        apiBaseUrl: config.apiBaseUrl || `${origin}/v1`,
      });
      // Never attach an ambient gateway key to a proxy or an HTTP downgrade.
      const endpoint = URL.parse(apiBaseUrl);
      if (
        !endpoint ||
        !['https:', 'http:'].includes(endpoint.protocol) ||
        endpoint.username ||
        endpoint.password
      ) {
        throw new Error(
          `Use an HTTP(S) ${gateway} endpoint without credentials in the URL. Set apiKeyEnvar separately.`,
        );
      }
      const apiKeyEnvar = config.apiKeyEnvar || (endpoint.origin === origin ? key : undefined);
      if (!apiKeyEnvar && !config.apiKey && config.apiKeyRequired !== false) {
        throw new Error(
          `For a custom ${gateway} endpoint, select apiKeyEnvar or apiKey, or set apiKeyRequired: false.`,
        );
      }
      return new (Provider ?? OpenAiChatCompletionProvider)(model, {
        id: id ?? (type === 'responses' ? path : undefined),
        env: env ?? context.env,
        config: {
          ...config,
          apiBaseUrl,
          apiKeyEnvar,
          useDefaultApiKey: false,
          // Do not send an unrelated OPENAI_ORGANIZATION to a gateway.
          organization: config.organization ?? '',
        },
      });
    },
  };
}

const LEGACY_OPENAI_COMPLETION_DEFAULT = 'gpt-3.5-turbo-instruct';
const OPENAI_EMBEDDING_MODEL_IDS = new Set([
  'text-embedding-3-large',
  'text-embedding-3-small',
  'text-embedding-ada-002',
]);
const OPENAI_CONFIG_MODEL_OVERRIDE_ROUTES = new Set(['image', 'video']);
const OPENAI_PASSTHROUGH_MODEL_ROUTES = new Set([
  'chat',
  'completion',
  'embedding',
  'embeddings',
  'responses',
  'speech',
  'tts',
]);
const OPENAI_FIXED_MODEL_ROUTES = new Set(['moderation', 'realtime', 'transcription']);

function getEffectiveOpenAiApiModel(
  modelType: string,
  modelName: string,
  configuredModel: string | undefined,
  passthroughModel: unknown,
): string {
  if (OPENAI_CONFIG_MODEL_OVERRIDE_ROUTES.has(modelType)) {
    return configuredModel || modelName || modelType;
  }

  const retiredRoute = getRetiredOpenAiModelRoute(modelType);
  const explicitRouteUsesConfiguredModel =
    OPENAI_PASSTHROUGH_MODEL_ROUTES.has(modelType) || OPENAI_FIXED_MODEL_ROUTES.has(modelType);
  const providerOverridesModelFromConfig =
    modelType === 'speech' ||
    modelType === 'tts' ||
    OpenAiTtsProvider.OPENAI_TTS_MODEL_NAMES.includes(modelType) ||
    retiredRoute === 'tts';
  const selectedModel = providerOverridesModelFromConfig
    ? configuredModel || modelName || modelType
    : modelName ||
      (explicitRouteUsesConfiguredModel ? configuredModel : undefined) ||
      (modelType === 'completion' ? LEGACY_OPENAI_COMPLETION_DEFAULT : modelType);

  if (
    OPENAI_FIXED_MODEL_ROUTES.has(modelType) ||
    OpenAiModerationProvider.MODERATION_MODEL_IDS.includes(modelType) ||
    modelType === 'gpt-transcribe'
  ) {
    return selectedModel;
  }

  const bareModelUsesPassthrough =
    !modelName &&
    (shouldDefaultToOpenAiResponses(modelType) ||
      OpenAiChatCompletionProvider.OPENAI_CHAT_MODEL_NAMES.includes(modelType) ||
      OpenAiCompletionProvider.OPENAI_COMPLETION_MODEL_NAMES.includes(modelType) ||
      OpenAiResponsesProvider.OPENAI_RESPONSES_MODEL_NAMES.includes(modelType) ||
      OpenAiTtsProvider.OPENAI_TTS_MODEL_NAMES.includes(modelType) ||
      retiredRoute === 'chat' ||
      retiredRoute === 'completion' ||
      retiredRoute === 'responses' ||
      retiredRoute === 'tts' ||
      (!retiredRoute &&
        !OpenAiCompletionProvider.OPENAI_COMPLETION_MODEL_NAMES.includes(modelType) &&
        !OpenAiTtsProvider.OPENAI_TTS_MODEL_NAMES.includes(modelType) &&
        !OpenAiRealtimeProvider.OPENAI_REALTIME_MODEL_NAMES.includes(modelType)));

  const routeUsesPassthrough =
    OPENAI_PASSTHROUGH_MODEL_ROUTES.has(modelType) || bareModelUsesPassthrough;
  return routeUsesPassthrough && typeof passthroughModel === 'string'
    ? passthroughModel
    : selectedModel;
}

export const providerMap: ProviderFactory[] = [
  {
    test: (providerPath: string) => providerPath === 'a2a' || providerPath.startsWith('a2a:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      return new A2AProvider(providerPath, providerOptions);
    },
  },
  createScriptBasedProviderFactory('exec', null, ScriptCompletionProvider),
  createScriptBasedProviderFactory('golang', 'go', GolangProvider),
  createScriptBasedProviderFactory('python', 'py', PythonProvider),
  createScriptBasedProviderFactory('ruby', 'rb', RubyProvider),
  {
    test: (providerPath: string) => providerPath.startsWith('abliteration:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      return createAbliterationProvider(providerPath, {
        providerOptions,
        env: context.env,
      });
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('ai21:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const modelName = modelNameFromProviderPath(providerPath, 1);
      return new AI21ChatCompletionProvider(modelName, providerOptions);
    },
  },
  {
    test: (providerPath: string) =>
      providerPath.startsWith('alibaba:') ||
      providerPath.startsWith('alicloud:') ||
      providerPath.startsWith('aliyun:') ||
      providerPath.startsWith('dashscope:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const splits = providerPath.split(':');
      const modelType = splits[1];
      const modelName = splits.slice(2).join(':');

      if (modelType === 'embedding' || modelType === 'embeddings') {
        return new AlibabaEmbeddingProvider(modelName || modelType, providerOptions);
      }
      return new AlibabaChatCompletionProvider(modelName || modelType, providerOptions);
    },
  },
  {
    test: (providerPath: string) =>
      providerPath.startsWith('opencode:') || providerPath === 'opencode',
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      const { OpenCodeSDKProvider } = await import('./opencode-sdk');

      // opencode:sdk or opencode - uses OpenCode's configured default model
      // Model selection uses OpenCode configuration or explicit provider_id/model options.
      return new OpenCodeSDKProvider({
        ...providerOptions,
        id: providerOptions.id ?? providerPath,
        config: providerOptions.config,
        env: context.env,
      });
    },
  },
  {
    test: (providerPath: string) =>
      providerPath === 'openinterpreter' || providerPath.startsWith('openinterpreter:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      const { OpenInterpreterProvider } = await import('./openinterpreter');
      const model = providerPath.split(':').slice(1).join(':');

      return new OpenInterpreterProvider({
        ...providerOptions,
        id: providerOptions.id ?? providerPath,
        config: model ? { ...providerOptions.config, model } : providerOptions.config,
        env: mergeProviderEnv(providerPath, context.env, providerOptions.env),
      });
    },
  },
  {
    test: (providerPath: string) =>
      providerPath.startsWith('openclaw:') || providerPath === 'openclaw',
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      const { createOpenClawProvider } = await import('./openclaw');
      return createOpenClawProvider(providerPath, providerOptions, context.env);
    },
  },
  {
    test: (providerPath: string) =>
      providerPath.startsWith('anthropic:claude-agent-sdk') ||
      providerPath.startsWith('anthropic:claude-code'),
    create: async (
      _providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const { ClaudeCodeSDKProvider } = await import('./claude-agent-sdk');
      return new ClaudeCodeSDKProvider({
        ...providerOptions,
      });
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('anthropic:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const splits = providerPath.split(':');
      const modelType = splits[1];
      const modelName = modelNameFromProviderPath(providerPath, 2);

      if (modelType === 'managed-agents') {
        const { AnthropicManagedAgentsProvider } = await import('./anthropic/managedAgents');
        return new AnthropicManagedAgentsProvider({
          ...providerOptions,
          config: {
            ...providerOptions.config,
            ...(modelName ? { agent_id: modelName } : {}),
          },
        });
      }
      if (modelType === 'messages') {
        return new AnthropicMessagesProvider(modelName, providerOptions);
      }
      if (modelType === 'completion') {
        return new AnthropicCompletionProvider(modelName, providerOptions);
      }
      if (AnthropicCompletionProvider.ANTHROPIC_COMPLETION_MODELS.includes(modelType)) {
        return new AnthropicCompletionProvider(
          modelNameFromProviderPath(providerPath, 1),
          providerOptions,
        );
      }

      // The second part is a model name: route it to the Messages API. Catalogued ids
      // always resolve; so does anything else shaped like a Claude id, so a model
      // released after this build works without waiting for a catalog entry. The
      // provider still logs `Using unknown Anthropic model`, and Anthropic returns
      // not_found_error if the id is not real.
      if (ANTHROPIC_SHORTHAND_MODEL_IDS.has(modelType) || looksLikeClaudeModelId(modelType)) {
        return new AnthropicMessagesProvider(
          modelNameFromProviderPath(providerPath, 1),
          providerOptions,
        );
      }

      throw new Error(
        dedent`Unknown Anthropic model type or model name: ${modelType}. Use one of the following formats:
        - anthropic:messages:<model name> - For Messages API
        - anthropic:completion:<model name> - For Completion API
        - anthropic:managed-agents[:<agent id>] - For hosted Managed Agents
        - anthropic:<model name> - Shorthand for Messages API, for a model id starting with "claude-"`,
      );
    },
  },
  configuredProviderFactory('atlascloud:', () => createAtlasCloudProvider),
  {
    test: (providerPath: string) =>
      providerPath.startsWith('azure:') || providerPath.startsWith('azureopenai:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const splits = providerPath.split(':');
      const modelType = splits[1];
      const deploymentName = modelNameFromProviderPath(providerPath, 2);

      if (modelType === 'decisions') {
        throw new Error(
          'The Decisions API is available through openai:decisions:<model name>, not the Azure provider.',
        );
      }

      // Azure model types that have no sensible default deployment must name one in
      // the provider path (`azure:<type>:<name>`). Without this, the registry would
      // build a provider with an undefined deployment that fails later with an opaque
      // error (e.g. a `model: undefined` request body or `undefined.toLowerCase()`).
      const requirePathSegment = (type: string, label: string, placeholder: string) => {
        if (!deploymentName) {
          throw new Error(
            `Azure ${type} provider requires ${label}. Use azure:${type}:<${placeholder}>.`,
          );
        }
      };

      if (modelType === 'moderation') {
        if (providerPath.startsWith('azureopenai:')) {
          throw new Error(
            'Azure OpenAI does not support moderation. Use azure:moderation instead, which routes to Azure Content Safety.',
          );
        }
        const resolvedDeployment =
          deploymentName ||
          providerOptions.config?.deploymentName ||
          providerOptions.config?.modelName ||
          'text-content-safety';
        if (!AzureModerationProvider.MODERATION_MODEL_IDS.includes(resolvedDeployment)) {
          throw new Error(
            `Unknown Azure moderation model: ${resolvedDeployment}. Supported models: ${AzureModerationProvider.MODERATION_MODEL_IDS.join(', ')}`,
          );
        }
        return new AzureModerationProvider(resolvedDeployment, providerOptions);
      }
      if (modelType === 'chat') {
        requirePathSegment('chat', 'a deployment name', 'deployment');
        return new AzureChatCompletionProvider(deploymentName, providerOptions);
      }
      if (modelType === 'assistant') {
        requirePathSegment('assistant', 'an assistant ID', 'assistant-id');
        return new AzureAssistantProvider(deploymentName, providerOptions);
      }
      if (modelType === 'foundry-agent') {
        requirePathSegment('foundry-agent', 'an agent ID', 'agent-id');
        return new AzureFoundryAgentProvider(deploymentName, providerOptions);
      }
      if (modelType === 'image') {
        // MAI image models are Foundry-only (served from `/mai/v1/images` on a
        // `*.services.ai.azure.com` endpoint), so the Azure OpenAI prefix must
        // not silently route here. See providers/AGENTS.md "Provider Routing".
        if (providerPath.startsWith('azureopenai:')) {
          throw new Error(
            'azureopenai:image is not supported. MAI image models are Microsoft Foundry models — use azure:image:<deployment> instead.',
          );
        }
        requirePathSegment('image', 'a deployment name', 'deployment');
        return new AzureImageProvider(deploymentName, providerOptions);
      }
      if (modelType === 'embedding' || modelType === 'embeddings') {
        return new AzureEmbeddingProvider(
          deploymentName || 'text-embedding-ada-002',
          providerOptions,
        );
      }
      if (modelType === 'completion') {
        requirePathSegment('completion', 'a deployment name', 'deployment');
        return new AzureCompletionProvider(deploymentName, providerOptions);
      }
      if (modelType === 'responses') {
        return new AzureResponsesProvider(deploymentName || 'gpt-4.1-2025-04-14', providerOptions);
      }
      if (modelType === 'live') {
        throw new Error(
          'GPT-Live is available through openai:live:<model name>, not the Azure provider.',
        );
      }
      if (modelType === 'realtime') {
        requirePathSegment('realtime', 'a deployment name', 'deployment');
        // Azure path segments are user-chosen deployment names, not model IDs. Keep only the
        // two legacy fail-fast cases here instead of applying OpenAI's model-ID routing set.
        if (
          deploymentName === 'gpt-realtime-whisper' ||
          deploymentName === 'gpt-realtime-translate'
        ) {
          throw new Error(
            deploymentName === 'gpt-realtime-whisper'
              ? 'azure:realtime:gpt-realtime-whisper is transcription-only. Use it as input_audio_transcription.model in a conversational Azure Realtime deployment.'
              : `azure:realtime:${deploymentName} is translation-only and requires a separate Realtime translation-session endpoint not yet supported by promptfoo.`,
          );
        }
        return new AzureRealtimeProvider(deploymentName, providerOptions);
      }
      if (modelType === 'video') {
        return new AzureVideoProvider(deploymentName || 'sora', providerOptions);
      }
      throw new Error(
        `Unknown Azure model type: ${modelType}. Use one of the following providers: azure:chat:<model name>, azure:assistant:<assistant id>, azure:completion:<model name>, azure:image:<deployment name>, azure:moderation:<model name>, azure:realtime:<deployment name>, azure:responses:<model name>, azure:video:<deployment name>`,
      );
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('bam:'),
    create: async () => {
      throw new Error(
        'IBM BAM provider has been deprecated. The service was sunset in March 2025. Please use the WatsonX provider instead. See https://promptfoo.dev/docs/providers/watsonx for migration instructions.',
      );
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('cloudera:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const modelName = providerPath.split(':')[1];
      return new ClouderaAiChatCompletionProvider(modelName, {
        ...providerOptions,
        config: providerOptions.config || {},
      });
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('cloudflare-ai:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      const { createCloudflareAiProvider } = await import('./cloudflare-ai');
      return createCloudflareAiProvider(providerPath, {
        ...providerOptions,
        env: context.env,
      });
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('cloudflare-gateway:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      const { createCloudflareGatewayProvider } = await import('./cloudflare-gateway');
      return createCloudflareGatewayProvider(providerPath, {
        ...providerOptions,
        env: context.env,
      });
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('cohere:'),
    create: async (providerPath: string, providerOptions: ProviderOptions) => {
      const splits = providerPath.split(':');
      const modelType = splits[1];
      const modelName = splits.slice(2).join(':');

      if (modelType === 'transcription') {
        return new CohereTranscriptionProvider(
          modelName || 'cohere-transcribe-2.0',
          providerOptions,
        );
      }
      if (modelType === 'embedding' || modelType === 'embeddings') {
        return new CohereEmbeddingProvider(modelName, providerOptions.config, providerOptions.env);
      }
      if (modelType === 'chat' || modelType === undefined) {
        return new CohereChatCompletionProvider(modelName || modelType, providerOptions);
      }
      // Default to chat provider for any other model type
      return new CohereChatCompletionProvider(
        providerPath.substring('cohere:'.length),
        providerOptions,
      );
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('databricks:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const splits = providerPath.split(':');
      const modelName = splits.slice(1).join(':');
      return new DatabricksMosaicAiChatCompletionProvider(modelName, {
        ...providerOptions,
        config: providerOptions.config || {},
      });
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('mlflow-gateway:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const splits = providerPath.split(':');
      const modelName = splits.slice(1).join(':');
      return new MlflowGatewayChatCompletionProvider(modelName, {
        ...providerOptions,
        config: providerOptions.config || {},
      });
    },
  },
  configuredProviderFactory('deepseek:', () => createDeepSeekProvider),
  {
    test: (providerPath: string) => providerPath === 'echo',
    create: async (
      _providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      return new EchoProvider(providerOptions);
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('elevenlabs:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      const splits = providerPath.split(':');
      const capability = splits[1]; // tts, stt, agents, history, isolation, alignment
      const _additionalId = splits.length > 2 ? splits.slice(2).join(':') : undefined;

      // Route to appropriate provider based on capability
      switch (capability) {
        case 'tts':
          return new ElevenLabsTTSProvider(providerPath, {
            ...providerOptions,
            env: context.env,
          });
        case 'stt':
          return new ElevenLabsSTTProvider(providerPath, {
            ...providerOptions,
            env: context.env,
          });
        case 'agents':
          return new ElevenLabsAgentsProvider(providerPath, {
            ...providerOptions,
            env: context.env,
          });
        case 'history':
          return new ElevenLabsHistoryProvider(providerPath, {
            ...providerOptions,
            env: context.env,
          });
        case 'isolation':
          return new ElevenLabsIsolationProvider(providerPath, {
            ...providerOptions,
            env: context.env,
          });
        case 'alignment':
          return new ElevenLabsAlignmentProvider(providerPath, {
            ...providerOptions,
            env: context.env,
          });
        default:
          throw new Error(
            `ElevenLabs capability "${capability}" is not supported. Available: tts, stt, agents, history, isolation, alignment`,
          );
      }
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('f5:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const endpoint = providerPath.slice('f5:'.length).replace(/^\/+/, '');
      const configuredBaseUrl =
        providerOptions.config?.apiBaseUrl ??
        getProviderEnvString(providerOptions.env, 'F5_API_BASE_URL') ??
        getEnvString('F5_API_BASE_URL');
      if (!configuredBaseUrl) {
        throw new Error(
          'F5 provider requires a gateway URL. Set `apiBaseUrl` in the provider config or the F5_API_BASE_URL environment variable.',
        );
      }
      const baseUrl = configuredBaseUrl.replace(/\/+$/, '');
      return new OpenAiChatCompletionProvider(endpoint, {
        ...providerOptions,
        config: {
          ...providerOptions.config,
          apiBaseUrl: `${baseUrl}/${endpoint}`,
          apiKeyEnvar: providerOptions.config?.apiKeyEnvar ?? 'F5_API_KEY',
        },
      });
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('fal:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const modelType = providerPath.split(':')[1];
      if (modelType === 'image') {
        return new FalImageGenerationProvider(
          modelNameFromProviderPath(providerPath, 2),
          providerOptions,
        );
      }
      throw new Error(
        `Invalid fal provider path: ${providerPath}. Use one of the following providers: fal:image:<model name>`,
      );
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('fireworks:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      const { createFireworksProvider } = await import('./fireworks/chat');
      return createFireworksProvider(providerPath, {
        config: providerOptions,
        // loadApiProvider merges any provider-level `env` block into
        // providerOptions.env, so let those overrides win over the suite-level
        // env from context.
        env: mergeProviderEnv(providerPath, context.env, providerOptions.env),
      });
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('fish-audio:'),
    create: async (providerPath: string, providerOptions: ProviderOptions) => {
      const { FishAudioTtsProvider } = await import('./fishAudio');
      const provider = new FishAudioTtsProvider(providerOptions);
      // Unknown model headers silently fall back to the paid default.
      if (providerPath !== provider.id()) {
        throw new Error(`Invalid Fish Audio provider. Use ${provider.id()}.`);
      }
      return provider;
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('github:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => createGitHubProvider(providerPath, providerOptions, context),
  },
  {
    test: (providerPath: string) => providerPath.startsWith('groq:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      // Handle groq:responses:<model> format for Responses API
      if (providerPath.startsWith('groq:responses:')) {
        const modelName = providerPath.slice('groq:responses:'.length);
        if (!modelName) {
          throw new Error(
            `Invalid groq:responses provider path: "${providerPath}". ` +
              'Use format groq:responses:<model> (e.g., groq:responses:openai/gpt-oss-120b)',
          );
        }
        return new GroqResponsesProvider(modelName, providerOptions);
      }

      // Handle groq:<model> format for Chat Completions API
      const modelName = providerPath.slice('groq:'.length);
      if (!modelName) {
        throw new Error(
          `Invalid groq provider path: "${providerPath}". ` +
            'Use format groq:<model> (e.g., groq:openai/gpt-oss-120b)',
        );
      }
      return new GroqProvider(modelName, providerOptions);
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('helicone:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      // Parse helicone:model format (e.g., helicone:openai/gpt-6-luna)
      const model = providerPath.substring('helicone:'.length);

      if (!model) {
        throw new Error(
          'Helicone provider requires a model in format helicone:<provider/model> (e.g., helicone:openai/gpt-6-luna, helicone:anthropic/claude-sonnet-5)',
        );
      }

      return new HeliconeGatewayProvider(model, providerOptions);
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('hyperbolic:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      const splits = providerPath.split(':');
      const modelType = splits[1];

      // Handle hyperbolic:image:<model> format
      if (modelType === 'image') {
        const { createHyperbolicImageProvider } = await import('./hyperbolic/image');
        return createHyperbolicImageProvider(providerPath, {
          ...providerOptions,
          env: context.env,
        });
      }

      // Handle hyperbolic:audio:<model> format
      if (modelType === 'audio') {
        const { createHyperbolicAudioProvider } = await import('./hyperbolic/audio');
        return createHyperbolicAudioProvider(providerPath, {
          ...providerOptions,
          env: context.env,
        });
      }

      // Handle regular hyperbolic:<model> format for chat
      const { createHyperbolicProvider } = await import('./hyperbolic/chat');
      return createHyperbolicProvider(providerPath, providerOptions);
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('localai:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const splits = providerPath.split(':');
      const modelType = splits[1];
      const modelName = splits.slice(2).join(':');
      if (modelType === 'chat') {
        return new LocalAiChatProvider(modelName, providerOptions);
      }
      if (modelType === 'completion') {
        return new LocalAiCompletionProvider(modelName, providerOptions);
      }
      if (modelType === 'embedding' || modelType === 'embeddings') {
        return new LocalAiEmbeddingProvider(modelName, providerOptions);
      }
      return new LocalAiChatProvider(splits.slice(1).join(':'), providerOptions);
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('meta:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      return createMetaProvider(providerPath, {
        ...providerOptions,
        env: providerOptions.env ?? context.env,
      });
    },
  },
  configuredProviderFactory('minimax:', () => createMiniMaxProvider),
  {
    test: (providerPath: string) => providerPath.startsWith('mistral:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const splits = providerPath.split(':');
      const modelType = splits[1];
      const modelName = splits.slice(2).join(':');
      if (modelType === 'embedding' || modelType === 'embeddings') {
        return new MistralEmbeddingProvider({
          ...providerOptions,
          modelName: modelName || undefined,
        });
      }
      return new MistralChatCompletionProvider(modelName || modelType, providerOptions);
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('moonshot:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      return createMoonshotProvider(providerPath, {
        ...providerOptions,
        env: providerOptions.env ?? context.env,
      });
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('nvidia:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      const { createNvidiaProvider } = await import('./nvidia/chat');
      return createNvidiaProvider(providerPath, {
        config: providerOptions,
        env: context.env,
      });
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('ollama:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const splits = providerPath.split(':');
      const firstPart = splits[1];
      if (firstPart === 'chat') {
        const modelName = splits.slice(2).join(':');
        return new OllamaChatProvider(modelName, providerOptions);
      }
      if (firstPart === 'completion') {
        const modelName = splits.slice(2).join(':');
        return new OllamaCompletionProvider(modelName, providerOptions);
      }
      if (firstPart === 'embedding' || firstPart === 'embeddings') {
        const modelName = splits.slice(2).join(':');
        return new OllamaEmbeddingProvider(modelName, providerOptions);
      }
      // Default to completion provider
      const modelName = splits.slice(1).join(':');
      return new OllamaCompletionProvider(modelName, providerOptions);
    },
  },
  {
    test: (providerPath: string) =>
      providerPath === 'openai:codex-security' || providerPath.startsWith('openai:codex-security:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      const { OpenAICodexSecurityProvider } = await import('./openai/codex-security');
      const modelName = providerPath.split(':').slice(2).join(':');
      const codexModel = modelName || getConfiguredOpenAiModel(providerOptions);

      return new OpenAICodexSecurityProvider({
        ...providerOptions,
        id: providerOptions.id ?? providerPath,
        config: codexModel
          ? {
              ...providerOptions.config,
              model: codexModel,
            }
          : providerOptions.config,
        env: mergeProviderEnv(providerPath, context.env, providerOptions.env),
      });
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('openai:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      // A bare fine-tune ID contains colons as part of the model name.
      const route = providerPath.slice('openai:'.length);
      const isBareFineTune = route.startsWith('ft:');
      const [modelType, ...modelParts] = isBareFineTune ? [route] : route.split(':');
      const modelName = modelParts.join(':');
      if (modelType === 'chatkit') {
        throw new Error(
          'The openai:chatkit provider has been removed. Export your Agent Builder workflow and evaluate it with the OpenAI Agents SDK, a custom provider, or an HTTP endpoint. Migration guide: https://www.promptfoo.dev/docs/providers/openai-chatkit/',
        );
      }
      const configuredModel = getConfiguredOpenAiModel(providerOptions);
      const assistantModel =
        modelType === 'assistant' && typeof providerOptions.config?.modelName === 'string'
          ? providerOptions.config.modelName.trim() || undefined
          : undefined;
      const passthrough = providerOptions.config?.passthrough as { model?: unknown } | undefined;
      const effectiveApiModel = getEffectiveOpenAiApiModel(
        modelType,
        modelName,
        configuredModel,
        passthrough?.model,
      );
      const allowTranscription = modelType === 'gpt-transcribe' || modelType === 'transcription';

      const codexBaseUrl =
        providerOptions.config?.base_url ?? providerOptions.config?.cli_config?.openai_base_url;
      const codexModelProvider =
        providerOptions.config?.model_provider ??
        providerOptions.config?.cli_config?.model_provider;
      // Codex can load either backend selector from its own configuration files.
      // Apply OpenAI model restrictions only when both native selectors are explicit.
      if (
        ['codex-app-server', 'codex-desktop', 'codex-sdk', 'codex'].includes(modelType) &&
        codexModelProvider === 'openai' &&
        typeof codexBaseUrl === 'string' &&
        codexBaseUrl.length > 0 &&
        isOpenAiFirstPartyApiUrl(codexBaseUrl)
      ) {
        assertOpenAiModelEndpointCompatibility(modelName || configuredModel);
      }

      if (modelType === 'agents-api') {
        const { OpenAiAgentsApiProvider } = await import('./openai/agents-api');
        return new OpenAiAgentsApiProvider(modelName, {
          ...providerOptions,
          env: mergeProviderEnv(providerPath, context.env, providerOptions.env),
        });
      }

      // Codex app-server providers (openai:codex-app-server or openai:codex-desktop)
      if (modelType === 'codex-app-server' || modelType === 'codex-desktop') {
        const codexModel = modelName || configuredModel;
        const { OpenAICodexAppServerProvider } = await import('./openai/codex-app-server');
        const codexProviderId = providerOptions.id ?? providerPath;
        return new OpenAICodexAppServerProvider({
          ...providerOptions,
          id: codexProviderId,
          config: codexModel
            ? {
                ...providerOptions.config,
                model: codexModel,
              }
            : providerOptions.config,
          env: mergeProviderEnv(providerPath, context.env, providerOptions.env),
        });
      }

      // Codex SDK providers (openai:codex-sdk or openai:codex)
      if (modelType === 'codex-sdk' || modelType === 'codex') {
        const codexModel = modelName || configuredModel;
        const { OpenAICodexSDKProvider } = await import('./openai/codex-sdk');
        const codexProviderId = providerOptions.id ?? providerPath;
        return new OpenAICodexSDKProvider({
          ...providerOptions,
          id: codexProviderId,
          config: codexModel
            ? {
                ...providerOptions.config,
                model: codexModel,
              }
            : providerOptions.config,
          env: mergeProviderEnv(providerPath, context.env, providerOptions.env),
        });
      }
      const requestedApiModel = modelName || configuredModel || modelType;
      if (
        [modelType, requestedApiModel, passthrough?.model].some(
          (model) =>
            typeof model === 'string' &&
            (model === 'gpt-live-transcribe' || model.startsWith('gpt-live-transcribe-')),
        )
      ) {
        throw new Error(
          'gpt-live-transcribe requires Realtime transcription sessions, which are not yet supported by promptfoo.',
        );
      }
      const isLiveProvider =
        modelType === 'live' || /^gpt-live-1(?:-\d{4}-\d{2}-\d{2})?$/.test(modelType);
      const providerEnv =
        modelType === 'decisions'
          ? mergeProviderEnv(providerPath, context.env, providerOptions.env)
          : providerOptions.env;
      if (
        !isLiveProvider &&
        modelType !== 'agents' &&
        (modelType !== 'assistant' || assistantModel)
      ) {
        const apiUrl = resolveOpenAiApiUrl(providerOptions.config ?? {}, providerEnv);
        assertOpenAiApiModel(assistantModel || effectiveApiModel, apiUrl, { allowTranscription });
      }
      if (modelType === 'chat') {
        return new OpenAiChatCompletionProvider(
          modelName || configuredModel || 'gpt-6-sol',
          providerOptions,
        );
      }
      if (modelType === 'embedding' || modelType === 'embeddings') {
        return new OpenAiEmbeddingProvider(
          modelName || configuredModel || 'text-embedding-3-large',
          providerOptions,
        );
      }
      if (modelType === 'completion') {
        return new OpenAiCompletionProvider(
          modelName || configuredModel || LEGACY_OPENAI_COMPLETION_DEFAULT,
          providerOptions,
        );
      }
      if (modelType === 'moderation') {
        return new OpenAiModerationProvider(
          modelName || configuredModel || 'omni-moderation-latest',
          providerOptions,
        );
      }
      if (modelType === 'realtime') {
        return new OpenAiRealtimeProvider(
          modelName || configuredModel || 'gpt-realtime-2.1',
          providerOptions,
        );
      }
      if (modelType === 'responses') {
        return new OpenAiResponsesProvider(
          modelName || configuredModel || 'gpt-6-sol',
          providerOptions,
        );
      }
      if (modelType === 'decisions') {
        const { OpenAiDecisionsProvider } = await import('./openai/decisions');
        return new OpenAiDecisionsProvider(modelName || configuredModel || '', {
          ...providerOptions,
          env: providerEnv,
        });
      }
      const nativeAudioDefault = (native: string, gateway: string) =>
        isOpenAiFirstPartyApiUrl(resolveOpenAiApiUrl(providerOptions.config, providerOptions.env))
          ? native
          : gateway;
      if (modelType === 'transcription') {
        const { OpenAiTranscriptionProvider } = await import('./openai/transcription');
        return new OpenAiTranscriptionProvider(
          modelName ||
            configuredModel ||
            nativeAudioDefault('gpt-transcribe', 'gpt-4o-transcribe-diarize'),
          providerOptions,
        );
      }
      if (modelType === 'tts' || modelType === 'speech') {
        return new OpenAiTtsProvider(
          modelName ||
            configuredModel ||
            nativeAudioDefault('gpt-realtime-2.1-mini', 'gpt-4o-mini-tts'),
          providerOptions,
        );
      }
      // Conversational GPT-Live snapshots use the Live endpoint.
      if (isLiveProvider) {
        const { OpenAiLiveProvider } = await import('./openai/live');
        return new OpenAiLiveProvider(
          modelType === 'live' ? modelName || configuredModel || 'gpt-live-1' : modelType,
          providerOptions,
        );
      }
      if (
        modelType === 'gpt-rosalind-discovery' &&
        isOpenAiFirstPartyApiUrl(
          resolveOpenAiApiUrl(providerOptions.config ?? {}, providerOptions.env),
        )
      ) {
        throw new Error(
          'Promptfoo requires an explicit API endpoint for Rosalind Discovery on native OpenAI hosts. Select openai:responses:gpt-rosalind-discovery or openai:chat:gpt-rosalind-discovery for an endpoint your project supports.',
        );
      }
      if (
        shouldDefaultToOpenAiResponses(modelType) ||
        ((OPENAI_DAYBREAK_ALIASES.has(modelType) || modelType === 'gpt-rosalind-research') &&
          isOpenAiFirstPartyApiUrl(
            resolveOpenAiApiUrl(providerOptions.config ?? {}, providerOptions.env),
          ))
      ) {
        return new OpenAiResponsesProvider(modelType, providerOptions);
      }
      if (OPENAI_EMBEDDING_MODEL_IDS.has(modelType)) {
        return new OpenAiEmbeddingProvider(modelType, providerOptions);
      }
      if (OpenAiModerationProvider.MODERATION_MODEL_IDS.includes(modelType)) {
        return new OpenAiModerationProvider(modelType, providerOptions);
      }
      if (
        isBareFineTune ||
        OpenAiChatCompletionProvider.OPENAI_CHAT_MODEL_NAMES.includes(modelType)
      ) {
        return createOpenAiTextProvider(modelType, providerOptions);
      }
      if (OpenAiCompletionProvider.OPENAI_COMPLETION_MODEL_NAMES.includes(modelType)) {
        return new OpenAiCompletionProvider(modelType, providerOptions);
      }
      if (OpenAiTtsProvider.OPENAI_TTS_MODEL_NAMES.includes(modelType)) {
        return new OpenAiTtsProvider(modelType, providerOptions);
      }
      if (modelType === 'gpt-transcribe') {
        const { OpenAiTranscriptionProvider } = await import('./openai/transcription');
        return new OpenAiTranscriptionProvider(modelType, providerOptions);
      }
      if (OpenAiRealtimeProvider.OPENAI_REALTIME_MODEL_NAMES.includes(modelType)) {
        return new OpenAiRealtimeProvider(modelType, providerOptions);
      }
      if (OpenAiResponsesProvider.OPENAI_RESPONSES_MODEL_NAMES.includes(modelType)) {
        return new OpenAiResponsesProvider(modelType, providerOptions);
      }
      // assertOpenAiApiModel above rejects retired IDs for api.openai.com. Preserve the
      // historical endpoint family for custom OpenAI-compatible gateways that still serve them.
      switch (getRetiredOpenAiModelRoute(modelType)) {
        case 'chat':
          return new OpenAiChatCompletionProvider(modelType, providerOptions);
        case 'completion':
          return new OpenAiCompletionProvider(modelType, providerOptions);
        case 'tts':
          return new OpenAiTtsProvider(modelType, providerOptions);
        case 'realtime':
          return new OpenAiRealtimeProvider(modelType, providerOptions);
        case 'responses':
          return new OpenAiResponsesProvider(modelType, providerOptions);
        case 'moderation':
          return new OpenAiModerationProvider(modelType, providerOptions);
      }
      if (modelType === 'agents') {
        const { OpenAiAgentsProvider } = await loadOpenAiAgentsModule(
          () => import('./openai/agents'),
        );
        return new OpenAiAgentsProvider(modelName || 'default-agent', providerOptions);
      }
      if (modelType === 'assistant') {
        return new OpenAiAssistantProvider(modelName, providerOptions);
      }
      if (modelType === 'image') {
        return new OpenAiImageProvider(
          modelName || configuredModel || 'gpt-image-2.5-flare',
          providerOptions,
        );
      }
      if (modelType === 'video') {
        return new OpenAiVideoProvider(modelName || 'sora-2', providerOptions);
      }
      const provider = createOpenAiTextProvider(modelType, providerOptions);
      const endpoint =
        provider instanceof OpenAiResponsesProvider ? 'Responses' : 'Chat Completions';
      logger.warn(
        `Unknown OpenAI model type: ${modelType}. Using the ${endpoint} API. Select an endpoint explicitly with openai:responses:<model>, openai:chat:<model>, or another provider listed at https://www.promptfoo.dev/docs/providers/openai/`,
      );
      return provider;
    },
  },
  configuredProviderFactory('openrouter:', () => createOpenRouterProvider),
  configuredProviderFactory('orcarouter:', () => createOrcaRouterProvider),
  {
    test: (providerPath: string) => providerPath.startsWith('package:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      return parsePackageProvider(providerPath, context.basePath || process.cwd(), providerOptions);
    },
  },
  configuredProviderFactory('perplexity:', () => createPerplexityProvider),
  {
    test: (providerPath: string) => providerPath.startsWith('portkey:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const splits = providerPath.split(':');
      const modelName = splits.slice(1).join(':');
      return new PortkeyChatCompletionProvider(modelName, providerOptions);
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('quiverai:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      const { createQuiverAiProvider } = await import('./quiverai');
      return createQuiverAiProvider(providerPath, providerOptions, context.env);
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('replicate:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const splits = providerPath.split(':');
      const modelType = splits[1];
      const modelName = splits.slice(2).join(':');
      if (modelType === 'moderation') {
        return new ReplicateModerationProvider(modelName, providerOptions);
      }
      if (modelType === 'image') {
        return new ReplicateImageProvider(modelName, providerOptions);
      }
      // By default, there is no model type.
      return new ReplicateProvider(
        modelName ? modelType + ':' + modelName : modelType,
        providerOptions,
      );
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('modelslab:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      const { ModelsLabImageProvider } = await import('./modelslab');
      const splits = providerPath.split(':');
      const modelType = splits[1];
      const modelName = splits.slice(2).join(':');
      if (modelType === 'image') {
        if (!modelName) {
          throw new Error(
            `Invalid modelslab provider path: ${providerPath}. Model name is required. Use: modelslab:image:<model_name>`,
          );
        }
        return new ModelsLabImageProvider(modelName, {
          ...providerOptions,
          env: providerOptions.env ?? context.env,
        });
      }
      throw new Error(
        `Invalid modelslab provider path: ${providerPath}. Use: modelslab:image:<model_name>`,
      );
    },
  },
  configuredProviderFactory('truefoundry:', () => createTrueFoundryProvider),
  {
    test: (providerPath: string) => providerPath.startsWith('typesafe:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      const { TypeSafeProvider } = await import('./typesafe');
      const modelName = modelNameFromProviderPath(providerPath, 1);
      if (!modelName) {
        throw new Error(
          `Invalid typesafe provider path: ${providerPath}. Model name is required. Use: typesafe:jev-latest`,
        );
      }
      return new TypeSafeProvider(modelName, {
        ...providerOptions,
        env: providerOptions.env ?? context.env,
      });
    },
  },
  configuredProviderFactory('llamaapi:', () => createLlamaApiProvider),
  openAiGatewayFactory('aimlapi', 'AIML_API_KEY'),
  openAiGatewayFactory('cometapi', 'COMETAPI_KEY'),
  {
    test: (providerPath: string) => providerPath.startsWith('docker:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      const { createDockerProvider } = await import('./docker');
      return createDockerProvider(providerPath, {
        ...providerOptions,
        env: context.env,
      });
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('vercel:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      return createVercelProvider(providerPath, {
        ...providerOptions,
        env: context.env,
      });
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('voyage:'),
    create: async (providerPath: string, providerOptions: ProviderOptions) => {
      return new VoyageEmbeddingProvider(
        modelNameFromProviderPath(providerPath, 1),
        providerOptions.config,
        providerOptions.env,
      );
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('watsonx:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const splits = providerPath.split(':');
      const modelType = splits[1];

      // Support watsonx:chat:<model> for chat API
      if (modelType === 'chat') {
        const modelName = splits.slice(2).join(':');
        return new WatsonXChatProvider(modelName, providerOptions);
      }

      // Default: watsonx:<model> for text generation
      const modelName = splits.slice(1).join(':');
      return new WatsonXProvider(modelName, providerOptions);
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('n8n:') || providerPath === 'n8n',
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      return createN8nProvider(providerPath, providerOptions);
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('webhook:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const webhookUrl = providerPath.substring('webhook:'.length);
      return new WebhookProvider(webhookUrl, providerOptions);
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('xai:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      const splits = providerPath.split(':');
      const modelType = splits[1];

      // xAI does not expose a public embeddings API. Fail fast with a clear message
      // rather than silently routing `xai:embedding:*` to a different sub-type.
      if (modelType === 'embedding' || modelType === 'embeddings') {
        throw new Error(
          `xAI does not currently expose a public embeddings API; "${providerPath}" cannot be resolved. ` +
            `Use openai:embedding:* or another embedding provider instead.`,
        );
      }

      // Handle xai:image:<model> format
      if (modelType === 'image') {
        return createXAIImageProvider(providerPath, {
          ...providerOptions,
          env: context.env,
        });
      }

      // Handle xai:video:<model> format for Grok Imagine video generation
      if (modelType === 'video') {
        return createXAIVideoProvider(providerPath, {
          ...providerOptions,
          env: context.env,
        });
      }

      // Handle xai:responses:<model> format for Agent Tools API
      if (modelType === 'responses') {
        return createXAIResponsesProvider(providerPath, {
          ...providerOptions,
          env: context.env,
        });
      }

      // Handle xai:voice:<model> format for Voice Agent API
      if (modelType === 'voice') {
        return createXAIVoiceProvider(providerPath, {
          ...providerOptions,
          env: context.env,
        });
      }

      const options = { ...providerOptions, env: context.env ?? providerOptions.env };
      if (modelType === 'chat') {
        return createXAIProvider(providerPath, options);
      }
      return createXAITextProvider(splits.slice(1).join(':'), options);
    },
  },
  {
    test: (providerPath: string) => providerPath === 'browser',
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      return new BrowserProvider(providerPath, providerOptions);
    },
  },
  {
    test: (providerPath: string) =>
      providerPath.startsWith('http:') ||
      providerPath.startsWith('https:') ||
      providerPath === 'http' ||
      providerPath === 'https',
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      return new HttpProvider(providerPath, providerOptions);
    },
  },
  {
    // An explicit socket URL can end in a module extension, even in its query.
    // Let the WebSocket factory handle it without changing bare module paths.
    test: (providerPath: string) =>
      !providerPath.startsWith('ws://') &&
      !providerPath.startsWith('wss://') &&
      isJavascriptFile(providerPath),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      context: LoadApiProviderContext,
    ) => {
      // Preserve the original path as the provider ID
      const providerId = providerOptions.id ?? providerPath;

      if (providerPath.startsWith('file://')) {
        providerPath = providerPath.slice('file://'.length);
      }
      // Load custom module
      const modulePath = path.isAbsolute(providerPath)
        ? providerPath
        : path.join(context.basePath || process.cwd(), providerPath);

      const CustomApiProvider = await importModule(modulePath);
      return new CustomApiProvider({ ...providerOptions, id: providerId });
    },
  },
  {
    test: (providerPath: string) =>
      providerPath.startsWith('jfrog:') || providerPath.startsWith('qwak:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const splits = providerPath.split(':');
      const modelName = splits.slice(1).join(':');
      return new JfrogMlChatCompletionProvider(modelName, providerOptions);
    },
  },
  {
    test: (providerPath: string) => providerPath === 'llama' || providerPath.startsWith('llama:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const modelName = providerPath.slice('llama:'.length);
      return new LlamaProvider(modelName, providerOptions);
    },
  },
  {
    test: (providerPath: string) => providerPath === 'mcp' || providerPath.startsWith('mcp:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const splits = providerPath.split(':');
      let config = {
        ...providerOptions.config,
        enabled: providerOptions.config?.enabled ?? true,
      };

      // Handle mcp:<server_name> format for server-specific configs
      if (splits.length > 1) {
        const serverName = splits[1];
        // User can configure specific server in the config
        config = {
          ...config,
          serverName,
        };
      }

      return new MCPProvider({
        config,
        id: providerOptions.id,
      });
    },
  },
  {
    test: (providerPath: string) => providerPath === 'promptfoo:manual-input',
    create: async (
      _providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      return new ManualInputProvider(providerOptions);
    },
  },
  {
    test: (providerPath: string) => providerPath === 'promptfoo:simulated-user',
    create: async (
      _providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      return new SimulatedUser(providerOptions);
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('promptfoo:model:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const modelName = modelNameFromProviderPath(providerPath, 2);
      return new PromptfooModelProvider(modelName, {
        ...providerOptions,
        model: modelName,
      });
    },
  },
  {
    test: (providerPath: string) => providerPath === 'sequence',
    create: async (
      _providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      return new SequenceProvider(providerOptions);
    },
  },
  {
    test: (providerPath: string) =>
      providerPath.startsWith('ws:') ||
      providerPath.startsWith('wss:') ||
      providerPath === 'websocket' ||
      providerPath === 'ws' ||
      providerPath === 'wss',
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      return new WebSocketProvider(providerPath, providerOptions);
    },
  },
  {
    test: (providerPath: string) =>
      providerPath.startsWith('huggingface:') || providerPath.startsWith('hf:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const splits = providerPath.split(':');
      if (splits.length < 3) {
        throw new Error(
          `Invalid Huggingface provider path: ${providerPath}. Use one of the following providers: huggingface:chat:<model name>, huggingface:text-generation:<model name>, huggingface:feature-extraction:<model name>, huggingface:text-classification:<model name>, huggingface:token-classification:<model name>, huggingface:sentence-similarity:<model name>`,
        );
      }
      const modelName = splits.slice(2).join(':');
      if (splits[1] === 'chat') {
        return new HuggingfaceChatCompletionProvider(modelName, providerOptions);
      }
      if (splits[1] === 'feature-extraction') {
        return new HuggingfaceFeatureExtractionProvider(modelName, providerOptions);
      }
      if (splits[1] === 'sentence-similarity') {
        return new HuggingfaceSentenceSimilarityProvider(modelName, providerOptions);
      }
      if (splits[1] === 'text-generation') {
        return new HuggingfaceTextGenerationProvider(modelName, providerOptions);
      }
      if (splits[1] === 'text-classification') {
        return new HuggingfaceTextClassificationProvider(modelName, providerOptions);
      }
      if (splits[1] === 'token-classification') {
        return new HuggingfaceTokenExtractionProvider(modelName, providerOptions);
      }
      throw new Error(
        `Invalid Huggingface provider path: ${providerPath}. Use one of the following providers: huggingface:chat:<model name>, huggingface:text-generation:<model name>, huggingface:feature-extraction:<model name>, huggingface:text-classification:<model name>, huggingface:token-classification:<model name>, huggingface:sentence-similarity:<model name>`,
      );
    },
  },
  {
    test: (providerPath: string) =>
      providerPath.startsWith('transformers:') || providerPath.startsWith('transformers.js:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      // Validate dependency is available early, before parsing config
      const { loadTransformers } = await import('./transformersAvailability');
      await loadTransformers();

      const splits = providerPath.split(':');
      if (splits.length < 3) {
        throw new Error(
          `Invalid Transformers.js provider path: ${providerPath}. ` +
            'Format: transformers:<task>:<model>\n' +
            'Supported tasks: feature-extraction, text-generation\n' +
            'Example: transformers:feature-extraction:Xenova/all-MiniLM-L6-v2',
        );
      }
      const taskType = splits[1];
      const modelName = splits.slice(2).join(':');

      switch (taskType) {
        case 'feature-extraction':
        case 'embeddings':
          return new TransformersEmbeddingProvider(modelName, providerOptions);
        case 'text-generation':
          return new TransformersTextGenerationProvider(modelName, providerOptions);
        default:
          throw new Error(
            `Unsupported Transformers.js task type: ${taskType}. ` +
              'Supported tasks: feature-extraction (alias: embeddings), text-generation',
          );
      }
    },
  },
  {
    test: (providerPath: string) => providerPath === 'slack' || providerPath.startsWith('slack:'),
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const { SlackProvider } = await loadSlackProviderModule(() => import('./slack'));

      // Handle plain 'slack' format
      if (providerPath === 'slack') {
        return new SlackProvider(providerOptions);
      }

      // Handle slack:* formats
      const splits = providerPath.split(':');

      if (splits.length < 2) {
        throw new Error(
          'Invalid Slack provider path. Use slack:<channel_id> or slack:channel:<channel_id>',
        );
      }

      // Handle slack:C0123ABCDEF format
      if (splits.length === 2) {
        return new SlackProvider({
          ...providerOptions,
          config: {
            ...providerOptions.config,
            channel: splits[1],
          },
        });
      }

      // Handle slack:channel:C0123ABCDEF or slack:user:U0123ABCDEF format
      const targetType = splits[1];
      const targetId = splits.slice(2).join(':');

      if (targetType === 'channel' || targetType === 'user') {
        return new SlackProvider({
          ...providerOptions,
          config: {
            ...providerOptions.config,
            channel: targetId,
          },
        });
      } else {
        throw new Error(`Invalid Slack target type: ${targetType}. Use 'channel' or 'user'`);
      }
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('snowflake:'),
    create: async (providerPath: string, providerOptions: ProviderOptions) => {
      return createSnowflakeProvider(providerPath, providerOptions);
    },
  },
];

function isRedteamProviderPath(providerPath: string): boolean {
  return (
    providerPath === 'agentic:memory-poisoning' || providerPath.startsWith('promptfoo:redteam:')
  );
}

function isAwsProviderPath(providerPath: string): boolean {
  return (
    providerPath.startsWith('bedrock:') ||
    providerPath.startsWith('bedrock-agent:') ||
    providerPath.startsWith('sagemaker:')
  );
}

function isGoogleProviderPath(providerPath: string): boolean {
  return (
    providerPath.startsWith('vertex:') ||
    providerPath.startsWith('google:') ||
    providerPath.startsWith('palm:')
  );
}

const providerFamilies: ProviderFamily[] = [
  {
    canHandle: (value) => /^(cerebras|envoy|litellm|novita|nscale|togetherai):/.test(value),
    factories: async () => {
      const { getCompatibleProviderFactories } = await import('./families/compatible');
      return getCompatibleProviderFactories((path, providerOptions, context) =>
        mergeProviderEnv(
          { id: path, config: providerOptions.config },
          context.env,
          providerOptions.env,
        ),
      );
    },
  },
  {
    canHandle: isAwsProviderPath,
    factories: async () => {
      const { awsProviderFactories } = await import('./families/aws');
      return awsProviderFactories;
    },
  },
  {
    canHandle: isGoogleProviderPath,
    factories: async () => {
      const { googleProviderFactories } = await import('./families/google');
      return googleProviderFactories;
    },
  },
  {
    canHandle: isRedteamProviderPath,
    factories: async () => {
      const { redteamProviderFactories } = await import('../redteam/providers/registry');
      return redteamProviderFactories;
    },
  },
];

export async function getProviderFactories(
  providerPath: string,
): Promise<readonly ProviderFactory[]> {
  const matchingFamilies = providerFamilies.filter((family) => family.canHandle(providerPath));

  // Hot path: return the module-scoped providerMap directly for the common
  // no-family-match case instead of copying ~100 entries into a fresh array.
  // The return type is readonly so callers cannot mutate the shared array.
  if (matchingFamilies.length === 0) {
    return providerMap;
  }

  // Wrap each family load so a broken dynamic import (renamed file, circular
  // cycle, downstream ESM resolution error) surfaces with the requested
  // providerPath and the family boundary identified — without this, a
  // regression in the lazy-load path looks like a raw ERR_MODULE_NOT_FOUND
  // pointing at an internal file with no connection to the user's config.
  //
  // `cause` is assigned as a property rather than passed through the
  // two-argument Error constructor so this file type-checks under both the
  // root (ES2022) and the app (ES2020) tsconfig libs — the app build pulls
  // backend files in via path aliases and the ES2020 lib does not declare
  // the two-argument Error overload.
  const extraFactorySets = await Promise.all(
    matchingFamilies.map(async (family) => {
      try {
        return await family.factories();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const wrapped = new Error(
          `Failed to load provider family for '${providerPath}': ${message}`,
        );
        if (err instanceof Error) {
          (wrapped as Error & { cause?: unknown }).cause = err;
        }
        throw wrapped;
      }
    }),
  );
  // Family factories take precedence over the module-scoped providerMap so a
  // provider ID a family claims (bedrock:/bedrock-agent:/sagemaker:,
  // vertex:/google:/palm:, redteam) is not first intercepted by a broader
  // providerMap entry — notably the generic JS/TS-file factory
  // (`isJavascriptFile`), which is a prefix-agnostic suffix match and would
  // otherwise hijack any such path whose final segment ends in
  // .js/.cjs/.mjs/.ts/.cts/.mts and try to load it as a custom module. Each
  // family is gated by `canHandle`, and the family prefixes are disjoint from
  // one another and from every concrete providerMap prefix, so prepending only
  // changes precedence against that file-suffix catch-all — which is the bug we
  // are fixing — and is otherwise order-neutral.
  return [...extraFactorySets.flat(), ...providerMap];
}

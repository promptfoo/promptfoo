import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import { AwsBedrockConverseProvider } from '../bedrock/converse';
import { AwsBedrockCompletionProvider, AwsBedrockEmbeddingProvider } from '../bedrock/index';
import {
  assertBedrockModelRoute,
  getBedrockTextRoute,
  isBedrockAnthropicMessagesModel,
  isRejectedPrefixedGrokId,
  isRejectedPrefixedMythosId,
  requiresBedrockAnthropicMessagesModel,
} from '../bedrock/routing';

import type { ProviderFactory } from '../registryTypes';

const NOVA_SONIC_MODEL_IDS = new Set([
  'amazon.nova-sonic-v1:0',
  'amazon.nova-2-sonic-v1:0',
  'amazon.nova-2-5-sonic',
]);

function isUnsupportedNovaSonicGeoId(modelName: string): boolean {
  return /^[^.]+\.amazon\.nova(?:-sonic-v1:0|-2-sonic-v1:0|-2-5-sonic)$/.test(modelName);
}

// Smithy merges both files into a profile. Match its home-directory handling,
// including AWS_CONFIG_FILE=~/... and AWS_SHARED_CREDENTIALS_FILE=~/....
async function hasSharedProfileFile(): Promise<boolean> {
  const { HOME, USERPROFILE, HOMEPATH, HOMEDRIVE = `C:${path.sep}` } = process.env;
  const home = HOME || USERPROFILE || (HOMEPATH ? HOMEDRIVE + HOMEPATH : homedir());
  for (const file of [
    process.env.AWS_CONFIG_FILE || '~/.aws/config',
    process.env.AWS_SHARED_CREDENTIALS_FILE || '~/.aws/credentials',
  ]) {
    try {
      await access(file.startsWith('~/') ? path.join(home, file.slice(2)) : file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return true;
      }
    }
  }
  return false;
}

// Use the native client's endpoint selector so AWS_PROFILE, services sections and
// ignore_configured_endpoint_urls have the same precedence as an InvokeModel call.
// Pin defaults to avoid metadata discovery. No credentials or request are needed.
async function hasConfiguredRuntimeEndpoint(): Promise<boolean> {
  if (process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS === 'true') {
    return false;
  }
  // API key users without an AWS profile do not need the optional Runtime SDK.
  if (!(await hasSharedProfileFile())) {
    return Boolean(process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME || process.env.AWS_ENDPOINT_URL);
  }
  const unavailable =
    'Cannot verify the AWS Runtime endpoint for automatic Mantle routing. ' +
    'Install @aws-sdk/client-bedrock-runtime or select an explicit Bedrock HTTP route.';
  const { BedrockRuntimeClient } = await import('@aws-sdk/client-bedrock-runtime').catch(() => {
    throw new Error(unavailable);
  });
  const client = new BedrockRuntimeClient({ region: 'us-east-1', defaultsMode: 'standard' });
  try {
    // Fail closed if an SDK version does not expose its configured endpoint selector.
    const resolveEndpoint = client.config.serviceConfiguredEndpoint;
    if (!resolveEndpoint) {
      throw new Error(unavailable);
    }
    return Boolean(await resolveEndpoint());
  } finally {
    client.destroy();
  }
}

const AGENTCORE_PREFIX = /^bedrock[-:]agentcore:/;

export const awsProviderFactories: ProviderFactory[] = [
  {
    // Precedes `bedrock:`, which would otherwise claim the `bedrock:agentcore:` alias.
    test: (providerPath: string) => AGENTCORE_PREFIX.test(providerPath),
    create: async (providerPath, providerOptions) => {
      const { AwsBedrockAgentCoreProvider } = await import('../bedrock/agentcore');
      return new AwsBedrockAgentCoreProvider(
        providerPath.replace(AGENTCORE_PREFIX, ''),
        providerOptions,
      );
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('bedrock:'),
    create: async (providerPath, providerOptions) => {
      const splits = providerPath.split(':');
      const modelType = splits[1];
      const modelName = splits.slice(2).join(':');
      const textRoute = getBedrockTextRoute(providerPath);
      const httpOptions = { ...providerOptions, id: providerOptions.id ?? providerPath };

      if (modelType === 'runtime') {
        if (!textRoute?.modelId) {
          throw new Error(
            'Use bedrock:runtime:chat:<model-id> or bedrock:runtime:responses:<model-id>.',
          );
        }
        const { apiMode, modelId } = textRoute;
        assertBedrockModelRoute(apiMode, providerOptions.config?.passthrough?.model ?? modelId);
        const { BedrockRuntimeChatProvider, BedrockRuntimeResponsesProvider } = await import(
          '../bedrock/runtimeOpenai'
        );
        const Provider =
          apiMode === 'runtime-chat' ? BedrockRuntimeChatProvider : BedrockRuntimeResponsesProvider;
        return new Provider(modelId, httpOptions);
      }

      if (textRoute && !providerOptions.config?.apiBaseUrl) {
        assertBedrockModelRoute(textRoute.apiMode, textRoute.modelId);
      }

      const isLegacyType = modelType === 'converse' || modelType === 'completion';
      const bareModelName = splits.slice(1).join(':');
      // These shorthands moved from the native SDK to Mantle. Its HTTP clients
      // cannot honor an AWS Runtime endpoint configured through the SDK.
      if (
        ['anthropic.claude-haiku-4-5', 'openai.gpt-oss-20b', 'openai.gpt-oss-120b'].includes(
          bareModelName,
        ) &&
        !providerOptions.config?.apiBaseUrl &&
        (await hasConfiguredRuntimeEndpoint())
      ) {
        throw new Error(
          'Automatic Bedrock Mantle routing cannot use the configured AWS Runtime endpoint. ' +
            'Choose a Runtime model ID or explicitly select a compatible Mantle provider or apiBaseUrl.',
        );
      }
      if (textRoute && (bareModelName === 'xai.grok-4.7' || modelName === 'xai.grok-4.7')) {
        throw new Error(
          'Grok 4.7 requires a Bedrock Runtime inference profile. Use ' +
            '"bedrock:converse:us.xai.grok-4.7" or "bedrock:converse:global.xai.grok-4.7" ' +
            'with AWS credentials in a supported region.',
        );
      }
      const novaSonicSubtype =
        modelType === 'nova-sonic'
          ? { expectedModel: 'amazon.nova-sonic-v1:0', name: 'nova-sonic' }
          : modelType === 'nova-2-sonic'
            ? { expectedModel: 'amazon.nova-2-sonic-v1:0', name: 'nova-2-sonic' }
            : modelType === 'nova-2-5-sonic'
              ? { expectedModel: 'amazon.nova-2-5-sonic', name: 'nova-2-5-sonic' }
              : undefined;

      if (novaSonicSubtype && modelName) {
        if (!NOVA_SONIC_MODEL_IDS.has(modelName)) {
          throw new Error(
            `Amazon Bedrock model "${modelName}" is an unsupported Nova Sonic model ID. ` +
              `Use "bedrock:${novaSonicSubtype.name}:${novaSonicSubtype.expectedModel}".`,
          );
        }
        if (modelName !== novaSonicSubtype.expectedModel) {
          throw new Error(
            `Amazon Bedrock model "${modelName}" does not match provider subtype ` +
              `"${novaSonicSubtype.name}". Use ` +
              `"bedrock:${novaSonicSubtype.name}:${novaSonicSubtype.expectedModel}".`,
          );
        }
      }

      const requestedNovaSonicModel =
        novaSonicSubtype && !modelName
          ? novaSonicSubtype.expectedModel
          : NOVA_SONIC_MODEL_IDS.has(bareModelName)
            ? bareModelName
            : novaSonicSubtype && NOVA_SONIC_MODEL_IDS.has(modelName)
              ? modelName
              : undefined;
      if (isUnsupportedNovaSonicGeoId(bareModelName) || isUnsupportedNovaSonicGeoId(modelName)) {
        const rejectedModel = isUnsupportedNovaSonicGeoId(bareModelName)
          ? bareModelName
          : modelName;
        const unprefixedModel = rejectedModel.replace(/^[^.]+\./, '');
        throw new Error(
          `Amazon Bedrock model "${rejectedModel}" does not support geo inference IDs. ` +
            `Use the bare "bedrock:${unprefixedModel}" model ID in a supported region.`,
        );
      }
      if (isLegacyType && NOVA_SONIC_MODEL_IDS.has(modelName)) {
        throw new Error(
          `Amazon Bedrock model "${modelName}" supports only InvokeModelWithBidirectionalStream, ` +
            'not Converse or InvokeModel. Use its bare bedrock model ID.',
        );
      }
      if (requestedNovaSonicModel) {
        const { NovaSonicProvider } = await import('../bedrock/nova-sonic');
        return new NovaSonicProvider(requestedNovaSonicModel, providerOptions);
      }

      // Mythos is available only through Bedrock's Anthropic-compatible Messages endpoint.
      // Fable and Opus also support that endpoint when explicitly selected, while their bare
      // forms continue through Bedrock Runtime below.
      const bareOrLegacyModel =
        splits.length === 2 || isLegacyType ? textRoute?.modelId : undefined;
      const anthropicModel = modelType === 'messages' ? modelName : bareOrLegacyModel;
      if (anthropicModel && isRejectedPrefixedMythosId(anthropicModel)) {
        throw new Error(
          `Amazon Bedrock model "${anthropicModel}" is not a valid Mythos model ID. ` +
            `Use "bedrock:anthropic.claude-mythos-5"; Mythos does not support geo or global inference IDs.`,
        );
      }
      if (anthropicModel) {
        if (requiresBedrockAnthropicMessagesModel(anthropicModel) && isLegacyType) {
          throw new Error(
            `Amazon Bedrock model "${anthropicModel}" uses the Anthropic Messages API, not ` +
              `${modelType === 'converse' ? 'Converse' : 'InvokeModel'}. Use ` +
              `"bedrock:${anthropicModel}" or "bedrock:messages:${anthropicModel}".`,
          );
        }
        if (isBedrockAnthropicMessagesModel(anthropicModel) && textRoute?.apiMode === 'messages') {
          const { createBedrockAnthropicMessagesProvider } = await import(
            '../bedrock/anthropicMessages'
          );
          return createBedrockAnthropicMessagesProvider(anthropicModel, httpOptions);
        }
      }
      if (modelType === 'messages') {
        throw new Error(
          `Amazon Bedrock model "${modelName}" is not supported by the Anthropic Messages ` +
            `provider. Check the AWS model card for the Runtime inference profile ID or the bare Mantle ID.`,
        );
      }

      // Prefixed Grok ids are never mantle ids — the mantle endpoint 404s on them. Most are
      // simply invalid, but supported Grok Runtime profiles use InvokeModel or Converse.
      // An explicit `bedrock:mantle:` request is rejected either way.
      const routedGrokModel = modelType === 'mantle' ? modelName : bareOrLegacyModel;
      if (routedGrokModel && isRejectedPrefixedGrokId(routedGrokModel, modelType === 'mantle')) {
        throw new Error(
          `Amazon Bedrock model "${routedGrokModel}" is not a valid Grok mantle id. Use the bare ` +
            `"bedrock:xai.grok-4.3" id for mantle-served Grok models, or an inference profile ` +
            `such as "bedrock:converse:us.xai.grok-4.6" or "bedrock:converse:us.xai.grok-4.7" ` +
            `for Grok models Bedrock serves natively.`,
        );
      }
      if (textRoute?.apiMode === 'responses') {
        if (!textRoute.modelId) {
          throw new Error(
            'Amazon Bedrock Responses providers require a model id. Use ' +
              'bedrock:responses:<model-id>, for example ' +
              'bedrock:responses:openai.gpt-oss-120b.',
          );
        }
        const { createBedrockOpenAiResponsesProvider } = await import('../bedrock/openaiResponses');
        return createBedrockOpenAiResponsesProvider(textRoute.modelId, httpOptions);
      }
      // Handle the OpenAI-compatible Chat Completions API on the mantle endpoint
      // (`bedrock:mantle:<id>`). Mantle uses its own model namespace, independent of
      // whether Runtime also offers the model through another API.
      if (modelType === 'mantle') {
        const { createBedrockMantleChatProvider } = await import('../bedrock/mantleChat');
        return createBedrockMantleChatProvider(modelName, httpOptions);
      }

      // Handle Converse API
      if (modelType === 'converse') {
        // This route builds the provider directly, so it never reaches getHandlerForModel —
        // check retirement here too, or a withdrawn model only fails at the remote API.
        const { assertBedrockModelIsAvailable } = await import('../bedrock/index');
        assertBedrockModelIsAvailable(modelName);
        return new AwsBedrockConverseProvider(modelName, providerOptions);
      }

      // Handle Luma Ray video model
      // Supports: bedrock:luma.ray-v2:0 or bedrock:video:luma.ray-v2:0
      // Note: Luma model IDs include version after colon (e.g., luma.ray-v2:0)
      if (modelType.includes('luma.ray') || modelName.includes('luma.ray')) {
        const { LumaRayVideoProvider } = await import('../bedrock/luma-ray');
        // For bedrock:video:luma.ray-v2:0 the id is already in modelName; for
        // bedrock:luma.ray-v2:0 reconstruct it from splits[1:] (modelType holds the
        // id, which is non-empty here since this branch required it to contain 'luma.ray').
        const videoModelName = modelName.includes('luma.ray')
          ? modelName
          : splits.slice(1).join(':');
        return new LumaRayVideoProvider(videoModelName, providerOptions);
      }

      if (modelType === 'video' && !modelName) {
        throw new Error(
          'The bedrock:video default, Amazon Nova Reel, has reached end of life. ' +
            'To evaluate Luma Ray 2, select bedrock:video:luma.ray-v2:0 and set region to us-west-2.',
        );
      }
      // Keep explicit Reel configurations available for privately extended deployments.
      if (
        modelType.includes('amazon.nova-reel') ||
        (modelType === 'video' && modelName.includes('amazon.nova-reel'))
      ) {
        const { NovaReelVideoProvider } = await import('../bedrock/nova-reel');
        return new NovaReelVideoProvider(
          modelType === 'video' ? modelName : bareModelName,
          providerOptions,
        );
      }

      // Handle Bedrock Agents
      if (modelType === 'agents') {
        const { AwsBedrockAgentsProvider } = await import('../bedrock/agents');
        return new AwsBedrockAgentsProvider(modelName, providerOptions);
      }

      if (modelType === 'completion') {
        // Backwards compatibility: `completion` used to be required
        return new AwsBedrockCompletionProvider(modelName, providerOptions);
      }
      if (modelType === 'embeddings' || modelType === 'embedding') {
        return new AwsBedrockEmbeddingProvider(modelName, providerOptions);
      }
      if (modelType === 'kb' || modelType === 'knowledge-base') {
        const { AwsBedrockKnowledgeBaseProvider } = await import('../bedrock/knowledgeBase');
        return new AwsBedrockKnowledgeBaseProvider(modelName, providerOptions);
      }
      // Reconstruct the full model name preserving the original format. Frontier OpenAI
      // models were already routed to the Responses provider near the top of this factory.
      const fullModelName = splits.slice(1).join(':');
      return new AwsBedrockCompletionProvider(fullModelName, providerOptions);
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('bedrock-agent:'),
    create: async (providerPath, providerOptions) => {
      const agentId = providerPath.substring('bedrock-agent:'.length);
      const { AwsBedrockAgentsProvider } = await import('../bedrock/agents');
      return new AwsBedrockAgentsProvider(agentId, providerOptions);
    },
  },
  {
    test: (providerPath: string) => providerPath.startsWith('sagemaker:'),
    create: async (providerPath, providerOptions) => {
      const splits = providerPath.split(':');
      const modelType = splits[1];
      const endpointName = splits.slice(2).join(':');

      // Dynamically import SageMaker provider
      const { SageMakerCompletionProvider, SageMakerEmbeddingProvider } = await import(
        '../sagemaker'
      );

      if (modelType === 'embedding' || modelType === 'embeddings') {
        return new SageMakerEmbeddingProvider(endpointName || modelType, providerOptions);
      }

      // Handle the 'sagemaker:<endpoint>' format (no model type specified)
      if (splits.length === 2) {
        return new SageMakerCompletionProvider(modelType, providerOptions);
      }

      return new SageMakerCompletionProvider(endpointName, {
        ...providerOptions,
        config: {
          ...providerOptions.config,
          modelType,
        },
      });
    },
  },
];

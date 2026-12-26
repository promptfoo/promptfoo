import { getVertexResponsesModel } from '../../contracts/providerConfig/vertexResponsesModel';
import {
  GEMINI_ROBOTICS_STANDARD_MODEL,
  getGoogleProviderRoute,
  NATIVE_GOOGLE_INTERACTIONS_MODELS,
} from '../constants';
import { isLiveOnlyModel } from '../google/liveModels';
import {
  GEMINI_FILE_TRANSCRIPTION_MODELS,
  GEMINI_LIVE_TRANSCRIPTION_MODELS,
} from '../google/transcription';

import type { ProviderFactory } from '../registryTypes';

const GEMINI_DECISION_MODEL = 'gemini-decision-1';

// Gemini managed agents (Deep Research, Antigravity) use the Interactions API `agent` field.
function isManagedAgentId(modelName: string): boolean {
  return modelName.startsWith('deep-research-') || modelName.startsWith('antigravity-');
}

function validateGoogleModelRoute(
  modelName: string,
  serviceType?: string,
  prefix = 'vertex',
): void {
  if (serviceType === 'responses' || (serviceType === undefined && modelName === 'responses')) {
    throw new Error(
      'For OpenAI on Google Cloud, use a supported ID such as vertex:gpt-6-luna or vertex:responses:<model> with Google OAuth credentials.',
    );
  }
  if (modelName === GEMINI_DECISION_MODEL) {
    throw new Error(
      `Model "${modelName}" requires the Gemini Decisions API. Use google:decisions:${modelName}.`,
    );
  }
  if (isManagedAgentId(modelName)) {
    throw new Error(
      `"${modelName}" is a Gemini managed agent. Use google:interactions:agent:${modelName}.`,
    );
  }
  if (isLiveOnlyModel(modelName) && serviceType !== 'live') {
    if (GEMINI_LIVE_TRANSCRIPTION_MODELS.has(modelName)) {
      throw new Error(
        `Model "${modelName}" requires google:live:${modelName} or vertex:live:${modelName}.`,
      );
    }
    throw new Error(
      `Model "${modelName}" requires the Gemini Live API. Use google:live:${modelName}.`,
    );
  }
  if (
    GEMINI_FILE_TRANSCRIPTION_MODELS.has(modelName) &&
    serviceType !== undefined &&
    serviceType !== (prefix === 'vertex' ? 'chat' : 'interactions')
  ) {
    throw new Error(`For file transcription, use ${prefix}:${modelName}.`);
  }
  if (
    modelName === GEMINI_ROBOTICS_STANDARD_MODEL &&
    serviceType !== undefined &&
    serviceType !== (prefix === 'vertex' ? 'chat' : 'interactions')
  ) {
    throw new Error(
      `Use ${prefix}:${modelName}. Vertex uses global GenerateContent and the Gemini Developer API uses Interactions.`,
    );
  }
}

// Every provider class is imported lazily inside its factory so that merely
// loading this family module (which happens on any `vertex:`/`google:`/`palm:`
// lookup) stays cheap: a given path pulls in only the provider it actually
// constructs, never the whole Google provider surface.
export const googleProviderFactories: ProviderFactory[] = [
  {
    test: (providerPath: string) => providerPath.startsWith('vertex:'),
    create: async (providerPath, providerOptions, context) => {
      const openAiModel = getVertexResponsesModel(providerPath, providerOptions.config?.model);
      if (openAiModel !== undefined) {
        const id = providerOptions.id ?? providerPath;
        const { VertexResponsesProvider } = await import('../google/responses');
        return new VertexResponsesProvider(openAiModel, {
          ...providerOptions,
          // A bare route is not a unique runtime identity. Preserve explicit aliases.
          id: id === 'vertex:responses' ? undefined : id,
        });
      }
      const splits = providerPath.split(':');
      const firstPart = splits[1];
      if (firstPart === 'decisions') {
        throw new Error(
          `The Gemini Decisions API requires the native Gemini API. Use google:decisions:${GEMINI_DECISION_MODEL}.`,
        );
      }
      if (firstPart === 'live') {
        const modelName = splits.slice(2).join(':');
        if (!modelName) {
          throw new Error('Missing model name. Use vertex:live:<model>.');
        }
        validateGoogleModelRoute(modelName, firstPart);
        const { VertexLiveProvider } = await import('../google/vertexLive');
        return new VertexLiveProvider(modelName, providerOptions);
      }
      if (firstPart === 'image') {
        const modelName = splits.slice(2).join(':');
        validateGoogleModelRoute(modelName, firstPart);
        throw new Error(
          'The promptfoo vertex: adapter does not implement Vertex image generation. ' +
            'Use google:image: only with a model supported by the native Gemini image API and native credentials.',
        );
      }
      const explicitServiceType = [
        'chat',
        'interactions',
        'video',
        'embedding',
        'embeddings',
      ].includes(firstPart)
        ? firstPart
        : undefined;
      const routedModelName = explicitServiceType
        ? splits.slice(2).join(':')
        : splits.slice(1).join(':');
      if (explicitServiceType === 'interactions' && routedModelName.startsWith('agent:')) {
        throw new Error(
          `Gemini managed agents are supported only through the Gemini API. Use google:interactions:${routedModelName}.`,
        );
      }
      validateGoogleModelRoute(routedModelName, explicitServiceType);
      const { PREFER_INTERACTIONS_MODELS, VERTEX_INTERACTIONS_MODELS } = await import(
        '../google/routing'
      );
      if (
        explicitServiceType === 'interactions' &&
        !VERTEX_INTERACTIONS_MODELS.has(routedModelName)
      ) {
        throw new Error(
          `The Vertex Interactions provider does not support model "${routedModelName}".`,
        );
      }
      const modelName =
        firstPart === 'chat' || firstPart === 'interactions'
          ? splits.slice(2).join(':')
          : splits.slice(1).join(':');
      if (
        explicitServiceType === 'interactions' ||
        modelName === 'gemini-omni-1.2-flash' ||
        modelName === 'gemini-omni-flash-preview' ||
        modelName === 'gemini-omni-1.1-flash-preview' ||
        modelName === GEMINI_ROBOTICS_STANDARD_MODEL
      ) {
        const Provider =
          modelName === GEMINI_ROBOTICS_STANDARD_MODEL
            ? (await import('../google/vertex')).VertexChatProvider
            : (await import('../google/interactions')).GoogleInteractionsProvider;
        return new Provider(modelName, {
          ...providerOptions,
          id:
            explicitServiceType === 'interactions'
              ? (providerOptions.id ?? providerPath)
              : providerPath,
          env: providerOptions.env ?? context.env,
          config: {
            ...(context.basePath && { basePath: context.basePath }),
            ...providerOptions.config,
            vertexai: true,
          },
        });
      }
      if (firstPart === 'video') {
        const { GoogleVideoProvider } = await import('../google/video');
        const modelName = splits.slice(2).join(':');
        return new GoogleVideoProvider(modelName, {
          ...providerOptions,
          id: providerPath,
          config: {
            ...(context.basePath && { basePath: context.basePath }),
            ...providerOptions.config,
            vertexai: true,
          },
        });
      }
      const { VertexChatProvider, VertexEmbeddingProvider } = await import('../google/vertex');
      if (firstPart === 'embedding' || firstPart === 'embeddings') {
        return new VertexEmbeddingProvider(splits.slice(2).join(':'), providerOptions);
      }
      const pinned = firstPart === 'chat';
      const pinnedId =
        pinned && PREFER_INTERACTIONS_MODELS.has(modelName) ? providerPath : undefined;
      return new VertexChatProvider(modelName, {
        ...providerOptions,
        id: providerOptions.id ?? pinnedId,
        preferInteractions: !pinned,
      });
    },
  },
  {
    test: (path) =>
      /^(?:google|palm):decisions(?:$|:)/.test(path) ||
      path === `google:${GEMINI_DECISION_MODEL}` ||
      path === `palm:${GEMINI_DECISION_MODEL}`,
    create: async (providerPath, providerOptions, context) => {
      const [prefix] = providerPath.split(':');
      const modelName = getGoogleProviderRoute(providerPath)!.modelName;
      if (modelName !== GEMINI_DECISION_MODEL) {
        throw new Error(
          `The Gemini Decisions API requires model "${GEMINI_DECISION_MODEL}". Use ${prefix}:decisions:${GEMINI_DECISION_MODEL}.`,
        );
      }
      const { GoogleDecisionsProvider } = await import('../google/decisions');
      return new GoogleDecisionsProvider(modelName, {
        ...providerOptions,
        id: providerOptions.id ?? providerPath,
        env: providerOptions.env ?? context.env,
      });
    },
  },
  {
    test: (path) => /^(?:google|palm):interactions:agent(?:$|:)/.test(path),
    create: async (providerPath, providerOptions, context) => {
      const [prefix, , , ...rest] = providerPath.split(':');
      const agentId = rest.join(':');
      if (!agentId) {
        throw new Error(`Missing agent ID. Use ${prefix}:interactions:agent:<agent-id>.`);
      }
      const { GoogleInteractionsAgentProvider } = await import('../google/interactionsAgent');
      return new GoogleInteractionsAgentProvider(agentId, {
        ...providerOptions,
        id: providerOptions.id ?? providerPath,
        env: providerOptions.env ?? context.env,
      });
    },
  },
  {
    test: (providerPath: string) =>
      providerPath.startsWith('google:') || providerPath.startsWith('palm:'),
    create: async (providerPath, providerOptions, context) => {
      const splits = providerPath.split(':');
      const route = getGoogleProviderRoute(providerPath)!;

      if (splits.length >= 3) {
        const serviceType = splits[1];
        const modelName = splits.slice(2).join(':');
        validateGoogleModelRoute(modelName, serviceType, splits[0]);

        if (serviceType === 'chat') {
          if (!modelName) {
            throw new Error(`Missing model name. Use ${splits[0]}:chat:<model>.`);
          }
          if (NATIVE_GOOGLE_INTERACTIONS_MODELS.has(modelName)) {
            throw new Error(
              `Model "${modelName}" requires Interactions. Use ${splits[0]}:${modelName}.`,
            );
          }
          const { AIStudioChatProvider } = await import('../google/ai.studio');
          return new AIStudioChatProvider(modelName, {
            ...providerOptions,
            id: providerOptions.id ?? providerPath,
          });
        }

        if (route.explicitService && route.api === 'interactions') {
          const { AI_STUDIO_INTERACTIONS_TEXT_MODELS } = await import('../google/routing');
          if (
            !NATIVE_GOOGLE_INTERACTIONS_MODELS.has(modelName) &&
            !AI_STUDIO_INTERACTIONS_TEXT_MODELS.has(modelName)
          ) {
            throw new Error(
              `The Gemini Interactions provider does not support model "${modelName}".`,
            );
          }
          const { GoogleInteractionsProvider } = await import('../google/interactions');
          return new GoogleInteractionsProvider(modelName, {
            ...providerOptions,
            id: providerOptions.id ?? providerPath,
            env: providerOptions.env ?? context.env,
            config: {
              ...(context.basePath && { basePath: context.basePath }),
              ...providerOptions.config,
              ...(modelName === 'gemini-omni-1.1-flash' && { vertexai: false }),
            },
          });
        } else if (route.explicitService && route.api === 'live') {
          // This is a Live API request
          const { GoogleLiveProvider } = await import('../google/live');
          return new GoogleLiveProvider(modelName, providerOptions);
        } else if (route.explicitService && route.api === 'image') {
          // This is an Imagen image generation request
          const { GoogleImageProvider } = await import('../google/image');
          return new GoogleImageProvider(modelName, providerOptions);
        } else if (route.explicitService && route.api === 'video') {
          // This is a Veo video generation request
          const { GoogleVideoProvider } = await import('../google/video');
          return new GoogleVideoProvider(modelName, {
            ...providerOptions,
            id: providerPath,
            config: {
              ...(context.basePath && { basePath: context.basePath }),
              ...providerOptions.config,
            },
          });
        } else if (route.explicitService && route.api === 'embedding') {
          if (!modelName) {
            throw new Error(
              `Missing model name for ${providerPath}. Use e.g. google:embedding:gemini-embedding-001.`,
            );
          }
          const { AIStudioEmbeddingProvider } = await import('../google/ai.studio');
          return new AIStudioEmbeddingProvider(modelName, providerOptions);
        }
      }

      // Default to regular Google API
      const modelName = route.modelName;
      validateGoogleModelRoute(modelName);

      if (route.api === 'interactions') {
        const { GoogleInteractionsProvider } = await import('../google/interactions');
        return new GoogleInteractionsProvider(modelName, {
          ...providerOptions,
          config: {
            ...providerOptions.config,
            ...(modelName === 'gemini-omni-1.1-flash' && { vertexai: false }),
          },
        });
      }

      // Check if this is a Gemini native image generation model. Dispatch is on
      // the '-image' substring (e.g., gemini-2.5-flash-image, gemini-3.1-flash-image,
      // gemini-3.1-flash-lite-image, gemini-3-pro-image).
      if (route.api === 'gemini-image') {
        const { GeminiImageProvider } = await import('../google/gemini-image');
        return new GeminiImageProvider(modelName, providerOptions);
      }

      const { AIStudioChatProvider } = await import('../google/ai.studio');
      return new AIStudioChatProvider(modelName, {
        ...providerOptions,
        preferInteractions: splits.length === 2,
      });
    },
  },
];

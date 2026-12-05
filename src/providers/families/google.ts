import type { ProviderFactory } from '../registryTypes';

const GEMINI_DECISION_MODEL = 'gemini-decision-1';
const GEMINI_ROBOTICS_STANDARD_MODEL = 'gemini-robotics-er-2-preview';
const NATIVE_INTERACTIONS_MODELS = new Set([
  'gemini-omni-flash-preview',
  'gemini-omni-1.1-flash',
  'gemini-3.5-transcribe',
  GEMINI_ROBOTICS_STANDARD_MODEL,
]);

// Chat models that also accept google:interactions: but default to generateContent.
const INTERACTIONS_OPT_IN_MODELS = new Set(['gemini-4-argon', 'gemini-4-hydrogen']);

// Gemini managed agents (Deep Research, Antigravity) use the Interactions API `agent` field.
function isManagedAgentId(modelName: string): boolean {
  return modelName.startsWith('deep-research-') || modelName.startsWith('antigravity-');
}

function isLiveOnlyModel(modelName: string): boolean {
  return (
    modelName === 'gemini-3.5-live-translate-preview' ||
    modelName === 'gemini-3.5-transcribe-live' ||
    modelName.startsWith('gemini-robotics-er-2-streaming-')
  );
}

function validateGoogleModelRoute(
  modelName: string,
  serviceType?: string,
  allowNativeInteractions = false,
): void {
  if (serviceType === 'responses' || (serviceType === undefined && modelName === 'responses')) {
    throw new Error(
      'OpenAI Responses on Google Cloud requires vertex:responses:<model> and Google OAuth credentials.',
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
    if (modelName === 'gemini-3.5-transcribe-live') {
      throw new Error(
        `Model "${modelName}" requires google:live:${modelName} or vertex:live:${modelName}.`,
      );
    }
    throw new Error(
      `Model "${modelName}" requires the Gemini Live API. Use google:live:${modelName}.`,
    );
  }
  if (
    modelName === GEMINI_ROBOTICS_STANDARD_MODEL &&
    serviceType !== undefined &&
    serviceType !== 'chat' &&
    !(allowNativeInteractions && serviceType === 'interactions')
  ) {
    throw new Error(
      `Model "${modelName}" uses the standard Gemini Interactions API. Use google:${modelName} or vertex:${modelName}.`,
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
      const splits = providerPath.split(':');
      const firstPart = splits[1];
      if (firstPart === 'responses') {
        const modelName =
          splits.length === 2 ? providerOptions.config?.model : splits.slice(2).join(':');
        const { VertexResponsesProvider } = await import('../google/responses');
        return new VertexResponsesProvider(modelName, {
          ...providerOptions,
          // A bare route is not a unique runtime identity. Preserve explicit aliases.
          id: providerOptions.id === 'vertex:responses' ? undefined : providerOptions.id,
        });
      }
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
      if (
        explicitServiceType === 'interactions' &&
        routedModelName === GEMINI_ROBOTICS_STANDARD_MODEL
      ) {
        throw new Error(
          'The Vertex Interactions provider does not support gemini-robotics-er-2-preview. ' +
            'For the documented Gemini API route, use google:interactions:gemini-robotics-er-2-preview ' +
            'with vertexai: false and Gemini API credentials.',
        );
      }
      validateGoogleModelRoute(routedModelName, explicitServiceType);
      if (
        explicitServiceType === 'interactions' &&
        !['gemini-omni-flash-preview', 'gemini-omni-1.1-flash-preview'].includes(routedModelName)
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
        modelName === 'gemini-omni-flash-preview' ||
        modelName === 'gemini-omni-1.1-flash-preview' ||
        modelName === 'gemini-robotics-er-2-preview'
      ) {
        const { GoogleInteractionsProvider } = await import('../google/interactions');
        return new GoogleInteractionsProvider(modelName, {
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
      if (firstPart === 'chat') {
        return new VertexChatProvider(splits.slice(2).join(':'), providerOptions);
      }
      if (firstPart === 'embedding' || firstPart === 'embeddings') {
        return new VertexEmbeddingProvider(splits.slice(2).join(':'), providerOptions);
      }
      // Default to chat provider
      return new VertexChatProvider(splits.slice(1).join(':'), providerOptions);
    },
  },
  {
    test: (path) =>
      /^(?:google|palm):decisions(?:$|:)/.test(path) ||
      path === `google:${GEMINI_DECISION_MODEL}` ||
      path === `palm:${GEMINI_DECISION_MODEL}`,
    create: async (providerPath, providerOptions, context) => {
      const [prefix, route, ...rest] = providerPath.split(':');
      const modelName = route === 'decisions' ? rest.join(':') : route;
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

      if (splits.length >= 3) {
        const serviceType = splits[1];
        const modelName = splits.slice(2).join(':');
        if (modelName === GEMINI_ROBOTICS_STANDARD_MODEL && serviceType === 'chat') {
          const providerPrefix = splits[0];
          throw new Error(
            `Model "${modelName}" uses the standard Gemini Interactions API and does not support ${providerPrefix}:chat:. Use ${providerPrefix}:${modelName}.`,
          );
        }
        if (modelName === 'gemini-3.5-transcribe' && serviceType !== 'interactions') {
          throw new Error(`For file transcription, use ${splits[0]}:${modelName}.`);
        }
        validateGoogleModelRoute(modelName, serviceType, true);

        if (serviceType === 'interactions') {
          if (
            !NATIVE_INTERACTIONS_MODELS.has(modelName) &&
            !INTERACTIONS_OPT_IN_MODELS.has(modelName)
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
        } else if (serviceType === 'live') {
          // This is a Live API request
          const { GoogleLiveProvider } = await import('../google/live');
          return new GoogleLiveProvider(modelName, providerOptions);
        } else if (serviceType === 'image') {
          // This is an Imagen image generation request
          const { GoogleImageProvider } = await import('../google/image');
          return new GoogleImageProvider(modelName, providerOptions);
        } else if (serviceType === 'video') {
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
        } else if (serviceType === 'embedding' || serviceType === 'embeddings') {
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
      const modelName = splits[1];
      validateGoogleModelRoute(modelName);

      if (NATIVE_INTERACTIONS_MODELS.has(modelName)) {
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
      if (modelName.includes('-image') || modelName === 'gemini-nano-banana-2.1') {
        const { GeminiImageProvider } = await import('../google/gemini-image');
        return new GeminiImageProvider(modelName, providerOptions);
      }

      const { AIStudioChatProvider } = await import('../google/ai.studio');
      return new AIStudioChatProvider(modelName, providerOptions);
    },
  },
];

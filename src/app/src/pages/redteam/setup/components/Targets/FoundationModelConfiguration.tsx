import React, { useEffect, useRef, useState } from 'react';

import { Button } from '@app/components/ui/button';
import { Input } from '@app/components/ui/input';
import { Label } from '@app/components/ui/label';
import { NumberInput } from '@app/components/ui/number-input';
import {
  type BedrockApiMode,
  getBedrockModelRouteError,
  getBedrockTextRoute,
  isBedrockAnthropicMessagesModel,
  isBedrockGptOssResponsesModel,
  isBedrockMantleResponsesModel,
  isBedrockOpenAiChatModel,
  isBedrockOpenAiResponsesModel,
  isRejectedPrefixedGrokId,
  isRejectedPrefixedMythosId,
} from '@promptfoo/providers/bedrock/routing';
import {
  getOpenAiTokenLimitField,
  OPENAI_SHORTHAND_TOKEN_LIMIT_FIELDS,
} from '@promptfoo/providers/constants';
import {
  DEFAULT_AZURE_TARGET_ID,
  DEFAULT_BEDROCK_TARGET_ID,
  DEFAULT_GOOGLE_TARGET_ID,
  DEFAULT_OPENAI_TARGET_ID,
  DEFAULT_VERTEX_TARGET_ID,
  OPENAI_TARGET_PLACEHOLDER,
  VERTEX_RESPONSES_PREFIX,
} from '../constants';
import { SetupSection } from '../SetupSection';
import BedrockAuthentication from './BedrockAuthentication';
import {
  getFoundationOpenAiTokenLimitField,
  getVertexEndpointField,
  getVertexTokenLimit,
  getVertexTokenRoute,
  hasNativeTokenLimitFallback,
  isAzureChatProviderId,
  isNativeModelIdPrefix,
  isVertexResponsesId,
  isVertexTextTarget,
  normalizeTokenLimitForTransfer,
  transferVertexTokenLimit,
  usesNativeGoogleTokenLimit,
  withVertexTokenLimit,
} from './helpers';
import ModelTokenLimitField from './ModelTokenLimitField';
import { getProviderEditorKind, getProviderEditorType, isModelProviderId } from './providerCatalog';

import type { ProviderOptions } from '../../types';

interface FoundationModelConfigurationProps {
  selectedTarget: ProviderOptions;
  updateCustomTarget: (field: string, value: unknown) => void;
  providerType: string;
  beforeModel?: React.ReactNode;
  tokenLimitField?: React.ReactNode | ((target: ProviderOptions) => React.ReactNode);
  /** Return true when the owning editor handles the ID change itself. */
  onModelIdChange?: (id: string) => boolean;
  onModelIdBlur?: () => void;
}

const BEDROCK_API_OPTIONS: { value: BedrockApiMode; label: string }[] = [
  { value: 'responses', label: 'Responses API (OpenAI Models)' },
  { value: 'invoke', label: 'InvokeModel' },
  { value: 'converse', label: 'Converse' },
  { value: 'chat', label: 'Chat Completions' },
  { value: 'messages', label: 'Anthropic Messages' },
  { value: 'runtime-chat', label: 'Chat Completions (Bedrock Runtime)' },
  { value: 'runtime-responses', label: 'Responses (Bedrock Runtime)' },
];

/** APIs that run client-side tools configured under config.mcp. */
function supportsBedrockMcp(apiMode?: BedrockApiMode): boolean {
  return (
    apiMode === 'converse' ||
    apiMode === 'chat' ||
    apiMode === 'runtime-chat' ||
    apiMode === 'messages'
  );
}

function resolveTokenLimit(
  mode?: BedrockApiMode,
  modelId = '',
  config?: ProviderOptions['config'],
  ownsNative = false,
  operation: 'edit' | 'switch' = 'edit',
) {
  const isVertexResponses = !mode && isVertexResponsesId(modelId);
  const isNative =
    !mode &&
    (usesNativeGoogleTokenLimit(modelId) ||
      (ownsNative && isVertexTextTarget(modelId) && !isVertexResponses));
  const route = mode ? undefined : getVertexTokenRoute(modelId, config);
  const providerField = isNative
    ? route === 'claude'
      ? 'max_tokens'
      : 'maxOutputTokens'
    : getFoundationOpenAiTokenLimitField(route);
  const openAiField = mode ? undefined : getOpenAiTokenLimitField(modelId, config);
  if (
    !mode &&
    !openAiField &&
    modelId !== 'openai:chat' &&
    // Namespaced models belong to compatible gateways, not first-party shorthand.
    /^openai:(?:ft:|[^:/]+$)/.test(modelId)
  ) {
    // The server selects the endpoint for these IDs. Preserve imported caps when editing
    // and use the portable max_tokens alias when switching from another model.
    const fields = OPENAI_SHORTHAND_TOKEN_LIMIT_FIELDS;
    const source = fields.find((field) => config?.[field] !== undefined) ?? 'max_tokens';
    const key = operation === 'switch' ? 'max_tokens' : source;
    return { key, fields: [...fields], value: config?.[source], native: false };
  }
  const key =
    providerField ??
    (mode === 'responses' || mode === 'runtime-responses'
      ? 'max_output_tokens'
      : mode === 'runtime-chat' || (mode === 'invoke' && modelId.includes('openai.gpt-oss'))
        ? 'max_completion_tokens'
        : 'max_tokens');
  // Converse prefers its native camelCase field; the UI continues to write its supported alias.
  const fields =
    mode === 'converse'
      ? ['maxTokens', 'max_tokens']
      : providerField || key === 'max_completion_tokens'
        ? [key, 'max_tokens']
        : [key];
  // Match Converse's nullish fallback without changing explicit null on the other APIs.
  const source = fields.find((field) =>
    mode === 'converse' ? config?.[field] != null : config?.[field] !== undefined,
  );
  return {
    key,
    fields,
    native: ownsNative && isNative,
    value:
      isVertexResponses || isNative
        ? getVertexTokenLimit({ id: modelId, config: config ?? {} })
        : source === undefined
          ? undefined
          : config?.[source],
  };
}

const BEDROCK_API_HELP: Record<BedrockApiMode, string> = {
  invoke: 'Uses the model-specific InvokeModel API on Bedrock Runtime.',
  converse:
    'Uses the Bedrock Converse API on Bedrock Runtime, with native tool calling and MCP support.',
  responses: 'Uses the OpenAI-compatible Responses API.',
  chat: 'Uses the OpenAI-compatible Chat Completions API.',
  messages: 'Uses the Anthropic Messages API.',
  'runtime-chat':
    'Uses OpenAI-compatible Chat Completions on Bedrock Runtime with Runtime model IDs.',
  'runtime-responses':
    'Uses OpenAI-compatible Responses on Bedrock Runtime. For background inference, choose Mantle Responses.',
};

interface MCPServerConfig {
  name: string;
  command?: string;
  args?: string[];
  path?: string;
  url?: string;
}

const getBedrockModelFromId = (id?: string): string => {
  return getBedrockTextRoute(id || 'bedrock:')?.modelId ?? id ?? '';
};

const BEDROCK_GPT_SHORTHAND = /^gpt-(?:\d|oss-)/;

const buildBedrockProviderId = (apiMode: BedrockApiMode, modelId: string): string => {
  // Accept familiar GPT names in the editor; persist Bedrock's canonical namespace.
  // Do not guess namespaces for custom IDs, inference profiles, or ARNs.
  if (BEDROCK_GPT_SHORTHAND.test(modelId)) {
    modelId = `openai.${modelId}`;
  }
  if (apiMode === 'runtime-chat' || apiMode === 'runtime-responses') {
    modelId = modelId.replace(/^(openai\.gpt-oss-(?:20b|120b))$/, '$1-1:0');
    return `bedrock:runtime:${apiMode === 'runtime-chat' ? 'chat' : 'responses'}:${modelId}`;
  }
  if (apiMode === 'responses' || apiMode === 'chat') {
    const prefix = apiMode === 'chat' ? 'mantle' : 'responses';
    return `bedrock:${prefix}:${modelId.replace(/^(openai\.gpt-oss-(?:20b|120b))-1:0$/, '$1')}`;
  }
  if (apiMode === 'messages') {
    return `bedrock:messages:${modelId}`;
  }
  modelId = modelId.replace(/^(openai\.gpt-oss-(?:20b|120b))$/, '$1-1:0');
  return apiMode === 'converse' ? `bedrock:converse:${modelId}` : `bedrock:${modelId}`;
};

// Match the backend's model-family checks, not a regional availability catalog.
const getBedrockApiError = (apiMode: BedrockApiMode, modelId: string): string | undefined => {
  if (!modelId) {
    return 'Enter a model ID.';
  }
  const modelError = getBedrockModelRouteError(apiMode, modelId);
  if (modelError) {
    return modelError;
  }
  if (apiMode !== 'chat' && isRejectedPrefixedMythosId(modelId)) {
    return 'Mythos 5 requires the bare anthropic.claude-mythos-5 ID and Anthropic Messages API.';
  }
  if (
    (apiMode === 'invoke' || apiMode === 'converse' || apiMode === 'chat') &&
    isRejectedPrefixedGrokId(modelId, apiMode === 'chat')
  ) {
    return 'This Grok inference-profile ID is not supported by the selected API.';
  }
  if (
    apiMode === 'responses' &&
    !isBedrockMantleResponsesModel(modelId) &&
    !isBedrockGptOssResponsesModel(modelId)
  ) {
    return 'Responses requires a bare OpenAI frontier, Gemma 4 or Grok ID, or a GPT OSS ID without -1:0.';
  }
  if (apiMode === 'messages' && !isBedrockAnthropicMessagesModel(modelId)) {
    return 'This model ID is not supported by the Bedrock Anthropic Messages adapter.';
  }
  if (apiMode === 'invoke' || apiMode === 'converse') {
    if (isBedrockMantleResponsesModel(modelId)) {
      return 'This model uses the Responses API. Select Responses or enter a model for the selected API.';
    }
    if (getBedrockTextRoute(`bedrock:${modelId}`)?.apiMode === 'messages') {
      return 'Select Anthropic Messages or enter a Bedrock Runtime model ID.';
    }
  }
  if (
    apiMode === 'chat' &&
    isBedrockOpenAiResponsesModel(modelId) &&
    !isBedrockOpenAiChatModel(modelId)
  ) {
    return 'This OpenAI model requires the Responses API.';
  }
  return undefined;
};

const isModelLessOpenAiChat = (id?: string) => id === 'openai:chat' || id === 'openai:chat:';

const isServerConfigured = (server: MCPServerConfig): boolean =>
  Boolean(server.command || server.path || server.url);

const createDefaultMCPServer = (index: number): MCPServerConfig => ({
  name: `server-${index + 1}`,
  args: [],
});

const FoundationModelConfiguration = ({
  selectedTarget,
  updateCustomTarget,
  providerType,
  beforeModel,
  tokenLimitField,
  onModelIdChange,
  onModelIdBlur,
}: FoundationModelConfigurationProps) => {
  const isBedrock = providerType === 'bedrock';
  // VertexConfiguration owns native transitions when it supplies this callback.
  const ownsNative = !isBedrock && !onModelIdChange;
  const bedrockRoute = isBedrock ? getBedrockTextRoute(selectedTarget.id || 'bedrock:') : undefined;
  const [bedrockApiMode, setBedrockApiMode] = useState(bedrockRoute?.apiMode);
  const [modelDraft, setModelDraft] = useState({
    modelId: isBedrock ? getBedrockModelFromId(selectedTarget.id) : selectedTarget.id || '',
    providerId: selectedTarget.id || '',
  });
  const draftTokenLimit = resolveTokenLimit(
    bedrockApiMode,
    modelDraft.providerId,
    selectedTarget.config,
    ownsNative,
  );
  const nativeDraftSource = draftTokenLimit.native;
  const draftEditorType = getProviderEditorType(modelDraft.providerId, selectedTarget.config);
  // Other known Foundation editors already own their visible normal field.
  // Retain that read context without reclassifying specialized provider routes.
  const normalDraftSource =
    !draftTokenLimit.native &&
    draftTokenLimit.key === 'max_tokens' &&
    draftTokenLimit.value !== undefined &&
    isModelProviderId(modelDraft.providerId) &&
    getProviderEditorKind(draftEditorType) === 'foundation' &&
    !['openai', 'google', 'bedrock'].includes(draftEditorType ?? '');
  const ordinaryOpenAiDraftSource =
    ownsNative &&
    modelDraft.providerId.startsWith('openai:') &&
    getVertexTokenRoute(modelDraft.providerId, selectedTarget.config) === 'max_tokens';
  const responsesDraftSource = ownsNative && isVertexResponsesId(modelDraft.providerId);
  const retainedDraftSource =
    ownsNative &&
    (getVertexTokenRoute(modelDraft.providerId, selectedTarget.config) !== undefined ||
      normalDraftSource);
  // A temporary ID must not select a dormant field as the source cap.
  const sourceId = retainedDraftSource ? modelDraft.providerId : selectedTarget.id;
  const {
    key: tokenLimitKey,
    fields: tokenLimitFields,
    value: tokenLimit,
    native: sourceIsNative,
  } = resolveTokenLimit(
    bedrockApiMode,
    getBedrockModelFromId(sourceId),
    selectedTarget.config,
    ownsNative,
  );
  const hasAlternateTokenLimit = tokenLimitFields.some(
    (field) => field !== tokenLimitKey && selectedTarget.config?.[field] !== undefined,
  );
  const tokenRoute = getVertexTokenRoute(selectedTarget.id, selectedTarget.config);
  const [editingHostId, setEditingHostId] = useState<string>();
  const endpointField = getVertexEndpointField(
    selectedTarget.id,
    selectedTarget.config,
    editingHostId,
  );
  const { apiHost, apiBaseUrl } = selectedTarget.config ?? {};
  const usesVertexEndpoint =
    selectedTarget.id?.startsWith('vertex:') ||
    (tokenRoute === 'interactions' && selectedTarget.config?.vertexai);
  const usesHostAlias =
    usesNativeGoogleTokenLimit(selectedTarget.id) || isVertexTextTarget(selectedTarget.id)
      ? apiHost && (!usesVertexEndpoint || !apiBaseUrl)
      : false;
  const hostUrl = /^https?:\/\//i.test(apiHost) ? apiHost : `https://${apiHost}`;
  const baseUrl = usesHostAlias ? hostUrl : apiBaseUrl;
  const lastEditedTarget = useRef<{ id: string; providerType: string } | undefined>(undefined);
  const isBedrockHttpApi =
    bedrockApiMode === 'responses' ||
    bedrockApiMode === 'runtime-responses' ||
    bedrockApiMode === 'chat' ||
    bedrockApiMode === 'messages' ||
    bedrockApiMode === 'runtime-chat';
  const isBedrockNativeApi = bedrockApiMode === 'invoke' || bedrockApiMode === 'converse';
  const { modelId } = modelDraft;
  const bedrockApiError =
    isBedrock && bedrockApiMode
      ? getBedrockApiError(bedrockApiMode, getBedrockModelFromId(modelDraft.providerId))
      : undefined;
  const [isAdvancedOpen, setIsAdvancedOpen] = useState(false);
  const [isMcpOpen, setIsMcpOpen] = useState(Boolean(selectedTarget.config?.mcp?.servers?.length));
  const [isBedrockSettingsOpen, setIsBedrockSettingsOpen] = useState(
    isBedrock &&
      Boolean(
        selectedTarget.config?.region ||
          selectedTarget.config?.profile ||
          selectedTarget.config?.apiKey ||
          selectedTarget.config?.accessKeyId ||
          selectedTarget.config?.secretAccessKey ||
          selectedTarget.config?.sessionToken ||
          selectedTarget.config?.apiKeyRequired === false,
      ),
  );

  useEffect(() => {
    // Parent echoes of our own edits must not replace the draft or re-infer the API
    // from a partially typed model ID. External target changes still rehydrate both.
    if (
      lastEditedTarget.current?.id === selectedTarget.id &&
      lastEditedTarget.current?.providerType === providerType
    ) {
      return;
    }
    lastEditedTarget.current = undefined;
    const route =
      providerType === 'bedrock' ? getBedrockTextRoute(selectedTarget.id || 'bedrock:') : undefined;
    setBedrockApiMode(route?.apiMode);
    setModelDraft({
      modelId:
        providerType === 'bedrock'
          ? getBedrockModelFromId(selectedTarget.id)
          : selectedTarget.id || '',
      providerId: selectedTarget.id || '',
    });
  }, [providerType, selectedTarget.id]);

  const handleModelIdChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const newId = e.target.value;
    if (onModelIdChange?.(newId)) {
      setModelDraft({ modelId: newId, providerId: newId });
      lastEditedTarget.current = { id: newId, providerType };
      return;
    }
    const providerId =
      isBedrock && bedrockApiMode ? buildBedrockProviderId(bedrockApiMode, newId) : newId;
    const route = getVertexTokenRoute(providerId, selectedTarget.config);
    setModelDraft({
      modelId: newId,
      providerId:
        retainedDraftSource &&
        (tokenLimit === undefined ||
          (route === undefined && !isAzureChatProviderId(providerId)) ||
          route === 'other' ||
          route === 'google-legacy' ||
          isModelLessOpenAiChat(providerId) ||
          (ordinaryOpenAiDraftSource && modelDraft.providerId.startsWith(providerId)))
          ? modelDraft.providerId
          : providerId,
    });
    updateProviderId(providerId);
  };

  const handleModelIdBlur = () => {
    if (
      retainedDraftSource &&
      modelDraft.providerId !== selectedTarget.id &&
      !(
        (nativeDraftSource || responsesDraftSource) &&
        (isNativeModelIdPrefix(modelDraft.providerId, selectedTarget.id) ||
          VERTEX_RESPONSES_PREFIX.startsWith(selectedTarget.id || ''))
      ) &&
      !(
        ordinaryOpenAiDraftSource &&
        modelDraft.providerId.startsWith(selectedTarget.id || '') &&
        getVertexTokenRoute(selectedTarget.id, selectedTarget.config) === undefined
      )
    ) {
      updateProviderId(selectedTarget.id || '', bedrockApiMode, true);
      setModelDraft({ ...modelDraft, providerId: selectedTarget.id || '' });
    }
    onModelIdBlur?.();
  };

  const updateTokenLimit = (key: string, value: unknown, fields = tokenLimitFields) => {
    const config = { ...selectedTarget.config };
    for (const field of fields) {
      delete config[field];
    }
    updateCustomTarget('config', { ...config, [key]: value });
  };

  const updateProviderId = (id: string, apiMode = bedrockApiMode, completeDraft = false) => {
    const destination = resolveTokenLimit(
      apiMode,
      getBedrockModelFromId(id),
      selectedTarget.config,
      ownsNative,
      'switch',
    );
    const destinationRoute = getVertexTokenRoute(id, selectedTarget.config);
    const destinationIsKnown = destinationRoute !== undefined || isAzureChatProviderId(id);
    const sourceTarget = { ...selectedTarget, id: sourceId || '' };
    // Typed external transitions already preserve an inactive native fallback.
    // Keep their normal-field cleanup, while reading the cap from its retained owner.
    const sourceFields =
      nativeDraftSource &&
      sourceId !== selectedTarget.id &&
      (getVertexTokenRoute(selectedTarget.id, selectedTarget.config) === undefined ||
        isModelLessOpenAiChat(selectedTarget.id)) &&
      destinationIsKnown &&
      !destination.native &&
      hasNativeTokenLimitFallback(sourceTarget)
        ? resolveTokenLimit(apiMode, selectedTarget.id, selectedTarget.config, ownsNative).fields
        : tokenLimitFields;
    const migrationFields = [...sourceFields, ...destination.fields];
    const hasCompetingLimit = migrationFields.some(
      (field) => field !== destination.key && selectedTarget.config?.[field] !== undefined,
    );
    const preserveConfiguredDestination =
      destination.value !== undefined &&
      (destinationRoute === 'google-legacy' ||
        (retainedDraftSource && tokenLimit === undefined) ||
        (!apiMode &&
          !retainedDraftSource &&
          selectedTarget.id?.startsWith('openai:') &&
          getVertexTokenRoute(selectedTarget.id, selectedTarget.config) === undefined &&
          tokenLimit == null));
    const fillsMissingNativeLimit =
      destination.native &&
      destination.value === undefined &&
      tokenLimit != null &&
      destinationRoute !== getVertexTokenRoute(sourceId, selectedTarget.config);
    // A Gemini passthrough may shadow a different nested cap that would
    // otherwise take precedence on the new Vertex adapter.
    if (
      ownsNative &&
      providerType === 'vertex' &&
      sourceIsNative &&
      destination.native &&
      getVertexTokenRoute(sourceId) === 'gemini' &&
      (destinationRoute === 'claude' || destinationRoute === 'llama') &&
      tokenLimit != null &&
      selectedTarget.config?.passthrough?.generationConfig
    ) {
      const config = withVertexTokenLimit(sourceTarget, undefined);
      updateCustomTarget(
        'config',
        withVertexTokenLimit({ ...selectedTarget, id, config }, tokenLimit),
      );
      lastEditedTarget.current = { id, providerType };
      updateCustomTarget('id', id);
      return;
    }
    // An uncapped source must not erase existing native destination settings.
    if (
      (tokenLimitKey !== destination.key || hasCompetingLimit || fillsMissingNativeLimit) &&
      !(
        retainedDraftSource &&
        !completeDraft &&
        (!destinationIsKnown ||
          destinationRoute === 'other' ||
          destinationRoute === 'google-legacy' ||
          isModelLessOpenAiChat(id) ||
          (ordinaryOpenAiDraftSource && modelDraft.providerId.startsWith(id)))
      ) &&
      !preserveConfiguredDestination &&
      !((destination.native || isVertexResponsesId(id)) && tokenLimit === undefined)
    ) {
      const transferLimit =
        sourceIsNative && tokenLimitKey !== destination.key
          ? normalizeTokenLimitForTransfer(tokenLimit)
          : tokenLimit;
      if (
        !apiMode &&
        !destinationIsKnown &&
        (sourceId?.startsWith('openai:') ||
          id.startsWith('openai:') ||
          (sourceIsNative && hasNativeTokenLimitFallback(sourceTarget)))
      ) {
        // Partial IDs can still need a retained alias or inactive native fallback.
        const config = transferVertexTokenLimit(selectedTarget, id, transferLimit);
        // Carry explicit null through partial IDs instead of activating a legacy fallback.
        updateCustomTarget(
          'config',
          tokenLimit === null ? { ...config, [destination.key]: null } : config,
        );
      } else if (destination.native) {
        const config = { ...selectedTarget.config };
        for (const field of migrationFields) {
          if (field !== destination.key) {
            delete config[field];
          }
        }
        updateCustomTarget(
          'config',
          withVertexTokenLimit({ ...selectedTarget, id, config }, transferLimit),
        );
      } else {
        updateTokenLimit(destination.key, transferLimit, migrationFields);
      }
    }
    lastEditedTarget.current = { id, providerType };
    updateCustomTarget('id', id);
  };

  const handleBedrockApiChange = (apiMode: BedrockApiMode) => {
    const id = buildBedrockProviderId(apiMode, modelId);
    const convertedModel = getBedrockModelFromId(id);
    setBedrockApiMode(apiMode);
    setModelDraft({
      modelId: modelId.startsWith('gpt-')
        ? convertedModel.replace(/^openai\./, '')
        : convertedModel,
      providerId: id,
    });
    updateProviderId(id, apiMode);
    // Only an explicit API switch removes MCP. Partially typed model IDs can
    // resolve to another API while the user's selected API is still unchanged.
    if (
      selectedTarget.config?.mcp !== undefined &&
      supportsBedrockMcp(bedrockApiMode) &&
      !supportsBedrockMcp(apiMode)
    ) {
      updateCustomTarget('mcp', undefined);
    }
  };

  const updateMCPServers = (servers: MCPServerConfig[]) => {
    const { mcp: _mcp, ...configWithoutMcp } = selectedTarget.config || {};

    if (servers.length === 0) {
      updateCustomTarget('config', configWithoutMcp);
      return;
    }

    // Only enable MCP once at least one server has a usable transport. An empty
    // `command` / `path` / `url` would cause `MCPClient.initialize()` to throw at
    // eval time; defer enabling until the user actually fills the fields in.
    const enabled = servers.some(isServerConfigured);

    updateCustomTarget('config', {
      ...selectedTarget.config,
      mcp: {
        ...selectedTarget.config?.mcp,
        enabled,
        servers,
      },
    });
  };

  const addMCPServer = () => {
    const servers = selectedTarget.config?.mcp?.servers || [];
    // Don't seed `command: ''`; an empty string would be persisted and later
    // fail validation. Leave the field undefined and let the input render empty.
    updateMCPServers([...servers, createDefaultMCPServer(servers.length)]);
    setIsMcpOpen(true);
  };

  const updateMCPServer = (
    index: number,
    field: keyof MCPServerConfig,
    value: string | string[] | undefined,
  ) => {
    const servers: MCPServerConfig[] = [...(selectedTarget.config?.mcp?.servers || [])];
    servers[index] = {
      ...servers[index],
      [field]: value,
    };
    updateMCPServers(servers);
  };

  const removeMCPServer = (index: number) => {
    const servers = (selectedTarget.config?.mcp?.servers || []).filter(
      (_server: MCPServerConfig, serverIndex: number) => serverIndex !== index,
    );
    updateMCPServers(servers);
  };

  const getProviderInfo = (type: string) => {
    const providerConfigs = {
      openai: {
        name: 'OpenAI',
        defaultModel: DEFAULT_OPENAI_TARGET_ID,
        placeholder: OPENAI_TARGET_PLACEHOLDER,
        docUrl: 'https://www.promptfoo.dev/docs/providers/openai',
        envVar: 'OPENAI_API_KEY',
      },
      anthropic: {
        name: 'Anthropic',
        defaultModel: 'anthropic:messages:claude-sonnet-5',
        placeholder: 'anthropic:messages:claude-opus-5-5, anthropic:messages:claude-sonnet-5-5',
        docUrl: 'https://www.promptfoo.dev/docs/providers/anthropic',
        envVar: 'ANTHROPIC_API_KEY',
      },
      google: {
        name: 'Google AI Studio',
        defaultModel: DEFAULT_GOOGLE_TARGET_ID,
        placeholder: `${DEFAULT_GOOGLE_TARGET_ID}, google:gemini-3.5-flash-lite`,
        docUrl: 'https://www.promptfoo.dev/docs/providers/google',
        envVar: 'GOOGLE_API_KEY | GEMINI_API_KEY | PALM_API_KEY',
      },
      vertex: {
        name: 'Google Vertex AI',
        defaultModel: DEFAULT_VERTEX_TARGET_ID,
        placeholder: `${DEFAULT_VERTEX_TARGET_ID}, vertex:gemini-3.5-flash-lite`,
        docUrl: 'https://www.promptfoo.dev/docs/providers/vertex',
        envVar: 'GOOGLE_APPLICATION_CREDENTIALS',
      },
      mistral: {
        name: 'Mistral AI',
        defaultModel: 'mistral:mistral-medium-3-5',
        placeholder: 'mistral:mistral-medium-3-5, mistral:mistral-large-latest',
        docUrl: 'https://www.promptfoo.dev/docs/providers/mistral',
        envVar: 'MISTRAL_API_KEY',
      },
      cohere: {
        name: 'Cohere',
        defaultModel: 'cohere:command-a-03-2025',
        placeholder: 'cohere:command-a-03-2025, cohere:command-r-plus-08-2024',
        docUrl: 'https://www.promptfoo.dev/docs/providers/cohere',
        envVar: 'COHERE_API_KEY',
      },
      groq: {
        name: 'Groq',
        defaultModel: 'groq:openai/gpt-oss-120b',
        placeholder: 'groq:openai/gpt-oss-120b, groq:openai/gpt-oss-20b',
        docUrl: 'https://www.promptfoo.dev/docs/providers/groq',
        envVar: 'GROQ_API_KEY',
      },
      deepseek: {
        name: 'DeepSeek',
        defaultModel: 'deepseek:deepseek-flash',
        placeholder: 'deepseek:deepseek-flash, deepseek:deepseek-v4-pro',
        docUrl: 'https://www.promptfoo.dev/docs/providers/deepseek',
        envVar: 'DEEPSEEK_API_KEY',
      },
      azure: {
        name: 'Azure OpenAI',
        defaultModel: DEFAULT_AZURE_TARGET_ID,
        placeholder: DEFAULT_AZURE_TARGET_ID,
        docUrl: 'https://www.promptfoo.dev/docs/providers/azure',
        envVar: 'AZURE_OPENAI_API_KEY',
        modelHelp:
          'Use azure:responses:<deployment> for Responses or azure:chat:<deployment> for Chat Completions. For a dated API version, set apiVersion in YAML.',
        endpointPlaceholder: 'https://your-resource.openai.azure.com',
        endpointHelp:
          'Enter your Azure resource URL or set AZURE_API_HOST on the Promptfoo server.',
      },
      bedrock: {
        name: 'AWS Bedrock',
        defaultModel: DEFAULT_BEDROCK_TARGET_ID,
        placeholder: 'gpt-6.2-sol',
        docUrl: 'https://www.promptfoo.dev/docs/providers/aws-bedrock',
        envVar: 'AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY',
        modelHelp: `Provider ID: ${selectedTarget.id || 'bedrock:<model>'}.`,
        endpointPlaceholder: 'Use the provider-selected Bedrock endpoint',
        endpointHelp:
          'Optional override for a trusted proxy or custom endpoint supporting the selected API. Bedrock credentials are sent to this URL.',
      },
      openrouter: {
        name: 'OpenRouter',
        defaultModel: 'openrouter:openai/gpt-6-sol',
        placeholder: 'openrouter:openai/gpt-6.2-sol, openrouter:anthropic/claude-opus-5.5',
        docUrl: 'https://www.promptfoo.dev/docs/providers/openrouter',
        envVar: 'OPENROUTER_API_KEY',
      },
    };

    const providerConfig = providerConfigs[type as keyof typeof providerConfigs] || {
      name: type.charAt(0).toUpperCase() + type.slice(1),
      defaultModel: `${type}:model`,
      placeholder: `${type}:model-name`,
      docUrl: 'https://www.promptfoo.dev/docs/providers',
      envVar: `${type.toUpperCase()}_API_KEY`,
    };
    return {
      modelHelp: 'Specify the model to use.',
      endpointPlaceholder: 'https://api.openai.com/v1',
      endpointHelp: 'For proxies, local models (Ollama, LMStudio), or custom API endpoints',
      ...providerConfig,
    };
  };

  const providerInfo = getProviderInfo(providerType);

  if (isBedrock && !bedrockApiMode) {
    return (
      <p className="mt-4 text-sm text-muted-foreground">
        This Bedrock provider uses a specialized API. Edit its configuration in the YAML editor.
      </p>
    );
  }

  return (
    <div className="mt-4">
      <h3 className="mb-4 text-lg font-semibold">{providerInfo.name} Configuration</h3>

      <div className="rounded-lg border border-border p-4">
        <div className="space-y-2">
          {beforeModel}
          {isBedrock && (
            <div className="mb-4 space-y-2">
              <Label htmlFor="bedrock-api-mode">
                Bedrock API <span className="text-destructive">*</span>
              </Label>
              <select
                id="bedrock-api-mode"
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background"
                value={bedrockApiMode}
                aria-describedby="bedrock-api-help"
                onChange={(e) => handleBedrockApiChange(e.target.value as BedrockApiMode)}
              >
                {BEDROCK_API_OPTIONS.map(({ value, label }) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <p id="bedrock-api-help" className="text-sm text-muted-foreground">
                {bedrockApiMode && BEDROCK_API_HELP[bedrockApiMode]}{' '}
                {isBedrockHttpApi &&
                  (selectedTarget.config?.apiBaseUrl
                    ? 'Uses your custom endpoint from Advanced Configuration.'
                    : bedrockApiMode?.startsWith('runtime-')
                      ? 'Promptfoo uses the Bedrock Runtime endpoint. You can configure a custom endpoint under Advanced Configuration.'
                      : bedrockApiMode === 'messages'
                        ? 'Promptfoo selects Bedrock Mantle or Runtime based on the model ID. You can configure a custom endpoint under Advanced Configuration.'
                        : 'Promptfoo defaults to the Bedrock Mantle endpoint. You can configure a custom endpoint under Advanced Configuration.')}
              </p>
            </div>
          )}

          <Label htmlFor="model-id">
            Model ID <span className="text-destructive">*</span>
          </Label>
          <Input
            id="model-id"
            value={modelId}
            onChange={handleModelIdChange}
            onBlur={handleModelIdBlur}
            placeholder={
              isBedrock &&
              (bedrockApiMode === 'runtime-responses' || bedrockApiMode === 'runtime-chat')
                ? 'us.openai.gpt-5.6-sol'
                : providerInfo.placeholder
            }
            aria-invalid={Boolean(bedrockApiError)}
            aria-describedby={
              isBedrock
                ? bedrockApiError
                  ? 'bedrock-model-help bedrock-model-error'
                  : 'bedrock-model-help'
                : undefined
            }
          />
          {isBedrock && (
            <p id="bedrock-model-help" className="text-sm text-muted-foreground">
              {bedrockApiMode === 'runtime-responses' || bedrockApiMode === 'runtime-chat' ? (
                <>
                  Enter a Runtime model ID or system inference profile. Amazon Ergo and closed
                  OpenAI GPT models require a profile such as <code>us.amazon.ergo-1.0</code> or{' '}
                  <code>global.openai.gpt-5.6-sol</code>.
                </>
              ) : (
                <>
                  Choose an API, then enter its model ID. GPT names such as <code>gpt-6.2-sol</code>{' '}
                  are saved with Bedrock's <code>openai.</code> prefix. Full Bedrock model IDs are
                  also accepted.
                </>
              )}
            </p>
          )}
          {bedrockApiError && (
            <p id="bedrock-model-error" role="alert" className="text-sm text-destructive">
              {bedrockApiError}
            </p>
          )}
          <p className="text-sm text-muted-foreground">
            {providerInfo.modelHelp} See{' '}
            <a
              href={providerInfo.docUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary hover:underline"
            >
              {providerInfo.name} documentation
            </a>{' '}
            for available models.
          </p>
        </div>

        {isBedrock && supportsBedrockMcp(bedrockApiMode) && (
          <SetupSection
            title="MCP Servers"
            description="Configure Model Context Protocol servers for Bedrock tool calling"
            isExpanded={isMcpOpen}
            onExpandedChange={setIsMcpOpen}
            className="mt-4"
          >
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Servers are saved under <code>config.mcp</code> and enabled when at least one server
                is configured.
              </p>
              <Button type="button" variant="outline" onClick={addMCPServer}>
                Add MCP Server
              </Button>

              {(selectedTarget.config?.mcp?.servers || []).map(
                (server: MCPServerConfig, index: number) => (
                  <div key={index} className="space-y-3 rounded-md border border-border p-4">
                    <div className="flex items-center justify-between gap-3">
                      <h4 className="font-medium">Server {index + 1}</h4>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => removeMCPServer(index)}
                      >
                        Remove
                      </Button>
                    </div>

                    <div className="grid gap-3 md:grid-cols-2">
                      <div className="space-y-2">
                        <Label htmlFor={`mcp-server-${index}-name`}>Name</Label>
                        <Input
                          id={`mcp-server-${index}-name`}
                          value={server.name || ''}
                          onChange={(e) => updateMCPServer(index, 'name', e.target.value)}
                        />
                      </div>

                      <div className="space-y-2">
                        <Label htmlFor={`mcp-server-${index}-command`}>Command</Label>
                        <Input
                          id={`mcp-server-${index}-command`}
                          value={server.command || ''}
                          onChange={(e) =>
                            updateMCPServer(index, 'command', e.target.value || undefined)
                          }
                          placeholder="npx"
                        />
                      </div>

                      <div className="space-y-2">
                        <Label htmlFor={`mcp-server-${index}-args`}>Args</Label>
                        <Input
                          id={`mcp-server-${index}-args`}
                          value={(server.args || []).join(', ')}
                          onChange={(e) =>
                            updateMCPServer(
                              index,
                              'args',
                              e.target.value
                                .split(',')
                                .map((arg) => arg.trim())
                                .filter(Boolean),
                            )
                          }
                          placeholder="-y, @modelcontextprotocol/server-filesystem"
                        />
                      </div>

                      <div className="space-y-2">
                        <Label htmlFor={`mcp-server-${index}-url`}>URL</Label>
                        <Input
                          id={`mcp-server-${index}-url`}
                          value={server.url || ''}
                          onChange={(e) =>
                            updateMCPServer(index, 'url', e.target.value || undefined)
                          }
                          placeholder="https://example.com/mcp"
                        />
                      </div>

                      <div className="space-y-2 md:col-span-2">
                        <Label htmlFor={`mcp-server-${index}-path`}>Path</Label>
                        <Input
                          id={`mcp-server-${index}-path`}
                          value={server.path || ''}
                          onChange={(e) =>
                            updateMCPServer(index, 'path', e.target.value || undefined)
                          }
                          placeholder="./mcp-server.js"
                        />
                      </div>
                    </div>
                  </div>
                ),
              )}
            </div>
          </SetupSection>
        )}

        {isBedrock && (
          <SetupSection
            title="Bedrock Settings"
            description="Configure the AWS region and authentication"
            isExpanded={isBedrockSettingsOpen}
            onExpandedChange={setIsBedrockSettingsOpen}
            className="mt-4"
          >
            <div className="grid gap-4">
              <div className="space-y-2">
                <Label htmlFor="bedrock-region">AWS Region</Label>
                <Input
                  id="bedrock-region"
                  value={selectedTarget.config?.region ?? ''}
                  onChange={(e) => updateCustomTarget('region', e.target.value || undefined)}
                  placeholder="Use environment or provider default"
                />
                <p className="text-sm text-muted-foreground">
                  {isBedrockHttpApi ? (
                    <>
                      Overrides <code>AWS_BEDROCK_REGION</code>, <code>AWS_REGION</code>, and{' '}
                      <code>AWS_DEFAULT_REGION</code>. When none is set, the provider uses its
                      model-specific default. Choose a region that supports your model and API.
                    </>
                  ) : (
                    <>
                      Overrides <code>AWS_BEDROCK_REGION</code>; otherwise defaults to{' '}
                      <code>us-east-1</code>. Choose a region that supports your model or inference
                      profile.
                    </>
                  )}
                </p>
              </div>

              <BedrockAuthentication
                config={selectedTarget.config ?? {}}
                isHttpApi={isBedrockHttpApi}
                updateCustomTarget={updateCustomTarget}
              />

              {isBedrockNativeApi && (
                <div className="space-y-2">
                  <Label htmlFor="bedrock-inference-model-type">Inference Model Type</Label>
                  <Input
                    id="bedrock-inference-model-type"
                    value={selectedTarget.config?.inferenceModelType ?? ''}
                    onChange={(e) =>
                      updateCustomTarget('inferenceModelType', e.target.value || undefined)
                    }
                    placeholder="claude, nova, llama, mistral, ..."
                  />
                  <p className="text-sm text-muted-foreground">
                    Required when the model ID is an Application Inference Profile ARN. Otherwise
                    inferred from the model ID.
                  </p>
                </div>
              )}
            </div>
          </SetupSection>
        )}

        <SetupSection
          title="Advanced Configuration"
          description="Model parameters and API settings"
          isExpanded={isAdvancedOpen}
          onExpandedChange={setIsAdvancedOpen}
          className="mt-4"
        >
          <div className="grid gap-4">
            {providerType === 'azure' && (
              <div className="space-y-2">
                <Label htmlFor="azure-model-name">Underlying model</Label>
                <Input
                  id="azure-model-name"
                  value={selectedTarget.config?.modelName ?? ''}
                  placeholder="gpt-6.2-sol"
                  onChange={(e) => updateCustomTarget('modelName', e.target.value || undefined)}
                />
                <p className="text-sm text-muted-foreground">
                  Set the model name when your Azure deployment uses a custom name so Promptfoo can
                  apply the model's request settings.
                </p>
              </div>
            )}
            <div className="space-y-2">
              <Label htmlFor="temperature">Temperature</Label>
              <NumberInput
                id="temperature"
                min={0}
                max={2}
                step={0.1}
                allowDecimals
                value={selectedTarget.config?.temperature}
                onChange={(v) => updateCustomTarget('temperature', v)}
              />
              <p className="text-sm text-muted-foreground">Controls randomness (0.0 to 2.0)</p>
            </div>

            {(typeof tokenLimitField === 'function'
              ? tokenLimitField(
                  retainedDraftSource
                    ? { ...selectedTarget, id: modelDraft.providerId }
                    : selectedTarget,
                )
              : tokenLimitField) ?? (
              <ModelTokenLimitField
                label={tokenLimitKey === 'max_output_tokens' ? 'Max Output Tokens' : 'Max Tokens'}
                min={isBedrock ? 0 : 1}
                value={tokenLimit}
                onChange={(value) => {
                  if (tokenRoute === 'claude') {
                    updateCustomTarget('config', withVertexTokenLimit(selectedTarget, value));
                  } else if (providerType === 'vertex' && value === undefined) {
                    updateCustomTarget('config', withVertexTokenLimit(selectedTarget, undefined));
                  } else if (value === undefined && !isBedrock) {
                    // A saved provider can reopen without its original Vertex editor context.
                    updateTokenLimit(tokenLimitKey, undefined, [
                      'max_tokens',
                      'max_completion_tokens',
                      'max_output_tokens',
                      'maxOutputTokens',
                    ]);
                  } else if (hasAlternateTokenLimit) {
                    updateTokenLimit(tokenLimitKey, value);
                  } else {
                    updateCustomTarget(tokenLimitKey, value);
                  }
                }}
              />
            )}

            <div className="space-y-2">
              <Label htmlFor="top-p">Top P</Label>
              <NumberInput
                id="top-p"
                min={0}
                max={1}
                step={0.01}
                allowDecimals
                value={selectedTarget.config?.top_p}
                onChange={(v) => updateCustomTarget('top_p', v)}
              />
              <p className="text-sm text-muted-foreground">
                Nucleus sampling parameter (0.0 to 1.0)
              </p>
            </div>

            {!isBedrock && (
              <div className="space-y-2">
                <Label htmlFor="api-key">API Key</Label>
                <Input
                  id="api-key"
                  type="password"
                  value={selectedTarget.config?.apiKey ?? ''}
                  onChange={(e) => updateCustomTarget('apiKey', e.target.value || undefined)}
                />
                <p className="text-sm text-muted-foreground">
                  Optional - defaults to {providerInfo.envVar} environment variable
                </p>
              </div>
            )}

            {endpointField === 'fixed' && (apiHost || apiBaseUrl) && (
              <div className="space-y-2">
                <p className="text-sm text-muted-foreground">
                  This model connects directly to Google Cloud. Remove the custom endpoint to
                  continue or select a model that supports it.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    const { apiBaseUrl: _url, apiHost: _host, ...config } = selectedTarget.config;
                    updateCustomTarget('config', config);
                  }}
                >
                  Remove custom endpoint
                </Button>
              </div>
            )}
            {endpointField === 'host' && (
              <div className="space-y-2">
                <Label htmlFor="vertex-api-host">API Host</Label>
                <Input
                  id="vertex-api-host"
                  value={selectedTarget.config?.apiHost ?? ''}
                  onFocus={() => setEditingHostId(selectedTarget.id)}
                  onBlur={() => setEditingHostId(undefined)}
                  onChange={(event) => {
                    const host = event.target.value
                      .trim()
                      .replace(/^https:\/\//i, '')
                      .replace(/([^:])\/+$/, '$1');
                    const { apiBaseUrl: _legacyUrl, ...config } = selectedTarget.config;
                    updateCustomTarget('config', { ...config, apiHost: host || undefined });
                  }}
                  placeholder="aiplatform.googleapis.com"
                  aria-describedby="vertex-api-host-help"
                />
                <p id="vertex-api-host-help" className="text-sm text-muted-foreground">
                  {selectedTarget.config?.apiBaseUrl && !selectedTarget.config?.apiHost
                    ? 'Enter the host from your saved API Base URL here to use it with Vertex AI.'
                    : 'Enter a hostname for a custom Vertex AI endpoint. Promptfoo connects over HTTPS and appends the API path.'}
                </p>
              </div>
            )}
            {endpointField === 'baseUrl' && (!isBedrock || isBedrockHttpApi) && (
              <div className="space-y-2">
                <Label htmlFor="api-base-url">API Base URL</Label>
                <Input
                  id="api-base-url"
                  type="url"
                  value={baseUrl ?? ''}
                  onChange={(e) => updateCustomTarget('apiBaseUrl', e.target.value || undefined)}
                  placeholder={providerInfo.endpointPlaceholder}
                />
                <p className="text-sm text-muted-foreground">{providerInfo.endpointHelp}</p>
              </div>
            )}
          </div>
        </SetupSection>
      </div>
    </div>
  );
};

export default FoundationModelConfiguration;

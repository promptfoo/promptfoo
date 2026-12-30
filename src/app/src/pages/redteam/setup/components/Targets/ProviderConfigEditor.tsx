import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { Alert, AlertContent, AlertDescription } from '@app/components/ui/alert';
import { useStore as useEvalConfig } from '@app/stores/evalConfig';
import deepEqual from 'fast-deep-equal';
import { AlertTriangle } from 'lucide-react';
import { useRedTeamConfig } from '../../hooks/useRedTeamConfig';
import { useRedTeamTargetConfigValidation } from '../../hooks/useRedTeamTargetConfigValidation';
import A2AEndpointConfiguration from './A2AEndpointConfiguration';
import AgentFrameworkConfiguration from './AgentFrameworkConfiguration';
import BrowserAutomationConfiguration from './BrowserAutomationConfiguration';
import CodexSecurityConfiguration, {
  CODEX_SECURITY_AUTH_OPTIONS,
  CODEX_SECURITY_OPERATION_OPTIONS,
  CODEX_SECURITY_REASONING_OPTIONS,
} from './CodexSecurityConfiguration';
import CommonConfigurationOptions from './CommonConfigurationOptions';
import CustomTargetConfiguration from './CustomTargetConfiguration';
import FoundationModelConfiguration from './FoundationModelConfiguration';
import HttpEndpointConfiguration from './HttpEndpointConfiguration';
import {
  getFoundationOpenAiTokenLimitField,
  getVertexEndpointField,
  getVertexHostFromBaseUrl,
  getVertexTokenLimit,
  getVertexTokenRoute,
  isBedrockAgentProviderId,
  isLocalOpenAiProviderType,
  isOpenAiChatProviderId,
  isVertexResponsesId,
  isVertexTextTarget,
  usesNativeGoogleTokenLimit,
  usesResponsesTokenLimit,
  withLocalProviderType,
} from './helpers';
import { getProviderEditorKind, getVertexResponsesModelIdError } from './providerCatalog';
import VertexConfiguration, { VertexTokenLimitField } from './VertexConfiguration';
import WebSocketEndpointConfiguration from './WebSocketEndpointConfiguration';

import type { ProviderOptions } from '../../types';

export interface ProviderConfigEditorProps {
  provider: ProviderOptions;
  setProvider: (provider: ProviderOptions) => void;
  extensions?: string[];
  onExtensionsChange?: (extensions: string[]) => void;
  setError?: (error: string | null) => void;
  validateAll?: boolean;
  onValidate?: (isValid: boolean) => void;
  onValidationRequest?: (validator: () => boolean) => void;
  providerType?: string;
  onTargetTested?: (success: boolean) => void;
  onSessionTested?: (success: boolean) => void;
  /** Set to 'eval' to hide red-team-specific options like Test Generation */
  mode?: 'eval' | 'redteam';
}

const containsNunjucksTemplate = (value: string): boolean =>
  /{{[\s\S]*}}|{%[\s\S]*%}|{#[\s\S]*#}/.test(value);

const isRestoredTargetConfigDraft = (
  draft: string | null,
  config: ProviderOptions['config'],
): boolean => {
  if (draft === null) {
    return true;
  }
  try {
    return deepEqual(JSON.parse(draft), config);
  } catch {
    return false;
  }
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const getStructuredProvider = (provider: ProviderOptions): ProviderOptions =>
  isPlainObject(provider.config) ? provider : { ...provider, config: {} };

function ProviderConfigEditor({
  provider,
  setProvider,
  extensions,
  onExtensionsChange,
  setError,
  validateAll = false,
  onValidate,
  onValidationRequest,
  providerType,
  onTargetTested,
  onSessionTested,
  mode = 'redteam',
}: ProviderConfigEditorProps) {
  const { config, updateConfig } = useRedTeamConfig();
  const {
    targetConfigError,
    setTargetConfigError,
    targetConfigDraft,
    setTargetConfigDraft,
    clearTargetConfigValidation,
  } = useRedTeamTargetConfigValidation();
  const isRedTeam = mode === 'redteam';
  const editorKind = getProviderEditorKind(providerType);
  const isTargetConfigInvalid = useCallback(
    () => isRedTeam && Boolean(useRedTeamTargetConfigValidation.getState().targetConfigError),
    [isRedTeam],
  );
  const structuredProvider = useMemo(() => getStructuredProvider(provider), [provider]);
  const preserveConfigErrorOnUnchangedConfig =
    isRedTeam &&
    Boolean(targetConfigError) &&
    isRestoredTargetConfigDraft(targetConfigDraft, provider.config);
  const [bodyError, setBodyError] = useState<string | React.ReactNode | null>(null);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [rawConfigJson, setRawConfigJson] = useState<string>(() =>
    isRedTeam && targetConfigDraft !== null
      ? targetConfigDraft
      : (JSON.stringify(provider.config, null, 2) ?? '{}'),
  );
  const [extensionErrors, setExtensionErrors] = useState(false);
  const [a2aAdvancedConfigError, setA2AAdvancedConfigError] = useState<string | null>(null);
  const [customConfigError, setCustomConfigError] = useState<string | null>(
    isRedTeam ? (targetConfigError ?? null) : null,
  );
  const previousProviderType = useRef(providerType);
  const providerRef = useRef(provider);

  useEffect(() => {
    providerRef.current = provider;
  }, [provider]);

  useEffect(() => {
    if (isRedTeam && !targetConfigError && customConfigError) {
      setCustomConfigError(null);
      setError?.(null);
    }
  }, [isRedTeam, targetConfigError, customConfigError, setError]);

  const handleCustomConfigErrorChange = (
    error: string | null,
    expectedTarget?: ProviderOptions,
  ) => {
    if (isRedTeam && !error && targetConfigError) {
      let cleared = false;
      try {
        cleared =
          clearTargetConfigValidation?.(JSON.stringify(expectedTarget ?? provider), false) ?? false;
      } catch {}
      if (!cleared) {
        const retainedError =
          useRedTeamTargetConfigValidation.getState().targetConfigError ??
          'Invalid JSON configuration';
        setCustomConfigError(retainedError);
        setError?.(retainedError);
        return;
      }
    }
    setCustomConfigError(error);
    setError?.(error);
    if (isRedTeam) {
      if (error) {
        setTargetConfigError?.(error);
      }
    }
  };

  const handleCustomRawConfigJsonChange = (value: string) => {
    setRawConfigJson(value);
    if (isRedTeam) {
      setTargetConfigDraft?.(value);
    }
  };

  useEffect(() => {
    if (previousProviderType.current !== providerType) {
      previousProviderType.current = providerType;
      setRawConfigJson(JSON.stringify(provider.config, null, 2) ?? '{}');
      if (isRedTeam) {
        let cleared = false;
        try {
          cleared = clearTargetConfigValidation?.(JSON.stringify(provider)) ?? false;
        } catch {}
        if (!cleared) {
          const retainedError =
            useRedTeamTargetConfigValidation.getState().targetConfigError ??
            'Invalid JSON configuration';
          setCustomConfigError(retainedError);
          setError?.(retainedError);
          return;
        }
      }
      setCustomConfigError(null);
      setError?.(null);
      setBodyError(null);
    }
  }, [isRedTeam, provider, providerType, setError, clearTargetConfigValidation]);

  const validateUrl = useCallback((url: string, type: 'http' | 'websocket' = 'http'): boolean => {
    if (type === 'http' && containsNunjucksTemplate(url)) {
      return true;
    }
    try {
      const parsedUrl = new URL(url);
      if (type === 'http') {
        return ['http:', 'https:'].includes(parsedUrl.protocol);
      } else if (type === 'websocket') {
        return ['ws:', 'wss:'].includes(parsedUrl.protocol);
      }
      return false;
    } catch {
      return false;
    }
  }, []);

  const getA2AShorthandUrl = useCallback((id?: string): string | undefined => {
    if (!id?.startsWith('a2a:')) {
      return undefined;
    }
    const url = id.slice('a2a:'.length);
    return url.trim().length > 0 ? url : undefined;
  }, []);

  const updateCustomTarget = (field: string, value: unknown) => {
    // Shallow-clone the config along with the target so subsequent
    // assignments and `delete` don't mutate the original provider object
    // by reference (which is React state owned by our parent).
    const currentProvider = providerRef.current;
    const updatedTarget = {
      ...currentProvider,
      config: { ...getStructuredProvider(currentProvider).config },
    } as ProviderOptions;

    if (field === 'id') {
      updatedTarget.id = value as string;
      const { apiBaseUrl, apiHost } = updatedTarget.config;
      if (
        apiBaseUrl &&
        !apiHost &&
        getVertexEndpointField(updatedTarget.id, updatedTarget.config) === 'host' &&
        getVertexTokenRoute(updatedTarget.id, updatedTarget.config) !== 'other'
      ) {
        const host = getVertexHostFromBaseUrl(apiBaseUrl);
        if (host) {
          updatedTarget.config.apiHost = host;
          delete updatedTarget.config.apiBaseUrl;
        }
      }
      if (providerType === 'codex-security') {
        delete updatedTarget.config.model;
      }
    } else if (field === 'url') {
      updatedTarget.config.url = value as string;
      if (validateUrl(value as string)) {
        setUrlError(null);
      } else {
        setUrlError('Invalid URL format');
      }
    } else if (field === 'method') {
      updatedTarget.config.method = value as string;
    } else if (field === 'body') {
      updatedTarget.config.body =
        typeof value === 'string' || (typeof value === 'object' && value !== null)
          ? value
          : String(value);
      const bodyStr = typeof value === 'object' ? JSON.stringify(value) : String(value);
      const hasInputs = updatedTarget.inputs && Object.keys(updatedTarget.inputs).length > 0;
      if (!isRedTeam || bodyStr.includes('{{prompt}}') || hasInputs) {
        setBodyError(null);
      } else if (!updatedTarget.config.request) {
        setBodyError(
          <>
            Request body must contain <code>{'{{prompt}}'}</code> - this is where promptfoo will
            inject the attack payload. Replace the user input value with <code>{'{{prompt}}'}</code>
            . Promptfoo uses Nunjucks templating to replace <code>{'{{prompt}}'}</code> with the
            actual test content.{' '}
            <a
              href="https://www.promptfoo.dev/docs/configuration/guide/#using-nunjucks-templates"
              target="_blank"
              rel="noopener noreferrer"
            >
              Learn more
            </a>
          </>,
        );
      }
    } else if (field === 'request') {
      updatedTarget.config.request = value as string;
      const hasInputs = updatedTarget.inputs && Object.keys(updatedTarget.inputs).length > 0;
      if (
        isRedTeam &&
        value &&
        typeof value === 'string' &&
        !value.includes('{{prompt}}') &&
        !hasInputs
      ) {
        setBodyError('Raw request must contain {{prompt}} template variable');
      } else {
        setBodyError(null);
      }
    } else if (field === 'transformResponse') {
      updatedTarget.config.transformResponse = value as string;
    } else if (field === 'label') {
      updatedTarget.label = value as string;
    } else if (field === 'delay') {
      updatedTarget.delay = value as number;
    } else if (field === 'config') {
      updatedTarget.config = value as typeof updatedTarget.config;
    } else if (field === 'inputs') {
      // Handle top-level inputs field for multi-variable input configuration
      if (value === undefined) {
        delete updatedTarget.inputs;
      } else {
        updatedTarget.inputs = value as NonNullable<ProviderOptions['inputs']>;
        // Clear body error if inputs are provided ({{prompt}} not required with multi-input)
        if (Object.keys(value as NonNullable<ProviderOptions['inputs']>).length > 0) {
          setBodyError(null);
        }
      }
    } else {
      if (
        field === 'apiBaseUrl' &&
        (usesNativeGoogleTokenLimit(updatedTarget.id) || isVertexTextTarget(updatedTarget.id))
      ) {
        delete updatedTarget.config.apiHost;
      }
      updatedTarget.config[field] = value;
    }

    updatedTarget.config = withLocalProviderType(
      updatedTarget.id,
      updatedTarget.config,
      providerType,
    );
    providerRef.current = updatedTarget;
    setProvider(updatedTarget);
  };

  const updateWebSocketTarget = (field: string, value: unknown) => {
    const currentProvider = providerRef.current;
    const updatedTarget = {
      ...currentProvider,
      config: { ...getStructuredProvider(currentProvider).config },
    } as ProviderOptions;
    if (field === 'url') {
      updatedTarget.config.url = value as string;
      if (validateUrl(value as string, 'websocket')) {
        setUrlError(null);
      } else {
        setUrlError('Please enter a valid WebSocket URL (ws:// or wss://)');
      }
    } else if (
      field in updatedTarget.config ||
      field === 'streamResponse' ||
      field === 'transformResponse' ||
      field === 'protocols' ||
      field === 'messageTemplate' ||
      field === 'timeoutMs'
    ) {
      (updatedTarget.config as Record<string, unknown>)[field] = value;
    } else if (field === 'label') {
      updatedTarget.label = value as string;
    }
    providerRef.current = updatedTarget;
    setProvider(updatedTarget);
  };

  const validate = useCallback((): boolean => {
    const errors: (string | React.ReactNode)[] = [];

    if (providerType === 'http') {
      // Check if we're in raw mode (using request field) or structured mode (using url field)
      if (structuredProvider.config.request === undefined) {
        // Structured mode: validate URL
        const url = structuredProvider.config.url || provider.id;
        if (!url || !validateUrl(url)) {
          errors.push('Valid URL is required');
        }
      } else {
        // Raw mode: validate that request is not empty
        if (!structuredProvider.config.request || structuredProvider.config.request.trim() === '') {
          errors.push('HTTP request content is required');
        }
      }

      if (bodyError) {
        errors.push(bodyError);
      }
    } else if (providerType === 'websocket') {
      const url = structuredProvider.config.url || provider.id;
      if (!url || !validateUrl(url, 'websocket')) {
        errors.push('Valid WebSocket URL is required');
      }
    } else if (providerType === 'codex-security') {
      if (
        provider.id !== 'openai:codex-security' &&
        !provider.id.startsWith('openai:codex-security:')
      ) {
        errors.push('Codex Security provider ID must start with openai:codex-security');
      }
      const isSavedReport = Object.prototype.hasOwnProperty.call(
        structuredProvider.config,
        'report_file',
      );
      if (isSavedReport) {
        if (
          typeof structuredProvider.config.report_file !== 'string' ||
          !structuredProvider.config.report_file.trim()
        ) {
          errors.push('Report file path is required');
        }
      } else {
        if (
          structuredProvider.config.operation !== undefined &&
          !CODEX_SECURITY_OPERATION_OPTIONS.some(
            (option) => option.value === structuredProvider.config.operation,
          )
        ) {
          errors.push('Unsupported Codex Security operation');
        }
        if (
          structuredProvider.config.auth !== undefined &&
          !CODEX_SECURITY_AUTH_OPTIONS.some(
            (option) => option.value === structuredProvider.config.auth,
          )
        ) {
          errors.push('Unsupported Codex Security authentication method');
        }
        if (
          [
            structuredProvider.config.model_reasoning_effort,
            structuredProvider.config.reasoning_effort,
          ].some(
            (effort) =>
              effort !== undefined &&
              !CODEX_SECURITY_REASONING_OPTIONS.some((option) => option === effort),
          )
        ) {
          errors.push('Unsupported Codex Security reasoning effort');
        }
        const repository =
          structuredProvider.config.repository ?? structuredProvider.config.working_dir;
        if (typeof repository !== 'string' || !repository.trim()) {
          errors.push('Repository path is required');
        }
        if (
          structuredProvider.config.operation === 'security-diff-scan' &&
          !structuredProvider.config.base_ref &&
          !structuredProvider.config.working_tree
        ) {
          errors.push('A base Git reference or working tree target is required for diff scans');
        }
        if (structuredProvider.config.working_tree && structuredProvider.config.head_ref) {
          errors.push('Working-tree scans cannot specify a head Git reference');
        }
        if (
          structuredProvider.config.operation !== 'security-diff-scan' &&
          (structuredProvider.config.base_ref ||
            structuredProvider.config.head_ref ||
            structuredProvider.config.working_tree)
        ) {
          errors.push('Git diff target options require the diff scan operation');
        }
        if (
          structuredProvider.config.operation === 'security-diff-scan' &&
          Array.isArray(structuredProvider.config.paths) &&
          structuredProvider.config.paths.length > 0
        ) {
          errors.push('Scoped repository paths cannot be combined with diff scans');
        }
        if (
          structuredProvider.config.model_reasoning_effort &&
          structuredProvider.config.reasoning_effort &&
          structuredProvider.config.model_reasoning_effort !==
            structuredProvider.config.reasoning_effort
        ) {
          errors.push('Reasoning effort settings must match');
        }
        const budget = structuredProvider.config.max_cost_usd;
        if (
          budget !== undefined &&
          (typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0)
        ) {
          errors.push('Estimated scan budget must be a finite number greater than 0');
        }
      }
    } else if (editorKind === 'foundation' || editorKind === 'vertex') {
      // Foundation model providers validation
      const modelError = provider.id?.trim()
        ? getVertexResponsesModelIdError(provider)
        : 'Model ID is required';
      if (modelError) {
        errors.push(modelError);
      }
      // Validate that temperature is within reasonable bounds if provided
      if (
        provider.config?.temperature !== undefined &&
        (provider.config.temperature < 0 || provider.config.temperature > 2)
      ) {
        errors.push('Temperature must be between 0 and 2');
      }
      const endpointField = getVertexEndpointField(provider.id, structuredProvider.config);
      const { apiHost, apiBaseUrl } = structuredProvider.config;
      if (endpointField === 'fixed' && (apiHost || apiBaseUrl)) {
        errors.push(
          'This Vertex model does not support custom endpoints. Remove the endpoint under Advanced Configuration or choose a different model.',
        );
      } else if (endpointField === 'host' && apiBaseUrl) {
        errors.push(
          'This Vertex model requires an API Host. Set the destination under Advanced Configuration before continuing.',
        );
      }
      const responsesLimit = usesResponsesTokenLimit(provider.id);
      const tokenRoute = getVertexTokenRoute(provider.id, structuredProvider.config);
      if (
        isVertexResponsesId(provider.id) ||
        (editorKind === 'vertex' &&
          (provider.id?.startsWith('vertex:') || tokenRoute !== undefined)) ||
        (editorKind === 'foundation' &&
          (usesNativeGoogleTokenLimit(provider.id) || isVertexTextTarget(provider.id)))
      ) {
        const limit = getVertexTokenLimit(structuredProvider);
        if (limit != null) {
          if (responsesLimit) {
            if (!Number.isSafeInteger(limit) || Number(limit) < 16) {
              errors.push('Max output tokens must be an integer of at least 16');
            }
          } else if (
            !(typeof limit === 'string' && containsNunjucksTemplate(limit)) &&
            ((typeof limit !== 'number' && typeof limit !== 'string') ||
              !Number.isSafeInteger(Number(limit)) ||
              Number(limit) <= 0)
          ) {
            errors.push('Max tokens must be greater than 0 and a whole number');
          }
        }
      } else {
        // Use the normal cap shown by Foundation, including its legacy fallback.
        const { config } = structuredProvider;
        const field = getFoundationOpenAiTokenLimitField(tokenRoute);
        const normalLimit = field === undefined ? undefined : config[field];
        const limit = normalLimit === undefined ? config.max_tokens : normalLimit;
        if (
          (field === undefined && limit === null) ||
          (limit != null &&
            ((typeof limit !== 'number' && typeof limit !== 'string') || Number(limit) <= 0))
        ) {
          errors.push('Max tokens must be greater than 0');
        }
      }
      // Validate that top_p is between 0 and 1 if provided
      if (
        provider.config?.top_p !== undefined &&
        (provider.config.top_p < 0 || provider.config.top_p > 1)
      ) {
        errors.push('Top P must be between 0 and 1');
      }
    } else if (editorKind === 'agent') {
      // Agent frameworks validation
      if (!provider.id || provider.id.trim() === '') {
        errors.push('Python file path is required');
      } else if (!provider.id.startsWith('file://')) {
        errors.push('Provider ID must start with file:// for Python agent files');
      }
    } else if (
      isLocalOpenAiProviderType(providerType) ||
      [
        'a2a',
        'javascript',
        'python',
        'go',
        'custom',
        'mcp',
        'exec',
        'openinterpreter',
        'bedrock-agent',
        'claude-agent-sdk',
      ].includes(providerType || '')
    ) {
      // Custom providers validation
      if (!provider.id || provider.id.trim() === '') {
        errors.push('Provider ID is required');
      }
      if (isLocalOpenAiProviderType(providerType)) {
        if (isOpenAiChatProviderId(provider.id)) {
          const servedModel = provider.id.slice('openai:chat:'.length);
          if (
            (servedModel && !servedModel.trim()) ||
            (!servedModel &&
              (typeof provider.config?.model !== 'string' || !provider.config.model.trim()))
          ) {
            errors.push('A served model is required in the provider ID or config.model');
          }
        } else {
          errors.push(
            'Local provider ID must be openai:chat:<model> or openai:chat with config.model',
          );
        }
      }
      if (providerType === 'bedrock-agent') {
        if (isBedrockAgentProviderId(provider.id)) {
          const pathAgentId = provider.id
            .split(':')
            .slice(provider.id.startsWith('bedrock:') ? 2 : 1)
            .join(':');
          // Match the constructor: an explicit configured ID takes precedence.
          const agentId = provider.config?.agentId || pathAgentId;
          if (typeof agentId !== 'string' || !agentId.trim()) {
            errors.push('Agent ID is required in the provider path or config.agentId');
          }
        } else {
          errors.push('Bedrock agent ID must use bedrock:agents or bedrock-agent:');
        }
        if (
          typeof provider.config?.agentAliasId !== 'string' ||
          !provider.config.agentAliasId.trim()
        ) {
          errors.push('Agent Alias ID is required');
        }
      }
      if (
        providerType === 'openinterpreter' &&
        provider.id?.trim() &&
        provider.id !== 'openinterpreter' &&
        !provider.id.startsWith('openinterpreter:')
      ) {
        errors.push(
          'Open Interpreter Provider ID must be "openinterpreter" or start with "openinterpreter:"',
        );
      }
      if (providerType === 'a2a') {
        if (provider.id !== 'a2a' && !provider.id?.startsWith('a2a:')) {
          errors.push('A2A Provider ID must be "a2a" or start with "a2a:"');
        }
        const configuredUrl =
          typeof provider.config?.url === 'string' ? provider.config.url.trim() : '';
        const agentCardUrl =
          typeof provider.config?.agentCardUrl === 'string'
            ? provider.config.agentCardUrl.trim()
            : '';
        const shorthandUrl = getA2AShorthandUrl(provider.id) ?? '';

        const hasUrl =
          configuredUrl.length > 0 &&
          (validateUrl(configuredUrl) || containsNunjucksTemplate(configuredUrl));
        const hasShorthandUrl =
          shorthandUrl.length > 0 &&
          (validateUrl(shorthandUrl) || containsNunjucksTemplate(shorthandUrl));
        const hasAgentCardUrl =
          agentCardUrl.length > 0 &&
          (validateUrl(agentCardUrl) || containsNunjucksTemplate(agentCardUrl));

        if (configuredUrl.length > 0 && !hasUrl) {
          errors.push('A2A endpoint URL must be a valid HTTP(S) URL');
        }
        if (agentCardUrl.length > 0 && !hasAgentCardUrl) {
          errors.push('A2A Agent Card URL must be a valid HTTP(S) URL');
        }
        if (shorthandUrl.length > 0 && !hasShorthandUrl) {
          errors.push('A2A shorthand URL must be a valid HTTP(S) URL');
        }
        if (!hasUrl && !hasShorthandUrl && !hasAgentCardUrl) {
          errors.push('A valid A2A endpoint URL or Agent Card URL is required');
        }
        if (a2aAdvancedConfigError) {
          errors.push(a2aAdvancedConfigError);
        }
      }
    }

    if (customConfigError) {
      errors.push(customConfigError);
    }

    if (extensionErrors) {
      errors.push('Extension configuration has errors');
    }

    const hasErrors = errors.length > 0;
    if (setError) {
      const stringErrors = errors.filter((e): e is string => typeof e === 'string');
      setError(hasErrors ? stringErrors.join(', ') || 'Validation failed' : null);
    }
    if (onValidate) {
      onValidate(!hasErrors);
    }
    return !hasErrors;
  }, [
    providerType,
    editorKind,
    provider,
    structuredProvider,
    bodyError,
    extensionErrors,
    a2aAdvancedConfigError,
    customConfigError,
    setError,
    onValidate,
    validateUrl,
    getA2AShorthandUrl,
  ]);

  useEffect(() => {
    if (validateAll) {
      validate();
    }
  }, [validateAll, validate]);

  // Expose the validate function to parent via callback
  useEffect(() => {
    if (onValidationRequest) {
      onValidationRequest(validate);
    }
  }, [onValidationRequest, validate]);

  return (
    <div>
      {editorKind === 'custom' && (
        <CustomTargetConfiguration
          selectedTarget={provider}
          updateCustomTarget={updateCustomTarget}
          rawConfigJson={rawConfigJson}
          setRawConfigJson={handleCustomRawConfigJsonChange}
          bodyError={customConfigError ?? bodyError}
          providerType={providerType}
          onConfigErrorChange={handleCustomConfigErrorChange}
          preserveConfigErrorOnUnchangedConfig={preserveConfigErrorOnUnchangedConfig}
        />
      )}

      {editorKind === 'http' && (
        <HttpEndpointConfiguration
          getParentConfig={() => (isRedTeam ? config : useEvalConfig.getState().config)}
          selectedTarget={structuredProvider}
          updateCustomTarget={updateCustomTarget}
          bodyError={bodyError}
          setBodyError={setBodyError}
          urlError={urlError}
          setUrlError={setUrlError}
          onTargetTested={onTargetTested}
          onSessionTested={onSessionTested}
          isTargetConfigInvalid={isTargetConfigInvalid}
        />
      )}

      {editorKind === 'websocket' && (
        <WebSocketEndpointConfiguration
          selectedTarget={structuredProvider}
          updateWebSocketTarget={updateWebSocketTarget}
          urlError={urlError}
        />
      )}

      {editorKind === 'browser' && (
        <BrowserAutomationConfiguration
          selectedTarget={structuredProvider}
          updateCustomTarget={updateCustomTarget}
        />
      )}

      {editorKind === 'a2a' && (
        <A2AEndpointConfiguration
          selectedTarget={structuredProvider}
          updateCustomTarget={updateCustomTarget}
          rawConfigJson={rawConfigJson}
          setRawConfigJson={setRawConfigJson}
          bodyError={bodyError}
          onAdvancedConfigErrorChange={setA2AAdvancedConfigError}
        />
      )}

      {editorKind === 'codex-security' && (
        <CodexSecurityConfiguration
          selectedTarget={structuredProvider}
          updateCustomTarget={updateCustomTarget}
        />
      )}

      {editorKind === 'vertex' && (
        <VertexConfiguration
          selectedTarget={structuredProvider}
          updateCustomTarget={updateCustomTarget}
        />
      )}

      {editorKind === 'foundation' && (
        <FoundationModelConfiguration
          tokenLimitField={(target) =>
            isVertexTextTarget(target.id) || usesNativeGoogleTokenLimit(target.id) ? (
              <VertexTokenLimitField
                selectedTarget={target}
                updateCustomTarget={updateCustomTarget}
              />
            ) : undefined
          }
          selectedTarget={structuredProvider}
          updateCustomTarget={updateCustomTarget}
          providerType={providerType || ''}
        />
      )}

      {/* Retired providers - no configuration can make them run again */}
      {providerType === 'github' && (
        <Alert variant="warning">
          <AlertTriangle className="size-4" />
          <AlertContent>
            <AlertDescription>
              GitHub retired GitHub Models, including its inference API, on July 30, 2026, so{' '}
              <code>github:</code> targets no longer run. Pick another provider and configure its
              own endpoint and credentials — see the{' '}
              <a
                href="https://www.promptfoo.dev/docs/providers/github"
                target="_blank"
                rel="noopener noreferrer"
                className="text-primary hover:underline"
              >
                GitHub Models documentation
              </a>
              .
            </AlertDescription>
          </AlertContent>
        </Alert>
      )}

      {/* Agent frameworks */}
      {editorKind === 'agent' && (
        <AgentFrameworkConfiguration
          selectedTarget={structuredProvider}
          updateCustomTarget={updateCustomTarget}
          agentType={providerType || ''}
        />
      )}

      <div className="mt-6">
        <CommonConfigurationOptions
          selectedTarget={structuredProvider}
          updateCustomTarget={updateCustomTarget}
          extensions={extensions}
          onExtensionsChange={onExtensionsChange}
          onValidationChange={(hasErrors) => setExtensionErrors(hasErrors)}
          {...(isRedTeam && {
            testGenerationInstructions: config.testGenerationInstructions ?? '',
            onTestGenerationInstructionsChange: (instructions: string) =>
              updateConfig('testGenerationInstructions', instructions),
            onPromptsChange: (prompts: string[]) => updateConfig('prompts', prompts),
          })}
        />
      </div>
    </div>
  );
}

export default ProviderConfigEditor;

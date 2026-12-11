import { useRef, useState } from 'react';

import { Button } from '@app/components/ui/button';
import { Input } from '@app/components/ui/input';
import { Label } from '@app/components/ui/label';
import {
  DEFAULT_VERTEX_TARGET_ID,
  VERTEX_RESPONSES_ID,
  VERTEX_RESPONSES_PREFIX,
} from '../constants';
import { SetupSection } from '../SetupSection';
import FoundationModelConfiguration from './FoundationModelConfiguration';
import {
  getVertexResponsesTarget,
  getVertexTokenLimit,
  getVertexTokenRoute,
  isAzureChatProviderId,
  isNativeModelIdPrefix,
  isVertexResponsesId,
  isVertexTextTarget,
  normalizeTokenLimitForTransfer,
  parseVertexResponsesInput,
  transferVertexTokenLimit,
  usesResponsesTokenLimit,
  withVertexTokenLimit,
} from './helpers';
import ModelTokenLimitField from './ModelTokenLimitField';
import { getVertexResponsesModelIdError } from './providerCatalog';

import type { ProviderOptions } from '../../types';

interface VertexConfigurationProps {
  selectedTarget: ProviderOptions;
  updateCustomTarget: (field: string, value: unknown) => void;
}

export function VertexTokenLimitField({
  selectedTarget,
  updateCustomTarget,
}: VertexConfigurationProps) {
  const responsesLimit = usesResponsesTokenLimit(selectedTarget.id);
  const clearedLimit = useRef<
    | {
        previous: ProviderOptions;
        clearedConfig: ProviderOptions['config'];
      }
    | undefined
  >(undefined);
  const tokenLimit = getVertexTokenLimit(selectedTarget);
  const changeLimit = (value: number | undefined) => {
    // A replacement within this focus session still edits the pre-clear layer.
    const cleared = clearedLimit.current;
    const source =
      cleared?.previous.id === selectedTarget.id && cleared.clearedConfig === selectedTarget.config
        ? cleared.previous
        : selectedTarget;
    const nextConfig = withVertexTokenLimit(source, value);
    // Normalize legacy target drafts on explicit edits, leaving ordinary
    // prompt fallbacks intact when there is no legacy alias.
    const route = getVertexTokenRoute(source.id, source.config);
    if (
      value !== undefined &&
      source.config?.max_tokens !== undefined &&
      (route === 'gemini' || route === 'interactions')
    ) {
      delete nextConfig.max_tokens;
      if (
        route === 'interactions' &&
        nextConfig.passthrough?.generation_config?.max_output_tokens !== undefined
      ) {
        delete nextConfig.maxOutputTokens;
        delete nextConfig.generationConfig?.maxOutputTokens;
        delete nextConfig.generationConfig?.max_output_tokens;
      }
    }
    clearedLimit.current =
      value === undefined ? { previous: source, clearedConfig: nextConfig } : undefined;
    updateCustomTarget('config', nextConfig);
  };
  return (
    <div
      onBlur={() => {
        clearedLimit.current = undefined;
      }}
    >
      <ModelTokenLimitField
        label={responsesLimit ? 'Max Output Tokens' : 'Max Tokens'}
        min={responsesLimit ? 16 : 1}
        value={
          typeof tokenLimit === 'number' || typeof tokenLimit === 'string' ? tokenLimit : undefined
        }
        onChange={changeLimit}
      />
      {typeof tokenLimit === 'string' && !Number.isFinite(Number(tokenLimit)) && (
        <div className="flex items-center gap-2">
          <code>{tokenLimit}</code>
          <Button type="button" variant="ghost" size="sm" onClick={() => changeLimit(undefined)}>
            Clear token limit
          </Button>
        </div>
      )}
    </div>
  );
}

export default function VertexConfiguration({
  selectedTarget,
  updateCustomTarget,
}: VertexConfigurationProps) {
  const { id, config } = selectedTarget;
  const responses = getVertexResponsesTarget(selectedTarget);
  const isResponses = !!responses;
  const [isAdvancedOpen, setIsAdvancedOpen] = useState(false);
  const modelEditLimit = useRef<{ value: ReturnType<typeof getVertexTokenLimit> } | undefined>(
    undefined,
  );
  const [modelDraft, setModelDraft] = useState<{
    id: string;
    sourceId: string;
    nativeId?: string;
  }>();
  const currentDraft = modelDraft?.id === id ? modelDraft : undefined;
  const sourceId = currentDraft?.sourceId ?? id;
  const capTarget = sourceId === id ? selectedTarget : { ...selectedTarget, id: sourceId };
  const hasTokenLimitField = getVertexTokenRoute(sourceId, config) !== undefined;
  const modelError = getVertexResponsesModelIdError(selectedTarget);
  const tokenLimitField = (
    <VertexTokenLimitField selectedTarget={capTarget} updateCustomTarget={updateCustomTarget} />
  );

  const getTransferLimit = () => {
    if (modelEditLimit.current) {
      return modelEditLimit.current.value;
    }
    const sourceLimit = hasTokenLimitField ? getVertexTokenLimit(capTarget) : config?.max_tokens;
    return normalizeTokenLimitForTransfer(sourceLimit);
  };

  const fillMissingNativeLimit = (nextId: string, complete = false) => {
    if (
      isVertexTextTarget(sourceId) &&
      isVertexTextTarget(nextId) &&
      getVertexTokenRoute(sourceId, config) !== getVertexTokenRoute(nextId, config) &&
      getVertexTokenLimit({ ...selectedTarget, id: nextId }) === undefined
    ) {
      const limit = getTransferLimit();
      if (limit != null) {
        // A temporary native "other" route must not create a fallback while typing.
        // Return true to keep the source draft until a family is known or the input blurs.
        if (!complete && getVertexTokenRoute(nextId, config) === 'other') {
          return true;
        }
        updateCustomTarget(
          'config',
          withVertexTokenLimit({ ...selectedTarget, id: nextId }, limit),
        );
      }
    }
    return false;
  };

  const returnToNative = (nextId: string) => {
    const limit = getTransferLimit();
    // An uncapped source must not clear settings retained for the native target.
    if (limit != null) {
      updateCustomTarget('config', withVertexTokenLimit({ ...selectedTarget, id: nextId }, limit));
    }
    setModelDraft({ id: nextId, sourceId: nextId });
  };

  const commitExternalTarget = (nextId: string, value = nextId) => {
    const leavingNative = sourceId.startsWith('vertex:') && !nextId.startsWith('vertex:');
    setModelDraft({
      id: value,
      sourceId: nextId,
      nativeId: leavingNative ? sourceId : currentDraft?.nativeId,
    });
    if (
      leavingNative ||
      getVertexTokenRoute(sourceId, config) !== getVertexTokenRoute(nextId, config)
    ) {
      updateCustomTarget('config', transferVertexTokenLimit(capTarget, nextId, getTransferLimit()));
    }
    updateCustomTarget('id', value);
  };

  const switchRoute = (nextId: string) => {
    const nextIsResponses = isVertexResponsesId(nextId);
    const limit = getTransferLimit();
    modelEditLimit.current = undefined;
    setModelDraft(undefined);
    const { projectId, credentials, keyFilename, googleAuthOptions, scopes } = config ?? {};
    // Retain the Google OAuth identity, but don't copy keys, endpoints, or tools.
    const { apiKey: _apiKey, ...oauthOptions } = googleAuthOptions ?? {};
    updateCustomTarget('config', {
      region: 'global',
      ...(projectId !== undefined && { projectId }),
      ...(credentials !== undefined && { credentials }),
      ...(keyFilename !== undefined && { keyFilename }),
      ...(Object.keys(oauthOptions).length > 0 && { googleAuthOptions: oauthOptions }),
      ...(scopes !== undefined && { scopes }),
      ...((typeof limit === 'number' || typeof limit === 'string') && {
        [nextIsResponses ? 'max_output_tokens' : 'maxOutputTokens']: limit,
      }),
      ...(nextIsResponses && { store: false }),
    });
    updateCustomTarget('id', nextId);
  };

  const apiSelector = (
    <div className="mb-4 space-y-2">
      <Label htmlFor="vertex-api-mode">Vertex AI API</Label>
      <select
        id="vertex-api-mode"
        className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background"
        value={isResponses ? 'responses' : 'vertex'}
        aria-describedby="vertex-api-help"
        onChange={(event) =>
          switchRoute(
            event.target.value === 'responses' ? VERTEX_RESPONSES_ID : DEFAULT_VERTEX_TARGET_ID,
          )
        }
      >
        <option value="vertex">Gemini, Claude, and other Vertex models</option>
        <option value="responses">OpenAI Responses</option>
      </select>
      <p id="vertex-api-help" className="text-sm text-muted-foreground">
        Switching APIs resets the model and API-specific settings.
      </p>
    </div>
  );

  if (!isResponses) {
    return (
      <FoundationModelConfiguration
        selectedTarget={selectedTarget}
        updateCustomTarget={updateCustomTarget}
        providerType="vertex"
        beforeModel={apiSelector}
        tokenLimitField={
          hasTokenLimitField ? tokenLimitField : sourceId.startsWith('vertex:') ? false : undefined
        }
        onModelIdBlur={() => {
          // A typed replacement may name a different native model. Wait until the
          // user finishes it before choosing which retained config layer to update.
          if (
            currentDraft &&
            (sourceId.startsWith('vertex:') || hasTokenLimitField) &&
            !id.startsWith('vertex:') &&
            id.includes(':') &&
            (getVertexTokenRoute(id, config) === undefined ||
              getVertexTokenRoute(id, config) === 'google-legacy') &&
            !isAzureChatProviderId(id) &&
            !isNativeModelIdPrefix(sourceId, id)
          ) {
            commitExternalTarget(id.trim(), id);
          } else if (
            currentDraft?.nativeId &&
            currentDraft.sourceId !== id &&
            isVertexTextTarget(id) &&
            (!isNativeModelIdPrefix(currentDraft.nativeId, id) ||
              getVertexTokenRoute(id) !== 'other') &&
            !VERTEX_RESPONSES_PREFIX.startsWith(id)
          ) {
            returnToNative(id);
          } else if (
            currentDraft &&
            sourceId !== id &&
            isVertexTextTarget(sourceId) &&
            isVertexTextTarget(id) &&
            getVertexTokenRoute(id, config) === 'other' &&
            !isNativeModelIdPrefix(sourceId, id) &&
            !VERTEX_RESPONSES_PREFIX.startsWith(id)
          ) {
            fillMissingNativeLimit(id, true);
            setModelDraft({ id, sourceId: id, nativeId: currentDraft.nativeId });
          }
          modelEditLimit.current = undefined;
        }}
        onModelIdChange={(value) => {
          // Intermediate IDs can select inactive config fields. Keep the source cap
          // until this input edit ends, including a typed prefix completed by paste.
          modelEditLimit.current ??= { value: getTransferLimit() };
          const nextId = value.trim();
          // Retain the last native model while the user types an incomplete ID,
          // even if the field loses focus between keystrokes.
          if (isVertexResponsesId(nextId)) {
            switchRoute(nextId);
            return true;
          }
          const nativeId = sourceId.startsWith('vertex:') ? undefined : currentDraft?.nativeId;
          if (nativeId && ('vertex:'.startsWith(nextId) || isVertexTextTarget(nextId))) {
            const isPaste = nextId.length > id.length + 1 || !nextId.startsWith(id);
            if (
              nextId === nativeId ||
              (isPaste &&
                isVertexTextTarget(nextId) &&
                !isNativeModelIdPrefix(nativeId, nextId) &&
                !VERTEX_RESPONSES_PREFIX.startsWith(nextId))
            ) {
              returnToNative(nextId);
            } else {
              setModelDraft({ id: value, sourceId, nativeId });
            }
            updateCustomTarget('id', value);
            return true;
          }
          const incomplete =
            !nextId.includes(':') ||
            VERTEX_RESPONSES_PREFIX.startsWith(nextId) ||
            (isNativeModelIdPrefix(sourceId, nextId) &&
              (sourceId.startsWith('vertex:') ||
                getVertexTokenRoute(nextId, config) === undefined)) ||
            ((sourceId.startsWith('vertex:') || hasTokenLimitField) &&
              !nextId.startsWith('vertex:') &&
              (getVertexTokenRoute(nextId, config) === undefined ||
                getVertexTokenRoute(nextId, config) === 'google-legacy') &&
              !isAzureChatProviderId(nextId));
          if (incomplete) {
            setModelDraft({ id: value, sourceId, nativeId: currentDraft?.nativeId });
            updateCustomTarget('id', value);
            return true;
          }
          const leavingNative = sourceId.startsWith('vertex:') && !nextId.startsWith('vertex:');
          // A remounted external editor has no native breadcrumb. Take ownership
          // as soon as a partial ID becomes a recognized destination again.
          if (
            leavingNative ||
            currentDraft?.nativeId ||
            (!sourceId.startsWith('vertex:') &&
              (hasTokenLimitField || getVertexTokenRoute(nextId, config) !== undefined))
          ) {
            // Keep the same effective-cap rules as the field while this editor
            // remains open across external model and protocol changes.
            commitExternalTarget(nextId, value);
            return true;
          }
          if (fillMissingNativeLimit(nextId)) {
            setModelDraft({ id: value, sourceId, nativeId: currentDraft?.nativeId });
            updateCustomTarget('id', value);
            return true;
          }
          setModelDraft({ id: value, sourceId: nextId, nativeId: currentDraft?.nativeId });
          modelEditLimit.current = undefined;
          return false;
        }}
      />
    );
  }

  return (
    <div className="mt-4">
      <h3 className="mb-4 text-lg font-semibold">Google Vertex AI Configuration</h3>
      <div className="rounded-lg border border-border p-4">
        {apiSelector}
        <div className="space-y-2">
          <Label htmlFor="model-id">
            Model ID <span className="text-destructive">*</span>
          </Label>
          <Input
            id="model-id"
            value={responses.model}
            placeholder="gpt-6.3-astra"
            aria-invalid={Boolean(modelError)}
            aria-describedby={modelError ? 'vertex-model-error' : 'vertex-responses-model-help'}
            onChange={(event) => {
              const input = parseVertexResponsesInput(event.target.value);
              if (id === VERTEX_RESPONSES_ID) {
                updateCustomTarget('model', input.model);
              } else {
                if (config?.model !== undefined) {
                  updateCustomTarget('model', undefined);
                }
                updateCustomTarget('id', input.id);
              }
            }}
          />
          {modelError && (
            <p id="vertex-model-error" role="alert" className="text-sm text-destructive">
              {modelError}
            </p>
          )}
          <p id="vertex-responses-model-help" className="text-sm text-muted-foreground">
            Use the exact OpenAI model ID enabled for your Google Cloud project. See{' '}
            <a
              href="https://www.promptfoo.dev/docs/providers/vertex/#openai-models-private-preview"
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary hover:underline"
            >
              Google Vertex AI documentation
            </a>
            .
          </p>
          <Label htmlFor="vertex-responses-project">Google Cloud Project ID</Label>
          <Input
            id="vertex-responses-project"
            value={config?.projectId ?? ''}
            placeholder="your-google-cloud-project"
            aria-describedby="vertex-responses-auth"
            onChange={(event) =>
              updateCustomTarget('projectId', event.target.value.trim() || undefined)
            }
          />
          <p id="vertex-responses-auth" className="text-sm text-muted-foreground">
            Uses Google OAuth, not an OpenAI or Gemini API key. If no Google credentials are
            configured, it uses Application Default Credentials on the eval runner. Leave the
            project blank to use <code>GOOGLE_CLOUD_PROJECT</code>.
          </p>
          {(config?.apiBaseUrl || config?.apiHost) && (
            <p className="text-sm text-muted-foreground">
              This config has a custom endpoint. Google OAuth credentials are sent to that endpoint.
              Only use an endpoint you trust.
            </p>
          )}
        </div>
        <SetupSection
          title="Advanced Configuration"
          description="Model parameters and API settings"
          isExpanded={isAdvancedOpen}
          onExpandedChange={setIsAdvancedOpen}
          className="mt-4"
        >
          {tokenLimitField}
        </SetupSection>
      </div>
    </div>
  );
}

import { useRef, useState } from 'react';

import { Input } from '@app/components/ui/input';
import { Label } from '@app/components/ui/label';
import { getOpenAiTokenLimitField } from '@promptfoo/providers/constants';
import { DEFAULT_VERTEX_TARGET_ID, VERTEX_RESPONSES_PREFIX } from '../constants';
import { SetupSection } from '../SetupSection';
import FoundationModelConfiguration from './FoundationModelConfiguration';
import {
  getVertexResponsesModelIdError,
  getVertexTokenLimit,
  getVertexTokenRoute,
  isVertexTextTarget,
  usesResponsesTokenLimit,
  withVertexTokenLimit,
} from './helpers';
import ModelTokenLimitField from './ModelTokenLimitField';

import type { ProviderOptions } from '../../types';

interface VertexConfigurationProps {
  selectedTarget: ProviderOptions;
  updateCustomTarget: (field: string, value: unknown) => void;
}

export default function VertexConfiguration({
  selectedTarget,
  updateCustomTarget,
}: VertexConfigurationProps) {
  const { id, config } = selectedTarget;
  const isResponses = id.startsWith(VERTEX_RESPONSES_PREFIX);
  const [isAdvancedOpen, setIsAdvancedOpen] = useState(false);
  const [modelDraft, setModelDraft] = useState<{
    id: string;
    sourceId: string;
    nativeId?: string;
  }>();
  const currentDraft = modelDraft?.id === id ? modelDraft : undefined;
  const sourceId = currentDraft?.sourceId ?? id;
  const capTarget = sourceId === id ? selectedTarget : { ...selectedTarget, id: sourceId };
  const responsesLimit = usesResponsesTokenLimit(sourceId);
  const hasTokenLimitField = isVertexTextTarget(sourceId) || responsesLimit;
  const clearedLimit = useRef<
    | {
        previous: ProviderOptions;
        clearedConfig: ProviderOptions['config'];
      }
    | undefined
  >(undefined);
  const modelError = getVertexResponsesModelIdError(id);
  const tokenLimit = getVertexTokenLimit(capTarget);
  const tokenLimitField = (
    <div
      onBlur={() => {
        clearedLimit.current = undefined;
      }}
    >
      <ModelTokenLimitField
        label={responsesLimit ? 'Max Output Tokens' : 'Max Tokens'}
        min={responsesLimit ? 16 : 1}
        value={tokenLimit}
        onChange={(value) => {
          // Backspacing to empty persists a clear. A replacement in the same focus
          // session still edits the original layer unless another config has arrived.
          const cleared = clearedLimit.current;
          const source =
            cleared?.previous.id === sourceId && cleared.clearedConfig === config
              ? cleared.previous
              : capTarget;
          const nextConfig = withVertexTokenLimit(source, value);
          clearedLimit.current =
            value === undefined ? { previous: source, clearedConfig: nextConfig } : undefined;
          updateCustomTarget('config', nextConfig);
        }}
      />
    </div>
  );

  const getTransferLimit = () => {
    const foundationKey = getOpenAiTokenLimitField(sourceId, config) ?? 'max_tokens';
    const sourceLimit = hasTokenLimitField
      ? tokenLimit
      : (config?.[foundationKey] ?? config?.max_tokens);
    return typeof sourceLimit === 'string' &&
      sourceLimit.trim() !== '' &&
      Number.isSafeInteger(Number(sourceLimit))
      ? Number(sourceLimit)
      : sourceLimit;
  };

  const returnToNative = (nextId: string) => {
    const limit = getTransferLimit();
    updateCustomTarget(
      'config',
      withVertexTokenLimit({ ...selectedTarget, id: nextId }, limit ?? undefined),
    );
    setModelDraft({ id: nextId, sourceId: nextId });
  };

  const switchRoute = (nextId: string) => {
    const nextIsResponses = nextId.startsWith(VERTEX_RESPONSES_PREFIX);
    const limit = getTransferLimit();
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
            event.target.value === 'responses' ? VERTEX_RESPONSES_PREFIX : DEFAULT_VERTEX_TARGET_ID,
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
            currentDraft?.nativeId &&
            currentDraft.sourceId !== id &&
            isVertexTextTarget(id) &&
            getVertexTokenRoute(id) !== 'other' &&
            !currentDraft.nativeId.startsWith(id) &&
            !VERTEX_RESPONSES_PREFIX.startsWith(id)
          ) {
            returnToNative(id);
          }
        }}
        onModelIdChange={(value) => {
          const nextId = value.trim();
          // Retain the last native model while the user types an incomplete ID,
          // even if the field loses focus between keystrokes.
          if (nextId.startsWith(VERTEX_RESPONSES_PREFIX)) {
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
                !nativeId.startsWith(nextId) &&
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
            sourceId.startsWith(nextId);
          if (!incomplete && sourceId.startsWith('vertex:') && !nextId.startsWith('vertex:')) {
            const limit = getTransferLimit();
            if (limit != null) {
              setModelDraft({ id: value, sourceId: nextId, nativeId: sourceId });
              const key = getOpenAiTokenLimitField(nextId, config) ?? 'max_tokens';
              updateCustomTarget('config', { ...config, [key]: limit });
              updateCustomTarget('id', value);
              return true;
            }
          }
          setModelDraft({
            id: value,
            sourceId: incomplete ? sourceId : nextId,
            nativeId: currentDraft?.nativeId,
          });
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
            value={id.slice(VERTEX_RESPONSES_PREFIX.length)}
            placeholder="gpt-6-luna"
            aria-invalid={Boolean(modelError)}
            aria-describedby={modelError ? 'vertex-model-error' : 'vertex-responses-model-help'}
            onChange={(event) => {
              const value = event.target.value.trim();
              updateCustomTarget(
                'id',
                value.startsWith(VERTEX_RESPONSES_PREFIX) ? value : VERTEX_RESPONSES_PREFIX + value,
              );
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
          {config?.apiBaseUrl && (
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

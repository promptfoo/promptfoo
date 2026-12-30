import { useCallback, useEffect, useRef, useState } from 'react';

import { Alert, AlertContent, AlertDescription } from '@app/components/ui/alert';
import { useTelemetry } from '@app/hooks/useTelemetry';
import { isPlainObject } from '@app/utils/isPlainObject';
import { AlertTriangle, Info } from 'lucide-react';
import { DEFAULT_HTTP_TARGET, useRedTeamConfig } from '../../hooks/useRedTeamConfig';
import { useRedTeamTargetConfigValidation } from '../../hooks/useRedTeamTargetConfigValidation';
import { getTargetCredentialError } from '../../utils/wizardDraft';
import PageWrapper from '../PageWrapper';
import Prompts from '../Prompts';
import ProviderConfigEditor from './ProviderConfigEditor';
import { getProviderDocumentationUrl, hasSpecificDocumentation } from './providerDocumentationMap';

import type { ProviderOptions } from '../../types';

interface TargetConfigurationProps {
  onNext: () => void;
  onBack: () => void;
}

const requiresPrompt = (target: ProviderOptions) => {
  return !(
    target.id === 'a2a' ||
    target.id.startsWith('a2a:') ||
    ['http', 'websocket', 'browser'].includes(target.id)
  );
};

export default function TargetConfiguration({ onNext, onBack }: TargetConfigurationProps) {
  const { config, updateConfig, providerType } = useRedTeamConfig();
  const { targetConfigError: draftError } = useRedTeamTargetConfigValidation();
  const targetConfigError = draftError ?? getTargetCredentialError(config);
  const selectedTarget: ProviderOptions = config.target || DEFAULT_HTTP_TARGET;
  const promptRequired = requiresPrompt(selectedTarget);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [shouldValidate, setShouldValidate] = useState<boolean>(false);

  const validateRef = useRef<(() => boolean) | null>(null);
  const { recordEvent } = useTelemetry();

  const handleValidationRequest = useCallback((validator: () => boolean) => {
    validateRef.current = validator;
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional
  useEffect(() => {
    recordEvent('webui_page_view', { page: 'redteam_config_target_configuration' });
  }, []);

  const handleProviderChange = (provider: ProviderOptions) => {
    updateConfig('target', provider);
    recordEvent('feature_used', {
      feature: 'redteam_config_target_configured',
      target: provider.id,
    });
  };

  const warningMessage = selectedTarget.label
    ? validationError ||
      targetConfigError ||
      (isPlainObject(selectedTarget.config) ? undefined : 'Configuration must be a JSON object')
    : 'Please enter a target label';

  const handleNext = () => {
    // Enable validation when button is clicked
    setShouldValidate(true);

    // Call the validation function
    const isValid = validateRef.current?.() ?? false;

    // Only proceed if there are no errors
    if (isValid && !validationError) {
      onNext();
    }
  };

  return (
    <PageWrapper
      title={`Configure Target: ${selectedTarget.label || 'Unnamed Target'}`}
      description="Configure the specific settings for your target. The fields below will change based on the target type you selected."
      onNext={handleNext}
      onBack={onBack}
      warningMessage={warningMessage}
    >
      <div className="flex flex-col gap-6">
        {/* Validation Error Display */}
        {validationError && (
          <Alert variant="destructive">
            <AlertTriangle className="size-4" />
            <AlertContent>
              <AlertDescription>
                <p className="text-sm">Please fix the following issues before continuing:</p>
                <p className="mt-2 text-sm font-medium">{validationError}</p>
              </AlertDescription>
            </AlertContent>
          </Alert>
        )}

        {/* Documentation Alert for specific providers */}
        {hasSpecificDocumentation(providerType) && (
          <Alert variant="info">
            <Info className="size-4" />
            <AlertContent>
              <AlertDescription>
                Need help configuring {selectedTarget.label || selectedTarget.id}?{' '}
                <a
                  href={getProviderDocumentationUrl(providerType)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-primary hover:underline"
                >
                  View the documentation
                </a>{' '}
                for detailed setup instructions and examples.
              </AlertDescription>
            </AlertContent>
          </Alert>
        )}

        {/* Provider Configuration Section */}
        <ProviderConfigEditor
          provider={selectedTarget}
          setProvider={handleProviderChange}
          extensions={config.extensions}
          onExtensionsChange={(extensions) => updateConfig('extensions', extensions)}
          setError={(error) => setValidationError(error)}
          validateAll={shouldValidate}
          onValidate={() => {
            // Validation errors will be displayed through the handleError function
          }}
          onValidationRequest={handleValidationRequest}
          providerType={providerType}
        />

        {promptRequired && <Prompts />}
      </div>
    </PageWrapper>
  );
}

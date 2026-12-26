import { getProviderEditorType } from '@app/pages/redteam/setup/components/Targets/providerCatalog';
// Import Prism for syntax highlighting in provider configurations
import '@app/lib/prism';
import '@app/pages/redteam/setup/components/Targets/syntax-highlighting.css';

import { useCallback, useEffect, useRef, useState } from 'react';

import { Button } from '@app/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@app/components/ui/dialog';
import { Tooltip, TooltipContent, TooltipTrigger } from '@app/components/ui/tooltip';
import ProviderConfigEditor from '@app/pages/redteam/setup/components/Targets/ProviderConfigEditor';
import ProviderTypeSelector from '@app/pages/redteam/setup/components/Targets/ProviderTypeSelector';
import type { ProviderOptions as RedteamProviderOptions } from '@app/pages/redteam/setup/types';
import type { ProviderOptions } from '@promptfoo/types';

interface AddProviderDialogProps {
  open: boolean;
  onClose: () => void;
  onSave: (provider: ProviderOptions) => void;
  initialProvider?: ProviderOptions;
}

export default function AddProviderDialog({
  open,
  onClose,
  onSave,
  initialProvider,
}: AddProviderDialogProps) {
  const [step, setStep] = useState<'select' | 'configure'>('select');
  const [provider, setProvider] = useState<ProviderOptions | undefined>(initialProvider);
  const [providerType, setProviderType] = useState(() =>
    getProviderEditorType(initialProvider?.id, initialProvider?.config),
  );
  const [error, setError] = useState<string | null>(null);
  const [shouldValidate, setShouldValidate] = useState(false);
  const validateRef = useRef<(() => boolean) | null>(null);

  const handleValidationRequest = useCallback((validator: () => boolean) => {
    validateRef.current = validator;
  }, []);

  useEffect(() => {
    if (open) {
      setProvider(initialProvider);
      setProviderType(getProviderEditorType(initialProvider?.id, initialProvider?.config));
      setStep(initialProvider ? 'configure' : 'select');
      setError(null);
      setShouldValidate(false);
    }
  }, [open, initialProvider]);

  const handleProviderTypeSelect = (newProvider: ProviderOptions, type: string) => {
    validateRef.current = null;
    setError(null);
    setShouldValidate(false);
    setProvider(newProvider);
    setProviderType(type);
    setStep('configure');
  };

  const handleSave = () => {
    setShouldValidate(true);
    if (provider && validateRef.current?.()) {
      // Auto-generate label from ID if not provided
      const providerToSave = provider.label
        ? provider
        : { ...provider, label: typeof provider.id === 'string' ? provider.id : 'Custom Provider' };
      onSave(providerToSave);
      onClose();
    }
  };

  const handleBack = () => {
    if (step === 'configure') {
      setStep('select');
    } else {
      onClose();
    }
  };

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <DialogContent className="flex max-h-[90vh] max-w-5xl flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle>
            {initialProvider
              ? 'Edit Provider'
              : step === 'select'
                ? 'Select Provider Type'
                : 'Configure Provider'}
          </DialogTitle>
          <DialogDescription>
            {step === 'select'
              ? 'Choose the type of provider you want to evaluate'
              : 'Configure the settings for your provider'}
          </DialogDescription>
        </DialogHeader>

        <div
          key={step}
          data-testid="add-provider-dialog-scroll-body"
          className="min-h-0 flex-1 overflow-y-auto py-4"
        >
          {step === 'select' ? (
            <ProviderTypeSelector
              provider={provider as RedteamProviderOptions | undefined}
              setProvider={handleProviderTypeSelect}
              providerType={providerType}
            />
          ) : (
            provider && (
              <ProviderConfigEditor
                provider={provider as RedteamProviderOptions}
                setProvider={setProvider}
                setError={setError}
                validateAll={shouldValidate || providerType === 'codex-security'}
                onValidationRequest={handleValidationRequest}
                providerType={providerType}
                mode="eval"
              />
            )
          )}
        </div>

        <DialogFooter data-testid="add-provider-dialog-footer" className="shrink-0">
          <Button variant="outline" onClick={handleBack}>
            {step === 'configure' ? 'Back' : 'Cancel'}
          </Button>
          {step === 'configure' && (
            <Tooltip>
              <TooltipTrigger asChild>
                <div>
                  <Button onClick={handleSave} disabled={!!error}>
                    {initialProvider ? 'Save Changes' : 'Add Provider'}
                  </Button>
                </div>
              </TooltipTrigger>
              {error && (
                <TooltipContent>
                  <p>{error}</p>
                </TooltipContent>
              )}
            </Tooltip>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

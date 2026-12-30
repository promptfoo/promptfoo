import { useEffect } from 'react';

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AddProviderDialog from './AddProviderDialog';

const mockEditorState = vi.hoisted(() => ({ deferRegistration: false }));

vi.mock('@app/pages/redteam/setup/components/Targets/ProviderTypeSelector', () => ({
  default: ({
    setProvider,
  }: {
    setProvider: (provider: { id: string; config: Record<string, unknown> }, type: string) => void;
  }) => (
    <div>
      provider type selector
      <button
        type="button"
        onClick={() => setProvider({ id: 'openai:gpt-5.5', config: {} }, 'openai')}
      >
        Choose OpenAI
      </button>
      <button
        type="button"
        onClick={() =>
          setProvider(
            {
              id: 'openai:codex-security:gpt-5.6-luna',
              config: { operation: 'security-scan', repository: '/repos/service' },
            },
            'codex-security',
          )
        }
      >
        Choose Codex Security SDK
      </button>
    </div>
  ),
}));

vi.mock('@app/pages/redteam/setup/components/Targets/ProviderConfigEditor', () => ({
  default: ({
    provider,
    providerType,
    setProvider,
    setError,
    validateAll,
    onValidationRequest,
  }: {
    provider: { id: string; config: Record<string, unknown> };
    providerType?: string;
    setProvider: (provider: { id: string; config: Record<string, unknown> }) => void;
    setError?: (error: string | null) => void;
    validateAll?: boolean;
    onValidationRequest?: (validator: () => boolean) => void;
  }) => {
    const isValid =
      providerType !== 'openinterpreter' ||
      provider.id === 'openinterpreter' ||
      provider.id.startsWith('openinterpreter:');
    const validationError = isValid
      ? null
      : 'Open Interpreter Provider ID must be "openinterpreter" or start with "openinterpreter:"';

    const validate = () => {
      setError?.(validationError);
      return isValid;
    };
    useEffect(() => {
      if (!mockEditorState.deferRegistration) {
        onValidationRequest?.(() => {
          setError?.(validationError);
          return isValid;
        });
      }
    }, [isValid, onValidationRequest, setError, validationError]);
    useEffect(() => {
      if (validateAll) {
        setError?.(
          mockEditorState.deferRegistration ? 'Provider validation is not ready' : validationError,
        );
      }
    }, [setError, validateAll, validationError]);
    return (
      <div
        data-testid="provider-config-editor"
        data-provider-type={providerType}
        data-validate-all={String(validateAll)}
      >
        provider config editor
        <button
          type="button"
          onClick={() => setProvider({ ...provider, id: 'openai:chat:gpt-4o' })}
        >
          Set invalid Open Interpreter ID
        </button>
        <button type="button" onClick={() => setProvider({ ...provider, id: 'openinterpreter' })}>
          Correct Open Interpreter ID
        </button>
        <button
          type="button"
          onClick={() => {
            mockEditorState.deferRegistration = false;
            onValidationRequest?.(validate);
          }}
        >
          Register validator
        </button>
      </div>
    );
  },
}));

afterEach(() => {
  mockEditorState.deferRegistration = false;
  vi.resetAllMocks();
});

describe('AddProviderDialog configured catalog', () => {
  const catalog = [
    { id: 'openai:gpt-4o-mini' },
    {
      id: 'http://llm-gateway.internal/v1',
      label: 'Internal Gateway',
      config: { method: 'POST', headers: { Authorization: 'Bearer x' } },
    },
  ];

  it('lists only configured providers instead of the built-in selector', async () => {
    render(
      <AddProviderDialog open onClose={vi.fn()} onSave={vi.fn()} availableProviders={catalog} />,
    );

    expect(screen.getByText('Internal Gateway')).toBeInTheDocument();
    expect(screen.getByText('openai:gpt-4o-mini')).toBeInTheDocument();
    expect(screen.queryByText('provider type selector')).not.toBeInTheDocument();
  });

  it('saves the configured provider verbatim with id, label, and config', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    const onClose = vi.fn();
    render(
      <AddProviderDialog open onClose={onClose} onSave={onSave} availableProviders={catalog} />,
    );

    await user.click(screen.getByRole('button', { name: /Internal Gateway/ }));

    expect(onSave).toHaveBeenCalledWith({
      id: 'http://llm-gateway.internal/v1',
      label: 'Internal Gateway',
      config: { method: 'POST', headers: { Authorization: 'Bearer x' } },
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('replaces the provider from the catalog in edit mode without the config editor', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(
      <AddProviderDialog
        open
        onClose={vi.fn()}
        onSave={onSave}
        initialProvider={{ id: 'openai:gpt-4o-mini' }}
        availableProviders={catalog}
      />,
    );

    expect(screen.queryByTestId('provider-config-editor')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Internal Gateway/ }));

    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'http://llm-gateway.internal/v1' }),
    );
  });

  it('shows an empty-catalog message when every entry was rejected server-side', () => {
    render(<AddProviderDialog open onClose={vi.fn()} onSave={vi.fn()} availableProviders={[]} />);

    expect(screen.getByText(/No configured providers are available/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });
});

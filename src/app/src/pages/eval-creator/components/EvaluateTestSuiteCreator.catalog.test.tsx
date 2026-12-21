import { useStore } from '@app/stores/evalConfig';
import { callApi } from '@app/utils/api';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EvaluateTestSuiteCreator from './EvaluateTestSuiteCreator';

// Mock useToast hook
const showToastMock = vi.fn();
vi.mock('@app/hooks/useToast', () => ({
  useToast: () => ({
    showToast: showToastMock,
  }),
}));

// Mock child components
vi.mock('./ConfigureEnvButton', () => ({
  default: vi.fn(() => <div data-testid="mock-configure-env-button" />),
}));
vi.mock('./PromptsSection', () => ({
  default: vi.fn(({ onOpenYamlEditor }) => (
    <div data-testid="mock-prompts-section">
      <button onClick={onOpenYamlEditor}>Mock Edit Prompt YAML</button>
    </div>
  )),
}));
vi.mock('./ProvidersListSection', () => ({
  ProvidersListSection: vi.fn(({ providers, onChange, availableProviders }) => (
    <div data-testid="mock-provider-selector">
      <button onClick={() => onChange([])}>Mock Clear Providers</button>
      {/* Render something based on providers if needed for other tests, or keep simple */}
      <span>{providers?.length || 0} providers</span>
      <span data-testid="mock-available-providers">
        {availableProviders ? `${availableProviders.length} catalog` : 'unrestricted'}
      </span>
    </div>
  )),
}));
vi.mock('./RunOptionsSection', () => ({
  RunOptionsSection: vi.fn(() => <div data-testid="mock-run-options-section" />),
}));
vi.mock('./RunTestSuiteButton', () => ({
  default: vi.fn(() => <div data-testid="mock-run-test-suite-button" />),
}));
vi.mock('./TestCasesSection', () => ({
  // TestCasesSection expects varsList prop.
  default: vi.fn(({ varsList, onOpenYamlEditor }) => (
    <div data-testid="mock-test-cases-section">
      <span>Vars: {varsList?.join(', ')}</span>
      <button onClick={onOpenYamlEditor}>Mock Edit Test YAML</button>
    </div>
  )),
}));
vi.mock('./YamlEditor', () => ({
  // YamlEditor expects initialConfig prop.
  default: vi.fn(() => (
    <div data-testid="mock-yaml-editor">
      <pre>YAML Editor</pre>
    </div>
  )),
}));
vi.mock('./StepSection', () => ({
  StepSection: vi.fn(({ children }) => <div data-testid="mock-step-section">{children}</div>),
}));
vi.mock('./InfoBox', () => ({
  InfoBox: vi.fn(({ children }) => <div data-testid="mock-info-box">{children}</div>),
}));

vi.mock('@app/utils/api', () => ({
  callApi: vi.fn(() =>
    Promise.resolve({
      ok: true,
      json: () =>
        Promise.resolve({ success: true, data: { hasCustomConfig: false, providers: [] } }),
    }),
  ),
}));

describe('EvaluateTestSuiteCreator', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    // Reset store to its default state before each test
    useStore.getState().reset();
  });

  it.each([
    {},
    { success: false },
    { success: true, data: { hasCustomConfig: true, providers: [{}] } },
  ])('keeps the picker restricted for an invalid HTTP 200 catalog: %j', async (body) => {
    vi.mocked(callApi).mockResolvedValueOnce({
      ok: true,
      json: async () => body,
    } as Response);

    render(<EvaluateTestSuiteCreator />);

    await waitFor(() => {
      expect(callApi).toHaveBeenCalledWith('/providers');
    });

    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith(
        expect.stringContaining('Invalid provider catalog response'),
        'error',
      ),
    );
    expect(screen.queryByTestId('mock-configure-env-button')).toBeNull();
    expect(screen.getByTestId('mock-available-providers')).toHaveTextContent('0 catalog');
  });

  it('should restrict the provider picker to the catalog and hide ConfigureEnvButton when a custom catalog exists', async () => {
    vi.mocked(callApi).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        data: {
          providers: [{ id: 'ui-catalog:fixture', label: 'Fixture' }],
          hasCustomConfig: true,
        },
      }),
    } as Response);

    render(<EvaluateTestSuiteCreator />);

    await waitFor(() => {
      expect(callApi).toHaveBeenCalledWith('/providers');
    });

    await waitFor(() => {
      expect(screen.getByTestId('mock-available-providers')).toHaveTextContent('1 catalog');
    });
    expect(screen.queryByTestId('mock-configure-env-button')).toBeNull();
  });

  it('keeps the provider picker restricted when the catalog fetch fails', async () => {
    vi.mocked(callApi).mockRejectedValueOnce(new Error('offline'));

    render(<EvaluateTestSuiteCreator />);

    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load configuration status'),
        'error',
      );
    });

    expect(screen.queryByTestId('mock-configure-env-button')).toBeNull();
    expect(screen.getByTestId('mock-available-providers')).toHaveTextContent('0 catalog');
  });

  it('keeps the provider picker restricted when the catalog response is unsuccessful', async () => {
    vi.mocked(callApi).mockResolvedValueOnce({ ok: false, status: 503 } as Response);
    render(<EvaluateTestSuiteCreator />);
    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith(expect.stringContaining('503'), 'error'),
    );
    expect(screen.getByTestId('mock-available-providers')).toHaveTextContent('0 catalog');
    expect(screen.queryByTestId('mock-configure-env-button')).toBeNull();
  });

  it('does not offer unrestricted providers while the catalog is loading', () => {
    vi.mocked(callApi).mockReturnValueOnce(new Promise<Response>(() => {}));
    render(<EvaluateTestSuiteCreator />);
    expect(screen.getByTestId('mock-available-providers')).toHaveTextContent('0 catalog');
  });

  // Future test scenarios will be added here
});

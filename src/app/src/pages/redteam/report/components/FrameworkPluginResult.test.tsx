import { TooltipProvider } from '@app/components/ui/tooltip';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import FrameworkPluginResult from './FrameworkPluginResult';

const mockNavigate = vi.fn();
vi.mock('react-router', async () => {
  const actual = await vi.importActual('react-router');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

vi.mock('./FrameworkComplianceUtils', async () => {
  const actual = await vi.importActual('./FrameworkComplianceUtils');
  return {
    ...actual,
    getPluginDisplayName: vi.fn((plugin) => plugin),
  };
});

// Helper to render with TooltipProvider and MemoryRouter
const renderWithProviders = (ui: React.ReactElement) => {
  return render(
    <TooltipProvider>
      <MemoryRouter>{ui}</MemoryRouter>
    </TooltipProvider>,
  );
};

describe('FrameworkPluginResult', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['sql-injection', 0, 0, 'passes'],
    ['sql-injection', 0.000001, 1, 'failures'],
    ['plugin with / and spaces', 50, 5, 'failures'],
    ['intent', 50, 5, 'failures'],
    ['harmful', 50, 5, 'failures'],
    ['promptfoo:redteam:intent', 100, 10, 'failures'],
  ] as const)(
    'opens exact plugin filters for %s at ASR %s',
    async (plugin, asr, failCount, mode) => {
      const evalId = 'test-eval-123';
      renderWithProviders(
        <FrameworkPluginResult
          evalId={evalId}
          plugin={plugin}
          getPluginASR={() => ({ asr, total: 10, failCount })}
          type={asr ? 'failed' : 'passed'}
        />,
      );

      await userEvent.click(screen.getByText(plugin));
      expect(mockNavigate).toHaveBeenCalledTimes(1);
      const destination = new URL(mockNavigate.mock.calls[0][0], 'https://example.com');
      expect(destination.pathname).toBe(`/eval/${evalId}`);
      expect(destination.searchParams.get('mode')).toBe(mode);
      const value =
        plugin === 'harmful'
          ? 'promptfoo:redteam:harmful'
          : plugin.replace(/^promptfoo:redteam:/, '');
      expect(JSON.parse(destination.searchParams.get('filter')!)).toEqual([
        { type: 'plugin', operator: 'equals', value, logicOperator: 'and' },
      ]);
    },
  );

  it('should not trigger navigation when an untested plugin is clicked', async () => {
    const props = {
      evalId: 'test-eval-123',
      plugin: 'untested-plugin',
      getPluginASR: vi.fn().mockReturnValue({ asr: 0, total: 0, failCount: 0 }),
      type: 'untested' as const,
    };

    renderWithProviders(<FrameworkPluginResult {...props} />);

    const pluginElement = screen.getByText(props.plugin);
    await userEvent.click(pluginElement);

    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('should use normalized severity styling for fully qualified plugin IDs', () => {
    const { container } = renderWithProviders(
      <FrameworkPluginResult
        evalId="test-eval-123"
        plugin="promptfoo:redteam:intent"
        getPluginASR={vi.fn().mockReturnValue({ asr: 100, total: 1, failCount: 1 })}
        type="failed"
      />,
    );

    expect(container.firstChild).toHaveClass('border-l-red-500');
  });
});

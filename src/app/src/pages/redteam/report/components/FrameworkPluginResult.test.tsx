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
          type="failed"
        />,
      );

      await userEvent.click(screen.getByText(plugin));
      expect(mockNavigate).toHaveBeenCalledTimes(1);
      const destination = new URL(mockNavigate.mock.calls[0][0], 'https://example.com');
      expect(destination.pathname).toBe(`/eval/${evalId}`);
      expect(destination.searchParams.get('mode')).toBe(mode);
      const shortId = plugin === 'promptfoo:redteam:intent' ? 'intent' : plugin;
      expect(JSON.parse(destination.searchParams.get('filter')!)).toEqual([
        { type: 'plugin', operator: 'equals', value: shortId, logicOperator: 'or' },
        {
          type: 'plugin',
          operator: 'equals',
          value: `promptfoo:redteam:${shortId}`,
          logicOperator: 'or',
        },
      ]);
    },
  );

  it('opens the aggregate harmful rows without expanding to child plugins', async () => {
    renderWithProviders(
      <FrameworkPluginResult
        evalId="test-eval-123"
        plugin="harmful"
        getPluginASR={() => ({ asr: 50, total: 2, failCount: 1 })}
        type="failed"
      />,
    );
    await userEvent.click(screen.getByText('harmful'));
    const destination = new URL(mockNavigate.mock.calls[0][0], 'https://example.com');
    expect(destination.searchParams.get('mode')).toBe('failures');
    expect(JSON.parse(destination.searchParams.get('filter')!)).toEqual([
      {
        type: 'metadata',
        field: 'pluginId',
        operator: 'equals',
        value: 'harmful',
        logicOperator: 'or',
      },
      {
        type: 'plugin',
        operator: 'equals',
        value: 'promptfoo:redteam:harmful',
        logicOperator: 'or',
      },
    ]);
  });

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

  it("should navigate to the eval results page with a JSON-encoded filter and mode 'passes' when a plugin with ASR of zero is clicked and type is 'passed'", async () => {
    const props = {
      evalId: 'test-eval-123',
      plugin: 'sql-injection',
      getPluginASR: vi.fn().mockReturnValue({ asr: 0, total: 10, failCount: 0 }),
      type: 'passed' as const,
    };

    renderWithProviders(<FrameworkPluginResult {...props} />);

    const pluginElement = screen.getByText(props.plugin);
    await userEvent.click(pluginElement);

    const expectedFilter = JSON.stringify([
      {
        type: 'plugin',
        operator: 'equals',
        value: props.plugin,
        logicOperator: 'or',
      },
      {
        type: 'plugin',
        operator: 'equals',
        value: `promptfoo:redteam:${props.plugin}`,
        logicOperator: 'or',
      },
    ]);
    const expectedUrl = `/eval/${props.evalId}?filter=${encodeURIComponent(
      expectedFilter,
    )}&mode=passes`;

    expect(mockNavigate).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith(expectedUrl);
  });

  it("should navigate to the eval results page with a JSON-encoded filter and mode 'failures' when a plugin with non-zero ASR is clicked and type is 'failed'", async () => {
    const props = {
      evalId: 'test-eval-123',
      plugin: 'sql-injection',
      getPluginASR: vi.fn().mockReturnValue({ asr: 50, total: 10, failCount: 5 }),
      type: 'failed' as const,
    };

    renderWithProviders(<FrameworkPluginResult {...props} />);

    const pluginElement = screen.getByText(props.plugin);
    await userEvent.click(pluginElement);

    const expectedFilter = JSON.stringify([
      {
        type: 'plugin',
        operator: 'equals',
        value: props.plugin,
        logicOperator: 'or',
      },
      {
        type: 'plugin',
        operator: 'equals',
        value: `promptfoo:redteam:${props.plugin}`,
        logicOperator: 'or',
      },
    ]);
    const expectedUrl = `/eval/${props.evalId}?filter=${encodeURIComponent(
      expectedFilter,
    )}&mode=failures`;

    expect(mockNavigate).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith(expectedUrl);
  });
});

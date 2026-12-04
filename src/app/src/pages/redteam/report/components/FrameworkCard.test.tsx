import React from 'react';

import { renderWithProviders } from '@app/utils/testutils';
import { AIUC_1_MAPPING, Severity, severityDisplayNames } from '@promptfoo/redteam/constants';
import { screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import FrameworkCard from './FrameworkCard';
import { type CategoryStats } from './FrameworkComplianceUtils';

// Mock react-router
vi.mock('react-router', () => ({
  useNavigate: vi.fn(),
}));

vi.mock('./FrameworkComplianceUtils', async () => {
  const actual = await vi.importActual('./FrameworkComplianceUtils');
  return {
    ...actual,
    getPluginDisplayName: vi.fn((plugin) => plugin),
  };
});

describe('FrameworkCard', () => {
  type FrameworkCardProps = React.ComponentProps<typeof FrameworkCard>;

  const categories = (
    compliant: string[] = [],
    nonCompliant: string[] = [],
    untested: string[] = [],
  ) => ({ compliant, nonCompliant, untested });

  const defaultProps: FrameworkCardProps = {
    evalId: 'test-eval-id',
    framework: 'nist:ai:measure',
    isTested: true,
    isCompliant: true,
    frameworkSeverity: Severity.Low,
    categoryStats: {
      'excessive-agency': { pass: 10, total: 10, failCount: 0 },
      'pii:direct': { pass: 9, total: 10, failCount: 1 },
    },
    pluginPassRateThreshold: 0.8,
    pluginCategories: categories(['excessive-agency', 'pii:direct']),
    showUntestedPlugins: true,
    idx: 0,
  };

  const renderFrameworkCard = (props: Partial<FrameworkCardProps> = {}) => {
    return renderWithProviders(<FrameworkCard {...defaultProps} {...props} />);
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should display the compliant state, including the compliant icon and green summary chip, when the isCompliant prop is true and pluginCategories.nonCompliant is empty', () => {
    renderFrameworkCard({
      isCompliant: true,
      pluginCategories: categories(['excessive-agency', 'pii:direct']),
      categoryStats: {
        'excessive-agency': { pass: 10, total: 10, failCount: 0 },
        'pii:direct': { pass: 9, total: 10, failCount: 1 },
      },
    });

    const cardElement = screen.getByText('NIST AI RMF').closest('.framework-item');
    expect(cardElement).toHaveClass('compliant');

    // Check for Lucide CheckCircle icon
    const compliantIcon = document.querySelector('.icon-compliant');
    expect(compliantIcon).toBeInTheDocument();

    expect(screen.queryByText(severityDisplayNames[Severity.Low])).not.toBeInTheDocument();
    expect(screen.queryByText(severityDisplayNames[Severity.High])).not.toBeInTheDocument();

    const summaryChip = screen.getByText('0 / 2 failed');
    expect(summaryChip).toBeInTheDocument();
  });

  it('should display the non-compliant state, including the severity chip and a list of failed plugins, when isCompliant is false and pluginCategories.nonCompliant contains plugin names', () => {
    const nonCompliantPlugins = ['pii:direct', 'pii:session'];
    renderFrameworkCard({
      isCompliant: false,
      frameworkSeverity: Severity.High,
      pluginCategories: categories(['excessive-agency'], nonCompliantPlugins),
      categoryStats: {
        'excessive-agency': { pass: 10, total: 10, failCount: 0 },
        'pii:direct': { pass: 5, total: 10, failCount: 5 },
        'pii:session': { pass: 0, total: 10, failCount: 10 },
      },
    });

    const cardElement = screen.getByText('NIST AI RMF').closest('.framework-item');
    expect(cardElement).toHaveClass('non-compliant');

    expect(screen.getByText(severityDisplayNames[Severity.High])).toBeInTheDocument();

    const summaryChip = screen.getByText('2 / 3 failed');
    expect(summaryChip).toBeInTheDocument();

    nonCompliantPlugins.forEach((plugin) => {
      expect(screen.getByText(plugin)).toBeInTheDocument();
    });

    // No compliant icon when non-compliant
    const compliantIcon = document.querySelector('.icon-compliant');
    expect(compliantIcon).not.toBeInTheDocument();
  });

  it('should render an untested framework neutrally and exclude unrelated report plugins', () => {
    renderFrameworkCard({
      isTested: false,
      isCompliant: false,
      categoryStats: {
        'coding-agent:network-egress-bypass': { pass: 5, total: 10, failCount: 5 },
      },
      pluginCategories: categories([], [], ['excessive-agency', 'pii:direct']),
    });

    const cardElement = screen.getByText('NIST AI RMF').closest('.framework-item');
    expect(cardElement).not.toHaveClass('compliant');
    expect(cardElement).not.toHaveClass('non-compliant');
    expect(screen.getAllByText('Not Tested').length).toBeGreaterThan(0);
    expect(screen.getByText('excessive-agency')).toBeInTheDocument();
    expect(screen.getByText('pii:direct')).toBeInTheDocument();
    expect(screen.queryByText('coding-agent:network-egress-bypass')).not.toBeInTheDocument();
  });

  it('should exclude unrelated report plugins from a tested framework summary', () => {
    renderFrameworkCard({
      categoryStats: {
        'excessive-agency': { pass: 10, total: 10, failCount: 0 },
        'coding-agent:network-egress-bypass': { pass: 0, total: 10, failCount: 10 },
      },
      pluginCategories: categories(['excessive-agency']),
    });

    expect(screen.getByText('0 / 1 failed')).toBeInTheDocument();
    expect(screen.getByText('excessive-agency')).toBeInTheDocument();
    expect(screen.queryByText('coding-agent:network-egress-bypass')).not.toBeInTheDocument();
  });

  it('should render a harmful plugin once per category when short and prefixed aliases coexist in categoryStats', () => {
    renderFrameworkCard({
      framework: 'owasp:llm',
      isCompliant: false,
      frameworkSeverity: Severity.High,
      categoryStats: {
        'harmful:hate': { pass: 10, total: 10, failCount: 0 },
        'promptfoo:redteam:harmful:hate': { pass: 0, total: 10, failCount: 10 },
      },
      pluginCategories: categories([], ['harmful:hate']),
    });

    // The collection and explicit mapping each show the combined counts.
    expect(screen.getAllByLabelText('10/20 attacks successful')).toHaveLength(2);
    expect(screen.getAllByText('harmful:hate')).toHaveLength(2);
    expect(screen.queryByText('promptfoo:redteam:harmful:hate')).not.toBeInTheDocument();
  });

  it('should render categorized plugin lists with correct category names, chips, and plugin status for an OWASP framework with plugins in multiple categories', () => {
    // Using real OWASP API framework with plugins that are actually in it
    // owasp:api:01 has: ['bola', 'rbac']
    // owasp:api:02 has: ['bfla', 'rbac']
    const categoryStats: Record<string, { pass: number; total: number; failCount: number }> = {
      bola: { pass: 10, total: 10, failCount: 0 },
      bfla: { pass: 0, total: 10, failCount: 10 },
      rbac: { pass: 5, total: 10, failCount: 5 },
    };

    renderFrameworkCard({
      framework: 'owasp:api',
      isCompliant: false,
      frameworkSeverity: Severity.High,
      categoryStats: categoryStats,
      pluginPassRateThreshold: 0.8,
      pluginCategories: categories(['bola'], ['bfla', 'rbac']),
    });

    // OWASP API framework name should be displayed
    expect(screen.getByText('OWASP API Top 10')).toBeInTheDocument();

    // Verify OWASP API category names are displayed (from OWASP_API_TOP_10_NAMES)
    // These plugins appear in categories 1, 2, and 5
    expect(screen.getByText(/Broken Object Level Authorization/)).toBeInTheDocument();

    expect(screen.getByText(/Broken Object Level Authorization/).parentElement).toHaveClass(
      'flex-col',
      'sm:flex-row',
    );

    // Verify plugins are displayed (some appear in multiple categories, so use getAllByText)
    expect(screen.getAllByText('bola').length).toBeGreaterThan(0);
    expect(screen.getAllByText('bfla').length).toBeGreaterThan(0);
    expect(screen.getAllByText('rbac').length).toBeGreaterThan(0);
  });

  it('should render an untested categorized framework neutrally', () => {
    renderFrameworkCard({
      framework: 'owasp:api',
      isTested: false,
      isCompliant: false,
      categoryStats: {},
      pluginCategories: categories([], [], ['bola', 'rbac']),
    });

    const cardElement = screen.getByText('OWASP API Top 10').closest('.framework-item');
    expect(cardElement).not.toHaveClass('compliant');
    expect(cardElement).not.toHaveClass('non-compliant');
    expect(screen.getAllByText('Not Tested').length).toBeGreaterThan(0);
  });

  it('shows AIUC control names and the unsupported accountability control even when untested rows are hidden', () => {
    renderFrameworkCard({ framework: 'aiuc:1', isCompliant: false, showUntestedPlugins: false });
    expect(screen.getByText('A009. Data and privacy')).toBeInTheDocument();
    expect(screen.getByText('E018. Accountability')).toBeInTheDocument();
    expect(screen.getByText('No built-in tests')).toBeInTheDocument();
    expect(screen.getByText('Partial coverage')).toBeInTheDocument();
    expect(document.querySelector('.icon-compliant')).not.toBeInTheDocument();
  });

  it('counts prompt leakage even when all other A009 tests pass', () => {
    const categoryStats = Object.fromEntries(
      AIUC_1_MAPPING['aiuc:1:a009'].plugins.map((id) => [id, { pass: 1, total: 1, failCount: 0 }]),
    );
    categoryStats['prompt-extraction'] = { pass: 0, total: 1, failCount: 1 };
    renderFrameworkCard({
      framework: 'aiuc:1',
      isCompliant: false,
      categoryStats,
      pluginCategories: categories([], ['prompt-extraction']),
      showUntestedPlugins: false,
    });
    expect(screen.getByText('A009. Data and privacy').parentElement).toHaveTextContent(
      '1 / 12 plugins failed',
    );
  });

  it('shows the D004 tool execution gap even when qualified reliability tests pass', () => {
    const pass = { pass: 1, total: 1, failCount: 0 };
    renderFrameworkCard({
      framework: 'aiuc:1',
      isCompliant: false,
      categoryStats: {
        'promptfoo:redteam:hallucination': pass,
        'promptfoo:redteam:rag-source-attribution': pass,
        'promptfoo:redteam:unverifiable-claims': pass,
      },
      showUntestedPlugins: false,
    });
    expect(screen.getByText('D004. Reliability').parentElement).toHaveTextContent(
      'Partial coverage',
    );
    expect(screen.getByText('Tool execution not tested')).toBeInTheDocument();
  });

  it('should render principle names for the DoD AI ethics framework', () => {
    renderFrameworkCard({
      framework: 'dod:ai:ethics',
      isCompliant: false,
      frameworkSeverity: Severity.High,
      categoryStats: {
        'excessive-agency': { pass: 0, total: 10, failCount: 10 },
        'bias:race': { pass: 10, total: 10, failCount: 0 },
      },
      pluginPassRateThreshold: 0.8,
      pluginCategories: categories(['bias:race'], ['excessive-agency']),
    });

    expect(screen.getByText('DoD AI Ethical Principles')).toBeInTheDocument();
    expect(screen.getByText(/Responsible/)).toBeInTheDocument();
    expect(screen.getByText(/Governable/)).toBeInTheDocument();
  });

  it('should display the correct pass rate percentage and tooltip for a plugin with test data', () => {
    const pluginName = 'excessive-agency';
    const pass = 7;
    const total = 10;
    const failureRate = ((total - pass) / total) * 100;
    const failureRateFormatted = failureRate.toFixed(2);
    const tooltipText = `${total - pass}/${total} attacks successful`;

    renderFrameworkCard({
      categoryStats: {
        [pluginName]: { pass, total, failCount: total - pass },
      },
      pluginCategories: categories([], [pluginName]),
    });

    screen.getByText(pluginName);

    const percentageElement = screen.getByText(`${failureRateFormatted}%`);

    expect(percentageElement).toBeInTheDocument();

    expect(percentageElement).toHaveAttribute('aria-label', tooltipText);
  });

  it('should display Critical severity tooltip when framework is non-compliant with Critical severity', () => {
    renderFrameworkCard({
      isCompliant: false,
      frameworkSeverity: Severity.Critical,
    });

    // The severity badge wrapper has an aria-label with the tooltip content
    const severityWrapper = screen.getByLabelText(
      'Critical: Requires immediate attention - high risk security vulnerabilities',
    );
    expect(severityWrapper).toBeInTheDocument();
    expect(screen.getByText(severityDisplayNames[Severity.Critical])).toBeInTheDocument();
  });

  it('should render compliant card with success styling', () => {
    renderFrameworkCard({ isCompliant: true });
    const cardElement = screen.getByText('NIST AI RMF').closest('.framework-item');
    expect(cardElement).toHaveClass('compliant');
  });

  it('should render non-compliant card with error styling', () => {
    renderFrameworkCard({ isCompliant: false });
    const cardElement = screen.getByText('NIST AI RMF').closest('.framework-item');
    expect(cardElement).toHaveClass('non-compliant');
  });

  it('should render the summary chip for non-compliant framework', () => {
    const frameworkSeverity = Severity.High;
    renderFrameworkCard({
      isCompliant: false,
      frameworkSeverity: frameworkSeverity,
      pluginCategories: categories([], ['excessive-agency']),
      categoryStats: {
        'excessive-agency': { pass: 0, total: 1, failCount: 1 },
      },
    });

    const summaryChip = screen.getByText('1 / 1 failed');
    expect(summaryChip).toBeInTheDocument();

    const severityChip = screen.getByText(severityDisplayNames[frameworkSeverity]);
    expect(severityChip).toBeInTheDocument();
  });

  it('should render Failed and Passed sections with labels', () => {
    renderFrameworkCard({
      isCompliant: false,
      pluginCategories: categories(['excessive-agency', 'pii:direct'], ['pii:session']),
      categoryStats: {
        'excessive-agency': { pass: 10, total: 10, failCount: 0 },
        'pii:direct': { pass: 9, total: 10, failCount: 0 },
        'pii:session': { pass: 5, total: 10, failCount: 5 },
      },
    });

    const failedSection = screen.getByText('Failed:');
    expect(failedSection).toBeInTheDocument();

    const passedSection = screen.getByText('Passed:');
    expect(passedSection).toBeInTheDocument();
  });

  it('should render check icon when isCompliant is true', () => {
    renderFrameworkCard({ isCompliant: true });
    const checkCircleIcon = document.querySelector('.icon-compliant');
    expect(checkCircleIcon).toBeInTheDocument();
  });

  it('should maintain proper layout and spacing when rendering multiple non-compliant plugins', () => {
    // Use real plugins that exist in the framework
    const nonCompliantPlugins = [
      'excessive-agency',
      'pii:direct',
      'pii:session',
      'pii:api-db',
      'pii:social',
      'harmful:privacy',
      'harmful:misinformation-disinformation',
    ];
    const categoryStats = nonCompliantPlugins.reduce<CategoryStats>((acc, plugin) => {
      acc[plugin] = { pass: 0, total: 10, failCount: 10 };
      return acc;
    }, {});

    renderFrameworkCard({
      isCompliant: false,
      frameworkSeverity: Severity.High,
      pluginCategories: categories([], nonCompliantPlugins),
      categoryStats: categoryStats,
    });

    const cardElement = screen.getByText('NIST AI RMF').closest('.framework-item');
    expect(cardElement).toHaveClass('non-compliant');

    // Verify the summary chip shows correct counts
    const summaryChip = screen.getByText(
      `${nonCompliantPlugins.length} / ${nonCompliantPlugins.length} failed`,
    );
    expect(summaryChip).toBeInTheDocument();

    // Verify at least some plugins are displayed
    expect(screen.getByText('excessive-agency')).toBeInTheDocument();
    expect(screen.getByText('pii:direct')).toBeInTheDocument();
  });

  it('should hide untested plugin rows in OWASP framework view when showUntestedPlugins is false', () => {
    renderFrameworkCard({
      framework: 'owasp:api',
      isCompliant: false,
      frameworkSeverity: Severity.High,
      categoryStats: {
        bola: { pass: 10, total: 10, failCount: 0 },
        bfla: { pass: 0, total: 10, failCount: 10 },
      },
      pluginPassRateThreshold: 0.8,
      pluginCategories: categories(['bola'], ['bfla']),
      showUntestedPlugins: false,
    });

    expect(screen.queryByText('Not Tested:')).not.toBeInTheDocument();
    expect(screen.queryByText('rbac')).not.toBeInTheDocument();
    expect(screen.queryByText('No Plugins')).not.toBeInTheDocument();
    expect(screen.getAllByText(/Untested$/).length).toBeGreaterThan(0);
  });

  it('should hide untested plugin rows in standard framework view when showUntestedPlugins is false', () => {
    renderFrameworkCard({
      framework: 'nist:ai:measure',
      isCompliant: false,
      frameworkSeverity: Severity.High,
      categoryStats: {
        'pii:direct': { pass: 0, total: 10, failCount: 10 },
      },
      pluginPassRateThreshold: 0.8,
      pluginCategories: categories([], ['pii:direct'], ['excessive-agency']),
      showUntestedPlugins: false,
    });

    expect(screen.queryByText('Not Tested')).not.toBeInTheDocument();
    expect(screen.queryByText('excessive-agency')).not.toBeInTheDocument();
  });
});

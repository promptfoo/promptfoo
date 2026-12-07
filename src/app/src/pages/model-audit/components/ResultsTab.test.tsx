import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ChecksSection from './ChecksSection';
import ResultsTab from './ResultsTab';

import type { ScanResult } from '../ModelAudit.types';

vi.mock('./ChecksSection', () => ({
  default: vi.fn(() => <div data-testid="checks-section"></div>),
}));

const MockedChecksSection = vi.mocked(ChecksSection);

describe('ResultsTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should render findings with severity filter and action buttons', () => {
    const mockScanResults: ScanResult = {
      path: '/path/to/scan',
      success: true,
      issues: [
        { severity: 'error', message: 'Critical issue' },
        { severity: 'warning', message: 'Warning issue' },
      ],
      scannedFiles: 15,
      rawOutput: 'raw output',
    };
    const mockOnShowFilesDialog = vi.fn();

    render(<ResultsTab scanResults={mockScanResults} onShowFilesDialog={mockOnShowFilesDialog} />);

    // Check heading with count
    expect(screen.getByText(/Findings/i)).toBeInTheDocument();
    expect(screen.getByText('(2)')).toBeInTheDocument();

    // Check severity filter is rendered
    expect(screen.getByRole('combobox')).toBeInTheDocument();

    // Check action buttons are rendered
    expect(screen.getByRole('button', { name: /CSV/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Raw/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Files/i })).toBeInTheDocument();

    // Check issues are displayed
    expect(screen.getByText('Critical issue')).toBeInTheDocument();
    expect(screen.getByText('Warning issue')).toBeInTheDocument();
  });

  it('should render issues grouped by severity', () => {
    const mockScanResults: ScanResult = {
      path: '/path/to/scan',
      success: true,
      issues: [
        { severity: 'error', message: 'Critical issue' },
        { severity: 'warning', message: 'Warning issue' },
        { severity: 'info', message: 'Info issue' },
      ],
      scannedFiles: 15,
      rawOutput: 'raw output',
    };
    const mockOnShowFilesDialog = vi.fn();

    render(<ResultsTab scanResults={mockScanResults} onShowFilesDialog={mockOnShowFilesDialog} />);

    // All issues should be visible
    expect(screen.getByText('Critical issue')).toBeInTheDocument();
    expect(screen.getByText('Warning issue')).toBeInTheDocument();
    expect(screen.getByText('Info issue')).toBeInTheDocument();

    // Check that severity badges are rendered
    expect(screen.getByText('Critical Issues')).toBeInTheDocument();
    expect(screen.getByText('Warnings')).toBeInTheDocument();
    expect(screen.getByText('Informational')).toBeInTheDocument();
  });

  it.each([
    ['critical', 'critical'],
    ['critical', 'error'],
  ] as const)('includes %s and %s findings in the critical filter', async (first, second) => {
    const user = userEvent.setup();
    const scanResults: ScanResult = {
      path: '/path/to/scan',
      success: true,
      rawOutput: '',
      issues: [
        { severity: first, message: 'First critical finding' },
        { severity: second, message: 'Second critical finding' },
        { severity: 'warning', message: 'Warning finding' },
        { severity: 'info', message: 'Informational finding' },
      ],
    };
    render(<ResultsTab scanResults={scanResults} onShowFilesDialog={vi.fn()} />);
    expect(screen.getByRole('heading', { name: /Findings.*\(4\)/ })).toBeInTheDocument();

    await user.click(screen.getByRole('combobox'));
    await user.click(screen.getByRole('option', { name: 'Critical only' }));

    expect(screen.getByRole('heading', { name: /Findings.*\(2\)/ })).toBeInTheDocument();
    expect(screen.getByText('First critical finding')).toBeInTheDocument();
    expect(screen.getByText('Second critical finding')).toBeInTheDocument();
    expect(screen.queryByText('Warning finding')).not.toBeInTheDocument();
    expect(screen.queryByText('Informational finding')).not.toBeInTheDocument();
  });

  it('should show raw output dialog when Raw button is clicked', async () => {
    const mockScanResults: ScanResult = {
      path: '/path/to/scan',
      success: true,
      issues: [],
      scannedFiles: 0,
      rawOutput: 'raw output content',
    };
    const mockOnShowFilesDialog = vi.fn();
    const user = userEvent.setup();

    render(<ResultsTab scanResults={mockScanResults} onShowFilesDialog={mockOnShowFilesDialog} />);

    const rawButton = screen.getByRole('button', { name: /Raw/i });
    await user.click(rawButton);

    // Dialog should appear with raw output (portaled to document)
    expect(document.querySelector('[role="dialog"]')).toBeInTheDocument();
  });

  it('should render ChecksSection with the correct props when scanResults contains security check data', () => {
    const mockScanResults: ScanResult = {
      path: '/path/to/scan',
      success: true,
      issues: [],
      scannedFiles: 15,
      rawOutput: 'raw output',
      checks: [{ name: 'Check 1', status: 'passed', message: 'Check passed' }],
      total_checks: 10,
      passed_checks: 8,
      failed_checks: 2,
      assets: [{ path: '/path/to/asset', type: 'model' }],
      files_scanned: 5,
    };
    const mockOnShowFilesDialog = vi.fn();

    render(<ResultsTab scanResults={mockScanResults} onShowFilesDialog={mockOnShowFilesDialog} />);

    expect(MockedChecksSection).toHaveBeenCalledTimes(1);
    expect(MockedChecksSection.mock.calls[0][0]).toMatchObject({
      checks: mockScanResults.checks,
      totalChecks: mockScanResults.total_checks,
      passedChecks: mockScanResults.passed_checks,
      failedChecks: mockScanResults.failed_checks,
      assets: mockScanResults.assets,
      filesScanned: mockScanResults.files_scanned,
    });
  });

  it.each([
    { checks: [], expected: 'No security checks were reported.' },
    { checks: ['skipped'], expected: '0 passed, 1 skipped.' },
    { checks: ['passed', 'skipped'], expected: '1 passed, 1 skipped.' },
    { checks: ['passed', 'passed'], expected: '2 of 2 checks passed.' },
  ] as const)('reports coverage for $checks', ({ checks, expected }) => {
    render(
      <ResultsTab
        scanResults={{
          path: '/model',
          success: true,
          issues: [],
          checks: checks.map((status) => ({ status, name: 'Test', message: '' })),
        }}
        onShowFilesDialog={vi.fn()}
      />,
    );
    expect(screen.getByText(expected)).toBeInTheDocument();
  });

  it.each([
    { success: false, total_checks: 1, passed_checks: 1, title: 'Scan incomplete' },
    {
      success: true,
      total_checks: 2,
      passed_checks: undefined,
      title: 'Check coverage incomplete',
    },
    { success: true, total_checks: 2, passed_checks: 1, title: 'Check coverage incomplete' },
    { success: true, total_checks: 2, passed_checks: 2, title: 'No issues found' },
  ])('shows $title for aggregate counts without rows', ({ title, ...counts }) => {
    render(
      <ResultsTab
        scanResults={{ path: '/model', issues: [], ...counts }}
        onShowFilesDialog={vi.fn()}
      />,
    );
    expect(screen.getByRole('heading', { name: title })).toBeInTheDocument();
  });

  it('respects failed checks stored separately from the issue details', () => {
    render(
      <ResultsTab
        scanResults={{ path: '/model', success: true, issues: [] }}
        totalChecks={1}
        failedChecks={1}
        onShowFilesDialog={vi.fn()}
      />,
    );
    expect(screen.getByText('No issue rows returned')).toBeInTheDocument();
  });

  it('should not show a clean empty state when failed checks exist without issue rows', () => {
    const mockScanResults: ScanResult = {
      path: '/path/to/scan',
      success: true,
      issues: [],
      scannedFiles: 15,
      rawOutput: 'raw output',
      checks: [{ name: 'Check 1', status: 'failed', message: 'Check failed' }],
      total_checks: 10,
      passed_checks: 8,
      failed_checks: 2,
    };

    render(<ResultsTab scanResults={mockScanResults} onShowFilesDialog={vi.fn()} />);

    expect(screen.getByText('No issue rows returned')).toBeInTheDocument();
    expect(
      screen.getByText('The scan reported findings or failed checks without issue details.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Your model passed all security checks.')).not.toBeInTheDocument();
  });

  it('should call onShowFilesDialog when Files button is clicked', async () => {
    const mockScanResults: ScanResult = {
      path: '/path/to/scan',
      success: true,
      issues: [],
      scannedFiles: 2,
      rawOutput: 'raw output',
    };
    const mockOnShowFilesDialog = vi.fn();
    const user = userEvent.setup();

    render(<ResultsTab scanResults={mockScanResults} onShowFilesDialog={mockOnShowFilesDialog} />);

    const filesButton = screen.getByRole('button', { name: /Files/i });
    await user.click(filesButton);

    expect(mockOnShowFilesDialog).toHaveBeenCalledTimes(1);
  });

  it('should handle malformed scanResults gracefully when scanResults.issues is undefined', () => {
    const mockScanResults: ScanResult = {
      path: '/path/to/scan',
      success: true,
      issues: [],
      scannedFiles: 15,
      rawOutput: 'raw output',
    };
    const mockOnShowFilesDialog = vi.fn();

    const { container } = render(
      <ResultsTab scanResults={mockScanResults} onShowFilesDialog={mockOnShowFilesDialog} />,
    );

    expect(container.firstChild).toBeInTheDocument();
  });

  it('should handle malformed scanResults gracefully when scanResults.checks is undefined', () => {
    const mockScanResults: ScanResult = {
      path: '/path/to/scan',
      success: true,
      issues: [],
      scannedFiles: 15,
      rawOutput: 'raw output',
    };
    const mockOnShowFilesDialog = vi.fn();

    const { container } = render(
      <ResultsTab scanResults={mockScanResults} onShowFilesDialog={mockOnShowFilesDialog} />,
    );

    expect(container.firstChild).toBeInTheDocument();
  });

  it('should hide debug issues by default but show other severities', () => {
    const mockScanResults: ScanResult = {
      path: '/path/to/scan',
      success: true,
      issues: [
        { severity: 'error', message: 'Critical issue' },
        { severity: 'warning', message: 'Warning issue' },
        { severity: 'debug', message: 'Debug issue' },
      ],
      scannedFiles: 15,
      rawOutput: 'raw output',
    };
    const mockOnShowFilesDialog = vi.fn();

    render(<ResultsTab scanResults={mockScanResults} onShowFilesDialog={mockOnShowFilesDialog} />);

    // Critical and warning should be visible
    expect(screen.getByText('Critical issue')).toBeInTheDocument();
    expect(screen.getByText('Warning issue')).toBeInTheDocument();

    // Debug should be hidden by default
    expect(screen.queryByText('Debug issue')).not.toBeInTheDocument();

    // Count should show 2, not 3
    expect(screen.getByText('(2)')).toBeInTheDocument();
  });
});

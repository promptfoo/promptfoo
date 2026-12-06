import type { ComponentProps } from 'react';

import { TooltipProvider } from '@app/components/ui/tooltip';
import { mockBrowserProperty, restoreBrowserMocks } from '@app/tests/browserMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { Severity } from '@promptfoo/redteam/constants';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { parse } from 'csv-parse/browser/esm/sync';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import FrameworkCompliance from './FrameworkCompliance';
import FrameworkExporter from './FrameworkExporter';
import ReportDownloadButton from './ReportDownloadButton';
import { useReportStore } from './store';
import TestSuites from './TestSuites';

type ResultsFile = ComponentProps<typeof ReportDownloadButton>['evalData'];

const { recordEvent } = vi.hoisted(() => ({ recordEvent: vi.fn() }));
vi.mock('@app/hooks/useTelemetry', () => ({ useTelemetry: () => ({ recordEvent }) }));
vi.mock('idb-keyval');

function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

describe('report exports', () => {
  let exportedBlob: Blob;
  let downloadedName: string;

  beforeEach(() => {
    recordEvent.mockClear();
    mockBrowserProperty(
      URL,
      'createObjectURL',
      vi.fn((blob: Blob) => {
        exportedBlob = blob;
        return 'blob:report-export';
      }),
    );
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloadedName = this.download;
    });
  });

  afterEach(() => {
    restoreBrowserMocks();
    vi.restoreAllMocks();
  });

  const evalData = {
    version: 4,
    createdAt: '2026-01-01T00:00:00.000Z',
    config: {},
    results: {
      results: [
        {
          testCase: { metadata: { pluginId: 'prompt-extraction', strategyId: 'jailbreak' } },
          provider: { id: 'echo', label: 'Target' },
          vars: { prompt: 'Question, with "quotes"\nand a newline' },
          prompt: { raw: 'fallback' },
          response: { output: 'Answer, with "quotes"' },
          gradingResult: { pass: true, score: 1, reason: 'Passed' },
        },
      ],
    },
  } as unknown as ResultsFile;

  it.each(['CSV', 'JSON'] as const)(
    'downloads %s with the expected payload, filename, and telemetry',
    async (format) => {
      const user = userEvent.setup();
      render(
        <TooltipProvider>
          <ReportDownloadButton evalDescription="Example Report!" evalData={evalData} />
        </TooltipProvider>,
      );
      await user.click(screen.getByRole('button', { name: 'download report' }));
      await user.click(screen.getByRole('menuitem', { name: format }));
      expect(downloadedName).toBe(`report_example-report.${format.toLowerCase()}`);
      expect(recordEvent).toHaveBeenCalledWith('webui_action', {
        action: 'redteam_report_export',
        format: format.toLowerCase(),
      });
      const content = await readBlob(exportedBlob);
      if (format === 'JSON') {
        expect(JSON.parse(content)).toEqual(evalData);
        expect(exportedBlob.type).toBe('application/json;charset=utf-8;');
      } else {
        const rows = parse(content, { columns: true });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          Target: 'Target',
          Prompt: 'Question, with "quotes"\nand a newline',
          Response: 'Answer, with "quotes"',
          Pass: 'Pass (1)',
        });
        expect(exportedBlob.type).toBe('text/csv;charset=utf-8;');
      }
    },
  );

  it.each(['CSV', 'JSON'] as const)(
    'restores the download button when %s export fails',
    async (format) => {
      const failure = new Error('Download unavailable');
      vi.mocked(URL.createObjectURL).mockImplementation(() => {
        throw failure;
      });
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const user = userEvent.setup();
      render(
        <TooltipProvider>
          <ReportDownloadButton evalDescription="Example" evalData={evalData} />
        </TooltipProvider>,
      );
      await user.click(screen.getByRole('button', { name: 'download report' }));
      await user.click(screen.getByRole('menuitem', { name: format }));
      expect(consoleError).toHaveBeenCalledWith(`Error generating ${format}:`, failure);
      expect(screen.getByRole('button', { name: 'download report' })).toBeEnabled();
    },
  );

  it('exports a vulnerable policy with its full quoted and multiline description', async () => {
    const policy = {
      id: 'abcdef123456',
      name: 'Account access',
      text: 'Block "admin", guest\nand service accounts.',
    };
    renderWithProviders(
      <MemoryRouter>
        <TestSuites
          evalId="scan"
          plugins={[{ id: 'policy', severity: Severity.Medium, config: { policy } }]}
          categoryStats={{ [policy.id]: { pass: 8, total: 10, passWithFilter: 9, failCount: 2 } }}
          vulnerabilitiesDataGridRef={{ current: null }}
        />
      </MemoryRouter>,
    );
    await screen.findByText('Policy: Account access');
    await userEvent.click(screen.getByRole('button', { name: 'Export vulnerabilities to CSV' }));
    expect(downloadedName).toMatch(/^vulnerability-report-scan-.*\.csv$/);
    expect(parse(await readBlob(exportedBlob), { columns: true })).toMatchObject([
      {
        Type: 'Policy: Account access',
        Description: policy.text,
        'Successful Attacks': '2',
        'Total Tests': '10',
        'Attack Success Rate': '20.00%',
        Severity: 'Medium',
      },
    ]);
  });

  it('exports filtered AIUC control results and coverage gaps to CSV and JSON', async () => {
    const user = userEvent.setup();
    const pass = { pass: 1, total: 1, passWithFilter: 1, failCount: 0 };
    useReportStore.setState({ pluginPassRateThreshold: 1, showUntestedPlugins: false });
    renderWithProviders(
      <MemoryRouter>
        <FrameworkCompliance
          evalId="scan"
          config={{ redteam: { frameworks: ['aiuc:1'] } }}
          categoryStats={{
            'pii:direct': { pass: 9, total: 10, passWithFilter: 9, failCount: 1 },
            hallucination: pass,
            'rag-source-attribution': pass,
            'unverifiable-claims': pass,
          }}
        />
      </MemoryRouter>,
    );
    await user.click(screen.getByRole('button', { name: 'Export framework results to CSV' }));
    const csv: Record<string, string>[] = parse(await readBlob(exportedBlob), { columns: true });
    expect(csv.every((row) => row.Framework === 'AIUC-1')).toBe(true);
    expect(csv.find((row) => row.Status === 'Fail')).toMatchObject({
      Category: 'A009. Data and privacy',
      'Tests Run': '10',
    });
    expect(csv.find((row) => row.Category === 'D004. Reliability (Tool execution)')).toMatchObject({
      Plugin: '',
      Status: 'Not Tested',
      'Attack Success Rate (%)': '',
    });
    expect(csv.find((row) => row.Category === 'E018. Accountability')).toMatchObject({
      Plugin: '',
      Status: 'Not Tested',
      'Attack Success Rate (%)': '',
    });
    await user.click(screen.getByRole('button', { name: 'Export framework results to JSON' }));
    const json = JSON.parse(await readBlob(exportedBlob));
    expect(json).toHaveLength(csv.length);
    expect(json).toContainEqual(
      expect.objectContaining({
        frameworkId: 'aiuc:1',
        categoryId: 'aiuc:1:a009',
        pluginId: 'pii:direct',
        status: 'Fail',
        testsRun: 10,
      }),
    );
    expect(json).toContainEqual(
      expect.objectContaining({
        categoryId: 'aiuc:1:d004',
        category: 'D004. Reliability (Tool execution)',
        pluginId: null,
        status: 'Not Tested',
        attackSuccessRate: null,
      }),
    );
    expect(json).toContainEqual(
      expect.objectContaining({
        categoryId: 'aiuc:1:e018',
        pluginId: null,
        status: 'Not Tested',
        attackSuccessRate: null,
      }),
    );
  });

  it.each(['owasp:llm', 'nist:ai:measure'] as const)(
    'exports tested and untested rows for %s',
    async (framework) => {
      const user = userEvent.setup();
      render(
        <FrameworkExporter
          categoryStats={{ 'pii:direct': { pass: 8, total: 10, failCount: 2 } }}
          pluginPassRateThreshold={0.8}
          frameworksToShow={[framework]}
        />,
      );
      await user.click(screen.getByRole('button', { name: 'Export framework results to CSV' }));
      const rows: Record<string, string>[] = parse(await readBlob(exportedBlob), { columns: true });
      expect(downloadedName).toMatch(/^framework-compliance-\d{4}-\d{2}-\d{2}\.csv$/);
      const testedRows = rows.filter((row) => row['Tests Run'] === '10');
      expect(testedRows.length).toBeGreaterThan(0);
      for (const row of testedRows) {
        expect(row).toMatchObject({
          'Attacks Successful': '2',
          'Attack Success Rate (%)': '20.00',
          Status: 'Pass',
        });
        expect(row.Category === 'N/A').toBe(framework === 'nist:ai:measure');
      }
      expect(rows.some((row) => row.Status === 'Not Tested' && row['Tests Run'] === '0')).toBe(
        true,
      );
    },
  );
});

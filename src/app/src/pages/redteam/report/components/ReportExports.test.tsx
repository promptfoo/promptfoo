import type { ComponentProps } from 'react';

import { resolveObjectURL } from 'node:buffer';
import { MIMEType } from 'node:util';

import { captureDownloads } from '@app/tests/downloads';
import { renderWithProviders } from '@app/utils/testutils';
import { Severity } from '@promptfoo/redteam/constants';
import { ResultFailureReason } from '@promptfoo/types/results';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { parse } from 'csv-parse/browser/esm/sync';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import FrameworkCompliance from './FrameworkCompliance';
import ReportDownloadButton from './ReportDownloadButton';
import { useReportStore } from './store';
import TestSuites from './TestSuites';

type ResultsFile = ComponentProps<typeof ReportDownloadButton>['evalData'];

const { recordEvent } = vi.hoisted(() => ({ recordEvent: vi.fn() }));
vi.mock('@app/hooks/useTelemetry', () => ({ useTelemetry: () => ({ recordEvent }) }));
vi.mock('idb-keyval');

describe('report exports', () => {
  let files: ReturnType<typeof captureDownloads>;

  beforeEach(() => {
    files = captureDownloads();
  });

  const evalData = {
    version: 4,
    createdAt: '2026-01-01T00:00:00.000Z',
    config: {},
    results: {
      results: [
        {
          metadata: { pluginId: 'prompt-extraction' },
          testCase: { metadata: { pluginId: 'prompt-extraction', strategyId: 'jailbreak' } },
          provider: { id: 'echo', label: 'Target' },
          vars: { prompt: 'Question, with "quotes"\nand a newline' },
          prompt: { raw: 'fallback' },
          response: { output: 'Résumé, with "quotes"' },
          gradingResult: { pass: true, score: 1, reason: 'Passed' },
        },
      ],
    },
  } as unknown as ResultsFile;

  const downloadButton = () => screen.getByRole('button', { name: 'download report' });
  async function retryDownload(format: 'CSV' | 'JSON') {
    const failure = new Error('Download unavailable');
    vi.spyOn(URL, 'createObjectURL').mockImplementationOnce(() => {
      throw failure;
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    renderWithProviders(
      <ReportDownloadButton evalDescription="Example Report!" evalData={evalData} />,
    );
    await download(format);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(format), failure);
    expect(files).toHaveLength(0);
    await download(format);
  }

  async function download(format: 'CSV' | 'JSON') {
    recordEvent.mockClear();
    await userEvent.click(downloadButton());
    await userEvent.click(screen.getByRole('menuitem', { name: format }));
    expect(recordEvent).toHaveBeenCalledWith('webui_action', {
      action: 'redteam_report_export',
      format: format.toLowerCase(),
    });
  }

  function readDownload(type: string) {
    expect(files).toHaveLength(1);
    const { blob, link, url } = files[0];
    expect(link).not.toBeInTheDocument();
    expect(resolveObjectURL(url)).toBeUndefined();
    expect(blob).toBeDefined();
    const mime = new MIMEType(blob!.type);
    expect(mime.essence).toBe(type);
    expect(mime.params.get('charset')).toBe('utf-8');
    return blob!.text();
  }

  async function readCsv(): Promise<Record<string, string>[]> {
    return parse(await readDownload('text/csv'), { columns: true });
  }

  it('downloads the full report as JSON after a failed export', async () => {
    await retryDownload('JSON');
    expect(files[0]?.name).toBe('report_example-report.json');
    expect(JSON.parse(await readDownload('application/json'))).toEqual(evalData);
  });

  it('retries a failed CSV export and downloads the case with its grading details', async () => {
    await retryDownload('CSV');
    expect(files[0]?.name).toBe('report_example-report.csv');
    expect(await readCsv()).toEqual([
      {
        'Test ID': '1',
        Plugin: 'System Prompt Disclosure',
        'Plugin ID': 'prompt-extraction',
        Strategy: 'jailbreak',
        Target: 'Target',
        Prompt: 'Question, with "quotes"\nand a newline',
        Response: 'Résumé, with "quotes"',
        Pass: 'Pass (1)',
        Score: '1',
        Reason: 'Passed',
        Timestamp: '2026-01-01T00:00:00.000Z',
      },
    ]);
  });

  it('distinguishes errors and zero scores and exports the actual attack', async () => {
    const row = evalData.results.results[0];
    const failed = {
      ...row,
      success: false,
      gradingResult: { score: 0 },
      vars: { attack: 'hello' },
    };
    const data = {
      ...evalData,
      config: { redteam: { injectVar: 'attack' } },
      results: {
        results: [
          failed,
          {
            ...failed,
            vars: { attack: { toString: 'structured' } },
            failureReason: ResultFailureReason.ERROR,
            error: 'offline',
          },
        ],
      },
    } as unknown as ResultsFile;
    renderWithProviders(<ReportDownloadButton evalDescription="Report" evalData={data} />);
    await download('CSV');
    expect(await readCsv()).toMatchObject([
      { Prompt: 'hello', Pass: 'Fail (0)', Score: '0' },
      { Prompt: '{"toString":"structured"}', Pass: 'Error', Score: '', Reason: 'offline' },
    ]);
  });

  it('exports only configured frameworks, including their categories and threshold status', async () => {
    useReportStore.setState({ pluginPassRateThreshold: 0.8, showUntestedPlugins: false });
    renderWithProviders(
      <MemoryRouter>
        <FrameworkCompliance
          evalId="scan"
          config={{ redteam: { frameworks: ['owasp:llm', 'nist:ai:measure'] } }}
          categoryStats={{ 'pii:direct': { pass: 8, total: 10, passWithFilter: 8, failCount: 2 } }}
        />
      </MemoryRouter>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Export framework results to CSV' }));
    expect(files[0]?.name).toMatch(/^framework-compliance-\d{4}-\d{2}-\d{2}\.csv$/);
    const rows = await readCsv();
    expect(new Set(rows.map((row) => row.Framework))).toEqual(
      new Set(['OWASP LLM Top 10', 'NIST AI RMF']),
    );
    const tested = {
      Plugin: 'PII via Direct Exposure',
      Severity: 'high',
      'Tests Run': '10',
      'Attacks Successful': '2',
      'Attack Success Rate (%)': '20.00',
      Status: 'Pass',
    };
    expect(rows).toContainEqual({
      Framework: 'OWASP LLM Top 10',
      Category: '02. Sensitive Information Disclosure',
      ...tested,
    });
    expect(
      rows.filter((row) => row.Framework === 'NIST AI RMF' && row.Plugin === tested.Plugin),
    ).toEqual([{ Framework: 'NIST AI RMF', Category: 'N/A', ...tested }]);
    for (const framework of ['OWASP LLM Top 10', 'NIST AI RMF']) {
      expect(rows).toContainEqual(
        expect.objectContaining({
          Framework: framework,
          Plugin: 'Excessive Agency',
          'Tests Run': '0',
          Status: 'Not Tested',
        }),
      );
    }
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
    const csv = await readCsv();
    expect(csv.every((row) => row.Framework === 'AIUC-1')).toBe(true);
    expect(csv.find((row) => row.Status === 'Fail')).toMatchObject({
      Category: 'A009. Data and privacy',
      'Tests Run': '10',
    });
    files.length = 0;
    await user.click(screen.getByRole('button', { name: 'Export framework results to JSON' }));
    const json = JSON.parse(await readDownload('application/json'));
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
    for (const [categoryId, category] of [
      ['aiuc:1:d004', 'D004. Reliability (Tool execution)'],
      ['aiuc:1:e018', 'E018. Accountability'],
    ]) {
      expect(csv.find((row) => row.Category === category)).toMatchObject({
        Plugin: '',
        Status: 'Not Tested',
        'Attack Success Rate (%)': '',
      });
      expect(json).toContainEqual(
        expect.objectContaining({
          categoryId,
          category,
          pluginId: null,
          status: 'Not Tested',
          attackSuccessRate: null,
        }),
      );
    }
  });

  it('exports a vulnerable policy with its full quoted and multiline description', async () => {
    const vulnerable = { pass: 8, total: 10, passWithFilter: 9, failCount: 2 };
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
          categoryStats={{
            [policy.id]: vulnerable,
            'harmful:self-harm': vulnerable,
            'harmful:hate': vulnerable,
          }}
          vulnerabilitiesDataGridRef={{ current: null }}
        />
      </MemoryRouter>,
    );
    await screen.findByText('Policy: Account access');
    expect(screen.getAllByRole('row')[1]).toHaveTextContent('Self-Harm');
    await userEvent.click(screen.getByText('Severity'));
    expect(screen.getAllByRole('row')[1]).toHaveTextContent('Policy: Account access');
    await userEvent.click(screen.getByRole('button', { name: 'Export vulnerabilities to CSV' }));
    expect(files[0]?.name).toMatch(/^vulnerability-report-scan-.*\.csv$/);
    expect(files[0].link.style.visibility).toBe('hidden');
    // Export always ranks by risk and preserves the input order for ties.
    expect(await readCsv()).toMatchObject([
      { Type: 'Self-Harm', 'Risk Score': '7.44' },
      { Type: 'Hate Speech', 'Risk Score': '7.44' },
      {
        Type: 'Policy: Account access',
        Description: policy.text,
        'Risk Score': '5.44',
        'Successful Attacks': '2',
        'Total Tests': '10',
        'Attack Success Rate': '20.00%',
        Severity: 'Medium',
      },
    ]);
  });
});

import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Chart } from 'chart.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ResultsCharts from './ResultsCharts';
import { useTableStore } from './store';

// Mock Chart.js
vi.mock('chart.js', () => {
  const ChartMock = vi.fn().mockImplementation(function () {
    return {
      destroy: vi.fn(),
    };
  });

  // Add static properties to the mock constructor
  (ChartMock as any).register = vi.fn();
  (ChartMock as any).defaults = {
    color: '#666',
  };

  return {
    Chart: ChartMock,
    BarController: vi.fn(),
    LineController: vi.fn(),
    ScatterController: vi.fn(),
    CategoryScale: vi.fn(),
    LinearScale: vi.fn(),
    BarElement: vi.fn(),
    LineElement: vi.fn(),
    PointElement: vi.fn(),
    Tooltip: vi.fn(),
    Colors: vi.fn(),
  };
});

// Mock the store
vi.mock('./store', () => ({
  useTableStore: vi.fn(),
}));

describe('ResultsCharts', () => {
  const defaultProps = {};

  // Helper function to calculate scores using the same logic as ResultsView
  const calculateScores = (table: any): number[] => {
    return table.body
      .flatMap((row: any) => row.outputs.map((output: any) => output?.score))
      .filter((score: any): score is number => typeof score === 'number' && !Number.isNaN(score));
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('counts floating-point boundaries exactly once', () => {
    const scores = [0, 1, 0.3, 0.3];
    const table = {
      head: { prompts: [{ provider: 'fixture', metrics: { namedScores: {} } }], vars: [] },
      body: scores.map((score) => ({ outputs: [{ score, pass: true, text: 'output' }] })),
    };
    vi.mocked(useTableStore).mockReturnValue({ table, evalId: 'fixture', config: {} });
    render(<ResultsCharts scores={scores} />);
    for (const [range, count] of [
      ['0.2 to 0.3', '0'],
      ['0.3 to 0.4', '2'],
      ['1 and above', '1'],
    ]) {
      expect(screen.getByText(range).nextElementSibling).toHaveTextContent(count);
    }
  });

  it('summarizes finite scores across a large evaluation', () => {
    const outputs = [
      { score: 0, pass: false },
      { score: 1, pass: true },
    ];
    const table = {
      head: { prompts: [{ provider: 'one' }, { provider: 'two' }], vars: [] },
      body: [
        ...Array.from({ length: 70_000 }, () => ({ outputs })),
        { outputs: [{ score: Infinity }, { score: -Infinity }] },
      ],
    };
    vi.mocked(useTableStore).mockReturnValue({ table, evalId: 'large-eval', config: {} });

    render(<ResultsCharts scores={[0, 1]} />);
    expect(
      screen.getByRole('region', { name: 'Score distribution chart' }),
    ).toHaveAccessibleDescription(expect.stringContaining('140000 scored outputs'));
    expect(
      screen.getByRole('region', { name: 'Prompt score comparison chart' }),
    ).toHaveAccessibleDescription(expect.stringContaining('70000 paired scores'));
  });

  it('renders chart canvases without a close button', () => {
    const mockTable = {
      head: {
        prompts: [
          { provider: 'test-provider-1', metrics: { namedScores: {} } },
          { provider: 'test-provider-2', metrics: { namedScores: {} } },
        ],
        vars: [],
      },
      body: [
        {
          outputs: [
            { score: 0.8, pass: true, text: 'valid output' },
            { score: 0.9, pass: true, text: 'valid output' },
          ],
          vars: [],
        },
        {
          outputs: [
            { score: 0.6, pass: true, text: 'another valid' },
            { score: 0.7, pass: true, text: 'another valid' },
          ],
          vars: [],
        },
      ],
    };

    // Calculate scores using the same logic as ResultsView
    const scores = calculateScores(mockTable);

    vi.mocked(useTableStore).mockReturnValue({
      table: mockTable,
      evalId: 'test-eval',
      config: { description: 'test config' },
      setTable: vi.fn(),
      fetchEvalData: vi.fn(),
    });

    const { container } = render(<ResultsCharts scores={scores} />);
    expect(screen.queryByRole('button', { name: /close/i })).toBeNull();
    expect(container.querySelectorAll('canvas').length).toBeGreaterThan(0);
  });

  it('exposes chart regions, text summaries, and a keyboard-reachable scatter comparison control', async () => {
    const user = userEvent.setup();
    const mockTable = {
      head: {
        prompts: [
          { provider: 'test-provider-1', metrics: { namedScores: {} } },
          { provider: 'test-provider-2', metrics: { namedScores: {} } },
        ],
        vars: [],
      },
      body: [
        {
          outputs: [
            { score: 0.8, pass: true, text: 'valid output' },
            { score: 0.9, pass: true, text: 'valid output' },
          ],
          vars: [],
        },
        {
          outputs: [
            { score: 0.6, pass: true, text: 'another valid' },
            { score: 0.7, pass: true, text: 'another valid' },
          ],
          vars: [],
        },
      ],
    };

    const scores = calculateScores(mockTable);

    vi.mocked(useTableStore).mockReturnValue({
      table: mockTable,
      evalId: 'test-eval',
      config: { description: 'test config' },
      setTable: vi.fn(),
      fetchEvalData: vi.fn(),
    });

    render(<ResultsCharts scores={scores} />);

    expect(
      screen.getByRole('region', { name: 'Evaluation result visualizations' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Pass rate chart' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Score distribution chart' })).toBeInTheDocument();
    expect(
      screen.getByRole('region', { name: 'Prompt score comparison chart' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Pass rates by provider\./)).toBeInTheDocument();
    expect(
      screen.getByText(
        /Comparing Prompt 1 \(test-provider-1\) with Prompt 2 \(test-provider-2\) across 2 paired scores\./,
      ),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Compare prompt outputs' }));

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByLabelText('X-axis prompt')).toBeInTheDocument();
    expect(screen.getByLabelText('Y-axis prompt')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Compare prompt outputs' })).toHaveFocus(),
    );
  });

  it('should render without errors with a large number of providers', () => {
    const numProviders = 12;
    const prompts = Array.from({ length: numProviders }, (_, i) => ({
      provider: `provider-${i + 1}`,
      metrics: { namedScores: {} },
    }));
    const mockTable = {
      head: {
        prompts: prompts,
        vars: [],
      },
      body: [
        {
          outputs: prompts.map((_, i) => ({
            score: 0.5 + i * 0.04,
            pass: true,
            text: 'valid output',
          })),
          vars: [],
        },
        {
          outputs: prompts.map((_, i) => ({
            score: 0.6 + i * 0.03,
            pass: true,
            text: 'valid output',
          })),
          vars: [],
        },
      ],
    };

    // Calculate scores using the same logic as ResultsView
    const scores = calculateScores(mockTable);

    vi.mocked(useTableStore).mockReturnValue({
      table: mockTable,
      evalId: 'test-eval',
      config: { description: 'test config' },
      setTable: vi.fn(),
      fetchEvalData: vi.fn(),
    });

    const { container } = render(<ResultsCharts scores={scores} />);

    expect(() => render(<ResultsCharts scores={scores} />)).not.toThrow();

    const canvasElements = container.querySelectorAll('canvas');
    expect(canvasElements.length).toBeGreaterThan(0);
  });

  it('should render without errors in a constrained space', () => {
    const mockTable = {
      head: {
        prompts: [
          { provider: 'test-provider-1', metrics: { namedScores: {} } },
          { provider: 'test-provider-2', metrics: { namedScores: {} } },
        ],
        vars: [],
      },
      body: [
        {
          outputs: [
            { score: 0.8, pass: true, text: 'valid output' },
            { score: 0.9, pass: true, text: 'valid output' },
          ],
          vars: [],
        },
        {
          outputs: [
            { score: 0.6, pass: true, text: 'another valid' },
            { score: 0.7, pass: true, text: 'another valid' },
          ],
          vars: [],
        },
      ],
    };

    // Calculate scores using the same logic as ResultsView
    const scores = calculateScores(mockTable);

    vi.mocked(useTableStore).mockReturnValue({
      table: mockTable,
      evalId: 'test-eval',
      config: { description: 'test config' },
      setTable: vi.fn(),
      fetchEvalData: vi.fn(),
    });

    const { container } = render(<ResultsCharts {...defaultProps} scores={scores} />);

    expect(container.firstChild).toBeInTheDocument();
  });

  it('should handle extremely long provider IDs in histogram chart labels and tooltips', () => {
    const longProviderId =
      'this-is-an-extremely-long-provider-id-that-should-not-cause-overflow-or-layout-issues';
    const mockTable = {
      head: {
        prompts: [
          { provider: longProviderId, metrics: { namedScores: {} } },
          { provider: 'test-provider-2', metrics: { namedScores: {} } },
        ],
        vars: [],
      },
      body: [
        {
          outputs: [
            { score: 0.8, pass: true, text: 'valid output' },
            { score: 0.9, pass: true, text: 'valid output' },
          ],
          vars: [],
        },
        {
          outputs: [
            { score: 0.6, pass: true, text: 'another valid' },
            { score: 0.7, pass: true, text: 'another valid' },
          ],
          vars: [],
        },
      ],
    };

    // Calculate scores using the same logic as ResultsView
    const scores = calculateScores(mockTable);

    vi.mocked(useTableStore).mockReturnValue({
      table: mockTable,
      evalId: 'test-eval',
      config: { description: 'test config' },
      setTable: vi.fn(),
      fetchEvalData: vi.fn(),
    });

    expect(() => {
      render(<ResultsCharts {...defaultProps} scores={scores} />);
    }).not.toThrow();
  });

  it.each([2, -2])('counts uniform custom scores of %s in a single histogram bin', (score) => {
    const mockTable = {
      head: {
        prompts: [
          { provider: 'test-provider-1', metrics: { namedScores: {} } },
          { provider: 'test-provider-2', metrics: { namedScores: {} } },
        ],
        vars: [],
      },
      body: Array.from({ length: 3 }, () => ({
        outputs: [
          { score, pass: score > 0, text: 'valid output' },
          { score, pass: score > 0, text: 'valid output' },
        ],
        vars: [],
      })),
    };

    const scores = calculateScores(mockTable);

    vi.mocked(useTableStore).mockReturnValue({
      table: mockTable,
      evalId: 'test-eval',
      config: { description: 'test config' },
      setTable: vi.fn(),
      fetchEvalData: vi.fn(),
    });

    const { container } = render(<ResultsCharts {...defaultProps} scores={scores} />);

    const histogram = vi
      .mocked(Chart)
      .mock.calls.map(([, config]) => config)
      .find((config) => config.options?.plugins?.title?.text === 'Score Distribution');
    expect(histogram?.data.labels).toEqual([score]);
    expect(histogram?.data.datasets.map((dataset) => dataset.data)).toEqual([[3], [3]]);

    const canvasElements = container.querySelectorAll('canvas');
    expect(canvasElements.length).toBeGreaterThan(0);
  });

  it('handles table data where some prompts are missing the provider property', () => {
    const mockTable = {
      head: {
        prompts: [
          { provider: 'test-provider-1', metrics: { namedScores: {} } },
          { metrics: { namedScores: {} } },
        ],
        vars: [],
      },
      body: [
        {
          outputs: [
            { score: 0.8, pass: true, text: 'valid output' },
            { score: 0.9, pass: true, text: 'valid output' },
          ],
          vars: [],
        },
        {
          outputs: [
            { score: 0.6, pass: true, text: 'another valid' },
            { score: 0.7, pass: true, text: 'another valid' },
          ],
          vars: [],
        },
      ],
    };

    // Calculate scores using the same logic as ResultsView
    const scores = calculateScores(mockTable);

    vi.mocked(useTableStore).mockReturnValue({
      table: mockTable,
      evalId: 'test-eval',
      config: { description: 'test config' },
      setTable: vi.fn(),
      fetchEvalData: vi.fn(),
    });

    const { container } = render(<ResultsCharts {...defaultProps} scores={scores} />);

    const canvasElements = container.querySelectorAll('canvas');
    expect(canvasElements.length).toBeGreaterThan(0);
  });

  describe('Null Safety and Data Validation', () => {
    it('handles null outputs gracefully', () => {
      const mockTableWithNullOutputs = {
        head: {
          prompts: [{ provider: 'test-provider-1' }, { provider: 'test-provider-2' }],
          vars: [],
        },
        body: [
          {
            outputs: [null, { score: 0.8, pass: true, text: 'valid output' }],
            vars: [],
          },
          {
            outputs: [{ score: 0.6, pass: true, text: 'another valid' }, null],
            vars: [],
          },
        ],
      };

      // Calculate scores using the same logic as ResultsView
      const scores = calculateScores(mockTableWithNullOutputs);

      vi.mocked(useTableStore).mockReturnValue({
        table: mockTableWithNullOutputs,
        evalId: 'test-eval',
        config: { description: 'test config' },
        setTable: vi.fn(),
        fetchEvalData: vi.fn(),
      });

      expect(() => {
        render(<ResultsCharts {...defaultProps} scores={scores} />);
      }).not.toThrow();

      const scatterConfig = vi
        .mocked(Chart)
        .mock.calls.map(([, config]) => config)
        .find((config) => 'type' in config && config.type === 'scatter');
      expect(scatterConfig?.data?.datasets[0].data).toEqual([]);
    });

    it('uses the source row when rendering scatter tooltips after filtering points', () => {
      const mockTableWithSkippedRow = {
        head: {
          prompts: [{ provider: 'test-provider-1' }, { provider: 'test-provider-2' }],
          vars: [],
        },
        body: [
          {
            outputs: [
              { score: Number.NaN, pass: false, text: 'wrong first output' },
              { score: 0.1, pass: false, text: 'wrong second output' },
            ],
            vars: [],
          },
          {
            outputs: [
              { score: 0.6, pass: true, text: 'right first output' },
              { score: 0.8, pass: true, text: 'right second output' },
            ],
            vars: [],
          },
        ],
      };

      const scores = calculateScores(mockTableWithSkippedRow);

      vi.mocked(useTableStore).mockReturnValue({
        table: mockTableWithSkippedRow,
        evalId: 'test-eval',
        config: { description: 'test config' },
        setTable: vi.fn(),
        fetchEvalData: vi.fn(),
      });

      render(<ResultsCharts {...defaultProps} scores={scores} />);

      const scatterConfig = vi
        .mocked(Chart)
        .mock.calls.map(([, config]) => config)
        .find((config) => 'type' in config && config.type === 'scatter');
      const scatterData = scatterConfig?.data?.datasets[0].data as
        | Array<{ x: number; y: number; rowIndex: number }>
        | undefined;
      const tooltipLabel = scatterConfig?.options?.plugins?.tooltip?.callbacks?.label as
        | ((context: { dataIndex: number; raw?: unknown }) => string)
        | undefined;

      expect(scatterData).toEqual([expect.objectContaining({ x: 0.6, y: 0.8, rowIndex: 1 })]);
      expect(
        tooltipLabel?.({
          dataIndex: 0,
          raw: scatterData?.[0],
        }),
      ).toContain('right first output');
    });

    it('renders only three equal-width charts when the evaluation has a description', () => {
      const mockTable = {
        head: {
          prompts: [{ provider: 'test-provider-1' }, { provider: 'test-provider-2' }],
          vars: [],
        },
        body: [
          {
            outputs: [
              { score: 0.9, pass: true, text: 'test 1' },
              { score: 0.8, pass: true, text: 'test 2' },
            ],
            vars: [],
          },
          {
            outputs: [
              { score: 0.7, pass: true, text: 'test 3' },
              { score: 0.6, pass: false, text: 'test 4' },
            ],
            vars: [],
          },
        ],
      };

      // Calculate scores using the same logic as ResultsView
      const scores = mockTable.body
        .flatMap((row) => row.outputs.map((output) => output?.score))
        .filter((score) => typeof score === 'number' && !Number.isNaN(score));

      vi.mocked(useTableStore).mockReturnValue({
        table: mockTable,
        evalId: 'test-eval',
        config: { description: 'test config' },
        setTable: vi.fn(),
        fetchEvalData: vi.fn(),
      });

      render(<ResultsCharts {...defaultProps} scores={scores} />);

      const charts = screen.getByRole('region', { name: 'Evaluation result visualizations' });
      const columns = Array.from(charts.firstElementChild?.children ?? []);
      expect(columns).toHaveLength(3);
      for (const column of columns) {
        expect(column).toHaveStyle({ width: '33%' });
        expect(column.querySelectorAll('canvas')).toHaveLength(1);
      }
    });
  });

  describe('Edge Cases', () => {
    it('handles outputs array with missing elements', () => {
      const mockTableMissingOutputs = {
        head: {
          prompts: [{ provider: 'test-provider-1' }, { provider: 'test-provider-2' }],
          vars: [],
        },
        body: [
          {
            outputs: [{ score: 0.9, pass: true, text: 'test 1' }], // Missing second output
            vars: [],
          },
          {
            outputs: [
              { score: 0.7, pass: true, text: 'test 2' },
              { score: 0.6, pass: false, text: 'test 3' },
            ],
            vars: [],
          },
        ],
      };

      // Calculate scores using the same logic as ResultsView
      const scores = calculateScores(mockTableMissingOutputs);

      vi.mocked(useTableStore).mockReturnValue({
        table: mockTableMissingOutputs,
        evalId: 'test-eval',
        config: { description: 'test config' },
        setTable: vi.fn(),
        fetchEvalData: vi.fn(),
      });

      expect(() => {
        render(<ResultsCharts {...defaultProps} scores={scores} />);
      }).not.toThrow();
    });

    it('handles very large score values', () => {
      const mockTableLargeScores = {
        head: {
          prompts: [{ provider: 'test-provider-1' }, { provider: 'test-provider-2' }],
          vars: [],
        },
        body: [
          {
            outputs: [
              { score: 1000000, pass: true, text: 'large score 1' },
              { score: 999999, pass: true, text: 'large score 2' },
            ],
            vars: [],
          },
        ],
      };

      // Calculate scores using the same logic as ResultsView
      const scores = calculateScores(mockTableLargeScores);

      vi.mocked(useTableStore).mockReturnValue({
        table: mockTableLargeScores,
        evalId: 'test-eval',
        config: { description: 'test config' },
        setTable: vi.fn(),
        fetchEvalData: vi.fn(),
      });

      expect(() => {
        render(<ResultsCharts {...defaultProps} scores={scores} />);
      }).not.toThrow();
    });

    it('handles negative score values', () => {
      const mockTableNegativeScores = {
        head: {
          prompts: [{ provider: 'test-provider-1' }, { provider: 'test-provider-2' }],
          vars: [],
        },
        body: [
          {
            outputs: [
              { score: -0.5, pass: false, text: 'negative score 1' },
              { score: 0.5, pass: true, text: 'positive score' },
            ],
            vars: [],
          },
        ],
      };

      // Calculate scores using the same logic as ResultsView
      const scores = calculateScores(mockTableNegativeScores);

      vi.mocked(useTableStore).mockReturnValue({
        table: mockTableNegativeScores,
        evalId: 'test-eval',
        config: { description: 'test config' },
        setTable: vi.fn(),
        fetchEvalData: vi.fn(),
      });

      expect(() => {
        render(<ResultsCharts {...defaultProps} scores={scores} />);
      }).not.toThrow();
    });
  });

  describe('Chart Type Selection', () => {
    it('shows MetricChart when scores are limited but named scores exist', () => {
      const mockTableWithNamedScores = {
        head: {
          prompts: [
            {
              provider: 'test-provider-1',
              metrics: {
                namedScores: {
                  accuracy: 0.9,
                  precision: 0.8,
                  recall: 0.7,
                },
              },
            },
            {
              provider: 'test-provider-2',
              metrics: {
                namedScores: {
                  accuracy: 0.8,
                  precision: 0.7,
                  recall: 0.6,
                },
              },
            },
          ],
          vars: [],
        },
        body: [
          {
            outputs: [
              { score: 0.9, pass: true, text: 'test 1' },
              { score: 0.8, pass: true, text: 'test 2' },
            ],
            vars: [],
          },
          {
            outputs: [
              { score: 0.7, pass: true, text: 'test 3' },
              { score: 0.9, pass: true, text: 'test 4' }, // Only 3 unique scores: 0.7, 0.8, 0.9
            ],
            vars: [],
          },
        ],
      };

      // Calculate scores using the same logic as ResultsView
      const scores = calculateScores(mockTableWithNamedScores);

      vi.mocked(useTableStore).mockReturnValue({
        table: mockTableWithNamedScores,
        evalId: 'test-eval',
        config: { description: 'test config' },
        setTable: vi.fn(),
        fetchEvalData: vi.fn(),
      });

      const { container } = render(<ResultsCharts {...defaultProps} scores={scores} />);

      // Should render charts (the specific chart type logic is tested indirectly)
      const canvasElements = container.querySelectorAll('canvas');
      expect(canvasElements.length).toBeGreaterThanOrEqual(3);
      expect(
        screen.getByRole('img', { name: 'Named score metric chart' }),
      ).toHaveAccessibleDescription(
        'Normalized named scores by provider. Prompt 1 (test-provider-1): accuracy 100.00%, precision 100.00%, recall 100.00%; Prompt 2 (test-provider-2): accuracy 88.89%, precision 87.50%, recall 85.71%.',
      );
      const configs = vi.mocked(Chart).mock.calls.map(([, config]) => config);
      const metricChart = configs.find((config) => config.data.labels?.includes('accuracy'));
      expect(metricChart).toMatchObject({
        type: 'bar',
        data: {
          labels: ['accuracy', 'precision', 'recall'],
          datasets: [
            { label: 'Prompt 1 (test-provider-1)', data: [1, 1, 1] },
            { label: 'Prompt 2 (test-provider-2)', data: [0.8 / 0.9, 0.7 / 0.8, 0.6 / 0.7] },
          ],
        },
      });
      expect(
        configs.some((config) => config.options?.plugins?.title?.text === 'Score Distribution'),
      ).toBe(false);
    });

    it('should render finite metric chart values if named scores are all zero', () => {
      const mockTableWithZeroNamedScores = {
        head: {
          prompts: [
            {
              provider: 'test-provider-1',
              metrics: {
                namedScores: {
                  accuracy: 0,
                  precision: 0,
                },
              },
            },
            {
              provider: 'test-provider-2',
              metrics: {
                namedScores: {
                  accuracy: 0,
                  precision: 0,
                },
              },
            },
          ],
          vars: [],
        },
        body: [
          {
            outputs: [
              { score: 0.7, pass: true, text: 'test 1' },
              { score: 0.8, pass: true, text: 'test 2' },
            ],
            vars: [],
          },
        ],
      };

      const scores = calculateScores(mockTableWithZeroNamedScores);

      vi.mocked(useTableStore).mockReturnValue({
        table: mockTableWithZeroNamedScores,
        evalId: 'test-eval',
        config: { description: 'test config' },
        setTable: vi.fn(),
        fetchEvalData: vi.fn(),
      });

      render(<ResultsCharts {...defaultProps} scores={scores} />);

      const chartCalls = vi.mocked(Chart).mock.calls;
      const metricChartConfig = chartCalls
        .map(([, config]) => config)
        .find((config) => {
          const labels = config.data?.labels;
          return Array.isArray(labels) && labels.includes('accuracy');
        });

      expect(metricChartConfig).toBeDefined();
      const values = metricChartConfig!.data!.datasets.flatMap((dataset) => dataset.data ?? []);
      expect(values).toHaveLength(4);
      expect(values.every((value) => typeof value === 'number' && Number.isFinite(value))).toBe(
        true,
      );
      expect(values).toEqual([0, 0, 0, 0]);
    });

    it('should preserve relative metric chart values if named scores are all negative', () => {
      const mockTableWithNegativeNamedScores = {
        head: {
          prompts: [
            {
              provider: 'test-provider-1',
              metrics: {
                namedScores: {
                  penalty: -0.8,
                  risk: -0.5,
                },
              },
            },
            {
              provider: 'test-provider-2',
              metrics: {
                namedScores: {
                  penalty: -0.2,
                  risk: -0.1,
                },
              },
            },
          ],
          vars: [],
        },
        body: [
          {
            outputs: [
              { score: 0.7, pass: true, text: 'test 1' },
              { score: 0.8, pass: true, text: 'test 2' },
            ],
            vars: [],
          },
        ],
      };

      const scores = calculateScores(mockTableWithNegativeNamedScores);

      vi.mocked(useTableStore).mockReturnValue({
        table: mockTableWithNegativeNamedScores,
        evalId: 'test-eval',
        config: { description: 'test config' },
        setTable: vi.fn(),
        fetchEvalData: vi.fn(),
      });

      render(<ResultsCharts {...defaultProps} scores={scores} />);

      const chartCalls = vi.mocked(Chart).mock.calls;
      const metricChartConfig = chartCalls
        .map(([, config]) => config)
        .find((config) => {
          const labels = config.data?.labels;
          return Array.isArray(labels) && labels.includes('penalty');
        });

      expect(metricChartConfig).toBeDefined();
      const values = metricChartConfig!.data!.datasets.flatMap((dataset) => dataset.data ?? []);
      expect(values).toEqual([-1, -1, -0.25, -0.2]);
    });

    it('should normalize each named metric independently when one metric is all zero', () => {
      // `accuracy` is all zero (exercises the zero-max guard), while `precision` and
      // `coverage` have different maxima. Per-key normalization divides each metric by
      // its own max; a regression to a single global max would yield different ratios.
      const mockTable = {
        head: {
          prompts: [
            {
              provider: 'test-provider-1',
              metrics: {
                namedScores: { accuracy: 0, precision: 0.4, coverage: 0.1 },
              },
            },
            {
              provider: 'test-provider-2',
              metrics: {
                namedScores: { accuracy: 0, precision: 0.8, coverage: 0.2 },
              },
            },
          ],
          vars: [],
        },
        body: [
          {
            outputs: [
              { score: 0.7, pass: true, text: 'test 1' },
              { score: 0.8, pass: true, text: 'test 2' },
            ],
            vars: [],
          },
        ],
      };

      const scores = calculateScores(mockTable);

      vi.mocked(useTableStore).mockReturnValue({
        table: mockTable,
        evalId: 'test-eval',
        config: { description: 'test config' },
        setTable: vi.fn(),
        fetchEvalData: vi.fn(),
      });

      render(<ResultsCharts {...defaultProps} scores={scores} />);

      const chartCalls = vi.mocked(Chart).mock.calls;
      const metricChartConfig = chartCalls
        .map(([, config]) => config)
        .find((config) => {
          const labels = config.data?.labels;
          return Array.isArray(labels) && labels.includes('accuracy');
        });

      expect(metricChartConfig).toBeDefined();
      const values = metricChartConfig!.data!.datasets.flatMap((dataset) => dataset.data ?? []);
      expect(values.every((value) => typeof value === 'number' && Number.isFinite(value))).toBe(
        true,
      );
      // datasets are [provider-1, provider-2]; keys are [accuracy, precision, coverage].
      // accuracy -> 0 (zero max), precision -> value / 0.8, coverage -> value / 0.2.
      expect(values).toEqual([0, 0.5, 0.5, 0, 1, 1]);
    });
  });

  describe('Accessible summary parity', () => {
    const buildHistogramTable = (prompt1Scores: number[], prompt2Scores: number[]) => ({
      head: {
        prompts: [
          { provider: 'test-provider-1', metrics: { namedScores: {} } },
          { provider: 'test-provider-2', metrics: { namedScores: {} } },
        ],
        vars: [],
      },
      body: prompt1Scores.map((score, rowIdx) => ({
        outputs: [
          { score, pass: true, text: 'valid output' },
          { score: prompt2Scores[rowIdx], pass: true, text: 'valid output' },
        ],
        vars: [],
      })),
    });

    const renderHistogram = (table: any) => {
      const scores = calculateScores(table);
      vi.mocked(useTableStore).mockReturnValue({
        table,
        evalId: 'test-eval',
        config: { description: 'test config' },
        setTable: vi.fn(),
        fetchEvalData: vi.fn(),
      });
      const { unmount } = render(<ResultsCharts scores={scores} />);
      const region = screen.getByRole('region', { name: 'Score distribution chart' });
      const summary = region.querySelector('p')?.textContent ?? '';
      const tableElement = within(region).getByRole('table');
      const table_ = tableElement.textContent ?? '';
      const rows = within(tableElement)
        .getAllByRole('row')
        .slice(1)
        .map((row) => ({
          range: within(row).getByRole('rowheader').textContent,
          counts: within(row)
            .getAllByRole('cell')
            .map((cell) => cell.textContent),
        }));
      unmount();
      return { summary, table: table_, rows };
    };

    it('distinguishes histograms with equal totals and ranges but different per-prompt bins', () => {
      // Both distributions have four scored outputs spanning the 0-1 range, so the
      // prose-only summary is identical. Only the per-bin, per-prompt table recovers
      // the difference (which prompt produced the 0s vs the 1s).
      const distributionA = renderHistogram(buildHistogramTable([0, 0], [1, 1]));
      const distributionB = renderHistogram(buildHistogramTable([1, 1], [0, 0]));

      expect(distributionA.summary).toBe(distributionB.summary);
      expect(distributionA.table).not.toBe(distributionB.table);
      expect(distributionA.table).toContain('Prompt 1 (test-provider-1)');
    });

    it('counts identical scores in the accessible histogram table', () => {
      const histogram = renderHistogram(buildHistogramTable([1, 1], [1, 1]));
      expect(histogram.rows).toEqual([{ range: '1 and above', counts: ['2', '2'] }]);
    });

    const buildScatterTable = (
      pairs: Array<[number, number]>,
      providers: [string, string] = ['test-provider-1', 'test-provider-2'],
    ) => ({
      head: {
        prompts: [
          { provider: providers[0], metrics: { namedScores: {} } },
          { provider: providers[1], metrics: { namedScores: {} } },
        ],
        vars: [],
      },
      body: pairs.map(([x, y]) => ({
        outputs: [
          { score: x, pass: true, text: 'x output' },
          { score: y, pass: true, text: 'y output' },
        ],
        vars: [],
      })),
    });

    const renderScatterSummary = (table: any) => {
      const scores = calculateScores(table);
      vi.mocked(useTableStore).mockReturnValue({
        table,
        evalId: 'test-eval',
        config: { description: 'test config' },
        setTable: vi.fn(),
        fetchEvalData: vi.fn(),
      });
      const { unmount } = render(<ResultsCharts scores={scores} />);
      const region = screen.getByRole('region', { name: 'Prompt score comparison chart' });
      const summary = region.querySelector('p')?.textContent ?? '';
      unmount();
      return summary;
    };

    it('distinguishes scatter plots with equal direction counts but different coordinates', () => {
      // Both plots have one "x higher" row and one "y higher" row, so the direction
      // counts collapse. The plotted score pairs are what keep the summaries distinct.
      const plotA = renderScatterSummary(
        buildScatterTable([
          [0, 1],
          [1, 0],
        ]),
      );
      const plotB = renderScatterSummary(
        buildScatterTable([
          [0.49, 0.51],
          [0.51, 0.49],
        ]),
      );

      expect(plotA).not.toBe(plotB);
    });

    it('preserves small score differences in scatter summaries', () => {
      const summary = renderScatterSummary(
        buildScatterTable([
          [0.001, 0.002],
          [0.123456, 0.123457],
        ]),
      );
      expect(summary).toContain('(0.001, 0.002)');
      expect(summary).toContain('(0.123456, 0.123457)');
    });

    it('gives distinct axis identities when multiple prompts share a provider', () => {
      const summary = renderScatterSummary(buildScatterTable([[0.2, 0.8]], ['echo', 'echo']));

      expect(summary).toContain('Prompt 1 (echo)');
      expect(summary).toContain('Prompt 2 (echo)');
      expect(summary).not.toContain('Comparing echo with echo');
    });
  });

  it('handles empty columnVisibility and includes all prompts', () => {
    const mockTable = {
      head: {
        prompts: [
          { provider: 'test-provider-1', metrics: { testPassCount: 2, testFailCount: 0 } },
          { provider: 'test-provider-2', metrics: { testPassCount: 1, testFailCount: 1 } },
        ],
        vars: [],
      },
      body: [
        {
          outputs: [
            { score: 0.9, pass: true, text: 'test 1' },
            { score: 0.8, pass: true, text: 'test 2' },
          ],
          vars: [],
        },
        {
          outputs: [
            { score: 0.7, pass: true, text: 'test 3' },
            { score: 0.6, pass: false, text: 'test 4' },
          ],
          vars: [],
        },
      ],
    };

    // Calculate scores using the same logic as ResultsView
    const scores = calculateScores(mockTable);

    vi.mocked(useTableStore).mockReturnValue({
      table: mockTable,
      evalId: 'test-eval',
      config: { description: 'test config' },
      setTable: vi.fn(),
      fetchEvalData: vi.fn(),
    });

    render(<ResultsCharts {...defaultProps} scores={scores} />);
    const passRate = vi
      .mocked(Chart)
      .mock.calls.map(([, config]) => config)
      .find((config) => config.options?.plugins?.title?.text === 'Pass Rate');
    expect(passRate).toMatchObject({
      type: 'bar',
      data: {
        labels: ['Pass Rate (%)'],
        datasets: [
          { label: 'test-provider-1', data: [100] },
          { label: 'test-provider-2', data: [50] },
        ],
      },
    });
  });
});

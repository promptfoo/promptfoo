import { render, renderHook, screen } from '@testing-library/react';
import { Chart } from 'chart.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { usePromptPassMetrics } from './hooks';
import ResultsCharts from './ResultsCharts';
import { useTableStore } from './store';
import { isFiniteScore } from './utils';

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
      .filter(isFiniteScore);
  };

  beforeEach(() => {
    vi.clearAllMocks();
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
    expect(screen.queryByRole('button')).toBeNull();
    expect(container.querySelectorAll('canvas')).toHaveLength(3);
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

    expect(screen.getByRole('heading', { name: 'Score distribution' })).toBeInTheDocument();
    const histogram = vi.mocked(Chart).mock.calls[1][1];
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

      const { container } = render(<ResultsCharts {...defaultProps} scores={scores} />);

      const canvases = container.querySelectorAll('canvas');
      expect(canvases).toHaveLength(3);
      for (const canvas of canvases) {
        expect(canvas.parentElement).toHaveStyle({ width: '33%' });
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

  describe('Histogram bin boundaries', () => {
    function renderHistogram(scores: number[]) {
      vi.mocked(useTableStore).mockReturnValue({
        table: {
          head: {
            prompts: [
              { provider: 'first', metrics: { namedScores: {} } },
              { provider: 'second', metrics: { namedScores: {} } },
            ],
            vars: [],
          },
          body: scores.map((score) => ({
            outputs: [{ score }, { score }],
            vars: [],
          })),
        },
      });
      render(<ResultsCharts scores={scores} />);
      return vi.mocked(Chart).mock.calls[1][1];
    }

    it.each([
      ['decimal boundaries', [0, 0.1, 0.2, 0.3, 0.6, 1]],
      ['negative and unbounded scores', [-2, -1.5, -1, 0, 1, 2, 3]],
      ['uniform integer scores', [2, 2, 2]],
      [
        'non-finite scores',
        [0, 0.3, 1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
      ],
    ])('counts every finite loaded score exactly once with %s', (_name, scores) => {
      const config = renderHistogram(scores);
      for (const dataset of config.data.datasets) {
        const counts = dataset.data as number[];
        expect(counts.reduce((total, count) => total + count, 0)).toBe(
          scores.filter(Number.isFinite).length,
        );
      }
    });

    it('assigns decimal boundary values to one bin and includes the maximum boundary', () => {
      const config = renderHistogram([0, 0.1, 0.2, 0.3, 0.6, 1]);
      expect(config.data.datasets[0].data).toEqual([1, 1, 1, 1, 0, 0, 1, 0, 0, 0, 1]);
    });

    it('keeps finite bin edges when the score range exceeds Number.MAX_VALUE', () => {
      const config = renderHistogram([-Number.MAX_VALUE, 0, Number.MAX_VALUE]);
      expect(config.data.labels?.every(isFiniteScore)).toBe(true);
      expect(config.data.datasets[0].data).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    });

    it('shows a zero upper boundary in negative-score tooltips', () => {
      const config = renderHistogram([-1, -0.2, 0, 1]);
      const tooltip = config.options!.plugins!.tooltip!.callbacks!.label!;
      expect(tooltip.call({} as any, { dataIndex: 4 } as any)).toBe('-0.2 <= score < 0');
    });
  });

  it('includes runtime errors in full-eval pass rates while preserving legacy counters', () => {
    const counts = [
      { testPassCount: 1, testFailCount: 0, testErrorCount: 1 },
      { testPassCount: 0, testFailCount: 0, testErrorCount: 2 },
      { testPassCount: 1, testFailCount: 1 },
      {},
      { testPassCount: 1, testFailCount: -1, testErrorCount: 1 },
    ];
    vi.mocked(useTableStore).mockReturnValue({
      table: {
        head: {
          prompts: counts.map((metrics, index) => ({ provider: `provider-${index}`, metrics })),
          vars: [],
        },
        body: [{ outputs: counts.map(() => ({ score: 1, pass: true })), vars: [] }],
      },
      filteredMetrics: counts.map(() => ({ testPassCount: 1, testFailCount: 0 })),
    });
    const { result } = renderHook(usePromptPassMetrics);
    expect(result.current.testCounts[0]).toEqual({ total: 2, filtered: 1 });
    expect(result.current.passRates[0]).toEqual({ total: 50, filtered: 100 });
    render(<ResultsCharts scores={[1]} />);
    const config = vi.mocked(Chart).mock.calls[0][1];
    expect(config.data.datasets.map((dataset) => dataset.data)).toEqual([
      [50],
      [0],
      [50],
      [0],
      [100],
    ]);
  });

  describe('Metric meaning and chart scope', () => {
    function renderMetrics(namedScores: Record<string, number>[], scores = [0, 1]) {
      vi.mocked(useTableStore).mockReturnValue({
        table: {
          head: {
            prompts: namedScores.map((values, index) => ({
              provider: `provider-${index}`,
              metrics: {
                namedScores: values,
                namedScoresCount: { accuracy: index === 0 ? 8 : 4 },
                testPassCount: 1,
                testFailCount: 1,
              },
            })),
            vars: [],
          },
          body: scores.map((score) => ({
            outputs: namedScores.map(() => ({ score, pass: true })),
            vars: [],
          })),
        },
      });
      const view = render(<ResultsCharts scores={scores} />);
      return { ...view, config: vi.mocked(Chart).mock.calls[1][1] };
    }

    it('describes normalized totals as relative scores and includes the original score', () => {
      // Both prompts have 50% accuracy (4/8 and 2/4). Relative totals remain 100% and 50%.
      const { config } = renderMetrics([
        { accuracy: 4, precision: 2 },
        { accuracy: 2, precision: 2 },
      ]);
      expect(config.data.datasets.map((dataset) => dataset.data)).toEqual([
        [1, 1],
        [0.5, 1],
      ]);
      const tooltip = config.options!.plugins!.tooltip!.callbacks!.label!;
      const invokeTooltip = (datasetIndex: number, y: number) =>
        tooltip.call({} as any, { datasetIndex, dataIndex: 0, parsed: { y } } as any);
      expect(invokeTooltip(0, 1)).toBe('accuracy: 4 (100.00% relative score)');
      expect(invokeTooltip(1, 0.5)).toBe('accuracy: 2 (50.00% relative score)');
      expect(config.options!.scales!.y).toMatchObject({
        title: { display: true, text: 'Relative score (%)' },
      });
      expect(screen.getByRole('heading', { name: 'Relative metric scores' })).toBeInTheDocument();
      expect(screen.getAllByText('Full eval')).toHaveLength(2);
      expect(screen.getAllByText('Loaded page')).toHaveLength(1);
    });

    it('includes finite metrics from later prompts without turning missing values into zero', () => {
      const { config } = renderMetrics([
        { accuracy: 0, invalid: Number.NaN },
        { precision: 2, invalid: Number.POSITIVE_INFINITY },
        { accuracy: 4, precision: 1, invalid: Number.NEGATIVE_INFINITY },
      ]);
      expect(config.data.labels).toEqual(['accuracy', 'precision']);
      expect(config.data.datasets.map((dataset) => dataset.data)).toEqual([
        [0, null],
        [null, 1],
        [1, 0.5],
      ]);
      expect(screen.getByRole('heading', { name: 'Relative metric scores' })).toBeInTheDocument();
    });

    it('keeps negative values when positive and missing values coexist', () => {
      const { config } = renderMetrics([
        { mixed: -4, negative: -2 },
        { mixed: 2, later: 0 },
      ]);
      expect(config.data.labels).toEqual(['mixed', 'negative', 'later']);
      expect(config.data.datasets.map((dataset) => dataset.data)).toEqual([
        [-2, -1, null],
        [1, null, 0],
      ]);
    });

    it('marks distribution and comparison charts as limited to the loaded page', () => {
      renderMetrics([{}, {}], [0, 0.25, 0.5, 0.75, 1]);
      expect(screen.getByRole('heading', { name: 'Score distribution' })).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Prompt score comparison' })).toBeInTheDocument();
      expect(screen.getAllByText('Full eval')).toHaveLength(1);
      expect(screen.getAllByText('Loaded page')).toHaveLength(2);
    });

    it('destroys the metric chart when the loaded page switches to a histogram', () => {
      const { rerender } = renderMetrics([{ accuracy: 4, precision: 2 }, {}]);
      const metricChart = vi.mocked(Chart).mock.results[1].value;
      rerender(<ResultsCharts scores={[0, 0.25, 0.5, 0.75, 1]} />);
      expect(metricChart.destroy).toHaveBeenCalledOnce();
      expect(screen.getByRole('heading', { name: 'Score distribution' })).toBeInTheDocument();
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

      render(<ResultsCharts {...defaultProps} scores={scores} />);
      const configs = vi.mocked(Chart).mock.calls.map(([, config]) => config);
      const metricChart = configs.find((config) => config.data.labels?.includes('accuracy'));
      expect(metricChart).toMatchObject({
        type: 'bar',
        data: {
          labels: ['accuracy', 'precision', 'recall'],
          datasets: [
            { label: 'test-provider-1', data: [1, 1, 1] },
            { label: 'test-provider-2', data: [0.8 / 0.9, 0.7 / 0.8, 0.6 / 0.7] },
          ],
        },
      });
      expect(screen.queryByRole('heading', { name: 'Score distribution' })).not.toBeInTheDocument();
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
    const passRate = vi.mocked(Chart).mock.calls[0][1];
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

import { render, renderHook, screen } from '@testing-library/react';
import { Chart } from 'chart.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { usePromptPassMetrics } from './hooks';
import ResultsCharts from './ResultsCharts';
import { useTableStore } from './store';

vi.mock('chart.js', async (original) => ({
  ...(await original<typeof import('chart.js')>()),
  Chart: Object.assign(
    vi.fn(function () {
      return { destroy: vi.fn() };
    }),
    { register: vi.fn(), defaults: { color: '#666' } },
  ),
}));
vi.mock('./store', () => ({ useTableStore: vi.fn() }));
describe('ResultsCharts', () => {
  beforeEach(() => vi.clearAllMocks());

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
      expect(config.data.labels?.every(Number.isFinite)).toBe(true);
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
      const { rerender, unmount } = renderMetrics([{ accuracy: 4, precision: 2 }, {}]);
      const metricChart = vi.mocked(Chart).mock.results[1].value;
      rerender(<ResultsCharts scores={[0, 0.25, 0.5, 0.75, 1]} />);
      expect(metricChart.destroy).toHaveBeenCalledOnce();
      expect(screen.getByRole('heading', { name: 'Score distribution' })).toBeInTheDocument();
      unmount();
      for (const { value: chart } of vi.mocked(Chart).mock.results) {
        expect(chart.destroy).toHaveBeenCalledOnce();
      }
    });
  });
});

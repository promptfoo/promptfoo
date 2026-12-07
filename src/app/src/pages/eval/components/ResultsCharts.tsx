import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@app/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@app/components/ui/select';
import {
  BarController,
  BarElement,
  CategoryScale,
  Chart,
  Colors,
  LinearScale,
  LineController,
  LineElement,
  PointElement,
  ScatterController,
  Tooltip,
  type TooltipItem,
} from 'chart.js';
import { ErrorBoundary } from 'react-error-boundary';
import { usePassRates } from './hooks';
import { useTableStore } from './store';
import { isFiniteScore } from './utils';
import type { EvaluateTable } from '@promptfoo/types';

interface ResultsChartsProps {
  scores: number[];
}

interface ChartProps {
  table: EvaluateTable;
}

type ScatterPoint = {
  x: number;
  y: number;
  backgroundColor: string;
  rowIndex: number;
};

const COLOR_PALETTE = [
  '#fd7f6f',
  '#7eb0d5',
  '#b2e061',
  '#bd7ebe',
  '#ffb55a',
  '#ffee65',
  '#beb9db',
  '#fdcce5',
  '#8bd3c7',
];

Chart.register(
  BarController,
  LineController,
  ScatterController,
  CategoryScale,
  LinearScale,
  BarElement,
  LineElement,
  PointElement,
  Tooltip,
  Colors,
);

function HistogramChart({ table }: ChartProps) {
  const histogramCanvasRef = useRef(null);

  useEffect(() => {
    if (!histogramCanvasRef.current) {
      return;
    }

    const scoresByPrompt = table.head.prompts.map((_, index) =>
      table.body.map((row) => row.outputs[index]?.score).filter(isFiniteScore),
    );
    let minScore = Infinity;
    let maxScore = -Infinity;
    for (const scores of scoresByPrompt) {
      for (const score of scores) {
        minScore = Math.min(minScore, score);
        maxScore = Math.max(maxScore, score);
      }
    }
    if (minScore === Infinity) {
      return;
    }

    const lower = Math.floor(minScore);
    const upper = Math.ceil(maxScore);
    const step = upper / 10 - lower / 10;
    // Interpolate from both ends so the full range can exceed Number.MAX_VALUE.
    const bins =
      lower === upper
        ? [lower]
        : Array.from({ length: 11 }, (_, i) => {
            const edge = i <= 5 ? lower + i * step : upper - (10 - i) * step;
            return Number(edge.toFixed(2));
          });
    const upperBounds = bins.slice(1);

    const datasets = table.head.prompts.map((prompt, promptIdx) => {
      const counts = bins.map(() => 0);
      for (const score of scoresByPrompt[promptIdx]) {
        const index = upperBounds.findIndex((upperBound) => score < upperBound);
        counts[index === -1 ? upperBounds.length : index]++;
      }
      return {
        label: prompt.provider,
        data: counts,
        backgroundColor: COLOR_PALETTE[promptIdx % COLOR_PALETTE.length],
      };
    });

    const chart = new Chart(histogramCanvasRef.current, {
      type: 'bar',
      data: {
        labels: bins,
        datasets,
      },
      options: {
        animation: false,
        plugins: {
          legend: {
            display: false,
          },
          tooltip: {
            callbacks: {
              title(context) {
                const datasetIndex = context[0].datasetIndex;
                return table.head.prompts[datasetIndex].provider;
              },
              label(context) {
                const labelIndex = context.dataIndex;
                const lowerBound = bins[labelIndex];
                const upperBound = bins[labelIndex + 1];
                if (upperBound === undefined) {
                  return `${lowerBound} <= score`;
                }
                return `${lowerBound} <= score < ${upperBound}`;
              },
            },
          },
        },
        scales: {
          y: {
            title: {
              display: true,
              text: 'Frequency',
            },
          },
          x: {
            title: {
              display: true,
              text: 'Score',
            },
          },
        },
      },
    });
    return () => chart.destroy();
  }, [table]);

  return <canvas ref={histogramCanvasRef} style={{ maxHeight: '300px' }}></canvas>;
}

function PassRateChart({ table }: ChartProps) {
  const rates = usePassRates();
  const passRateCanvasRef = useRef(null);

  useEffect(() => {
    if (!passRateCanvasRef.current) {
      return;
    }

    const datasets = table.head.prompts.map((prompt, idx) => ({
      label: prompt.provider,
      data: [rates[idx]?.total ?? 0],
      backgroundColor: COLOR_PALETTE[idx % COLOR_PALETTE.length],
    }));

    const chart = new Chart(passRateCanvasRef.current, {
      type: 'bar',
      data: {
        labels: ['Pass Rate (%)'],
        datasets,
      },
      options: {
        animation: false,
        plugins: {
          legend: {
            display: true,
          },
          tooltip: {
            callbacks: {
              label: function (context) {
                return `${context.dataset.label}: ${(context.parsed.y ?? 0).toFixed(2)}%`;
              },
            },
          },
        },
      },
    });
    return () => chart.destroy();
  }, [table, rates]);

  return <canvas ref={passRateCanvasRef} style={{ maxHeight: '300px' }}></canvas>;
}

function ScatterChart({ table }: ChartProps) {
  const scatterCanvasRef = useRef(null);
  const scatterChartInstance = useRef<Chart | null>(null);
  const [xAxisPrompt, setXAxisPrompt] = useState(0);
  const [yAxisPrompt, setYAxisPrompt] = useState(1);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!scatterCanvasRef.current) {
      return;
    }

    if (scatterChartInstance.current) {
      scatterChartInstance.current.destroy();
    }

    const scores = table.body
      .flatMap((row) => row.outputs.map((output) => output?.score))
      .filter(isFiniteScore);

    if (scores.length === 0) {
      return;
    }

    const minScore = Math.min(...scores);
    const maxScore = Math.max(...scores);

    const data = table.body.flatMap<ScatterPoint>((row, rowIndex) => {
      const prompt1Score = row.outputs[xAxisPrompt]?.score;
      const prompt2Score = row.outputs[yAxisPrompt]?.score;

      if (!isFiniteScore(prompt1Score) || !isFiniteScore(prompt2Score)) {
        return [];
      }

      let backgroundColor;
      if (prompt2Score > prompt1Score) {
        backgroundColor = 'green';
      } else if (prompt2Score < prompt1Score) {
        backgroundColor = 'red';
      } else {
        backgroundColor = 'gray';
      }

      return [
        {
          x: prompt1Score,
          y: prompt2Score,
          backgroundColor,
          rowIndex,
        },
      ];
    });

    scatterChartInstance.current = new Chart(scatterCanvasRef.current, {
      type: 'scatter',
      data: {
        datasets: [
          {
            data,
            backgroundColor: data.map((point) => point.backgroundColor),
          },
          {
            type: 'line',
            data: [
              // @ts-ignore: types seem wrong, it wants backgroundColor
              { x: minScore, y: minScore },
              // @ts-ignore: types seem wrong, it wants backgroundColor
              { x: maxScore, y: maxScore },
            ],
            borderColor: 'gray',
            borderWidth: 1,
            borderDash: [5, 5],
            pointRadius: 0,
          },
        ],
      },
      options: {
        animation: false,
        plugins: {
          legend: {
            display: false,
          },
          tooltip: {
            callbacks: {
              label(tooltipItem: TooltipItem<'scatter'>) {
                const point = tooltipItem.raw as Partial<ScatterPoint> | undefined;
                const rowIndex =
                  typeof point?.rowIndex === 'number' ? point.rowIndex : tooltipItem.dataIndex;
                const row = table.body[rowIndex];
                if (!row) {
                  return '';
                }

                let prompt1Text = row.outputs[xAxisPrompt]?.text || 'No output';
                let prompt2Text = row.outputs[yAxisPrompt]?.text || 'No output';
                if (prompt1Text.length > 30) {
                  prompt1Text = prompt1Text.substring(0, 30) + '...';
                }
                if (prompt2Text.length > 30) {
                  prompt2Text = prompt2Text.substring(0, 30) + '...';
                }
                return `Output 1: ${prompt1Text}\nOutput 2: ${prompt2Text}`;
              },
            },
          },
        },
        scales: {
          x: {
            title: {
              display: true,
              text: `Prompt ${xAxisPrompt + 1} Score`,
            },
            ticks: {
              callback(value: string | number, index: number, values: unknown[]) {
                let ret = String(Math.round(Number(value) * 100));
                if (index === values.length - 1) {
                  ret += '%';
                }
                return ret;
              },
            },
          },
          y: {
            title: {
              display: true,
              text: `Prompt ${yAxisPrompt + 1} Score`,
            },
            ticks: {
              callback(value: string | number, index: number, values: unknown[]) {
                let ret = String(Math.round(Number(value) * 100));
                if (index === values.length - 1) {
                  ret += '%';
                }
                return ret;
              },
            },
          },
        },
      },
    });
  }, [table, xAxisPrompt, yAxisPrompt]);

  return (
    <>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Compare prompt outputs</DialogTitle>
          </DialogHeader>
          <div className="flex gap-4 py-4">
            <Select
              value={String(xAxisPrompt)}
              onValueChange={(val) => setXAxisPrompt(Number(val))}
            >
              <SelectTrigger className="w-32">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {table.head.prompts.map((_prompt, idx) => (
                  <SelectItem key={idx} value={String(idx)}>
                    Prompt {idx + 1}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={String(yAxisPrompt)}
              onValueChange={(val) => setYAxisPrompt(Number(val))}
            >
              <SelectTrigger className="w-32">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {table.head.prompts.map((_prompt, idx) => (
                  <SelectItem key={idx} value={String(idx)}>
                    Prompt {idx + 1}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </DialogContent>
      </Dialog>
      <canvas
        ref={scatterCanvasRef}
        style={{ maxHeight: '300px', cursor: 'pointer' }}
        onClick={() => setOpen(true)}
      ></canvas>
    </>
  );
}

function getFiniteNamedScore(
  scores: Record<string, number> | undefined,
  key: string,
): number | null {
  const value =
    scores && Object.prototype.hasOwnProperty.call(scores, key) ? scores[key] : undefined;
  return isFiniteScore(value) ? value : null;
}

function MetricChart({ table, metricNames: labels }: ChartProps & { metricNames: string[] }) {
  const metricCanvasRef = useRef(null);

  useEffect(() => {
    if (!metricCanvasRef.current) {
      return;
    }

    const rawScores = table.head.prompts.map((prompt) =>
      labels.map((key) => getFiniteNamedScore(prompt.metrics?.namedScores, key)),
    );
    const divisors = labels.map((_, index) => {
      let max = 0;
      let min = 0;
      for (const scores of rawScores) {
        const score = scores[index] ?? 0;
        max = Math.max(max, score);
        min = Math.min(min, score);
      }
      return max || -min || 1;
    });
    const datasets = table.head.prompts.map((prompt, promptIdx) => {
      const data = rawScores[promptIdx].map((score, index) =>
        score === null ? null : score / divisors[index],
      );
      return {
        label: prompt.provider,
        data,
        backgroundColor: COLOR_PALETTE[promptIdx % COLOR_PALETTE.length],
      };
    });

    const config = {
      type: 'bar' as const,
      data: {
        labels,
        datasets,
      },
      options: {
        scales: {
          x: {
            grid: {
              display: false,
            },
          },
          y: {
            title: {
              display: true,
              text: 'Relative score (%)',
            },
            ticks: {
              callback(value: string | number, index: number, values: unknown[]) {
                let ret = String(Math.round(Number(value) * 100));
                if (index === values.length - 1) {
                  ret += '%';
                }
                return ret;
              },
            },
          },
        },
        plugins: {
          tooltip: {
            callbacks: {
              title(tooltipItem: TooltipItem<'bar'>[]) {
                return tooltipItem[0].dataset.label;
              },
              label(tooltipItem: TooltipItem<'bar'>) {
                const metricName = labels[tooltipItem.dataIndex];
                const score = rawScores[tooltipItem.datasetIndex][tooltipItem.dataIndex];
                const relativeScore = tooltipItem.parsed.y;
                return score === null || relativeScore === null
                  ? `${metricName}: Unavailable`
                  : `${metricName}: ${score} (${(relativeScore * 100).toFixed(2)}% relative score)`;
              },
            },
          },
        },
      },
    };
    const chart = new Chart(metricCanvasRef.current, config);
    return () => chart.destroy();
  }, [table, labels]);

  return <canvas ref={metricCanvasRef} style={{ maxHeight: '300px' }}></canvas>;
}

function ResultsCharts({ scores }: ResultsChartsProps) {
  // Update Chart.js defaults when theme changes
  // useLayoutEffect ensures defaults are set before charts render
  useLayoutEffect(() => {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    Chart.defaults.color = isDark ? '#aaa' : '#666';
  }, []);

  const { table } = useTableStore();
  const metricNames = useMemo(
    () =>
      Array.from(
        new Set(
          table?.head.prompts.flatMap((prompt) =>
            Object.entries(prompt.metrics?.namedScores ?? {})
              .filter(([, value]) => isFiniteScore(value))
              .map(([key]) => key),
          ),
        ),
      ),
    [table],
  );

  if (!table) {
    return null;
  }

  const showMetricChart = new Set(scores).size <= 3 && metricNames.length > 1;

  return (
    <ErrorBoundary fallback={null}>
      <div className="relative p-6 mt-2 bg-card rounded-lg border border-border shadow-sm">
        <div className="flex justify-between w-full">
          <div style={{ width: '33%' }}>
            <h3 className="text-sm font-medium">Pass rate</h3>
            <p className="mb-2 text-xs text-muted-foreground">Full eval</p>
            <PassRateChart table={table} />
          </div>
          <div style={{ width: '33%' }}>
            <h3 className="text-sm font-medium">
              {showMetricChart ? 'Relative metric scores' : 'Score distribution'}
            </h3>
            <p className="mb-2 text-xs text-muted-foreground">
              {showMetricChart ? 'Full eval' : 'Loaded page'}
            </p>
            {showMetricChart ? (
              <MetricChart table={table} metricNames={metricNames} />
            ) : (
              <HistogramChart table={table} />
            )}
          </div>
          <div style={{ width: '33%' }}>
            <h3 className="text-sm font-medium">Prompt score comparison</h3>
            <p className="mb-2 text-xs text-muted-foreground">Loaded page</p>
            <ScatterChart table={table} />
          </div>
        </div>
      </div>
    </ErrorBoundary>
  );
}

export default React.memo(ResultsCharts);

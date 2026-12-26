import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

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
import { getPromptPassStats } from './utils';
import type { EvaluateTable } from '@promptfoo/types';

function isScore(value: unknown): value is number {
  return Number.isFinite(value);
}

export function getChartData(table: EvaluateTable) {
  const distinct = new Set<number>();
  let minScore = Infinity;
  let maxScore = -Infinity;
  (table.body || []).forEach((row) => {
    row.outputs.forEach((output) => {
      const score = output?.score;
      if (isScore(score)) {
        minScore = Math.min(minScore, score);
        maxScore = Math.max(maxScore, score);
        // Four distinct scores already rule out the named metric chart.
        if (distinct.size < 4) {
          distinct.add(score);
        }
      }
    });
  });
  return { table, minScore, maxScore, distinctScores: distinct.size };
}

type ChartData = ReturnType<typeof getChartData>;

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

function formatPercentTick(value: string | number, index: number, ticks: unknown[]) {
  const label = String(Math.round(Number(value) * 100));
  return index === ticks.length - 1 ? `${label}%` : label;
}

function HistogramChart({ table, minScore, maxScore }: ChartData) {
  const histogramCanvasRef = useRef(null);

  useEffect(() => {
    if (!histogramCanvasRef.current) {
      return;
    }

    const range = Math.ceil(maxScore) - Math.floor(minScore); // Adjust the range to be between whole numbers
    const binSize = range === 0 ? 1 : range / 10;
    const bins = Array.from({ length: range === 0 ? 1 : 11 }, (_, i) =>
      Number.parseFloat((Math.floor(minScore) + i * binSize).toFixed(2)),
    );

    const datasets = table.head.prompts.map((prompt, promptIdx) => {
      const counts = bins.map(() => 0);
      for (const row of table.body) {
        const score = row.outputs[promptIdx]?.score;
        if (isScore(score)) {
          // Use the displayed boundaries. Adding binSize can overlap bins at e.g. 0.3.
          const upper = bins.findIndex((bin) => score < bin);
          counts[upper === -1 ? bins.length - 1 : upper - 1]++;
        }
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
          title: {
            display: true,
            text: 'Score Distribution',
          },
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
  }, [table, minScore, maxScore]);

  return <canvas ref={histogramCanvasRef} style={{ maxHeight: '300px' }}></canvas>;
}

function PassRateChart({ table }: ChartProps) {
  const passRateCanvasRef = useRef(null);

  useEffect(() => {
    if (!passRateCanvasRef.current) {
      return;
    }

    const datasets = table.head.prompts.map((prompt, promptIdx) => ({
      label: prompt.provider,
      data: [getPromptPassStats(prompt.metrics).rate],
      backgroundColor: COLOR_PALETTE[promptIdx % COLOR_PALETTE.length],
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
          title: {
            display: true,
            text: 'Pass Rate',
          },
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
  }, [table]);

  return <canvas ref={passRateCanvasRef} style={{ maxHeight: '300px' }}></canvas>;
}

function ScatterChart({ table, minScore, maxScore }: ChartData) {
  const scatterCanvasRef = useRef(null);
  const [xAxisPrompt, setXAxisPrompt] = useState(0);
  const [yAxisPrompt, setYAxisPrompt] = useState(1);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!scatterCanvasRef.current) {
      return;
    }

    const data = table.body.flatMap<ScatterPoint>((row, rowIndex) => {
      const prompt1Score = row.outputs[xAxisPrompt]?.score;
      const prompt2Score = row.outputs[yAxisPrompt]?.score;

      if (!isScore(prompt1Score) || !isScore(prompt2Score)) {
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

    const chart = new Chart(scatterCanvasRef.current, {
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
            ticks: { callback: formatPercentTick },
          },
          y: {
            title: {
              display: true,
              text: `Prompt ${yAxisPrompt + 1} Score`,
            },
            ticks: { callback: formatPercentTick },
          },
        },
      },
    });
    return () => chart.destroy();
  }, [table, minScore, maxScore, xAxisPrompt, yAxisPrompt]);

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

function MetricChart({ table }: ChartProps) {
  const metricCanvasRef = useRef(null);

  useEffect(() => {
    if (!metricCanvasRef.current) {
      return;
    }

    const namedScoreKeys = Object.keys(table.head.prompts[0].metrics?.namedScores || {});
    const labels = namedScoreKeys;
    // Compute each metric's normalization value once; it depends only on the key, not the prompt.
    const normalizationValueByKey = new Map(
      namedScoreKeys.map((key) => {
        const values = table.head.prompts.map((p) => p.metrics?.namedScores[key] || 0);
        const maxValue = Math.max(...values);
        return [key, maxValue > 0 ? maxValue : Math.max(...values.map(Math.abs))];
      }),
    );
    const datasets = table.head.prompts.map((prompt, promptIdx) => {
      const data = namedScoreKeys.map((key) => {
        const value = prompt.metrics?.namedScores[key] || 0;
        const normalizationValue = normalizationValueByKey.get(key) ?? 0;
        return normalizationValue > 0 ? value / normalizationValue : 0;
      });
      return {
        label: `${table.head.prompts[promptIdx].provider}`,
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
            ticks: { callback: formatPercentTick },
          },
        },
        plugins: {
          tooltip: {
            callbacks: {
              title(tooltipItem: TooltipItem<'bar'>[]) {
                return tooltipItem[0].dataset.label;
              },
              label(tooltipItem: TooltipItem<'bar'>) {
                const value = tooltipItem.parsed.y ?? 0;
                return `${labels[tooltipItem.dataIndex]}: ${(value * 100).toFixed(2)}% pass rate`;
              },
            },
          },
        },
      },
    };
    const chart = new Chart(metricCanvasRef.current, config);
    return () => chart.destroy();
  }, [table]);

  return <canvas ref={metricCanvasRef} style={{ maxHeight: '300px' }}></canvas>;
}

function ResultsCharts(data: ChartData) {
  // Update Chart.js defaults when theme changes
  // useLayoutEffect ensures defaults are set before charts render
  useLayoutEffect(() => {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    Chart.defaults.color = isDark ? '#aaa' : '#666';
  }, []);

  const { table, distinctScores } = data;
  const chartWidth = '33%';

  return (
    <ErrorBoundary fallback={null}>
      <div className="relative p-6 mt-2 bg-card rounded-lg border border-border shadow-sm">
        <div className="flex justify-between w-full">
          <div style={{ width: chartWidth }}>
            <PassRateChart table={table} />
          </div>
          <div style={{ width: chartWidth }}>
            {distinctScores <= 3 &&
            Object.keys(table.head.prompts[0].metrics?.namedScores || {}).length > 1 ? (
              <MetricChart table={table} />
            ) : (
              <HistogramChart {...data} />
            )}
          </div>
          <div style={{ width: chartWidth }}>
            <ScatterChart {...data} />
          </div>
        </div>
      </div>
    </ErrorBoundary>
  );
}

export default React.memo(ResultsCharts);

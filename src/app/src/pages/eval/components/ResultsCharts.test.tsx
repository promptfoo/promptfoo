import { StrictMode } from 'react';

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Chart } from 'chart.js';
import { beforeEach, expect, it, vi } from 'vitest';
import ResultsCharts from './ResultsCharts';
import { useTableStore } from './store';

vi.mock('chart.js', async (importOriginal) => {
  const charts = await importOriginal<typeof import('chart.js')>();
  const ChartMock = vi.fn(function () {
    return { destroy: vi.fn() };
  });
  return { ...charts, Chart: Object.assign(ChartMock, { register: vi.fn(), defaults: {} }) };
});

vi.mock('./store', () => ({ useTableStore: vi.fn() }));

beforeEach(() => {
  vi.clearAllMocks();
});

function chartView(rows = [[0.5, 0.75]], metrics = false) {
  const namedScores = metrics ? { accuracy: 0.2, relevance: 0.8 } : {};
  vi.mocked(useTableStore).mockReturnValue({
    table: {
      head: {
        prompts: (rows[0] ?? [0, 0]).map((_, i) => ({
          provider: String(i),
          metrics: { namedScores },
        })),
        vars: [],
      },
      body: rows.map((scores) => ({
        outputs: scores.map((score) => ({ score, pass: true })),
        vars: [],
      })),
    },
  });
  return <ResultsCharts scores={rows.flat()} />;
}

const instances = () => vi.mocked(Chart).mock.results.map(({ value }) => value);
function expectDestroyed(charts = instances()) {
  for (const chart of charts) {
    expect(chart.destroy).toHaveBeenCalledOnce();
  }
}

it.each([false, true])('destroys each replaced and unmounted chart (metrics=%s)', (metrics) => {
  const view = render(chartView(undefined, metrics));
  expect(Chart).toHaveBeenCalledTimes(3);
  const first = instances();
  view.rerender(chartView(undefined, !metrics));
  expect(Chart).toHaveBeenCalledTimes(6);
  expectDestroyed(first);
  view.unmount();
  expectDestroyed();
});

it('destroys both StrictMode lifetimes exactly once', () => {
  const view = render(<StrictMode>{chartView()}</StrictMode>);
  expect(Chart).toHaveBeenCalledTimes(6);
  view.unmount();
  expectDestroyed();
});

it('releases charts when scores disappear without double-destroying them on recovery', () => {
  const view = render(chartView());
  const first = instances();
  view.rerender(chartView([]));
  expect(Chart).toHaveBeenCalledTimes(4);
  expectDestroyed(first);
  view.rerender(chartView());
  view.unmount();
  expectDestroyed();
});

it.each([false, true])('counts bin boundaries once for a single prompt (metrics=%s)', (metrics) => {
  render(chartView([[0.3], [0.4], [0.7 + 0.1]], metrics));
  const histogram = vi
    .mocked(Chart)
    .mock.calls.map(([, config]) => config)
    .find((config) => config.options?.plugins?.title?.text === 'Score Distribution');
  expect(histogram?.data.datasets[0].data).toEqual([0, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0]);
});

it('keeps scatter axes on available prompts as columns appear and disappear', async () => {
  function expectPoint(y: number) {
    const scatter = vi
      .mocked(Chart)
      .mock.calls.map(([, config]) => config)
      .reverse()
      .find((config) => 'type' in config && config.type === 'scatter');
    expect(scatter?.data.datasets[0].data).toEqual([expect.objectContaining({ x: 0.5, y })]);
  }
  const view = render(chartView([[0.5]]));
  expectPoint(0.5);
  view.rerender(chartView());
  expectPoint(0.75);
  view.rerender(chartView([[0.5]]));
  expectPoint(0.5);
  await userEvent.click(view.container.querySelectorAll('canvas')[2]);
  expect(screen.getAllByRole('combobox').map((select) => select.textContent)).toEqual([
    'Prompt 1',
    'Prompt 1',
  ]);
});

/// <reference types="@vitest/browser/matchers" />

import '@app/index.css';

import { TooltipProvider } from '@app/components/ui/tooltip';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import TraceTimeline from './TraceTimeline';
import type { TraceSpan } from '@promptfoo/types';

const box = (text: string) => screen.getByText(text).getBoundingClientRect();

function show(spans: TraceSpan[]) {
  render(
    <TooltipProvider delayDuration={0}>
      <TraceTimeline
        trace={{ traceId: 'trace', evaluationId: 'eval', testCaseId: 'case', spans }}
      />
    </TooltipProvider>,
  );
}

async function hoverBar(duration: string) {
  await userEvent.hover(screen.getByText(duration));
  const tooltip = await screen.findByRole('tooltip');
  expect(tooltip.textContent).toContain('Duration: ' + duration);
  const trigger = document.querySelector('[aria-describedby~="' + tooltip.id + '"]')!;
  return {
    trigger,
    bounds: trigger.getBoundingClientRect(),
    color: getComputedStyle(trigger).backgroundColor,
    tooltip,
  };
}

afterEach(cleanup);

it('groups nested spans and positions their bars on a shared time scale', async () => {
  show([
    { spanId: 'detail', parentSpanId: 'child', name: 'Read', startTime: 1800, endTime: 2000 },
    {
      spanId: 'child',
      parentSpanId: 'root',
      name: 'Lookup',
      startTime: 1500,
      endTime: 3000,
      statusCode: 2,
    },
    { spanId: 'orphan', parentSpanId: 'missing', name: 'Other', startTime: 1200, endTime: 1300 },
    { spanId: 'root', name: 'Request', startTime: 500, endTime: 3500, statusCode: 1 },
  ]);
  expect(screen.getByText('Total Duration: 3.00s')).toBeVisible();
  const parent = box('Request');
  const child = box('Lookup');
  const grandchild = box('Read');
  const orphan = box('Other');
  expect(child.top).toBeGreaterThan(parent.top);
  expect(grandchild.top).toBeGreaterThan(child.top);
  expect(orphan.top).toBeGreaterThan(grandchild.top);
  expect(child.left).toBeGreaterThan(parent.left);
  expect(grandchild.left).toBeGreaterThan(child.left);
  expect(orphan.left).toBe(parent.left);
  expect(screen.getByText('100ms')).toBeVisible();

  const { trigger: success, bounds: full, color: ok } = await hoverBar('3.00s');
  expect(success).toHaveClass('bg-emerald-500');
  await userEvent.keyboard('{Escape}');
  const { trigger: failure, bounds: lookup, color: failed, tooltip } = await hoverBar('1.50s');
  expect(failure).toHaveClass('bg-red-500');
  expect(failed).not.toBe(ok);
  expect((lookup.left - full.left) / full.width).toBeCloseTo(1 / 3);
  expect(lookup.width / full.width).toBeCloseTo(0.5);
  expect(tooltip.textContent).toContain('Start: 1970-01-01T00:00:01.500Z');
  expect(tooltip.textContent).toContain('End: 1970-01-01T00:00:03.000Z');
});

it('keeps coincident spans with zero or reversed durations visible', () => {
  show([
    { spanId: 'a', name: 'Instant', startTime: 100, endTime: 100 },
    { spanId: 'b', name: 'Reversed', startTime: 100, endTime: 99 },
  ]);
  expect(screen.getByText('Total Duration: <1ms')).toBeVisible();
  expect(screen.getByText('Instant')).toBeVisible();
  expect(screen.getByText('Reversed')).toBeVisible();
});

it('stacks details on phones, placing labels alongside their values on desktop', async () => {
  await page.viewport(375, 720);
  show([
    {
      spanId: 'failed',
      name: 'Send',
      startTime: 0,
      endTime: 300,
      statusCode: 2,
      attributes: { 'http.method': 'POST', 'http.route': '/send' },
    },
    {
      spanId: 'completed',
      name: 'Retry',
      startTime: 500,
      endTime: 600,
      statusCode: 1,
      attributes: { 'http.status_code': 200 },
    },
  ]);
  expect(screen.getByText('Total Duration: 600ms')).toBeVisible();
  await page.getByText('300ms').click();
  expect(screen.getByText('/send')).toBeVisible();
  expect(screen.getByText('ERROR')).toBeVisible();
  expect(box('Start Time').top).toBeGreaterThanOrEqual(box('Span ID').bottom);
  expect(box('POST').top).toBeGreaterThanOrEqual(box('http.method').bottom);
  const phoneInset = box('Span Details').left - box('Send').left;
  await page.viewport(1024, 720);
  expect(box('Start Time').left).toBeGreaterThanOrEqual(box('Span ID').right);
  expect(box('POST').left).toBeGreaterThanOrEqual(box('http.method').right);
  expect(box('Span Details').left - box('Send').left).toBeGreaterThan(phoneInset);
  await page.getByRole('button', { name: 'Collapse Send' }).click();
  await page.getByRole('button', { name: 'Expand Retry' }).click();
  expect(screen.queryByText('ERROR')).toBeNull();
  expect(screen.getByText('OK')).toBeVisible();
  expect(screen.getByText('200')).toBeVisible();
});

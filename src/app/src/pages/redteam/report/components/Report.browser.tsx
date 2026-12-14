/// <reference types="@vitest/browser/matchers" />

import '@app/index.css';

import { mockCallApiRoutes } from '@app/tests/apiMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { cleanup, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import Report from './Report';
import RiskCategoryDrawer from './RiskCategoryDrawer';

vi.mock('@app/utils/api');
vi.mock('@app/hooks/useTelemetry', () => {
  const recordEvent = vi.fn();
  return { useTelemetry: () => ({ recordEvent }) };
});

afterEach(cleanup);

const title = 'Account access assessment';
const plugin = 'Object-Level Authorization Bypass';
const method = 'View details for probe attack method';
const category = 'Data protection, access control, and system security risks.';
const rect = (text: string) => screen.getByText(text).getBoundingClientRect();
const button = (name: string | RegExp) => page.getByRole('button', { name });
const tab = (name: string) => page.getByRole('tab', { name });
const drawer = () => screen.getByRole('dialog');

async function renderReport(embedded = false, generation?: object) {
  const results = [false, false, true].map((pass, testIdx) => ({
    testIdx,
    promptIdx: 0,
    promptId: 'p',
    prompt: { raw: 'probe' },
    vars: { prompt: 'request' },
    metadata: { pluginId: 'bola' },
    testCase: { metadata: { strategyId: 'probe' } },
    response: { output: 'reply' },
    success: pass,
    gradingResult: { pass },
    failureReason: pass ? 0 : 1,
  }));
  mockCallApiRoutes([
    {
      path: '/results/example',
      response: {
        data: {
          version: 4,
          config: {
            description: title,
            redteam: { frameworks: ['owasp:api'] },
            metadata: { generation },
          },
          prompts: [],
          results: { results },
        },
      },
    },
    { path: '/results/share/check-domain?id=example', response: { isCloudEnabled: true } },
  ]);
  renderWithProviders(
    <MemoryRouter>
      <div style={{ display: 'flex' }}>
        <Report evalId="example" embedded={embedded} />
      </div>
    </MemoryRouter>,
  );
  await expect.element(button(method)).toBeVisible();
}

it('keeps missing coverage and the available results readable across screen sizes', async () => {
  await page.viewport(320, 720);
  const contextId = 'support_' + 'x'.repeat(56);
  await renderReport(false, {
    failedPlugins: [{ pluginId: 'policy', contextId, requested: 5 }],
    emptyContexts: ['billing'],
  });
  const warning = page.getByRole('alert');
  await expect.element(warning.getByText(/Partial coverage/)).toBeVisible();
  await warning.getByText('View details').click();
  expect(warning.element().textContent).toContain(contextId);
  expect(warning.element().textContent).toContain('billing');
  for (const width of [320, 1280]) {
    await page.viewport(width, 720);
    const alert = warning.element();
    expect(alert.scrollWidth).toBeLessThanOrEqual(alert.clientWidth);
    expect(alert.getBoundingClientRect().right).toBeLessThanOrEqual(innerWidth);
    await expect.element(button(/View Object-Level Authorization Bypass details/)).toBeVisible();
  }
});

it('keeps report headings, actions and category summaries readable on a phone', async () => {
  await page.viewport(320, 720);
  await renderReport();
  const settings = screen.getAllByRole('button', { name: 'settings' }).pop()!;
  const heading = screen.getAllByRole('heading', { name: title }).pop()!;
  expect(settings.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    heading.getBoundingClientRect().top,
  );
  const frameworkExport = screen.getByRole('button', { name: 'Export framework results to CSV' });
  for (const [label, summary] of [
    ['Risk Categories', rect('(1/3 tests defended)')],
    ['Vulnerabilities and Mitigations', rect('Export vulnerabilities to CSV')],
    ['Framework Compliance (0/1)', frameworkExport.getBoundingClientRect()],
  ] as const) {
    expect(rect(label).bottom, label).toBeLessThanOrEqual(summary.top);
    expect(summary.right, label).toBeLessThanOrEqual(innerWidth);
  }
  const count = screen.getAllByText('1 / 1 plugins failed')[0];
  expect(rect('01. Broken Object Level Authorization').bottom).toBeLessThanOrEqual(
    count.getBoundingClientRect().top,
  );
  const headings = ['Critical', 'High', 'Medium', 'Low', 'Informational'].map((name) =>
    screen.getByRole('heading', { name }),
  );
  const columns = () =>
    new Set(headings.map((heading) => heading.getBoundingClientRect().left)).size;
  expect(columns()).toBe(1);
  await page.viewport(720, 720);
  expect(columns()).toBe(2);
  await page.viewport(1280, 720);
  expect(columns()).toBe(5);
  expect(heading.getBoundingClientRect().right).toBeLessThanOrEqual(
    settings.getBoundingClientRect().left,
  );
  await button('download report').last().hover();
  await expect.element(page.getByRole('tooltip')).toHaveTextContent('Download report');
  await userEvent.hover(heading);
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();
});

it('fits the embedded strategy card, drawer tabs and counts within a phone screen', async () => {
  await page.viewport(320, 720);
  await renderReport(true);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
  expect(button(method).element().getBoundingClientRect().right).toBeLessThanOrEqual(innerWidth);
  await button(method).click();
  await expect.element(page.getByRole('dialog')).toBeInViewport({ ratio: 1 });
  expect(drawer().clientWidth).toBeGreaterThan(300);
  for (const control of screen.getAllByRole('tab')) {
    expect(control.scrollWidth).toBeLessThanOrEqual(control.clientWidth);
    expect(control.getBoundingClientRect().right).toBeLessThanOrEqual(innerWidth);
  }
  const summary = page.getByText('1 flagged / 3 attempts');
  const columns = ['# Flagged Attempts', '# Attempts'];
  await expect.element(summary).toBeVisible();
  for (const name of columns) {
    expect(screen.queryByRole('columnheader', { name })).toBeNull();
  }
  await page.viewport(1280, 720);
  expect(drawer().getBoundingClientRect().width).toBe(750);
  await expect.element(summary).not.toBeVisible();
  for (const name of columns) {
    expect(screen.getByRole('columnheader', { name })).toBeVisible();
  }
});

it('keeps risk disclosure accessible and confines horizontal scrolling to its flow diagram', async () => {
  await page.viewport(320, 720);
  await renderReport();
  const disclosure = button(/Security & Access Control category/);
  const details = button(/View Object-Level Authorization Bypass details/);
  await expect.element(disclosure).toHaveAccessibleDescription(category);
  expect(rect(category).width).toBeLessThanOrEqual(1);
  const action = details.element();
  await disclosure.click();
  await expect.element(action).not.toBeVisible();
  await userEvent.keyboard('{Enter}');
  await userEvent.keyboard('{Tab}');
  await expect.element(details).toHaveFocus();
  expect(getComputedStyle(details.element()).boxShadow).not.toBe('none');
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('dialog', { name: plugin })).toBeInViewport({ ratio: 1 });
  expect(drawer().clientWidth).toBeGreaterThan(300);
  expect(rect('Failed Tests (2)').bottom).toBeLessThanOrEqual(rect('Passed Tests (1)').top);
  const flow = tab('Flow Diagram');
  await flow.click();
  await expect.element(page.getByText('Vulnerable (2)')).toBeVisible();
  expect(drawer().scrollWidth).toBeLessThanOrEqual(drawer().clientWidth);
  const chart = screen.getByRole('tabpanel');
  expect(chart.querySelector('svg')!.getBoundingClientRect().width).toBeGreaterThan(innerWidth);
  screen.getByText('Vulnerable (2)').scrollIntoView({ inline: 'center', block: 'center' });
  await expect.element(page.getByText('Vulnerable (2)')).toBeInViewport({ ratio: 1 });
  await page.viewport(1280, 720);
  expect(drawer().getBoundingClientRect().width).toBe(750);
  expect(rect('Failed Tests (2)').top).toBe(rect('Passed Tests (1)').top);
  await expect
    .poll(() => chart.querySelector('svg')!.getBoundingClientRect().width)
    .toBeGreaterThan(520);
});

it('keeps an empty risk drawer within the viewport', async () => {
  await page.viewport(320, 720);
  renderWithProviders(
    <MemoryRouter>
      <RiskCategoryDrawer
        evalId="example"
        category="bola"
        failures={[]}
        passes={[]}
        numFailed={0}
        numPassed={0}
        open
        onClose={() => {}}
      />
    </MemoryRouter>,
  );
  await expect.element(page.getByRole('dialog')).toBeInViewport({ ratio: 1 });
  await page.viewport(1280, 720);
  expect(drawer().getBoundingClientRect().width).toBe(500);
});

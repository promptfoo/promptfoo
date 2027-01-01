import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import HomepageAdoption from './index';
import { snapshot } from './snapshot';

describe('Homepage adoption', () => {
  it('shows evaluation activity and describes the three trends', () => {
    render(<HomepageAdoption />);

    expect(
      screen.getByRole('heading', { name: 'Evaluation activity / November 2026' }),
    ).toBeVisible();
    expect(screen.getByText('/ Through November 2026')).toBeVisible();
    expect(screen.getByText('45.6M')).toBeVisible();
    expect(screen.getByText('1.97M')).toBeVisible();
    expect(screen.getByText('54%')).toBeVisible();

    expect(screen.getByRole('heading', { name: 'Used at 48 of the Fortune 100' })).toBeVisible();

    const [ci, runs, tests] = screen.getAllByRole('img');
    expect(ci).toHaveAccessibleName(/share of runs in CI rose from 19% to 54%/);
    expect(runs).toHaveAccessibleName(/evaluation runs peaked in August/);
    expect(tests).toHaveAccessibleName(/Tests run per month rose to a 12-month high/);
  });

  it('explains activity and company reach on demand', async () => {
    const user = userEvent.setup();
    render(<HomepageAdoption />);
    const summary = screen.getByText('How we count');
    const reach = screen.getByText(/one person trying Promptfoo/);
    expect(reach).not.toBeVisible();
    await user.click(summary);
    expect(reach).toBeVisible();
    expect(reach).toHaveTextContent(
      'email domains from runs and uploads to the 2026 U.S. Fortune 100',
    );
    expect(reach).toHaveTextContent('each parent company once');
    expect(screen.getByText(/December 2025 through November 2026 \(UTC\)/)).toHaveTextContent(
      /retries, examples and internal use.*telemetry disabled/,
    );
    expect(screen.getByRole('link', { name: 'CLI telemetry' })).toHaveAttribute(
      'href',
      '/docs/configuration/telemetry/',
    );
    await user.click(summary);
    expect(reach).not.toBeVisible();
  });

  it('keeps each monthly refresh consistent with the chart period and scales', () => {
    const { firstMonth, reportingMonth, ci, runs, tests, fortune100Count } = snapshot;
    const start = new Date(`1 ${reportingMonth} UTC`);
    start.setUTCMonth(start.getUTCMonth() - 11);
    expect(start.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })).toBe(
      firstMonth,
    );
    for (const { values } of [ci, runs, tests]) {
      expect(values).toHaveLength(12);
      expect(values.every((point) => point >= 0 && point <= 100)).toBe(true);
    }
    expect(Math.max(...runs.values)).toBe(100);
    expect(Math.max(...tests.values)).toBe(100);
    expect(ci.values.at(-1)).toBe(Math.round((100 * ci.total) / runs.total));
    expect(fortune100Count).toBeGreaterThanOrEqual(0);
    expect(fortune100Count).toBeLessThanOrEqual(100);
  });
});

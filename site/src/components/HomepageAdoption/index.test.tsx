import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import HomepageAdoption from './index';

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

    expect(
      screen.getByRole('heading', { name: 'Activity linked to 48 of the Fortune 100' }),
    ).toBeVisible();

    const [ci, runs, tests] = screen.getAllByRole('img');
    expect(ci).toHaveAccessibleName(/share of runs in CI rose from 19% to 54%/);
    expect(runs).toHaveAccessibleName(/evaluation runs peaked in August/);
    expect(tests).toHaveAccessibleName(/Tests run per month rose to a 12-month high/);
  });

  it('shows the chart window and explains what the counts include on demand', async () => {
    const user = userEvent.setup();
    render(<HomepageAdoption />);

    expect(
      screen.getByText('Monthly trends from December 2025 through November 2026'),
    ).toBeVisible();
    const reach = screen.getByText(/A match can reflect one person/);
    expect(reach).not.toBeVisible();
    await user.click(screen.getByText('How we count'));
    expect(reach).toBeVisible();
    expect(screen.getByText(/retries, examples and internal use/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'telemetry' })).toHaveAttribute(
      'href',
      '/docs/configuration/telemetry/',
    );
  });
});

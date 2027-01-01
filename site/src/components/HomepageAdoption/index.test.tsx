import { render, screen } from '@testing-library/react';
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

    expect(screen.getByRole('heading', { name: 'Used at 48 of the Fortune 100' })).toBeVisible();

    const [ci, runs, tests] = screen.getAllByRole('img');
    expect(ci).toHaveAccessibleName(/share of runs in CI rose from 19% to 54%/);
    expect(runs).toHaveAccessibleName(/evaluation runs peaked in August/);
    expect(tests).toHaveAccessibleName(/Tests run per month rose to a 12-month high/);

    // The numbers stand on their own, without a methodology note or links.
    expect(screen.queryByText(/How we count/)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });
});

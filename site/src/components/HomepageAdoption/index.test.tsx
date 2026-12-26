import { fireEvent, render, screen, within } from '@testing-library/react';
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
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText(/Evaluation activity in November/)).not.toBeVisible();

    expect(
      screen.getByRole('heading', { name: 'Activity linked to 48 of the Fortune 100' }),
    ).toBeVisible();

    const [ci, runs, tests] = screen.getAllByRole('img');
    expect(ci).toHaveAccessibleName(/share of runs in CI rose from 19% to 54%/);
    expect(runs).toHaveAccessibleName(/evaluation runs peaked in August/);
    expect(tests).toHaveAccessibleName(/tests reported rose to a 12-month high/);
  });

  it('explains the reporting period and how tests and runs are counted', () => {
    render(<HomepageAdoption />);
    const dialog = screen.getByRole('dialog', { hidden: true }) as HTMLDialogElement;
    // jsdom does not implement the native modal methods.
    dialog.showModal = () => dialog.setAttribute('open', '');
    dialog.close = () => dialog.removeAttribute('open');

    fireEvent.click(screen.getByRole('button', { name: 'How we count' }));
    const details = within(screen.getByRole('dialog', { name: 'How we count' }));
    expect(details.getByText(/November 2026 \(UTC\)/)).toBeVisible();
    expect(details.getByText(/1,059,768 runs \(53.7%\)/)).toBeVisible();
    expect(details.getByText(/pass, failure or error as one test/)).toBeVisible();
    expect(details.getByRole('link', { name: 'telemetry' })).toHaveAttribute(
      'href',
      '/docs/configuration/telemetry/',
    );
    expect(details.getByText(/December 2025 through November 2026/)).toBeVisible();

    expect(details.getByText(/uploads through November 30, 2026/)).toBeVisible();
    expect(details.getByText(/does not imply company-wide adoption or endorsement/)).toBeVisible();

    fireEvent.click(details.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

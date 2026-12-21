import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import HomepageAdoption from './index';

describe('Homepage adoption', () => {
  it('separates the monthly snapshot from cumulative domain matches', () => {
    render(<HomepageAdoption />);

    expect(screen.getByRole('heading', { name: /Monthly snapshot/ })).toBeVisible();
    expect(screen.getByText('45.6M')).toBeVisible();
    expect(screen.getByText('1.97M')).toBeVisible();
    expect(screen.getByText('54%')).toBeVisible();
    expect(screen.getByText(/Cumulative/)).toBeVisible();
    expect(screen.getByRole('heading', { name: '48 of the Fortune 100' })).toBeVisible();
    expect(screen.getByText('43')).toBeVisible();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText(/CLI activity in November/)).not.toBeVisible();
  });

  it('exposes the reporting periods and limits of the attribution on request', () => {
    render(<HomepageAdoption />);
    const dialog = screen.getByRole('dialog', { hidden: true }) as HTMLDialogElement;
    // jsdom does not implement the native modal methods.
    dialog.showModal = () => dialog.setAttribute('open', '');
    dialog.close = () => dialog.removeAttribute('open');

    fireEvent.click(screen.getByRole('button', { name: 'How we count' }));
    const details = within(screen.getByRole('dialog', { name: 'How we count' }));
    expect(details.getByText(/November 2026 \(UTC\)/)).toBeVisible();
    expect(details.getByText(/1,059,768 runs \(53.7%\)/)).toBeVisible();
    expect(details.getByText(/through November 30, 2026/)).toBeVisible();
    expect(details.getByText(/individual experiment/)).toBeVisible();
    expect(details.getByText('43 repeat matches')).toBeVisible();
    expect(details.getByText('5 other matches')).toBeVisible();
    expect(details.getByText('52 unmatched')).toBeVisible();

    fireEvent.click(details.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

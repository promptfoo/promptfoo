import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import HomepageAdoption from './index';

describe('Homepage adoption', () => {
  it('leads with tests run and shows the reporting month', () => {
    render(<HomepageAdoption />);

    const [tests, runs, ci] = screen.getAllByRole('listitem');
    expect(tests).toHaveTextContent('45.6M tests run');
    expect(runs).toHaveTextContent('1.97M evaluation runs');
    expect(ci).toHaveTextContent('54% of runs in CI');
    expect(screen.getByText('November 2026')).toBeVisible();
  });

  it('explains what the counts include and omit on demand', async () => {
    const user = userEvent.setup();
    render(<HomepageAdoption />);

    const explanation = screen.getByText(/retries, examples and internal use/);
    expect(explanation).not.toBeVisible();
    await user.click(screen.getByText('How we count'));
    expect(explanation).toBeVisible();
    expect(explanation).toHaveTextContent(/Offline runs and runs with telemetry disabled/);
    expect(screen.getByRole('link', { name: 'telemetry' })).toHaveAttribute(
      'href',
      '/docs/configuration/telemetry/',
    );
  });
});

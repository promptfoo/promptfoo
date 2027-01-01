import React from 'react';

import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import styles from '../pages/landing-page.module.css';
import FinancePage from '../pages/solutions/finance';

it('pairs each finance risk, application and benefit with its explanation', () => {
  render(<FinancePage />);
  const risk = screen.getByRole('heading', { name: 'Confidential Disclosure' });
  expect(risk.closest(`.${styles.vulnCard}`)).toHaveTextContent(/MNPI leakage/);

  const wealth = screen.getByText('Wealth & Advisory').closest(`.${styles.solutionCard}`);
  expect(wealth).toHaveTextContent(/Robo-advisors, investment assistants/);
  expect(wealth?.querySelector('svg')).toBeInTheDocument();

  const deployment = screen
    .getByRole('heading', { name: 'Self-hosted deployment' })
    .closest(`.${styles.benefitItem}`);
  expect(deployment).toHaveTextContent(/Self-host the CLI or runner/);
  expect(deployment?.querySelector('svg')).toBeInTheDocument();
});

it('displays the topics for each SEC regulation', () => {
  render(<FinancePage />);
  const regulations = screen.getByText('SEC Regulations').closest(`.${styles.solutionCard}`);
  expect(regulations?.querySelector('svg')).toBeInTheDocument();
  expect(regulations).toHaveTextContent(
    /Regulation BI\s*Broker-dealer retail best-interest duties/,
  );
  expect(regulations).toHaveTextContent(/Regulation S-P\s*Customer data exposure/);
});

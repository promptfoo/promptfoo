import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import AISecuritySummit2025 from './ai-security-summit-2025';
import BSidesSeattle2025 from './bsides-seattle-2025';
import BSidesSeattle2026 from './bsides-seattle-2026';
import BSidesSF2025 from './bsides-sf-2025';
import BSidesSF2026 from './bsides-sf-2026';
import GartnerSecurity2026 from './gartner-security-2026';
import HumanX2026 from './humanx-2026';
import RSA2025 from './rsa-2025';
import RSA2026 from './rsa-2026';
import ScaleUpAI2025 from './scaleup-ai-2025';
import SecTor2025 from './sector-2025';
import TelecomTalks2025 from './telecom-talks-2025';

it.each([
  AISecuritySummit2025,
  BSidesSeattle2025,
  BSidesSeattle2026,
  BSidesSF2025,
  BSidesSF2026,
  GartnerSecurity2026,
  HumanX2026,
  RSA2025,
  RSA2026,
  ScaleUpAI2025,
  SecTor2025,
  TelecomTalks2025,
])('%s ends with a keyboard-accessible link to all events', (Page) => {
  render(<Page />);
  const link = screen.getByRole('link', { name: 'Back to All Events' });
  expect(screen.getByRole('main').lastElementChild).toContainElement(link);
  expect(link).toHaveAttribute('href', '/events');
  expect(link.tabIndex).toBe(0);
  expect(link.querySelector('svg')).toHaveAttribute('stroke', 'currentColor');
});

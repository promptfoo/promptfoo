import { render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import BlackHat2025 from './blackhat-2025';

it('keeps the archived demo section linked to the contact page', () => {
  const { container } = render(<BlackHat2025 />);
  const section = container.querySelector('#schedule-demo');
  expect(section).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: /demo after Black Hat/i })).toBeInTheDocument();
  expect(within(section as HTMLElement).getByRole('link', { name: 'Book a demo' })).toHaveAttribute(
    'href',
    '/contact',
  );
  expect(section?.querySelector('iframe')).toBeNull();
});

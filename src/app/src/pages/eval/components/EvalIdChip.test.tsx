import { useTestTimers } from '@app/tests/timers';
import { renderWithProviders } from '@app/utils/testutils';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { EvalIdChip } from './EvalIdChip';

it('changes the copy hint to a confirmation after copying the ID', async () => {
  const copy = vi.fn();
  const user = userEvent.setup();
  renderWithProviders(<EvalIdChip evalId="eval-123" onCopy={copy} />);
  const chip = screen.getByRole('button', { name: /eval-123/ });
  expect(chip).toHaveTextContent('ID');
  await user.hover(chip);
  expect(await screen.findByRole('tooltip')).toHaveTextContent('Click to copy ID');
  await user.click(chip);
  expect(copy).toHaveBeenCalledOnce();
  await user.unhover(chip);
  await user.hover(chip);
  expect(await screen.findByRole('tooltip')).toHaveTextContent('Copied!');
});

it('restores the copy icon two seconds after copying', () => {
  const timers = useTestTimers();
  renderWithProviders(<EvalIdChip evalId="eval-123" onCopy={vi.fn()} />);
  const chip = screen.getByRole('button', { name: /eval-123/ });
  expect(chip.querySelector('.lucide-copy')).toBeInTheDocument();
  act(() => chip.click());
  act(() => timers.advanceBy(1999));
  expect(chip.querySelector('.lucide-check')).toBeInTheDocument();
  expect(chip.querySelector('.lucide-copy')).not.toBeInTheDocument();
  act(() => timers.advanceBy(1));
  expect(chip.querySelector('.lucide-copy')).toBeInTheDocument();
  expect(chip.querySelector('.lucide-check')).not.toBeInTheDocument();
});

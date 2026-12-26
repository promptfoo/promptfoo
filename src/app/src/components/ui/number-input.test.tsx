import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { NumberInput } from './number-input';

it('shows a field error over the hint and restores it on correction', async () => {
  const props = { label: 'Limit', helperText: 'Cases per plugin', onChange: vi.fn() };
  const { rerender } = render(<NumberInput {...props} value={NaN} error="Invalid limit" />);
  const field = screen.getByRole('spinbutton', { name: 'Limit' });
  expect(field).toHaveValue(null);
  expect(field).toHaveAttribute('aria-invalid', 'true');
  expect(screen.getByText('Invalid limit')).toBeVisible();
  rerender(<NumberInput {...props} value={0} readOnly />);
  expect(field).toHaveAttribute('aria-invalid', 'false');
  expect(screen.getByText('Cases per plugin')).toBeVisible();
  await userEvent.setup().type(field, '3');
  expect(field).toHaveValue(0);
  expect(props.onChange).not.toHaveBeenCalled();
});

it('blurs on scrolling and lets the parent commit the edit', async () => {
  const blur = vi.fn();
  render(<NumberInput value={20} onChange={vi.fn()} onBlur={blur} />);
  const field = screen.getByRole('spinbutton');
  await userEvent.setup().click(field);
  field.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }));
  expect(field).not.toHaveFocus();
  expect(blur).toHaveBeenCalled();
});

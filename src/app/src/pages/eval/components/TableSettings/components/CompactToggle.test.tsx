import { renderWithProviders } from '@app/utils/testutils';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import CompactToggle from './CompactToggle';

it('ignores the adjacent help button and toggles exactly once from the label or checkbox', async () => {
  const onChange = vi.fn();
  const toggle = (checked: boolean) => (
    <CompactToggle
      label="Sticky header"
      checked={checked}
      onChange={onChange}
      tooltipText="Keep the header fixed"
    />
  );
  const { rerender } = renderWithProviders(toggle(false));
  const label = screen.getByText('Sticky header');
  const info = screen.getByRole('button', { name: 'Information about Sticky header' });
  await userEvent.click(info);
  expect(onChange).not.toHaveBeenCalled();
  await userEvent.click(label);
  expect(onChange).toHaveBeenCalledExactlyOnceWith(true);
  rerender(toggle(true));
  onChange.mockClear();
  await userEvent.click(screen.getByRole('checkbox', { name: 'Sticky header' }));
  expect(onChange).toHaveBeenCalledExactlyOnceWith(false);
});

import { normalizeLanguage } from '@app/constants/languages';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { TagInput } from './tag-input';

it('skips suggestions whose normalized language is already selected, and commits the active option on Tab', async () => {
  const user = userEvent.setup();
  const save = vi.fn();
  render(
    <TagInput
      value={['fr']}
      suggestions={['French', 'German', 'English']}
      normalizeValue={normalizeLanguage}
      onChange={save}
    />,
  );
  const field = screen.getByRole('combobox');
  await user.click(field);
  expect(field).toHaveAttribute('aria-controls', screen.getByRole('listbox').id);
  expect(screen.queryByRole('option', { name: 'French' })).toBeNull();
  await user.keyboard('{Escape}');
  expect(field).toHaveAttribute('aria-expanded', 'false');
  await user.keyboard('{ArrowDown}{ArrowDown}{ArrowUp}');
  const active = screen.getByRole('option', { selected: true });
  expect(active).toHaveAccessibleName('German');
  expect(field).toHaveAttribute('aria-activedescendant', active.id);
  await user.tab();
  expect(save).toHaveBeenCalledWith(['fr', 'German']);
  expect(field).toHaveFocus();
});

it('clears the highlight when the search changes and honors a rejected custom value', async () => {
  const user = userEvent.setup();
  const save = vi.fn();
  render(
    <TagInput
      value={[]}
      suggestions={['German', 'English']}
      normalizeValue={(x) => (x.length < 2 ? null : x)}
      onChange={save}
    />,
  );
  const field = screen.getByRole('combobox');
  await user.type(field, '{ArrowDown}e{Enter}');
  expect(save).not.toHaveBeenCalled();
  await user.keyboard('zzz');
  expect(screen.queryByRole('listbox')).toBeNull();
  await user.clear(field);
  await user.keyboard('nGl');
  expect(screen.getByRole('option')).toHaveAccessibleName('English');
  await user.keyboard('{ArrowDown}{Enter}');
  expect(save).toHaveBeenCalledWith(['English']);
  await user.click(document.body);
  expect(screen.queryByRole('listbox')).toBeNull();
});

it('disables adding and removing tags', () => {
  render(<TagInput disabled value={['French']} onChange={vi.fn()} />);
  expect(screen.getByRole('combobox')).toBeDisabled();
  expect(screen.getByText('French')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Remove French' })).toBeNull();
});

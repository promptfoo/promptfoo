import { useState } from 'react';

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { Combobox } from './combobox';

const options = [
  { value: 'fr', label: 'French', description: 'France' },
  { value: 'de', label: 'German' },
  { value: 'es', label: 'Spanish' },
];

type Props = React.ComponentProps<typeof Combobox>;

function setup(props: Partial<Props> = {}) {
  const onChange = vi.fn();
  function Field() {
    const [value, setValue] = useState(props.value);
    return (
      <Combobox
        options={options}
        label="Language"
        {...props}
        value={value}
        onChange={(v) => {
          onChange(v);
          setValue(v);
        }}
      />
    );
  }
  render(<Field />);
  const field = screen.getByRole('combobox', { name: 'Language' });
  return { user: userEvent.setup(), field, onChange };
}

const list = () => screen.queryByRole('listbox');
const clear = () => screen.queryByRole('button', { name: 'Clear selection' });
const selected = () => screen.getByRole('option', { selected: true });

it('filters by label while typing, commits option IDs, and reopens with all choices', async () => {
  const { user, field, onChange } = setup({ value: 'fr', emptyMessage: 'No language found' });
  expect(field).toHaveValue('French');
  await user.click(field);
  expect(selected()).toHaveAccessibleName(/French.*France/);
  await user.keyboard('ZZZ');
  expect(screen.getByText('No language found')).toBeVisible();
  await user.keyboard('{Control>}a{/Control}eRm');
  const german = screen.getByRole('option');
  expect(german).toHaveAccessibleName('German');
  expect(onChange).not.toHaveBeenCalled();
  await user.click(german);
  expect(onChange).toHaveBeenCalledWith('de');
  expect(field).toHaveValue('German');
  expect(list()).toBeNull();
  await user.click(field);
  expect(screen.getAllByRole('option')).toHaveLength(3);
  expect(selected()).toHaveAccessibleName('German');
});

it('cancels a draft and allows clearing by button or deleting the text', async () => {
  const { user, field, onChange } = setup({ value: 'fr', labelPosition: 'inline' });
  await user.type(field, 'span{Escape}');
  expect(list()).toBeNull();
  expect(field).toHaveValue('French');
  expect(onChange).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Clear selection' }));
  expect(onChange).toHaveBeenCalledWith('');
  expect(clear()).toBeNull();
  expect(field).toHaveFocus();
  await user.click(field);
  await user.click(screen.getByRole('option', { name: 'Spanish' }));
  await user.clear(field);
  expect(onChange).toHaveBeenLastCalledWith('');
  expect(field).toHaveValue('');
});

it('commits an exact case-insensitive label on blur and discards partial edits', async () => {
  const { user, field, onChange } = setup({ clearable: false });
  async function leave(draft: string) {
    await user.type(field, draft);
    await user.click(document.body);
    expect(list()).toBeNull();
  }
  await leave('fre');
  expect(field).toHaveValue('');
  expect(onChange).not.toHaveBeenCalled();
  await leave('FrEnCh');
  expect(field).toHaveValue('French');
  expect(onChange).toHaveBeenCalledWith('fr');
  expect(clear()).toBeNull();
  await leave('Ger');
  expect(field).toHaveValue('French');
  expect(onChange).toHaveBeenLastCalledWith('fr');
});

it('distinguishes keyboard highlight from selection in custom options and stops at both ends', async () => {
  const { user, field, onChange } = setup({
    value: 'de',
    renderOption: (option, chosen, active) =>
      `${option.value}${chosen ? ' selected' : ''}${active ? ' active' : ''}`,
  });
  await user.tab();
  expect(field).toHaveAttribute('aria-controls', list()?.id);
  await user.keyboard('{Escape}{ArrowUp}{ArrowDown}{ArrowDown}{ArrowUp}{ArrowUp}');
  expect(selected()).toHaveAccessibleName('de selected');
  expect(screen.getByRole('option', { name: 'fr active' })).toBeVisible();
  await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{Enter}');
  expect(onChange).toHaveBeenCalledWith('es');
  expect(field).toHaveValue('Spanish');
});

it('commits the option highlighted by the pointer when Enter is pressed', async () => {
  const { user, field, onChange } = setup();
  await user.click(field);
  await user.keyboard('{ArrowDown}');
  await user.hover(screen.getByRole('option', { name: 'Spanish' }));
  await user.keyboard('{Enter}');
  expect(onChange).toHaveBeenCalledWith('es');
  expect(field).toHaveValue('Spanish');
});

it('updates the display for external replacements and has no dropdown without options', async () => {
  const onChange = vi.fn();
  const { rerender } = render(<Combobox options={options} value="de" onChange={onChange} />);
  const field = screen.getByRole('combobox');
  rerender(<Combobox options={options} value="es" onChange={onChange} />);
  expect(field).toHaveValue('Spanish');
  rerender(<Combobox options={[]} onChange={onChange} />);
  await userEvent.setup().click(field);
  expect(field).toHaveValue('');
  expect(field).toHaveAttribute('aria-expanded', 'false');
  expect(list()).toBeNull();
});

it('disables all ways to change the selection', async () => {
  const { user, field, onChange } = setup({ value: 'fr', disabled: true });
  expect(field).toBeDisabled();
  expect(clear()).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Open dropdown' }));
  expect(list()).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
});

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import AssertsForm from './AssertsForm';

it('shows imported boolean schemas in the value inputs', () => {
  render(
    <AssertsForm
      onAdd={vi.fn()}
      initialValues={[
        { type: 'is-json', value: false },
        { type: 'contains-json', value: true },
      ]}
    />,
  );
  const fields = screen.getAllByRole('textbox', { name: 'Value' });
  expect(fields[0]).toHaveValue('false');
  expect(fields[1]).toHaveValue('true');
});

it.each(['ttft', 'not-ttft'] as const)(
  'edits %s as a numeric threshold instead of a value',
  async (type) => {
    const user = userEvent.setup();
    const onAdd = vi.fn();
    render(
      <AssertsForm onAdd={onAdd} initialValues={[{ type: 'equals', value: 'old', weight: 2 }]} />,
    );
    const choose = async (name: string) => {
      await user.click(screen.getByRole('combobox'));
      await user.click(screen.getByRole('option', { name }));
    };
    await choose(type);
    expect(onAdd).toHaveBeenLastCalledWith([{ type, weight: 2 }]);
    expect(screen.queryByRole('textbox', { name: 'Value' })).not.toBeInTheDocument();
    const threshold = screen.getByRole('spinbutton', { name: 'TTFT threshold (ms)' });
    await user.type(threshold, '500');
    expect(onAdd).toHaveBeenLastCalledWith([{ type, threshold: 500, weight: 2 }]);
    await user.clear(threshold);
    expect(threshold).toHaveValue(null);
    await user.type(threshold, '0');
    expect(onAdd).toHaveBeenLastCalledWith([{ type, threshold: 0, weight: 2 }]);
    const other = type === 'ttft' ? 'not-ttft' : 'ttft';
    await choose(other);
    expect(onAdd).toHaveBeenLastCalledWith([{ type: other, threshold: 0, weight: 2 }]);
    await choose('equals');
    expect(screen.getByRole('textbox', { name: 'Value' })).toHaveValue('');
    expect(onAdd).toHaveBeenLastCalledWith([{ type: 'equals', weight: 2 }]);
  },
);

it('loads a fractional time threshold from an imported assertion', () => {
  render(<AssertsForm onAdd={vi.fn()} initialValues={[{ type: 'ttft', threshold: 12.5 }]} />);
  expect(screen.getByRole('spinbutton', { name: 'TTFT threshold (ms)' })).toHaveValue(12.5);
});

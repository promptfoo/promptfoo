import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import AssertsForm from './AssertsForm';
import TestCaseForm from './TestCaseDialog';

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
it.each(['trajectory:step-status', 'not-trajectory:step-status'] as const)(
  'selects and saves a structured %s matcher',
  async (type) => {
    const user = userEvent.setup();
    const saveTestCase = vi.fn();
    render(<TestCaseForm open onAdd={saveTestCase} varsList={[]} onCancel={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Add Assertion' }));
    await user.click(screen.getByRole('combobox', { name: 'Type' }));
    await user.click(await screen.findByRole('option', { name: type }));
    const matcher = { name: 'search_orders', status: 'success' };
    await user.click(screen.getByRole('textbox', { name: 'Value' }));
    await user.paste(JSON.stringify(matcher));
    await user.click(screen.getByRole('button', { name: 'Add Test Case' }));
    expect(saveTestCase).toHaveBeenCalledWith(
      { description: '', vars: {}, assert: [{ type, value: matcher }] },
      true,
    );
  },
);

it('shows an existing status object and preserves incomplete JSON edits', async () => {
  const user = userEvent.setup();
  const onAdd = vi.fn();
  const type = 'trajectory:step-status';
  const matcher = { name: 'search_orders', status: 'success' };
  render(<AssertsForm onAdd={onAdd} initialValues={[{ type, value: matcher }]} />);
  const input = screen.getByRole('textbox', { name: 'Value' });
  expect(input).toHaveValue(JSON.stringify(matcher, null, 2));

  await user.clear(input);
  await user.paste('{"name":');
  expect(input).toHaveValue('{"name":');
  expect(screen.getByRole('alert')).toHaveTextContent(/JSON/);
  expect(onAdd).toHaveBeenLastCalledWith([{ type, value: '{"name":' }]);

  await user.clear(input);
  const text = ' { "name": "search_orders", "status": "error" } ';
  await user.paste(text);
  expect(input).toHaveValue(text);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(onAdd).toHaveBeenLastCalledWith([{ type, value: { ...matcher, status: 'error' } }]);
});

it('round-trips edited JSON arrays without splitting commas inside items', async () => {
  const user = userEvent.setup();
  const onAdd = vi.fn();
  const type = 'contains-all';
  render(<AssertsForm onAdd={onAdd} initialValues={[{ type, value: ['a,b'] }]} />);
  const input = screen.getByRole('textbox', { name: 'Value' });
  await user.clear(input);
  await user.paste('["a,b","c"]');
  expect(onAdd).toHaveBeenLastCalledWith([{ type, value: ['a,b', 'c'] }]);
});

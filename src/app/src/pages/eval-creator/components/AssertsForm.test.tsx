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
it.each(['trajectory:tool-set', 'not-trajectory:tool-set'] as const)(
  'edits %s JSON without moving the caret or changing scalar text',
  async (type) => {
    const onAdd = vi.fn();
    const user = userEvent.setup();
    render(<AssertsForm onAdd={onAdd} initialValues={[{ type, value: ['old'] }]} />);
    const input = screen.getByRole('textbox', { name: 'Value' }) as HTMLTextAreaElement;
    await user.click(input);
    const word = input.value.indexOf('old');
    input.setSelectionRange(word, word + 3);
    await user.keyboard('new');
    expect(input.value).toBe('[\n  "new"\n]');
    expect(input.selectionStart).toBe(word + 3);
    expect(onAdd).toHaveBeenLastCalledWith([{ type, value: ['new'] }]);
    await user.clear(input);
    await user.paste('[]');
    expect(onAdd).toHaveBeenLastCalledWith([{ type, value: [] }]);
    await user.clear(input);
    await user.paste('1.0');
    expect(input).toHaveValue('1.0');
    expect(onAdd).toHaveBeenLastCalledWith([{ type, value: '1.0' }]);
  },
);

it('parses an existing array only when selecting the new tool-set type', async () => {
  const onAdd = vi.fn();
  const user = userEvent.setup();
  render(<AssertsForm onAdd={onAdd} initialValues={[{ type: 'equals', value: '["lookup"]' }]} />);
  await user.click(screen.getByRole('combobox', { name: 'Type' }));
  await user.click(screen.getByRole('option', { name: 'trajectory:tool-set' }));
  expect(onAdd).toHaveBeenLastCalledWith([{ type: 'trajectory:tool-set', value: ['lookup'] }]);
  await user.click(screen.getByRole('combobox', { name: 'Type' }));
  await user.click(screen.getByRole('option', { name: 'trajectory:tool-used' }));
  expect(onAdd).toHaveBeenLastCalledWith([{ type: 'trajectory:tool-used', value: ['lookup'] }]);
  const input = screen.getByRole('textbox', { name: 'Value' });
  expect(input).toHaveValue(JSON.stringify(['lookup'], null, 2));
  await user.clear(input);
  await user.paste('["lookup", "summarize"]');
  expect(input).toHaveValue('["lookup", "summarize"]');
  expect(onAdd).toHaveBeenLastCalledWith([
    { type: 'trajectory:tool-used', value: ['lookup', 'summarize'] },
  ]);
});

it.each(['similar', 'bleu', 'equals'] as const)(
  'preserves existing %s scalar input',
  async (type) => {
    const onAdd = vi.fn();
    const user = userEvent.setup();
    render(<AssertsForm onAdd={onAdd} initialValues={[{ type, value: '' }]} />);
    const input = screen.getByRole('textbox', { name: 'Value' });
    await user.type(input, '1.0');
    expect(input).toHaveValue('1.0');
    expect(onAdd).toHaveBeenLastCalledWith([{ type, value: '1.0' }]);
  },
);

it('explains an invalid tool set and prevents saving', () => {
  render(
    <TestCaseForm
      open
      onAdd={vi.fn()}
      onCancel={vi.fn()}
      varsList={[]}
      initialValues={{ assert: [{ type: 'not-trajectory:tool-set', value: [1] }] }}
    />,
  );
  expect(screen.getByRole('button', { name: 'Update Test Case' })).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent('array of tool names');
});

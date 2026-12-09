import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import AssertsForm from './AssertsForm';

describe('AssertsForm', () => {
  it('should expose character count assertions in the type selector', async () => {
    const onAdd = vi.fn();
    const initialValues = [{ type: 'equals' as const, value: '' }];
    render(<AssertsForm onAdd={onAdd} initialValues={initialValues} />);

    await userEvent.click(screen.getByRole('combobox', { name: 'Type' }));

    expect(await screen.findByRole('option', { name: 'character-count' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'not-character-count' })).toBeInTheDocument();
  });

  it('should display and parse character count ranges', async () => {
    const user = userEvent.setup();
    const onAdd = vi.fn();
    const initialValues = [{ type: 'character-count' as const, value: { min: 1, max: 3 } }];
    render(<AssertsForm onAdd={onAdd} initialValues={initialValues} />);

    const valueInput = screen.getByLabelText('Value');
    expect(valueInput).toHaveValue('{"min":1,"max":3}');
    await user.clear(valueInput);
    await user.paste('{"min":2,"max":4}');
    expect(onAdd).toHaveBeenLastCalledWith([
      { type: 'character-count', value: { min: 2, max: 4 } },
    ]);

    const typeSelect = screen.getByRole('combobox', { name: 'Type' });
    await user.tab({ shift: true });
    expect(typeSelect).toHaveFocus();
    await user.keyboard('eq');
    expect(typeSelect).toHaveTextContent('equals');
    expect(valueInput).toHaveValue('{"min":2,"max":4}');
    expect(onAdd).toHaveBeenLastCalledWith([{ type: 'equals', value: '{"min":2,"max":4}' }]);
    await user.click(typeSelect);
    await user.click(await screen.findByRole('option', { name: 'character-count' }));
    expect(onAdd).toHaveBeenLastCalledWith([
      { type: 'character-count', value: { min: 2, max: 4 } },
    ]);
  });
});

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import AssertsForm from './AssertsForm';

describe('AssertsForm', () => {
  it('should expose ends-with and its negation in the assertion type selector', async () => {
    const onAdd = vi.fn();
    const initialValues = [{ type: 'equals' as const, value: 'initial value' }];
    render(<AssertsForm onAdd={onAdd} initialValues={initialValues} />);

    await userEvent.click(screen.getByRole('combobox', { name: 'Type' }));

    expect(screen.getByRole('option', { name: 'ends-with' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'not-ends-with' })).toBeInTheDocument();
  });
});

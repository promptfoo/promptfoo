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

it('offers both suffix checks in the assertion type selector', async () => {
  render(<AssertsForm onAdd={vi.fn()} initialValues={[{ type: 'equals', value: 'initial' }]} />);
  await userEvent.click(screen.getByRole('combobox', { name: 'Type' }));
  expect(screen.getByRole('option', { name: 'ends-with' })).toBeInTheDocument();
  expect(screen.getByRole('option', { name: 'not-ends-with' })).toBeInTheDocument();
});

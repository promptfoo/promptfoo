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

it('lists video-rubric as an LLM assertion', async () => {
  const user = userEvent.setup();
  render(
    <AssertsForm
      onAdd={vi.fn()}
      initialValues={[{ type: 'video-rubric', value: 'The video matches the rubric' }]}
    />,
  );
  expect(screen.getByText('LLM')).toBeInTheDocument();
  await user.click(screen.getByRole('combobox', { name: 'Type' }));
  expect(await screen.findByRole('option', { name: 'video-rubric (LLM)' })).toBeInTheDocument();
});

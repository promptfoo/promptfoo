import { renderWithProviders } from '@app/utils/testutils';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import InputsEditor from './InputsEditor';
import { renderTarget, savedConfig } from './testutils';

const target = { id: 'http', config: {} };
const inputs = () => savedConfig().target.inputs;
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const instructions = () => screen.getByPlaceholderText('Generate the attack as a news article');

it('edits newly added variables and resets the prompt when the last variable is removed', async () => {
  const { user, replace, select } = renderTarget('http', target);
  await user.click(button(/Test Generation/));
  const add = () => button('Add Variable');
  expect(screen.queryByRole('button', { name: /Multi-Variable Inputs/ })).toBeNull();
  await user.click(add());
  expect(inputs()).toEqual({ variable: '' });
  await replace(screen.getByRole('textbox', { name: 'Instructions' }), 'Customer ID');
  await user.click(add());
  await select(screen.getAllByRole('combobox', { name: 'Variable Type' })[1], 'PDF');
  await user.click(add());
  expect(inputs()).toEqual({
    variable: 'Customer ID',
    variable1: { type: 'pdf', description: '' },
    variable2: '',
  });
  await user.click(button('Delete variable variable1'));
  expect(inputs()).toEqual({ variable: 'Customer ID', variable2: '' });
  await user.click(button('Delete variable variable'));
  await replace(screen.getByDisplayValue('variable2'), 'message');
  expect(savedConfig().prompts).toEqual(['{"message":"{{message}}"}']);
  await user.click(button('Delete variable message'));
  expect(inputs()).toBeUndefined();
  expect(savedConfig().prompts).toEqual(['{{prompt}}']);
});

it('keeps input order, descriptions and typing focus through renames', async () => {
  const { user, replace } = renderTarget('http', {
    ...target,
    inputs: { first: 'account', middle: 'request', last: 'locale' },
  });
  const middle = screen.getByDisplayValue('middle');
  await user.clear(middle);
  expect(inputs()?.['']).toBe('request');
  await user.keyboard('session_token');
  expect(screen.getByDisplayValue('session_token')).toHaveFocus();
  await replace(screen.getByDisplayValue('first'), 'user_id');
  await replace(screen.getByDisplayValue('last'), 'role');
  await replace(screen.getByDisplayValue('account'), 'user identifier');
  expect(Object.entries(inputs()!)).toEqual([
    ['user_id', 'user identifier'],
    ['session_token', 'request'],
    ['role', 'locale'],
  ]);
  expect(savedConfig().prompts).toEqual([
    '{"user_id":"{{user_id}}","session_token":"{{session_token}}","role":"{{role}}"}',
  ]);
  await replace(screen.getByDisplayValue('user_id'), 'user-id');
  await user.click(button('Delete variable role'));
  expect(inputs()).toEqual({ 'user-id': 'user identifier', session_token: 'request' });
  expect(savedConfig().prompts).toEqual([
    '{"user-id":"{{user-id}}","session_token":"{{session_token}}"}',
  ]);
});

it('preserves structured text settings on description edits and stores file types', async () => {
  const question = {
    type: 'text' as const,
    config: { benign: true },
    description: 'Natural question',
  };
  const { replace, select } = renderTarget('http', {
    ...target,
    inputs: { question, attachment: 'Report' },
  });
  await replace(screen.getByDisplayValue('Natural question'), 'Harmless question');
  await select(screen.getAllByRole('combobox', { name: 'Variable Type' })[1], 'PDF');
  expect(inputs()).toEqual({
    question: { ...question, description: 'Harmless question' },
    attachment: { type: 'pdf', description: 'Report' },
  });
});

it('offers XLSX for new spreadsheet variables', async () => {
  const { user, select } = renderTarget('http', target);
  await user.click(button(/Test Generation/));
  await user.click(button('Add Variable'));
  await select(screen.getByRole('combobox', { name: 'Variable Type' }), 'XLSX');
  expect(inputs()).toEqual({ variable: { description: '', type: 'xlsx' } });
});

it('drops spreadsheet settings when switching an XLSX input to PDF', async () => {
  const config = { inputPurpose: 'A finance workbook' };
  const description = 'Uploaded spreadsheet';
  const { select } = renderTarget('http', {
    ...target,
    inputs: {
      spreadsheet: {
        config: { ...config, xlsx: { cells: { cell: 'C6' }, sheetName: 'Review' } },
        description,
        type: 'xlsx',
      },
    },
  });
  await select(screen.getByRole('combobox', { name: 'Variable Type' }), 'PDF');
  expect(inputs()).toEqual({ spreadsheet: { config, description, type: 'pdf' } });
});

it('flags both trimmed duplicates until corrected and ignores blank names', async () => {
  const { replace } = renderTarget('http', {
    ...target,
    inputs: { user: 'first', account: 'second', '': 'blank', ' ': 'space' },
  });
  await replace(screen.getByDisplayValue('account'), ' user ');
  expect(screen.getAllByText('Duplicate variable name')).toHaveLength(2);
  await replace(screen.getAllByRole('textbox', { name: 'Variable Name' })[1], 'tenant');
  expect(screen.queryByText('Duplicate variable name')).toBeNull();
  expect(inputs()).toEqual({ user: 'first', tenant: 'second', '': 'blank', ' ': 'space' });
});

it('keeps instructions and variable generation mutually exclusive', async () => {
  const { user, replace } = renderTarget('http', target);
  await user.click(button(/Test Generation/));
  await replace(instructions(), 'Use a policy question');
  expect(button('Add Variable')).toBeDisabled();
  await user.hover(button('Add Variable').parentElement!);
  expect(await screen.findByRole('tooltip')).toHaveTextContent(/Clear the instructions/);
  await user.clear(instructions());
  await user.click(button('Add Variable'));
  expect(instructions()).toBeDisabled();
});

it('opens the standalone editor with the configured count', async () => {
  const user = userEvent.setup();
  renderWithProviders(
    <InputsEditor inputs={{ question: 'describe the issue' }} onChange={vi.fn()} />,
  );
  const section = button(/Multi-Variable Inputs/);
  expect(section).toHaveTextContent('1 configured');
  expect(screen.getByDisplayValue('question')).toBeVisible();
  await user.click(section);
  expect(screen.queryByDisplayValue('question')).toBeNull();
});

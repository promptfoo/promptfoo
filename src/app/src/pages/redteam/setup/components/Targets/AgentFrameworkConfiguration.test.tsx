import { screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { renderTarget, savedConfig } from './testutils';

const button = (name: string) => screen.getByRole('button', { name });
const render = () => renderTarget('langchain', { id: 'file://agent.py', config: {} });

it('requires a file URL before saving an edited agent path for the next step', async () => {
  const { user, replace, onNext } = render();
  const input = screen.getByLabelText(/Provider ID \(Python file path\)/);
  await replace(input, '/path/agent.py');
  await user.click(button('Next'));
  expect(screen.getByText(/Provider ID must start with file:\/\//)).toBeVisible();
  expect(onNext).not.toHaveBeenCalled();
  await replace(input, 'file:///path/agent.py');
  await user.click(button('Next'));
  expect(savedConfig().target.id).toBe('file:///path/agent.py');
  expect(onNext).toHaveBeenCalled();
});

it('copies the displayed Python template with the provider entry point', async () => {
  const { user } = render();
  await user.click(button('Generate Template File'));
  const template = screen.getByText(/def call_api\(prompt, options, context\)/);
  await user.click(button('Copy Template'));
  expect(await navigator.clipboard.readText()).toBe(template.textContent);
  expect(button('Copied!')).toBeDisabled();
});

import { screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { renderTarget, savedConfig } from './testutils';

const target = { id: 'openai:gpt-6-sol', config: { temperature: 0.5 } };
const button = (name: RegExp) => screen.getByRole('button', { name });

it('edits the saved request delay in milliseconds and preserves an explicit zero', async () => {
  const { user, replace } = renderTarget('openai', { ...target, delay: 250 });
  expect(screen.getByRole('link', { name: 'docs' })).toHaveAttribute(
    'href',
    'https://www.promptfoo.dev/docs/configuration/rate-limits/#fixed-delay',
  );
  const delay = screen.getByDisplayValue('250');
  await user.clear(delay);
  expect(savedConfig().target.delay).toBeUndefined();
  await user.type(delay, '0');
  expect(savedConfig().target.delay).toBe(0);
  await replace(delay, '125');
  expect(savedConfig().target).toEqual({ ...target, label: 'Target', delay: 125 });
});

it('requires a hook function and stores the corrected extension on the suite', async () => {
  const { user, replace, onNext } = renderTarget('openai', target);
  await user.click(button(/Extension Hook/));
  const extension = screen.getByLabelText('Extension File Path');
  await replace(extension, 'hooks.py:');
  await user.click(button(/^Next$/));
  expect(screen.getByText(/Incorrect format/)).toBeVisible();
  expect(onNext).not.toHaveBeenCalled();
  await replace(extension, 'hooks.py:after_eval');
  await user.click(button(/^Next$/));
  expect(onNext).toHaveBeenCalled();
  expect(savedConfig().extensions).toEqual(['file://hooks.py:after_eval']);
});

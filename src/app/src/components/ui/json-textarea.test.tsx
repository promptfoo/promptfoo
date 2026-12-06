import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { JsonTextarea } from './json-textarea';

it('keeps a malformed draft local and delivers parsed values after correction', async () => {
  const user = userEvent.setup();
  const save = vi.fn();
  render(<JsonTextarea label="Config" defaultValue='{"enabled":true}' onChange={save} />);
  const field = screen.getByRole('textbox');
  expect(field).toHaveValue('{"enabled":true}');
  await user.clear(field);
  await user.paste('[{"enabled":false}');
  expect(field).toHaveValue('[{"enabled":false}');
  expect(screen.getByText('Invalid JSON')).toBeVisible();
  expect(save).not.toHaveBeenCalled();
  await user.paste(']');
  expect(save).toHaveBeenCalledWith([{ enabled: false }]);
  expect(screen.queryByText('Invalid JSON')).toBeNull();
  await user.clear(field);
  await user.paste('""');
  expect(save).toHaveBeenLastCalledWith('');
});

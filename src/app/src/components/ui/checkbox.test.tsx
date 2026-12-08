import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { Checkbox } from './checkbox';

it('sends both checked-state and input-event callbacks when toggled in either direction', async () => {
  const user = userEvent.setup();
  const state = vi.fn();
  const event = vi.fn();
  const click = vi.fn();
  const rowClick = vi.fn();
  render(
    <table>
      <tbody>
        <tr onClick={rowClick}>
          <td>
            <Checkbox defaultChecked onCheckedChange={state} onChange={event} onClick={click} />
          </td>
        </tr>
      </tbody>
    </table>,
  );
  const box = screen.getByRole('checkbox');
  await user.click(box);
  await user.click(box);
  expect(state.mock.calls).toEqual([[false], [true]]);
  expect(event.mock.calls.map(([e]) => e.target.checked)).toEqual([false, true]);
  expect(click).toHaveBeenCalledTimes(2);
  expect(rowClick).not.toHaveBeenCalled();
});

it('prioritizes the mixed state over checked and respects disabled selection', async () => {
  const change = vi.fn();
  render(<Checkbox indeterminate checked disabled onChange={change} />);
  const box = screen.getByRole('checkbox');
  expect(box).toBePartiallyChecked();
  await userEvent.setup().click(box);
  expect(change).not.toHaveBeenCalled();
});

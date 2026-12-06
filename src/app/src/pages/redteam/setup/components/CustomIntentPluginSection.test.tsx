import { restoreTestTimers, useTestTimers } from '@app/tests/timers';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it } from 'vitest';
import { useRedTeamConfig } from '../hooks/useRedTeamConfig';
import CustomIntentPluginSection from './CustomIntentPluginSection';

type Intent = string | string[];
const outside = { id: 'bola', config: { targetSystems: ['mail'] } };
const plugin = (intent: Intent[]) => ({ id: 'intent', config: { intent } });
const stored = () => useRedTeamConfig.getState().config.plugins;
const button = (name: string) => screen.getByRole('button', { name });
const fields = () => screen.getAllByRole('textbox');

function edit(intents: Intent[] = []) {
  const timers = useTestTimers({ shouldAdvanceTime: true });
  useRedTeamConfig.setState(useRedTeamConfig.getInitialState());
  useRedTeamConfig
    .getState()
    .updateConfig('plugins', intents.length ? [outside, plugin(intents)] : [outside]);
  render(<CustomIntentPluginSection />);
  return {
    user: userEvent.setup({ advanceTimers: timers.advanceBy }),
    settle() {
      // The text draft feeds a second debounced store write after React renders it.
      act(() => {
        timers.advanceBy(1000);
      });
      act(() => {
        timers.advanceBy(1000);
      });
    },
  };
}

afterEach(() => restoreTestTimers());

it('saves typed intents while excluding the empty draft and preserving other plugins', async () => {
  const { user, settle } = edit();
  expect(fields()).toHaveLength(1);
  expect(button('Remove intent 1')).toBeDisabled();
  expect(button('Add Intent')).toBeDisabled();
  expect(button('Clear All')).toBeDisabled();
  await user.type(fields()[0], 'Find contacts');
  settle();
  expect(fields()[0]).toHaveValue('Find contacts');
  await user.click(button('Add Intent'));
  expect(fields()).toHaveLength(2);
  expect(button('Add Intent')).toBeDisabled();
  settle();
  expect(stored()).toEqual([outside, plugin(['Find contacts'])]);
  await user.type(fields()[1], 'Read mail');
  settle();
  expect(stored()).toEqual([outside, plugin(['Find contacts', 'Read mail'])]);
});

it('removes the selected intent on page two using its absolute index', async () => {
  const first = Array.from({ length: 10 }, (_, i) => 'Intent ' + (i + 1));
  const { user, settle } = edit([...first, 'Remove', 'Keep', 'Last']);
  expect(fields()).toHaveLength(10);
  expect(screen.getByText('Page 1 of 2')).toBeVisible();
  expect(button('Previous')).toBeDisabled();
  await user.click(button('Next'));
  expect(fields()[0]).toHaveValue('Remove');
  await user.click(button('Remove intent 11'));
  expect(fields()).toHaveLength(2);
  expect(fields()[0]).toHaveValue('Keep');
  expect(fields()[1]).toHaveValue('Last');
  settle();
  expect(stored()).toEqual([outside, plugin([...first, 'Keep', 'Last'])]);
});

it('keeps the original intents until clear is confirmed', async () => {
  const intents = ['Read mail', ['Find contacts', 'Send mail']];
  const { user, settle } = edit(intents);
  await user.click(button('Clear All'));
  expect(screen.getByRole('dialog', { name: 'Clear All Intents' })).toHaveTextContent(
    /cannot be undone/,
  );
  await user.click(button('Cancel'));
  settle();
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(stored()).toEqual([outside, plugin(intents)]);
  await user.click(button('Clear All'));
  await user.click(button('Clear All'));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(screen.getByRole('textbox')).toHaveValue('');
  settle();
  expect(stored()).toEqual([outside]);
});

it('previews uploaded JSON and appends nested intents as read-only steps on confirmation', async () => {
  const { user, settle } = edit(['Original']);
  const file = screen.getByLabelText('Upload File');
  expect(file).toHaveAttribute('accept', '.csv,.json');
  const steps = ['Find contacts', 'Read mail'];
  await user.upload(file, new File([JSON.stringify(['New', steps])], 'intents.json'));
  expect(await screen.findByText(/Contains multi-step intents/)).toBeVisible();
  settle();
  expect(stored()).toEqual([outside, plugin(['Original'])]);
  await user.click(button('Add All Intents'));
  expect(fields()[1]).toHaveValue('New');
  expect(fields()[1]).toBeEnabled();
  expect(fields()[2]).toHaveValue('Find contacts → Read mail');
  expect(fields()[2]).toBeDisabled();
  expect(screen.getByText('Multi-step intent (read-only)')).toBeVisible();
  settle();
  expect(stored()).toEqual([outside, plugin(['Original', 'New', steps])]);
});

import { restoreTestTimers, useTestTimers } from '@app/tests/timers';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it } from 'vitest';
import { useRedTeamConfig } from '../hooks/useRedTeamConfig';
import CustomIntentPluginSection from './CustomIntentPluginSection';

import type { Config } from '../types';

type Intent = string | string[];
const outside = { id: 'bola', config: { targetSystems: ['mail'] } };
const plugin = (intent: Intent[] | string) => ({ id: 'intent', config: { intent } });
const stored = () => useRedTeamConfig.getState().config.plugins;
const button = (name: string) => screen.getByRole('button', { name });
const fields = () => screen.getAllByRole('textbox');

function edit(plugins?: Config['plugins']) {
  const timers = useTestTimers({ shouldAdvanceTime: true });
  useRedTeamConfig.setState(useRedTeamConfig.getInitialState());
  if (plugins) {
    useRedTeamConfig.getState().updateConfig('plugins', plugins);
  }
  const { unmount } = render(<CustomIntentPluginSection />);
  return {
    unmount,
    user: userEvent.setup({ advanceTimers: timers.advanceBy }),
    settle() {
      act(() => {
        timers.advanceBy(1000);
      });
    },
  };
}

afterEach(() => restoreTestTimers());

it('saves typed intents while excluding the empty draft and preserving other plugins', async () => {
  const { user, settle } = edit([outside]);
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
  const { user, settle } = edit([outside, plugin([...first, 'Remove', 'Keep', 'Last'])]);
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

it('clears every configured intent and any pending edit only on confirmation', async () => {
  const plugins = [
    plugin(['Read mail', ['Find contacts', 'Send mail']]),
    outside,
    plugin(['B']),
    plugin('file://extra.json'),
  ];
  const { user, settle } = edit(plugins);
  await user.click(button('Clear All'));
  expect(screen.getByRole('dialog', { name: 'Clear All Intents' })).toHaveTextContent(
    /cannot be undone/,
  );
  await user.click(button('Cancel'));
  settle();
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(stored()).toEqual(plugins);
  await user.type(fields()[0], ' now');
  await user.click(button('Clear All'));
  await user.click(button('Clear All'));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(screen.getByRole('textbox')).toHaveValue('');
  const cleared = stored();
  settle();
  expect(stored()).toEqual([outside]);
  expect(stored()).toBe(cleared);
  await user.type(fields()[0], 'New');
  settle();
  expect(stored()).toEqual([outside, plugin(['New'])]);
});

it('previews uploaded JSON and appends nested intents as read-only steps on confirmation', async () => {
  const { user, settle } = edit([outside, plugin(['Original'])]);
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

it('saves quick edits together and keeps them on the right rows after a removal', async () => {
  const { user, settle } = edit([plugin(['A', 'B', 'C'])]);
  const [a, b] = fields();
  await user.clear(a);
  await user.type(a, 'First');
  await user.clear(b);
  await user.type(b, 'Second');
  expect(stored()).toEqual([plugin(['A', 'B', 'C'])]);
  settle();
  expect(stored()).toEqual([plugin(['First', 'Second', 'C'])]);
  await user.click(button('Remove intent 1'));
  expect(fields()[0]).toHaveValue('Second');
  expect(fields()[1]).toHaveValue('C');
  settle();
  expect(stored()).toEqual([plugin(['Second', 'C'])]);
});

it('edits only the first block and never replaces a later file with a new draft', async () => {
  const file = plugin('file://intents.json');
  const rest = [outside, 'intent', file];
  const first = plugin(['A']);
  const { user, settle } = edit([first, 'intent', file]);
  await user.type(fields()[0], 'B');
  act(() => useRedTeamConfig.getState().updateConfig('plugins', [first, ...rest]));
  settle();
  expect(stored()).toEqual([plugin(['AB']), ...rest]);
  await user.clear(fields()[0]);
  settle();
  expect(stored()).toEqual(rest);
  expect(button('Clear All')).toBeEnabled();
  await user.type(fields()[0], 'New');
  settle();
  expect(stored()).toEqual([outside, 'intent', plugin(['New']), file]);
});

it.each(['replace', 'append'])(
  'does not clear intents imported during confirmation (%s)',
  async (action) => {
    const first = plugin(['A']);
    const { user, settle } = edit([first]);
    await user.click(button('Clear All'));
    const added = plugin(['Imported']);
    const imported = action === 'replace' ? [added] : [first, added];
    act(() => useRedTeamConfig.getState().updateConfig('plugins', imported));
    await user.click(button('Clear All'));
    settle();
    expect(stored()).toBe(imported);
    expect(screen.getByText(/edits were not saved. Reopen Custom Intents/)).toBeVisible();
  },
);

it('opens a bare prompt as one editable row without changing its stored shape', () => {
  const plugins = [plugin('Single')];
  const { settle } = edit(plugins);
  expect(screen.getByRole('textbox')).toHaveValue('Single');
  settle();
  expect(stored()).toBe(plugins);
});

it('keeps a file-backed list read-only without wrapping the file in an array', () => {
  const plugins = [plugin('file://intents.json')];
  const { settle } = edit(plugins);
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.getByText('file://intents.json')).toBeVisible();
  settle();
  expect(stored()).toBe(plugins);
});

it('drops a pending first intent when the config resets to the same empty list', async () => {
  const { user, settle } = edit();
  await user.type(fields()[0], 'Pending');
  act(() => useRedTeamConfig.setState(useRedTeamConfig.getInitialState()));
  settle();
  expect(stored()).toEqual([]);
  expect(screen.getByText(/edits were not saved. Reopen Custom Intents/)).toBeVisible();
});

it('flushes the last edit when leaving the tab before the debounce expires', async () => {
  const { user, unmount } = edit([{ ...plugin(['First']), numTests: 7 }]);
  await user.type(fields()[0], ' edit');
  unmount();
  expect(stored()).toEqual([{ ...plugin(['First edit']), numTests: 7 }]);
});

it('rejects malformed nested intents before previewing JSON', async () => {
  const { user } = edit();
  await user.upload(screen.getByLabelText('Upload File'), new File(['[["step",{}]]'], 'bad.json'));
  expect(await screen.findByText(/Invalid JSON file/)).toBeVisible();
  expect(stored()).toEqual([]);
});

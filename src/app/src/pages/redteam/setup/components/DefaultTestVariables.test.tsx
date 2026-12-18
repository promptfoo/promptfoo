import { useTestTimers } from '@app/tests/timers';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { useRedTeamConfig } from '../hooks/useRedTeamConfig';
import DefaultTestVariables from './DefaultTestVariables';

import type { Config } from '../types';

function renderEditor(defaultTest?: Config['defaultTest']) {
  useRedTeamConfig.getState().updateConfig('defaultTest', defaultTest);
  render(<DefaultTestVariables />);
  return userEvent.setup();
}

function expectSaved(defaultTest: Config['defaultTest']) {
  return waitFor(() => expect(useRedTeamConfig.getState().config.defaultTest).toEqual(defaultTest));
}

const add = () => screen.getByRole('button', { name: 'Add Variable' });
const remove = (name: string) => screen.getByRole('button', { name: 'Delete variable ' + name });

describe('DefaultTestVariables', () => {
  it('keeps rows added in the same millisecond independently editable', async () => {
    const timers = useTestTimers({ toFake: ['Date'] });
    try {
      const user = renderEditor();
      expect(screen.getByText('No test variables configured')).toBeVisible();
      await user.click(add());
      await user.click(add());
      await user.click(add());
      await user.type(screen.getAllByPlaceholderText('Value')[1], 'second');
      await user.click(remove('newVar'));
      await expectSaved({ vars: { newVar1: 'second', newVar2: '' } });
    } finally {
      timers.restore();
    }
  });

  it('persists a trimmed rename and edited value while keeping the local name editable', async () => {
    const user = renderEditor({
      description: 'Check membership',
      vars: { apiKey: 'old', retryLimit: 5 },
    });
    const name = screen.getByDisplayValue('apiKey');
    await user.clear(name);
    await user.type(name, ' member@id ');
    await user.clear(screen.getByDisplayValue('old'));
    await user.paste('123');
    await expectSaved({
      description: 'Check membership',
      vars: { 'member@id': '123', retryLimit: '5' },
    });
    expect(screen.getByDisplayValue('member@id')).toHaveValue(' member@id ');

    act(() => useRedTeamConfig.getState().updateConfig('defaultTest', { vars: { region: 'eu' } }));
    expect(screen.getByDisplayValue('eu')).toBeVisible();
    expect(screen.queryByDisplayValue('member@id')).toBeNull();
  });

  it('excludes blanks and both trimmed duplicates until the conflict is resolved', async () => {
    const user = renderEditor({ vars: { keep: 'A', tenant: 'B', alias: 'C', blank: 'D' } });
    await user.clear(screen.getByDisplayValue('blank'));
    const alias = screen.getByDisplayValue('alias');
    await user.clear(alias);
    await user.type(alias, ' tenant ');
    await expectSaved({ vars: { keep: 'A' } });
    expect(screen.getAllByText('Duplicate variable name')).toHaveLength(2);
    await user.click(screen.getAllByRole('button', { name: 'Delete variable tenant' })[1]);
    await expectSaved({ vars: { keep: 'A', tenant: 'B' } });
    expect(screen.queryByText('Duplicate variable name')).toBeNull();
  });

  it('stacks the header and variable inputs on narrow screens', () => {
    renderEditor({ vars: { tenant: 'B' } });
    expect(screen.getByText('Test Variables').parentElement?.parentElement).toHaveClass(
      'flex-col',
      'sm:flex-row',
    );
    expect(add()).toHaveClass('self-start');
    expect(screen.getByDisplayValue('tenant').closest('div')?.parentElement).toHaveClass(
      'flex-col',
      'sm:flex-row',
    );
  });
});

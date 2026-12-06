import { ShiftKeyProvider } from '@app/contexts/ShiftKeyContext';
import { renderHook } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { useShiftKey } from './useShiftKey';

it('reports a missing ShiftKeyProvider', () => {
  expect(() => renderHook(useShiftKey)).toThrow(
    'useShiftKey must be used within a ShiftKeyProvider',
  );
});

it('stays active while Shift is held even if another key is released', async () => {
  const user = userEvent.setup();
  const { result } = renderHook(useShiftKey, { wrapper: ShiftKeyProvider });
  expect(result.current).toBe(false);
  await user.keyboard('a');
  expect(result.current).toBe(false);
  await user.keyboard('{Shift>}a');
  expect(result.current).toBe(true);
  await user.keyboard('{/Shift}');
  expect(result.current).toBe(false);
});

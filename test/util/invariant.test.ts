import { expect, it, vi } from 'vitest';
import invariant from '../../src/util/invariant';

it('evaluates a lazy diagnostic only when the condition fails', () => {
  const message = vi.fn(() => 'Missing provider');
  invariant({ id: 'echo' }, message);
  expect(message).not.toHaveBeenCalled();
  expect(() => invariant(undefined, message)).toThrow('Invariant failed: Missing provider');
});

it('rejects falsy values with a default or supplied message', () => {
  expect(() => invariant(0)).toThrow('Invariant failed');
  expect(() => invariant(false, 'Invalid count')).toThrow('Invariant failed: Invalid count');
});

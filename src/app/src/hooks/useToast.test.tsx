import { renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import { useToast } from './useToast';

it('reports a missing ToastProvider', () => {
  expect(() => renderHook(useToast)).toThrow('useToast must be used within a ToastProvider');
});

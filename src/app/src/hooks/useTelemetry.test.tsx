import { PostHogContext } from '@app/components/PostHogContext';
import { renderHook } from '@testing-library/react';
import posthog from 'posthog-js';
import { expect, it, vi } from 'vitest';
import { useTelemetry } from './useTelemetry';

it('captures events and their properties once telemetry is initialized', () => {
  const capture = vi.spyOn(posthog, 'capture').mockReturnValue(undefined);
  let isInitialized = false;
  const { result, rerender } = renderHook(useTelemetry, {
    wrapper: ({ children }) => (
      <PostHogContext value={{ posthog, isInitialized }}>{children}</PostHogContext>
    ),
  });
  result.current.recordEvent('page_view');
  expect(capture).not.toHaveBeenCalled();
  isInitialized = true;
  rerender();
  result.current.recordEvent('command_used', { command: 'eval' });
  result.current.recordEvent('page_view');
  expect(capture.mock.calls).toEqual([
    ['command_used', { command: 'eval' }],
    ['page_view', {}],
  ]);
});

it('allows recording events when no PostHog client is available', () => {
  const { result } = renderHook(useTelemetry, {
    wrapper: ({ children }) => (
      <PostHogContext value={{ posthog: null, isInitialized: true }}>{children}</PostHogContext>
    ),
  });
  expect(() => result.current.recordEvent('page_view')).not.toThrow();
});

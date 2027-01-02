import { expect, it, vi } from 'vitest';
import * as first from '../../../src/util/fetch/responseHeadersObserver';

it('preserves observer failures across module copies and projections but not JSON', async () => {
  vi.resetModules();
  const second = await import('../../../src/util/fetch/responseHeadersObserver');
  expect(second.createResponseHeadersObserver).not.toBe(first.createResponseHeadersObserver);

  for (const [scheduler, provider] of [
    [first, second],
    [second, first],
  ]) {
    const failure = Object.freeze(new Error('rate limit exceeded'));
    const observer = scheduler.composeResponseHeadersObservers(
      scheduler.createResponseHeadersObserver({}, () => true),
      () => {
        throw failure;
      },
    );
    expect(() => observer({})).toThrow(failure);
    const response = provider.preserveResponseHeadersObserverError(observer, failure, {
      error: failure.message,
    });
    const projected = scheduler.preserveResponseHeadersObserverErrorResponse(response, {
      error: response.error,
    });
    expect(provider.isResponseHeadersObserverErrorResponse(projected)).toBe(true);
    const serialized = JSON.parse(JSON.stringify(projected));
    expect(scheduler.isResponseHeadersObserverErrorResponse(serialized)).toBe(false);
    expect(
      scheduler.isResponseHeadersObserverErrorResponse({
        ...serialized,
        'promptfoo.scheduler.responseHeadersCallerErrorResponse.v1': true,
      }),
    ).toBe(false);
  }
});

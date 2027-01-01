import { getEventListeners } from 'node:events';

import { expect, it } from 'vitest';
import { EchoProvider } from '../../src/providers/echo';

it('identifies the default echo target and returns its input as a free, uncached response', async () => {
  const target = new EchoProvider();
  expect(target.id()).toBe('echo');
  expect(await target.callApi('hello')).toMatchObject({
    output: 'hello',
    raw: 'hello',
    cost: 0,
    cached: false,
    isRefusal: false,
    tokenUsage: { total: 0, prompt: 0, completion: 0, numRequests: 1 },
  });
});

it('retains custom target identity and passes metadata even for an empty input', async () => {
  const target = new EchoProvider({ id: 'local', label: 'Preview', config: { sentinel: 7 } });
  expect(target.id()).toBe('local');
  expect(target.label).toBe('Preview');
  expect(target.config).toEqual({ sentinel: 7 });
  expect(await target.callApi('', {}, { metadata: { note: 'source' } })).toMatchObject({
    output: '',
    raw: '',
    metadata: { note: 'source' },
  });
});

it('prefers context metadata over legacy metadata', async () => {
  const target = new EchoProvider();
  const context = { metadata: { source: 'context' } };
  const legacy = { metadata: { source: 'legacy' } };
  expect((await target.callApi('input', context, legacy)).metadata).toEqual(context.metadata);
  expect((await target.callApi('input')).metadata).toEqual({});
});

it('rejects a pre-cancelled call with its reason even without a delay', async () => {
  const reason = new Error('stop echo');
  const target = new EchoProvider();
  await expect(
    target.callApi('input', undefined, { abortSignal: AbortSignal.abort(reason) }),
  ).rejects.toBe(reason);
});

it('clears the pending delay and retains the cancellation reason', async () => {
  const controller = new AbortController();
  const reason = new Error('pause echo');
  const target = new EchoProvider({ delay: 60_000 });
  const pending = target.callApi('input', undefined, { abortSignal: controller.signal });
  controller.abort(reason);
  await expect(pending).rejects.toMatchObject({ name: 'AbortError', cause: reason });
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
});

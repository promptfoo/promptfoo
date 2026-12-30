import { expect, it } from 'vitest';
import { sleepWithAbort as schedulerDelay } from '../../src/scheduler/cancellation';
import { sleepWithAbort as retryDelay } from '../../src/util/fetch/index';
import { sleepWithAbort as pollDelay } from '../../src/util/time';

it.each([
  ['poll', pollDelay, 'Error', 'cancelled by user'],
  ['retry', retryDelay, 'AbortError', 'stop'],
  ['scheduler', schedulerDelay, 'Error', 'stop'],
] as const)('rejects an already cancelled %s wait immediately', async (_, wait, name, message) => {
  const signal = AbortSignal.abort(new Error('stop'));
  await expect(Promise.race([wait(1, signal), Promise.resolve()])).rejects.toMatchObject({
    name,
    message,
  });
});

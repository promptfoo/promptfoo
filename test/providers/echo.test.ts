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

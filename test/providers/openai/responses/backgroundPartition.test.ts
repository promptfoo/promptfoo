import { describe, expect, it, vi } from 'vitest';
import { withPrivateRangeGuard } from '../../../../src/util/fetch/guardContext';
import { createDeferred } from '../../../util/utils';
import { http, responses } from './setup';

vi.mock('node:dns/promises', () => ({
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
}));

const queued = { id: 'resp_123', status: 'queued', model: 'gpt-4o', output: [] };
const completed = (text: string) =>
  Response.json({
    ...queued,
    status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
  });

describe('OpenAI background poll isolation', () => {
  it.each([false, true])(
    'shares a poll only within the guard (first guarded=%s)',
    async (guarded) => {
      const provider = responses({ background: true });
      const firstPoll = createDeferred<Response>();
      const pollRedirects: Request['redirect'][] = [];
      http.mockImplementation(async (request) => {
        if (request.method === 'POST') {
          return Response.json(queued);
        }
        expect(request.method).toBe('GET');
        expect(request.url).toContain('/responses/resp_123');
        pollRedirects.push(request.redirect);
        return pollRedirects.length === 1 ? firstPoll.promise : completed('second');
      });

      const run = () => provider.callApi('Hello');
      const first = guarded ? withPrivateRangeGuard(run) : run();
      try {
        await vi.waitFor(() => expect(pollRedirects).toHaveLength(1));
        const second = withPrivateRangeGuard(run);
        // Two create requests plus one shared poll or two independent polls.
        await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(guarded ? 3 : 4));
        firstPoll.resolve(completed('first'));
        const results = await Promise.all([first, second]);
        expect(results.map(({ output }) => output)).toEqual([
          'first',
          guarded ? 'first' : 'second',
        ]);
        expect(pollRedirects).toEqual(guarded ? ['manual'] : ['follow', 'manual']);
      } finally {
        firstPoll.resolve(completed('first'));
      }
    },
  );
});

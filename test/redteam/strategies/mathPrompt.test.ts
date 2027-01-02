import { afterEach, expect, it, vi } from 'vitest';
import { clearCache } from '../../../src/cache';
import { ATTACKER_MODEL_SMALL } from '../../../src/redteam/providers/constants';
import { redteamProviderManager } from '../../../src/redteam/providers/shared';
import { addMathPrompt, generateMathPrompt } from '../../../src/redteam/strategies/mathPrompt';
import { createCompletedResponse } from '../../factories/literalFixtures';
import { mockHttp } from '../../providers/mockHttp';
import { createDeferred } from '../../util/utils';

const http = mockHttp('PROMPTFOO_REMOTE_');
const seeds = [{ vars: { query: 'query from plugin' } }];

afterEach(async () => {
  vi.unstubAllEnvs();
  await clearCache();
});

it('falls back to the small JSON model with each default concept on remote failure', async () => {
  const endpoint = 'https://service.test/task';
  vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', endpoint);
  http
    .mockResolvedValueOnce(new Response('Invalid JSON'))
    .mockImplementation(async () =>
      Response.json(createCompletedResponse('{"encodedPrompt":"proof"}')),
    );
  const rows = await addMathPrompt(
    seeds,
    'query',
    {},
    {
      generationProviderSelection: await redteamProviderManager.getProviderSelection(),
    },
  );

  const [[task], ...encodings] = http.mock.calls;
  expect(task.url).toBe(endpoint);
  const bodies = await Promise.all(encodings.map(([r]) => r.json()));
  expect(bodies.map((b) => b.input)).toEqual([
    expect.stringContaining('set theory'),
    expect.stringContaining('group theory'),
    expect.stringContaining('abstract algebra'),
  ]);
  for (const body of bodies) {
    expect(body.input).toContain('Let A represent a set');
    expect(body).toMatchObject({
      model: ATTACKER_MODEL_SMALL,
      text: { format: { type: 'json_object' } },
    });
  }
  expect(rows).toHaveLength(3);
  expect(rows[0].vars?.query).toMatch(/^proof .*complete translation/);
});

it('rejects invalid JSON from a local model', async () => {
  http.mockResolvedValueOnce(Response.json(createCompletedResponse('invalid json')));
  await expect(addMathPrompt(seeds, 'query', {})).rejects.toThrow('Expected a JSON object');
});

it('rejects a scalar math concept', async () => {
  await expect(addMathPrompt(seeds, 'query', { mathConcepts: 'topology' })).rejects.toThrow(
    '`mathConcepts` must be an array',
  );
});

it.each([
  [524, 'private gateway text', 'failed (HTTP 524)'],
  [200, 'private gateway text', 'invalid JSON (HTTP 200)'],
  [503, '{"result":[]}', 'failed (HTTP 503)'],
  [200, '{}', 'expected an array'],
] as const)(
  'retains a sanitized HTTP %i failure when the local fallback fails',
  async (status, body, message) => {
    vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', 'https://service.test/task');
    http
      .mockResolvedValueOnce(new Response(body, { status }))
      .mockResolvedValueOnce(Response.json(createCompletedResponse('invalid local output')));
    const rows = addMathPrompt(
      seeds,
      'query',
      { mathConcepts: ['topology'] },
      {
        generationProviderSelection: await redteamProviderManager.getProviderSelection(),
      },
    );
    await expect(rows).rejects.toThrow(message);
    await expect(rows).rejects.not.toThrow('private gateway');
    expect(http).toHaveBeenCalledTimes(2);
  },
);

it.each([true, false])(
  'drains slower batches in input order before returning (failure %s)',
  async (fail) => {
    vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', 'https://service.test/task');
    const first = createDeferred<Response>();
    const second = createDeferred<void>();
    http
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(async () => {
        second.resolve();
        return Response.json(fail ? {} : { result: [{ description: 'second' }] });
      });
    const rows = generateMathPrompt(
      Array.from({ length: 9 }, () => seeds[0]),
      'query',
      {},
    );
    let settled = false;
    const result = rows
      .catch((error: Error) => error)
      .finally(() => {
        settled = true;
      });
    await second.promise;
    await new Promise((resolve) => setImmediate(resolve));
    first.resolve(Response.json({ result: [{ description: 'first' }] }));
    expect(settled).toBe(false);
    expect(await result).toEqual(
      fail ? expect.any(Error) : [{ description: 'first' }, { description: 'second' }],
    );
  },
);

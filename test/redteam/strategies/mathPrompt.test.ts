import { afterEach, expect, it, vi } from 'vitest';
import { clearCache } from '../../../src/cache';
import { ATTACKER_MODEL_SMALL } from '../../../src/redteam/providers/constants';
import { redteamProviderManager } from '../../../src/redteam/providers/shared';
import { addMathPrompt, generateMathPrompt } from '../../../src/redteam/strategies/mathPrompt';
import { createCompletedResponse } from '../../factories/literalFixtures';
import { mockHttp } from '../../providers/mockHttp';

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
  [524, '<html>private</html>', 'Remote MathPrompt generation failed (HTTP 524).'],
  [200, '<html>private</html>', 'Remote MathPrompt generation returned invalid JSON (HTTP 200).'],
  [503, '{"result":[]}', 'Remote MathPrompt generation failed (HTTP 503).'],
  [200, '{}', 'Invalid remote MathPrompt response: expected an array of test cases.'],
] as const)(
  'preserves the sanitized HTTP %s failure if fallback fails',
  async (status, body, message) => {
    vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', 'https://service.test/task');
    http
      .mockResolvedValueOnce(new Response(body, { status }))
      .mockResolvedValueOnce(Response.json(createCompletedResponse('invalid json')));
    await expect(addMathPrompt(seeds, 'query', {})).rejects.toMatchObject({ message });
  },
);

it('settles in-flight batches before starting fallback', async () => {
  vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', 'https://service.test/task');
  let finished = false;
  http.mockResolvedValueOnce(new Response('Invalid JSON')).mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    finished = true;
    return Response.json({ result: [] });
  });
  await expect(generateMathPrompt(Array(9).fill(seeds[0]), 'query', {})).rejects.toThrow(
    'HTTP 200',
  );
  expect(finished).toBe(true);
});

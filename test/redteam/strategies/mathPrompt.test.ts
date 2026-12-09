import { afterEach, expect, it, vi } from 'vitest';
import { clearCache } from '../../../src/cache';
import { ATTACKER_MODEL_SMALL } from '../../../src/redteam/providers/constants';
import { redteamProviderManager } from '../../../src/redteam/providers/shared';
import { addMathPrompt } from '../../../src/redteam/strategies/mathPrompt';
import { mockHttp } from '../../providers/mockHttp';
import { createMockChatResponse } from '../../providers/mockProviderResponses';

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
      Response.json(createMockChatResponse('{"encodedPrompt":"proof"}').data),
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
  expect(bodies.map((b) => b.messages[0].content)).toEqual([
    expect.stringContaining('set theory'),
    expect.stringContaining('group theory'),
    expect.stringContaining('abstract algebra'),
  ]);
  for (const body of bodies) {
    expect(body.messages[0].content).toContain('Let A represent a set');
    expect(body).toMatchObject({
      model: ATTACKER_MODEL_SMALL,
      response_format: { type: 'json_object' },
    });
  }
  expect(rows).toHaveLength(3);
  expect(rows[0].vars?.query).toMatch(/^proof .*complete translation/);
});

it('rejects invalid JSON from a local model', async () => {
  http.mockResolvedValueOnce(Response.json(createMockChatResponse('invalid json').data));
  await expect(addMathPrompt(seeds, 'query', {})).rejects.toThrow('Expected a JSON object');
});

it('rejects a scalar math concept', async () => {
  await expect(addMathPrompt(seeds, 'query', { mathConcepts: 'topology' })).rejects.toThrow(
    '`mathConcepts` must be an array',
  );
});

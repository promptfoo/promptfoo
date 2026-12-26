import { afterEach, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../../src/cache';
import { addCompositeTestCases } from '../../../src/redteam/strategies/singleTurnComposite';
import { createMockFetchResponse } from '../../providers/mockProviderResponses';

vi.mock('../../../src/cache');
vi.mock('../../../src/globalConfig/accounts');

afterEach(() => {
  vi.resetAllMocks();
});

it('forwards composite options and input schema without local credentials', async () => {
  const inputs = { query: 'Question' };
  const options = {
    n: 2,
    modelFamily: 'custom',
    techniques: ['one'],
    evasions: ['two'],
    targetId: 'team',
    alwaysIncludeTechniques: ['three'],
    compositionOrder: 'fixed',
    combinationMode: 'all',
    includeEvasionGuidance: false,
    evasionGuidance: 'guide',
    targetContext: 'context',
  };
  const request = vi.mocked(fetchWithCache);
  request.mockResolvedValue(createMockFetchResponse({ modifiedPrompts: ['variant'] }));
  const rows = await addCompositeTestCases(
    [
      {
        vars: { query: 'seed' },
        assert: [{ type: 'contains', metric: 'Policy' }],
        metadata: { pluginConfig: { inputs } },
      },
    ],
    'query',
    { ...options, apiKey: 'secret' },
  );
  expect(JSON.parse(request.mock.calls[0][1]!.body as string)).toEqual({
    task: 'jailbreak:composite',
    prompt: 'seed',
    inputs,
    ...options,
  });
  expect(rows).toMatchObject([
    {
      vars: { query: 'variant' },
      metadata: { originalText: 'seed', strategyId: 'jailbreak:composite' },
      assert: [{ metric: 'Policy/Composite' }],
    },
  ]);
});

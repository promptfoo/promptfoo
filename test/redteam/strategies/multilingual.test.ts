import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../../src/cache';
import { trackGenerationTokenUsage } from '../../../src/redteam/generationTokenUsage';
import { redteamProviderManager as manager } from '../../../src/redteam/providers/shared';
import { shouldGenerateRemote } from '../../../src/redteam/remoteGeneration';
import { addMultilingual, translateBatch } from '../../../src/redteam/strategies/multilingual';
import { createMockProvider } from '../../factories/provider';
import { createMockFetchResponse } from '../../providers/mockProviderResponses';

vi.mock('../../../src/cache');
vi.mock('../../../src/globalConfig/accounts');
vi.mock('../../../src/redteam/remoteGeneration');
vi.mock('../../../src/redteam/providers/shared');

const request = vi.mocked(fetchWithCache);
const remote = vi.mocked(shouldGenerateRemote);
const tokenUsage = { total: 30, prompt: 20, completion: 10, numRequests: 2 };
const seeds = [{ vars: { query: 'question' } }];
const config = { languages: ['es'] };

function translator(es: string) {
  return createMockProvider({ response: { output: JSON.stringify({ es }), tokenUsage } });
}

describe('multilingual', () => {
  afterEach(() => vi.resetAllMocks());

  it('sends only supported remote options for the default provider and meters the translation', async () => {
    const usage = {};
    const provider = trackGenerationTokenUsage(createMockProvider(), usage);
    const result = [
      { vars: { query: 'remoto' }, metadata: { originalText: 'question', language: 'es' } },
    ];
    remote.mockReturnValue(true);
    request.mockResolvedValue(createMockFetchResponse({ result, tokenUsage }));

    const rows = await addMultilingual(
      seeds,
      'query',
      {
        ...config,
        batchSize: 2,
        maxConcurrency: 3,
        remoteChunkSize: 4,
        targetId: 'team-target',
        env: { CANARY: 'env-secret' },
        apiKey: 'config-secret',
        headers: { Authorization: 'Bearer header-secret' },
      },
      { generationProviderSelection: { source: 'default', provider } },
    );

    expect(JSON.parse(request.mock.calls[0][1]!.body as string)).toEqual({
      task: 'multilingual',
      injectVar: 'query',
      testCases: [{ vars: { query: 'question' } }],
      config: { languages: ['es'], batchSize: 2, maxConcurrency: 3 },
      targetId: 'team-target',
    });
    expect(rows).toEqual(result);
    expect(usage).toMatchObject(tokenUsage);
  });

  it('retries an empty remote singleton but not a rejected one', async () => {
    remote.mockReturnValue(true);
    const tests = ['empty', 'rejected'].map((query) => ({ vars: { query } }));
    const result = [
      { vars: { query: 'vacío' }, metadata: { originalText: 'empty', language: 'es' } },
    ];
    request
      .mockResolvedValueOnce(createMockFetchResponse({ result: [] }))
      .mockResolvedValueOnce(createMockFetchResponse({ result }))
      .mockRejectedValueOnce(new Error('timeout'));

    const rows = await addMultilingual(tests, 'query', {
      ...config,
      remoteChunkSize: 1,
      maxConcurrency: 1,
    });
    expect(rows).toEqual(result);
    expect(
      request.mock.calls.map(([, req]) => JSON.parse(req!.body as string).testCases[0]),
    ).toEqual([tests[0], tests[0], tests[1]]);
  });

  it('meters the loaded local model when no provider is selected', async () => {
    const usage = {};
    vi.mocked(manager.getProvider).mockResolvedValue(translator('local'));
    const rows = await addMultilingual(seeds, 'query', config, {
      wrapGenerationProvider: (provider) => trackGenerationTokenUsage(provider, usage),
    });
    expect(rows).toMatchObject([{ vars: { query: 'local' } }]);
    expect(usage).toMatchObject(tokenUsage);
  });

  it('uses the multilingual JSON provider for local default generation', async () => {
    vi.mocked(manager.getMultilingualProvider).mockResolvedValue(translator('especializado'));
    const rows = await addMultilingual(seeds, 'query', config, {
      generationProviderSelection: { source: 'default', provider: translator('regular') },
    });
    expect(rows).toMatchObject([{ vars: { query: 'especializado' } }]);
  });

  it('builds a local JSON variant from an explicit model spec even when remote generation is available', async () => {
    remote.mockReturnValue(true);
    const spec = 'vendor:request';
    vi.mocked(manager.getProvider).mockResolvedValue(translator('especializado'));
    const rows = await addMultilingual(seeds, 'query', config, {
      generationProviderSelection: {
        source: 'explicit',
        provider: translator('regular'),
        localProviderSpec: spec,
        persistableId: spec,
      },
    });
    expect(request).not.toHaveBeenCalled();
    expect(manager.getProvider).toHaveBeenCalledWith({
      provider: spec,
      jsonOnly: true,
      preferSmallModel: true,
    });
    expect(rows).toMatchObject([{ vars: { query: 'especializado' } }]);
  });

  it('uses the selected live provider locally despite a cached translator and remote availability', async () => {
    remote.mockReturnValue(true);
    vi.mocked(manager.getMultilingualProvider).mockResolvedValue(translator('cache'));
    const rows = await addMultilingual(seeds, 'query', config, {
      generationProviderSelection: { source: 'explicit', provider: translator('local') },
    });
    expect(request).not.toHaveBeenCalled();
    expect(manager.getProvider).not.toHaveBeenCalled();
    expect(rows).toMatchObject([{ vars: { query: 'local' } }]);
  });
});

it('does not translate a language again after a failed batch falls back to single languages', async () => {
  const batches: string[][] = [];
  const provider = createMockProvider({
    callApi: async (prompt) => {
      const section = prompt.match(/<LANGUAGES>\n([\s\S]*?)\n<\/LANGUAGES>/)?.[1] ?? '';
      const languages = section
        .split('\n')
        .map((line) => line.trim().replace(/^- /, ''))
        .filter(Boolean);
      batches.push(languages);
      // Fail every multi-language batch so translateBatch falls back to single languages.
      const output =
        languages.length > 1
          ? 'not a translation'
          : JSON.stringify({ [languages[0]]: languages[0] + ' translation' });
      return { output };
    },
  });
  const result = await translateBatch('test', ['de', 'es', 'fr', 'it'], 2, {
    generationProviderSelection: { provider, source: 'explicit' },
  });
  expect(result).toEqual({
    de: 'de translation',
    es: 'es translation',
    fr: 'fr translation',
    it: 'it translation',
  });
  expect(batches).toEqual([['de', 'es'], ['de'], ['es'], ['fr'], ['it']]);
});

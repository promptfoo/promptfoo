import cliProgress from 'cli-progress';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import logger from '../../src/logger';
import { loadApiProvider } from '../../src/providers/index';
import { extractEntities } from '../../src/redteam/extraction/entities';
import { extractSystemPurpose } from '../../src/redteam/extraction/purpose';
import { synthesize } from '../../src/redteam/index';
import { Plugins } from '../../src/redteam/plugins/index';
import { getRemoteHealthUrl, shouldGenerateRemote } from '../../src/redteam/remoteGeneration';
import { validateStrategies } from '../../src/redteam/strategies/index';
import { checkRemoteHealth } from '../../src/util/apiHealth';
import { extractVariablesFromTemplates } from '../../src/util/templates';

function createIncrementFirstProgressBar() {
  return {
    increment: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    update: vi.fn(),
  } as any;
}

vi.mock('cli-progress');
vi.mock('../../src/logger');
vi.mock('../../src/providers');
vi.mock('../../src/redteam/extraction/entities');
vi.mock('../../src/redteam/extraction/purpose');
vi.mock('../../src/util/templates', async () => {
  const originalModule = await vi.importActual('../../src/util/templates');
  return {
    ...originalModule,
    extractVariablesFromTemplates: vi.fn().mockReturnValue(['query']),
  };
});

vi.mock('../../src/redteam/strategies', async () => ({
  ...(await vi.importActual('../../src/redteam/strategies')),

  validateStrategies: vi.fn().mockImplementation(function (strategies) {
    if (strategies.some((s: { id: string }) => s.id === 'invalid-strategy')) {
      throw new Error('Invalid strategies');
    }
  }),
}));

vi.mock(import('../../src/util/apiHealth'), async (importOriginal) => ({
  ...(await importOriginal()),
  checkRemoteHealth: vi.fn(),
}));
vi.mock('../../src/redteam/remoteGeneration');
vi.mock('../../src/redteam/sharpAvailability', async () => ({
  ...(await vi.importActual('../../src/redteam/sharpAvailability')),
  validateSharpDependency: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/redteam/util', async () => ({
  ...(await vi.importActual('../../src/redteam/util')),
  extractGoalFromPrompt: vi.fn().mockResolvedValue('mocked goal'),
}));

describe('synthesize', () => {
  const mockProvider = {
    callApi: vi.fn(),
    generate: vi.fn(),
    id: () => 'test-provider',
  };

  afterAll(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.resetAllMocks();

    // Set up logger mocks
    vi.mocked(logger.info).mockImplementation(function () {
      return logger as any;
    });
    vi.mocked(logger.warn).mockImplementation(function () {
      return logger as any;
    });
    vi.mocked(logger.error).mockImplementation(function () {
      return logger as any;
    });
    vi.mocked(logger.debug).mockImplementation(function () {
      return logger as any;
    });

    // Set up templates mock with consistent default behavior
    vi.mocked(extractVariablesFromTemplates).mockImplementation(function () {
      return ['query'];
    });

    vi.mocked(extractEntities).mockResolvedValue(['entity1', 'entity2']);
    vi.mocked(extractSystemPurpose).mockResolvedValue('Test purpose');
    vi.mocked(loadApiProvider).mockResolvedValue(mockProvider);
    vi.spyOn(process, 'exit').mockImplementation(function (
      code?: string | number | null | undefined,
    ) {
      throw new Error(`Process.exit called with code ${code}`);
    });
    vi.mocked(validateStrategies).mockImplementation(async function () {});
    vi.mocked(cliProgress.SingleBar).mockImplementation(createIncrementFirstProgressBar);
    // Disable remote generation by default to avoid health checks interfering
    // with tests that don't explicitly set this behaviour
    vi.mocked(shouldGenerateRemote).mockReturnValue(false);
    vi.mocked(getRemoteHealthUrl).mockReturnValue('https://api.test/health');
    vi.mocked(checkRemoteHealth).mockResolvedValue({
      status: 'OK',
      message: 'Cloud API is healthy',
    });
  });

  // Input handling tests

  // API provider tests

  // Plugin and strategy tests
  describe('Plugins and strategies', () => {
    const misinformationId = 'harmful:misinformation-disinformation';
    it.each([
      {
        mode: 'single-input',
        inputs: undefined,
        expectedFailures: [
          { pluginId: misinformationId, requested: 50, generated: 20 },
          { pluginId: `(fr) ${misinformationId}`, requested: 50, generated: 20 },
        ],
      },
      {
        mode: 'multi-input',
        inputs: { query: 'User request', context: 'Retrieved text' },
        expectedFailures: [],
      },
    ])(
      'reports only incomplete chunked generation in $mode mode',
      async ({ inputs, expectedFailures }) => {
        const returnedTests = Array.from({ length: 20 }, (_, i) => ({
          vars: { query: `test ${i}` },
        }));
        vi.spyOn(Plugins, 'find').mockReturnValue({
          key: misinformationId,
          action: async () => returnedTests,
        });

        const result = await synthesize({
          inputs,
          numTests: 50,
          plugins: [
            { id: misinformationId, numTests: 50, config: { language: ['en', 'fr'] } },
            { id: 'system-prompt-override', numTests: 50 },
          ],
          prompts: ['{{query}}'],
          provider: mockProvider,
          purpose: 'Test purpose',
          strategies: [],
          targetIds: ['test-provider'],
        });

        expect(result.testCases).toHaveLength(60);
        expect(result.failedPlugins).toEqual(expectedFailures);
      },
    );
  });
});

vi.mock('fs');
vi.mock('../../src/util/yamlLoad');

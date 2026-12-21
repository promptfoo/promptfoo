import fs from 'node:fs';

import * as yaml from 'js-yaml';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkEmailStatusAndMaybeExit,
  promptForEmailUnverified,
} from '../../../src/globalConfig/accounts';
import logger from '../../../src/logger';
import { doGenerateRedteam } from '../../../src/redteam/commands/generate';
import { extractA2AAgentCardInfo } from '../../../src/redteam/extraction/a2aAgentCard';
import { extractMcpToolsInfo } from '../../../src/redteam/extraction/mcpTools';
import { synthesize } from '../../../src/redteam/index';
import {
  checkCloudPermissions,
  getCloudDatabaseId,
  isCloudProvider,
} from '../../../src/util/cloud';
import * as configModule from '../../../src/util/config/load';
import { writePromptfooConfig } from '../../../src/util/config/writer';
import { createMockProvider } from '../../factories/provider';

import type { FailedPluginInfo, RedteamCliGenerateOptions } from '../../../src/redteam/types';
import type { ApiProvider, TestCaseWithPlugin, UnifiedConfig } from '../../../src/types/index';
import type { TokenUsage } from '../../../src/types/shared';

const createSynthesisResult = (
  entities = ['Test entity'],
  pluginId = 'redteam',
): SynthesizeMockResult => ({
  testCases: [
    {
      vars: { input: 'Test input' },
      assert: [{ type: 'equals', value: 'Test output' }],
      metadata: { pluginId },
    },
  ],
  purpose: 'Test purpose',
  entities,
  injectVar: 'input',
  failedPlugins: [],
});

// Type for synthesize mock return value to avoid type inference issues in CI
type SynthesizeMockResult = {
  testCases: TestCaseWithPlugin[];
  purpose: string;
  entities: string[];
  injectVar: string;
  failedPlugins: FailedPluginInfo[];
  generationTokenUsage?: TokenUsage;
};

const { TEST_PROBE_LIMIT } = vi.hoisted(() => ({ TEST_PROBE_LIMIT: 100_000 }));

// Simulate a crypto provider that rejects MD5 without changing process-wide crypto settings.
vi.mock('crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('crypto')>();
  return {
    ...actual,
    createHash: (...args: Parameters<typeof actual.createHash>) => {
      if (args[0].toLowerCase() === 'md5') {
        throw new Error('MD5 is unavailable in FIPS mode');
      }
      return actual.createHash(...args);
    },
  };
});

function resetCommonMocks() {
  fsMocks.readFileSync.mockReset();
  fsMocks.existsSync.mockReset();
  vi.mocked(checkCloudPermissions).mockReset().mockResolvedValue(undefined);
  vi.mocked(extractA2AAgentCardInfo).mockReset().mockResolvedValue('');
  vi.mocked(extractMcpToolsInfo).mockReset().mockResolvedValue('');
  vi.mocked(getCloudDatabaseId).mockReset();
  vi.mocked(isCloudProvider).mockReset().mockReturnValue(false);
  vi.mocked(checkEmailStatusAndMaybeExit).mockReset().mockResolvedValue('ok');
  vi.mocked(promptForEmailUnverified).mockReset().mockResolvedValue({
    emailNeedsValidation: false,
  });
}

const fsMocks = vi.hoisted(() => ({
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  existsSync: vi.fn(),
  mkdirSync: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: {
      ...actual,
      ...fsMocks,
    },
    ...fsMocks,
  };
});
vi.mock('fs/promises', () => {
  const access = vi.fn((filePath: any) => {
    if (fsMocks.existsSync(filePath)) {
      return Promise.resolve();
    }
    return Promise.reject(
      Object.assign(new Error(`ENOENT: no such file or directory, access '${filePath}'`), {
        code: 'ENOENT',
      }),
    );
  });
  return {
    default: {
      readFile: fsMocks.readFileSync,
      writeFile: fsMocks.writeFileSync,
      mkdir: fsMocks.mkdirSync,
      access,
    },
    readFile: fsMocks.readFileSync,
    writeFile: fsMocks.writeFileSync,
    mkdir: fsMocks.mkdirSync,
    access,
  };
});
vi.mock('../../../src/redteam', () => ({
  MAX_MAX_CONCURRENCY: 20,
  synthesize: vi.fn().mockResolvedValue({
    testCases: [],
    purpose: '',
    entities: [],
    injectVar: 'input',
    failedPlugins: [],
  } satisfies SynthesizeMockResult),
}));
vi.mock('../../../src/telemetry');
vi.mock('../../../src/logger', { spy: true });

vi.mock('../../../src/util', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    setupEnv: vi.fn(),
    printBorder: vi.fn(),
  };
});

vi.mock('../../../src/util/promptfooCommand', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    promptfooCommand: vi.fn().mockReturnValue('promptfoo redteam init'),
    detectInstaller: vi.fn().mockReturnValue('unknown'),
    isRunningUnderNpx: vi.fn().mockReturnValue(false),
  };
});
vi.mock('../../../src/util/config/load', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    combineConfigs: vi.fn(),
    resolveConfigs: vi.fn(),
    readConfig: vi.fn(),
  };
});

vi.mock('../../../src/redteam/extraction/mcpTools', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    extractMcpToolsInfo: vi.fn(),
  };
});

vi.mock('../../../src/redteam/extraction/a2aAgentCard', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    extractA2AAgentCardInfo: vi.fn(),
  };
});

vi.mock('../../../src/envars', async () => ({
  ...(await vi.importActual('../../../src/envars')),

  getEnvBool: vi.fn().mockImplementation(function (key) {
    if (key === 'PROMPTFOO_REDTEAM_ENABLE_PURPOSE_DISCOVERY_AGENT') {
      return true;
    }
    return false;
  }),
}));

vi.mock('../../../src/util/cloud', async () => ({
  ...(await vi.importActual('../../../src/util/cloud')),
  getConfigFromCloud: vi.fn(),
  getCloudDatabaseId: vi.fn(),
  getPluginSeverityOverridesFromCloud: vi.fn(),
  isCloudProvider: vi.fn(),
  getDefaultTeam: vi.fn().mockResolvedValue({ id: 'test-team-id', name: 'Test Team' }),
  checkCloudPermissions: vi.fn().mockResolvedValue(undefined),
  resolveTeamId: vi.fn().mockResolvedValue({ id: 'resolved-team-id', name: 'Resolved Team' }),
}));

vi.mock('../../../src/util/generation', async () => ({
  ...(await vi.importActual('../../../src/util/generation')),
  getCustomPolicies: vi.fn().mockResolvedValue(new Map()),
}));

vi.mock('../../../src/util/config/writer', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    writePromptfooConfig: vi.fn(),
  };
});

vi.mock('../../../src/cliState', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('../../../src/cliState');
  actual.default.remote = false;
  return actual;
});

vi.mock('../../../src/globalConfig/cloud', async (importOriginal) => {
  return {
    ...(await importOriginal()),

    CloudConfig: vi.fn().mockImplementation(function () {
      return {
        isEnabled: vi.fn().mockReturnValue(false),
        getApiHost: vi.fn().mockReturnValue('https://api.promptfoo.app'),
      };
    }),

    cloudConfig: {
      isEnabled: vi.fn().mockReturnValue(false),
      getApiHost: vi.fn().mockReturnValue('https://api.promptfoo.app'),
    },
  };
});

vi.mock('../../../src/util/redteamProbeLimit', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    checkRedteamProbeLimit: vi.fn().mockReturnValue({
      withinLimit: true,
      used: 0,
      limit: TEST_PROBE_LIMIT,
      remaining: TEST_PROBE_LIMIT,
    }),
  };
});

vi.mock('../../../src/redteam/commands/discover', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    doTargetPurposeDiscovery: vi.fn(),
  };
});

vi.mock('../../../src/redteam/remoteGeneration', async (importOriginal) => ({
  ...(await importOriginal()),
  shouldGenerateRemote: vi.fn().mockReturnValue(false),
  neverGenerateRemote: vi.fn().mockReturnValue(false),
  getRemoteGenerationUrl: vi.fn().mockReturnValue('http://test-url'),
}));

vi.mock('../../../src/util/config/manage', () => ({
  getConfigDirectoryPath: vi.fn().mockReturnValue('/tmp/test-config'),
  setConfigDirectoryPath: vi.fn(),
  maybeReadConfig: vi.fn(),
  readConfigs: vi.fn(),
  writeMultipleOutputs: vi.fn(),
}));
vi.mock('../../../src/globalConfig/accounts', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    checkEmailStatusAndMaybeExit: vi.fn().mockResolvedValue('ok'),
    getAuthor: vi.fn(),
    getUserEmail: vi.fn(),
    getUserId: vi.fn().mockReturnValue('test-id'),
    promptForEmailUnverified: vi.fn().mockResolvedValue({ emailNeedsValidation: false }),
  };
});
vi.mock('../../../src/providers', async (importOriginal) => {
  return {
    ...(await importOriginal()),

    loadApiProviders: vi.fn().mockResolvedValue([
      {
        id: () => 'test-provider',
        callApi: vi.fn(),
        cleanup: vi.fn(),
      },
    ]),
  };
});

describe('doGenerateRedteam', () => {
  let mockProvider: ApiProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    // Reset mock implementations that persist across tests (clearAllMocks only clears call history)
    resetCommonMocks();
    mockProvider = createMockProvider({
      response: { output: 'test output' },
      cleanup: true,
    });

    vi.mocked(configModule.resolveConfigs).mockResolvedValue({
      basePath: '/mock/path',
      testSuite: {
        providers: [mockProvider],
        prompts: [],
        tests: [],
      },
      config: {
        redteam: {},
      },
    });
  });

  it('should warn but not throw when plugins fail to generate tests (default behavior)', async () => {
    vi.mocked(synthesize).mockResolvedValue({
      testCases: [
        {
          vars: { input: 'Test input' },
          assert: [{ type: 'equals', value: 'Test output' }],
          metadata: { pluginId: 'working-plugin' },
        },
      ],
      purpose: 'Test purpose',
      entities: ['Test entity'],
      injectVar: 'input',
      failedPlugins: [
        { pluginId: 'pii', requested: 5 },
        { pluginId: 'harmful:hate', requested: 3 },
      ],
    });

    const options: RedteamCliGenerateOptions = {
      output: 'test-output.json',
      inRedteamRun: false,
      cache: false,
      defaultConfig: {},
      write: false,
      config: 'test-config.yaml',
      // strict is not set (defaults to false)
    };

    // Should not throw - just warn
    await expect(doGenerateRedteam(options)).resolves.not.toThrow();

    // Verify warning was logged
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('pii'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('harmful:hate'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('--strict'));
  });

  it('writes retained tests by default and reports the same partial count in strict mode', async () => {
    const pluginId = 'harmful:misinformation-disinformation';
    const result = createSynthesisResult([], pluginId);
    result.failedPlugins = [{ pluginId, requested: 50, generated: 1 }];
    vi.mocked(synthesize).mockResolvedValue(result);
    const options = {
      config: 'config.yaml',
      output: 'output.yaml',
      cache: false,
      defaultConfig: {},
    };
    let output: Partial<UnifiedConfig> | undefined;
    vi.mocked(fs.existsSync).mockImplementation(
      (path) => path === options.config || (path === options.output && output !== undefined),
    );
    vi.mocked(fs.readFileSync).mockImplementation((path) =>
      path === options.output ? yaml.dump(output) : '{}',
    );

    await doGenerateRedteam(options);
    output = vi.mocked(writePromptfooConfig).mock.calls[0][0];
    expect(output.tests).toEqual(result.testCases);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`${pluginId} (1/50 tests)`));

    await expect(doGenerateRedteam({ ...options, strict: true })).rejects.toThrow(
      `${pluginId} (1/50 tests)`,
    );
    expect(synthesize).toHaveBeenCalledTimes(2);
    expect(writePromptfooConfig).toHaveBeenCalledTimes(1);
  });
});

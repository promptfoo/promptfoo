import { readFileSync } from 'fs';
import fsPromises from 'fs/promises';
import * as path from 'path';

import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, Mocked, vi } from 'vitest';
import { disableCache, withCacheEnabled, withCacheNamespace } from '../../src/cache';
import cliState from '../../src/cliState';
import {
  doEval as commandDoEval,
  EvalCommandSchema as commandEvalCommandSchema,
  EvalRunError as commandEvalRunError,
  showRedteamProviderLabelMissingWarning as commandShowRedteamProviderLabelMissingWarning,
  evalCommand,
} from '../../src/commands/eval';
import { getEnvBool } from '../../src/envars';
import { evaluate, PromptSuggestionsRejectedError } from '../../src/evaluator';
import {
  type InMemoryEvaluation,
  InMemoryEvaluationStore,
} from '../../src/evaluator/inMemoryStore';
import {
  checkEmailStatusAndMaybeExit,
  EmailValidationError,
  getAuthor,
  promptForEmailUnverified,
} from '../../src/globalConfig/accounts';
import { cloudConfig } from '../../src/globalConfig/cloud';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { generateIdFromPrompt } from '../../src/models/prompt';
import {
  doEval,
  EvalCommandSchema,
  EvalRunError,
  showRedteamProviderLabelMissingWarning,
} from '../../src/node/doEval';
import {
  deleteErrorResults,
  getErrorResultIds,
  recalculatePromptMetrics,
} from '../../src/node/retry';
import { ClaudeCodeSDKProvider } from '../../src/providers/claude-agent-sdk';
import { loadApiProvider } from '../../src/providers/index';
import { createShareableUrl, isSharingEnabled } from '../../src/share';
import { generatePrompts } from '../../src/suggestions';
import { generateTable } from '../../src/table';
import {
  ConfigPermissionError,
  checkCloudPermissions,
  getEvalConfigFromCloud,
} from '../../src/util/cloud';
import * as defaultConfigModule from '../../src/util/config/default';
import { ConfigResolutionError, resolveConfigs } from '../../src/util/config/load';
import { createDefaultPromptMetrics } from '../../src/util/eval/promptMetrics';
import { calculateRepeatStability } from '../../src/util/eval/repeatStability';
import { writeMultipleOutputs } from '../../src/util/index';
import { checkProviderApiKeys } from '../../src/util/provider';
import { TokenUsageTracker } from '../../src/util/tokenUsage';
import { createEvaluateResult } from '../factories/eval';
import { createDeferred, mockProcessEnv } from '../util/utils';

import type EvalResult from '../../src/models/evalResult';
import type {
  ApiProvider,
  EnvOverrides,
  Prompt,
  TestSuite,
  UnifiedConfig,
} from '../../src/types/index';

vi.mock('../../src/cache');
vi.mock('../../src/evaluator');
vi.mock('../../src/globalConfig/accounts');
vi.mock('../../src/globalConfig/cloud', async (importOriginal) => {
  return {
    ...(await importOriginal()),

    cloudConfig: {
      isEnabled: vi.fn().mockReturnValue(false),
      getApiHost: vi.fn().mockReturnValue('https://api.promptfoo.app'),
      getSharing: vi.fn().mockReturnValue(undefined),
    },
  };
});
vi.mock('../../src/migrate');
vi.mock('../../src/node/retry', () => ({
  deleteErrorResults: vi.fn(),
  getErrorResultIds: vi.fn(),
  recalculatePromptMetrics: vi.fn(),
}));
vi.mock('../../src/providers');
vi.mock('../../src/redteam/shared', async (importOriginal) => {
  return {
    ...(await importOriginal()),
  };
});
vi.mock('../../src/share');
vi.mock('../../src/table');
vi.mock('../../src/suggestions');
vi.mock('../../src/telemetry', () => ({ default: { record: vi.fn() } }));
vi.mock('../../src/util/cloud', async () => ({
  ...(await vi.importActual('../../src/util/cloud')),
  getDefaultTeam: vi.fn().mockResolvedValue({ id: 'test-team-id', name: 'Test Team' }),
  checkCloudPermissions: vi.fn().mockResolvedValue(undefined),
  getEvalConfigFromCloud: vi.fn(),
}));
vi.mock('fs');
vi.mock('path', async () => {
  const actualPath = await vi.importActual('path');
  return {
    ...actualPath,
  };
});
const chokidarMocks = vi.hoisted(() => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const watcher = {
    on: vi.fn((event: string, handler: (...args: any[]) => unknown) => {
      handlers.set(event, handler);
      return watcher;
    }),
    close: vi.fn(async () => {}),
  };

  return {
    handlers,
    watcher,
    watch: vi.fn(() => watcher),
  };
});

vi.mock('chokidar', () => ({
  default: {
    watch: chokidarMocks.watch,
  },
}));
vi.mock('../../src/util/config/load', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/util/config/load')>()),
  resolveConfigs: vi.fn(),
}));
vi.mock('../../src/util/index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/util/index')>()),
  writeMultipleOutputs: vi.fn(),
}));
vi.mock('../../src/util/tokenUsage');
vi.mock('../../src/util/provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/util/provider')>()),
  checkProviderApiKeys: vi.fn(() => new Map<string, string[]>()),
}));
vi.mock('../../src/database/index', async (importOriginal) => {
  const dbMock = {
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        onConflictDoNothing: vi.fn(() => ({
          run: vi.fn(),
        })),
        run: vi.fn(),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          run: vi.fn(),
        })),
      })),
    })),
  };

  return {
    ...(await importOriginal()),

    getDb: vi.fn(() => ({
      ...dbMock,
      transaction: vi.fn((fn) => fn(dbMock)),
    })),
  };
});

describe('eval command compatibility exports', () => {
  it('preserves the established command-module runtime exports', () => {
    expect(commandDoEval).toBe(doEval);
    expect(commandEvalCommandSchema).toBe(EvalCommandSchema);
    expect(commandEvalRunError).toBe(EvalRunError);
    expect(commandShowRedteamProviderLabelMissingWarning).toBe(
      showRedteamProviderLabelMissingWarning,
    );
  });
});

describe('evalCommand', () => {
  let program: Command;
  const defaultConfig = {} as UnifiedConfig;
  const defaultConfigPath = 'config.yaml';

  beforeEach(() => {
    program = new Command();
    vi.clearAllMocks();
    cliState.resume = false;
    cliState.retryMode = false;
    cliState._retryErrorResultIds = undefined;
    chokidarMocks.handlers.clear();
    chokidarMocks.watcher.on
      .mockReset()
      .mockImplementation((event: string, handler: (...args: any[]) => unknown) => {
        chokidarMocks.handlers.set(event, handler);
        return chokidarMocks.watcher;
      });
    chokidarMocks.watch.mockReset().mockReturnValue(chokidarMocks.watcher);
    vi.mocked(readFileSync).mockReset();
    vi.mocked(cloudConfig.getSharing).mockReset();
    vi.mocked(cloudConfig.getSharing).mockReturnValue(undefined);
    vi.mocked(getEvalConfigFromCloud).mockReset();
    vi.mocked(generateTable).mockReset();
    vi.mocked(resolveConfigs).mockResolvedValue({
      config: defaultConfig,
      testSuite: {
        prompts: [],
        providers: [],
      },
      basePath: path.resolve('/'),
    });
    vi.mocked(getAuthor).mockReturnValue(null);
    vi.mocked(promptForEmailUnverified).mockResolvedValue({ emailNeedsValidation: false });
    vi.mocked(checkEmailStatusAndMaybeExit).mockResolvedValue('ok');
    vi.mocked(deleteErrorResults).mockResolvedValue(undefined);
    vi.mocked(getErrorResultIds).mockResolvedValue([]);
    vi.mocked(recalculatePromptMetrics).mockResolvedValue(undefined);
  });

  afterEach(() => {
    cliState.resume = false;
    cliState.retryMode = false;
    cliState._retryErrorResultIds = undefined;
  });

  it('should create eval command with correct options', () => {
    const cmd = evalCommand(program, defaultConfig, defaultConfigPath);
    expect(cmd.name()).toBe('eval');
    expect(cmd.description()).toBe('Evaluate prompts');
  });

  it('should have help option available', () => {
    const cmd = evalCommand(program, defaultConfig, defaultConfigPath);
    // The help option is automatically added by commander
    const helpText = cmd.helpInformation();
    expect(helpText).toContain('-h, --help');
    expect(helpText).toContain('display help for command');
  });

  it('should mention cloud UUID support in --config option help text', () => {
    const cmd = evalCommand(program, defaultConfig, defaultConfigPath);
    const helpText = cmd.helpInformation();
    expect(helpText).toContain(
      'Path to configuration file or cloud config UUID. Automatically loads promptfooconfig.yaml',
    );
  });

  it('should include --safe-mode option in help text', () => {
    const cmd = evalCommand(program, defaultConfig, defaultConfigPath);
    const helpText = cmd.helpInformation();
    expect(helpText).toContain('--safe-mode');
    expect(helpText).toContain(
      'Disable dynamic inline JavaScript execution for transforms and assertions',
    );
  });

  it('should apply resolved author when --no-write is used', async () => {
    const cmdObj = { table: false, write: false };
    const config = {} as UnifiedConfig;
    let capturedEvalRecord: Eval | undefined;

    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: {
        prompts: [],
        providers: [],
      },
      basePath: path.resolve('/'),
    });
    vi.mocked(getAuthor).mockReturnValue('ci-author@example.com');
    vi.mocked(evaluate).mockImplementation(async (_testSuite, evalRecord) => {
      capturedEvalRecord = evalRecord as Eval;
      return evalRecord as Eval;
    });

    await doEval(cmdObj, config, defaultConfigPath, {});

    expect(capturedEvalRecord?.author).toBe('ci-author@example.com');
  });

  it('should finalize streamed JSONL output after a successful CLI evaluation', async () => {
    const cmdObj = { table: false, write: false, share: false };
    const config = { outputPath: ['results.jsonl', 'results.json'] } as UnifiedConfig;

    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: {
        prompts: [],
        providers: [
          {
            id: () => 'echo',
            label: 'selected-target',
            callApi: vi.fn(),
          } as ApiProvider,
        ],
      },
      basePath: path.resolve('/'),
    });
    vi.mocked(evaluate).mockImplementation(async (_testSuite, evalRecord) => evalRecord as Eval);

    await doEval(cmdObj, config, defaultConfigPath, {});

    expect(writeMultipleOutputs).toHaveBeenCalledWith(
      ['results.jsonl', 'results.json'],
      expect.any(Eval),
      null,
    );
  });

  it('should finalize streamed JSONL output through recovery when CLI result persistence fails', async () => {
    const cmdObj = { table: false, write: false, share: false };
    const config = { outputPath: ['results.jsonl', 'results.json'] } as UnifiedConfig;

    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: {
        prompts: [],
        providers: [
          {
            id: () => 'echo',
            label: 'selected-target',
            callApi: vi.fn(),
          } as ApiProvider,
        ],
      },
      basePath: path.resolve('/'),
    });
    vi.mocked(evaluate).mockImplementation(async (_testSuite, evalRecord) => {
      evalRecord.resultPersistenceFailed = true;
      return evalRecord as Eval;
    });

    await doEval(cmdObj, config, defaultConfigPath, {});

    expect(writeMultipleOutputs).toHaveBeenCalledWith(
      ['results.jsonl', 'results.json'],
      expect.any(Eval),
      null,
    );
  });

  it('keeps concurrent CLI output scoped and the grader declarative', async () => {
    const previousConfig = cliState.config;
    const previousBasePath = cliState.basePath;
    let release!: () => void;
    const bothEvaluating = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    const outputs: Record<string, unknown> = {};
    vi.mocked(resolveConfigs).mockImplementation(async (_options, config) => {
      cliState.config = config;
      cliState.basePath = '/stale';
      return {
        config,
        testSuite: {
          env: config.env,
          prompts: [{ raw: 'private prompt', label: 'test' }],
          providers: [{ id: () => 'echo', callApi: async () => ({ output: 'Hello' }) }],
        },
        basePath: path.resolve(config.description!),
      };
    });
    vi.mocked(evaluate).mockImplementation(async (suite, evalRecord) => {
      expect(cliState.basePath).toBe(path.resolve(evalRecord.config.description!));
      expect(suite.defaultTest).toMatchObject({ options: { provider: 'file://grader.js' } });
      evalRecord.prompts.push(...suite.prompts.map((prompt) => ({ ...prompt, provider: 'echo' })));
      if (++started === 2) {
        release();
      }
      await bothEvaluating;
      return evalRecord as Eval;
    });
    vi.mocked(writeMultipleOutputs).mockImplementation(async (_paths, record) => {
      const summary = await record.toEvaluateSummary();
      outputs[record.config.description!] = {
        prompts: 'prompts' in summary ? summary.prompts.map((prompt) => prompt.raw) : [],
        stripResponse: getEnvBool('PROMPTFOO_STRIP_RESPONSE_OUTPUT'),
        stripVars: getEnvBool('PROMPTFOO_STRIP_TEST_VARS'),
        stripMetadata: getEnvBool('PROMPTFOO_STRIP_METADATA'),
      };
    });
    try {
      await Promise.all(
        ['private', 'public'].map((name) =>
          doEval(
            { table: false, write: false, share: false, grader: 'file://grader.js' },
            {
              description: name,
              outputPath: `${name}.json`,
              env: {
                OPENAI_API_KEY: name,
                PROMPTFOO_STRIP_PROMPT_TEXT: String(name === 'private'),
                PROMPTFOO_STRIP_RESPONSE_OUTPUT: String(name === 'private'),
                PROMPTFOO_STRIP_TEST_VARS: String(name === 'private'),
                PROMPTFOO_STRIP_METADATA: String(name === 'private'),
              },
            },
            undefined,
            {},
          ),
        ),
      );
      expect(outputs).toEqual({
        private: {
          prompts: ['[prompt stripped]'],
          stripResponse: true,
          stripVars: true,
          stripMetadata: true,
        },
        public: {
          prompts: ['private prompt'],
          stripResponse: false,
          stripVars: false,
          stripMetadata: false,
        },
      });
    } finally {
      release();
      vi.mocked(resolveConfigs).mockReset();
      vi.mocked(loadApiProvider).mockReset();
      vi.mocked(evaluate).mockReset();
      vi.mocked(writeMultipleOutputs).mockReset();
      cliState.config = previousConfig;
      cliState.basePath = previousBasePath;
    }
  });

  it('should merge runtime tags over config tags', async () => {
    const cmdObj = {
      table: false,
      write: false,
      tags: {
        env: 'ci',
        run: '123',
      },
    };
    const config = {
      prompts: [],
      providers: [],
      tags: {
        env: 'local',
        suite: 'smoke',
      },
    } as UnifiedConfig;
    let capturedEvalRecord: Eval | undefined;

    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: {
        prompts: [],
        providers: [],
        tags: config.tags,
      },
      basePath: path.resolve('/'),
    });
    vi.mocked(evaluate).mockImplementation(async (_testSuite, evalRecord) => {
      capturedEvalRecord = evalRecord as Eval;
      return evalRecord as Eval;
    });

    await doEval(cmdObj, config, defaultConfigPath, {});

    expect(capturedEvalRecord?.config.tags).toEqual({
      env: 'ci',
      run: '123',
      suite: 'smoke',
    });
  });

  it('should apply command-line tag defaults before explicit runtime tags', async () => {
    const config = {
      prompts: [],
      providers: [],
      tags: {
        env: 'local',
        suite: 'smoke',
      },
      commandLineOptions: {
        tags: {
          env: 'default',
          source: 'config',
        },
      },
    } as UnifiedConfig;
    let capturedEvalRecord: Eval | undefined;

    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: {
        prompts: [],
        providers: [],
        tags: config.tags,
      },
      basePath: path.resolve('/'),
      commandLineOptions: config.commandLineOptions,
    });
    vi.mocked(evaluate).mockImplementation(async (_testSuite, evalRecord) => {
      capturedEvalRecord = evalRecord as Eval;
      return evalRecord as Eval;
    });

    await doEval(
      {
        table: false,
        write: false,
        tags: {
          env: 'ci',
          run: '123',
        },
      },
      config,
      defaultConfigPath,
      {},
    );

    expect(capturedEvalRecord?.config.tags).toEqual({
      env: 'ci',
      run: '123',
      source: 'config',
      suite: 'smoke',
    });
  });

  it('should parse repeated --tag options from Commander', async () => {
    evalCommand(program, defaultConfig, defaultConfigPath);
    vi.mocked(resolveConfigs).mockResolvedValue({
      config: defaultConfig,
      testSuite: {
        prompts: [],
        providers: [],
        defaultTest: {},
      },
      basePath: path.resolve('/'),
    });
    vi.mocked(evaluate).mockImplementation(async (_testSuite, evalRecord) => evalRecord as Eval);

    await program.parseAsync([
      'node',
      'test',
      'eval',
      '--no-table',
      '--no-write',
      '--tag',
      'skill-version=1.2.3',
      '--tag',
      'run-id=abc123',
    ]);

    expect(vi.mocked(resolveConfigs).mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        tags: {
          'run-id': 'abc123',
          'skill-version': '1.2.3',
        },
      }),
    );
  });

  it.each([
    ['evaluateOptions', { evaluateOptions: { cache: false } }],
    ['commandLineOptions', { commandLineOptions: { cache: false } }],
  ])('should honor %s.cache from a config passed with -c', async (_source, configCache) => {
    evalCommand(program, defaultConfig, defaultConfigPath);
    const config = { ...configCache } as UnifiedConfig;
    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: { prompts: [], providers: [] },
      basePath: path.resolve('/'),
      commandLineOptions: config.commandLineOptions,
    });
    vi.mocked(evaluate).mockImplementation(async (_testSuite, evalRecord) => evalRecord as Eval);

    await program.parseAsync([
      'node',
      'test',
      'eval',
      '-c',
      'other/promptfooconfig.yaml',
      '--no-table',
      '--no-write',
    ]);

    expect(evaluate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ cache: false }),
    );
  });

  it('should keep the cache enabled when neither the CLI nor the config disables it', async () => {
    evalCommand(program, defaultConfig, defaultConfigPath);
    vi.mocked(evaluate).mockImplementation(async (_testSuite, evalRecord) => evalRecord as Eval);

    await program.parseAsync([
      'node',
      'test',
      'eval',
      '-c',
      'other/promptfooconfig.yaml',
      '--no-table',
      '--no-write',
    ]);

    expect(evaluate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ cache: true }),
    );
  });

  it('should let --no-cache override a config that enables the cache', async () => {
    evalCommand(program, defaultConfig, defaultConfigPath);
    const config = { evaluateOptions: { cache: true } } as UnifiedConfig;
    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: { prompts: [], providers: [] },
      basePath: path.resolve('/'),
    });
    vi.mocked(evaluate).mockImplementation(async (_testSuite, evalRecord) => evalRecord as Eval);

    await program.parseAsync([
      'node',
      'test',
      'eval',
      '-c',
      'other/promptfooconfig.yaml',
      '--no-cache',
      '--no-table',
      '--no-write',
    ]);

    expect(evaluate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ cache: false }),
    );
  });

  it('should document the repeatable --tag option in help text', () => {
    const cmd = evalCommand(program, defaultConfig, defaultConfigPath);
    const helpText = cmd.helpInformation();

    expect(helpText).toContain('--tag <key=value>');
    expect(helpText).toContain('Set an eval tag in key=value format.');
  });

  it('should parse repeated --tag values, preserve embedded equals, and keep empty values', () => {
    const cmd = evalCommand(program, defaultConfig, defaultConfigPath);

    cmd.parseOptions([
      '--tag',
      'build=first',
      '--tag',
      'build=second',
      '--tag',
      'token=a=b',
      '--tag',
      'empty=',
    ]);

    expect(cmd.opts().tag).toEqual({
      build: 'second',
      token: 'a=b',
      empty: '',
    });
  });

  it.each(['invalid', '=value', ' =value', ' = ', 'key =value', 'key\t=value'])(
    'should reject malformed --tag value %s',
    (tagValue) => {
      const cmd = evalCommand(program, defaultConfig, defaultConfigPath);
      cmd.exitOverride();

      expect(() => cmd.parseOptions(['--tag', tagValue])).toThrow(
        '--tag must be specified in key=value format.',
      );
    },
  );

  it('should load cloud eval config when config is a single UUID', async () => {
    const cloudConfigUuid = '12345678-1234-4234-8234-123456789abc';
    const cloudConfig = {
      providers: [],
      prompts: [],
      tests: [],
    } as UnifiedConfig;
    const cmdObj = { config: [cloudConfigUuid] };

    vi.mocked(getEvalConfigFromCloud).mockResolvedValue(cloudConfig);
    const mockEvalRecord = new Eval(cloudConfig);
    vi.mocked(evaluate).mockResolvedValue(mockEvalRecord);

    await doEval(cmdObj, defaultConfig, defaultConfigPath, {});

    expect(getEvalConfigFromCloud).toHaveBeenCalledWith(cloudConfigUuid);
    expect(resolveConfigs).toHaveBeenCalledWith(
      expect.objectContaining({ config: undefined }),
      cloudConfig,
    );
  });

  it('should bypass cloud eval config loading for local config paths', async () => {
    const cmdObj = { config: ['./promptfooconfig.yaml'] };
    const mockEvalRecord = new Eval(defaultConfig);
    vi.mocked(evaluate).mockResolvedValue(mockEvalRecord);

    await doEval(cmdObj, defaultConfig, defaultConfigPath, {});

    expect(getEvalConfigFromCloud).not.toHaveBeenCalled();
  });

  it('should fail when multiple config values include a UUID', async () => {
    const cloudConfigUuid = '12345678-1234-4234-8234-123456789abc';
    const cmdObj = { config: [cloudConfigUuid, './promptfooconfig.yaml'] };

    await expect(doEval(cmdObj, defaultConfig, defaultConfigPath, {})).rejects.toThrow(
      'Cloud config UUID mode supports exactly one -c value. Use: promptfoo eval -c <cloud-config-uuid>',
    );
    expect(getEvalConfigFromCloud).not.toHaveBeenCalled();
  });

  it('should fail when --watch is used with cloud config UUID mode', async () => {
    const cloudConfigUuid = '12345678-1234-4234-8234-123456789abc';
    const cmdObj = { config: [cloudConfigUuid], watch: true };

    await expect(doEval(cmdObj, defaultConfig, defaultConfigPath, {})).rejects.toThrow(
      '--watch is not supported when using a cloud config UUID with -c. Use a local config file path for watch mode.',
    );
    expect(getEvalConfigFromCloud).not.toHaveBeenCalled();
  });

  describe('watch paths for tests', () => {
    // doEval derives the base path from the config file location
    // (`path.dirname(configPaths[0])`), not from the resolveConfigs mock.
    const watchBase = path.dirname(defaultConfigPath);

    // Keep default-config discovery independent of other tests' cached reads.
    let loadDefaultConfigSpy: ReturnType<typeof vi.spyOn>;

    afterEach(() => {
      loadDefaultConfigSpy.mockRestore();
    });

    beforeEach(() => {
      loadDefaultConfigSpy = vi
        .spyOn(defaultConfigModule, 'loadDefaultConfig')
        .mockResolvedValue({ defaultConfig: {}, defaultConfigPath: undefined });
      // Sibling tests queue `mockReturnValueOnce` values on this shared mock and
      // restore only its default in `finally`, which leaves the queue intact if the
      // test bails early. A leftover "missing API keys" value fails the run before it
      // reaches the watcher, which file order hides and CI's shuffled order does not.
      vi.mocked(checkProviderApiKeys).mockReset().mockReturnValue(new Map());
    });

    it('removes deleted environment flags on the next watch run', async () => {
      const flags: boolean[] = [];
      const config = {
        prompts: ['hello'],
        providers: ['echo'],
        outputPath: 'results.json',
      } as UnifiedConfig;
      vi.mocked(resolveConfigs)
        .mockReset()
        .mockResolvedValueOnce({
          config,
          basePath: watchBase,
          testSuite: {
            prompts: [],
            providers: [],
            env: { PROMPTFOO_STRIP_PROMPT_TEXT: 'true' } as EnvOverrides,
          },
        })
        .mockResolvedValueOnce({
          config,
          basePath: watchBase,
          testSuite: { prompts: [], providers: [] },
        });
      vi.mocked(evaluate).mockImplementation(async (_suite, record) => record as Eval);
      vi.mocked(writeMultipleOutputs).mockImplementation(async () => {
        flags.push(getEnvBool('PROMPTFOO_STRIP_PROMPT_TEXT'));
      });
      try {
        await doEval(
          { watch: true, write: false, table: false, share: false },
          config,
          defaultConfigPath,
          {},
        );
        await chokidarMocks.handlers.get('change')!(defaultConfigPath);
        expect(flags).toEqual([true, false]);
        expect(resolveConfigs).toHaveBeenCalledTimes(2);
      } finally {
        vi.mocked(resolveConfigs).mockReset();
        vi.mocked(evaluate).mockReset();
        vi.mocked(writeMultipleOutputs).mockReset();
      }
    });

    async function watchedPathsFor(
      resolvedTests: UnifiedConfig['tests'],
      rawConfigTests?: UnifiedConfig['tests'],
    ) {
      const config = { prompts: [], providers: [], tests: resolvedTests } as UnifiedConfig;
      vi.mocked(resolveConfigs).mockResolvedValue({
        config,
        testSuite: { prompts: [], providers: [] } as TestSuite,
        basePath: watchBase,
        testSources:
          rawConfigTests === undefined ? [] : [{ tests: rawConfigTests, basePath: watchBase }],
      });
      vi.mocked(evaluate).mockImplementationOnce(
        async (_testSuite, evalRecord) => evalRecord as Eval,
      );
      await doEval({ watch: true, write: false }, config, defaultConfigPath, {});
      // The shared chokidar mock is declared as `vi.fn(() => watcher)`, so its
      // recorded call args type as an empty tuple. Read the first argument through
      // `unknown` rather than widening the shared mock's signature.
      const lastCall = chokidarMocks.watch.mock.calls.at(-1) as unknown as [string[]] | undefined;
      return lastCall?.[0] ?? [];
    }

    it('recovers a scalar reference that combineConfigs already expanded', async () => {
      const watched = await watchedPathsFor(
        [{ vars: { question: 'expanded from cases.yaml' } }] as UnifiedConfig['tests'],
        'file://cases.yaml' as UnifiedConfig['tests'],
      );
      expect(watched).toContain(path.resolve(watchBase, 'cases.yaml'));
    });

    it('watches array references after config resolution', async () => {
      const watched = await watchedPathsFor(
        [{ vars: { source: 'loaded' } }],
        ['file://cases.yaml', { vars: { data: 'file://vars.csv' } }],
      );
      expect(watched).toContain(path.resolve(watchBase, 'cases.yaml'));
      expect(watched).toContain(path.resolve(watchBase, 'vars.csv'));
    });

    it('watches retained generator sources', async () => {
      const watched = await watchedPathsFor(
        [{ vars: { question: 'generated' } }] as UnifiedConfig['tests'],
        { path: 'file://gen.py:make_tests' } as unknown as UnifiedConfig['tests'],
      );
      expect(watched).toContain(path.resolve(watchBase, 'gen.py'));
      expect(watched).not.toContain(path.resolve(watchBase, 'gen.py:make_tests'));
    });

    it('watches vars files from inline tests', async () => {
      const watched = await watchedPathsFor([
        { vars: { data: 'file://vars.csv' } },
      ] as UnifiedConfig['tests']);
      expect(watched).toContain(path.resolve(watchBase, 'vars.csv'));
    });

    it('watches sources returned by resolveConfigs for a JS config', async () => {
      const config = { prompts: [], providers: [], tests: [] } as UnifiedConfig;
      vi.mocked(resolveConfigs).mockResolvedValue({
        config,
        testSuite: { prompts: [], providers: [] } as TestSuite,
        basePath: watchBase,
        testSources: [{ tests: ['file://cases.yaml'], basePath: watchBase }],
      });
      vi.mocked(evaluate).mockImplementationOnce(
        async (_testSuite, evalRecord) => evalRecord as Eval,
      );

      await doEval(
        { watch: true, write: false, config: ['promptfooconfig.js'] },
        config,
        defaultConfigPath,
        {},
      );

      expect(chokidarMocks.watch).toHaveBeenCalledWith(
        expect.arrayContaining([path.resolve(watchBase, 'cases.yaml')]),
        expect.anything(),
      );
    });

    it('uses each expanded config’s source directory', async () => {
      const config = { prompts: [], providers: [], tests: [] } as UnifiedConfig;
      const sourceDirs = ['first', 'second'].map((name) => path.resolve(watchBase, name));
      vi.mocked(resolveConfigs).mockResolvedValue({
        config,
        testSuite: { prompts: [], providers: [] } as TestSuite,
        basePath: watchBase,
        testSources: sourceDirs.map((basePath) => ({ tests: ['file://cases.yaml'], basePath })),
      });
      vi.mocked(evaluate).mockImplementationOnce(
        async (_testSuite, evalRecord) => evalRecord as Eval,
      );
      await doEval(
        { watch: true, write: false, config: ['configs/*.yaml'] },
        config,
        undefined,
        {},
      );
      expect(chokidarMocks.watch).toHaveBeenCalledWith(
        expect.arrayContaining(sourceDirs.map((dir) => path.join(dir, 'cases.yaml'))),
        expect.anything(),
      );
    });

    it.each(['tests', 'vars'] as const)(
      'watches only CLI test sources when --%s overrides the config',
      async (flag) => {
        const config = {
          prompts: [],
          providers: [],
          tests: 'file://config-cases.yaml',
        } as UnifiedConfig;
        vi.mocked(resolveConfigs).mockResolvedValue({
          config,
          testSuite: { prompts: [], providers: [] },
          basePath: watchBase,
          testSources: [{ tests: ['file://config-cases.yaml'], basePath: watchBase }],
        });
        vi.mocked(evaluate).mockImplementationOnce(async (_suite, record) => record as Eval);
        await doEval(
          { watch: true, write: false, [flag]: 'file://cli-cases.csv' },
          config,
          defaultConfigPath,
          {},
        );
        const watched = (chokidarMocks.watch.mock.calls.at(-1) as unknown as [string[]])[0];
        expect(watched).toContain(path.resolve(process.cwd(), 'cli-cases.csv'));
        expect(watched).not.toContain(path.resolve(watchBase, 'config-cases.yaml'));
      },
    );

    it('tolerates tests being absent', async () => {
      const watched = await watchedPathsFor(undefined);
      expect(watched).toContain(defaultConfigPath);
    });
  });

  describe('watch mode process lifecycle', () => {
    // main() resolves as soon as the eval action handler returns, and its `finally`
    // then runs shutdownGracefully(), which closes the database and HTTP dispatcher
    // and calls process.exit() 100ms later. If doEval returns while the watcher is
    // still running, that tears down everything a re-run needs and kills the process
    // before chokidar can report a single change -- which is what made `--watch` a
    // no-op in the shipped CLI.

    /** Resolves when doEval reaches chokidar.watch(). */
    const watcherCreated = () =>
      new Promise<void>((resolve) => {
        chokidarMocks.watch.mockImplementation(() => {
          resolve();
          return chokidarMocks.watcher;
        });
      });

    /** Every doEval this block starts, so afterEach can guarantee none outlives its test. */
    let started: Promise<unknown>[] = [];

    const startWatch = (evaluateOptions: Record<string, unknown>) => {
      const config = { prompts: [], providers: [], tests: [] } as UnifiedConfig;
      vi.mocked(resolveConfigs).mockResolvedValue({
        config,
        testSuite: { prompts: [], providers: [] } as TestSuite,
        basePath: path.dirname(defaultConfigPath),
      });
      // Own every mock this path reads. Sibling tests queue one-shot values on these
      // shared mocks and restore only the default, so a leftover can fail the run
      // before it reaches the watcher. mockReset() drains the queue; clearAllMocks()
      // in the outer beforeEach does not. Queue one-shot values here in turn, so this
      // block leaks nothing forward either.
      vi.mocked(checkProviderApiKeys).mockReset().mockReturnValue(new Map());
      vi.mocked(evaluate)
        .mockReset()
        .mockImplementationOnce(async (_testSuite, evalRecord) => evalRecord as Eval);
      const run = doEval(
        { watch: true, write: false },
        config,
        defaultConfigPath,
        evaluateOptions as never,
      );
      started.push(run);
      return run;
    };

    /**
     * Wait for the watcher, failing loudly if doEval settles first: a run that bails
     * early never installs the handler, and racing here reports that instead of
     * hanging until the suite timeout.
     */
    const startWatching = async (evaluateOptions: Record<string, unknown>) => {
      const created = watcherCreated();
      const pending = startWatch(evaluateOptions);
      const bailedEarly = pending.then(() => {
        throw new Error('doEval returned before it created a watcher');
      });
      // When the watcher wins the race nothing awaits this branch, so keep its
      // eventual rejection from surfacing as an unhandled rejection.
      bailedEarly.catch(() => {});
      await Promise.race([created, bailedEarly]);
      // Wrapped so callers await the race, not the long-lived doEval promise.
      return { pending };
    };

    const hasSettled = async (promise: Promise<unknown>) => {
      let done = false;
      void promise.then(() => {
        done = true;
      });
      // Drain what is already queued; the watcher is up by the time this is called.
      await new Promise((resolve) => setImmediate(resolve));
      return done;
    };

    /** The listeners watch mode installed, without disturbing anyone else's. */
    const installedSince = (before: Array<(signal: 'SIGINT') => void>) =>
      process.listeners('SIGINT').filter((listener) => !before.includes(listener));

    let previousExitCode: typeof process.exitCode;
    let before: Array<(signal: 'SIGINT') => void>;

    beforeEach(() => {
      previousExitCode = process.exitCode;
      before = process.listeners('SIGINT');
      started = [];
    });

    afterEach(async () => {
      // Signal rather than just unregister. Watch mode only returns on a signal, so
      // removing the listener would strand doEval forever -- and a stranded run keeps
      // executing, landing its mock calls inside whichever test comes next. A failing
      // test never reaches its own signal, so this has to happen here.
      for (const listener of installedSince(before)) {
        listener('SIGINT');
      }
      await Promise.allSettled(started);
      process.exitCode = previousExitCode;
      // Anything still registered after that is not going to settle; drop it so it
      // cannot fire during another test. vitest installs its own handler, so only
      // remove what this block added.
      for (const listener of installedSince(before)) {
        process.removeListener('SIGINT', listener);
      }
    });

    it('does not resolve while the CLI is watching, and resolves on SIGINT', async () => {
      const { pending } = await startWatching({ eventSource: 'cli' });

      expect(await hasSettled(pending)).toBe(false);
      expect(chokidarMocks.watcher.close).not.toHaveBeenCalled();

      // Call watch mode's own handler rather than process.emit('SIGINT'), which
      // would also run vitest's.
      const [onSignal] = installedSince(before);
      expect(onSignal).toBeDefined();
      onSignal('SIGINT');
      await pending;

      expect(chokidarMocks.watcher.close).toHaveBeenCalledTimes(1);
    });

    it('removes its signal handlers so a second Ctrl-C terminates', async () => {
      const { pending } = await startWatching({ eventSource: 'cli' });
      expect(installedSince(before)).toHaveLength(1);

      const [onSignal] = installedSince(before);
      onSignal('SIGINT');
      await pending;

      expect(installedSince(before)).toHaveLength(0);
    });

    it('drains the active rerun on SIGINT and keeps SIGTERM bounded until it settles', async () => {
      const beforeSigterm = process.listenerCount('SIGTERM');
      const { pending } = await startWatching({ eventSource: 'cli' });
      const { resolve: releaseRun, promise: gate } = createDeferred<void>();
      let rerunResult: Eval | undefined;
      vi.mocked(evaluate).mockImplementationOnce(async (_suite, record) => {
        await gate;
        rerunResult = record as Eval;
        return rerunResult;
      });
      const onChange = chokidarMocks.handlers.get('change')!;
      const active = onChange(defaultConfigPath);
      await vi.waitFor(() => expect(evaluate).toHaveBeenCalledTimes(2));
      const queued = onChange(defaultConfigPath);
      const [onSignal] = installedSince(before);
      onSignal('SIGINT');
      try {
        expect(process.listenerCount('SIGTERM')).toBeGreaterThan(beforeSigterm);
        expect(await hasSettled(pending)).toBe(false);
      } finally {
        releaseRun();
        await Promise.all([active, queued, pending]);
      }
      expect(evaluate).toHaveBeenCalledTimes(2);
      expect(await pending).toBe(rerunResult);
    });

    it('reports an unrecovered rerun failure and clears it after a successful edit', async () => {
      const { pending } = await startWatching({ eventSource: 'cli' });
      try {
        const onChange = chokidarMocks.handlers.get('change')!;
        vi.mocked(evaluate).mockRejectedValueOnce(new Error('watch evaluation failed'));
        await onChange(defaultConfigPath);
        expect(process.exitCode).toBe(1);
        vi.mocked(evaluate).mockImplementationOnce(async (_suite, record) => record as Eval);
        await onChange(defaultConfigPath);
        expect(process.exitCode).toBe(0);
      } finally {
        const [onSignal] = installedSince(before);
        onSignal('SIGINT');
        await pending;
      }
    });

    it('still resolves immediately for library callers, which own their own lifetime', async () => {
      // isCliEventSource() gates process-lifecycle behavior; a library embedder
      // decides when to stop watching, so doEval must not block on a signal.
      await expect(startWatch({})).resolves.toBeDefined();
      expect(chokidarMocks.watch).toHaveBeenCalled();
      expect(chokidarMocks.watcher.close).not.toHaveBeenCalled();
      expect(installedSince(before)).toHaveLength(0);
    });
  });

  it('should keep watching after config resolution fails on a file change', async () => {
    const config = {
      prompts: [],
      providers: [],
    } as UnifiedConfig;
    const testSuite = {
      prompts: [],
      providers: [],
    } as TestSuite;

    vi.mocked(resolveConfigs)
      .mockResolvedValueOnce({
        config,
        testSuite,
        basePath: path.resolve('/'),
      })
      .mockRejectedValueOnce(new ConfigResolutionError('You must provide at least 1 prompt'));
    vi.mocked(evaluate).mockImplementationOnce(
      async (_testSuite, evalRecord) => evalRecord as Eval,
    );
    const loggerErrorSpy = vi.spyOn(logger, 'error').mockImplementation(() => logger);

    try {
      await doEval({ watch: true, write: false }, config, defaultConfigPath, {});

      const onChange = chokidarMocks.handlers.get('change');
      expect(onChange).toBeDefined();

      await expect(onChange?.(defaultConfigPath)).resolves.toBeUndefined();

      expect(loggerErrorSpy).toHaveBeenCalledWith('You must provide at least 1 prompt');
      expect(resolveConfigs).toHaveBeenCalledTimes(2);
    } finally {
      loggerErrorSpy.mockRestore();
    }
  });

  it('should keep watching after email validation fails on a file change', async () => {
    const config = {
      prompts: [],
      providers: [],
      redteam: { plugins: ['harmful'] as any },
    } as UnifiedConfig;
    const testSuite = {
      prompts: [],
      providers: [],
      tests: [{ vars: { prompt: 'test' } }],
    } as TestSuite;

    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite,
      basePath: path.resolve('/'),
    });
    vi.mocked(evaluate).mockImplementationOnce(
      async (_testSuite, evalRecord) => evalRecord as Eval,
    );
    await doEval({ watch: true, write: false }, config, defaultConfigPath, {});

    const onChange = chokidarMocks.handlers.get('change');
    expect(onChange).toBeDefined();

    vi.mocked(checkEmailStatusAndMaybeExit).mockRejectedValueOnce(
      new EmailValidationError('email_verification_required', 'Please verify your email'),
    );

    await expect(onChange?.(defaultConfigPath)).resolves.toBeUndefined();
    expect(resolveConfigs).toHaveBeenCalledTimes(2);
  });

  it('should keep watching after reusable eval failures on a file change', async () => {
    const config = {
      prompts: [],
      providers: [],
    } as UnifiedConfig;
    const testSuite = {
      prompts: [],
      providers: [],
    } as TestSuite;
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    const loggerErrorSpy = vi.spyOn(logger, 'error').mockImplementation(() => logger);

    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite,
      basePath: path.resolve('/'),
    });
    vi.mocked(evaluate).mockImplementationOnce(
      async (_testSuite, evalRecord) => evalRecord as Eval,
    );
    vi.mocked(checkProviderApiKeys)
      .mockReturnValueOnce(new Map())
      .mockReturnValueOnce(new Map([['OPENAI_API_KEY', ['openai:gpt-4']]]));

    try {
      await doEval({ watch: true, write: false }, config, defaultConfigPath, {});

      const onChange = chokidarMocks.handlers.get('change');
      expect(onChange).toBeDefined();

      await expect(onChange?.(defaultConfigPath)).resolves.toBeUndefined();
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        'Missing required API keys: OPENAI_API_KEY (openai:gpt-4)',
      );
      expect(process.exitCode).toBeUndefined();
    } finally {
      vi.mocked(checkProviderApiKeys).mockReturnValue(new Map());
      loggerErrorSpy.mockRestore();
      process.exitCode = previousExitCode;
    }
  });

  it('should keep watching after suggested prompts are rejected on a file change', async () => {
    const config = {
      prompts: [],
      providers: [],
    } as UnifiedConfig;
    const testSuite = {
      prompts: [],
      providers: [],
    } as TestSuite;
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    const loggerErrorSpy = vi.spyOn(logger, 'error').mockImplementation(() => logger);

    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite,
      basePath: path.resolve('/'),
    });
    vi.mocked(evaluate)
      .mockImplementationOnce(async (_testSuite, evalRecord) => evalRecord as Eval)
      .mockRejectedValueOnce(new PromptSuggestionsRejectedError());

    try {
      await doEval({ watch: true, write: false }, config, defaultConfigPath, {
        eventSource: 'library',
      });

      const onChange = chokidarMocks.handlers.get('change');
      expect(onChange).toBeDefined();

      await expect(onChange?.(defaultConfigPath)).resolves.toBeUndefined();
      expect(loggerErrorSpy).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBeUndefined();
    } finally {
      loggerErrorSpy.mockRestore();
      process.exitCode = previousExitCode;
    }
  });

  describe('watch run isolation', () => {
    const watchConfig = (provider: ApiProvider) => ({
      config: {},
      testSuite: { prompts: [], providers: [provider] },
      basePath: path.resolve('/'),
    });

    beforeEach(() => {
      vi.mocked(resolveConfigs).mockReset();
      vi.mocked(evaluate).mockReset();
      vi.mocked(checkProviderApiKeys).mockReset().mockReturnValue(new Map());
    });

    afterEach(() => {
      vi.mocked(resolveConfigs).mockReset();
      vi.mocked(evaluate).mockReset();
    });

    it('cleans up each failed run and recovers after evaluation and config errors', async () => {
      const providers = Array.from({ length: 3 }, (_, index) => ({
        id: () => `provider-${index}`,
        callApi: vi.fn(async () => ({ output: 'ok' })),
        cleanup: vi.fn().mockResolvedValue(undefined),
      }));
      for (const provider of providers.slice(0, 2)) {
        vi.mocked(resolveConfigs).mockResolvedValueOnce(watchConfig(provider));
      }
      vi.mocked(evaluate)
        .mockImplementationOnce(async (_suite, record) => record as Eval)
        .mockRejectedValueOnce(new Error('fixture-credential'))
        .mockImplementationOnce(async (_suite, record) => record as Eval);
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => logger);
      try {
        await doEval({ watch: true, write: false }, {}, defaultConfigPath, {});
        const onChange = chokidarMocks.handlers.get('change')!;
        await expect(onChange(defaultConfigPath)).resolves.toBeUndefined();
        expect(errorSpy).toHaveBeenCalledWith('Evaluation failed. Watching for the next change.');
        expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('fixture-credential');
        expect(providers[1].cleanup).toHaveBeenCalledTimes(1);

        // A failure before resolving providers must not reuse the previous run's suite.
        vi.mocked(resolveConfigs).mockReset().mockRejectedValueOnce(new Error('invalid config'));
        await expect(onChange(defaultConfigPath)).resolves.toBeUndefined();
        expect(providers[1].cleanup).toHaveBeenCalledTimes(1);

        vi.mocked(resolveConfigs).mockResolvedValueOnce(watchConfig(providers[2]));
        await expect(onChange(defaultConfigPath)).resolves.toBeUndefined();
        expect(evaluate).toHaveBeenCalledTimes(3);
        for (const provider of providers) {
          expect(provider.cleanup).toHaveBeenCalledTimes(1);
        }
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('waits for initial provider cleanup before processing file changes', async () => {
      const { resolve: releaseCleanup, promise: cleanupGate } = createDeferred<void>();
      const provider = {
        id: () => 'initial-provider',
        callApi: vi.fn(async () => ({ output: 'ok' })),
        cleanup: vi.fn(() => cleanupGate),
      };
      vi.mocked(resolveConfigs)
        .mockResolvedValueOnce(watchConfig(provider))
        .mockResolvedValueOnce({
          config: {},
          testSuite: { prompts: [], providers: [] },
          basePath: path.resolve('/'),
        });
      vi.mocked(evaluate).mockImplementation(async (_suite, record) => record as Eval);
      const initial = doEval({ watch: true, write: false }, {}, defaultConfigPath, {});
      await vi.waitFor(() => expect(provider.cleanup).toHaveBeenCalledTimes(1));
      const rerun = chokidarMocks.handlers.get('change')!(defaultConfigPath);
      try {
        await new Promise((resolve) => setImmediate(resolve));
        expect(resolveConfigs).toHaveBeenCalledTimes(1);
      } finally {
        releaseCleanup();
        await Promise.all([initial, rerun]);
      }
      expect(evaluate).toHaveBeenCalledTimes(2);
    });

    it.each([false, true])(
      'coalesces changes until the active run and cleanup finish (failure: %s)',
      async (failRun) => {
        const { resolve: releaseRun, promise: runGate } = createDeferred<void>();
        const { resolve: releaseCleanup, promise: cleanupGate } = createDeferred<void>();
        const cleanup = vi.fn();
        const providers = Array.from({ length: 3 }, (_, index) => ({
          id: () => `provider-${index}`,
          callApi: vi.fn(async () => ({ output: 'ok' })),
          cleanup: index === 1 ? vi.fn(() => cleanupGate) : cleanup,
        }));
        for (const provider of providers) {
          vi.mocked(resolveConfigs).mockResolvedValueOnce(watchConfig(provider));
        }
        vi.mocked(evaluate)
          .mockImplementationOnce(async (_suite, record) => record as Eval)
          .mockImplementationOnce(async (_suite, record) => {
            await runGate;
            if (failRun) {
              throw new Error('queued watch failure');
            }
            return record as Eval;
          })
          .mockImplementationOnce(async (_suite, record) => record as Eval);

        await doEval({ watch: true, write: false }, {}, defaultConfigPath, {});
        const onChange = chokidarMocks.handlers.get('change')!;
        const first = onChange(defaultConfigPath);
        await vi.waitFor(() => expect(evaluate).toHaveBeenCalledTimes(2));
        const second = onChange(defaultConfigPath);
        const third = onChange(defaultConfigPath);
        try {
          await new Promise((resolve) => setImmediate(resolve));
          expect(resolveConfigs).toHaveBeenCalledTimes(2);
          releaseRun();
          await vi.waitFor(() => expect(providers[1].cleanup).toHaveBeenCalledTimes(1));
          expect(resolveConfigs).toHaveBeenCalledTimes(2);
        } finally {
          releaseRun();
          releaseCleanup();
          await Promise.all([first, second, third]);
        }
        expect(evaluate).toHaveBeenCalledTimes(3);
        expect(resolveConfigs).toHaveBeenCalledTimes(3);
        expect(providers[1].cleanup).toHaveBeenCalledTimes(1);
      },
    );

    it('reloads removed options after a failed run and preserves caller cancellation', async () => {
      const controller = new AbortController();
      const initialOptions: Parameters<typeof doEval>[3] = {
        repeat: 2,
        maxConcurrency: 2,
        eventSource: 'library',
        generationEventId: 'caller-generation',
        abortSignal: controller.signal,
      };
      vi.mocked(resolveConfigs)
        .mockResolvedValueOnce({
          config: {},
          testSuite: { prompts: [], providers: [] },
          basePath: path.resolve('/'),
        })
        .mockResolvedValueOnce({
          config: {
            evaluateOptions: {
              repeat: 3,
              maxConcurrency: 4,
              delay: 5,
              eventSource: 'cli',
              generationEventId: 'config-generation',
            } as Parameters<typeof doEval>[3],
          },
          testSuite: { prompts: [], providers: [] },
          basePath: path.resolve('/'),
        })
        .mockResolvedValueOnce({
          config: {},
          testSuite: { prompts: [], providers: [] },
          basePath: path.resolve('/'),
        });
      vi.mocked(evaluate)
        .mockImplementationOnce(async (_suite, record) => record as Eval)
        .mockRejectedValueOnce(new Error('hook failed'))
        .mockImplementationOnce(async (_suite, record) => record as Eval);

      await doEval({ watch: true, write: false }, {}, defaultConfigPath, initialOptions);
      await chokidarMocks.handlers.get('change')!(defaultConfigPath);
      await chokidarMocks.handlers.get('change')!(defaultConfigPath);

      expect(evaluate).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ repeat: 3, maxConcurrency: 1, delay: 5 }),
      );
      expect(evaluate).toHaveBeenNthCalledWith(
        3,
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ repeat: 2, maxConcurrency: 2, delay: undefined }),
      );
      for (const [, , options] of vi.mocked(evaluate).mock.calls) {
        expect(options).toMatchObject({
          eventSource: 'library',
          generationEventId: 'caller-generation',
        });
        expect(options?.abortSignal?.aborted).toBe(false);
      }
      expect(initialOptions.abortSignal).toBe(controller.signal);
      expect(initialOptions.repeat).toBe(2);
      controller.abort();
      for (const [, , options] of vi.mocked(evaluate).mock.calls) {
        expect(options?.abortSignal?.aborted).toBe(true);
      }
    });
  });

  it('should fail with explicit cloud UUID error when cloud fetch fails', async () => {
    const cloudConfigUuid = '12345678-1234-4234-8234-123456789abc';
    const cmdObj = { config: [cloudConfigUuid] };

    vi.mocked(getEvalConfigFromCloud).mockRejectedValueOnce(
      new Error('Cloud config is not enabled'),
    );

    await expect(doEval(cmdObj, defaultConfig, defaultConfigPath, {})).rejects.toThrow(
      `Failed to load cloud eval config "${cloudConfigUuid}". Cloud config is not enabled. Cloud UUID inputs do not fall back to local file paths. Check authentication and that the UUID exists.`,
    );
  });

  it('should handle --no-cache option', async () => {
    const cmdObj = { cache: false };
    await doEval(cmdObj, defaultConfig, defaultConfigPath, {});
    expect(disableCache).toHaveBeenCalledTimes(1);
  });

  it('should handle --write option', async () => {
    const cmdObj = { write: true };
    const mockEvalRecord = new Eval(defaultConfig);
    vi.mocked(evaluate).mockResolvedValue(mockEvalRecord);

    await doEval(cmdObj, defaultConfig, defaultConfigPath, {});
    expect(runDbMigrations).toHaveBeenCalledTimes(1);
  });

  it('should expand directory config arguments before resolving config', async () => {
    const cmdObj = { config: ['/suite'], write: false };
    const statSpy = vi.spyOn(fsPromises, 'stat').mockResolvedValue({
      isDirectory: () => true,
    } as any);
    const loadDefaultConfigSpy = vi
      .spyOn(defaultConfigModule, 'loadDefaultConfig')
      .mockResolvedValueOnce({
        defaultConfig: { prompts: ['from-dir'] },
        defaultConfigPath: '/suite/promptfooconfig.yaml',
      } as any);

    await doEval(cmdObj, defaultConfig, undefined, {});

    expect(cmdObj.config).toEqual(['/suite/promptfooconfig.yaml']);
    expect(resolveConfigs).toHaveBeenCalledWith(
      expect.objectContaining({ config: ['/suite/promptfooconfig.yaml'] }),
      expect.objectContaining({ prompts: ['from-dir'] }),
    );

    statSpy.mockRestore();
    loadDefaultConfigSpy.mockRestore();
  });

  it('should preserve --config ordering when expanding a directory entry', async () => {
    // combineConfigs applies configs in array order (later entries override earlier
    // ones), so a directory must be resolved in place rather than moved to the end.
    const cmdObj = { config: ['/base.yaml', '/suite', '/override.yaml'], write: false };
    const statSpy = vi.spyOn(fsPromises, 'stat').mockImplementation(
      async (target) =>
        ({
          isDirectory: () => target === '/suite',
        }) as any,
    );
    const loadDefaultConfigSpy = vi
      .spyOn(defaultConfigModule, 'loadDefaultConfig')
      .mockResolvedValueOnce({
        defaultConfig: { prompts: ['from-dir'] },
        defaultConfigPath: '/suite/promptfooconfig.yaml',
      } as any);

    await doEval(cmdObj, defaultConfig, undefined, {});

    // The resolved directory config stays in its original position, so /override.yaml
    // still wins over it (regression: it used to be appended after /override.yaml).
    expect(cmdObj.config).toEqual(['/base.yaml', '/suite/promptfooconfig.yaml', '/override.yaml']);
    expect(resolveConfigs).toHaveBeenCalledWith(
      expect.objectContaining({
        config: ['/base.yaml', '/suite/promptfooconfig.yaml', '/override.yaml'],
      }),
      expect.objectContaining({ prompts: ['from-dir'] }),
    );

    statSpy.mockRestore();
    loadDefaultConfigSpy.mockRestore();
  });

  it('should normalize a non-array config to an array before resolving a directory entry', async () => {
    // Defensive: a non-Commander caller could pass config as a bare string. The directory
    // resolution mutates the array in place, so a string must be normalized first (otherwise
    // the in-place assignment throws in strict mode / corrupts the value).
    const cmdObj = { config: '/suite' as unknown as string[], write: false };
    const statSpy = vi.spyOn(fsPromises, 'stat').mockResolvedValue({
      isDirectory: () => true,
    } as any);
    const loadDefaultConfigSpy = vi
      .spyOn(defaultConfigModule, 'loadDefaultConfig')
      .mockResolvedValueOnce({
        defaultConfig: { prompts: ['from-dir'] },
        defaultConfigPath: '/suite/promptfooconfig.yaml',
      } as any);

    await doEval(cmdObj, defaultConfig, undefined, {});

    expect(cmdObj.config).toEqual(['/suite/promptfooconfig.yaml']);

    statSpy.mockRestore();
    loadDefaultConfigSpy.mockRestore();
  });

  it('should drop a config-less directory and continue with the remaining config files', async () => {
    const cmdObj = { config: ['/empty-suite', '/base.yaml'], write: false };
    const loggerWarnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    const statSpy = vi.spyOn(fsPromises, 'stat').mockImplementation(
      async (target) =>
        ({
          isDirectory: () => target === '/empty-suite',
        }) as any,
    );
    const loadDefaultConfigSpy = vi
      .spyOn(defaultConfigModule, 'loadDefaultConfig')
      .mockResolvedValueOnce({
        defaultConfig: {},
        defaultConfigPath: undefined,
      } as any);

    await doEval(cmdObj, defaultConfig, undefined, {});

    expect(loggerWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('No configuration file found in directory: /empty-suite.'),
    );
    // The config-less directory is dropped: leaving it in the list would surface
    // later as a confusing "Unsupported configuration file format" readConfig error.
    expect(cmdObj.config).toEqual(['/base.yaml']);
    expect(resolveConfigs).toHaveBeenCalledWith(
      expect.objectContaining({ config: ['/base.yaml'] }),
      expect.anything(),
    );

    loggerWarnSpy.mockClear();
    statSpy.mockRestore();
    loadDefaultConfigSpy.mockRestore();
  });

  it('should merge only the resolving directory config when another directory is config-less', async () => {
    const cmdObj = { config: ['/resolves', '/empty-suite', '/base.yaml'], write: false };
    const statSpy = vi.spyOn(fsPromises, 'stat').mockImplementation(
      async (target) =>
        ({
          isDirectory: () => target === '/resolves' || target === '/empty-suite',
        }) as any,
    );
    const loadDefaultConfigSpy = vi
      .spyOn(defaultConfigModule, 'loadDefaultConfig')
      .mockImplementation(async (dir?: string) =>
        dir === '/resolves'
          ? ({
              defaultConfig: { prompts: ['from-resolving-dir'] },
              defaultConfigPath: '/resolves/promptfooconfig.yaml',
            } as any)
          : ({
              defaultConfig: { prompts: ['should-not-merge'] },
              defaultConfigPath: undefined,
            } as any),
      );

    await doEval(cmdObj, defaultConfig, undefined, {});

    expect(cmdObj.config).toEqual(['/resolves/promptfooconfig.yaml', '/base.yaml']);
    // Only the resolving directory's config is merged; the config-less directory
    // contributes nothing even though loadDefaultConfig returned a payload for it.
    const mergedDefaults = vi.mocked(resolveConfigs).mock.calls[0][1] as { prompts?: string[] };
    expect(mergedDefaults.prompts).toEqual(['from-resolving-dir']);

    statSpy.mockRestore();
    loadDefaultConfigSpy.mockRestore();
  });

  it('should fail early when no config files remain after dropping config-less directories', async () => {
    const cmdObj = { config: ['/empty-suite'], write: false };
    const loggerWarnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    const statSpy = vi.spyOn(fsPromises, 'stat').mockResolvedValue({
      isDirectory: () => true,
    } as any);
    const loadDefaultConfigSpy = vi
      .spyOn(defaultConfigModule, 'loadDefaultConfig')
      .mockResolvedValueOnce({
        defaultConfig: {},
        defaultConfigPath: undefined,
      } as any);

    await expect(doEval(cmdObj, defaultConfig, undefined, {})).rejects.toEqual(
      expect.objectContaining({
        name: 'EvalRunError',
        exitCode: 1,
        message: expect.stringContaining('No configuration file found in /empty-suite.'),
      }),
    );

    expect(loggerWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('No configuration file found in directory: /empty-suite.'),
    );
    expect(resolveConfigs).not.toHaveBeenCalled();
    expect(evaluate).not.toHaveBeenCalled();

    loggerWarnSpy.mockClear();
    statSpy.mockRestore();
    loadDefaultConfigSpy.mockRestore();
  });

  it('should list every config-less directory when all of them are dropped', async () => {
    const cmdObj = { config: ['/empty-a', '/empty-b'], write: false };
    const loggerWarnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    const statSpy = vi.spyOn(fsPromises, 'stat').mockResolvedValue({
      isDirectory: () => true,
    } as any);
    const loadDefaultConfigSpy = vi
      .spyOn(defaultConfigModule, 'loadDefaultConfig')
      .mockResolvedValue({
        defaultConfig: {},
        defaultConfigPath: undefined,
      } as any);

    await expect(doEval(cmdObj, defaultConfig, undefined, {})).rejects.toEqual(
      expect.objectContaining({
        name: 'EvalRunError',
        message: expect.stringContaining('No configuration file found in /empty-a, /empty-b.'),
      }),
    );

    expect(resolveConfigs).not.toHaveBeenCalled();
    expect(evaluate).not.toHaveBeenCalled();

    loggerWarnSpy.mockClear();
    statSpy.mockRestore();
    loadDefaultConfigSpy.mockRestore();
  });

  it('should throw without mutating process.exitCode for reusable callers', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;

    try {
      await expect(
        doEval(
          { resume: true, retryErrors: true } as Parameters<typeof doEval>[0],
          defaultConfig,
          defaultConfigPath,
          {},
        ),
      ).rejects.toEqual(
        expect.objectContaining<EvalRunError>({
          name: 'EvalRunError',
          exitCode: 1,
          message: 'Cannot use --resume and --retry-errors together. Please use one or the other.',
        }),
      );
      expect(process.exitCode).toBeUndefined();
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('should preserve CLI exit-code behavior for recoverable eval failures', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    const loggerErrorSpy = vi.spyOn(logger, 'error').mockImplementation(() => logger);

    try {
      const result = await doEval(
        { resume: true, retryErrors: true } as Parameters<typeof doEval>[0],
        defaultConfig,
        defaultConfigPath,
        { eventSource: 'cli' },
      );

      expect(result.persisted).toBe(false);
      expect(process.exitCode).toBe(1);
      // The user-facing message must still reach the CLI; verifying it here so a
      // future refactor of `failEvalRun` can't silently drop the chalk-red log.
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Cannot use --resume and --retry-errors together. Please use one or the other.',
        ),
      );
    } finally {
      loggerErrorSpy.mockRestore();
      process.exitCode = previousExitCode;
    }
  });

  const resumeRetryValidationCases: Array<{
    name: string;
    cmdObj: Parameters<typeof doEval>[0];
    message: string;
    messageFragment: string;
  }> = [
    {
      name: 'resume + --no-write',
      cmdObj: { resume: 'latest', write: false } as Parameters<typeof doEval>[0],
      message:
        'Cannot use --resume with --no-write. Resume functionality requires database persistence.',
      messageFragment: 'Cannot use --resume with --no-write',
    },
    {
      name: 'retry-errors + --no-write',
      cmdObj: { retryErrors: true, write: false },
      message:
        'Cannot use --retry-errors with --no-write. Retry functionality requires database persistence.',
      messageFragment: 'Cannot use --retry-errors with --no-write',
    },
    {
      name: 'resume + --tag',
      cmdObj: { resume: 'latest', tags: { env: 'ci' } } as Parameters<typeof doEval>[0],
      message: 'Cannot use --tag with --resume. Resumed evaluations keep their original tags.',
      messageFragment: 'Cannot use --tag with --resume',
    },
    {
      name: 'retry-errors + --tag',
      cmdObj: { retryErrors: true, tags: { env: 'ci' } },
      message:
        'Cannot use --tag with --retry-errors. Retried evaluations keep their original tags.',
      messageFragment: 'Cannot use --tag with --retry-errors',
    },
  ];

  it.each(resumeRetryValidationCases)(
    'throws EvalRunError for library callers: $name',
    async ({ cmdObj, message }) => {
      const previousExitCode = process.exitCode;
      process.exitCode = undefined;

      try {
        await expect(doEval(cmdObj, defaultConfig, defaultConfigPath, {})).rejects.toEqual(
          expect.objectContaining<EvalRunError>({ name: 'EvalRunError', exitCode: 1, message }),
        );
        expect(process.exitCode).toBeUndefined();
      } finally {
        process.exitCode = previousExitCode;
      }
    },
  );

  it.each(resumeRetryValidationCases)(
    'logs to CLI and sets exitCode for: $name',
    async ({ cmdObj, messageFragment }) => {
      const previousExitCode = process.exitCode;
      process.exitCode = undefined;
      const loggerErrorSpy = vi.spyOn(logger, 'error').mockImplementation(() => logger);

      try {
        const result = await doEval(cmdObj, defaultConfig, defaultConfigPath, {
          eventSource: 'cli',
        });

        expect(result.persisted).toBe(false);
        expect(process.exitCode).toBe(1);
        expect(loggerErrorSpy).toHaveBeenCalledWith(expect.stringContaining(messageFragment));
      } finally {
        loggerErrorSpy.mockRestore();
        process.exitCode = previousExitCode;
      }
    },
  );

  it('throws EvalRunError with all missing keys joined for library callers', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.mocked(checkProviderApiKeys).mockReturnValueOnce(
      new Map([
        ['OPENAI_API_KEY', ['openai:gpt-4']],
        ['ANTHROPIC_API_KEY', ['anthropic:claude']],
      ]),
    );

    try {
      await expect(doEval({}, defaultConfig, defaultConfigPath, {})).rejects.toEqual(
        expect.objectContaining<EvalRunError>({
          name: 'EvalRunError',
          exitCode: 1,
          message: expect.stringContaining(
            'Missing required API keys: OPENAI_API_KEY (openai:gpt-4); ANTHROPIC_API_KEY (anthropic:claude)',
          ),
        }),
      );
      expect(process.exitCode).toBeUndefined();
    } finally {
      vi.mocked(checkProviderApiKeys).mockReturnValue(new Map());
      process.exitCode = previousExitCode;
    }
  });

  it('allows prompt-only Claude SDK credentials through CLI preflight', async () => {
    const restoreEnv = mockProcessEnv({
      ANTHROPIC_API_KEY: undefined,
      CLAUDE_CODE_USE_VERTEX: undefined,
      CLAUDE_CODE_USE_BEDROCK: undefined,
    });
    const actual =
      await vi.importActual<typeof import('../../src/util/provider')>('../../src/util/provider');
    vi.mocked(checkProviderApiKeys).mockReset().mockImplementation(actual.checkProviderApiKeys);
    const provider = new ClaudeCodeSDKProvider();
    const prompts = [{ raw: 'Hello', label: 'test', config: { apiKey: 'prompt-only-key' } }];
    vi.mocked(resolveConfigs).mockResolvedValueOnce({
      config: defaultConfig,
      testSuite: { providers: [provider], prompts },
      basePath: path.resolve('/'),
    });
    vi.mocked(evaluate).mockImplementationOnce(async (_suite, record) => record as Eval);
    try {
      await doEval({ write: false }, defaultConfig, defaultConfigPath, {});
      expect(evaluate).toHaveBeenCalledWith(
        expect.objectContaining({ providers: [provider], prompts }),
        expect.anything(),
        expect.anything(),
      );
    } finally {
      restoreEnv();
      vi.mocked(checkProviderApiKeys).mockReset().mockReturnValue(new Map());
    }
  });

  it('logs per-key error lines for CLI callers when API keys are missing', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    const loggerErrorSpy = vi.spyOn(logger, 'error').mockImplementation(() => logger);
    vi.mocked(checkProviderApiKeys).mockReturnValueOnce(
      new Map([['OPENAI_API_KEY', ['openai:gpt-4']]]),
    );

    try {
      const result = await doEval({}, defaultConfig, defaultConfigPath, { eventSource: 'cli' });

      expect(result.persisted).toBe(false);
      expect(process.exitCode).toBe(1);
      expect(checkProviderApiKeys).toHaveBeenCalledWith(expect.any(Array), {
        useDescriptions: true,
      });
      // Ensures the per-key list, the empty-line spacers, and the --env-file
      // hint all reach the user. A regression that strips any of these would
      // have been silent before this test.
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Missing OPENAI_API_KEY (openai:gpt-4)'),
      );
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('To fix, set the environment variable'),
      );
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('export OPENAI_API_KEY=your-api-key-here'),
      );
    } finally {
      vi.mocked(checkProviderApiKeys).mockReturnValue(new Map());
      loggerErrorSpy.mockRestore();
      process.exitCode = previousExitCode;
    }
  });

  it('should register SIGINT for CLI invocations writing to the database', async () => {
    const processOnSpy = vi.spyOn(process, 'on');
    const mockEvalRecord = new Eval(defaultConfig);
    vi.mocked(evaluate).mockResolvedValueOnce(mockEvalRecord);

    try {
      await doEval({ write: true }, defaultConfig, defaultConfigPath, { eventSource: 'cli' });

      const sigintCalls = processOnSpy.mock.calls.filter(([event]) => event === 'SIGINT');
      expect(sigintCalls.length).toBeGreaterThan(0);
    } finally {
      processOnSpy.mockRestore();
    }
  });

  it('should leave SIGINT ownership with reusable callers', async () => {
    const processOnSpy = vi.spyOn(process, 'on');
    const mockEvalRecord = new Eval(defaultConfig);
    vi.mocked(evaluate).mockResolvedValueOnce(mockEvalRecord);

    try {
      await doEval({ write: true }, defaultConfig, defaultConfigPath, {});
      const sigintCalls = processOnSpy.mock.calls.filter(([event]) => event === 'SIGINT');
      expect(sigintCalls).toHaveLength(0);
    } finally {
      processOnSpy.mockRestore();
    }
  });

  it('should pause CLI database evaluations on SIGINT and return the partial eval', async () => {
    let sigintHandler: NodeJS.SignalsListener | undefined;
    const processOnSpy = vi.spyOn(process, 'on').mockImplementation((event, listener) => {
      if (event === 'SIGINT') {
        sigintHandler = listener as NodeJS.SignalsListener;
      }
      return process;
    });
    const removeListenerSpy = vi.spyOn(process, 'removeListener').mockReturnValue(process);
    vi.mocked(evaluate).mockImplementationOnce(async (_testSuite, evalRecord) => {
      sigintHandler?.('SIGINT');
      return evalRecord as Eval;
    });

    try {
      const result = await doEval({ write: true }, defaultConfig, defaultConfigPath, {
        eventSource: 'cli',
      });

      expect(result).toBeInstanceOf(Eval);
      expect(result.persisted).toBe(true);
      expect(removeListenerSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function));
    } finally {
      processOnSpy.mockRestore();
      removeListenerSpy.mockRestore();
    }
  });

  it('should force exit if SIGINT pause shutdown times out', async () => {
    vi.useFakeTimers();
    let sigintHandler: NodeJS.SignalsListener | undefined;
    const processOnSpy = vi.spyOn(process, 'on').mockImplementation((event, listener) => {
      if (event === 'SIGINT') {
        sigintHandler = listener as NodeJS.SignalsListener;
      }
      return process;
    });
    const removeListenerSpy = vi.spyOn(process, 'removeListener').mockReturnValue(process);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.mocked(evaluate).mockImplementationOnce(async (_testSuite, evalRecord) => {
      sigintHandler?.('SIGINT');
      await vi.advanceTimersByTimeAsync(10000);
      return evalRecord as Eval;
    });

    try {
      await doEval({ write: true }, defaultConfig, defaultConfigPath, { eventSource: 'cli' });

      expect(exitSpy).toHaveBeenCalledWith(130);
    } finally {
      vi.useRealTimers();
      processOnSpy.mockRestore();
      removeListenerSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  it('should force exit immediately on a second SIGINT', async () => {
    let sigintHandler: NodeJS.SignalsListener | undefined;
    const processOnSpy = vi.spyOn(process, 'on').mockImplementation((event, listener) => {
      if (event === 'SIGINT') {
        sigintHandler = listener as NodeJS.SignalsListener;
      }
      return process;
    });
    const removeListenerSpy = vi.spyOn(process, 'removeListener').mockReturnValue(process);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.mocked(evaluate).mockImplementationOnce(async (_testSuite, evalRecord) => {
      sigintHandler?.('SIGINT');
      sigintHandler?.('SIGINT');
      return evalRecord as Eval;
    });

    try {
      await doEval({ write: true }, defaultConfig, defaultConfigPath, { eventSource: 'cli' });

      expect(exitSpy).toHaveBeenCalledWith(130);
    } finally {
      processOnSpy.mockRestore();
      removeListenerSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  it('preserves the just-completed Eval as cliFallback when watch mode cannot find configs', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    const mockEvalRecord = new Eval(defaultConfig);
    vi.mocked(evaluate).mockResolvedValueOnce(mockEvalRecord);

    try {
      const result = await doEval(
        { watch: true, config: undefined } as Parameters<typeof doEval>[0],
        defaultConfig,
        undefined,
        { eventSource: 'cli' },
      );

      // CLI summary code reads the returned Eval — must be the real run result,
      // not a freshly-constructed empty Eval. A regression that drops cliFallback
      // would silently mis-report 0 tests / 0 successes for watch failures.
      expect(result).toBe(mockEvalRecord);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('throws EvalRunError for library callers when watch mode cannot find configs', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    const mockEvalRecord = new Eval(defaultConfig);
    vi.mocked(evaluate).mockResolvedValueOnce(mockEvalRecord);

    try {
      await expect(
        doEval(
          { watch: true, config: undefined } as Parameters<typeof doEval>[0],
          defaultConfig,
          undefined,
          {},
        ),
      ).rejects.toEqual(
        expect.objectContaining<EvalRunError>({
          name: 'EvalRunError',
          exitCode: 1,
          message: expect.stringContaining('Could not locate config file(s) to watch'),
        }),
      );
      expect(process.exitCode).toBeUndefined();
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('should watch config-adjacent prompt, provider, and var files in watch mode', async () => {
    const config = {
      prompts: ['file://prompts/main.txt', { id: 'file://prompts/object.txt' }],
      providers: ['file://providers/provider.yaml'],
      tests: ['file://vars/scenario.yaml', { vars: { body: 'file://vars/body.txt', inline: 'x' } }],
    } as UnifiedConfig;
    vi.mocked(resolveConfigs).mockResolvedValueOnce({
      config,
      testSuite: {
        prompts: [],
        providers: [],
      },
      basePath: path.resolve('/suite'),
    });
    vi.mocked(evaluate).mockImplementationOnce(
      async (_testSuite, evalRecord) => evalRecord as Eval,
    );

    await doEval(
      { watch: true, config: ['/suite/promptfooconfig.yaml'], write: false },
      config,
      undefined,
      {},
    );

    expect(chokidarMocks.watch).toHaveBeenCalledWith(
      expect.arrayContaining([
        '/suite/promptfooconfig.yaml',
        path.resolve('/suite', 'prompts/main.txt'),
        path.resolve('/suite', 'prompts/object.txt'),
        path.resolve('/suite', 'providers/provider.yaml'),
        path.resolve('/suite', 'vars/scenario.yaml'),
        path.resolve('/suite', 'vars/body.txt'),
      ]),
      { atomic: true, ignored: /^\./, persistent: true },
    );

    const loggerInfoSpy = vi.spyOn(logger, 'info').mockImplementation(() => logger);
    chokidarMocks.handlers.get('ready')?.();
    expect(loggerInfoSpy).toHaveBeenCalledWith(
      'Watching for file changes on /suite/promptfooconfig.yaml ...',
    );

    const loggerErrorSpy = vi.spyOn(logger, 'error').mockImplementation(() => logger);
    chokidarMocks.handlers.get('error')?.(new Error('watch failed'));
    expect(loggerErrorSpy).toHaveBeenCalledWith('Watcher error: Error: watch failed');

    loggerInfoSpy.mockRestore();
    loggerErrorSpy.mockRestore();
  });

  it.each([
    { flags: { vars: 'cases.csv' }, basePath: undefined, expected: '/suite/cases.csv' },
    { flags: { vars: 'cases.csv' }, basePath: '/assets', expected: '/assets/cases.csv' },
    { flags: { tests: 'cases.csv' }, basePath: undefined, expected: '/working/cases.csv' },
    {
      flags: { tests: 'cases.csv', vars: 'ignored.csv' },
      basePath: undefined,
      expected: '/working/cases.csv',
    },
  ])(
    'watches the released CLI test-file base: $flags, $basePath',
    async ({ flags, basePath, expected }) => {
      const config = { prompts: [], providers: [], tests: [], basePath } as UnifiedConfig;
      vi.mocked(resolveConfigs).mockResolvedValueOnce({
        config,
        testSuite: { prompts: [], providers: [] },
        basePath: path.resolve(basePath ?? '/suite'),
      });
      vi.mocked(evaluate).mockImplementationOnce(
        async (_testSuite, evalRecord) => evalRecord as Eval,
      );
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(path.resolve('/working'));
      try {
        await doEval(
          { watch: true, config: ['/suite/promptfooconfig.yaml'], write: false, ...flags },
          config,
          undefined,
          {},
        );
        expect(chokidarMocks.watch).toHaveBeenCalledWith(
          expect.arrayContaining([path.resolve(expected)]),
          { atomic: true, ignored: /^\./, persistent: true },
        );
      } finally {
        cwd.mockRestore();
      }
    },
  );

  it('should resume an existing eval with persisted prompts', async () => {
    const authored = { id: 'authored-prompt', raw: 'current prompt', label: 'Saved' };
    const resumeEval = new Eval({ prompts: [authored] } as UnifiedConfig);
    resumeEval.prompts = [
      { raw: 'saved prompt', label: 'Saved', config: { temperature: 0 } },
    ] as any;
    resumeEval.runtimeOptions = {
      repeat: 2,
      cache: false,
      maxConcurrency: 2,
      delay: 0,
      providerFilter: 'selected-target',
    };
    const findByIdSpy = vi.spyOn(Eval, 'findById').mockResolvedValueOnce(resumeEval);
    vi.mocked(resolveConfigs).mockResolvedValueOnce({
      config: {} as UnifiedConfig,
      testSuite: {
        prompts: [authored],
        providers: [
          {
            id: () => 'echo',
            label: 'selected-target',
            callApi: vi.fn(),
          } as ApiProvider,
        ],
      },
      basePath: path.resolve('/'),
    });
    vi.mocked(evaluate).mockImplementationOnce(async (testSuite, evalRecord, options) => {
      expect(testSuite.prompts).toEqual([authored]);
      expect(options).toEqual(
        expect.objectContaining({ repeat: 2, cache: false, restorePromptColumns: true }),
      );
      return evalRecord as Eval;
    });

    try {
      const result = await doEval(
        { resume: 'eval-123' } as Parameters<typeof doEval>[0],
        defaultConfig,
        defaultConfigPath,
        {},
      );

      expect(result).toBe(resumeEval);
      expect(findByIdSpy).toHaveBeenCalledWith('eval-123');
      expect(resolveConfigs).toHaveBeenCalledWith(
        { filterProviders: 'selected-target' },
        resumeEval.config,
      );
    } finally {
      findByIdSpy.mockRestore();
    }
  });

  describe('resumed cache-hit accounting', () => {
    let record: Eval;

    beforeEach(() => {
      record = new Eval(defaultConfig);
      vi.spyOn(Eval, 'findById').mockResolvedValue(record);
      // Summary reconstruction also reads result batches; isolate the pre-resume scan.
      vi.spyOn(record, 'getRepeatStability').mockResolvedValue(undefined);
      vi.mocked(evaluate).mockReset();
      vi.mocked(evaluate).mockImplementation(async (_suite, evalRecord) => evalRecord as Eval);
    });

    afterEach(() => {
      vi.mocked(Eval.findById).mockRestore();
      vi.mocked(evaluate).mockReset();
    });

    it('recovers only missing target cache counts across batches before resuming', async () => {
      record.prompts = [undefined, undefined, 0, 5, undefined].map((count, index) => ({
        raw: `prompt ${index}`,
        label: `prompt ${index}`,
        provider: 'echo',
        metrics: {
          ...createDefaultPromptMetrics(),
          testCacheHitCount: count,
          score: 7,
          totalLatencyMs: 123,
          cost: 0.5,
          namedScores: { quality: 0.75 },
        },
      }));
      record.prompts.push({ raw: 'empty prompt', label: 'Empty', provider: 'echo' });
      const expected = structuredClone(record.prompts);
      for (const [index, count] of [2, 1, 0, 5, 0].entries()) {
        expected[index].metrics!.testCacheHitCount = count;
      }
      const fetch = vi.spyOn(record, 'fetchResultsBatched').mockImplementation(async function* () {
        yield [
          { promptIdx: 0, response: { cached: true } },
          { promptIdx: 1, response: { cached: false, tokenUsage: { cached: 99 } } },
          { promptIdx: 2, response: { cached: true } },
          { promptIdx: 3, response: { cached: true } },
          {
            promptIdx: 4,
            response: { cached: false },
            gradingResult: { tokensUsed: { cached: 22 } },
          },
        ] as EvalResult[];
        yield [
          { promptIdx: 0, response: { cached: true } },
          { promptIdx: 1, response: { cached: true }, success: false, failureReason: 2 },
          { promptIdx: 4 },
          { promptIdx: 5, response: { cached: true } },
        ] as EvalResult[];
      });
      vi.mocked(evaluate).mockImplementationOnce(async (_suite, evalRecord) => {
        expect(record.prompts).toEqual(expected);
        expect(fetch).toHaveBeenCalledTimes(1);
        return evalRecord as Eval;
      });

      await doEval(
        { resume: 'eval-123' } as Parameters<typeof doEval>[0],
        defaultConfig,
        defaultConfigPath,
        {},
      );

      expect(evaluate).toHaveBeenCalledTimes(1);
      expect(recalculatePromptMetrics).not.toHaveBeenCalled();
      expect(record.prompts).toEqual(expected);
    });

    it.each([
      { format: 'modern counters', oldResults: false, counts: [0, 3] },
      { format: 'legacy results format', oldResults: true, counts: [undefined] },
    ])('does not scan completed rows with $format', async ({ oldResults, counts }) => {
      record.prompts = counts.map((count) => ({
        raw: 'saved prompt',
        label: 'Saved',
        provider: 'echo',
        metrics: { ...createDefaultPromptMetrics(), testCacheHitCount: count },
      }));
      vi.spyOn(record, 'useOldResults').mockReturnValue(oldResults);
      const fetch = vi.spyOn(record, 'fetchResultsBatched');

      await doEval(
        { resume: 'eval-123' } as Parameters<typeof doEval>[0],
        defaultConfig,
        defaultConfigPath,
        {},
      );

      expect(evaluate).toHaveBeenCalledTimes(1);
      expect(fetch).not.toHaveBeenCalled();
      expect(record.prompts.map((prompt) => prompt.metrics?.testCacheHitCount)).toEqual(counts);
    });

    it('leaves every saved metric unchanged if reading a later batch fails', async () => {
      record.prompts = [undefined, undefined, 3].map((count) => ({
        raw: 'saved prompt',
        label: 'Saved',
        provider: 'echo',
        metrics: { ...createDefaultPromptMetrics(), testCacheHitCount: count, score: 7 },
      }));
      const before = structuredClone(record.prompts);
      vi.spyOn(record, 'fetchResultsBatched').mockImplementation(async function* () {
        yield [{ promptIdx: 0, response: { cached: true } }] as EvalResult[];
        throw new Error('Saved results unavailable');
      });

      await expect(
        doEval(
          { resume: 'eval-123' } as Parameters<typeof doEval>[0],
          defaultConfig,
          defaultConfigPath,
          {},
        ),
      ).rejects.toThrow('Saved results unavailable');

      expect(evaluate).not.toHaveBeenCalled();
      expect(record.prompts).toEqual(before);
    });
  });

  it('should retry error results from the latest eval and clean up after success', async () => {
    const authored = { raw: 'retry prompt', label: 'Retry', config: { temperature: 1 } };
    const latestEval = new Eval({ prompts: [authored] } as UnifiedConfig);
    latestEval.prompts = [{ raw: 'retry prompt', label: 'Retry', config: {} }] as any;
    latestEval.runtimeOptions = { providerFilter: 'selected-target' };
    const latestSpy = vi.spyOn(Eval, 'latest').mockResolvedValueOnce(latestEval);
    vi.mocked(getErrorResultIds).mockResolvedValueOnce(['result-1', 'result-2']);
    vi.mocked(resolveConfigs).mockResolvedValueOnce({
      config: {} as UnifiedConfig,
      testSuite: {
        prompts: [authored],
        providers: [
          {
            id: () => 'echo',
            label: 'selected-target',
            callApi: vi.fn(),
          } as ApiProvider,
        ],
      },
      basePath: path.resolve('/'),
    });
    vi.mocked(evaluate).mockImplementationOnce(async (testSuite, evalRecord, options) => {
      expect(testSuite.prompts).toEqual([authored]);
      expect(options.restorePromptColumns).toBe(true);
      return evalRecord as Eval;
    });

    try {
      const result = await doEval({ retryErrors: true }, defaultConfig, defaultConfigPath, {});

      expect(result).toBe(latestEval);
      expect(latestSpy).toHaveBeenCalledTimes(1);
      expect(resolveConfigs).toHaveBeenCalledWith(
        { filterProviders: 'selected-target' },
        latestEval.config,
      );
      expect(deleteErrorResults).toHaveBeenCalledWith(['result-1', 'result-2'], latestEval);
      expect(recalculatePromptMetrics).toHaveBeenCalledWith(latestEval);
    } finally {
      latestSpy.mockRestore();
    }
  });

  it.each(
    (
      [
        {
          name: 'an unchanged prompt',
          authored: [{ id: 'authored', raw: 'hello', label: 'shared' }],
        },
        {
          name: 'repeated same-label slots with distinct settings',
          authored: [
            { raw: 'same', label: 'shared', config: { public: { setting: 1 } } },
            { raw: 'same', label: 'shared', config: { public: { setting: 2 } } },
          ],
        },
        {
          name: 'accepted generated suggestions without regenerating them',
          authored: [{ raw: 'authored', label: 'authored' }],
          saved: [
            { raw: 'authored', label: 'authored' },
            { raw: 'accepted variation', label: 'accepted variation' },
          ],
          generateSuggestions: true,
        },
        {
          name: 'edited text-file contents and content-derived labels',
          authored: [{ raw: 'edited', label: 'prompts.txt: edited', config: { prefix: 'new' } }],
          saved: [{ raw: 'saved', label: 'prompts.txt: saved', config: { prefix: 'old' } }],
        },
        {
          name: 'file labels relative to a different working directory',
          authored: [{ raw: 'same text', label: '../suite/prompts.txt: same text' }],
          saved: [{ raw: 'same text', label: 'prompts.txt: same text' }],
        },
        {
          name: 'one ID-filtered occurrence among otherwise identical prompts',
          authored: [
            { id: 'included', raw: 'same', label: 'shared' },
            { id: 'excluded', raw: 'same', label: 'shared' },
          ],
          saved: [{ id: 'included', raw: 'same', label: 'shared' }],
        },
        {
          name: 'only the saved text when a configured callable was excluded',
          authored: [
            { id: 'included', raw: 'hello', label: 'text', config: { public: true } },
            { raw: 'live source', label: 'live', function: async () => 'unused output' },
          ],
          saved: [{ raw: 'hello', label: 'text', config: { public: true } }],
        },
        {
          name: 'saved text settings when a configured callable was excluded',
          authored: [
            { raw: 'hello', label: 'text', config: { prefix: 'new' } },
            { raw: 'live source', label: 'live', function: async () => 'unused output' },
          ],
          saved: [{ raw: 'hello', label: 'text', config: { prefix: 'saved' } }],
        },
        {
          name: 'text with a cwd-dependent label when a configured callable was excluded',
          authored: [
            { raw: 'hello', label: '../suite/prompt.txt: hello' },
            { raw: 'live source', label: '../suite/prompt.js', function: async () => 'unused' },
          ],
          saved: [{ raw: 'hello', label: 'prompt.txt: hello' }],
        },
        {
          name: 'unchanged live prompt functions through the exact-layout fallback',
          authored: [{ raw: 'live source', label: 'live', function: async () => 'live output' }],
          expectedOutputs: ['live output'],
        },
        {
          name: 'unchanged duplicate provider identities through the exact-layout fallback',
          authored: [{ raw: 'hello', label: 'shared' }],
          duplicateProviders: true,
        },
      ] as Array<{
        name: string;
        authored: Prompt[];
        saved?: Prompt[];
        generateSuggestions?: boolean;
        expectedOutputs?: string[];
        duplicateProviders?: boolean;
      }>
    ).flatMap((scenario) =>
      (['resume', 'retry-errors'] as const).map((mode) => ({ ...scenario, mode })),
    ),
  )('replays saved columns through the real evaluator: $mode, $name', async (scenario) => {
    const { authored, mode } = scenario;
    const saved = (scenario.saved ?? authored).map(({ function: _function, ...prompt }) => prompt);
    const labels = scenario.duplicateProviders ? ['same', 'same'] : ['first', 'second'];
    const providers = labels.map((label) => ({
      id: () => 'echo',
      label,
      callApi: vi.fn(async (prompt: string) => ({ output: prompt })),
    }));
    const tests = [{}];
    const record = new Eval({
      prompts: authored,
      providers: providers.map((provider) => ({ id: 'echo', label: provider.label })),
      tests,
      evaluateOptions: { generateSuggestions: scenario.generateSuggestions },
    });
    record.prompts = providers.flatMap((provider) =>
      saved.map((prompt) => ({
        ...prompt,
        id: generateIdFromPrompt(prompt),
        provider: provider.label,
      })),
    );
    const savedColumns = structuredClone(record.prompts);
    record.runtimeOptions = { cache: false };
    const findById = vi.spyOn(Eval, 'findById').mockResolvedValueOnce(record);
    const latest = vi.spyOn(Eval, 'latest').mockResolvedValueOnce(record);
    vi.mocked(withCacheEnabled).mockImplementation((_enabled, callback) => callback());
    vi.mocked(withCacheNamespace).mockImplementation((_namespace, callback) => callback());
    if (mode === 'retry-errors') {
      vi.mocked(getErrorResultIds).mockResolvedValueOnce(['mocked-retry-row']);
    }
    vi.mocked(resolveConfigs).mockResolvedValueOnce({
      config: record.config as UnifiedConfig,
      testSuite: { providers, prompts: authored, tests },
      basePath: path.resolve('/'),
    });
    const actual =
      await vi.importActual<typeof import('../../src/evaluator')>('../../src/evaluator');
    const { TokenUsageTracker: ActualTracker } = await vi.importActual<
      typeof import('../../src/util/tokenUsage')
    >('../../src/util/tokenUsage');
    const tracker = vi
      .spyOn(TokenUsageTracker, 'getInstance')
      .mockReturnValue(ActualTracker.getInstance());
    vi.mocked(evaluate).mockImplementationOnce(async (suite, evalRecord, options) => {
      // Run the actual command-prepared suite through the evaluator with an in-memory
      // store. The outer command retains its existing mocked persistence/cleanup.
      const memory: InMemoryEvaluation = {
        id: record.id,
        config: record.config,
        persisted: true,
        prompts: structuredClone(record.prompts),
        results: [],
        vars: [],
        resultPersistenceFailed: false,
        finalResults: [],
        failedResults: [],
      };
      await actual.evaluate(suite, memory, options, {
        createEvaluationStore: () => new InMemoryEvaluationStore(memory),
        createResultWriters: () => [],
      });
      expect(options.restorePromptColumns).toBe(true);
      expect(memory.prompts).toMatchObject(savedColumns);
      expect(memory.results.map((result) => result.promptIdx).sort()).toEqual(
        Array.from({ length: savedColumns.length }, (_, index) => index),
      );
      expect(memory.results.every((result) => result.success)).toBe(true);
      expect(generatePrompts).not.toHaveBeenCalled();
      record.prompts = memory.prompts;
      return evalRecord as Eval;
    });
    try {
      await expect(
        doEval(
          {
            ...(mode === 'resume' ? { resume: record.id } : { retryErrors: true }),
            share: false,
            table: false,
            progressBar: false,
          },
          {},
          undefined,
          { cache: false, eventSource: 'mcp' },
        ),
      ).resolves.toBe(record);
      expect(evaluate).toHaveBeenCalledOnce();
      for (const provider of providers) {
        expect(provider.callApi.mock.calls.map(([prompt]) => prompt)).toEqual(
          scenario.expectedOutputs ?? saved.map((prompt) => prompt.raw),
        );
      }
    } finally {
      findById.mockRestore();
      latest.mockRestore();
      tracker.mockRestore();
      vi.mocked(withCacheEnabled).mockReset();
      vi.mocked(withCacheNamespace).mockReset();
      vi.mocked(evaluate).mockReset();
    }
  });

  it.each(['resume', 'retry-errors'] as const)(
    'writes the explicit final outputs on %s and still finalizes the saved JSONL stream',
    async (mode) => {
      const savedOutputPaths = ['original.json', 'original.jsonl'];
      const record = new Eval({ outputPath: savedOutputPaths });
      const findById = vi.spyOn(Eval, 'findById').mockResolvedValueOnce(record);
      const latest = vi.spyOn(Eval, 'latest').mockResolvedValueOnce(record);
      if (mode === 'retry-errors') {
        vi.mocked(getErrorResultIds).mockResolvedValueOnce(['saved-error']);
      }
      vi.mocked(resolveConfigs).mockResolvedValueOnce({
        config: record.config as UnifiedConfig,
        testSuite: {
          prompts: [],
          providers: [{ id: () => 'echo', callApi: async () => ({ output: 'ok' }) }],
        },
        basePath: path.resolve('/'),
      });
      vi.mocked(evaluate).mockImplementationOnce(async (_suite, evalRecord) => evalRecord as Eval);

      try {
        await doEval(
          {
            ...(mode === 'resume' ? { resume: record.id } : { retryErrors: true }),
            output: ['replay.json', 'original.jsonl', 'replay.jsonl'],
            share: false,
            table: false,
          },
          {},
          undefined,
          {},
        );

        expect(writeMultipleOutputs).toHaveBeenCalledOnce();
        expect(writeMultipleOutputs).toHaveBeenCalledWith(
          ['original.jsonl', 'replay.json', 'replay.jsonl'],
          record,
          null,
        );
        expect(record.config.outputPath).toEqual(savedOutputPaths);
      } finally {
        findById.mockRestore();
        latest.mockRestore();
      }
    },
  );

  it('should return the latest eval when retry-errors finds no error results', async () => {
    const latestEval = new Eval({ prompts: [] } as UnifiedConfig);
    const latestSpy = vi.spyOn(Eval, 'latest').mockResolvedValueOnce(latestEval);
    vi.mocked(getErrorResultIds).mockResolvedValueOnce([]);

    try {
      const result = await doEval({ retryErrors: true }, defaultConfig, defaultConfigPath, {});

      expect(result).toBe(latestEval);
      expect(evaluate).not.toHaveBeenCalled();
    } finally {
      latestSpy.mockRestore();
    }
  });

  it('should preserve error results when the stored provider filter matches no providers', async () => {
    const latestEval = new Eval({ prompts: [] } as UnifiedConfig);
    latestEval.runtimeOptions = { providerFilter: 'selected-target' };
    const latestSpy = vi.spyOn(Eval, 'latest').mockResolvedValueOnce(latestEval);
    vi.mocked(getErrorResultIds).mockResolvedValueOnce(['result-1']);
    vi.mocked(resolveConfigs).mockResolvedValueOnce({
      config: {} as UnifiedConfig,
      testSuite: { prompts: [], providers: [] },
      basePath: path.resolve('/'),
    });

    try {
      await expect(
        doEval({ retryErrors: true }, defaultConfig, defaultConfigPath, {}),
      ).rejects.toThrow(
        `Stored provider filter "selected-target" matched no providers while retrying errors for evaluation ${latestEval.id}`,
      );

      expect(evaluate).not.toHaveBeenCalled();
      expect(deleteErrorResults).not.toHaveBeenCalled();
      expect(recalculatePromptMetrics).not.toHaveBeenCalled();
      expect(cliState.resume).toBe(false);
      expect(cliState.retryMode).toBe(false);
      expect(cliState._retryErrorResultIds).toBeUndefined();
    } finally {
      latestSpy.mockRestore();
    }
  });

  it('should clear retry state when a stored provider filter cannot be resolved', async () => {
    const latestEval = new Eval({ prompts: [] } as UnifiedConfig);
    latestEval.runtimeOptions = { providerFilter: '[' };
    const latestSpy = vi.spyOn(Eval, 'latest').mockResolvedValueOnce(latestEval);
    vi.mocked(getErrorResultIds).mockResolvedValueOnce(['result-1']);

    try {
      await expect(
        doEval({ retryErrors: true }, defaultConfig, defaultConfigPath, {}),
      ).rejects.toThrow(
        `Could not apply stored provider filter "[" while retrying errors for evaluation ${latestEval.id}: Invalid regular expression`,
      );

      // The pattern is validated before any config resolution happens.
      expect(resolveConfigs).not.toHaveBeenCalled();
      expect(evaluate).not.toHaveBeenCalled();
      expect(deleteErrorResults).not.toHaveBeenCalled();
      expect(cliState.resume).toBe(false);
      expect(cliState.retryMode).toBe(false);
      expect(cliState._retryErrorResultIds).toBeUndefined();
    } finally {
      latestSpy.mockRestore();
    }
  });

  it('should fail closed when resuming and the stored provider filter matches no providers', async () => {
    const resumeEval = new Eval({ prompts: [] } as UnifiedConfig);
    resumeEval.runtimeOptions = { providerFilter: 'selected-target' };
    const findByIdSpy = vi.spyOn(Eval, 'findById').mockResolvedValueOnce(resumeEval);
    vi.mocked(resolveConfigs).mockResolvedValueOnce({
      config: {} as UnifiedConfig,
      testSuite: { prompts: [], providers: [] },
      basePath: path.resolve('/'),
    });

    try {
      await expect(
        doEval(
          { resume: 'eval-123' } as Parameters<typeof doEval>[0],
          defaultConfig,
          defaultConfigPath,
          {},
        ),
      ).rejects.toThrow(
        `Stored provider filter "selected-target" matched no providers while resuming evaluation ${resumeEval.id}`,
      );

      expect(evaluate).not.toHaveBeenCalled();
      expect(cliState.resume).toBe(false);
      expect(cliState.retryMode).toBe(false);
    } finally {
      findByIdSpy.mockRestore();
    }
  });

  it('should fail closed when resuming and the stored provider filter is an invalid regex', async () => {
    const resumeEval = new Eval({ prompts: [] } as UnifiedConfig);
    resumeEval.runtimeOptions = { providerFilter: '[' };
    const findByIdSpy = vi.spyOn(Eval, 'findById').mockResolvedValueOnce(resumeEval);

    try {
      await expect(
        doEval(
          { resume: 'eval-123' } as Parameters<typeof doEval>[0],
          defaultConfig,
          defaultConfigPath,
          {},
        ),
      ).rejects.toThrow(
        `Could not apply stored provider filter "[" while resuming evaluation ${resumeEval.id}: Invalid regular expression`,
      );

      expect(resolveConfigs).not.toHaveBeenCalled();
      expect(evaluate).not.toHaveBeenCalled();
      expect(cliState.resume).toBe(false);
    } finally {
      findByIdSpy.mockRestore();
    }
  });

  it('should fail closed when a persisted provider filter is not a string', async () => {
    const resumeEval = new Eval({ prompts: [] } as UnifiedConfig);
    resumeEval.runtimeOptions = { providerFilter: ['selected-target'] as unknown as string };
    const findByIdSpy = vi.spyOn(Eval, 'findById').mockResolvedValueOnce(resumeEval);

    try {
      await expect(
        doEval(
          { resume: 'eval-123' } as Parameters<typeof doEval>[0],
          defaultConfig,
          defaultConfigPath,
          {},
        ),
      ).rejects.toThrow('Stored provider filter is invalid');

      expect(resolveConfigs).not.toHaveBeenCalled();
      expect(evaluate).not.toHaveBeenCalled();
      expect(cliState.resume).toBe(false);
    } finally {
      findByIdSpy.mockRestore();
    }
  });

  it('should warn when CLI provider filters are passed alongside --resume', async () => {
    const resumeEval = new Eval({ prompts: [] } as UnifiedConfig);
    resumeEval.runtimeOptions = { providerFilter: 'selected-target' };
    const findByIdSpy = vi.spyOn(Eval, 'findById').mockResolvedValueOnce(resumeEval);
    // Spy without replacing the implementation or restoring: another describe block in
    // this file holds a module-level spy on logger.warn, and mockRestore() here would
    // tear that spy down under random test ordering.
    const warnSpy = vi.spyOn(logger, 'warn');
    vi.mocked(resolveConfigs).mockResolvedValueOnce({
      config: {} as UnifiedConfig,
      testSuite: {
        prompts: [],
        providers: [
          {
            id: () => 'echo',
            label: 'selected-target',
            callApi: vi.fn(),
          } as ApiProvider,
        ],
      },
      basePath: path.resolve('/'),
    });
    vi.mocked(evaluate).mockImplementationOnce(async (_testSuite, evalRecord) => {
      return evalRecord as Eval;
    });

    try {
      await doEval(
        { resume: 'eval-123', filterProviders: 'other-target' } as Parameters<typeof doEval>[0],
        defaultConfig,
        defaultConfigPath,
        {},
      );

      expect(warnSpy).toHaveBeenCalledWith(
        `Ignoring --filter-providers/--filter-targets "other-target": resuming evaluation ${resumeEval.id} with stored provider filter "selected-target" to preserve test indices.`,
      );
      // The stored filter, not the CLI value, drives config resolution.
      expect(resolveConfigs).toHaveBeenCalledWith(
        { filterProviders: 'selected-target' },
        resumeEval.config,
      );
    } finally {
      warnSpy.mockClear();
      findByIdSpy.mockRestore();
    }
  });

  it('should preserve reusable caller event sources when invoking the evaluator', async () => {
    const mockEvalRecord = new Eval(defaultConfig);
    vi.mocked(evaluate).mockResolvedValueOnce(mockEvalRecord);

    await doEval({}, defaultConfig, defaultConfigPath, { eventSource: 'mcp' });

    expect(evaluate).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Eval),
      expect.objectContaining({ eventSource: 'mcp' }),
    );
  });

  it('should keep CLI event sources for CLI invocations', async () => {
    const mockEvalRecord = new Eval(defaultConfig);
    vi.mocked(evaluate).mockResolvedValue(mockEvalRecord);

    await doEval({}, defaultConfig, defaultConfigPath, { eventSource: 'cli' });

    expect(evaluate).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Eval),
      expect.objectContaining({ eventSource: 'cli' }),
    );
  });

  it('should set the configured failed-test exit code when CLI pass rate is too low', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.stubEnv('PROMPTFOO_PASS_RATE_THRESHOLD', '75');
    vi.stubEnv('PROMPTFOO_FAILED_TEST_EXIT_CODE', '42');
    const loggerInfoSpy = vi.spyOn(logger, 'info').mockImplementation(() => logger);
    vi.mocked(evaluate).mockImplementationOnce(async (_testSuite, evalRecord) => {
      (evalRecord as Eval).prompts = [
        {
          metrics: {
            testPassCount: 1,
            testFailCount: 1,
            testErrorCount: 0,
          },
        },
      ] as any;
      return evalRecord as Eval;
    });

    try {
      const result = await doEval({ write: false }, defaultConfig, defaultConfigPath, {
        eventSource: 'cli',
      });

      expect(result).toBeInstanceOf(Eval);
      expect(process.exitCode).toBe(42);
      expect(loggerInfoSpy).toHaveBeenCalledWith(expect.stringContaining('Pass rate'));
    } finally {
      vi.unstubAllEnvs();
      loggerInfoSpy.mockRestore();
      process.exitCode = previousExitCode;
    }
  });

  it('should set the failed-test exit code when the eval was stopped by an unavailable target', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    const loggerInfoSpy = vi.spyOn(logger, 'info').mockImplementation(() => logger);
    vi.mocked(evaluate).mockImplementationOnce(async (_testSuite, evalRecord) => {
      // Every row that ran before the stop passed.
      (evalRecord as Eval).prompts = [
        { metrics: { testPassCount: 1, testFailCount: 0, testErrorCount: 0 } },
      ] as any;
      vi.spyOn(evalRecord as Eval, 'findTargetErrorStatus').mockResolvedValue(404);
      return evalRecord as Eval;
    });

    try {
      await doEval({ write: false }, defaultConfig, defaultConfigPath, { eventSource: 'cli' });

      expect(process.exitCode).toBe(100);
      expect(loggerInfoSpy).not.toHaveBeenCalledWith(expect.stringContaining('Pass rate'));
    } finally {
      loggerInfoSpy.mockRestore();
      process.exitCode = previousExitCode;
    }
  });

  it.each([
    ['every earlier row passed', { testPassCount: 1, testFailCount: 0, testErrorCount: 0 }],
    ['the stopping row is an error', { testPassCount: 1, testFailCount: 0, testErrorCount: 1 }],
  ])(
    'should clean up providers after an eval that an unavailable target stopped, when %s',
    async (_name, metrics) => {
      const previousExitCode = process.exitCode;
      process.exitCode = undefined;
      const cleanup = vi.fn().mockResolvedValue(undefined);
      const provider = {
        id: () => 'cleanup-provider',
        callApi: async () => ({ output: 'ok' }),
        cleanup,
      } as ApiProvider;
      vi.mocked(resolveConfigs).mockResolvedValueOnce({
        config: {} as UnifiedConfig,
        testSuite: { prompts: [], providers: [provider] },
        basePath: path.resolve('/'),
      });
      vi.mocked(evaluate).mockImplementationOnce(async (_testSuite, evalRecord) => {
        (evalRecord as Eval).prompts = [{ metrics }] as any;
        vi.spyOn(evalRecord as Eval, 'findTargetErrorStatus').mockResolvedValue(403);
        return evalRecord as Eval;
      });

      try {
        await doEval({ write: false }, defaultConfig, defaultConfigPath, { eventSource: 'cli' });

        // Providers can hold child processes and sockets, which a failing exit code must not
        // leave behind.
        expect(process.exitCode).toBe(100);
        expect(cleanup).toHaveBeenCalledTimes(1);
      } finally {
        process.exitCode = previousExitCode;
      }
    },
  );

  it("should leave the exit code alone when a reusable caller's eval was stopped by an unavailable target", async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.mocked(evaluate).mockImplementationOnce(async (_testSuite, evalRecord) => {
      (evalRecord as Eval).prompts = [
        { metrics: { testPassCount: 1, testFailCount: 0, testErrorCount: 0 } },
      ] as any;
      vi.spyOn(evalRecord as Eval, 'findTargetErrorStatus').mockResolvedValue(404);
      return evalRecord as Eval;
    });

    try {
      await doEval({ write: false }, defaultConfig, defaultConfigPath, { eventSource: 'library' });

      expect(process.exitCode).toBeUndefined();
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('should await async provider cleanup after evaluation', async () => {
    const cleanup = vi.fn().mockResolvedValue(undefined);
    const provider = {
      id: () => 'cleanup-provider',
      callApi: async () => ({ output: 'ok' }),
      cleanup,
    } as ApiProvider;
    vi.mocked(resolveConfigs).mockResolvedValueOnce({
      config: {} as UnifiedConfig,
      testSuite: {
        prompts: [],
        providers: [provider],
      },
      basePath: path.resolve('/'),
    });
    vi.mocked(evaluate).mockImplementationOnce(
      async (_testSuite, evalRecord) => evalRecord as Eval,
    );

    await doEval({}, defaultConfig, defaultConfigPath, {});

    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['success', 'throws synchronously'],
    ['error', 'rejects'],
  ])(
    'awaits owned-provider cleanup after evaluation %s when another cleanup %s',
    async (outcome, cleanupMode) => {
      const warn = vi.spyOn(logger, 'warn');
      const cleanupError = new Error('MCP initialization failed');
      const evaluationError = new Error('primary evaluation failed');
      let startCleanup!: () => void;
      let finishCleanup!: () => void;
      const cleanupStarted = new Promise<void>((resolve) => {
        startCleanup = resolve;
      });
      const cleanupFinished = new Promise<void>((resolve) => {
        finishCleanup = resolve;
      });
      const failingProvider = {
        id: () => 'failing-cleanup-provider',
        callApi: async () => ({ output: 'ok' }),
        cleanup: vi.fn(() => {
          if (cleanupMode === 'throws synchronously') {
            throw cleanupError;
          }
          return Promise.reject(cleanupError);
        }),
      } satisfies ApiProvider;
      const slowProvider = {
        id: () => 'slow-cleanup-provider',
        callApi: async () => ({ output: 'ok' }),
        cleanup: vi.fn(async () => {
          startCleanup();
          await cleanupFinished;
        }),
      } satisfies ApiProvider;
      const config = { prompts: [], outputPath: ['cleanup-results.json'] } as UnifiedConfig;
      vi.mocked(resolveConfigs)
        .mockReset()
        .mockResolvedValue({
          config,
          // A repeated reference is still one provider, cleaned up once.
          testSuite: { prompts: [], providers: [failingProvider, slowProvider, slowProvider] },
          basePath: path.resolve('/'),
        });
      vi.mocked(checkProviderApiKeys).mockReset().mockReturnValue(new Map());
      vi.mocked(writeMultipleOutputs).mockReset().mockResolvedValue(undefined);
      vi.mocked(evaluate)
        .mockReset()
        .mockImplementation(async (_suite, evalRecord) => {
          if (outcome === 'error') {
            throw evaluationError;
          }
          return evalRecord as Eval;
        });
      let settled = false;
      const evaluation = doEval(
        { write: false, table: false, share: false },
        config,
        undefined,
        {},
      );
      void evaluation.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );

      try {
        await cleanupStarted;
        expect(settled).toBe(false);
        finishCleanup();
        if (outcome === 'error') {
          await expect(evaluation).rejects.toBe(evaluationError);
          expect(writeMultipleOutputs).not.toHaveBeenCalled();
        } else {
          const result = await evaluation;
          expect(writeMultipleOutputs).toHaveBeenCalledWith(['cleanup-results.json'], result, null);
        }
        expect(failingProvider.cleanup).toHaveBeenCalledExactlyOnceWith();
        expect(slowProvider.cleanup).toHaveBeenCalledOnce();
        expect(warn).toHaveBeenCalledWith('Provider cleanup failed after evaluation.', {
          error: cleanupError,
        });
      } finally {
        finishCleanup();
        await Promise.allSettled([evaluation]);
        warn.mockClear();
        vi.mocked(evaluate).mockReset();
        vi.mocked(resolveConfigs).mockReset();
        vi.mocked(writeMultipleOutputs).mockReset();
      }
    },
  );

  it('keeps queued watch runs tied to their own config, options and outputs', async () => {
    const base = { prompts: [], providers: [], tests: [] } as UnifiedConfig;
    const restoreEnv = mockProcessEnv({ PROMPTFOO_STRIP_TEST_VARS: undefined });
    const environments = new Map<string, Record<string, string | undefined>>();
    const setup = vi
      .spyOn(await import('../../src/util/index'), 'setupEnv')
      .mockImplementation((envPath, options) => {
        if (typeof envPath !== 'string') {
          return;
        }
        const environment = options?.processEnv;
        if (!environment) {
          throw new Error('Expected a programmatic environment-file scope');
        }
        environments.set(envPath, environment);
        if (envPath === 'watch-a.env') {
          environment.PROMPTFOO_STRIP_TEST_VARS = 'true';
        }
      });
    const defaults = vi.spyOn(defaultConfigModule, 'loadDefaultConfig').mockResolvedValue({
      defaultConfig: base,
      defaultConfigPath: undefined,
    });
    const runs = [
      { name: 'initial' },
      { name: 'watch-a', timeoutMs: 111 },
      { name: 'watch-b', timeoutMs: 222 },
      { name: 'watch-c' },
    ];
    vi.mocked(resolveConfigs).mockReset();
    for (const { name, timeoutMs } of runs) {
      vi.mocked(resolveConfigs).mockResolvedValueOnce({
        config: {
          ...base,
          description: name,
          metadata: { run: name },
          ...(name !== 'initial' && { outputPath: [`${name}.json`] }),
          ...(timeoutMs && { evaluateOptions: { timeoutMs } }),
        },
        testSuite: { prompts: [{ raw: name, label: name }], providers: [] },
        commandLineOptions: {
          tags: { source: name },
          ...(name !== 'initial' && { envPath: `${name}.env` }),
        },
        basePath: path.dirname(defaultConfigPath),
      });
    }
    vi.mocked(checkProviderApiKeys).mockReset().mockReturnValue(new Map());
    vi.mocked(writeMultipleOutputs).mockReset().mockResolvedValue(undefined);
    const { promise: startedA, resolve: startA } = createDeferred<void>();
    const { promise: heldA, resolve: releaseA } = createDeferred<void>();
    vi.mocked(checkCloudPermissions).mockImplementation(async (config) => {
      if (config.description === 'watch-a') {
        startA();
        await heldA;
      }
    });
    const completed = new Map<string, { record: Eval; timeoutMs?: number; stripVars: boolean }>();
    vi.mocked(evaluate)
      .mockReset()
      .mockImplementation(async (suite, record, options) => {
        completed.set(suite.prompts[0].label, {
          record: record as Eval,
          timeoutMs: options?.timeoutMs,
          stripVars: getEnvBool('PROMPTFOO_STRIP_TEST_VARS'),
        });
        return record as Eval;
      });
    let pendingA: Promise<unknown> | undefined;

    try {
      await doEval(
        { watch: true, write: false, table: false, share: false },
        base,
        defaultConfigPath,
        { timeoutMs: 999 },
      );
      const onChange = chokidarMocks.handlers.get('change')!;
      pendingA = Promise.resolve(onChange(defaultConfigPath));
      await startedA;
      const pendingB = onChange('second.yaml');
      expect(completed.has('watch-b')).toBe(false);
      releaseA();
      await Promise.all([pendingA, pendingB]);
      await onChange('third.yaml');

      for (const { name, timeoutMs } of runs.slice(1)) {
        const result = completed.get(name)!;
        expect(result.timeoutMs).toBe(timeoutMs ?? 999);
        expect(result.stripVars).toBe(name === 'watch-a');
        expect(result.record.config).toMatchObject({
          description: name,
          metadata: { run: name },
          tags: { source: name },
        });
        expect(writeMultipleOutputs).toHaveBeenCalledWith([`${name}.json`], result.record, null);
      }
      expect(environments.get('watch-a.env')).not.toBe(environments.get('watch-b.env'));
    } finally {
      releaseA();
      await pendingA;
      defaults.mockRestore();
      setup.mockRestore();
      restoreEnv();
      vi.mocked(evaluate).mockReset();
      vi.mocked(resolveConfigs).mockReset();
      vi.mocked(checkCloudPermissions).mockReset().mockResolvedValue(undefined);
      vi.mocked(writeMultipleOutputs).mockReset();
    }
  });

  it('should handle redteam config', async () => {
    const cmdObj = {};
    const config = {
      redteam: { plugins: ['test-plugin'] as any },
      prompts: [],
    } as UnifiedConfig;

    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: {
        prompts: [],
        providers: [],
        tests: [{ vars: { test: 'value' } }],
      },
      basePath: path.resolve('/'),
    });

    const mockEvalRecord = new Eval(config);
    vi.mocked(evaluate).mockResolvedValue(mockEvalRecord);

    await doEval(cmdObj, config, defaultConfigPath, {});

    expect(promptForEmailUnverified).toHaveBeenCalledTimes(1);
    expect(checkEmailStatusAndMaybeExit).toHaveBeenCalledTimes(1);
  });

  it('should handle share option when enabled', async () => {
    const cmdObj = { share: true };
    const config = { sharing: true } as UnifiedConfig;
    const evalRecord = new Eval(config);

    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: {
        prompts: [],
        providers: [],
      },
      basePath: path.resolve('/'),
    });

    vi.mocked(evaluate).mockResolvedValue(evalRecord);
    vi.mocked(isSharingEnabled).mockReturnValue(true);
    vi.mocked(createShareableUrl).mockResolvedValue('http://share.url');

    await doEval(cmdObj, config, defaultConfigPath, {});

    expect(createShareableUrl).toHaveBeenCalledWith(expect.any(Eval), { silent: true });
  });

  it('should not share when share is explicitly set to false even if config has sharing enabled', async () => {
    const cmdObj = { share: false };
    const config = { sharing: true } as UnifiedConfig;
    const evalRecord = new Eval(config);

    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: {
        prompts: [],
        providers: [],
      },
      basePath: path.resolve('/'),
    });

    vi.mocked(evaluate).mockResolvedValue(evalRecord);
    vi.mocked(isSharingEnabled).mockReturnValue(true);

    await doEval(cmdObj, config, defaultConfigPath, {});

    expect(createShareableUrl).not.toHaveBeenCalled();
  });

  it('should share when share is true even if config has no sharing enabled', async () => {
    const cmdObj = { share: true };
    const config = {} as UnifiedConfig;
    const evalRecord = new Eval(config);

    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: {
        prompts: [],
        providers: [],
      },
      basePath: path.resolve('/'),
    });

    vi.mocked(evaluate).mockResolvedValue(evalRecord);
    vi.mocked(isSharingEnabled).mockReturnValue(true);
    vi.mocked(createShareableUrl).mockResolvedValue('http://share.url');

    await doEval(cmdObj, config, defaultConfigPath, {});

    expect(createShareableUrl).toHaveBeenCalledWith(expect.any(Eval), { silent: true });
  });

  it('should share when share is undefined and config has sharing enabled', async () => {
    const cmdObj = {};
    const config = { sharing: true } as UnifiedConfig;
    const evalRecord = new Eval(config);

    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: {
        prompts: [],
        providers: [],
      },
      basePath: path.resolve('/'),
    });

    vi.mocked(evaluate).mockResolvedValue(evalRecord);
    vi.mocked(isSharingEnabled).mockReturnValue(true);
    vi.mocked(createShareableUrl).mockResolvedValue('http://share.url');

    await doEval(cmdObj, config, defaultConfigPath, {});

    expect(createShareableUrl).toHaveBeenCalledWith(expect.any(Eval), { silent: true });
  });

  it('should auto-share when connected to cloud even if sharing is not explicitly enabled', async () => {
    const cmdObj = {};
    const config = {} as UnifiedConfig; // No sharing config
    const evalRecord = new Eval(config);

    // Mock cloud config as enabled
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);

    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: {
        prompts: [],
        providers: [],
      },
      basePath: path.resolve('/'),
    });

    vi.mocked(evaluate).mockResolvedValue(evalRecord);
    vi.mocked(isSharingEnabled).mockReturnValue(true);
    vi.mocked(createShareableUrl).mockResolvedValue('http://share.url');

    await doEval(cmdObj, config, defaultConfigPath, {});

    expect(createShareableUrl).toHaveBeenCalledWith(expect.any(Eval), { silent: true });
  });

  it('should not auto-share when connected to cloud if share is explicitly set to false', async () => {
    const cmdObj = { share: false };
    const config = {} as UnifiedConfig;
    const evalRecord = new Eval(config);

    // Mock cloud config as enabled
    vi.mocked(cloudConfig.isEnabled).mockReturnValueOnce(true);

    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: {
        prompts: [],
        providers: [],
      },
      basePath: path.resolve('/'),
    });

    vi.mocked(evaluate).mockResolvedValue(evalRecord);
    vi.mocked(isSharingEnabled).mockReturnValueOnce(true);

    await doEval(cmdObj, config, defaultConfigPath, {});

    expect(createShareableUrl).not.toHaveBeenCalled();
  });

  it('should handle grader option', async () => {
    const cmdObj = { grader: 'test-grader' };
    const mockProvider = {
      id: () => 'test-grader',
      callApi: async () => ({ output: 'test' }),
    } as ApiProvider;

    vi.mocked(loadApiProvider).mockResolvedValue(mockProvider);

    await doEval(cmdObj, defaultConfig, defaultConfigPath, {});

    expect(evaluate).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultTest: expect.objectContaining({
          options: expect.objectContaining({ provider: 'test-grader' }),
        }),
      }),
      expect.anything(),
      expect.anything(),
    );
    expect(loadApiProvider).not.toHaveBeenCalled();
  });

  it('keeps CLI variable overrides in the config used to replay an eval', async () => {
    const vars = { word: 'amber', style: 'plain' };
    const config: UnifiedConfig = {
      prompts: ['{{word}}'],
      providers: ['echo'],
      defaultTest: { vars, options: { prefix: 'Card ' } },
    };
    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: { prompts: [], providers: [], defaultTest: { vars: { ...vars } } },
      basePath: path.resolve('/'),
    });
    vi.mocked(evaluate).mockImplementationOnce(async (_suite, record) => record as Eval);

    await doEval({ var: { word: 'blue' }, write: true, table: false }, config, undefined, {});

    const [suite, record] = vi.mocked(evaluate).mock.lastCall!;
    expect(suite.defaultTest).toMatchObject({ vars: { word: 'blue', style: 'plain' } });
    expect((record as Eval).config.defaultTest).toEqual({
      vars: { word: 'blue', style: 'plain' },
      options: { prefix: 'Card ' },
    });
  });

  it('should handle repeat option', async () => {
    const cmdObj = { repeat: 3 };
    await doEval(cmdObj, defaultConfig, defaultConfigPath, {});
    expect(evaluate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ repeat: 3 }),
    );
  });

  it('should handle delay option', async () => {
    const cmdObj = { delay: 1000 };
    await doEval(cmdObj, defaultConfig, defaultConfigPath, {});
    expect(evaluate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ delay: 1000 }),
    );
  });

  it('should handle maxConcurrency option', async () => {
    const cmdObj = { maxConcurrency: 5 };
    await doEval(cmdObj, defaultConfig, defaultConfigPath, {});
    expect(evaluate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ maxConcurrency: 5 }),
    );
  });

  it('should pass tableCellMaxLength to the table renderer', async () => {
    const config = {
      commandLineOptions: {
        tableCellMaxLength: 37,
      },
    } as UnifiedConfig;

    vi.spyOn(Eval.prototype, 'getTable').mockResolvedValue({
      head: { prompts: [], vars: [] },
      body: [],
    } as any);
    vi.mocked(generateTable).mockReturnValue({ toString: () => 'rendered table' } as any);
    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: {
        prompts: [],
        providers: [],
      },
      basePath: path.resolve('/'),
      commandLineOptions: config.commandLineOptions,
    });
    vi.mocked(evaluate).mockImplementation(async (_testSuite, evalRecord) => evalRecord as Eval);

    await doEval({ table: true, write: false }, config, undefined, {});

    expect(generateTable).toHaveBeenCalledWith(expect.anything(), 37);

    vi.mocked(generateTable).mockClear();
    await doEval({ table: true, tableCellMaxLength: 42, write: false }, config, undefined, {});

    expect(generateTable).toHaveBeenCalledWith(expect.anything(), 42);
  });

  it('should use default tableCellMaxLength behavior when not provided in config or CLI', async () => {
    const config = {
      commandLineOptions: {},
    } as UnifiedConfig;

    vi.spyOn(Eval.prototype, 'getTable').mockResolvedValue({
      head: { prompts: [], vars: [] },
      body: [],
    } as any);
    vi.mocked(generateTable).mockReturnValue({ toString: () => 'rendered table' } as any);
    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: {
        prompts: [],
        providers: [],
      },
      basePath: path.resolve('/'),
      commandLineOptions: config.commandLineOptions,
    });
    vi.mocked(evaluate).mockImplementation(async (_testSuite, evalRecord) => evalRecord as Eval);

    await doEval({ table: true, write: false }, config, undefined, {});

    expect(generateTable).toHaveBeenCalledWith(expect.anything(), undefined);
  });

  it('should fallback to evaluateOptions.maxConcurrency when cmdObj.maxConcurrency is undefined', async () => {
    const cmdObj = {};
    const evaluateOptions = { maxConcurrency: 3 };

    await doEval(cmdObj, defaultConfig, defaultConfigPath, evaluateOptions);

    expect(evaluate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ maxConcurrency: 3 }),
    );
  });

  it('should fallback to DEFAULT_MAX_CONCURRENCY when both cmdObj and evaluateOptions maxConcurrency are undefined', async () => {
    const cmdObj = {};
    const evaluateOptions = {};

    await doEval(cmdObj, defaultConfig, defaultConfigPath, evaluateOptions);

    expect(evaluate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ maxConcurrency: 4 }),
    );
  });
});

describe('checkCloudPermissions', () => {
  const defaultConfigPath = 'config.yaml';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(promptForEmailUnverified).mockResolvedValue({ emailNeedsValidation: false });
    vi.mocked(checkEmailStatusAndMaybeExit).mockResolvedValue('ok');
  });

  it('should fail when checkCloudPermissions throws an error', async () => {
    // Mock cloudConfig to be enabled
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);

    // Mock checkCloudPermissions to throw an error
    const permissionError = new ConfigPermissionError('Permission denied: insufficient access');
    vi.mocked(checkCloudPermissions).mockRejectedValueOnce(permissionError);

    // Setup the test configuration
    const config = {
      providers: ['openai:gpt-4'],
    } as UnifiedConfig;

    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: {
        prompts: [],
        providers: [{ id: () => 'openai:gpt-4', callApi: async () => ({}) }] as ApiProvider[],
        tests: [],
      },
      basePath: path.resolve('/'),
    });

    const cmdObj = {};

    await expect(doEval(cmdObj, config, defaultConfigPath, {})).rejects.toThrow(
      'Permission denied: insufficient access',
    );

    // Verify checkCloudPermissions was called with the correct arguments
    expect(checkCloudPermissions).toHaveBeenCalledWith(config);

    // Verify that evaluate was not called
    expect(evaluate).not.toHaveBeenCalled();
  });

  it('should call checkCloudPermissions and proceed when it succeeds', async () => {
    // Mock cloudConfig to be enabled
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);

    // Mock checkCloudPermissions to succeed (resolve without throwing)
    vi.mocked(checkCloudPermissions).mockResolvedValueOnce(undefined);

    // Setup the test configuration
    const config = {
      providers: ['openai:gpt-4'],
    } as UnifiedConfig;

    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: {
        prompts: [],
        providers: [{ id: () => 'openai:gpt-4', callApi: async () => ({}) }],
        tests: [],
      },
      basePath: path.resolve('/'),
    });

    const mockEvalRecord = new Eval(config);
    vi.mocked(evaluate).mockResolvedValue(mockEvalRecord);

    const cmdObj = {};

    const result = await doEval(cmdObj, config, defaultConfigPath, {});

    // Verify checkCloudPermissions was called
    expect(checkCloudPermissions).toHaveBeenCalledWith(config);

    // Verify that the function proceeded normally
    expect(result).not.toBeNull();

    // Verify that evaluate was called
    expect(evaluate).toHaveBeenCalled();
  });

  it('should call checkCloudPermissions but skip permission check when cloudConfig is disabled', async () => {
    // Mock cloudConfig to be disabled
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);

    // Mock checkCloudPermissions to succeed (it should return early due to disabled cloud)
    vi.mocked(checkCloudPermissions).mockResolvedValueOnce(undefined);

    // Setup the test configuration
    const config = {
      providers: ['openai:gpt-4'],
    } as UnifiedConfig;

    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: {
        prompts: [],
        providers: [{ id: () => 'openai:gpt-4', callApi: async () => ({}) }],
        tests: [],
      },
      basePath: path.resolve('/'),
    });

    const mockEvalRecord = new Eval(config);
    vi.mocked(evaluate).mockResolvedValue(mockEvalRecord);

    const cmdObj = {};

    await doEval(cmdObj, config, defaultConfigPath, {});

    // Verify checkCloudPermissions was called (but returns early due to disabled cloud)
    expect(checkCloudPermissions).toHaveBeenCalledWith(config);

    // Verify that evaluate was called
    expect(evaluate).toHaveBeenCalled();
  });
});

describe('showRedteamProviderLabelMissingWarning', () => {
  let mockWarn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockWarn = vi.spyOn(logger, 'warn');
  });

  afterEach(() => {
    mockWarn.mockRestore();
  });

  it('should show warning when provider has no label', () => {
    const testSuite = {
      prompts: [],
      providers: [
        {
          label: '',
          id: () => 'test-id',
          callApi: async () => ({ output: 'test' }),
        },
      ],
    } as unknown as TestSuite;

    showRedteamProviderLabelMissingWarning(testSuite);
    expect(mockWarn).toHaveBeenCalledTimes(1);
  });

  it('should not show warning when all providers have labels', () => {
    const testSuite = {
      prompts: [],
      providers: [
        {
          label: 'test-label',
          id: () => 'test-id',
          callApi: async () => ({ output: 'test' }),
        },
      ],
    } as unknown as TestSuite;

    showRedteamProviderLabelMissingWarning(testSuite);
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('should handle empty providers array', () => {
    const testSuite = {
      prompts: [],
      providers: [],
    } as unknown as TestSuite;

    showRedteamProviderLabelMissingWarning(testSuite);
    expect(mockWarn).not.toHaveBeenCalled();
  });
});

describe('doEval with external defaultTest', () => {
  const defaultConfig = {} as UnifiedConfig;
  const defaultConfigPath = 'config.yaml';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveConfigs).mockResolvedValue({
      config: defaultConfig,
      testSuite: {
        prompts: [],
        providers: [],
        defaultTest: undefined,
      },
      basePath: path.resolve('/'),
    });
    vi.mocked(promptForEmailUnverified).mockResolvedValue({ emailNeedsValidation: false });
    vi.mocked(checkEmailStatusAndMaybeExit).mockResolvedValue('ok');
  });

  it('should handle grader option with string defaultTest', async () => {
    const cmdObj = { grader: 'test-grader' };
    const mockProvider = {
      id: () => 'test-grader',
      callApi: async () => ({ output: 'test' }),
    } as ApiProvider;

    vi.mocked(loadApiProvider).mockResolvedValue(mockProvider);

    const testSuite = {
      prompts: [],
      providers: [],
      defaultTest: 'file://defaultTest.yaml',
    } as TestSuite;

    vi.mocked(resolveConfigs).mockResolvedValue({
      config: defaultConfig,
      testSuite,
      basePath: path.resolve('/'),
    });

    await doEval(cmdObj, defaultConfig, defaultConfigPath, {});

    expect(evaluate).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultTest: expect.objectContaining({
          options: expect.objectContaining({
            provider: 'test-grader',
          }),
        }),
      }),
      expect.anything(),
      expect.anything(),
    );
  });

  it('should handle var option with string defaultTest', async () => {
    const cmdObj = { var: { key: 'value' } };

    const testSuite = {
      prompts: [],
      providers: [],
      defaultTest: 'file://defaultTest.yaml',
    } as TestSuite;

    vi.mocked(resolveConfigs).mockResolvedValue({
      config: defaultConfig,
      testSuite,
      basePath: path.resolve('/'),
    });

    await doEval(cmdObj, defaultConfig, defaultConfigPath, {});

    expect(evaluate).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultTest: expect.objectContaining({
          vars: expect.objectContaining({
            key: 'value',
          }),
        }),
      }),
      expect.anything(),
      expect.anything(),
    );
  });

  it('should handle both grader and var options with object defaultTest', async () => {
    const cmdObj = {
      grader: 'test-grader',
      var: { key: 'value' },
    };

    const mockProvider = {
      id: () => 'test-grader',
      callApi: async () => ({ output: 'test' }),
    } as ApiProvider;

    vi.mocked(loadApiProvider).mockResolvedValue(mockProvider);

    const testSuite = {
      prompts: [],
      providers: [],
      defaultTest: {
        options: {},
        assert: [{ type: 'equals' as const, value: 'test' }],
        vars: { existing: 'var' },
      },
    } as TestSuite;

    vi.mocked(resolveConfigs).mockResolvedValue({
      config: defaultConfig,
      testSuite,
      basePath: path.resolve('/'),
    });

    await doEval(cmdObj, defaultConfig, defaultConfigPath, {});

    expect(evaluate).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultTest: expect.objectContaining({
          assert: [{ type: 'equals', value: 'test' }],
          vars: { existing: 'var', key: 'value' },
          options: expect.objectContaining({
            provider: 'test-grader',
          }),
        }),
      }),
      expect.anything(),
      expect.anything(),
    );
  });

  it('should not modify defaultTest when no grader or var options', async () => {
    const cmdObj = {};

    const originalDefaultTest = {
      options: {},
      assert: [{ type: 'equals' as const, value: 'test' }],
      vars: { foo: 'bar' },
    };

    const testSuite = {
      prompts: [],
      providers: [],
      defaultTest: originalDefaultTest,
    } as TestSuite;

    vi.mocked(resolveConfigs).mockResolvedValue({
      config: defaultConfig,
      testSuite,
      basePath: path.resolve('/'),
    });

    await doEval(cmdObj, defaultConfig, defaultConfigPath, {});

    expect(evaluate).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultTest: originalDefaultTest,
      }),
      expect.anything(),
      expect.anything(),
    );
  });
});

describe('Sharing Precedence - Comprehensive Test Coverage', () => {
  const createExplicitSharingCheck = () => async () => {
    const cmdObj = { table: false, write: false };
    const config = { sharing: false } as UnifiedConfig;
    const evalRecord = new Eval(config);

    vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
    vi.mocked(resolveConfigs).mockResolvedValue({
      config,
      testSuite: { prompts: [], providers: [] },
      basePath: path.resolve('/'),
      commandLineOptions: { share: true },
    });
    vi.mocked(evaluate).mockResolvedValue(evalRecord);

    await doEval(cmdObj, config, defaultConfigPath, {});

    expect(createShareableUrl).toHaveBeenCalledWith(expect.any(Eval), { silent: true });
  };

  const defaultConfigPath = '/path/to/config.yaml';
  const defaultConfig = {
    prompts: [],
    providers: [],
  } as UnifiedConfig;

  let mockTokenUsageTracker: Mocked<TokenUsageTracker>;

  beforeEach(() => {
    vi.resetAllMocks();

    // Set up TokenUsageTracker mock - required by generateEvalSummary
    mockTokenUsageTracker = {
      getProviderIds: vi.fn().mockReturnValue([]),
      getProviderUsage: vi.fn(),
      trackUsage: vi.fn(),
      resetAllUsage: vi.fn(),
      resetProviderUsage: vi.fn(),
      getTotalUsage: vi.fn(),
      cleanup: vi.fn(),
    } as any;
    vi.mocked(TokenUsageTracker.getInstance).mockReturnValue(mockTokenUsageTracker);

    // Set up required account mocks
    vi.mocked(promptForEmailUnverified).mockResolvedValue({ emailNeedsValidation: false });
    vi.mocked(checkEmailStatusAndMaybeExit).mockResolvedValue('ok');

    // Set up cloud and sharing mocks
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
    vi.mocked(isSharingEnabled).mockReturnValue(true);
    vi.mocked(createShareableUrl).mockResolvedValue('https://example.com/share/123');

    // Set up config resolution
    vi.mocked(resolveConfigs).mockResolvedValue({
      config: defaultConfig,
      testSuite: {
        prompts: [],
        providers: [],
      },
      basePath: path.resolve('/'),
    });

    // Set up cloud permissions check
    vi.mocked(checkCloudPermissions).mockResolvedValue(undefined);

    // resetAllMocks above wipes the module-level default; restore the empty-Map
    // implementation so unrelated tests don't blow up reading `.size`.
    vi.mocked(checkProviderApiKeys).mockReturnValue(new Map());
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('Priority 1: Explicit disable (CLI --share=false, --no-share, or env var)', () => {
    it('should not share when cmdObj.share = false, regardless of other settings', async () => {
      const cmdObj = { share: false, table: false, write: false };
      const config = { sharing: true } as UnifiedConfig;
      const evalRecord = new Eval(config);

      vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
      vi.mocked(resolveConfigs).mockResolvedValue({
        config,
        testSuite: { prompts: [], providers: [] },
        basePath: path.resolve('/'),
        commandLineOptions: { share: true },
      });
      vi.mocked(evaluate).mockResolvedValue(evalRecord);

      await doEval(cmdObj, config, defaultConfigPath, {});

      expect(createShareableUrl).not.toHaveBeenCalled();
    });

    it('should not share when cmdObj.noShare = true, regardless of other settings', async () => {
      const cmdObj = { noShare: true, table: false, write: false };
      const config = { sharing: true } as UnifiedConfig;
      const evalRecord = new Eval(config);

      vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
      vi.mocked(resolveConfigs).mockResolvedValue({
        config,
        testSuite: { prompts: [], providers: [] },
        basePath: path.resolve('/'),
        commandLineOptions: { share: true },
      });
      vi.mocked(evaluate).mockResolvedValue(evalRecord);

      await doEval(cmdObj, config, defaultConfigPath, {});

      expect(createShareableUrl).not.toHaveBeenCalled();
    });
  });

  describe('Priority 2: Explicit enable via CLI --share=true', () => {
    it('should share when cmdObj.share = true, overriding config.sharing = false', async () => {
      const cmdObj = { share: true, table: false, write: false };
      const config = { sharing: false } as UnifiedConfig;
      const evalRecord = new Eval(config);

      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      vi.mocked(resolveConfigs).mockResolvedValue({
        config,
        testSuite: { prompts: [], providers: [] },
        basePath: path.resolve('/'),
      });
      vi.mocked(evaluate).mockResolvedValue(evalRecord);

      await doEval(cmdObj, config, defaultConfigPath, {});

      expect(createShareableUrl).toHaveBeenCalledWith(expect.any(Eval), { silent: true });
    });

    it('should share when cmdObj.share = true, overriding commandLineOptions.share = false', async () => {
      const cmdObj = { share: true, table: false, write: false };
      const config = {} as UnifiedConfig;
      const evalRecord = new Eval(config);

      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      vi.mocked(resolveConfigs).mockResolvedValue({
        config,
        testSuite: { prompts: [], providers: [] },
        basePath: path.resolve('/'),
        commandLineOptions: { share: false },
      });
      vi.mocked(evaluate).mockResolvedValue(evalRecord);

      await doEval(cmdObj, config, defaultConfigPath, {});

      expect(createShareableUrl).toHaveBeenCalledWith(expect.any(Eval), { silent: true });
    });
  });

  describe('Priority 3: commandLineOptions.share from config file', () => {
    it(
      'should share when commandLineOptions.share = true, overriding config.sharing = false',
      createExplicitSharingCheck(),
    );

    it('should not share when commandLineOptions.share = false, overriding cloud enabled', async () => {
      const cmdObj = { table: false, write: false };
      const config = {} as UnifiedConfig;
      const evalRecord = new Eval(config);

      vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
      vi.mocked(resolveConfigs).mockResolvedValue({
        config,
        testSuite: { prompts: [], providers: [] },
        basePath: path.resolve('/'),
        commandLineOptions: { share: false },
      });
      vi.mocked(evaluate).mockResolvedValue(evalRecord);

      await doEval(cmdObj, config, defaultConfigPath, {});

      expect(createShareableUrl).not.toHaveBeenCalled();
    });
  });

  describe('Priority 4: config.sharing from config file', () => {
    it('should share when config.sharing = true', async () => {
      const cmdObj = { table: false, write: false };
      const config = { sharing: true } as UnifiedConfig;
      const evalRecord = new Eval(config);

      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      vi.mocked(resolveConfigs).mockResolvedValue({
        config,
        testSuite: { prompts: [], providers: [] },
        basePath: path.resolve('/'),
      });
      vi.mocked(evaluate).mockResolvedValue(evalRecord);

      await doEval(cmdObj, config, defaultConfigPath, {});

      expect(createShareableUrl).toHaveBeenCalledWith(expect.any(Eval), { silent: true });
    });

    it('should not share when config.sharing = false, overriding cloud enabled', async () => {
      const cmdObj = { table: false, write: false };
      const config = { sharing: false } as UnifiedConfig;
      const evalRecord = new Eval(config);

      vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
      vi.mocked(resolveConfigs).mockResolvedValue({
        config,
        testSuite: { prompts: [], providers: [] },
        basePath: path.resolve('/'),
      });
      vi.mocked(evaluate).mockResolvedValue(evalRecord);

      await doEval(cmdObj, config, defaultConfigPath, {});

      expect(createShareableUrl).not.toHaveBeenCalled();
    });

    it('should share when config.sharing is an object (custom API URL)', async () => {
      const cmdObj = { table: false, write: false };
      const config = { sharing: { apiBaseUrl: 'https://custom.api.url' } } as UnifiedConfig;
      const evalRecord = new Eval(config);

      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      vi.mocked(resolveConfigs).mockResolvedValue({
        config,
        testSuite: { prompts: [], providers: [] },
        basePath: path.resolve('/'),
      });
      vi.mocked(evaluate).mockResolvedValue(evalRecord);

      await doEval(cmdObj, config, defaultConfigPath, {});

      expect(createShareableUrl).toHaveBeenCalledWith(expect.any(Eval), { silent: true });
    });
  });

  describe('Priority 5: Default to cloud auto-share when nothing explicitly set', () => {
    it('should share when cloud is enabled and no other settings are specified', async () => {
      const cmdObj = { table: false, write: false };
      const config = {} as UnifiedConfig;
      const evalRecord = new Eval(config);

      vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
      vi.mocked(resolveConfigs).mockResolvedValue({
        config,
        testSuite: { prompts: [], providers: [] },
        basePath: path.resolve('/'),
      });
      vi.mocked(evaluate).mockResolvedValue(evalRecord);

      await doEval(cmdObj, config, defaultConfigPath, {});

      expect(createShareableUrl).toHaveBeenCalledWith(expect.any(Eval), { silent: true });
    });

    it('should not share when cloud is disabled and no other settings are specified', async () => {
      const cmdObj = { table: false, write: false };
      const config = {} as UnifiedConfig;
      const evalRecord = new Eval(config);

      vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
      vi.mocked(resolveConfigs).mockResolvedValue({
        config,
        testSuite: { prompts: [], providers: [] },
        basePath: path.resolve('/'),
      });
      vi.mocked(evaluate).mockResolvedValue(evalRecord);

      await doEval(cmdObj, config, defaultConfigPath, {});

      expect(createShareableUrl).not.toHaveBeenCalled();
    });
  });

  describe('Edge cases and complex scenarios', () => {
    it('should handle config.sharing = undefined explicitly (not just missing)', async () => {
      const cmdObj = { table: false, write: false };
      const config = { sharing: undefined } as UnifiedConfig;
      const evalRecord = new Eval(config);

      vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
      vi.mocked(resolveConfigs).mockResolvedValue({
        config,
        testSuite: { prompts: [], providers: [] },
        basePath: path.resolve('/'),
      });
      vi.mocked(evaluate).mockResolvedValue(evalRecord);

      await doEval(cmdObj, config, defaultConfigPath, {});

      expect(createShareableUrl).toHaveBeenCalledWith(expect.any(Eval), { silent: true });
    });

    it(
      'should respect commandLineOptions.share = true even when config.sharing = false and cloud disabled',
      createExplicitSharingCheck(),
    );

    it.each([false, true])('prints the signed-out summary (write=%s)', async (write) => {
      const description = 'View results: repeated case';
      const row = createEvaluateResult({ description, repeatGroupId: 'g', repeatIndex: 0 });
      const summary = calculateRepeatStability([row, { ...row, repeatIndex: 1, success: false }]);
      vi.mocked(isSharingEnabled).mockReturnValue(false);
      vi.mocked(evaluate).mockImplementationOnce(async (_suite, record) => {
        const evaluation = record as Eval;
        vi.spyOn(evaluation, 'getObservedRepeatStability').mockResolvedValue(summary);
        return evaluation;
      });

      const info = vi.spyOn(logger, 'info').mockImplementation(() => logger);
      try {
        await doEval({ share: true, table: false, write }, defaultConfig, defaultConfigPath, {});

        const lines = info.mock.calls.map(([message]) => String(message));
        const completion = lines.findIndex((line) => line.includes('Eval complete'));
        expect(completion).toBeGreaterThanOrEqual(0);
        expect(lines[completion + 1].includes('You need to have a cloud account')).toBe(write);
        expect(createShareableUrl).not.toHaveBeenCalled();
        expect(info).toHaveBeenCalledWith(expect.stringContaining(description));
        expect(info).toHaveBeenCalledWith(expect.stringContaining('Results:'));
        expect(info).toHaveBeenCalledWith(expect.stringContaining('Duration:'));
      } finally {
        info.mockRestore();
      }
    });
  });

  describe('Full precedence verification matrix', () => {
    const testMatrix = [
      {
        cmdShare: false,
        cmdNoShare: undefined,
        cloShare: undefined,
        cfgShare: undefined,
        cloudEnabled: false,
        expectedToShare: false,
        description: 'CLI --share=false blocks everything',
      },
      {
        cmdShare: false,
        cmdNoShare: undefined,
        cloShare: true,
        cfgShare: true,
        cloudEnabled: true,
        expectedToShare: false,
        description: 'CLI --share=false overrides all other enables',
      },
      {
        cmdShare: undefined,
        cmdNoShare: true,
        cloShare: true,
        cfgShare: true,
        cloudEnabled: true,
        expectedToShare: false,
        description: 'CLI --no-share overrides all other enables',
      },
      {
        cmdShare: true,
        cmdNoShare: undefined,
        cloShare: false,
        cfgShare: false,
        cloudEnabled: false,
        expectedToShare: true,
        description: 'CLI --share=true overrides all disables',
      },
      {
        cmdShare: undefined,
        cmdNoShare: undefined,
        cloShare: true,
        cfgShare: false,
        cloudEnabled: false,
        expectedToShare: true,
        description: 'commandLineOptions.share=true overrides config.sharing=false',
      },
      {
        cmdShare: undefined,
        cmdNoShare: undefined,
        cloShare: false,
        cfgShare: true,
        cloudEnabled: true,
        expectedToShare: false,
        description: 'commandLineOptions.share=false overrides config and cloud',
      },
      {
        cmdShare: undefined,
        cmdNoShare: undefined,
        cloShare: undefined,
        cfgShare: true,
        cloudEnabled: false,
        expectedToShare: true,
        description: 'config.sharing=true enables sharing',
      },
      {
        cmdShare: undefined,
        cmdNoShare: undefined,
        cloShare: undefined,
        cfgShare: false,
        cloudEnabled: true,
        expectedToShare: false,
        description: 'config.sharing=false blocks cloud auto-share',
      },
      {
        cmdShare: undefined,
        cmdNoShare: undefined,
        cloShare: undefined,
        cfgShare: undefined,
        cloudEnabled: true,
        expectedToShare: true,
        description: 'cloud enabled auto-shares when nothing set',
      },
      {
        cmdShare: undefined,
        cmdNoShare: undefined,
        cloShare: undefined,
        cfgShare: undefined,
        cloudEnabled: false,
        expectedToShare: false,
        description: 'no sharing when nothing enables it',
      },
    ] as const;

    testMatrix.forEach(
      ({
        cmdShare,
        cmdNoShare,
        cloShare,
        cfgShare,
        cloudEnabled,
        expectedToShare,
        description,
      }) => {
        it(description, async () => {
          const cmdObj: any = { table: false, write: false };
          if (cmdShare !== undefined) {
            cmdObj.share = cmdShare;
          }
          if (cmdNoShare !== undefined) {
            cmdObj.noShare = cmdNoShare;
          }

          const config = (cfgShare === undefined ? {} : { sharing: cfgShare }) as UnifiedConfig;
          const evalRecord = new Eval(config);

          // Use mockReturnValue for synchronous returns, mockResolvedValue for async
          vi.mocked(cloudConfig.isEnabled).mockReturnValue(cloudEnabled);
          vi.mocked(resolveConfigs).mockResolvedValue({
            config,
            testSuite: { prompts: [], providers: [] },
            basePath: path.resolve('/'),
            commandLineOptions: cloShare === undefined ? undefined : { share: cloShare },
          });
          vi.mocked(evaluate).mockResolvedValue(evalRecord);

          await doEval(cmdObj, config, defaultConfigPath, {});

          if (expectedToShare) {
            expect(createShareableUrl).toHaveBeenCalledWith(expect.any(Eval), { silent: true });
          } else {
            expect(createShareableUrl).not.toHaveBeenCalled();
          }
        });
      },
    );
  });
});

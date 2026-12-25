import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { retryCommand } from '../../src/node/retry';
import { isSharingEnabled } from '../../src/share';
import { resolveConfigs } from '../../src/util/config/load';
import { shouldShareResults } from '../../src/util/sharing';

import type { TestSuite, UnifiedConfig } from '../../src/types/index';

const dbMocks = vi.hoisted(() => {
  const errorRows: Array<{
    id: string;
  }> = [];
  const affectedEvalRows: Array<{
    evalId: string;
  }> = [];
  const errorRowsAll = vi.fn(async () => errorRows);
  const affectedEvalRowsAll = vi.fn(async () => affectedEvalRows);
  const deleteRun = vi.fn(async () => undefined);
  const db = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          all: errorRowsAll,
        })),
      })),
    })),
    selectDistinct: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          all: affectedEvalRowsAll,
        })),
      })),
    })),
    delete: vi.fn(() => ({
      where: vi.fn(() => ({
        run: deleteRun,
      })),
    })),
  };
  return {
    affectedEvalRows,
    db,
    deleteRun,
    errorRows,
  };
});
vi.mock('../../src/database/index', () => ({
  getDb: vi.fn(async () => dbMocks.db),
}));
vi.mock('../../src/evaluator');
vi.mock('../../src/logger');
vi.mock('../../src/models/eval');
vi.mock('../../src/models/evalMutation');
vi.mock('../../src/share');
vi.mock('../../src/util/config/load', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/util/config/load')>()),
  resolveConfigs: vi.fn(),
}));
vi.mock('../../src/util/output');
vi.mock('../../src/util/sharing');
const testSuite = {
  prompts: [],
  providers: [
    {
      id: () => 'echo',
      label: 'selected-target',
      callApi: vi.fn(),
    },
  ],
  tests: [],
} as unknown as TestSuite;
function createEval(overrides: Partial<Eval> = {}): Eval {
  return {
    id: 'eval-123',
    config: {},
    persisted: false,
    prompts: [],
    addPrompts: vi.fn().mockResolvedValue(undefined),
    fetchResultsBatched: vi.fn(async function* () {}),
    ...overrides,
  } as unknown as Eval;
}
function mockResolvedConfig({
  commandLineOptions,
  config,
  providers,
}: {
  commandLineOptions?: Record<string, unknown>;
  config?: Record<string, unknown>;
  providers?: TestSuite['providers'];
} = {}) {
  vi.mocked(resolveConfigs).mockResolvedValue({
    basePath: '/workspace',
    commandLineOptions,
    config: (config ?? {}) as UnifiedConfig,
    testSuite: providers
      ? {
          ...testSuite,
          providers,
        }
      : testSuite,
  });
}
describe('retryCommand', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMocks.errorRows.splice(0);
    dbMocks.affectedEvalRows.splice(0);
    cliState.resume = false;
    cliState.retryMode = false;
    cliState.maxConcurrency = undefined;
    vi.mocked(shouldShareResults).mockReturnValue(false);
    vi.mocked(isSharingEnabled).mockReturnValue(false);
  });
  afterEach(() => {
    vi.resetAllMocks();
    dbMocks.errorRows.splice(0);
    dbMocks.affectedEvalRows.splice(0);
    cliState.resume = false;
    cliState.retryMode = false;
    cliState.maxConcurrency = undefined;
  });
  it('resolves a saved evaluation relative to its persisted config base path', async () => {
    const originalEval = createEval({
      runtimeOptions: {
        providerFilter: 'selected-target',
        configBasePath: '/workspace/configs',
      },
    });
    vi.mocked(Eval.findById).mockResolvedValue(originalEval);
    dbMocks.errorRows.push({
      id: 'error-result-1',
    });
    mockResolvedConfig();
    vi.mocked(evaluate).mockResolvedValue(createEval());
    await retryCommand(originalEval.id, {});
    expect(resolveConfigs).toHaveBeenCalledWith(
      {
        filterProviders: 'selected-target',
      },
      { ...originalEval.config, basePath: '/workspace/configs' },
    );
  });
  it('preserves error results when file-backed matrix values changed', async () => {
    const originalEval = createEval({
      runtimeOptions: {
        configBasePath: '/workspace/configs',
        matrixValuesFingerprint: 'original-fingerprint',
      },
    });
    vi.mocked(Eval.findById).mockResolvedValue(originalEval);
    dbMocks.errorRows.push({
      id: 'error-result-1',
    });
    mockResolvedConfig();
    vi.mocked(evaluate).mockImplementation(async (_testSuite, _evalRecord, options) => {
      expect(options).toEqual(
        expect.objectContaining({
          expectedMatrixValuesFingerprint: 'original-fingerprint',
          varValuesBasePath: '/workspace/configs',
        }),
      );
      throw new Error(options.matrixValuesFingerprintError);
    });
    await expect(retryCommand(originalEval.id, {})).rejects.toThrow(
      'The $values files used by evaluation eval-123 have changed',
    );
    expect(evaluate).toHaveBeenCalledOnce();
    expect(dbMocks.deleteRun).not.toHaveBeenCalled();
  });
  it('validates file-backed matrix values when retrying with an explicit config', async () => {
    const originalEval = createEval({
      runtimeOptions: {
        configBasePath: '/workspace/original',
        matrixValuesFingerprint: 'original-fingerprint',
      },
    });
    vi.mocked(Eval.findById).mockResolvedValue(originalEval);
    dbMocks.errorRows.push({
      id: 'error-result-1',
    });
    mockResolvedConfig();
    vi.mocked(evaluate).mockImplementation(async (_testSuite, _evalRecord, options) => {
      expect(options).toEqual(
        expect.objectContaining({
          expectedMatrixValuesFingerprint: 'original-fingerprint',
          varValuesBasePath: '/workspace',
        }),
      );
      throw new Error(options.matrixValuesFingerprintError);
    });
    await expect(
      retryCommand(originalEval.id, {
        config: 'retry.yaml',
      }),
    ).rejects.toThrow('The $values files used by evaluation eval-123 have changed');
    expect(evaluate).toHaveBeenCalledOnce();
    expect(dbMocks.deleteRun).not.toHaveBeenCalled();
  });
});

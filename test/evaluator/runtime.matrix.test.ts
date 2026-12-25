import * as runExtensionHookModule from '../../src/evaluatorHelpers';

setupCase(() => {
  vi.spyOn(runExtensionHookModule, 'runExtensionHook');
});

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  expect,
  it,
  beforeAll as migrate,
  afterEach as release,
  beforeEach as setupCase,
  vi,
} from 'vitest';
import { evaluate } from '../../src/evaluator';
import { runExtensionHook } from '../../src/evaluatorHelpers';
import { runDbMigrations as migrateDatabase } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { getVarValuesFingerprint } from '../../src/node/evaluatorRuntime';
import { type TestSuite } from '../../src/types/index';
import { createMockProvider as providerFixture } from '../factories/provider';
import { toPrompt } from './helpers';

const mockApiProvider = providerFixture({
  id: 'test-provider',
  response: {
    output: 'Test output',
    tokenUsage: { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 },
  },
});

import { describe as describeEvaluator } from 'vitest';

function createMatrixEvalRecord(): Eval {
  return new Eval(
    {},
    {
      id: randomUUID(),
      persisted: false,
    },
  );
}
describeEvaluator('evaluator runtime ports', () => {
  it('snapshots only range-selected scenario rows', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-matrix-runtime-'));
    try {
      fs.writeFileSync(path.join(tempDir, 'used.yaml'), '- English\n');
      const evalRecord = createMatrixEvalRecord();
      const testSuite: TestSuite = {
        providers: [mockApiProvider],
        prompts: [toPrompt('Language: {{language}}')],
        scenarios: [
          {
            config: [
              {
                vars: {
                  language: {
                    $values: 'file://used.yaml',
                  },
                },
              },
              {
                vars: {
                  language: {
                    $values: 'file://missing.yaml',
                  },
                },
              },
            ],
            tests: [{}],
          },
        ],
      };
      await evaluate(testSuite, evalRecord, {
        filterRange: '0:1',
        varValuesBasePath: tempDir,
      });
      expect(mockApiProvider.callApi).toHaveBeenCalledOnce();
      expect(evalRecord.runtimeOptions?.matrixValuesFingerprint).toBeDefined();
    } finally {
      fs.rmSync(tempDir, {
        recursive: true,
        force: true,
      });
    }
  });
  it('snapshots effective variables after default and scenario overrides', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-matrix-runtime-'));
    try {
      fs.writeFileSync(path.join(tempDir, 'used.yaml'), '- English\n');
      const testSuite: TestSuite = {
        providers: [mockApiProvider],
        prompts: [toPrompt('Language: {{language}}')],
        defaultTest: {
          vars: {
            language: {
              $values: 'file://missing-default.yaml',
            },
          },
        },
        tests: [
          {
            vars: {
              language: {
                $values: 'file://used.yaml',
              },
            },
          },
        ],
        scenarios: [
          {
            config: [
              {
                vars: {
                  language: {
                    $values: 'file://missing-scenario.yaml',
                  },
                },
              },
            ],
            tests: [
              {
                vars: {
                  language: {
                    $values: 'file://used.yaml',
                  },
                },
              },
            ],
          },
        ],
      };
      await evaluate(testSuite, createMatrixEvalRecord(), {
        varValuesBasePath: tempDir,
      });
      expect(mockApiProvider.callApi).toHaveBeenCalledTimes(2);
    } finally {
      fs.rmSync(tempDir, {
        recursive: true,
        force: true,
      });
    }
  });
  it('snapshots the suite returned by beforeAll extensions', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-matrix-runtime-'));
    try {
      fs.writeFileSync(path.join(tempDir, 'created-by-hook.yaml'), '- English\n');
      vi.mocked(runExtensionHook).mockImplementation(async (_extensions, hookName, context) => {
        if (hookName !== 'beforeAll') {
          return context;
        }
        return {
          ...context,
          suite: {
            ...(
              context as {
                suite: TestSuite;
              }
            ).suite,
            tests: [
              {
                vars: {
                  language: {
                    $values: 'file://created-by-hook.yaml',
                  },
                },
              },
            ],
          },
        };
      });
      const evalRecord = createMatrixEvalRecord();
      const testSuite: TestSuite = {
        providers: [mockApiProvider],
        prompts: [toPrompt('Language: {{language}}')],
        tests: [
          {
            vars: {
              language: {
                $values: 'file://missing-before-hook.yaml',
              },
            },
          },
        ],
        extensions: ['file://hook.js'],
      };
      await evaluate(testSuite, evalRecord, {
        varValuesBasePath: tempDir,
      });
      expect(mockApiProvider.callApi).toHaveBeenCalledOnce();
      expect(evalRecord.runtimeOptions?.matrixValuesFingerprint).toBeDefined();
    } finally {
      fs.rmSync(tempDir, {
        recursive: true,
        force: true,
      });
    }
  });
  it('rejects replay when matrix directive order changes', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-matrix-runtime-'));
    try {
      fs.writeFileSync(path.join(tempDir, 'a.yaml'), '- A\n');
      fs.writeFileSync(path.join(tempDir, 'b.yaml'), '- B\n');
      const originalTests = [
        {
          vars: {
            value: [
              {
                $values: 'file://a.yaml',
              },
              {
                $values: 'file://b.yaml',
              },
            ],
          },
        },
      ];
      const expectedMatrixValuesFingerprint = getVarValuesFingerprint(originalTests, tempDir);
      const testSuite: TestSuite = {
        providers: [mockApiProvider],
        prompts: [toPrompt('{{value}}')],
        tests: [
          {
            vars: {
              value: [
                {
                  $values: 'file://b.yaml',
                },
                {
                  $values: 'file://a.yaml',
                },
              ],
            },
          },
        ],
      };
      await expect(
        evaluate(testSuite, createMatrixEvalRecord(), {
          expectedMatrixValuesFingerprint,
          matrixValuesFingerprintError: 'matrix order changed',
          varValuesBasePath: tempDir,
        }),
      ).rejects.toThrow('matrix order changed');
      expect(mockApiProvider.callApi).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tempDir, {
        recursive: true,
        force: true,
      });
    }
  });
  it('does not snapshot literal values when expansion is disabled', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-matrix-runtime-'));
    try {
      const evalRecord = createMatrixEvalRecord();
      const testSuite: TestSuite = {
        providers: [mockApiProvider],
        prompts: [toPrompt('{{language}}')],
        tests: [
          {
            vars: {
              language: {
                $values: 'file://missing.yaml',
              },
            },
            options: {
              disableVarExpansion: true,
            },
          },
        ],
      };
      await evaluate(testSuite, evalRecord, {
        varValuesBasePath: tempDir,
      });
      expect(mockApiProvider.callApi).toHaveBeenCalledOnce();
      expect(evalRecord.runtimeOptions?.matrixValuesFingerprint).toBeUndefined();
    } finally {
      fs.rmSync(tempDir, {
        recursive: true,
        force: true,
      });
    }
  });
});

migrate(() => migrateDatabase());
setupCase(() => {
  vi.clearAllMocks();
});
release(() => {
  vi.restoreAllMocks();
});

it('refuses a remote matrix directive before accessing the local file', async () => {
  await expect(
    evaluate(
      {
        providers: [mockApiProvider],
        prompts: [toPrompt('q')],
        tests: [
          {
            vars: { v: { $values: 'file://missing.yaml' } },
            metadata: { __promptfoo: { remote: true } },
          },
        ],
      },
      createMatrixEvalRecord(),
      {},
    ),
  ).rejects.toThrow('Remote tests cannot load matrix files');
  expect(mockApiProvider.callApi).not.toHaveBeenCalled();
});

it.each([
  [null, 'no matrix expansion fingerprint'],
  ['disabled:original', 'Matrix expansion mode changed'],
] as const)(
  'rejects replay from %s before attempting to load a new local file',
  async (expectedMatrixValuesFingerprint, reason) => {
    await expect(
      evaluate(
        {
          providers: [mockApiProvider],
          prompts: [toPrompt('{{item}}')],
          tests: [{ vars: { item: { $values: 'file://missing.yaml' } } }],
        },
        createMatrixEvalRecord(),
        { expectedMatrixValuesFingerprint },
      ),
    ).rejects.toThrow(reason);
  },
);

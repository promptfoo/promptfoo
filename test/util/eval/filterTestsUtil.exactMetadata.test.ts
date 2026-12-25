import { beforeEach, describe, expect, it, vi } from 'vitest';
import Eval from '../../../src/models/eval';
import { ResultFailureReason } from '../../../src/types/index';
import {
  filterTestsByResults,
  isStoredProviderAllowed,
  topLevelResultMatchContext,
} from '../../../src/util/eval/filterTestsUtil';
import { providerDeclarations } from '../../../src/util/gradingProvider';
import * as util from '../../../src/util/index';

import type {
  EvaluateResult,
  Prompt,
  ProviderResponse,
  TestCase,
  TestSuite,
} from '../../../src/types/index';

vi.mock('../../../src/models/eval', () => ({
  default: {
    findById: vi.fn(),
  },
}));
vi.mock('../../../src/util', async () => ({
  ...(await vi.importActual('../../../src/util')),
  readOutput: vi.fn(),
  resultIsForTestCase: vi.fn().mockImplementation(function (result, test) {
    return result.testCase === test;
  }),
}));
const createMockTokenUsage = () => ({
  total: 0,
  prompt: 0,
  completion: 0,
  cached: 0,
  numRequests: 0,
  completionDetails: {
    reasoning: 0,
    acceptedPrediction: 0,
    rejectedPrediction: 0,
  },
  assertions: {
    total: 0,
    prompt: 0,
    completion: 0,
    cached: 0,
  },
});
const createFailedStats = () => ({
  successes: 0,
  failures: 1,
  errors: 0,
  tokenUsage: createMockTokenUsage(),
});
describe('filterTestsUtil', () => {
  describe('filterTestsByResults', () => {
    const mockTestSuite: TestSuite = {
      prompts: [],
      providers: [],
      tests: [
        {
          vars: {
            var1: 'test1',
          },
          assert: [],
        },
        {
          vars: {
            var1: 'test2',
          },
          assert: [],
        },
        {
          vars: {
            var1: 'test3',
          },
          assert: [],
        },
      ],
    };
    const mockPrompt: Prompt = {
      raw: 'test prompt',
      display: 'test prompt',
      label: 'Test Prompt',
    };
    const mockResponse: ProviderResponse = {
      output: 'response',
      tokenUsage: {
        total: 0,
        prompt: 0,
        completion: 0,
      },
    };
    const mockResults: EvaluateResult[] = [
      {
        vars: {
          var1: 'test1',
        },
        success: true,
        provider: {
          id: 'test-provider',
          label: 'Test Provider',
        },
        prompt: mockPrompt,
        response: mockResponse,
        promptIdx: 0,
        testIdx: 0,
        testCase: mockTestSuite.tests![0],
        promptId: 'test-prompt',
        latencyMs: 0,
        failureReason: ResultFailureReason.NONE,
        score: 1,
        namedScores: {},
      },
      {
        vars: {
          var1: 'test2',
        },
        success: false,
        failureReason: ResultFailureReason.ASSERT,
        provider: {
          id: 'test-provider',
          label: 'Test Provider',
        },
        prompt: mockPrompt,
        response: mockResponse,
        promptIdx: 0,
        testIdx: 1,
        testCase: mockTestSuite.tests![1],
        promptId: 'test-prompt',
        latencyMs: 0,
        score: 0,
        namedScores: {},
      },
      {
        vars: {
          var1: 'test3',
        },
        success: false,
        failureReason: ResultFailureReason.ERROR,
        provider: {
          id: 'test-provider',
          label: 'Test Provider',
        },
        prompt: mockPrompt,
        response: mockResponse,
        promptIdx: 0,
        testIdx: 2,
        testCase: mockTestSuite.tests![2],
        promptId: 'test-prompt',
        latencyMs: 0,
        score: 0,
        namedScores: {},
      },
    ];
    const mockTokenUsage = createMockTokenUsage();
    beforeEach(() => {
      vi.resetAllMocks();
      vi.mocked(util.resultIsForTestCase).mockImplementation(function (result, test) {
        return result.testCase === test;
      });
    });
    describe('with file path', () => {
      beforeEach(() => {
        vi.mocked(util.readOutput).mockReturnValue({
          evalId: null,
          results: {
            version: 2,
            timestamp: new Date().toISOString(),
            results: mockResults,
            table: {
              head: {
                prompts: [],
                vars: [],
              },
              body: [],
            },
            stats: {
              successes: 0,
              failures: 0,
              errors: 0,
              tokenUsage: mockTokenUsage,
            },
          },
          config: {},
          shareableUrl: null,
        });
      });
      it('passes complete file config provenance through the shared results cache', async () => {
        const output = {
          evalId: null,
          results: {
            version: 3 as const,
            timestamp: new Date().toISOString(),
            results: mockResults,
            table: {
              head: {
                prompts: [],
                vars: [],
              },
              body: [],
            },
            stats: {
              successes: 0,
              failures: 2,
              errors: 0,
              tokenUsage: mockTokenUsage,
            },
          },
          config: {
            prompts: [],
            providers: [],
            tests: [],
          },
          shareableUrl: null,
        };
        vi.mocked(util.readOutput).mockReturnValue(output as any);
        const includesResult = vi.fn(
          (
            _result: EvaluateResult,
            source?: {
              hasScenarios?: boolean;
            },
          ) => source?.hasScenarios !== false,
        );
        const resultLoadCache = new Map();
        const context = {
          includesResult,
          matchesTest: () => false,
          resultLoadCache,
        };
        const selected = await Promise.all([
          filterTestsByResults(mockTestSuite, 'complete.json', () => true, undefined, context),
          filterTestsByResults(mockTestSuite, 'complete.json', () => true, undefined, context),
        ]);
        expect(selected).toEqual([[], []]);
        expect(util.readOutput).toHaveBeenCalledTimes(1);
        expect(includesResult).toHaveBeenCalledWith(mockResults[0], {
          hasScenarios: false,
        });
      });
      it('keeps old partial file config provenance unknown', async () => {
        const includesResult = vi.fn(() => false);
        await filterTestsByResults(mockTestSuite, 'results.json', () => true, undefined, {
          includesResult,
          matchesTest: () => false,
        });
        expect(includesResult).toHaveBeenCalledWith(mockResults[0], {});
      });
      it('infers generated scenario IDs only from undeclared IDs in a complete saved config', async () => {
        const scenarioResult = {
          ...mockResults[1],
          testCase: {
            ...mockResults[1].testCase,
            metadata: {
              conversationId: '__scenario_0__',
            },
          },
        };
        const config = {
          prompts: [],
          providers: [],
          tests: [],
          scenarios: [
            {
              config: [{}],
              tests: [],
            },
          ],
        };
        const output = {
          evalId: null,
          results: {
            version: 3,
            timestamp: new Date().toISOString(),
            results: [mockResults[0], scenarioResult],
            table: {
              head: {
                prompts: [],
                vars: [],
              },
              body: [],
            },
            stats: {
              successes: 0,
              failures: 1,
              errors: 0,
              tokenUsage: mockTokenUsage,
            },
          },
          config,
          shareableUrl: null,
        };
        vi.mocked(util.readOutput).mockReturnValue(output as any);
        const includesResult = vi.fn(() => false);
        const context = {
          includesResult,
          matchesTest: () => false,
        };
        await filterTestsByResults(mockTestSuite, 'generated.json', () => true, undefined, context);
        expect(includesResult).toHaveBeenCalledWith(mockResults[0], {
          hasScenarios: true,
          generatedScenarioIdsObserved: true,
        });
        vi.mocked(util.readOutput).mockReturnValue({
          ...output,
          config: {
            ...config,
            scenarios: [
              {
                config: [
                  {
                    metadata: {
                      conversationId: '__scenario_0__',
                    },
                  },
                ],
                tests: [],
              },
            ],
          },
        } as any);
        includesResult.mockClear();
        await filterTestsByResults(mockTestSuite, 'explicit.json', () => true, undefined, context);
        expect(includesResult).toHaveBeenCalledWith(mockResults[0], {
          hasScenarios: true,
          generatedScenarioIdsObserved: false,
        });
      });
      it('keeps generated-ID evidence unknown when saved metadata sources are unresolved', async () => {
        const output = {
          evalId: null,
          results: {
            version: 3,
            timestamp: new Date().toISOString(),
            results: [
              {
                ...mockResults[1],
                testCase: {
                  ...mockResults[1].testCase,
                  metadata: {
                    conversationId: '__scenario_0__',
                  },
                },
              },
            ],
            table: {
              head: {
                prompts: [],
                vars: [],
              },
              body: [],
            },
            stats: {
              successes: 0,
              failures: 1,
              errors: 0,
              tokenUsage: mockTokenUsage,
            },
          },
          config: {
            prompts: [],
            providers: [],
            tests: [],
            scenarios: [
              {
                config: [{}],
                tests: [{}],
              },
            ],
            defaultTest: 'file://old-default.yaml',
          },
          shareableUrl: null,
        };
        vi.mocked(util.readOutput).mockReturnValue(output as any);
        const includesResult = vi.fn(() => false);
        const context = {
          includesResult,
          matchesTest: () => false,
        };
        await filterTestsByResults(
          mockTestSuite,
          'unresolved-default.json',
          () => true,
          undefined,
          context,
        );
        expect(includesResult).toHaveBeenCalledWith(expect.anything(), {
          hasScenarios: true,
        });
        vi.mocked(util.readOutput).mockReturnValue({
          ...output,
          config: {
            ...output.config,
            defaultTest: undefined,
            scenarios: [
              {
                config: [{}],
                tests: 'file://old-tests.yaml',
              },
            ],
          },
        } as any);
        includesResult.mockClear();
        await filterTestsByResults(
          mockTestSuite,
          'unresolved-tests.json',
          () => true,
          undefined,
          context,
        );
        expect(includesResult).toHaveBeenCalledWith(expect.anything(), {
          hasScenarios: true,
        });
      });
      it('does not extract a marked removed scenario', async () => {
        const saved = {
          ...mockResults[1],
          metadata: {
            __promptfoo: {
              evalOrigin: 'scenario',
            },
          },
          testCase: {
            ...mockResults[1].testCase,
            metadata: {
              role: 'common',
              conversationId: 'stable-A',
            },
          },
        };
        vi.mocked(util.readOutput).mockReturnValue({
          evalId: null,
          results: {
            version: 3,
            timestamp: new Date().toISOString(),
            results: [saved],
            table: {
              head: {
                prompts: [],
                vars: [],
              },
              body: [],
            },
            stats: {
              successes: 0,
              failures: 1,
              errors: 0,
              tokenUsage: mockTokenUsage,
            },
          },
          config: {
            prompts: [],
            providers: [],
            tests: [],
            scenarios: [
              {
                config: [
                  {
                    metadata: {
                      role: 'common',
                      conversationId: 'stable-A',
                    },
                  },
                ],
                tests: [
                  {
                    vars: {
                      var1: 'test2',
                    },
                  },
                ],
              },
            ],
          },
          shareableUrl: null,
        } as any);
        const currentSuite: TestSuite = {
          prompts: [],
          providers: [],
          tests: [],
          scenarios: [
            {
              config: [{}],
              tests: [
                {
                  vars: {
                    var1: 'test2',
                  },
                },
              ],
            },
          ],
        };
        const selected = await filterTestsByResults(
          currentSuite,
          'saved-explicit.json',
          () => true,
          undefined,
          topLevelResultMatchContext(currentSuite),
        );
        expect(selected).toEqual([]);
      });
      it('keeps one historical top-level timeout when old rows have ambiguous origin', async () => {
        const saved = {
          ...mockResults[1],
          success: false,
          failureReason: ResultFailureReason.ERROR,
          error: 'Evaluation timed out after 10ms',
          vars: {
            caseId: 'shared',
          },
          testCase: {
            vars: {
              caseId: 'shared',
            },
            metadata: {
              role: 'common',
              conversationId: 'stable-shared',
            },
          },
        };
        vi.mocked(util.readOutput).mockReturnValue({
          evalId: null,
          results: {
            version: 3,
            timestamp: new Date().toISOString(),
            results: [
              {
                ...saved,
                testIdx: 0,
              },
              {
                ...saved,
                testIdx: 1,
              },
            ],
            table: {
              head: {
                prompts: [],
                vars: [],
              },
              body: [],
            },
            stats: {
              successes: 0,
              failures: 0,
              errors: 2,
              tokenUsage: mockTokenUsage,
            },
          },
          config: {
            prompts: [],
            providers: [],
            tests: [],
            scenarios: [
              {
                config: [
                  {
                    metadata: {
                      role: 'common',
                      conversationId: 'stable-shared',
                    },
                  },
                ],
                tests: [
                  {
                    vars: {
                      caseId: 'shared',
                    },
                  },
                ],
              },
            ],
          },
          shareableUrl: null,
        } as any);
        const currentSuite: TestSuite = {
          prompts: [],
          providers: [],
          tests: [],
          scenarios: [
            {
              config: [{}],
              tests: [
                {
                  vars: {
                    caseId: 'other',
                  },
                },
              ],
            },
          ],
        };
        const selected = await filterTestsByResults(
          currentSuite,
          'legacy-ambiguous.json',
          () => true,
          undefined,
          topLevelResultMatchContext(currentSuite),
        );
        expect(selected).toHaveLength(1);
        expect(selected[0]?.vars?.caseId).toBe('shared');
        const retainedScenarioSuite: TestSuite = {
          ...currentSuite,
          scenarios: [
            {
              config: [
                {
                  metadata: {
                    role: 'common',
                    conversationId: 'stable-shared',
                  },
                },
              ],
              tests: [
                {
                  vars: {
                    caseId: 'shared',
                  },
                },
              ],
            },
          ],
        };
        const retainedSelected = await filterTestsByResults(
          retainedScenarioSuite,
          'legacy-ambiguous.json',
          () => true,
          undefined,
          topLevelResultMatchContext(retainedScenarioSuite),
        );
        expect(retainedSelected).toHaveLength(1);
        expect(retainedSelected[0]?.vars?.caseId).toBe('shared');
      });
      it('separates marked top-level and scenario rows sharing one explicit conversation ID', async () => {
        const savedResult = (caseId: string) => ({
          ...mockResults[1],
          metadata: {
            __promptfoo: {
              evalOrigin: caseId === 'top' ? 'top-level' : 'scenario',
            },
          },
          vars: {
            caseId,
          },
          testCase: {
            vars: {
              caseId,
            },
            metadata: {
              conversationId: 'shared',
            },
          },
        });
        vi.mocked(util.readOutput).mockReturnValue({
          evalId: null,
          results: {
            version: 3,
            timestamp: new Date().toISOString(),
            results: [savedResult('top'), savedResult('scenario')],
            table: {
              head: {
                prompts: [],
                vars: [],
              },
              body: [],
            },
            stats: {
              successes: 0,
              failures: 2,
              errors: 0,
              tokenUsage: mockTokenUsage,
            },
          },
          config: {
            prompts: [],
            providers: [],
            tests: [
              {
                vars: {
                  caseId: 'top',
                },
                metadata: {
                  conversationId: 'shared',
                },
              },
            ],
            scenarios: [
              {
                config: [{}],
                tests: [
                  {
                    vars: {
                      caseId: 'scenario',
                    },
                    metadata: {
                      conversationId: 'shared',
                    },
                  },
                ],
              },
            ],
          },
          shareableUrl: null,
        } as any);
        const currentSuite: TestSuite = {
          prompts: [],
          providers: [],
          tests: [],
          scenarios: [
            {
              config: [{}],
              tests: [
                {
                  vars: {
                    caseId: 'current',
                  },
                },
              ],
            },
          ],
        };
        const context = topLevelResultMatchContext(currentSuite);
        const top = await filterTestsByResults(
          currentSuite,
          'shared-id.json',
          (result) => result.vars.caseId === 'top',
          undefined,
          context,
        );
        const scenario = await filterTestsByResults(
          currentSuite,
          'shared-id.json',
          (result) => result.vars.caseId === 'scenario',
          undefined,
          context,
        );
        expect(top).toHaveLength(1);
        expect(top[0]?.vars?.caseId).toBe('top');
        expect(scenario).toEqual([]);
      });
      it('uses result origin to distinguish providers sharing an ID and vars', async () => {
        const savedResult = (providerId: string) => ({
          ...mockResults[1],
          metadata: {
            __promptfoo: {
              evalOrigin: providerId === 'provider:top' ? 'top-level' : 'scenario',
            },
          },
          vars: {
            caseId: 'shared',
          },
          testCase: {
            vars: {
              caseId: 'shared',
            },
            metadata: {
              conversationId: 'shared',
            },
            provider: {
              id: providerId,
              label: 'shared-label',
            },
          },
        });
        vi.mocked(util.readOutput).mockReturnValue({
          evalId: null,
          results: {
            version: 3,
            timestamp: new Date().toISOString(),
            results: [savedResult('provider:top'), savedResult('provider:scenario')],
            table: {
              head: {
                prompts: [],
                vars: [],
              },
              body: [],
            },
            stats: {
              successes: 0,
              failures: 2,
              errors: 0,
              tokenUsage: mockTokenUsage,
            },
          },
          config: {
            prompts: [],
            providers: [],
            tests: [
              {
                vars: {
                  caseId: 'shared',
                },
                metadata: {
                  conversationId: 'shared',
                },
                provider: 'provider:top',
              },
            ],
            scenarios: [
              {
                config: [{}],
                tests: [
                  {
                    vars: {
                      caseId: 'shared',
                    },
                    metadata: {
                      conversationId: 'shared',
                    },
                    provider: 'provider:scenario',
                  },
                ],
              },
            ],
          },
          shareableUrl: null,
        } as any);
        const currentSuite: TestSuite = {
          prompts: [],
          providers: [],
          tests: [],
        };
        const context = topLevelResultMatchContext(currentSuite);
        const top = await filterTestsByResults(
          currentSuite,
          'shared-provider.json',
          (result) =>
            (
              result.testCase?.provider as
                | {
                    id?: string;
                  }
                | undefined
            )?.id === 'provider:top',
          undefined,
          context,
        );
        const scenario = await filterTestsByResults(
          currentSuite,
          'shared-provider.json',
          (result) =>
            (
              result.testCase?.provider as
                | {
                    id?: string;
                  }
                | undefined
            )?.id === 'provider:scenario',
          undefined,
          context,
        );
        expect(top).toHaveLength(1);
        expect(scenario).toEqual([]);
      });
      it('does not misclassify a saved top-level vars expansion as a removed scenario', async () => {
        const saved = {
          ...mockResults[1],
          vars: {
            caseId: 'a',
          },
          testCase: {
            vars: {
              caseId: 'a',
            },
            metadata: {
              conversationId: 'shared',
            },
          },
        };
        vi.mocked(util.readOutput).mockReturnValue({
          evalId: null,
          results: {
            version: 3,
            timestamp: new Date().toISOString(),
            results: [saved],
            table: {
              head: {
                prompts: [],
                vars: [],
              },
              body: [],
            },
            stats: {
              successes: 0,
              failures: 1,
              errors: 0,
              tokenUsage: mockTokenUsage,
            },
          },
          config: {
            prompts: [],
            providers: [],
            tests: [
              {
                vars: {
                  caseId: ['a', 'b'],
                },
                metadata: {
                  conversationId: 'shared',
                },
              },
            ],
            scenarios: [
              {
                config: [{}],
                tests: [
                  {
                    vars: {
                      caseId: 'a',
                    },
                    metadata: {
                      conversationId: 'shared',
                    },
                  },
                ],
              },
            ],
          },
          shareableUrl: null,
        } as any);
        const currentSuite: TestSuite = {
          prompts: [],
          providers: [],
          tests: [],
        };
        const selected = await filterTestsByResults(
          currentSuite,
          'expanded.json',
          () => true,
          undefined,
          topLevelResultMatchContext(currentSuite),
        );
        expect(selected).toHaveLength(1);
        expect(selected[0]?.vars?.caseId).toBe('a');
      });
      it.each(['vars', 'provider'] as const)(
        'keeps saved origin unknown when top-level %s need file resolution',
        async (unresolved) => {
          const saved = {
            ...mockResults[1],
            vars: {
              caseId: 'a',
            },
            testCase: {
              vars: {
                caseId: 'a',
              },
              metadata: {
                conversationId: 'shared',
              },
              provider: {
                id: 'provider:scenario',
              },
            },
          };
          vi.mocked(util.readOutput).mockReturnValue({
            evalId: null,
            results: {
              version: 3,
              timestamp: new Date().toISOString(),
              results: [saved],
              table: {
                head: {
                  prompts: [],
                  vars: [],
                },
                body: [],
              },
              stats: {
                successes: 0,
                failures: 1,
                errors: 0,
                tokenUsage: mockTokenUsage,
              },
            },
            config: {
              prompts: [],
              providers: [],
              tests: [
                {
                  vars: {
                    caseId: unresolved === 'vars' ? 'file://./case.txt' : 'a',
                  },
                  metadata: {
                    conversationId: 'shared',
                  },
                  provider: unresolved === 'provider' ? 'file://./provider.cjs' : undefined,
                },
              ],
              scenarios: [
                {
                  config: [{}],
                  tests: [
                    {
                      vars: {
                        caseId: 'a',
                      },
                      metadata: {
                        conversationId: 'shared',
                      },
                      provider: 'provider:scenario',
                    },
                  ],
                },
              ],
            },
            shareableUrl: null,
          } as any);
          const currentSuite: TestSuite = {
            prompts: [],
            providers: [],
            tests: [],
          };
          const selected = await filterTestsByResults(
            currentSuite,
            'unresolved-origin.json',
            () => true,
            undefined,
            topLevelResultMatchContext(currentSuite),
          );
          expect(selected).toHaveLength(1);
        },
      );
      it('excludes a marked scenario with an ID inherited from root metadata', async () => {
        const saved = {
          ...mockResults[1],
          metadata: {
            __promptfoo: {
              evalOrigin: 'scenario',
            },
          },
          vars: {
            caseId: 'scenario',
          },
          testCase: {
            vars: {
              caseId: 'scenario',
            },
            metadata: {
              conversationId: 'root-shared',
            },
          },
        };
        vi.mocked(util.readOutput).mockReturnValue({
          evalId: null,
          results: {
            version: 3,
            timestamp: new Date().toISOString(),
            results: [saved],
            table: {
              head: {
                prompts: [],
                vars: [],
              },
              body: [],
            },
            stats: {
              successes: 0,
              failures: 1,
              errors: 0,
              tokenUsage: mockTokenUsage,
            },
          },
          config: {
            prompts: [],
            providers: [],
            tests: [
              {
                vars: {
                  caseId: 'top',
                },
              },
            ],
            metadata: {
              conversationId: 'root-shared',
            },
            scenarios: [
              {
                config: [{}],
                tests: [
                  {
                    vars: {
                      caseId: 'scenario',
                    },
                  },
                ],
              },
            ],
          },
          shareableUrl: null,
        } as any);
        const currentSuite: TestSuite = {
          prompts: [],
          providers: [],
          tests: [],
          scenarios: [
            {
              config: [{}],
              tests: [
                {
                  vars: {
                    caseId: 'current',
                  },
                },
              ],
            },
          ],
        };
        expect(
          await filterTestsByResults(
            currentSuite,
            'root-shared.json',
            () => true,
            undefined,
            topLevelResultMatchContext(currentSuite),
          ),
        ).toEqual([]);
      });
      it('passes complete saved Eval config provenance through one summary read', async () => {
        const summary = vi.fn().mockResolvedValue({
          results: mockResults,
        });
        vi.mocked(Eval.findById).mockResolvedValue({
          config: {
            prompts: [],
            providers: [],
            tests: [],
          },
          toEvaluateSummary: summary,
        } as any);
        const includesResult = vi.fn(() => false);
        const context = {
          includesResult,
          matchesTest: () => false,
          resultLoadCache: new Map(),
        };
        await Promise.all([
          filterTestsByResults(mockTestSuite, 'eval-complete', () => true, undefined, context),
          filterTestsByResults(mockTestSuite, 'eval-complete', () => true, undefined, context),
        ]);
        expect(Eval.findById).toHaveBeenCalledTimes(1);
        expect(summary).toHaveBeenCalledTimes(1);
        expect(includesResult).toHaveBeenCalledWith(mockResults[0], {
          hasScenarios: false,
        });
      });
    });
  });
  describe('runtime-generated test extraction', () => {
    const mockTokenUsage = createMockTokenUsage();
    beforeEach(() => {
      vi.resetAllMocks();
    });
    it('restores a unique authored prompt ID from saved config for legacy DB results', async () => {
      const { resultIsForTestCase: realResultIsForTestCase } =
        await vi.importActual<typeof import('../../../src/util/index')>('../../../src/util/index');
      vi.mocked(util.resultIsForTestCase).mockImplementation(realResultIsForTestCase);
      const testSuite: TestSuite = {
        prompts: [],
        providers: [],
        tests: [
          {
            vars: {
              caseId: 'shared',
            },
            prompts: ['alpha-custom-id'],
          },
        ],
      };
      const result = {
        vars: {
          caseId: 'shared',
        },
        success: false,
        failureReason: ResultFailureReason.ASSERT,
        provider: {
          id: 'echo',
        },
        prompt: {
          raw: 'alpha case=shared',
          label: 'QA:alpha-label',
        },
        promptId: 'hash-of-label',
        promptIdx: 0,
        testIdx: 0,
        testCase: {
          vars: {
            caseId: 'shared',
          },
          prompts: ['alpha-custom-id'],
        },
      } as unknown as EvaluateResult;
      vi.mocked(util.readOutput).mockReturnValue({
        evalId: null,
        results: {
          version: 3,
          timestamp: new Date().toISOString(),
          results: [result],
          table: {
            head: {
              prompts: [],
              vars: [],
            },
            body: [],
          },
          stats: createFailedStats(),
        },
        config: {
          prompts: [
            {
              raw: 'alpha case={{caseId}}',
              label: 'QA:alpha-label',
              id: 'alpha-custom-id',
            },
          ],
          providers: [],
          tests: [],
        },
        shareableUrl: null,
      });
      const selected = await filterTestsByResults(
        testSuite,
        'legacy.json',
        () => true,
        undefined,
        topLevelResultMatchContext(testSuite),
      );
      expect(selected).toHaveLength(1);
      expect(selected[0]).toEqual(testSuite.tests?.[0]);
      expect(result.prompt.id).toBeUndefined();
    });
    it('does not guess a legacy prompt ID when saved definitions share a label', async () => {
      const { resultIsForTestCase: realResultIsForTestCase } =
        await vi.importActual<typeof import('../../../src/util/index')>('../../../src/util/index');
      vi.mocked(util.resultIsForTestCase).mockImplementation(realResultIsForTestCase);
      const testSuite: TestSuite = {
        prompts: [],
        providers: [],
        tests: [
          {
            vars: {
              caseId: 'shared',
            },
            prompts: ['alpha-custom-id'],
          },
        ],
      };
      const result = {
        vars: {
          caseId: 'shared',
        },
        success: false,
        failureReason: ResultFailureReason.ASSERT,
        provider: {
          id: 'echo',
        },
        prompt: {
          raw: 'alpha case=shared',
          label: 'shared-label',
        },
        promptId: 'hash-of-label',
        promptIdx: 0,
        testIdx: 0,
        testCase: {
          vars: {
            caseId: 'shared',
          },
          prompts: ['alpha-custom-id'],
        },
      } as unknown as EvaluateResult;
      vi.mocked(util.readOutput).mockReturnValue({
        evalId: null,
        results: {
          version: 3,
          timestamp: new Date().toISOString(),
          results: [result],
          table: {
            head: {
              prompts: [],
              vars: [],
            },
            body: [],
          },
          stats: createFailedStats(),
        },
        config: {
          prompts: [
            {
              raw: 'alpha case={{caseId}}',
              label: 'shared-label',
              id: 'alpha-custom-id',
            },
            {
              raw: 'beta case={{caseId}}',
              label: 'shared-label',
              id: 'beta-custom-id',
            },
          ],
          providers: [],
          tests: [],
        },
        shareableUrl: null,
      });
      const selected = await filterTestsByResults(
        testSuite,
        'ambiguous.json',
        () => true,
        undefined,
        topLevelResultMatchContext(testSuite),
      );
      expect(selected).toEqual([]);
    });
    it('does not infer a legacy prompt ID alongside an unresolved saved prompt', async () => {
      const { resultIsForTestCase: realResultIsForTestCase } =
        await vi.importActual<typeof import('../../../src/util/index')>('../../../src/util/index');
      vi.mocked(util.resultIsForTestCase).mockImplementation(realResultIsForTestCase);
      const testSuite: TestSuite = {
        prompts: [],
        providers: [],
        tests: [
          {
            vars: {
              caseId: 'shared',
            },
            prompts: ['alpha-custom-id'],
          },
        ],
      };
      const result = {
        vars: {
          caseId: 'shared',
        },
        success: false,
        failureReason: ResultFailureReason.ASSERT,
        provider: {
          id: 'echo',
        },
        prompt: {
          raw: 'rendered',
          label: 'shared-label',
        },
        promptId: 'hash-of-label',
        promptIdx: 0,
        testIdx: 0,
        testCase: {
          vars: {
            caseId: 'shared',
          },
          prompts: ['alpha-custom-id'],
        },
      } as unknown as EvaluateResult;
      vi.mocked(util.readOutput).mockReturnValue({
        evalId: null,
        results: {
          version: 3,
          timestamp: new Date().toISOString(),
          results: [result],
          table: {
            head: {
              prompts: [],
              vars: [],
            },
            body: [],
          },
          stats: createFailedStats(),
        },
        config: {
          prompts: [
            {
              raw: 'alpha',
              label: 'shared-label',
              id: 'alpha-custom-id',
            },
            'file://./possibly-same-label.txt',
          ],
          providers: [],
          tests: [],
        },
        shareableUrl: null,
      });
      const selected = await filterTestsByResults(
        testSuite,
        'unresolved-prompt.json',
        () => true,
        undefined,
        topLevelResultMatchContext(testSuite),
      );
      expect(selected).toEqual([]);
    });
    it('keeps distinct exact-mode runtime prompt and provider selectors without copying provider config', async () => {
      const testSuite: TestSuite = {
        prompts: [],
        providers: [],
        tests: [],
      };
      const results = ['alpha', 'beta'].map((label) => ({
        vars: {
          caseId: 'shared',
        },
        success: false,
        failureReason: ResultFailureReason.ASSERT,
        provider: {
          id: `provider-${label}`,
        },
        prompt: {
          raw: 'rendered',
          label,
        },
        promptId: `hash-${label}`,
        promptIdx: 0,
        testIdx: 0,
        testCase: {
          vars: {
            caseId: 'shared',
          },
          metadata: {
            group: 'common',
          },
          prompts: [label],
          providers: [`provider-${label}`],
          provider: {
            id: `old-provider-${label}`,
            config: {
              apiKey: 'stale',
            },
          },
        },
      })) as unknown as EvaluateResult[];
      vi.mocked(util.readOutput).mockReturnValue({
        evalId: null,
        results: {
          version: 2,
          timestamp: new Date().toISOString(),
          results,
          table: {
            head: {
              prompts: [],
              vars: [],
            },
            body: [],
          },
          stats: createFailedStats(),
        },
        config: {},
        shareableUrl: null,
      });
      const selected = await filterTestsByResults(
        testSuite,
        'runtime.json',
        () => true,
        undefined,
        topLevelResultMatchContext(testSuite),
      );
      expect(selected).toHaveLength(2);
      expect(selected.map((test) => test.prompts)).toEqual([['alpha'], ['beta']]);
      expect(selected.map((test) => test.providers)).toEqual([
        ['provider-alpha'],
        ['provider-beta'],
      ]);
      expect(selected.every((test) => test.provider === undefined)).toBe(true);
    });
    it('keeps extracted exact-mode rows with distinct singular target identities', async () => {
      const testSuite: TestSuite = {
        prompts: [],
        providers: [],
        tests: [],
      };
      const results = ['target-A', 'target-B'].map((id) => ({
        vars: {
          caseId: 'shared',
        },
        success: false,
        failureReason: ResultFailureReason.ASSERT,
        provider: {
          id: 'suite-column',
        },
        prompt: {
          raw: 'rendered',
          label: 'shared',
        },
        promptIdx: 0,
        testIdx: 0,
        metadata: {
          __promptfoo: {
            evalOrigin: 'top-level',
          },
        },
        testCase: {
          vars: {
            caseId: 'shared',
          },
          metadata: {
            group: 'common',
            pluginId: 'runtime',
          },
          provider: {
            id,
          },
        },
      })) as unknown as EvaluateResult[];
      vi.mocked(util.readOutput).mockReturnValue({
        evalId: null,
        results: {
          version: 3,
          timestamp: new Date().toISOString(),
          results,
          table: {
            head: {
              prompts: [],
              vars: [],
            },
            body: [],
          },
          stats: createFailedStats(),
        },
        config: {},
        shareableUrl: null,
      });
      const bound: string[] = [];
      const context = {
        ...topLevelResultMatchContext(testSuite),
        bindExtractedTest: (_test: TestCase, result: EvaluateResult) => {
          bound.push(
            (
              result.testCase.provider as {
                id: string;
              }
            ).id,
          );
        },
      };
      const selected = await filterTestsByResults(
        testSuite,
        'runtime.json',
        () => true,
        undefined,
        context,
      );
      expect(selected).toHaveLength(2);
      expect(bound).toEqual(['target-A', 'target-B']);
      expect(selected.every((test) => test.provider === undefined)).toBe(true);
    });
    it('extracts an unmatched provider result even when its vars and metadata match an authored test', async () => {
      const { resultIsForTestCase: realResultIsForTestCase } =
        await vi.importActual<typeof import('../../../src/util/index')>('../../../src/util/index');
      vi.mocked(util.resultIsForTestCase).mockImplementation(realResultIsForTestCase);
      const authoredTest = {
        vars: {
          id: 'shared',
        },
        metadata: {
          group: 'common',
        },
        provider: 'provider-A',
      };
      const testSuite: TestSuite = {
        prompts: [],
        providers: [],
        tests: [authoredTest],
      };
      const results = ['provider-A', 'provider-B', 'provider-C'].map((providerId) => ({
        vars: {
          id: 'shared',
        },
        success: false,
        failureReason: ResultFailureReason.ASSERT,
        provider: {
          id: 'echo',
        },
        testCase: {
          vars: {
            id: 'shared',
          },
          metadata: {
            group: 'common',
          },
          provider: {
            id: providerId,
          },
        },
      })) as unknown as EvaluateResult[];
      vi.mocked(util.readOutput).mockReturnValue({
        evalId: null,
        results: {
          version: 2,
          timestamp: new Date().toISOString(),
          results,
          table: {
            head: {
              prompts: [],
              vars: [],
            },
            body: [],
          },
          stats: {
            successes: 0,
            failures: 3,
            errors: 0,
            tokenUsage: mockTokenUsage,
          },
        },
        config: {},
        shareableUrl: null,
      });
      const selected = await filterTestsByResults(
        testSuite,
        'results.json',
        () => true,
        undefined,
        topLevelResultMatchContext(testSuite),
      );
      expect(selected).toHaveLength(2);
      expect(selected[0]).toEqual(authoredTest);
      expect(selected[1]).toMatchObject({
        vars: {
          id: 'shared',
        },
        metadata: {
          group: 'common',
        },
      });
      expect(selected[1].provider).toBeUndefined();
    });
    it('does not extract another provider column excluded by the current authored allowlist', async () => {
      const { resultIsForTestCase: realResultIsForTestCase } =
        await vi.importActual<typeof import('../../../src/util/index')>('../../../src/util/index');
      vi.mocked(util.resultIsForTestCase).mockImplementation(realResultIsForTestCase);
      const authoredTest = {
        vars: {
          id: 'shared',
        },
        metadata: {
          group: 'common',
        },
        provider: 'target',
        providers: ['echo:A'],
      };
      const testSuite: TestSuite = {
        prompts: [],
        providers: [],
        tests: [authoredTest],
      };
      const results = ['echo:A', 'echo:B'].map((columnId) => ({
        vars: {
          id: 'shared',
        },
        success: false,
        failureReason: ResultFailureReason.ASSERT,
        provider: {
          id: columnId,
          label: 'shared-label',
        },
        testCase: {
          vars: {
            id: 'shared',
          },
          metadata: {
            group: 'common',
          },
          provider: {
            id: 'target',
          },
        },
      })) as unknown as EvaluateResult[];
      vi.mocked(util.readOutput).mockReturnValue({
        evalId: null,
        results: {
          version: 2,
          timestamp: new Date().toISOString(),
          results,
          table: {
            head: {
              prompts: [],
              vars: [],
            },
            body: [],
          },
          stats: {
            successes: 0,
            failures: 2,
            errors: 0,
            tokenUsage: mockTokenUsage,
          },
        },
        config: {},
        shareableUrl: null,
      });
      const selected = await filterTestsByResults(
        testSuite,
        'results.json',
        () => true,
        undefined,
        topLevelResultMatchContext(testSuite),
      );
      expect(selected).toHaveLength(1);
      expect(selected[0]).toEqual(authoredTest);
    });
    it('resolves saved provider columns through declared aliases with runtime identity precedence', () => {
      const aliasedProvider = {
        id: () => 'runtime-primary',
        label: 'Primary',
        callApi: vi.fn(),
      };
      providerDeclarations.set(aliasedProvider, {
        ids: ['declared-adapter'],
        defaultHeaders: new Map(),
      });
      const testSuite: TestSuite = {
        prompts: [],
        providers: [aliasedProvider],
        tests: [
          {
            vars: { id: 'shared' },
            metadata: { group: 'common' },
            providers: ['declared-adapter'],
          },
        ],
      };
      const result = (provider: { id: string; label: string }) =>
        ({
          vars: { id: 'shared' },
          success: false,
          failureReason: ResultFailureReason.ASSERT,
          provider,
          metadata: { __promptfoo: { evalOrigin: 'top-level' } },
          testCase: {
            vars: { id: 'shared' },
            metadata: { group: 'common' },
            providers: ['declared-adapter'],
          },
        }) as unknown as EvaluateResult;
      const aliasedColumn = result({ id: 'runtime-primary', label: 'Primary' });
      expect(
        isStoredProviderAllowed(aliasedColumn, ['declared-adapter'], testSuite.providers),
      ).toBe(true);

      const competingProvider = {
        id: () => 'declared-adapter',
        label: 'Competing runtime target',
        callApi: vi.fn(),
      };
      const suiteWithCompetingRuntimeId = {
        ...testSuite,
        providers: [...testSuite.providers, competingProvider],
      };
      const competingResult = result({ id: 'declared-adapter', label: 'Competing runtime target' });
      expect(
        isStoredProviderAllowed(
          aliasedColumn,
          ['declared-adapter'],
          suiteWithCompetingRuntimeId.providers,
        ),
      ).toBe(false);
      expect(
        isStoredProviderAllowed(
          competingResult,
          ['declared-adapter'],
          suiteWithCompetingRuntimeId.providers,
        ),
      ).toBe(true);

      const labelConflictSuite: TestSuite = {
        ...testSuite,
        providers: [
          {
            id: () => 'runtime-A',
            label: 'A',
            callApi: async () => ({ output: 'unused' }),
          },
          {
            id: () => 'runtime-B',
            label: 'B',
            callApi: async () => ({ output: 'unused' }),
          },
        ],
      };
      expect(
        isStoredProviderAllowed(
          result({ id: 'runtime-B', label: 'A' }),
          ['runtime-B'],
          labelConflictSuite.providers,
        ),
      ).toBe(false);

      const narrowSuite: TestSuite = {
        ...testSuite,
        providers: [
          {
            id: () => 'alpha:child',
            label: 'Current alpha child',
            callApi: async () => ({ output: 'unused' }),
          },
        ],
        tests: [
          {
            vars: { id: 'shared' },
            metadata: { group: 'common' },
            providers: ['alpha:child'],
          },
        ],
      };
      const prefixOnlyResult = result({ id: 'alpha', label: 'Old alpha target' });
      expect(
        isStoredProviderAllowed(prefixOnlyResult, ['alpha:child'], narrowSuite.providers),
      ).toBe(false);

      const removedTargetResult = result({ id: 'removed-runtime', label: 'Removed target' });
      expect(
        isStoredProviderAllowed(removedTargetResult, ['declared-adapter'], testSuite.providers),
      ).toBe(false);

      const ambiguousAliasProvider = {
        id: () => 'second-runtime',
        label: 'Second alias target',
        callApi: async () => ({ output: 'unused' }),
      };
      providerDeclarations.set(ambiguousAliasProvider, {
        ids: ['declared-adapter'],
        defaultHeaders: new Map(),
      });
      const ambiguousAliasSuite = {
        ...testSuite,
        providers: [...testSuite.providers, ambiguousAliasProvider],
      };
      expect(
        isStoredProviderAllowed(
          competingResult,
          ['declared-adapter'],
          ambiguousAliasSuite.providers,
        ),
      ).toBe(false);
    });
    it('does not extract another prompt excluded by the current authored allowlist', async () => {
      const { resultIsForTestCase: realResultIsForTestCase } =
        await vi.importActual<typeof import('../../../src/util/index')>('../../../src/util/index');
      vi.mocked(util.resultIsForTestCase).mockImplementation(realResultIsForTestCase);
      const authoredTest = {
        vars: {
          id: 'shared',
        },
        metadata: {
          group: 'common',
        },
        provider: 'target',
        prompts: ['alpha'],
      };
      const testSuite: TestSuite = {
        prompts: [],
        providers: [],
        tests: [authoredTest],
      };
      const results = ['alpha', 'beta'].map((label) => ({
        vars: {
          id: 'shared',
        },
        success: false,
        failureReason: ResultFailureReason.ASSERT,
        provider: {
          id: 'echo',
        },
        prompt: {
          raw: 'rendered',
          label,
        },
        promptId: `hash-${label}`,
        testCase: {
          vars: {
            id: 'shared',
          },
          metadata: {
            group: 'common',
          },
          provider: {
            id: 'target',
          },
        },
      })) as unknown as EvaluateResult[];
      vi.mocked(util.readOutput).mockReturnValue({
        evalId: null,
        results: {
          version: 2,
          timestamp: new Date().toISOString(),
          results,
          table: {
            head: {
              prompts: [],
              vars: [],
            },
            body: [],
          },
          stats: {
            successes: 0,
            failures: 2,
            errors: 0,
            tokenUsage: mockTokenUsage,
          },
        },
        config: {},
        shareableUrl: null,
      });
      const selected = await filterTestsByResults(
        testSuite,
        'results.json',
        () => true,
        undefined,
        topLevelResultMatchContext(testSuite),
      );
      expect(selected).toHaveLength(1);
      expect(selected[0]).toEqual(authoredTest);
    });
  });
});

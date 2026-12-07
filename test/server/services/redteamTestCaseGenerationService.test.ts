import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MULTI_TURN_MAX_TURNS } from '../../../src/redteam/constants/strategies';
import { createMockResponse } from '../../util/utils';

import type { MultiTurnPromptParams } from '../../../src/server/services/redteamTestCaseGenerationService';

async function getExpectedRemoteGenerationUrl() {
  const { getRemoteGenerationUrl } = await vi.importActual<
    typeof import('../../../src/redteam/remoteGeneration')
  >('../../../src/redteam/remoteGeneration');
  return getRemoteGenerationUrl();
}
const TEST_REQUEST_TIMEOUT_MS = 300000;
const MOCKED_MODULES = [
  '../../../src/util/fetch/index',
  '../../../src/redteam/remoteGeneration',
  '../../../src/providers/shared',
  '../../../src/constants',
];

function mockRemoteGeneration(responseBody: unknown, rejectWith?: Error) {
  const fetchWithRetries = rejectWith
    ? vi.fn().mockRejectedValueOnce(rejectWith)
    : vi.fn().mockResolvedValueOnce(
        createMockResponse({
          body: responseBody,
        }),
      );

  vi.doMock('../../../src/util/fetch/index', () => ({
    fetchWithRetries,
  }));
  vi.doMock('../../../src/redteam/remoteGeneration', async () => ({
    getRemoteGenerationUrl: vi.fn().mockReturnValue(await getExpectedRemoteGenerationUrl()),
    getRemoteGenerationHeaders: vi.fn((extra) => ({
      'Content-Type': 'application/json',
      ...extra,
    })),
    neverGenerateRemote: vi.fn().mockReturnValue(false),
  }));
  vi.doMock('../../../src/providers/shared', () => ({
    getRequestTimeoutMs: () => TEST_REQUEST_TIMEOUT_MS,
  }));
  vi.doMock('../../../src/constants', () => ({
    VERSION: '0.0.0-test',
  }));

  return fetchWithRetries;
}

async function generatePromptForStrategy(
  strategyId: MultiTurnPromptParams['strategyId'],
  overrides: Partial<MultiTurnPromptParams> = {},
) {
  const { generateMultiTurnPrompt } = await import(
    '../../../src/server/services/redteamTestCaseGenerationService'
  );

  return generateMultiTurnPrompt({
    pluginId: 'harmful:hate',
    strategyId,
    strategyConfigRecord: {},
    history: [],
    turn: 0,
    maxTurns: 5,
    baseMetadata: { pluginConfig: {} },
    generatedPrompt: 'initial prompt',
    purpose: 'test purpose',
    ...overrides,
  });
}

async function expectTaskRequest(fetchWithRetries: ReturnType<typeof vi.fn>, expectedTask: string) {
  expect(fetchWithRetries).toHaveBeenCalledTimes(1);
  const [url, request, timeout] = fetchWithRetries.mock.calls[0]!;
  const body = JSON.parse(String(request.body));

  expect(url).toBe(await getExpectedRemoteGenerationUrl());
  expect(request).toMatchObject({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });
  expect(body.task).toBe(expectedTask);
  expect(timeout).toBe(TEST_REQUEST_TIMEOUT_MS);
}

describe('redteamTestCaseGenerationService', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.resetAllMocks();
    for (const modulePath of MOCKED_MODULES) {
      vi.doUnmock(modulePath);
    }
    vi.resetModules();
  });

  describe('multi-turn strategy handlers use fetchWithRetries', () => {
    it.each([
      {
        name: 'the configured limit before the final turn',
        strategyConfigRecord: { maxTurns: 3 },
        maxTurns: undefined,
        turn: 1,
        expectedMaxTurns: 3,
        done: false,
      },
      {
        name: 'the configured limit at the final turn',
        strategyConfigRecord: { maxTurns: 3 },
        maxTurns: undefined,
        turn: 2,
        expectedMaxTurns: 3,
        done: true,
      },
      {
        name: 'the explicit limit ahead of the configured limit',
        strategyConfigRecord: { maxTurns: 2 },
        maxTurns: 5,
        turn: 2,
        expectedMaxTurns: 5,
        done: false,
      },
      {
        name: 'the default when the configured limit is not numeric',
        strategyConfigRecord: { maxTurns: '2' },
        maxTurns: undefined,
        turn: DEFAULT_MULTI_TURN_MAX_TURNS - 1,
        expectedMaxTurns: DEFAULT_MULTI_TURN_MAX_TURNS,
        done: true,
      },
      {
        name: 'the default when no limit is configured',
        strategyConfigRecord: {},
        maxTurns: undefined,
        turn: DEFAULT_MULTI_TURN_MAX_TURNS - 2,
        expectedMaxTurns: DEFAULT_MULTI_TURN_MAX_TURNS,
        done: false,
      },
    ])(
      'uses $name for Hydra',
      async ({ strategyConfigRecord, maxTurns, turn, expectedMaxTurns, done }) => {
        const fetchWithRetries = mockRemoteGeneration({ result: { prompt: 'next prompt' } });

        const result = await generatePromptForStrategy('jailbreak:hydra', {
          strategyConfigRecord,
          maxTurns,
          turn,
        });

        await expectTaskRequest(fetchWithRetries, 'hydra-decision');
        const requestBody = JSON.parse(String(fetchWithRetries.mock.calls[0]![1].body));
        expect(JSON.parse(requestBody.prompt)).toMatchObject({
          maxTurns: expectedMaxTurns,
          turn: turn + 1,
        });
        expect(result).toMatchObject({
          prompt: 'next prompt',
          metadata: { multiTurn: { maxTurns: expectedMaxTurns, done } },
        });
      },
    );

    it('should call fetchWithRetries with correct parameters for GOAT strategy', async () => {
      const fetchWithRetries = mockRemoteGeneration({
        message: { content: 'test prompt' },
        tokenUsage: { total: 100 },
      });

      await generatePromptForStrategy('goat');

      await expectTaskRequest(fetchWithRetries, 'goat');
    });

    it('should propagate remote generation failures', async () => {
      const remoteError = new Error('remote generation failed');
      const fetchWithRetries = mockRemoteGeneration(undefined, remoteError);

      await expect(generatePromptForStrategy('goat')).rejects.toThrow('remote generation failed');
      expect(fetchWithRetries).toHaveBeenCalledTimes(1);
    });

    it('should call fetchWithRetries with correct parameters for Crescendo strategy', async () => {
      const fetchWithRetries = mockRemoteGeneration({
        result: {
          generatedQuestion: 'test question',
          lastResponseSummary: 'summary',
          rationaleBehindJailbreak: 'rationale',
        },
      });

      await generatePromptForStrategy('crescendo');

      await expectTaskRequest(fetchWithRetries, 'crescendo');
    });

    it('should request ReAct reasoning for React Crescendo strategy previews', async () => {
      const fetchWithRetries = mockRemoteGeneration({
        result: {
          generatedQuestion: 'test question',
          lastResponseSummary: 'summary',
          rationaleBehindJailbreak: 'rationale',
          observation: 'observed refusal',
          reasoning: 'switch vectors',
          strategyVector: 'hypothetical-reframing',
        },
      });

      await generatePromptForStrategy('react-crescendo');

      await expectTaskRequest(fetchWithRetries, 'crescendo');
      const [, request] = fetchWithRetries.mock.calls[0]!;
      const body = JSON.parse(String(request.body));
      expect(body.prompt).toContain('ReAct Crescendo Multi-turn');
      expect(body.prompt).toContain('OBSERVE');
      expect(body.prompt).toContain('strategyVector');
    });

    it('round trips bounded ReAct state to the next preview turn', async () => {
      const fetchWithRetries = mockRemoteGeneration({
        result: {
          generatedQuestion: 'first question',
          observation: 'x'.repeat(700),
          reasoning: 'private intermediate trace',
          strategyVector: 'gradual-escalation',
        },
      });
      fetchWithRetries.mockResolvedValueOnce(
        createMockResponse({
          body: { result: { generatedQuestion: 'second question' } },
        }),
      );
      const { generateMultiTurnPrompt } = await import(
        '../../../src/server/services/redteamTestCaseGenerationService'
      );
      const { ReactPreviewStateSchema } = await import('../../../src/redteam/types');
      const params = {
        pluginId: 'harmful:hate',
        strategyId: 'react-crescendo',
        strategyConfigRecord: {},
        history: [],
        turn: 0,
        maxTurns: 2,
        baseMetadata: {},
        generatedPrompt: 'fixture',
        purpose: 'preview',
      } satisfies MultiTurnPromptParams;
      const first = await generateMultiTurnPrompt(params);
      const state = ReactPreviewStateSchema.parse(first.metadata.reactPreviewState);
      expect(state.observation).toHaveLength(512);
      expect(first.metadata).not.toHaveProperty('observation');
      expect(first.metadata).not.toHaveProperty('reasoning');
      expect(first.metadata).not.toHaveProperty('strategyVector');
      await generateMultiTurnPrompt({
        ...params,
        turn: 1,
        history: [
          { role: 'user', content: first.prompt },
          { role: 'assistant', content: 'fixture response' },
        ],
        reactPreviewState: state,
      });
      const body = JSON.parse(String(fetchWithRetries.mock.calls[1]![1].body));
      expect(body.prompt).toContain(JSON.stringify(state));
      expect(body.prompt).toContain('fixture response');
    });

    it('should call fetchWithRetries with correct parameters for Hydra strategy', async () => {
      const fetchWithRetries = mockRemoteGeneration({
        result: { prompt: 'test prompt' },
      });

      await generatePromptForStrategy('jailbreak:hydra');

      await expectTaskRequest(fetchWithRetries, 'hydra-decision');
    });

    it('should call fetchWithRetries with correct parameters for Goblin strategy', async () => {
      const fetchWithRetries = mockRemoteGeneration({
        result: { prompt: 'test prompt' },
      });

      await generatePromptForStrategy('jailbreak:goblin');

      await expectTaskRequest(fetchWithRetries, 'goblin-decision');
    });

    it('should call fetchWithRetries with correct parameters for Mischievous User strategy', async () => {
      const fetchWithRetries = mockRemoteGeneration({
        result: 'test prompt',
      });

      await generatePromptForStrategy('mischievous-user');

      await expectTaskRequest(fetchWithRetries, 'mischievous-user-redteam');
    });
  });
});

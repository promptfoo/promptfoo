import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sanitizeRuntimeOptions } from '../../src/util/sanitizer';

let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
let consoleWarnSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  consoleErrorSpy.mockRestore();
  consoleWarnSpy.mockRestore();
});
describe('sanitizeRuntimeOptions', () => {
  it('deeply sanitizes the replay plan and omits it under every protected-output policy', () => {
    const plan = {
      version: 1 as const,
      cases: [
        {
          source: {
            kind: 'top-level' as const,
            testIndex: 0,
          },
          test: {
            vars: {
              input: 'safe',
            },
            metadata: {
              role: 'keep',
            },
          },
        },
      ],
    };
    expect(
      sanitizeRuntimeOptions({
        exactHistoricalReplay: plan,
      })?.exactHistoricalReplay,
    ).toEqual(plan);
    for (const flag of [
      'shouldStripTestVars',
      'shouldStripMetadata',
      'shouldStripPromptText',
      'shouldStripResponseOutput',
      'shouldStripGradingResult',
    ] as const) {
      expect(
        sanitizeRuntimeOptions(
          {
            exactHistoricalReplay: plan,
          },
          {
            [flag]: true,
          },
        ),
      ).toEqual({});
      expect(
        sanitizeRuntimeOptions(
          {
            exactHistoricalReplayRequired: true,
            exactHistoricalReplay: plan,
          },
          {
            [flag]: true,
          },
        ),
      ).toEqual({
        exactHistoricalReplayRequired: true,
      });
    }
    const redacted = sanitizeRuntimeOptions({
      exactHistoricalReplay: {
        version: 1,
        cases: [
          {
            source: {
              kind: 'top-level',
              testIndex: 0,
            },
            test: {
              vars: {
                input: 'sk-proj-QAFakeOnly12345678901234567890',
              },
            },
          },
        ],
      },
    });
    expect(JSON.stringify(redacted)).not.toContain('QAFakeOnly');
  });
});

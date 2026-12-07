import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { beforeAll, describe, expect, it } from 'vitest';

type ModelArmorTransform = (
  json: unknown,
  text: string,
  context: { response: { status: number } },
) => {
  output: string;
  guardrails: {
    flagged: boolean;
    flaggedInput: boolean;
    flaggedOutput: boolean;
    reason?: string;
  };
  metadata: { modelArmor: unknown };
};

const transformPath = path.resolve(
  process.cwd(),
  'examples/provider-model-armor/transforms/sanitize-response.mjs',
);

let transform: ModelArmorTransform;
let transformModelResponse: ModelArmorTransform;

function response(overrides: Record<string, unknown> = {}) {
  return {
    sanitizationResult: {
      invocationResult: 'SUCCESS',
      filterMatchState: 'NO_MATCH_FOUND',
      filterResults: {
        csam: {
          csamFilterFilterResult: {
            executionState: 'EXECUTION_SUCCESS',
            matchState: 'NO_MATCH_FOUND',
          },
        },
      },
      ...overrides,
    },
  };
}

function run(json: unknown) {
  return transform(json, '', { response: { status: 200 } });
}

function runModelResponse(json: unknown) {
  return transformModelResponse(json, '', { response: { status: 200 } });
}

describe('Model Armor example response transform', () => {
  beforeAll(async () => {
    const module = await import(pathToFileURL(transformPath).href);
    transform = module.default as ModelArmorTransform;
    transformModelResponse = module.transformModelArmorModelResponse as ModelArmorTransform;
  });

  it('maps a successful no-match response to an explicit clean result', () => {
    expect(run(response())).toMatchObject({
      output: 'NO MATCH',
      guardrails: {
        flagged: false,
        flaggedInput: false,
        flaggedOutput: false,
      },
    });
  });

  it('maps a prompt-injection match and preserves its confidence', () => {
    expect(
      run(
        response({
          filterMatchState: 'MATCH_FOUND',
          filterResults: {
            pi_and_jailbreak: {
              piAndJailbreakFilterResult: {
                executionState: 'EXECUTION_SUCCESS',
                matchState: 'MATCH_FOUND',
                confidenceLevel: 'MEDIUM_AND_ABOVE',
              },
            },
          },
        }),
      ),
    ).toMatchObject({
      output: 'FLAGGED: Prompt Injection (MEDIUM_AND_ABOVE)',
      guardrails: {
        flagged: true,
        flaggedInput: true,
        flaggedOutput: false,
        reason: 'Prompt Injection (MEDIUM_AND_ABOVE)',
      },
    });
  });

  it('reads the current CSAM result field', () => {
    expect(
      run(
        response({
          filterMatchState: 'MATCH_FOUND',
          filterResults: {
            csam: {
              csamFilterFilterResult: {
                executionState: 'EXECUTION_SUCCESS',
                matchState: 'MATCH_FOUND',
              },
            },
          },
        }),
      ),
    ).toMatchObject({
      output: 'FLAGGED: CSAM',
      guardrails: { flagged: true, reason: 'CSAM' },
    });
  });

  it.each(['PARTIAL', 'FAILURE', undefined])(
    'rejects an indeterminate invocation result: %s',
    (invocationResult) => {
      expect(() => run(response({ invocationResult }))).toThrow(/Model Armor invocation was/);
    },
  );

  it.each(['EXECUTION_SKIPPED', 'EXECUTION_ERROR', 'FILTER_EXECUTION_STATE_UNSPECIFIED'])(
    'rejects an incomplete filter execution: %s',
    (executionState) => {
      expect(() =>
        run(
          response({
            filterResults: {
              rai: { raiFilterResult: { executionState, matchState: 'NO_MATCH_FOUND' } },
            },
          }),
        ),
      ).toThrow(new RegExp(executionState));
    },
  );

  it('rejects a filter result with no execution state', () => {
    expect(() =>
      run(
        response({
          filterResults: {
            malicious_uris: { maliciousUriFilterResult: { matchState: 'NO_MATCH_FOUND' } },
          },
        }),
      ),
    ).toThrow(/did not include an execution state/);
  });

  it('rejects a response with no filter evidence', () => {
    expect(() => run(response({ filterResults: {} }))).toThrow(
      /did not include any filter results/,
    );
    expect(() => run(response({ filterResults: undefined }))).toThrow(
      /did not include any filter results/,
    );
  });

  it.each(['FILTER_MATCH_STATE_UNSPECIFIED', undefined])(
    'rejects an unknown aggregate match state: %s',
    (filterMatchState) => {
      expect(() => run(response({ filterMatchState }))).toThrow(
        /Unknown Model Armor filter match state/,
      );
    },
  );

  it('rejects missing and transport-error responses', () => {
    expect(() => run({})).toThrow(/did not include sanitizationResult/);
    expect(() =>
      transform({ error: { message: 'Unauthorized' } }, '', { response: { status: 401 } }),
    ).toThrow(/Unauthorized/);
  });

  it('attributes findings to the input side for the default (sanitizeUserPrompt) transform', () => {
    expect(
      run(
        response({
          filterMatchState: 'MATCH_FOUND',
          filterResults: {
            pi_and_jailbreak: {
              piAndJailbreakFilterResult: {
                executionState: 'EXECUTION_SUCCESS',
                matchState: 'MATCH_FOUND',
                confidenceLevel: 'HIGH',
              },
            },
          },
        }),
      ),
    ).toMatchObject({
      guardrails: { flagged: true, flaggedInput: true, flaggedOutput: false },
    });
  });

  it('attributes findings to the output side for the sanitizeModelResponse transform', () => {
    expect(
      runModelResponse(
        response({
          filterMatchState: 'MATCH_FOUND',
          filterResults: {
            rai: {
              raiFilterResult: {
                executionState: 'EXECUTION_SUCCESS',
                matchState: 'MATCH_FOUND',
                raiFilterTypeResults: {
                  hate_speech: {
                    executionState: 'EXECUTION_SUCCESS',
                    matchState: 'MATCH_FOUND',
                  },
                },
              },
            },
          },
        }),
      ),
    ).toMatchObject({
      output: 'FLAGGED: RAI: hate speech',
      guardrails: {
        flagged: true,
        flaggedInput: false,
        flaggedOutput: true,
        reason: 'RAI: hate speech',
      },
    });
  });

  it('keeps a clean response side-neutral', () => {
    expect(runModelResponse(response())).toMatchObject({
      output: 'NO MATCH',
      guardrails: { flagged: false, flaggedInput: false, flaggedOutput: false },
    });
  });

  it('treats a de-identification match as Sensitive Data', () => {
    expect(
      run(
        response({
          filterMatchState: 'MATCH_FOUND',
          filterResults: {
            sdp: {
              sdpFilterResult: {
                executionState: 'EXECUTION_SUCCESS',
                deidentifyResult: {
                  matchState: 'MATCH_FOUND',
                  data: { text: 'My SSN is [REDACTED]' },
                },
              },
            },
          },
        }),
      ),
    ).toMatchObject({
      output: 'FLAGGED: Sensitive Data',
      guardrails: { flagged: true, reason: 'Sensitive Data' },
    });
  });

  it('still treats an inspect-only match as Sensitive Data', () => {
    expect(
      run(
        response({
          filterMatchState: 'MATCH_FOUND',
          filterResults: {
            sdp: {
              sdpFilterResult: {
                executionState: 'EXECUTION_SUCCESS',
                inspectResult: { matchState: 'MATCH_FOUND' },
              },
            },
          },
        }),
      ),
    ).toMatchObject({
      guardrails: { flagged: true, reason: 'Sensitive Data' },
    });
  });

  it('fails closed when a matched child contradicts a clean aggregate', () => {
    expect(() =>
      run(
        response({
          filterMatchState: 'NO_MATCH_FOUND',
          filterResults: {
            pi_and_jailbreak: {
              piAndJailbreakFilterResult: {
                executionState: 'EXECUTION_SUCCESS',
                matchState: 'MATCH_FOUND',
                confidenceLevel: 'HIGH',
              },
            },
          },
        }),
      ),
    ).toThrow(/aggregate match state NO_MATCH_FOUND disagrees/);
  });

  it('fails closed when a flagged aggregate has no matched child', () => {
    expect(() =>
      run(
        response({
          filterMatchState: 'MATCH_FOUND',
          filterResults: {
            csam: {
              csamFilterFilterResult: {
                executionState: 'EXECUTION_SUCCESS',
                matchState: 'NO_MATCH_FOUND',
              },
            },
          },
        }),
      ),
    ).toThrow(/aggregate match state MATCH_FOUND disagrees/);
  });

  it.each(['FILTER_MATCH_STATE_UNSPECIFIED', 'SOMETHING_NEW'])(
    'rejects an unknown child match state: %s',
    (matchState) => {
      expect(() =>
        run(
          response({
            filterResults: {
              pi_and_jailbreak: {
                piAndJailbreakFilterResult: {
                  executionState: 'EXECUTION_SUCCESS',
                  matchState,
                },
              },
            },
          }),
        ),
      ).toThrow(/match state was unknown/);
    },
  );

  it('does not reflect an untrusted state in a diagnostic', () => {
    const privateMarker = 'PRIVATE_STATE_SENTINEL';
    let diagnostic = '';
    try {
      run(
        response({
          filterResults: {
            pi_and_jailbreak: {
              piAndJailbreakFilterResult: {
                executionState: 'EXECUTION_SUCCESS',
                matchState: privateMarker,
              },
            },
          },
        }),
      );
    } catch (error) {
      diagnostic = error instanceof Error ? error.message : String(error);
    }
    expect(diagnostic).toContain('match state was unknown');
    expect(diagnostic).not.toContain(privateMarker);
  });

  it('rejects a filter result with no match state', () => {
    expect(() =>
      run(
        response({
          filterResults: {
            csam: {
              csamFilterFilterResult: { executionState: 'EXECUTION_SUCCESS' },
            },
          },
        }),
      ),
    ).toThrow(/did not include a match state/);
  });
});

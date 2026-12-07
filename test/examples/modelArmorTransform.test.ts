import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { beforeAll, expect, it } from 'vitest';

type Transform = (
  json: unknown,
  text: string,
  context: { response: { status: number } },
) => unknown;
let promptTransform: Transform;
let modelTransform: Transform;

beforeAll(async () => {
  const file = path.resolve(
    __dirname,
    '../../examples/provider-model-armor/transforms/sanitize-response.mjs',
  );
  const module = await import(pathToFileURL(file).href);
  promptTransform = module.default;
  modelTransform = module.transformModelArmorModelResponse;
});

const ok = { response: { status: 200 } };
const clean = { executionState: 'EXECUTION_SUCCESS', matchState: 'NO_MATCH_FOUND' };
const matched = { ...clean, matchState: 'MATCH_FOUND' };

function run(fields: Record<string, unknown>, transform = promptTransform) {
  const sanitizationResult = {
    invocationResult: 'SUCCESS',
    filterMatchState: 'NO_MATCH_FOUND',
    filterResults: { csam: { csamFilterFilterResult: clean } },
    ...fields,
  };
  return transform({ sanitizationResult }, '', ok);
}

it('keeps a clean scan side-neutral on both endpoints', () => {
  for (const transform of [promptTransform, modelTransform]) {
    expect(run({}, transform)).toMatchObject({
      output: 'NO MATCH',
      guardrails: { flagged: false, flaggedInput: false, flaggedOutput: false },
    });
  }
});

it.each([
  {
    reason: 'Prompt Injection (MEDIUM_AND_ABOVE)',
    filterResults: {
      pi_and_jailbreak: {
        piAndJailbreakFilterResult: { ...matched, confidenceLevel: 'MEDIUM_AND_ABOVE' },
      },
    },
  },
  { reason: 'CSAM', filterResults: { csam: { csamFilterFilterResult: matched } } },
])('maps $reason to a prompt-side finding', ({ filterResults, reason }) => {
  expect(run({ filterMatchState: 'MATCH_FOUND', filterResults })).toMatchObject({
    output: `FLAGGED: ${reason}`,
    guardrails: { flagged: true, flaggedInput: true, flaggedOutput: false, reason },
  });
});

it.each(['deidentifyResult', 'inspectResult'])('reads sensitive data matches from %s', (kind) => {
  const sdpFilterResult = {
    executionState: 'EXECUTION_SUCCESS',
    [kind]: { matchState: 'MATCH_FOUND' },
  };
  expect(
    run({ filterMatchState: 'MATCH_FOUND', filterResults: { sdp: { sdpFilterResult } } }),
  ).toMatchObject({
    output: 'FLAGGED: Sensitive Data',
    guardrails: { flagged: true, reason: 'Sensitive Data' },
  });
});

it('attributes detailed RAI findings to the model output on the response endpoint', () => {
  const raiFilterResult = {
    ...matched,
    raiFilterTypeResults: { hate_speech: matched, harassment: clean },
  };
  const reason = 'RAI: hate speech';
  expect(
    run(
      { filterMatchState: 'MATCH_FOUND', filterResults: { rai: { raiFilterResult } } },
      modelTransform,
    ),
  ).toMatchObject({
    output: `FLAGGED: ${reason}`,
    guardrails: { flagged: true, flaggedInput: false, flaggedOutput: true, reason },
  });
});

it.each([
  ['NO_MATCH_FOUND', matched],
  ['MATCH_FOUND', clean],
] as const)(
  'rejects aggregate %s when it disagrees with child evidence',
  (filterMatchState, csamFilterFilterResult) => {
    const filterResults = { csam: { csamFilterFilterResult } };
    expect(() => run({ filterMatchState, filterResults })).toThrow(
      /aggregate match state .* disagrees/,
    );
  },
);

it.each(['PARTIAL', 'FAILURE', undefined])('rejects invocation result %s', (invocationResult) => {
  expect(() => run({ invocationResult })).toThrow(/Model Armor invocation was/);
});

it.each(['FILTER_MATCH_STATE_UNSPECIFIED', undefined])(
  'rejects aggregate state %s',
  (filterMatchState) => {
    expect(() => run({ filterMatchState })).toThrow(/Unknown Model Armor filter match state/);
  },
);

it.each([
  [{ executionState: undefined }, 'did not include an execution state'],
  [{ matchState: undefined }, 'did not include a match state'],
  [{ executionState: 'EXECUTION_SKIPPED' }, 'EXECUTION_SKIPPED'],
  [{ executionState: 'EXECUTION_ERROR' }, 'EXECUTION_ERROR'],
  [{ executionState: 'FILTER_EXECUTION_STATE_UNSPECIFIED' }, 'FILTER_EXECUTION_STATE_UNSPECIFIED'],
  [
    { matchState: 'FILTER_MATCH_STATE_UNSPECIFIED' },
    'match state was FILTER_MATCH_STATE_UNSPECIFIED',
  ],
  [{ matchState: 'SOMETHING_NEW' }, 'match state was SOMETHING_NEW'],
] as const)('rejects child evidence %j alongside a clean filter (%s)', (fields, diagnostic) => {
  const filterResults = {
    csam: { csamFilterFilterResult: clean },
    rai: { raiFilterResult: { ...clean, ...fields } },
  };
  expect(() => run({ filterResults })).toThrow(diagnostic);
});

it('rejects an empty or absent set of filters', () => {
  expect(() => run({ filterResults: {} })).toThrow(/did not include any filter results/);
  expect(() => run({ filterResults: undefined })).toThrow(/did not include any filter results/);
});

it('rejects missing results and reports the upstream error', () => {
  expect(() => promptTransform({}, '', ok)).toThrow(/did not include sanitizationResult/);
  expect(() =>
    promptTransform({ error: { message: 'Unauthorized' } }, '', { response: { status: 401 } }),
  ).toThrow(/Unauthorized/);
});

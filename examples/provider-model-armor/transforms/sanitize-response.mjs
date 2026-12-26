/**
 * Transform a Model Armor sanitization response into Promptfoo guardrail metadata.
 *
 * Both sanitize endpoints (`sanitizeUserPrompt` and `sanitizeModelResponse`) return the
 * same `sanitizationResult` shape, so the direction of a finding cannot be inferred from
 * the payload. Pick the export that matches the endpoint you are calling:
 *
 *   # prompt-side (sanitizeUserPrompt) -> flaggedInput
 *   transformResponse: file://transforms/sanitize-response.mjs
 *
 *   # response-side (sanitizeModelResponse) -> flaggedOutput
 *   transformResponse: file://transforms/sanitize-response.mjs:transformModelArmorModelResponse
 *
 * @see https://cloud.google.com/security-command-center/docs/sanitize-prompts-responses
 */

const VALID_MATCH_STATES = new Set(['MATCH_FOUND', 'NO_MATCH_FOUND']);
const EXECUTION_FAILURES = new Set([
  'EXECUTION_SKIPPED',
  'EXECUTION_ERROR',
  'FILTER_EXECUTION_STATE_UNSPECIFIED',
]);
const RAI_TYPES = new Map([
  ['hate_speech', 'hate speech'],
  ['harassment', 'harassment'],
  ['dangerous', 'dangerous'],
  ['sexually_explicit', 'sexually explicit'],
]);
const CONFIDENCE = new Set(['HIGH', 'MEDIUM_AND_ABOVE', 'LOW_AND_ABOVE']);

// Decode only the documented result envelopes. Arbitrary nested data must never
// supply a missing parent state or appear in errors and guardrail reasons.
const FILTER_KEYS = new Map([
  ['rai', 'raiFilterResult'],
  ['pi_and_jailbreak', 'piAndJailbreakFilterResult'],
  ['malicious_uris', 'maliciousUriFilterResult'],
  ['csam', 'csamFilterFilterResult'],
  ['sdp', 'sdpFilterResult'],
]);

function matched(name, result) {
  const execution = result?.executionState;
  if (execution !== undefined && execution !== 'EXECUTION_SUCCESS') {
    throw new Error(
      `Model Armor filter ${name} execution was ${EXECUTION_FAILURES.has(execution) ? execution : 'unknown'}`,
    );
  }
  const state = result?.matchState;
  if (state === undefined)
    throw new Error(`Model Armor filter ${name} did not include a match state`);
  if (!VALID_MATCH_STATES.has(state))
    throw new Error(`Model Armor filter ${name} match state was unknown`);
  return state === 'MATCH_FOUND';
}

function raiReasons(result, match) {
  const reasons = [];
  const { raiFilterTypeResults = {} } = result;
  if (
    !raiFilterTypeResults ||
    typeof raiFilterTypeResults !== 'object' ||
    Array.isArray(raiFilterTypeResults)
  ) {
    throw new Error('Invalid Model Armor RAI categories');
  }
  const types = Object.entries(raiFilterTypeResults);
  for (const [type, child] of types) {
    if (matched('rai', child)) {
      reasons.push(`RAI: ${RAI_TYPES.get(type.toLowerCase()) ?? 'unknown category'}`);
    }
  }
  if (types.length && match !== Boolean(reasons.length)) {
    throw new Error('Model Armor RAI match state disagrees with its categories');
  }
  return match && !types.length ? ['RAI'] : reasons;
}

function filterReasons([name, envelope]) {
  const key = FILTER_KEYS.get(name);
  if (!key) throw new Error('Model Armor returned an unknown filter');
  let result = envelope?.[key];
  if (!result || Object.keys(envelope).length !== 1) {
    throw new Error(`Invalid Model Armor result for ${name}`);
  }
  if (name === 'sdp') {
    // Each SDP branch owns both of its states.
    if (Object.keys(result).length !== 1) throw new Error('Invalid Model Armor SDP result');
    result = result.inspectResult ?? result.deidentifyResult ?? result.redactResult;
  }
  if (result?.executionState === undefined)
    throw new Error(`Model Armor filter ${name} did not include an execution state`);
  const match = matched(name, result);
  if (name === 'rai') return raiReasons(result, match);
  if (!match) return [];
  if (name === 'pi_and_jailbreak') {
    const level = result.confidenceLevel;
    return [CONFIDENCE.has(level) ? `Prompt Injection (${level})` : 'Prompt Injection'];
  }
  return [{ malicious_uris: 'Malicious URL', csam: 'CSAM', sdp: 'Sensitive Data' }[name]];
}

function evaluateSanitizationResult(json, context, direction) {
  const status = context?.response?.status;
  if ((status && (status < 200 || status >= 300)) || json?.error) {
    const code = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 'unknown';
    throw new Error(
      `Model Armor request failed with HTTP ${code}${code === 401 ? ' Unauthorized' : ''}`,
    );
  }

  const result = json?.sanitizationResult;
  if (!result) {
    throw new Error('Model Armor response did not include sanitizationResult');
  }
  if (result.invocationResult !== 'SUCCESS') {
    throw new Error(
      `Model Armor invocation was ${['PARTIAL', 'FAILURE'].includes(result.invocationResult) ? result.invocationResult : 'unknown'}`,
    );
  }

  const filterResults = result.filterResults;
  if (
    !filterResults ||
    typeof filterResults !== 'object' ||
    Array.isArray(filterResults) ||
    Object.keys(filterResults).length === 0
  ) {
    throw new Error('Model Armor response did not include any filter results');
  }

  const reasons = Object.entries(filterResults).flatMap(filterReasons);

  const matchState = result.filterMatchState;
  if (!VALID_MATCH_STATES.has(matchState)) {
    throw new Error('Unknown Model Armor filter match state');
  }

  const flagged = matchState === 'MATCH_FOUND';
  // The aggregate must agree with the children. A clean aggregate hiding a matched child
  // (or vice versa) is a malformed/indeterminate response, not a clean scan — fail closed.
  if (flagged !== Boolean(reasons.length)) {
    throw new Error(
      `Model Armor aggregate match state ${matchState} disagrees with its filter results`,
    );
  }

  const reason = reasons.join('; ');
  return {
    output: flagged ? `FLAGGED: ${reason}` : 'NO MATCH',
    guardrails: {
      flagged,
      flaggedInput: flagged && direction === 'input',
      flaggedOutput: flagged && direction === 'output',
      ...(reason ? { reason } : {}),
    },
    raw: null,
    metadata: {
      modelArmor: { invocationResult: result.invocationResult, filterMatchState: matchState },
    },
  };
}

/**
 * Build a response transform bound to a finding direction (`input` or `output`).
 */
export function createModelArmorTransform(direction) {
  return (json, _text, context) => evaluateSanitizationResult(json, context, direction);
}

// Prompt-side default: `sanitizeUserPrompt` findings attribute to `flaggedInput`.
export default createModelArmorTransform('input');

// Explicit prompt-side alias for readability.
export const transformModelArmorUserPrompt = createModelArmorTransform('input');

// Response-side: `sanitizeModelResponse` findings attribute to `flaggedOutput`.
export const transformModelArmorModelResponse = createModelArmorTransform('output');

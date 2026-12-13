import { BaseAssertionTypesSchema } from '@promptfoo/types';
import type { Assertion, AssertionType } from '@promptfoo/types';

const BASE_ASSERTION_TYPE_SET = new Set<string>(BaseAssertionTypesSchema.options);
const SPECIAL_ASSERTION_TYPES = new Set<string>(['max-score', 'select-best']);

function getSupportedBaseType(type: string): AssertionType | undefined {
  if (SPECIAL_ASSERTION_TYPES.has(type) || type.startsWith('promptfoo:redteam:')) {
    return type as AssertionType;
  }
  const base = type.startsWith('not-') ? type.slice(4) : type;
  return BASE_ASSERTION_TYPE_SET.has(base) ? (base as AssertionType) : undefined;
}

export const ARRAY_VALUE_ASSERTION_TYPES = new Set<AssertionType>([
  'contains-any',
  'contains-all',
  'icontains-any',
  'icontains-all',
  'not-contains-any',
  'not-contains-all',
  'not-icontains-any',
  'not-icontains-all',
]);

export const THRESHOLD_ASSERTION_TYPES = new Set<AssertionType>([
  'cost',
  'latency',
  'perplexity',
  'perplexity-score',
  'not-cost',
  'not-latency',
  'not-perplexity',
  'not-perplexity-score',
]);

export const REQUIRED_THRESHOLD_ASSERTION_TYPES = new Set<AssertionType>([
  'cost',
  'latency',
  'not-cost',
  'not-latency',
]);

export const WORD_COUNT_ASSERTION_TYPES = new Set<AssertionType>(['word-count', 'not-word-count']);

export const TEXT_SCORE_ASSERTION_TYPES = new Set<AssertionType>([
  'bleu',
  'not-bleu',
  'rouge-l',
  'not-rouge-l',
  'rouge-n',
  'not-rouge-n',
  'rouge-s',
  'not-rouge-s',
  'similar',
  'not-similar',
]);

export const PI_SCORE_ASSERTION_TYPES = new Set<AssertionType>(['pi', 'not-pi']);

export const RAG_SCORE_ASSERTION_TYPES = new Set<AssertionType>([
  'answer-relevance',
  'not-answer-relevance',
  'context-faithfulness',
  'not-context-faithfulness',
  'context-recall',
  'not-context-recall',
  'context-relevance',
  'not-context-relevance',
]);

export const MODEL_JUDGE_SCORE_ASSERTION_TYPES = new Set<AssertionType>([
  'agent-rubric',
  'not-agent-rubric',
  'llm-rubric',
  'not-llm-rubric',
  'g-eval',
  'not-g-eval',
]);

export const TRAJECTORY_GOAL_SUCCESS_ASSERTION_TYPES = new Set<AssertionType>([
  'trajectory:goal-success',
  'not-trajectory:goal-success',
]);

const OPTIONAL_SQL_CONFIGURATION_TYPES = new Set<AssertionType>(['is-sql', 'contains-sql']);

const REQUIRED_TEXT_OR_NUMBER_ASSERTION_TYPES = new Set<AssertionType>([
  'contains',
  'icontains',
  'starts-with',
]);

const REQUIRED_STRING_ASSERTION_TYPES = new Set<AssertionType>([
  'regex',
  'webhook',
  'context-recall',
  'factuality',
  'finish-reason',
  'levenshtein',
  'model-graded-closedqa',
  'model-graded-factuality',
  'pi',
  'rouge-l',
  'rouge-n',
  'rouge-s',
  'search-rubric',
  'select-best',
  'javascript',
  'python',
  'ruby',
]);

const REQUIRED_STRING_OR_ARRAY_ASSERTION_TYPES = new Set<AssertionType>([
  'bleu',
  'gleu',
  'g-eval',
  'meteor',
  'similar',
  'similar:cosine',
  'similar:dot',
  'similar:euclidean',
  'tool-call-f1',
]);

export const NAMED_MATCHER_ASSERTION_TYPES = new Set<AssertionType>([
  'skill-used',
  'not-skill-used',
  'trajectory:tool-used',
  'not-trajectory:tool-used',
]);

function hasNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function hasNonBlankStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(hasNonBlankString);
}

function hasNonBlankStringOrStringArray(value: unknown): boolean {
  return hasNonBlankString(value) || hasNonBlankStringArray(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasMatcherName(value: Record<string, unknown>): boolean {
  return hasNonBlankString(value.name) || hasNonBlankString(value.pattern);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function getTrajectoryToolSequenceSteps(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) {
    return value;
  }

  if (isRecord(value) && Array.isArray(value.steps)) {
    return value.steps;
  }

  return undefined;
}

function isUsableTrajectorySequenceStep(step: unknown): boolean {
  return typeof step === 'string' ? step.trim() !== '' : isRecord(step) && hasMatcherName(step);
}

function getThresholdError(type: AssertionType, threshold: unknown): string | undefined {
  const valid = typeof threshold === 'number' && Number.isFinite(threshold) && threshold >= 0;
  if (REQUIRED_THRESHOLD_ASSERTION_TYPES.has(type) && !valid) {
    return type === 'latency'
      ? 'Enter a maximum latency in milliseconds, 0 or greater.'
      : 'Enter a maximum cost, 0 or greater.';
  }
  if (threshold === undefined || (valid && threshold <= 1)) {
    return undefined;
  }
  if (type === 'perplexity-score') {
    return 'Enter a normalized score threshold from 0 to 1.';
  }
  if (!valid && THRESHOLD_ASSERTION_TYPES.has(type)) {
    return 'Enter a threshold value of 0 or greater.';
  }
  if (
    TEXT_SCORE_ASSERTION_TYPES.has(type) ||
    RAG_SCORE_ASSERTION_TYPES.has(type) ||
    MODEL_JUDGE_SCORE_ASSERTION_TYPES.has(type) ||
    TRAJECTORY_GOAL_SUCCESS_ASSERTION_TYPES.has(type)
  ) {
    return 'Enter a score threshold from 0 to 1.';
  }
  if (!valid && PI_SCORE_ASSERTION_TYPES.has(type)) {
    return 'Enter a passing score threshold of 0 or greater.';
  }
  return undefined;
}

function getWordCountError(type: AssertionType, value: unknown): string | undefined {
  if (!WORD_COUNT_ASSERTION_TYPES.has(type)) {
    return undefined;
  }

  if (isNonNegativeInteger(value)) {
    return undefined;
  }

  if (typeof value === 'string' && value.trim() !== '') {
    const parsedValue = Number(value);
    return isNonNegativeInteger(parsedValue)
      ? undefined
      : 'Enter word counts as whole numbers, 0 or greater.';
  }

  if (!isRecord(value)) {
    return 'Enter an exact word count or at least one limit.';
  }

  const { min, max } = value;
  if (min === undefined && max === undefined) {
    return 'Enter an exact word count or at least one limit.';
  }
  if (
    (min !== undefined && !isNonNegativeInteger(min)) ||
    (max !== undefined && !isNonNegativeInteger(max))
  ) {
    return 'Enter word counts as whole numbers, 0 or greater.';
  }
  if (typeof min === 'number' && typeof max === 'number' && min > max) {
    return 'Minimum word count cannot exceed maximum word count.';
  }

  return undefined;
}

function getTraceAttributeFiltersError(value: unknown): string | undefined {
  if (!isRecord(value) || value.attributes === undefined) {
    return undefined;
  }
  const attributes = value.attributes;
  if (
    !isRecord(attributes) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(attributes)) ||
    Object.values(attributes).some(
      (attribute) =>
        typeof attribute !== 'string' &&
        typeof attribute !== 'boolean' &&
        !(typeof attribute === 'number' && Number.isFinite(attribute)),
    )
  ) {
    return 'Enter trace attribute filters as a JSON object with string, boolean, or finite number values.';
  }
  return undefined;
}

function getTraceSpanCountValueError(value: unknown): string | undefined {
  if (!isRecord(value) || !hasNonBlankString(value.pattern)) {
    return 'Enter JSON with a span name pattern.';
  }
  if (
    (value.min !== undefined && (typeof value.min !== 'number' || !Number.isFinite(value.min))) ||
    (value.max !== undefined && (typeof value.max !== 'number' || !Number.isFinite(value.max)))
  ) {
    return 'Enter numeric trace span count limits.';
  }
  return getTraceAttributeFiltersError(value);
}

function getTraceSpanDurationValueError(value: unknown): string | undefined {
  if (!isRecord(value) || typeof value.max !== 'number' || !Number.isFinite(value.max)) {
    return 'Enter JSON with a maximum trace span duration.';
  }
  if (
    value.percentile !== undefined &&
    (typeof value.percentile !== 'number' ||
      !Number.isFinite(value.percentile) ||
      value.percentile < 0 ||
      value.percentile > 100)
  ) {
    return 'Enter a trace span percentile from 0 to 100.';
  }
  return getTraceAttributeFiltersError(value);
}

function getTrajectoryToolArgsMatchValueError(value: unknown): string | undefined {
  if (!isRecord(value) || !hasMatcherName(value)) {
    return 'Enter JSON with a tool name or pattern and expected args.';
  }
  if (!('args' in value) && !('arguments' in value)) {
    return 'Enter JSON with a tool name or pattern and expected args.';
  }
  if (value.mode !== undefined && value.mode !== 'partial' && value.mode !== 'exact') {
    return 'Set trajectory tool args mode to "partial" or "exact".';
  }
  return undefined;
}

function getTrajectoryStepCountValueError(value: unknown): string | undefined {
  if (!isRecord(value) || (typeof value.min !== 'number' && typeof value.max !== 'number')) {
    return 'Enter JSON with a minimum or maximum trajectory step count.';
  }
  return undefined;
}

function getTrajectoryToolSequenceValueError(value: unknown): string | undefined {
  const steps = getTrajectoryToolSequenceSteps(value);
  if (!steps || steps.length === 0) {
    return 'Enter a non-empty JSON tool sequence.';
  }
  if (!steps.every(isUsableTrajectorySequenceStep)) {
    return 'Each trajectory tool sequence step needs a name or pattern.';
  }
  return undefined;
}

function getStructuredValueError(type: AssertionType, value: unknown): string | undefined {
  if (OPTIONAL_SQL_CONFIGURATION_TYPES.has(type) && value !== undefined && !isRecord(value)) {
    return 'Enter optional SQL validation settings as a JSON object.';
  }

  if (type === 'trace-span-count') {
    return getTraceSpanCountValueError(value);
  }
  if (type === 'trace-span-duration') {
    return getTraceSpanDurationValueError(value);
  }
  if (type === 'trace-error-spans') {
    return getTraceAttributeFiltersError(value);
  }
  if (type === 'trajectory:tool-args-match') {
    return getTrajectoryToolArgsMatchValueError(value);
  }
  if (type === 'trajectory:step-count') {
    return getTrajectoryStepCountValueError(value);
  }
  if (type === 'trajectory:tool-sequence') {
    return getTrajectoryToolSequenceValueError(value);
  }

  return undefined;
}

function getRequiredStringValueError(type: AssertionType, value: unknown): string | undefined {
  if (!REQUIRED_STRING_ASSERTION_TYPES.has(type) || hasNonBlankString(value)) {
    return undefined;
  }

  if (type === 'select-best') {
    return 'Enter criteria for selecting the best output.';
  }
  if (type === 'finish-reason') {
    return 'Select or enter the expected finish reason.';
  }
  if (type === 'webhook') {
    return 'Enter the webhook URL that will validate responses.';
  }
  if (PI_SCORE_ASSERTION_TYPES.has(type)) {
    return 'Enter criteria for Pi Labs scoring.';
  }
  if (type === 'context-recall') {
    return 'Enter the ground truth answer for context recall.';
  }
  if (type === 'factuality') {
    return 'Enter the factual reference statement.';
  }
  if (type === 'model-graded-closedqa') {
    return 'Enter the criterion the response must meet.';
  }

  return 'Enter an expected value before saving this check.';
}

function getModerationValueError(type: AssertionType, value: unknown): string | undefined {
  if (
    type === 'moderation' &&
    value !== undefined &&
    !(
      (typeof value === 'string' && value.trim() === '') ||
      // An empty array is truthy, so the runtime handler's invariant
      // (`!value || (Array.isArray(value) && typeof value[0] === 'string')`)
      // throws on `[]`. Require a non-empty string array to match that.
      (Array.isArray(value) &&
        value.length > 0 &&
        value.every((category) => typeof category === 'string'))
    )
  ) {
    return 'Enter moderation categories as a comma-separated list.';
  }

  return undefined;
}

function getBasicExpectedValueError(type: AssertionType, value: unknown): string | undefined {
  if (ARRAY_VALUE_ASSERTION_TYPES.has(type) && !hasNonBlankStringOrStringArray(value)) {
    return 'Enter at least one comma-separated value for this check.';
  }

  if (
    REQUIRED_TEXT_OR_NUMBER_ASSERTION_TYPES.has(type) &&
    !hasNonBlankString(value) &&
    !(typeof value === 'number' && Number.isFinite(value))
  ) {
    return 'Enter an expected value before saving this check.';
  }

  if (
    REQUIRED_STRING_OR_ARRAY_ASSERTION_TYPES.has(type) &&
    !hasNonBlankString(value) &&
    !hasNonBlankStringArray(value)
  ) {
    if (type.includes('similar')) {
      return 'Enter an expected answer for semantic similarity.';
    }
    if (type.includes('g-eval')) {
      return 'Enter at least one grading criterion for G-Eval.';
    }

    return 'Enter at least one reference answer for this check.';
  }

  return undefined;
}

function getTrajectoryGoalValueError(type: AssertionType, value: unknown): string | undefined {
  if (
    TRAJECTORY_GOAL_SUCCESS_ASSERTION_TYPES.has(type) &&
    !hasNonBlankString(value) &&
    !(isRecord(value) && hasNonBlankString(value.goal))
  ) {
    return 'Enter the goal that the agent should achieve.';
  }

  return undefined;
}

function getNamedMatcherValueError(type: AssertionType, value: unknown): string | undefined {
  if (
    NAMED_MATCHER_ASSERTION_TYPES.has(type) &&
    !hasNonBlankString(value) &&
    !hasNonBlankStringArray(value) &&
    !(isRecord(value) && hasMatcherName(value))
  ) {
    return type.includes('skill')
      ? 'Enter the expected skill name.'
      : 'Enter the expected traced tool name.';
  }

  return undefined;
}

function getSkillCountValueError(assertion: Assertion): string | undefined {
  if (
    (assertion.type === 'skill-used' || assertion.type === 'not-skill-used') &&
    isRecord(assertion.value) &&
    hasMatcherName(assertion.value)
  ) {
    const { min, max } = assertion.value;
    if (
      (min !== undefined && !isNonNegativeInteger(min)) ||
      (max !== undefined && !isNonNegativeInteger(max))
    ) {
      return 'Enter skill count limits as whole numbers, 0 or greater.';
    }
    if (typeof min === 'number' && typeof max === 'number' && max < min) {
      return 'Maximum skill count cannot be less than minimum skill count.';
    }
    if (
      assertion.type === 'not-skill-used' &&
      (min !== undefined || (max !== undefined && max !== 0))
    ) {
      return 'Forbidden skill checks only support no count limit or a maximum of 0.';
    }
  }

  return undefined;
}

export function getRunnableAssertionValueError(assertion: Assertion): string | undefined {
  const type = getSupportedBaseType(assertion.type);
  if (!type) {
    return 'Select a supported assertion type before running.';
  }

  const thresholdError = getThresholdError(type, assertion.threshold);
  if (thresholdError) {
    return thresholdError;
  }

  const { value } = assertion;
  return (
    getWordCountError(type, value) ||
    getStructuredValueError(type, value) ||
    getModerationValueError(type, value) ||
    getBasicExpectedValueError(type, value) ||
    getRequiredStringValueError(type, value) ||
    getTrajectoryGoalValueError(type, value) ||
    getNamedMatcherValueError(type, value) ||
    getSkillCountValueError(assertion)
  );
}

// Save-time entry point. Currently identical to the run-time check, but kept as a
// distinct seam: the editor saves an assertion before it is runnable, and save-time
// validation is expected to diverge (e.g. allow drafts) from run-time validation.
export function getAssertionValueError(assertion: Assertion): string | undefined {
  return getRunnableAssertionValueError(assertion);
}

export function getFirstRunnableAssertionValueError(
  assertions: unknown[] | undefined,
): string | undefined {
  for (const assertion of assertions ?? []) {
    if (!isRecord(assertion) || typeof assertion.type !== 'string') {
      return 'Select a valid assertion type before running.';
    }

    if (assertion.type === 'assert-set') {
      if (!Array.isArray(assertion.assert)) {
        return 'Select a valid assertion type before running.';
      }
      const nestedError = getFirstRunnableAssertionValueError(assertion.assert);
      if (nestedError) {
        return nestedError;
      }
      continue;
    }

    const error = getRunnableAssertionValueError(assertion as Assertion);
    if (error) {
      return error;
    }
  }

  return undefined;
}

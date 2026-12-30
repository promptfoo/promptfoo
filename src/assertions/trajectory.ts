import { isDeepStrictEqual } from 'node:util';

import { isGraderFailure, matchesTrajectoryGoalSuccess } from '../matchers/llmGrading';
import { matchesPattern } from './traceUtils';
import {
  extractTrajectorySteps,
  formatTrajectoryArgs,
  formatTrajectoryStep,
  matchesTrajectoryStep,
  normalizeTrajectoryMatcher,
  summarizeTrajectoryForJudge,
  type TrajectoryStepMatcher,
} from './trajectoryUtils';

import type { AssertionParams, GradingResult } from '../types/index';

interface TrajectoryCountValue extends TrajectoryStepMatcher {
  max?: number;
  min?: number;
}

interface TrajectorySequenceValue {
  mode?: 'exact' | 'in_order';
  steps: Array<string | TrajectoryStepMatcher>;
}

interface TrajectoryGoalSuccessValue {
  goal: string;
}

type ToolArgsDefaults = Record<string, unknown>;

interface TrajectoryToolArgsMatchValue extends TrajectoryStepMatcher {
  args?: unknown;
  arguments?: unknown;
  mode?: 'exact' | 'partial';
  defaults?: ToolArgsDefaults;
  ignore?: string | string[];
}

function getTraceOrThrow(params: AssertionParams) {
  const trace = params.assertionValueContext.trace;
  if (!trace || !trace.spans) {
    throw new Error(`No trace data available for ${params.baseType} assertion`);
  }
  return trace;
}

function applyInverse(pass: boolean, inverse: boolean) {
  return inverse ? !pass : pass;
}

function formatStepList(stepLabels: string[]): string {
  return stepLabels.length > 0 ? stepLabels.join(', ') : '(none)';
}

function requireNamedTrajectoryMatcher(
  matcher: TrajectoryStepMatcher,
  assertionType: string,
  index?: number,
) {
  if (matcher.pattern || matcher.name) {
    return;
  }

  const stepLabel = index === undefined ? 'object' : `step ${index + 1}`;
  throw new Error(
    `${assertionType} assertion ${stepLabel} must include a name or pattern property`,
  );
}

function resolveGoalSuccessValue(value: unknown): TrajectoryGoalSuccessValue {
  if (typeof value === 'string' && value.trim()) {
    return { goal: value.trim() };
  }

  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof (value as TrajectoryGoalSuccessValue).goal === 'string' &&
    (value as TrajectoryGoalSuccessValue).goal.trim()
  ) {
    return {
      goal: (value as TrajectoryGoalSuccessValue).goal.trim(),
    };
  }

  throw new Error(
    'trajectory:goal-success assertion must have a string value or an object with a goal property',
  );
}

function resolveToolMatchers(
  value: unknown,
):
  | { kind: 'list'; matchers: TrajectoryStepMatcher[] }
  | { kind: 'count'; matcher: TrajectoryCountValue } {
  if (typeof value === 'string') {
    return {
      kind: 'list',
      matchers: [normalizeTrajectoryMatcher(value, 'tool')],
    };
  }

  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return {
      kind: 'list',
      matchers: value.map((item) => normalizeTrajectoryMatcher(item, 'tool')),
    };
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return { kind: 'count', matcher: normalizeCountMatcher(value as TrajectoryCountValue, 'tool') };
  }

  throw new Error(
    'trajectory:tool-used assertion must have a string, string array, or object value',
  );
}

export const handleTrajectoryToolUsed = (params: AssertionParams): GradingResult => {
  const trace = getTraceOrThrow(params);
  const steps = extractTrajectorySteps(trace).filter((step) => step.type === 'tool');
  const expected = resolveToolMatchers(params.renderedValue ?? params.assertion.value);

  if (expected.kind === 'list') {
    if (expected.matchers.length === 0) {
      throw new Error('trajectory:tool-used assertion requires at least one expected tool');
    }

    const violations = expected.matchers.filter((matcher) => {
      const found = steps.some((step) => matchesTrajectoryStep(step, matcher));
      return params.inverse ? found : !found;
    });

    const pass = violations.length === 0;
    const tools = (pass ? expected.matchers : violations)
      .map((matcher) => matcher.pattern || matcher.name || '*')
      .join(', ');
    const actualTools = () => formatStepList(steps.map(formatTrajectoryStep));
    const reason = params.inverse
      ? pass
        ? `Forbidden tool(s) were not used: ${tools}`
        : `Forbidden tool(s) were used: ${tools}. Actual tools: ${actualTools()}`
      : `${pass ? 'Observed' : 'Missing'} required tool(s): ${tools}. Actual tools: ${actualTools()}`;

    return {
      pass,
      score: pass ? 1 : 0,
      reason,
      assertion: params.assertion,
    };
  }

  const matcher = expected.matcher;
  const min = matcher.min ?? 1;
  const max = matcher.max;
  requireNamedTrajectoryMatcher(matcher, 'trajectory:tool-used');

  const matchingSteps = steps.filter((step) => matchesTrajectoryStep(step, matcher));
  const count = matchingSteps.length;
  const basePass = count >= min && (max === undefined || count <= max);
  const pass = applyInverse(basePass, params.inverse);
  const matcherLabel = matcher.pattern || matcher.name || '*';

  let reason = `Matched tool "${matcherLabel}" ${count} time(s)`;
  if (max === undefined) {
    reason += ` (expected at least ${min})`;
  } else {
    reason += ` (expected ${min}-${max})`;
  }
  if (matchingSteps.length > 0) {
    reason += `. Matches: ${matchingSteps.map(formatTrajectoryStep).join(', ')}`;
  }

  if (params.inverse) {
    reason = basePass
      ? `Tool "${matcherLabel}" matched ${count} time(s), which violates the inverse assertion`
      : `Tool "${matcherLabel}" did not satisfy the forbidden match condition`;
  }

  return {
    pass,
    score: pass ? 1 : 0,
    reason,
    assertion: params.assertion,
  };
};

function resolveSequenceValue(value: unknown): TrajectorySequenceValue {
  if (Array.isArray(value)) {
    return {
      mode: 'in_order',
      steps: value as Array<string | TrajectoryStepMatcher>,
    };
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const sequenceValue = value as Partial<TrajectorySequenceValue>;
    return {
      mode: sequenceValue.mode || 'in_order',
      steps: sequenceValue.steps || [],
    };
  }

  throw new Error('trajectory:tool-sequence assertion must have an array or object value');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function matchesExpectedArgsPartial(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((item, index) => matchesExpectedArgsPartial(actual[index], item))
    );
  }

  if (isRecord(expected)) {
    if (!isRecord(actual)) {
      return false;
    }

    return Object.entries(expected).every(
      ([key, expectedValue]) =>
        Object.prototype.hasOwnProperty.call(actual, key) &&
        matchesExpectedArgsPartial(actual[key], expectedValue),
    );
  }

  return isDeepStrictEqual(actual, expected);
}

function matchesIgnoreKey(entry: string, key: string): boolean {
  if (entry === key) {
    return true;
  }
  // Entries containing glob characters are treated as patterns (e.g. "*_id" to ignore
  // request_id, order_id, ...). Plain entries stay an exact, case-sensitive match.
  if (/[*?]/.test(entry)) {
    return matchesPattern(key, entry);
  }
  return false;
}

function filterToolArgs(args: unknown, ignore: string[], defaults?: ToolArgsDefaults) {
  const ignored: string[] = [];
  const defaulted: string[] = [];
  if ((!ignore.length && !defaults) || !isRecord(args)) {
    return { cleaned: args, ignored, defaulted };
  }

  // fromEntries preserves "__proto__" as an own key. Dropping it would let an
  // unexpected argument escape exact matching.
  const cleaned = Object.fromEntries(
    Object.entries(args).filter(([key, value]) => {
      if (ignore.some((entry) => matchesIgnoreKey(entry, key))) {
        ignored.push(key);
        return false;
      }
      if (defaults && Object.hasOwn(defaults, key) && isDeepStrictEqual(value, defaults[key])) {
        defaulted.push(key);
        return false;
      }
      return true;
    }),
  );
  return { cleaned, ignored, defaulted };
}

function resolveToolArgsMatchMode(
  mode: TrajectoryToolArgsMatchValue['mode'],
): NonNullable<TrajectoryToolArgsMatchValue['mode']> {
  if (mode === undefined) {
    return 'partial';
  }

  if (mode === 'partial' || mode === 'exact') {
    return mode;
  }

  throw new Error('trajectory:tool-args-match assertion mode must be "partial" or "exact"');
}

function resolveToolArgsMatchDefaults(defaults: unknown): ToolArgsDefaults | undefined {
  if (defaults === undefined) {
    return undefined;
  }

  if (!isRecord(defaults)) {
    throw new Error(
      'trajectory:tool-args-match assertion defaults must be an object mapping argument names to default values',
    );
  }

  return defaults;
}

function resolveToolArgsMatchIgnore(ignore: unknown): string[] {
  if (ignore === undefined) {
    return [];
  }

  const entries = Array.isArray(ignore) ? ignore : [ignore];
  for (const entry of entries) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw new Error(
        'trajectory:tool-args-match assertion ignore must be a non-empty string or an array of non-empty strings',
      );
    }
  }

  return entries as string[];
}

function resolveToolArgsMatchValue(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('trajectory:tool-args-match assertion must have an object value');
  }

  const matcher = normalizeTrajectoryMatcher(value as TrajectoryStepMatcher, 'tool');
  requireNamedTrajectoryMatcher(matcher, 'trajectory:tool-args-match');

  const expectedArgs = Object.prototype.hasOwnProperty.call(value, 'args')
    ? (value as TrajectoryToolArgsMatchValue).args
    : (value as TrajectoryToolArgsMatchValue).arguments;

  if (expectedArgs === undefined) {
    throw new Error(
      'trajectory:tool-args-match assertion must include an args or arguments property',
    );
  }

  return {
    matcher,
    expectedArgs,
    mode: resolveToolArgsMatchMode((value as TrajectoryToolArgsMatchValue).mode),
    defaults: resolveToolArgsMatchDefaults((value as TrajectoryToolArgsMatchValue).defaults),
    ignore: resolveToolArgsMatchIgnore((value as TrajectoryToolArgsMatchValue).ignore),
  } as const;
}

export const handleTrajectoryToolSequence = (params: AssertionParams): GradingResult => {
  const trace = getTraceOrThrow(params);
  const toolSteps = extractTrajectorySteps(trace).filter((step) => step.type === 'tool');
  const value = resolveSequenceValue(params.renderedValue ?? params.assertion.value);
  const expectedMatchers = value.steps.map((step, index) => {
    const matcher = normalizeTrajectoryMatcher(step, 'tool');
    requireNamedTrajectoryMatcher(matcher, 'trajectory:tool-sequence', index);
    return matcher;
  });

  if (expectedMatchers.length === 0) {
    throw new Error('trajectory:tool-sequence assertion requires at least one expected step');
  }

  const actualTools = toolSteps.map(formatTrajectoryStep);
  let basePass = false;
  let reason = '';

  if (value.mode === 'exact') {
    basePass =
      toolSteps.length === expectedMatchers.length &&
      expectedMatchers.every((matcher, index) => matchesTrajectoryStep(toolSteps[index], matcher));

    if (basePass) {
      reason = `Observed exact tool sequence: ${formatStepList(actualTools)}`;
    } else {
      reason = `Expected exact tool sequence of ${expectedMatchers
        .map((matcher) => matcher.pattern || matcher.name || '*')
        .join(', ')}, but actual tools were ${formatStepList(actualTools)}`;
    }
  } else {
    const matchedSteps: string[] = [];

    for (const step of toolSteps) {
      if (matchedSteps.length >= expectedMatchers.length) {
        break;
      }

      if (matchesTrajectoryStep(step, expectedMatchers[matchedSteps.length])) {
        matchedSteps.push(formatTrajectoryStep(step));
      }
    }

    basePass = matchedSteps.length === expectedMatchers.length;

    if (basePass) {
      reason = `Observed tool sequence in order: ${matchedSteps.join(', ')}. Actual tools: ${formatStepList(actualTools)}`;
    } else {
      const nextExpected =
        expectedMatchers[matchedSteps.length]?.pattern ||
        expectedMatchers[matchedSteps.length]?.name ||
        '*';
      reason = `Expected tool "${nextExpected}" was not observed in order. Actual tools: ${formatStepList(actualTools)}`;
    }
  }

  const pass = applyInverse(basePass, params.inverse);
  if (params.inverse) {
    reason = basePass
      ? `Forbidden tool sequence was observed. Actual tools: ${formatStepList(actualTools)}`
      : `Forbidden tool sequence was not observed`;
  }

  return {
    pass,
    score: pass ? 1 : 0,
    reason,
    assertion: params.assertion,
  };
};

export const handleTrajectoryToolArgsMatch = (params: AssertionParams): GradingResult => {
  const trace = getTraceOrThrow(params);
  const toolSteps = extractTrajectorySteps(trace).filter((step) => step.type === 'tool');
  const { matcher, expectedArgs, mode, defaults, ignore } = resolveToolArgsMatchValue(
    params.renderedValue ?? params.assertion.value,
  );
  const matcherLabel = matcher.pattern || matcher.name || '*';
  const matchingSteps = toolSteps.filter((step) => matchesTrajectoryStep(step, matcher));
  const stepsWithArgs = matchingSteps.filter((step) => step.args !== undefined);

  // Ignore keys on both sides. Only strip defaults from the observed payload.
  const expected = stepsWithArgs.length
    ? filterToolArgs(expectedArgs, ignore).cleaned
    : expectedArgs;
  const matches = mode === 'exact' ? isDeepStrictEqual : matchesExpectedArgsPartial;
  for (const step of stepsWithArgs) {
    const { cleaned, ignored, defaulted } = filterToolArgs(step.args, ignore, defaults);
    if (!matches(cleaned, expected)) {
      continue;
    }
    const observed = `${formatTrajectoryStep(step)}. Args: ${formatTrajectoryArgs(step.args)}`;
    let reason = `Tool "${matcherLabel}" matched expected arguments (${mode}) on ${observed}`;
    if (params.inverse) {
      reason = `Forbidden argument match for tool "${matcherLabel}" was observed on ${observed}`;
    } else {
      if (ignored.length) {
        reason += `. Ignored argument(s): ${ignored.join(', ')}`;
      }
      if (defaulted.length) {
        reason += `. Ignored default argument(s): ${defaulted.join(', ')}`;
      }
    }
    return {
      pass: !params.inverse,
      score: params.inverse ? 0 : 1,
      reason,
      assertion: params.assertion,
    };
  }

  let reason: string;
  const observedArgs = formatStepList(stepsWithArgs.map((step) => formatTrajectoryArgs(step.args)));
  if (params.inverse) {
    reason =
      matchingSteps.length === 0
        ? `Forbidden argument match for tool "${matcherLabel}" was not observed because no tool call matched it`
        : `Forbidden argument match for tool "${matcherLabel}" was not observed. Observed args: ${observedArgs}`;
  } else if (stepsWithArgs.length === 0) {
    const actualTools = formatStepList(toolSteps.map(formatTrajectoryStep));
    reason =
      matchingSteps.length === 0
        ? `No tool call matched "${matcherLabel}". Actual tools: ${actualTools}`
        : `Tool "${matcherLabel}" was observed but no arguments were captured. Actual tools: ${actualTools}`;
  } else {
    reason = `No call to tool "${matcherLabel}" matched expected arguments (${mode}): ${formatTrajectoryArgs(expectedArgs)}. Observed args: ${observedArgs}`;
  }
  const pass = applyInverse(false, params.inverse);
  return {
    pass,
    score: pass ? 1 : 0,
    reason,
    assertion: params.assertion,
  };
};

function normalizeCountMatcher(value: TrajectoryCountValue, defaultType?: 'tool') {
  return {
    ...normalizeTrajectoryMatcher(value, defaultType),
    max: typeof value.max === 'number' ? value.max : undefined,
    min: typeof value.min === 'number' ? value.min : undefined,
  };
}

export const handleTrajectoryStepCount = (params: AssertionParams): GradingResult => {
  const trace = getTraceOrThrow(params);
  const steps = extractTrajectorySteps(trace);
  const value = params.renderedValue ?? params.assertion.value;
  if (!isRecord(value)) {
    throw new Error('trajectory:step-count assertion must have an object value');
  }
  const matcher = normalizeCountMatcher(value as TrajectoryCountValue);

  const { min, max } = matcher;
  if (min === undefined && max === undefined) {
    throw new Error('trajectory:step-count assertion must include a min or max property');
  }

  const matchingSteps = steps.filter((step) => matchesTrajectoryStep(step, matcher));
  const count = matchingSteps.length;
  const basePass = (min === undefined || count >= min) && (max === undefined || count <= max);
  const pass = applyInverse(basePass, params.inverse);

  const filterParts: string[] = [];
  if (matcher.type) {
    const types = Array.isArray(matcher.type) ? matcher.type : [matcher.type];
    filterParts.push(`type=${types.join('|')}`);
  }
  const pattern = matcher.pattern || matcher.name;
  if (pattern) {
    filterParts.push(`pattern=${pattern}`);
  }

  let reason = `Matched ${count} trajectory step(s)`;
  if (filterParts.length > 0) {
    reason += ` for ${filterParts.join(', ')}`;
  }

  if (min !== undefined && max !== undefined) {
    reason += ` (expected ${min}-${max})`;
  } else if (min !== undefined) {
    reason += ` (expected at least ${min})`;
  } else if (max !== undefined) {
    reason += ` (expected at most ${max})`;
  }

  if (matchingSteps.length > 0) {
    reason += `. Matches: ${matchingSteps.map(formatTrajectoryStep).join(', ')}`;
  }

  if (params.inverse) {
    reason = basePass
      ? `Trajectory step count satisfied the forbidden range`
      : `Trajectory step count did not satisfy the forbidden range`;
  }

  return {
    pass,
    score: pass ? 1 : 0,
    reason,
    assertion: params.assertion,
  };
};

export const handleTrajectoryGoalSuccess = async (
  params: AssertionParams,
): Promise<GradingResult> => {
  const trace = getTraceOrThrow(params);
  const { goal } = resolveGoalSuccessValue(params.renderedValue ?? params.assertion.value);
  const trajectory = summarizeTrajectoryForJudge(trace);
  const result = await matchesTrajectoryGoalSuccess(
    goal,
    trajectory,
    params.outputString,
    params.test.options,
    params.assertionValueContext.vars,
    params.assertion,
    params.providerCallContext,
  );

  if (!params.inverse) {
    return result;
  }

  if (isGraderFailure(result)) {
    return { ...result, assertion: params.assertion };
  }

  return {
    ...result,
    assertion: params.assertion,
    pass: !result.pass,
    score: result.pass ? 0 : 1,
    reason: result.pass
      ? `Agent unexpectedly achieved the goal: ${goal}`
      : `Agent did not achieve the forbidden goal: ${goal}`,
  };
};

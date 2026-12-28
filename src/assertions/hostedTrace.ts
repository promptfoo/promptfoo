import {
  isMissingTraceBodyUncertain,
  isUncertainTraceAttributeMatch,
  sanitizeTraceAttributes,
} from '../tracing/sanitizeAttributes';
import {
  filterTargetSpans,
  HOSTED_ABSENT_TOOL_ATTRIBUTES,
  HOSTED_CHAT_MODEL_ABSENT,
  HOSTED_SPAN_OPERATIONS,
  hasUncertainHostedChatName,
  isHostedSpanIdentifier,
  withoutReceivedHostedOwner,
} from '../tracing/spanFilter';
import {
  getLiveTestCaseAttributes,
  SPAN_ROLE_ATTRIBUTE,
  TEST_CASE_OUTCOME_ATTRIBUTES,
  TEST_CASE_SPAN_NAME,
} from '../tracing/spanRoles';
import { matchesPattern } from './traceUtils';
import { getHostedToolArguments, hasUnresolvedHostedCommand } from './trajectoryUtils';

import type { AssertionParams, AssertionType, AssertionValue } from '../types/index';
import type { TraceData, TraceSpan } from '../types/tracing';
import type { TrajectoryStepMatcher } from './trajectoryUtils';

const ARGUMENT_FILTER_KEYS = new Set(['gen_ai.tool.call.arguments', 'tool.arguments']);

function isCommandMatcher(value: unknown): boolean {
  if (!value || typeof value !== 'object' || !('type' in value)) {
    return false;
  }
  return value.type === 'command' || (Array.isArray(value.type) && value.type.includes('command'));
}

export function hasScopedHostedEvidence({ baseType, providerResponse }: AssertionParams) {
  return (
    providerResponse.metadata?.hostedTrace?.source === 'openai:agents-api' &&
    (baseType.startsWith('trajectory:') ||
      baseType === 'trace-span-count' ||
      baseType === 'trace-error-spans' ||
      baseType === 'trace-span-duration')
  );
}

function isHostedToolSpan(span: TraceSpan): boolean {
  return (
    span.attributes?.['gen_ai.operation.name'] === 'execute_tool' ||
    span.name.startsWith('execute_tool ')
  );
}

function hasIntactArguments(attributes: TraceSpan['attributes']): boolean {
  return (
    !!attributes &&
    !attributes['promptfoo.tool.arguments_redacted'] &&
    getHostedToolArguments(attributes) !== undefined
  );
}

function missingArgumentsReason(includeToolArguments: boolean): string {
  return includeToolArguments
    ? 'Some hosted tool arguments were unavailable or redacted. The trace cannot establish the requested argument check.'
    : 'The imported OpenAI Agents API trace excludes tool arguments. Enable includeToolArguments to grade this assertion.';
}

/** One definite mismatch rules out a span, regardless of unknown values for its other filters. */
function getRawFilterCoverageError(
  span: TraceSpan,
  filters: [string, unknown][],
  capture: {
    native: boolean;
    includeToolArguments: boolean;
    metadata?: Record<string, unknown>;
    uncertainName: boolean;
  },
): string | undefined {
  const attrs = span.attributes ?? {};
  const absentToolAttributes = attrs[HOSTED_ABSENT_TOOL_ATTRIBUTES];
  const tool = capture.native && isHostedToolSpan(span);
  let reason = capture.uncertainName
    ? 'A stored span name may be incomplete or redacted.'
    : undefined;
  for (const [key, expected] of filters) {
    if (!capture.native && isMissingTraceBodyUncertain(key, attrs, capture.metadata)) {
      reason ??= 'A local span body used by this filter may have been stripped from the export.';
    } else if (!capture.native && isUncertainTraceAttributeMatch(attrs[key], expected)) {
      reason ??= 'A local span attribute used by this filter may have been truncated or redacted.';
    } else if (
      ARGUMENT_FILTER_KEYS.has(key) &&
      tool &&
      (!capture.includeToolArguments || !hasIntactArguments(attrs) || attrs[key] === undefined)
    ) {
      reason = missingArgumentsReason(capture.includeToolArguments);
    } else if (Object.prototype.hasOwnProperty.call(attrs, key)) {
      if (attrs[key] !== expected) {
        return undefined;
      }
    } else if (
      !capture.native ||
      key === 'promptfoo.tool.arguments_redacted' ||
      (key === 'gen_ai.request.model' && attrs[HOSTED_CHAT_MODEL_ABSENT] === true) ||
      (!tool && Array.isArray(absentToolAttributes) && absentToolAttributes.includes(key))
    ) {
      // Missing local keys and known absences in the native projection rule out this span.
      return undefined;
    } else {
      reason ??=
        'A filtered attribute was not retained on the matching hosted spans. The trace cannot establish this assertion.';
    }
  }
  return reason;
}

// Use the count defaults from the trajectory handlers. A bare tool matcher requires one call.
function hasPositiveMinimum(value: object, defaultMin: number): boolean {
  const min = 'min' in value && typeof value.min === 'number' ? value.min : defaultMin;
  return min > 0 && !('max' in value && typeof value.max === 'number');
}

function provesObservedTool(type: AssertionType, value: AssertionValue | undefined): boolean {
  if (type === 'trajectory:tool-args-match') {
    return true;
  }
  if (type !== 'trajectory:tool-used') {
    return false;
  }
  if (typeof value === 'string' || Array.isArray(value)) {
    return true;
  }
  return !!value && typeof value === 'object' && hasPositiveMinimum(value, 1);
}

function getLocalAncestors(spans: TraceSpan[], parentId: string) {
  const byId = new Map<string, TraceSpan | null>();
  for (const span of spans) {
    byId.set(span.spanId, byId.has(span.spanId) ? null : span);
  }
  const ancestors: TraceSpan[] = [];
  let id: string | undefined = parentId;
  while (id && byId.has(id)) {
    const span = byId.get(id);
    // A duplicated ID, cycle or native ancestor cannot identify a local wrapper.
    if (!span || span.attributes?.['promptfoo.openai.hosted_trace']) {
      return { spans: [], unresolvedId: id };
    }
    byId.set(id, null);
    ancestors.push(span);
    id = span.parentSpanId;
  }
  return { spans: ancestors, unresolvedId: id };
}

function couldMatchTestCaseRoot(pattern: string, filters: unknown, trace: TraceData): boolean {
  if (!matchesPattern(TEST_CASE_SPAN_NAME, pattern)) {
    return false;
  }
  if (!filters || typeof filters !== 'object') {
    return true;
  }
  const attributeKeys = trace.metadata?.testCaseSpanAttributeKeys;
  if (!Array.isArray(attributeKeys) || !attributeKeys.includes(SPAN_ROLE_ATTRIBUTE)) {
    return true;
  }
  const root = getLiveTestCaseAttributes(trace.traceId, trace.metadata?.testCaseSpanId);
  const redact = trace.metadata?.otlpHttpRedactAttributes;
  const known = sanitizeTraceAttributes(root, {
    redactAttributes: Array.isArray(redact) ? redact : [],
  });
  return Object.entries(filters).every(([key, value]) => {
    if (key === SPAN_ROLE_ATTRIBUTE) {
      return value === 'test_case';
    }
    if (!attributeKeys.includes(key)) {
      return false;
    }
    // The outcome is set after grading. Receivers also assign transport attributes at export time.
    if (
      key.startsWith('otel.') ||
      key === TEST_CASE_OUTCOME_ATTRIBUTES.score ||
      key === TEST_CASE_OUTCOME_ATTRIBUTES.success
    ) {
      return true;
    }
    return (
      !Object.prototype.hasOwnProperty.call(known, key) ||
      known[key] === value ||
      isUncertainTraceAttributeMatch(known[key], value)
    );
  });
}

function getArgumentCoverageError(
  params: AssertionParams,
  includeToolArguments: boolean,
): string | undefined {
  const { baseType, renderedValue: value, inverse } = params;
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const reason = missingArgumentsReason(includeToolArguments);
  if (baseType === 'trajectory:tool-args-match') {
    // The matcher grades preserved fields and skips lossy candidates in exact mode.
    return includeToolArguments && !inverse ? undefined : reason;
  }
  if (baseType === 'trajectory:tool-sequence') {
    const steps = 'steps' in value ? value.steps : value;
    return Array.isArray(steps) && steps.some(isCommandMatcher) ? reason : undefined;
  }
  const stepCount = baseType === 'trajectory:step-count';
  const type = 'type' in value ? value.type : undefined;
  const untyped = stepCount && !type;
  if (!isCommandMatcher(value) && !(untyped && ('name' in value || 'pattern' in value))) {
    return undefined;
  }
  const positiveMinimum =
    provesObservedTool(baseType, value) || (stepCount && hasPositiveMinimum(value, 0));
  // A mixed or untyped minimum can be witnessed by a preserved tool or span name.
  const mixed = Array.isArray(type) && type.some((item) => item !== 'command');
  return !inverse && positiveMinimum && (includeToolArguments || untyped || mixed)
    ? undefined
    : reason;
}

/** A generic target can share its trace with an OpenAI-hosted grader. */
function excludeHostedGraderEvidence(
  { assertionValueContext }: AssertionParams,
  useStoredTraceOwnership: boolean,
): string | undefined {
  const trace = assertionValueContext.trace;
  if (!trace) {
    return undefined;
  }
  const hosted = trace.spans.some(
    ({ attributes }) =>
      attributes?.['promptfoo.openai.hosted_trace_requested'] === true ||
      typeof attributes?.['promptfoo.openai.hosted_trace'] === 'string',
  );
  if (!hosted) {
    return undefined;
  }
  const targetSpans = useStoredTraceOwnership ? filterTargetSpans(trace.spans) : trace.spans;
  if (!targetSpans.length) {
    return 'No target spans were available after excluding hosted grader evidence.';
  }
  if (
    targetSpans.some(
      ({ attributes }) => attributes?.['promptfoo.openai.hosted_trace_requested'] === true,
    )
  ) {
    return 'The OpenAI Agents API trace capture metadata is missing or invalid for this assertion.';
  }
  assertionValueContext.trace = { ...trace, spans: targetSpans };
  return undefined;
}

/** A qualified name has a known operation prefix and at least one identifier character. */
function couldMatchQualifiedName(pattern: string, operation: 'chat' | 'execute_tool'): boolean {
  const namePrefix = `${operation} `;
  if (!/[*?]/.test(pattern)) {
    return (
      pattern.toLowerCase().startsWith(namePrefix) &&
      isHostedSpanIdentifier(operation, pattern.slice(namePrefix.length))
    );
  }
  const [fixedPrefix] = pattern.split('*', 1);
  // Once a '*' can absorb an unknown suffix, retain the candidate. '?' still matches one character.
  return (
    (fixedPrefix.length > namePrefix.length || pattern.includes('*')) &&
    matchesPattern(namePrefix.slice(0, fixedPrefix.length), fixedPrefix.slice(0, namePrefix.length))
  );
}

/** Legacy exports retain the operation, but may omit the model from `chat <model>`. */
function isUncertainChatPattern(pattern: string): boolean {
  if (matchesPattern('chat', pattern)) {
    // A trailing wildcard can absorb any model suffix without losing the bare-name match.
    return !/\*[?*]*$/.test(pattern);
  }
  return couldMatchQualifiedName(pattern, 'chat');
}

function couldMatchMissingNativeSpan(pattern: string, filters: [string, unknown][]): boolean {
  if (filters.some(([key, value]) => key === 'gen_ai.provider.name' && value !== 'openai')) {
    return false;
  }
  const operationFilter = filters.find(([key]) => key === 'gen_ai.operation.name');
  return HOSTED_SPAN_OPERATIONS.some((operation) => {
    if (operationFilter && operationFilter[1] !== operation) {
      return false;
    }
    return (
      (operation !== 'execute_tool' && matchesPattern(operation, pattern)) ||
      (operation !== 'invoke_agent' && couldMatchQualifiedName(pattern, operation))
    );
  });
}

function countsUncertainChatNames(value: AssertionValue | undefined): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const matcher = value as TrajectoryStepMatcher;
  const pattern = matcher.pattern || matcher.name;
  const types = matcher.type;
  return (
    typeof pattern === 'string' &&
    !!pattern &&
    (!types || types === 'span' || (Array.isArray(types) && types.includes('span'))) &&
    isUncertainChatPattern(pattern)
  );
}

function getUncertainRawSpans(
  trace: TraceData,
  pattern: string,
  filters: [string, unknown][],
  parentId: string,
  includeToolArguments: boolean,
) {
  const uncertain = new Map<TraceSpan, string>();
  const selectsAllNames = /^\*+$/.test(pattern);
  for (const span of trace.spans) {
    const native = span.attributes?.['promptfoo.openai.hosted_trace'] === parentId;
    // OTLP can replace a name that echoed a protected attribute. Its stored
    // placeholder neither witnesses nor rules out a match on the original name.
    const uncertainName =
      !selectsAllNames &&
      (native
        ? hasUncertainHostedChatName(span) && isUncertainChatPattern(pattern)
        : pattern !== '' && span.name.includes('[REDACTED]'));
    if (!uncertainName && (!filters.length || !matchesPattern(span.name, pattern))) {
      continue;
    }
    const missing = getRawFilterCoverageError(span, filters, {
      native,
      includeToolArguments,
      metadata: trace.metadata,
      uncertainName,
    });
    if (missing) {
      uncertain.set(span, missing);
    }
  }
  return uncertain;
}

/** Pass uncertain candidates to the raw handlers so they can bound the requested statistic. */
function prepareRawTraceAssertion(
  params: AssertionParams,
  parentId: string,
  unresolvedId: string | undefined,
  includeToolArguments: boolean,
  partial: boolean,
): string | undefined {
  const trace = params.assertionValueContext.trace!;
  const filter = (params.renderedValue ?? params.assertion.value ?? {}) as {
    pattern?: string;
    attributes?: unknown;
  };
  const emptyErrorPattern = params.baseType === 'trace-error-spans' && filter.pattern === '';
  const pattern = typeof filter.pattern === 'string' && !emptyErrorPattern ? filter.pattern : '*';
  const attrs = filter.attributes;
  const filters = attrs && typeof attrs === 'object' ? Object.entries(attrs) : [];
  // The case root includes grading itself and closes after the live assertions.
  // Explicit filters may select it, while default operational checks measure target work.
  const targetWorkOnly =
    (params.baseType === 'trace-span-duration' || params.baseType === 'trace-error-spans') &&
    (filter.pattern === undefined || emptyErrorPattern) &&
    filters.length === 0;
  if (targetWorkOnly) {
    trace.spans = trace.spans.filter(
      (span) =>
        span.spanId !== trace.metadata?.testCaseSpanId &&
        !(
          !span.parentSpanId &&
          span.name === TEST_CASE_SPAN_NAME &&
          span.attributes?.[SPAN_ROLE_ATTRIBUTE] === 'test_case'
        ),
    );
  }
  // Any omitted native span would receive the same owner when imported.
  const ownerFilter = filters.find(([key]) => key === 'promptfoo.openai.hosted_trace');
  const missingNative =
    partial &&
    (!ownerFilter || ownerFilter[1] === parentId) &&
    couldMatchMissingNativeSpan(pattern, filters);
  let possible = missingNative ? Infinity : 0;
  let reason = missingNative
    ? 'The hosted trace is partial. Additional matching spans may be missing.'
    : undefined;
  if (!missingNative && unresolvedId && ownerFilter?.[1] !== parentId) {
    // The open evaluator root accounts for one possible span. A break elsewhere
    // in the local parent chain can hide an unknown number of ancestors.
    if (unresolvedId !== trace.metadata?.testCaseSpanId) {
      possible = Infinity;
    } else if (!targetWorkOnly && couldMatchTestCaseRoot(pattern, attrs, trace)) {
      possible = 1;
    }
    if (possible) {
      reason = 'A local ancestor is missing from the stored OpenAI Agents API trace.';
    }
  }
  const uncertain = getUncertainRawSpans(trace, pattern, filters, parentId, includeToolArguments);
  reason ??= uncertain.values().next().value;
  if (reason && hasScopedHostedEvidence(params)) {
    // A lossy value can equal a filter in the stored JSON. Only the handler's
    // possible matches may use it when calculating the count, error or timing bounds.
    trace.spans = trace.spans.filter((span) => !uncertain.has(span));
    params.traceSpanUncertainty = { missing: possible, candidates: [...uncertain.keys()], reason };
    return undefined;
  }
  return reason;
}

/** A wrapper span alone cannot establish that an action never occurred inside the hosted turn. */
export function prepareHostedTraceAssertion(
  params: AssertionParams,
  useStoredTraceOwnership: boolean,
): string | undefined {
  const { assertionValueContext, providerResponse, baseType, renderedValue, inverse } = params;
  if (!(baseType.startsWith('trajectory:') || baseType.startsWith('trace-'))) {
    return undefined;
  }
  const trace = assertionValueContext.trace;
  const hostedTrace = providerResponse.metadata?.hostedTrace;
  if (hostedTrace?.source !== 'openai:agents-api') {
    return excludeHostedGraderEvidence(params, useStoredTraceOwnership);
  }
  if (hostedTrace.status !== 'imported' && hostedTrace.status !== 'partial') {
    return 'The requested OpenAI Agents API trace was unavailable.';
  }
  const {
    parentSpanId: parentId,
    spanCount,
    includeToolArguments,
    toolArgumentsComplete,
    errorStatusComplete,
  } = hostedTrace;
  // Responses can be imported from JSON. A truthy string cannot attest to capture.
  if (
    typeof parentId !== 'string' ||
    !parentId.trim() ||
    !Number.isSafeInteger(spanCount) ||
    spanCount <= 0 ||
    typeof includeToolArguments !== 'boolean' ||
    typeof toolArgumentsComplete !== 'boolean' ||
    (toolArgumentsComplete && !includeToolArguments) ||
    (errorStatusComplete !== undefined && typeof errorStatusComplete !== 'boolean')
  ) {
    return 'The stored OpenAI Agents API trace capture metadata is invalid for this assertion.';
  }
  if (!trace) {
    return 'The imported OpenAI Agents API spans are unavailable for this assertion.';
  }
  const spans = trace.spans.map(withoutReceivedHostedOwner);
  const native = spans.filter(
    (span) => span.attributes?.['promptfoo.openai.hosted_trace'] === parentId,
  );
  if (native.length !== spanCount) {
    return 'The stored OpenAI Agents API spans are incomplete for this provider call.';
  }
  // Imports can repeat native records or claim a wrapper's ID. Neither proves a second call.
  const nativeIds = new Set(native.map((span) => span.spanId));
  if (
    nativeIds.size !== spanCount ||
    nativeIds.has(parentId) ||
    native.some(({ spanId }) => typeof spanId !== 'string' || !spanId.trim()) ||
    spans.some(
      (span) =>
        nativeIds.has(span.spanId) &&
        span.attributes?.['promptfoo.openai.hosted_trace'] !== parentId,
    )
  ) {
    return 'The stored OpenAI Agents API trace contains duplicate or missing span IDs.';
  }
  const partial = hostedTrace.status === 'partial';
  if (baseType.startsWith('trajectory:') && partial) {
    const reason =
      'The hosted trace is partial. It can only establish an observed tool call or matching arguments.';
    if (inverse || !provesObservedTool(baseType, renderedValue)) {
      return reason;
    }
    // A positive matcher can prove a pass. Missing calls could still satisfy an unmet requirement.
    params.traceSpanUncertainty = { missing: Infinity, candidates: [], reason };
  }
  // Raw span assertions can inspect the local case/target/provider wrappers.
  // A sibling tool or grader in the same row cannot establish an action in this turn.
  const ancestors = baseType.startsWith('trace-') ? getLocalAncestors(spans, parentId) : undefined;
  if (ancestors && !ancestors.spans.length) {
    return 'The local provider wrapper is missing or ambiguous in the stored OpenAI Agents API trace.';
  }
  assertionValueContext.trace = {
    ...trace,
    spans: ancestors ? [...native, ...ancestors.spans] : native,
  };
  if (ancestors) {
    return prepareRawTraceAssertion(
      params,
      parentId,
      ancestors.unresolvedId,
      includeToolArguments,
      partial,
    );
  }
  // Tool extraction depends on these aliases. A stripped or inconsistent name
  // cannot certify absence, even when all native IDs survived export.
  for (const span of native) {
    if (!isHostedToolSpan(span)) {
      continue;
    }
    const name = span.attributes?.['tool.name'] ?? span.attributes?.['gen_ai.tool.name'];
    if (
      !isHostedSpanIdentifier('execute_tool', name) ||
      'execute_tool ' + name !== span.name ||
      (span.attributes?.['gen_ai.tool.name'] ?? name) !== name
    ) {
      return 'The stored hosted tool name is missing or inconsistent.';
    }
  }
  // Tool matchers only inspect tool calls. A legacy chat name can affect the judge's
  // summary or a count of named span steps, but no steps are missing from this import.
  if (
    baseType === 'trajectory:goal-success' ||
    (baseType === 'trajectory:step-count' && countsUncertainChatNames(renderedValue))
  ) {
    const candidates = native.filter(hasUncertainHostedChatName);
    if (candidates.length) {
      const reason = 'A legacy hosted chat span may be missing its model name.';
      if (baseType === 'trajectory:goal-success') {
        return reason;
      }
      assertionValueContext.trace.spans = native.filter(
        (span) => !hasUncertainHostedChatName(span),
      );
      params.traceSpanUncertainty = { missing: 0, candidates, reason };
    }
  }
  const coverageError = getArgumentCoverageError(params, includeToolArguments);
  if (!coverageError) {
    return undefined;
  }
  // The row describes capture time. JSON export can truncate or redact a stored argument
  // without changing that row or the number of spans.
  const complete =
    includeToolArguments &&
    toolArgumentsComplete &&
    native.every((span) => !isHostedToolSpan(span) || hasIntactArguments(span.attributes)) &&
    ((baseType === 'trajectory:tool-args-match' && !isCommandMatcher(renderedValue)) ||
      !hasUnresolvedHostedCommand(assertionValueContext.trace));
  return complete ? undefined : coverageError;
}

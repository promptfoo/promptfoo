import { isSensitiveAttributeName } from './sanitizeAttributes';
import { SPAN_ROLE_ATTRIBUTE } from './spanRoles';

type ToolAttributeFamily = {
  prefix: string;
  nameSuffixes?: readonly string[];
  argSuffixes?: readonly string[];
  extraNameKeys?: readonly string[];
  extraArgKeys?: readonly string[];
};

export const COMMAND_ATTRIBUTE_KEYS = [
  'codex.command',
  'command',
  'command.name',
  'command_name',
] as const;

export const SEARCH_ATTRIBUTE_KEYS = [
  'codex.search.query',
  'search.query',
  'search_query',
] as const;

const TOOL_ATTRIBUTE_FAMILIES: readonly ToolAttributeFamily[] = [
  {
    prefix: 'tool',
    nameSuffixes: ['.name', '_name'],
    argSuffixes: ['.args', '.arguments', '.input', '_args', '_arguments', '_input'],
    extraNameKeys: ['tool'],
  },
  {
    prefix: 'function',
    nameSuffixes: ['.name', '_name'],
    argSuffixes: ['.args', '.arguments', '.input', '_args', '_arguments'],
  },
  {
    prefix: 'ai.toolCall',
    nameSuffixes: ['.name'],
    argSuffixes: ['.args', '.arguments', '.input'],
  },
  {
    prefix: 'gen_ai.tool',
    nameSuffixes: ['.name'],
    argSuffixes: ['.args', '.arguments', '.input'],
    extraArgKeys: ['gen_ai.tool.call.args', 'gen_ai.tool.call.arguments'],
  },
  {
    prefix: 'agent.tool',
    nameSuffixes: ['_name'],
    argSuffixes: ['.args', '.arguments', '.input'],
    extraNameKeys: ['agent.tool', 'agent.toolName'],
  },
  {
    prefix: 'codex.mcp',
    argSuffixes: ['.args', '.arguments', '.input'],
    extraNameKeys: ['codex.mcp.tool'],
  },
];

export const TOOL_NAME_ATTRIBUTE_KEYS: readonly string[] = TOOL_ATTRIBUTE_FAMILIES.flatMap(
  (family) => [
    ...(family.nameSuffixes ?? []).map((suffix) => `${family.prefix}${suffix}`),
    ...(family.extraNameKeys ?? []),
  ],
);

export const TOOL_ARGUMENT_ATTRIBUTE_KEYS: readonly string[] = [
  ...TOOL_ATTRIBUTE_FAMILIES.flatMap((family) => [
    ...(family.argSuffixes ?? []).map((suffix) => `${family.prefix}${suffix}`),
    ...(family.extraArgKeys ?? []),
  ]),
  'args',
  'arguments',
  'input',
];

/** Normalize imported tool calls to the attributes used by trace filtering and trajectory grading. */
export function getNormalizedToolAttributes(name: string, args?: unknown): Record<string, unknown> {
  return {
    'gen_ai.tool.name': name,
    'tool.name': name,
    ...(args !== undefined && {
      'tool.arguments': typeof args === 'string' ? args : JSON.stringify(args),
    }),
  };
}

export function getFirstStringAttribute(
  attributes: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!attributes) {
    return undefined;
  }

  for (const key of keys) {
    const value = attributes[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }

  return undefined;
}

export function getToolNameFromAttributes(
  attributes: Record<string, unknown> | undefined,
): string | undefined {
  return getFirstStringAttribute(attributes, TOOL_NAME_ATTRIBUTE_KEYS);
}

/** Decodes an attribute that may hold JSON, as tool arguments usually do. */
export function parseStructuredAttribute(value: unknown): unknown {
  if (value === undefined || value === null) {
    return undefined;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return undefined;
    }

    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }

  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'object') {
    return value;
  }

  return undefined;
}

export function getToolArgumentsFromAttributes(
  attributes: Record<string, unknown> | undefined,
): unknown {
  for (const key of TOOL_ARGUMENT_ATTRIBUTE_KEYS) {
    const value = parseStructuredAttribute(attributes?.[key]);
    if (value !== undefined) {
      return value;
    }
  }

  return undefined;
}

interface SpanLineage {
  spanId: string;
  parentSpanId?: string;
  attributes?: Record<string, unknown>;
}

/**
 * Leaves out the spans a grader produced while judging: its own span and everything under it.
 * Those record what the judge did, not what the target did.
 */
export function excludeGraderSpans<T extends SpanLineage>(spans: readonly T[]): T[] {
  const spansById = new Map(spans.map((span) => [span.spanId, span]));
  const ownedByGrader = new Map<string, boolean>();

  return spans.filter((span) => {
    const visited = new Set<string>();
    let ancestor: T | undefined = span;
    let owned = false;

    while (ancestor && !visited.has(ancestor.spanId)) {
      const known = ownedByGrader.get(ancestor.spanId);
      if (known !== undefined) {
        owned = known;
        break;
      }

      visited.add(ancestor.spanId);
      if (ancestor.attributes?.[SPAN_ROLE_ATTRIBUTE] === 'grader') {
        owned = true;
        break;
      }

      ancestor = ancestor.parentSpanId ? spansById.get(ancestor.parentSpanId) : undefined;
    }

    for (const spanId of visited) {
      ownedByGrader.set(spanId, owned);
    }
    return !owned;
  });
}

// Every provider call under test gets a span with its target type and provider ID.
const TARGET_TYPE_ATTRIBUTE = 'promptfoo.target.type';
const PROVIDER_ID_ATTRIBUTE = 'promptfoo.provider.id';
const STRATEGY_PROVIDER_PREFIX = 'promptfoo:redteam:';

/**
 * Leaves out what a red-team strategy ran itself, such as its attack provider. A strategy is the
 * provider under test, so it has a target span, and each call it makes to the real target has a
 * target span of its own inside that one: within a strategy only the spans under one of those
 * calls are the target's. A strategy span with no target span under it is left as it is, because
 * nothing in it says which spans are the target's.
 */
export function excludeStrategySpans<T extends SpanLineage>(spans: readonly T[]): T[] {
  const spansById = new Map(spans.map((span) => [span.spanId, span]));
  const isTargetSpan = (span: T) => span.attributes?.[TARGET_TYPE_ATTRIBUTE] !== undefined;
  const isStrategySpan = (span: T) => {
    const providerId = span.attributes?.[PROVIDER_ID_ATTRIBUTE];
    return (
      isTargetSpan(span) &&
      typeof providerId === 'string' &&
      providerId.startsWith(STRATEGY_PROVIDER_PREFIX)
    );
  };
  // The target spans at and above a span, nearest first.
  const targetSpansAbove = (span: T): T[] => {
    const found: T[] = [];
    const visited = new Set<string>();
    let ancestor: T | undefined = span;
    while (ancestor && !visited.has(ancestor.spanId)) {
      visited.add(ancestor.spanId);
      if (isTargetSpan(ancestor)) {
        found.push(ancestor);
      }
      ancestor = ancestor.parentSpanId ? spansById.get(ancestor.parentSpanId) : undefined;
    }
    return found;
  };

  const strategiesWithTargetCalls = new Set<string>();
  for (const span of spans) {
    if (isTargetSpan(span)) {
      for (const outer of targetSpansAbove(span).slice(1)) {
        if (isStrategySpan(outer)) {
          strategiesWithTargetCalls.add(outer.spanId);
        }
      }
    }
  }
  if (strategiesWithTargetCalls.size === 0) {
    return [...spans];
  }

  return spans.filter((span) => {
    const [owner] = targetSpansAbove(span);
    return !(owner && isStrategySpan(owner) && strategiesWithTargetCalls.has(owner.spanId));
  });
}

// Bounds on the tool-call list, so a runaway trace can't flood the judge prompt.
const MAX_JUDGE_TOOL_CALLS = 100;
const MAX_JUDGE_TOOL_CALL_CHARS = 1000;
// A call that is too long has its strings shortened to the first of these lengths that fits.
const JUDGE_TOOL_ARGUMENT_CHARS = [500, 200, 100, 50, 20];

function shortenForJudge(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const end = maxChars - 3;
  // Back up when the cut falls inside a surrogate pair.
  const safeEnd = (text.codePointAt(end - 1) ?? 0) > 0xffff ? end - 1 : end;
  return `${text.slice(0, safeEnd)}...`;
}

/**
 * Renders one call within the length bound. Strings are shortened only when the call does not
 * fit, so keys, numbers and short values stay in view behind a long argument. A call that still
 * does not fit is cut, and `cut` says so.
 */
function renderToolCallForJudge(call: Record<string, unknown>): { text: string; cut: boolean } {
  let text = JSON.stringify(call);
  for (const maxChars of JUDGE_TOOL_ARGUMENT_CHARS) {
    if (text.length <= MAX_JUDGE_TOOL_CALL_CHARS) {
      break;
    }
    text = JSON.stringify(call, (_key, value) =>
      typeof value === 'string' ? shortenForJudge(value, maxChars) : value,
    );
  }
  return text.length <= MAX_JUDGE_TOOL_CALL_CHARS
    ? { text, cut: false }
    : { text: `${shortenForJudge(text, MAX_JUDGE_TOOL_CALL_CHARS)} (cut short)`, cut: true };
}

const DECIMAL_STRING = /^[+-]?\d+(\.\d+)?$/;

// `credential`: every string under the name is masked. `token`: the name is credential-like only
// because it contains "token", which is also how token amounts are named.
type MaskedName = 'credential' | 'token' | undefined;

function getMaskedName(name: string, above: MaskedName): MaskedName {
  if (above === 'credential' || !isSensitiveAttributeName(name)) {
    return above;
  }
  const withoutToken = name
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/token/g, '');
  return isSensitiveAttributeName(withoutToken) ? 'credential' : 'token';
}

/**
 * Masks every string held under a credential-like name, at any depth, by the name rule a trace
 * read uses. An amount stays in view: a number is never masked, and a plain decimal sent as text
 * is kept under a name such as `token_amount`.
 */
function maskCredentialsForJudge(value: unknown, maskedName?: MaskedName): unknown {
  if (typeof value === 'string') {
    const isAmount = maskedName === 'token' && DECIMAL_STRING.test(value.trim());
    return maskedName && !isAmount ? '<redacted>' : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => maskCredentialsForJudge(item, maskedName));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [
        name,
        maskCredentialsForJudge(item, getMaskedName(name, maskedName)),
      ]),
    );
  }
  return value;
}

/**
 * Numbers the calls one per line, in the order given. The list is sent to the grading provider
 * and stored with the result, so credentials in the arguments are masked first.
 * `incompleteCount` is the number of calls that were cut short, left out of a long list, or
 * recorded as a tool name with no arguments: above zero, the list is not evidence that an action
 * did not happen.
 */
export function formatToolCallsForJudge(calls: ReadonlyArray<Record<string, unknown>>): {
  text: string;
  incompleteCount: number;
} {
  const rendered = calls.map((call, index) => {
    const { text, cut } = renderToolCallForJudge(
      maskCredentialsForJudge(call) as Record<string, unknown>,
    );
    // A tool span that recorded no arguments shows that the call ran, not what it did.
    const partial = cut || (call.tool !== undefined && call.arguments === undefined);
    return { line: `${index + 1}. ${text}`, partial };
  });
  const omittedCount = Math.max(0, rendered.length - MAX_JUDGE_TOOL_CALLS);
  const half = MAX_JUDGE_TOOL_CALLS / 2;
  const shown =
    omittedCount > 0 ? [...rendered.slice(0, half), ...rendered.slice(-half)] : rendered;
  const lines = shown.map((call) => call.line);
  if (omittedCount > 0) {
    const label = omittedCount === 1 ? 'tool call' : 'tool calls';
    lines.splice(half, 0, `(${omittedCount} ${label} not shown)`);
  }
  return {
    text: lines.join('\n'),
    incompleteCount: omittedCount + shown.filter((call) => call.partial).length,
  };
}

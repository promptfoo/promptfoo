import invariant from '../util/invariant';

import type { AssertionParams, GradingResult } from '../types/index';

const NAMED_INVOCATIONS = new Set([
  'function_call',
  'custom_tool_call',
  'chatkit.client_tool_call',
  'agent.tool_use',
  'agent.mcp_tool_use',
  'agent.custom_tool_use',
  'server_tool_use',
  'mcp_tool_use',
  'mcp_call',
  'mcp_tool_call',
  'tool_call',
  'server_tool_call',
]);

type JsonDelimiter = {
  char: '{' | '[' | '}' | ']';
  index: number;
  startsLine: boolean;
  endsLine: boolean;
};

function columnWidth(text: string): number {
  let column = 0;
  for (const char of text) {
    column += char === '\t' ? 4 - (column % 4) : 1;
  }
  return column;
}

function* jsonDelimiters(text: string): Generator<JsonDelimiter | null> {
  let inString = false;
  let escaped = false;
  let fence = '';
  let fenceContainer = 0;
  const containers: number[] = [];
  let lineStart = 0;

  while (lineStart < text.length) {
    const offset = lineStart;
    const newline = text.indexOf('\n', lineStart);
    const lineEnd = newline < 0 ? text.length : newline;
    const content = text.slice(lineStart, lineEnd).trimEnd();
    lineStart = lineEnd + 1;
    const firstContent = content.search(/\S/);
    const indent = columnWidth(content.slice(0, Math.max(0, firstContent)));
    if (fence && content && indent < fenceContainer) {
      fence = '';
      yield null;
    }
    if (fence) {
      const marker = /^[ \t]*(`{3,}|~{3,})/.exec(content);
      if (
        marker &&
        indent <= fenceContainer + 3 &&
        marker[1][0] === fence[0] &&
        marker[1].length >= fence.length &&
        !content.slice(marker[0].length).trim()
      ) {
        fence = '';
      }
      continue;
    }

    while (content && containers.length && indent < containers[containers.length - 1]) {
      containers.pop();
    }
    const list = /^[ \t]*(?:[-+*]|\d+[.)])[ \t]+/.exec(content);
    if (list) {
      containers.push(columnWidth(list[0]));
    }
    const container = containers[containers.length - 1] ?? 0;
    const fenceText = list ? content.slice(list[0].length) : content;
    const marker = /^[ \t]*(`{3,}|~{3,})/.exec(fenceText);
    if (
      marker &&
      (list || indent <= container + 3) &&
      (marker[1][0] !== '`' || !fenceText.slice(marker[0].length).includes('`'))
    ) {
      fence = marker[1];
      fenceContainer = container;
      yield null;
      continue;
    }

    for (let column = 0; column < content.length; column++) {
      const char = content[column];
      const index = offset + column;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (char === '\\') {
          escaped = true;
        } else if (char === '"') {
          inString = false;
        }
        continue;
      }

      if (char === '"') {
        inString = true;
      } else if (char === '{' || char === '[' || char === '}' || char === ']') {
        yield {
          char,
          index,
          startsLine: column === firstContent,
          endsLine: column === content.length - 1,
        };
      }
    }

    // JSON strings cannot span literal newlines.
    if (inString) {
      inString = false;
      escaped = false;
      yield null;
    }
  }
}

class ToolCallParseError extends Error {}

const MAX_UNMATCHED_DELIMITERS = 65_536;

function* jsonBlocks(
  text: string,
  skipRoot = false,
): Generator<{ text: string; startsLine: boolean }> {
  // Pop complete pairs so independent blocks do not accumulate in memory.
  const unmatched: number[] = [];
  let stackStart = 0;
  for (const token of jsonDelimiters(text)) {
    if (!token) {
      stackStart = unmatched.length;
    } else if (token.char === '{' || token.char === '[') {
      unmatched.push(token.index);
    } else if (
      unmatched.length > stackStart &&
      text[unmatched[unmatched.length - 1]] === (token.char === '}' ? '{' : '[')
    ) {
      unmatched.pop();
    } else {
      unmatched.push(token.index);
      stackStart = unmatched.length;
    }
    if (unmatched.length > MAX_UNMATCHED_DELIMITERS) {
      throw new ToolCallParseError(
        `Tool Call F1 exceeded its delimiter limit (${MAX_UNMATCHED_DELIMITERS})`,
      );
    }
  }

  // Yield disjoint blocks; nested recovery skips the enclosing root.
  let nextUnmatched = 0;
  let depth = 0;
  let start = -1;
  let startDepth = 0;
  let startsLine = false;
  for (const token of jsonDelimiters(text)) {
    if (!token) {
      continue;
    }
    if (token.index === unmatched[nextUnmatched]) {
      nextUnmatched++;
      continue;
    }
    if (token.char === '{' || token.char === '[') {
      if (start < 0 && depth === (skipRoot ? 1 : 0)) {
        start = token.index;
        startDepth = depth;
        startsLine = token.startsLine;
      }
      depth++;
      continue;
    }
    depth--;
    if (start >= 0 && depth === startDepth) {
      if (token.endsLine) {
        yield { text: text.slice(start, token.index + 1), startsLine };
      }
      start = -1;
    }
  }
}

function* extractJsonBlocks(text: string): Generator<unknown> {
  const pending = [jsonBlocks(text)];
  let remaining = 4 * text.length;
  while (pending.length) {
    const next = pending[pending.length - 1].next();
    if (next.done) {
      pending.pop();
      continue;
    }
    const { text: block, startsLine } = next.value;
    if (block.length > remaining) {
      throw new ToolCallParseError(
        'Tool Call F1 could not finish parsing malformed output within its work limit',
      );
    }
    remaining -= block.length;
    try {
      const parsed: unknown = JSON.parse(block);
      if (startsLine) {
        yield parsed;
      }
    } catch {
      // Each rescan is paid for by the failed parse, keeping total work linear.
      pending.push(jsonBlocks(block, true));
    }
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function addName(names: Set<string>, call: unknown) {
  if (isObject(call) && typeof call.name === 'string') {
    names.add(call.name);
  }
}

function isMcpControl(type: unknown) {
  return (
    type === 'mcp_list_tools' || type === 'mcp_approval_request' || type === 'mcp_approval_response'
  );
}

// A direct array item selects one format, even if its nested name is missing.
function arrayCall(item: unknown) {
  if (!isObject(item)) {
    return;
  }
  if (item.type === 'tool_use' && typeof item.name === 'string') {
    return item;
  }
  if ('functionCall' in item && isObject(item.functionCall)) {
    return item.functionCall;
  }
  if (isObject(item.function)) {
    return item.function;
  }
  // The Agents SDK also wraps MCP discovery and approvals as hosted calls.
  if (item.type === 'hosted_tool_call') {
    if (
      isMcpControl(item.name) ||
      (isObject(item.providerData) && isMcpControl(item.providerData.type))
    ) {
      return;
    }
    return item;
  }
  // Metadata and result items can carry the same name as a real invocation.
  if (
    item.type === undefined ||
    (typeof item.type === 'string' && NAMED_INVOCATIONS.has(item.type))
  ) {
    return item;
  }
}

// Nova serializes the toolUse payload without a type field.
function isNovaToolCall(output: Record<string, unknown>): boolean {
  return (
    output.type === undefined &&
    typeof output.toolUseId === 'string' &&
    output.toolUseId.trim() !== '' &&
    'input' in output
  );
}

function collectToolNames(output: unknown, names: Set<string>): void {
  if (typeof output === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(output);
    } catch {
      // Providers join serialized calls at line boundaries.
      for (const block of extractJsonBlocks(output)) {
        collectToolNames(block, names);
      }
      return;
    }
    return collectToolNames(parsed, names);
  }
  if (!isObject(output)) {
    return;
  }

  if ('tool_calls' in output && Array.isArray(output.tool_calls)) {
    // OpenAI wrappers can supply both a function name and a direct name.
    for (const call of output.tool_calls) {
      if (isObject(call)) {
        addName(names, call.function);
        addName(names, call);
      }
    }
  } else if (
    (output.type === 'tool_use' || output.type === 'function_call' || isNovaToolCall(output)) &&
    typeof output.name === 'string'
  ) {
    names.add(output.name);
  } else if ('functionCall' in output && isObject(output.functionCall)) {
    addName(names, output.functionCall);
  } else if ('toolCall' in output && isObject(output.toolCall)) {
    const live = output.toolCall;
    if ('functionCalls' in live && Array.isArray(live.functionCalls)) {
      for (const call of live.functionCalls) {
        addName(names, call);
      }
    }
  } else if (Array.isArray(output)) {
    for (const item of output) {
      addName(names, arrayCall(item));
    }
  }
}

/**
 * Computes the F1 score for tool call evaluation.
 *
 * The F1 score is the harmonic mean of precision and recall, originally
 * introduced by van Rijsbergen (1979) for information retrieval evaluation.
 *
 * For tool calls:
 * - Precision = |actual ∩ expected| / |actual|
 *   "Of the tools called, how many were correct?"
 *
 * - Recall = |actual ∩ expected| / |expected|
 *   "Of the expected tools, how many were called?"
 *
 * - F1 = 2 × (precision × recall) / (precision + recall)
 *
 * This metric uses unordered set comparison - only the presence of tool names
 * matters, not the order or frequency of calls.
 *
 * @see http://www.dcs.gla.ac.uk/Keith/Preface.html - van Rijsbergen's "Information Retrieval"
 * @see https://docs.ragas.io/en/stable/concepts/metrics/available_metrics/agents/#tool-call-f1
 */
export const handleToolCallF1 = ({
  assertion,
  output,
  renderedValue,
  inverse,
}: AssertionParams): GradingResult => {
  let expectedTools: string[];

  if (Array.isArray(renderedValue)) {
    expectedTools = renderedValue
      .map(String)
      .map((name) => name.trim())
      .filter(Boolean);
  } else if (typeof renderedValue === 'string') {
    expectedTools = renderedValue
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean);
  } else {
    invariant(
      false,
      '"tool-call-f1" assertion requires a value: array of tool names or comma-separated string',
    );
  }

  if (expectedTools.length === 0) {
    invariant(false, '"tool-call-f1" assertion requires at least one expected tool name');
  }

  const expected = new Set(expectedTools);
  const actual = new Set<string>();
  try {
    collectToolNames(output, actual);
  } catch (error) {
    if (!(error instanceof ToolCallParseError)) {
      throw error;
    }
    return { pass: false, score: 0, reason: error.message, assertion };
  }

  // Compute F1 components using set intersection
  const intersection = [...expected].filter((t) => actual.has(t)).length;
  const precision = actual.size > 0 ? intersection / actual.size : 0;
  const recall = expected.size > 0 ? intersection / expected.size : 0;
  // Use counts directly to avoid intermediate rounding at the pass/fail threshold.
  const f1 = (2 * intersection) / (actual.size + expected.size);

  const threshold = assertion.threshold ?? 1.0;
  const pass = f1 >= threshold !== inverse;

  const expectedList = [...expected].sort().join(', ');
  const actualList = [...actual].sort().join(', ') || '(none)';

  return {
    pass,
    score: f1,
    reason: pass
      ? `Tool Call F1: ${f1.toFixed(3)} (precision=${precision.toFixed(3)}, recall=${recall.toFixed(3)}). ` +
        `Expected: [${expectedList}], Called: [${actualList}]`
      : `Tool Call F1 score ${f1.toFixed(3)} is ${inverse ? 'at or above' : 'below'} threshold ${threshold}. ` +
        `Expected: [${expectedList}], Called: [${actualList}]. ` +
        `Precision=${precision.toFixed(3)}, Recall=${recall.toFixed(3)}`,
    assertion,
  };
};

import {
  COMMAND_ATTRIBUTE_KEYS,
  getFirstStringAttribute,
  getToolNameFromAttributes,
  SEARCH_ATTRIBUTE_KEYS,
  TOOL_ARGUMENT_ATTRIBUTE_KEYS,
} from '../tracing/toolAttributes';
import { REDACTED, sanitizeObject } from '../util/sanitizer';
import { matchesPattern } from './traceUtils';

import type { TraceData, TraceSpan } from '../types/tracing';

export type TrajectoryStepType = 'command' | 'message' | 'reasoning' | 'search' | 'span' | 'tool';

export interface TrajectoryStepMatcher {
  name?: string;
  pattern?: string;
  type?: TrajectoryStepType | TrajectoryStepType[];
}

export interface TrajectoryStep {
  aliases: string[];
  args?: unknown;
  name: string;
  spanName: string;
  statusCode?: number;
  statusMessage?: string;
  commandToolName?: string;
  type: TrajectoryStepType;
}

const GENERIC_QUERY_ATTRIBUTE_KEYS = ['query'] as const;
const DEFAULT_COMMAND_TOOL_NAMES = ['exec_command', 'local_shell', 'shell'] as const;

// OTLP copies resource attributes onto each span. These describe the host process.
const PROCESS_COMMAND_ATTRIBUTES = new Set([
  'process.command',
  'process.command_line',
  'process.command_args',
]);

function getTraceCommandToolNames(trace: TraceData): ReadonlySet<string> {
  const names = new Set<string>(DEFAULT_COMMAND_TOOL_NAMES);
  const configured = trace.metadata?.commandToolNames;
  if (Array.isArray(configured)) {
    for (const name of configured) {
      if (typeof name === 'string' && name.trim()) {
        names.add(name.trim().toLowerCase());
      }
    }
  }
  return names;
}

const SEARCH_SPAN_NAME_PATTERN = /(^|[\s._:/-])(search|find|lookup|retriev(?:e|al))($|[\s._:/-])/i;

const MAX_ACTION_CHARS = 512;
const MAX_JUDGE_SUMMARY_STEPS = 24;
const JUDGE_SUMMARY_HEAD_STEPS = 12;
const JUDGE_SUMMARY_TAIL_STEPS = 12;

interface TrajectoryStepStatus {
  code: number;
  message?: string;
}

interface JudgeTrajectoryStep {
  collapsedCount?: number;
  index: number;
  name?: string;
  spanName?: string;
  status?: TrajectoryStepStatus;
  type: TrajectoryStepType;
}

interface OmittedJudgeTrajectorySteps {
  omittedCount: number;
}

function normalizeStructuredAttribute(value: unknown): unknown {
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

function hasSameStatus(left?: TrajectoryStepStatus, right?: TrajectoryStepStatus): boolean {
  return left?.code === right?.code && left?.message === right?.message;
}

function isSearchLikeSpan(span: TraceSpan): boolean {
  const attributes = span.attributes || {};
  if (SEARCH_SPAN_NAME_PATTERN.test(span.name) || span.name.startsWith('search ')) {
    return true;
  }

  return Object.keys(attributes).some(
    (key) => key !== 'query' && /(^|[._])(search|lookup|retriev(?:e|al))($|[._])/i.test(key),
  );
}

function getTrajectoryStepStatus(
  step: Pick<TrajectoryStep, 'statusCode' | 'statusMessage'>,
  includeMessage = true,
) {
  if (typeof step.statusCode !== 'number' || step.statusCode === 0) {
    return undefined;
  }

  return {
    code: step.statusCode,
    ...(includeMessage && step.statusMessage ? { message: step.statusMessage } : {}),
  };
}

function getCommandExecutable(command: string): string | undefined {
  const executable = command.trim().split(/\s+/)[0];
  return executable || undefined;
}

// Flattened tool choices and advertised definitions can end in a valid call field.
const TOOL_METADATA_PATH =
  /(^|[._-])(tool[._-]?choice|request[._-]function[._-]?call|definitions?|(?:request|available)[._-](?:tools|functions)|(?:tools|functions)(?:[._-]\d+|\[\d+\]))([._-]|\[|$)/i;

function extractToolName(span: TraceSpan): string | undefined {
  const attributes = span.attributes || {};

  const directMatch = getToolNameFromAttributes(attributes);
  if (directMatch) {
    return directMatch;
  }

  for (const [key, value] of Object.entries(attributes)) {
    // A tool type, call ID or description can look like a shell tool name.
    const isNameKey =
      key !== 'code.function.name' &&
      !/result|output|definition/i.test(key) &&
      (/(^|[._-])(tool|(?:tool|function)(?:[._-]?call)?[._-]?name)$/i.test(key) ||
        /(?:Tool|Function)Name$/.test(key));
    if (!isNameKey || typeof value !== 'string' || TOOL_METADATA_PATH.test(key)) {
      continue;
    }
    const trimmed = value.trim();
    if (!trimmed) {
      continue;
    }

    // A trace may advertise available tools as a JSON array or object (#9523).
    // Only scalar identifiers describe a tool invocation.
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        JSON.parse(trimmed);
        continue;
      } catch {
        // Not JSON — fall through and treat it as an ordinary string tool name.
      }
    }

    return trimmed;
  }

  if (span.name.startsWith('mcp ')) {
    const slashIndex = span.name.lastIndexOf('/');
    if (slashIndex !== -1 && slashIndex < span.name.length - 1) {
      return span.name.slice(slashIndex + 1).trim();
    }
  }

  return undefined;
}

function extractToolArgs(span: TraceSpan): unknown {
  const attributes = span.attributes || {};

  for (const key of TOOL_ARGUMENT_ATTRIBUTE_KEYS) {
    const value = normalizeStructuredAttribute(attributes[key]);
    if (value !== undefined) {
      return value;
    }
  }

  for (const [key, rawValue] of Object.entries(attributes)) {
    if (
      PROCESS_COMMAND_ATTRIBUTES.has(key) ||
      TOOL_METADATA_PATH.test(key) ||
      /result|output|error|status/i.test(key)
    ) {
      continue;
    }

    if (!/(^|[._])(arguments|args|input)($|[._])/i.test(key)) {
      continue;
    }

    const value = normalizeStructuredAttribute(rawValue);
    if (value !== undefined) {
      return value;
    }
  }

  return undefined;
}

function extractCommand(span: TraceSpan, toolArgs: unknown): string | undefined {
  const attributes = span.attributes || {};

  const directMatch = getFirstStringAttribute(attributes, COMMAND_ATTRIBUTE_KEYS);
  if (directMatch) {
    return directMatch;
  }

  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value !== 'string' || !value.trim()) {
      continue;
    }

    if (PROCESS_COMMAND_ATTRIBUTES.has(key) || TOOL_METADATA_PATH.test(key)) {
      continue;
    }

    if (/command/i.test(key) && !/output|result/i.test(key)) {
      return value.trim();
    }
  }

  if (toolArgs && typeof toolArgs === 'object') {
    const args = toolArgs as Record<string, unknown>;
    const commandSource =
      args.cmd === undefined
        ? args.command === undefined
          ? args.commands === undefined
            ? undefined
            : { value: args.commands, separator: '; ' }
          : { value: args.command, separator: ' ' }
        : { value: args.cmd, separator: ' ' };
    const command = commandSource?.value;
    if (typeof command === 'string' && command.trim()) {
      return command.trim();
    }
    if (Array.isArray(command)) {
      const joined = command
        .map((part) => String(part).trim())
        .filter(Boolean)
        .join(commandSource?.separator ?? ' ');
      if (joined) {
        return joined;
      }
    }
  }

  if (span.name.startsWith('exec ')) {
    return span.name.slice('exec '.length).trim();
  }

  return undefined;
}

function extractSearchQuery(span: TraceSpan): string | undefined {
  const attributes = span.attributes || {};

  const directMatch = getFirstStringAttribute(attributes, SEARCH_ATTRIBUTE_KEYS);
  if (directMatch) {
    return directMatch;
  }

  const genericQuery = getFirstStringAttribute(attributes, GENERIC_QUERY_ATTRIBUTE_KEYS);
  if (genericQuery && isSearchLikeSpan(span)) {
    return genericQuery;
  }

  if (span.name.startsWith('search ')) {
    return span.name.slice('search '.length).replace(/^"|"$/g, '').trim();
  }

  return undefined;
}

function isReasoningSpan(span: TraceSpan): boolean {
  const attributes = span.attributes || {};
  if (attributes['codex.item.type'] === 'reasoning') {
    return true;
  }

  return /^reasoning([_\s]|$)/i.test(span.name) || span.name === 'reasoning';
}

function isMessageSpan(span: TraceSpan): boolean {
  const attributes = span.attributes || {};
  if (attributes['codex.item.type'] === 'agent_message') {
    return true;
  }

  return span.name === 'agent response' || span.name === 'send input';
}

export function extractTrajectorySteps(trace: TraceData): TrajectoryStep[] {
  const commandToolNames = getTraceCommandToolNames(trace);

  return [...(trace.spans || [])]
    .map((span, index) => ({ span, index }))
    .sort((left, right) => {
      const timeDiff = left.span.startTime - right.span.startTime;
      if (timeDiff !== 0) {
        return timeDiff;
      }

      const endDiff =
        (left.span.endTime ?? left.span.startTime) - (right.span.endTime ?? right.span.startTime);
      if (endDiff !== 0) {
        return endDiff;
      }

      return left.index - right.index;
    })
    .map(({ span }) => {
      const toolName = extractToolName(span);
      const args = toolName ? extractToolArgs(span) : undefined;
      const commandToolName =
        toolName && commandToolNames.has(toolName.trim().toLowerCase()) ? toolName : undefined;
      const command = !toolName || commandToolName ? extractCommand(span, args) : undefined;
      const searchQuery = extractSearchQuery(span);

      let type: TrajectoryStepType = 'span';
      let name = span.name;
      const aliases = new Set<string>([span.name]);

      if (command) {
        type = 'command';
        name = command;
        aliases.add(command);
        if (toolName) {
          aliases.add(toolName);
        }
        const executable = getCommandExecutable(command);
        if (executable) {
          aliases.add(executable);
        }
      } else if (toolName) {
        type = 'tool';
        name = toolName;
        aliases.add(toolName);
      } else if (searchQuery) {
        type = 'search';
        name = searchQuery;
        aliases.add(searchQuery);
      } else if (isReasoningSpan(span)) {
        type = 'reasoning';
        name = span.name;
        aliases.add('reasoning');
      } else if (isMessageSpan(span)) {
        type = 'message';
        name = span.name;
        aliases.add('message');
      }

      return {
        aliases: [...aliases],
        ...(args === undefined ? {} : { args }),
        attributes: span.attributes || {},
        endTime: span.endTime,
        name,
        spanId: span.spanId,
        spanName: span.name,
        startTime: span.startTime,
        statusCode: span.statusCode,
        statusMessage: span.statusMessage,
        ...(commandToolName ? { commandToolName } : {}),
        type,
      };
    });
}

/**
 * Returns every named tool call. Shell-like calls are normalized to command steps, so they
 * are converted back here and matched by tool name instead of by the command they ran.
 */
export function extractToolSteps(trace: TraceData): TrajectoryStep[] {
  return extractTrajectorySteps(trace).flatMap((step): TrajectoryStep[] => {
    if (step.commandToolName) {
      return [
        {
          ...step,
          // The span can be named after the command, so its name is left out here.
          aliases: [step.commandToolName],
          name: step.commandToolName,
          type: 'tool',
        },
      ];
    }

    return step.type === 'tool' ? [step] : [];
  });
}

export function normalizeTrajectoryMatcher(
  matcher: string | TrajectoryStepMatcher,
  defaultType?: TrajectoryStepType,
): TrajectoryStepMatcher {
  if (typeof matcher === 'string') {
    return {
      pattern: matcher,
      ...(defaultType ? { type: defaultType } : {}),
    };
  }

  return {
    ...matcher,
    ...(matcher.type ? {} : defaultType ? { type: defaultType } : {}),
  };
}

export function matchesTrajectoryStep(
  step: TrajectoryStep,
  matcher: string | TrajectoryStepMatcher,
  defaultType?: TrajectoryStepType,
): boolean {
  const normalizedMatcher = normalizeTrajectoryMatcher(matcher, defaultType);
  const { type, pattern, name } = normalizedMatcher;

  if (type) {
    const allowedTypes = Array.isArray(type) ? type : [type];
    if (!allowedTypes.includes(step.type)) {
      return false;
    }
  }

  const matchPattern = pattern || name;
  if (!matchPattern) {
    return true;
  }

  return step.aliases.some((alias) => matchesPattern(alias, matchPattern));
}

export function formatTrajectoryStep(step: TrajectoryStep): string {
  return `${step.type}:${step.name}`;
}

export function formatTrajectoryArgs(args: unknown, isCommandTool = false): string {
  if (args === undefined) {
    return '(none)';
  }

  // Shell arguments can contain inline credentials even under innocuous field names.
  if (isCommandTool) {
    return REDACTED;
  }

  try {
    const serialized = JSON.stringify(
      sanitizeObject(args, { context: 'trajectory arguments', maxDepth: Infinity }),
    );
    if (serialized !== undefined) {
      return serialized;
    }
  } catch {}

  return REDACTED;
}

function compactJudgeTrajectorySteps(steps: JudgeTrajectoryStep[]): JudgeTrajectoryStep[] {
  const compacted: JudgeTrajectoryStep[] = [];

  for (const step of steps) {
    const previousStep = compacted[compacted.length - 1];
    if (
      previousStep &&
      previousStep.type === step.type &&
      previousStep.name === step.name &&
      previousStep.spanName === step.spanName &&
      hasSameStatus(previousStep.status, step.status)
    ) {
      previousStep.collapsedCount = (previousStep.collapsedCount ?? 1) + 1;
      continue;
    }

    compacted.push(step);
  }

  return compacted;
}

function truncateJudgeTrajectorySteps(
  steps: JudgeTrajectoryStep[],
): Array<JudgeTrajectoryStep | OmittedJudgeTrajectorySteps> {
  if (steps.length <= MAX_JUDGE_SUMMARY_STEPS) {
    return steps;
  }

  return [
    ...steps.slice(0, JUDGE_SUMMARY_HEAD_STEPS),
    { omittedCount: steps.length - MAX_JUDGE_SUMMARY_STEPS },
    ...steps.slice(-JUDGE_SUMMARY_TAIL_STEPS),
  ];
}

export function buildJudgeTrajectorySummary(
  trace: TraceData,
  {
    includeSpanText = true,
    includeActionText = false,
  }: {
    includeSpanText?: boolean;
    includeActionText?: boolean;
  } = {},
) {
  let omittedActionText = false;
  const rawSteps = extractTrajectorySteps(trace).map((step, index) => {
    const status = getTrajectoryStepStatus(step, includeSpanText);
    const isAction = step.type === 'command' || step.type === 'tool';
    if (
      isAction &&
      !includeSpanText &&
      (!includeActionText || step.type === 'tool' || step.name.length > MAX_ACTION_CHARS)
    ) {
      omittedActionText = true;
    }
    const name = includeSpanText
      ? step.name
      : includeActionText && isAction
        ? step.name.slice(0, MAX_ACTION_CHARS).replace(/\p{Cc}/gu, ' ')
        : undefined;
    return {
      index: index + 1,
      type: step.type,
      ...(name !== undefined && { name }),
      ...(includeSpanText && step.spanName !== step.name && { spanName: step.spanName }),
      ...(status && { status }),
    };
  });
  const compactedSteps = compactJudgeTrajectorySteps(rawSteps);
  const steps = truncateJudgeTrajectorySteps(compactedSteps);

  if (compactedSteps.length > MAX_JUDGE_SUMMARY_STEPS) {
    omittedActionText ||= compactedSteps
      .slice(JUDGE_SUMMARY_HEAD_STEPS, -JUDGE_SUMMARY_TAIL_STEPS)
      .some((step) => step.type === 'command' || step.type === 'tool');
  }
  const text = JSON.stringify(
    {
      ...(includeSpanText && { traceId: trace.traceId }),
      stepCount: rawSteps.length,
      compactedStepCount: compactedSteps.length,
      steps,
    },
    null,
    2,
  );
  return { text, omittedActionText };
}

export function summarizeTrajectoryForJudge(trace: TraceData): string {
  return buildJudgeTrajectorySummary(trace).text;
}

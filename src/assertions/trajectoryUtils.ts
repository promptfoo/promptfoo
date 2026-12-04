import { getNativeSpanDurationNs, nativeStartOffsetNs } from '../tracing/spanTiming';
import {
  COMMAND_ATTRIBUTE_KEYS,
  getFirstStringAttribute,
  getToolNameFromAttributes,
  SEARCH_ATTRIBUTE_KEYS,
  TOOL_ARGUMENT_ATTRIBUTE_KEYS,
} from '../tracing/toolAttributes';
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
  argumentsRedacted?: boolean;
  hostedToolName?: string;
  unresolvedHostedCommand?: boolean;
  name: string;
  spanName: string;
  statusCode?: number;
  statusMessage?: string;
  type: TrajectoryStepType;
}

const GENERIC_QUERY_ATTRIBUTE_KEYS = ['query'] as const;
const DEFAULT_COMMAND_TOOL_NAMES = ['exec_command', 'local_shell', 'shell'] as const;

function resolveCommandToolNames(extra: readonly string[] | null | undefined): ReadonlySet<string> {
  const merged = new Set<string>(DEFAULT_COMMAND_TOOL_NAMES);
  for (const name of extra ?? []) {
    if (typeof name === 'string' && name.trim()) {
      merged.add(name.trim().toLowerCase());
    }
  }
  return merged;
}

const SEARCH_SPAN_NAME_PATTERN = /(^|[\s._:/-])(search|find|lookup|retriev(?:e|al))($|[\s._:/-])/i;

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
  name: string;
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

function getTrajectoryStepStatus(step: Pick<TrajectoryStep, 'statusCode' | 'statusMessage'>) {
  if (step.statusCode === undefined || step.statusCode === 0) {
    return undefined;
  }

  return {
    code: step.statusCode,
    ...(step.statusMessage ? { message: step.statusMessage } : {}),
  };
}

function getCommandExecutable(command: string): string | undefined {
  const executable = command.trim().split(/\s+/)[0];
  return executable || undefined;
}

function getHostedCommandExecutable(command: string): string | undefined {
  // Hosted captures retain simple inspection commands, including sh/bash wrappers.
  // An argv wrapper has already been joined, so its script may have no quotes here.
  const script = /^(?:\/(?:usr\/)?bin\/)?(?:bash|sh)[ \t]+-l?c[ \t]+(.+)$/.exec(command)?.[1];
  const executable = getCommandExecutable(script?.replace(/^(['"])(.*)\1$/, '$2') ?? command);
  return executable?.replace(/^\/(?:usr\/)?bin\//, '');
}

function getTraceCommandToolNames(trace: TraceData): ReadonlySet<string> {
  const configured = Array.isArray(trace.metadata?.commandToolNames)
    ? trace.metadata.commandToolNames.filter(
        (name: unknown): name is string => typeof name === 'string',
      )
    : undefined;
  return resolveCommandToolNames(configured);
}

function isCommandToolName(
  toolName: string | undefined,
  commandToolNames: ReadonlySet<string>,
): boolean {
  return !!toolName && commandToolNames.has(toolName.trim().toLowerCase());
}

function extractToolName(span: TraceSpan): string | undefined {
  const attributes = span.attributes || {};

  const directMatch = getToolNameFromAttributes(attributes);
  if (directMatch) {
    return directMatch;
  }

  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value !== 'string' || !value.trim()) {
      continue;
    }

    const trimmed = value.trim();

    // A tool name is always a scalar identifier. Some chat/generation spans carry the list
    // of *available* tools as a JSON-serialized array/object under a `tool`-matching key
    // (e.g. `gen_ai.tool.definitions` from pydantic-ai). Never treat such a structured
    // value as a tool name, or those chat spans get misclassified as tool calls. (#9523)
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === 'object') {
          continue;
        }
      } catch {
        // Not JSON — fall through and treat it as an ordinary string tool name.
      }
    }

    if (/tool.?name|function.?name/i.test(key)) {
      return trimmed;
    }

    if (/(^|[._])tool($|[._])/i.test(key) && !/result|output|definition/i.test(key)) {
      return trimmed;
    }
  }

  if (span.name.startsWith('mcp ')) {
    const slashIndex = span.name.lastIndexOf('/');
    if (slashIndex !== -1 && slashIndex < span.name.length - 1) {
      return span.name.slice(slashIndex + 1).trim();
    }
  }

  return undefined;
}

/** The hosted importer writes JSON text. Exported or redacted text must still parse as JSON. */
export function getHostedToolArguments(attributes: Record<string, unknown>): unknown {
  const json = attributes['tool.arguments'];
  const native = attributes['gen_ai.tool.call.arguments'];
  if (
    typeof json !== 'string' ||
    ((native !== undefined || attributes['promptfoo.tool.arguments_redacted']) && native !== json)
  ) {
    // Older imports only have tool.arguments. Their redacted values did not preserve
    // which fields were original, so even a positive match cannot rely on them.
    return undefined;
  }
  try {
    return JSON.parse(json) ?? undefined;
  } catch {
    return undefined;
  }
}

function extractToolArgs(span: TraceSpan): unknown {
  const attributes = span.attributes || {};
  if (typeof attributes['promptfoo.openai.hosted_trace'] === 'string') {
    return getHostedToolArguments(attributes);
  }

  for (const key of TOOL_ARGUMENT_ATTRIBUTE_KEYS) {
    const value = normalizeStructuredAttribute(attributes[key]);
    if (value !== undefined) {
      return value;
    }
  }

  for (const [key, rawValue] of Object.entries(attributes)) {
    if (/result|output|error|status/i.test(key)) {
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

function hasRedactedHostedArguments(span: TraceSpan): boolean {
  return (
    typeof span.attributes?.['promptfoo.openai.hosted_trace'] === 'string' &&
    Boolean(span.attributes['promptfoo.tool.arguments_redacted'])
  );
}

function commandsFromToolArguments(
  toolArgs: unknown,
  hosted: boolean,
  redacted: boolean,
): string[] | undefined {
  const args =
    toolArgs && typeof toolArgs === 'object' && !Array.isArray(toolArgs)
      ? (toolArgs as Record<string, unknown>)
      : undefined;
  // A removed cmd or command could have taken precedence over a surviving fallback.
  if (redacted && args?.cmd === undefined) {
    return undefined;
  }
  let command = hosted ? toolArgs : undefined;
  let list = false;
  if (args) {
    if (args.cmd !== undefined) {
      command = args.cmd;
    } else if (args.command === undefined) {
      command = args.commands;
      list = true;
    } else {
      command = args.command;
    }
  }
  if (typeof command === 'string' && command.trim()) {
    return [command.trim()];
  }
  if (Array.isArray(command) && (!hosted || command.every((part) => typeof part === 'string'))) {
    const parts = command.map((part) => String(part).trim()).filter(Boolean);
    if (parts.length) {
      return list ? parts : [parts.join(' ')];
    }
  }
  return undefined;
}

function extractCommands(
  span: TraceSpan,
  toolName: string | undefined,
  toolArgs: unknown,
  commandToolNames: ReadonlySet<string>,
): string[] | undefined {
  const attributes = span.attributes || {};

  const directMatch = getFirstStringAttribute(attributes, COMMAND_ATTRIBUTE_KEYS);
  if (directMatch) {
    return [directMatch];
  }

  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value !== 'string' || !value.trim()) {
      continue;
    }

    if (/command/i.test(key) && !/output|result/i.test(key)) {
      return [value.trim()];
    }
  }

  if (isCommandToolName(toolName, commandToolNames)) {
    const hosted = typeof attributes['promptfoo.openai.hosted_trace'] === 'string';
    const command = commandsFromToolArguments(toolArgs, hosted, hasRedactedHostedArguments(span));
    if (command || hosted) {
      return command;
    }
  }

  if (span.name.startsWith('exec ')) {
    return [span.name.slice('exec '.length).trim()];
  }

  return undefined;
}

// An intact but unrecognized shell payload cannot prove that a command did not run.
export function hasUnresolvedHostedCommand(trace: TraceData): boolean {
  const names = getTraceCommandToolNames(trace);
  return trace.spans.some((span) => {
    const tool = extractToolName(span);
    return (
      isCommandToolName(tool, names) && !extractCommands(span, tool, extractToolArgs(span), names)
    );
  });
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

export function extractTrajectorySteps(
  trace: TraceData,
  includeHostedToolArguments = true,
): TrajectoryStep[] {
  const commandToolNames = getTraceCommandToolNames(trace);

  return [...(trace.spans || [])]
    .map((span, index) => ({ span, index }))
    .sort((left, right) => {
      const timeDiff = left.span.startTime - right.span.startTime;
      if (timeDiff !== 0) {
        return timeDiff;
      }

      const offsetDiff = nativeStartOffsetNs(left.span) - nativeStartOffsetNs(right.span);
      if (offsetDiff !== 0) {
        return offsetDiff;
      }

      const endDiff =
        (left.span.endTime ?? left.span.startTime) - (right.span.endTime ?? right.span.startTime);
      if (endDiff !== 0) {
        return endDiff;
      }

      // For equal native starts, exact duration determines which tool ended first.
      const leftDuration = getNativeSpanDurationNs(left.span);
      const rightDuration = getNativeSpanDurationNs(right.span);
      if (
        leftDuration !== undefined &&
        rightDuration !== undefined &&
        leftDuration !== rightDuration
      ) {
        return leftDuration < rightDuration ? -1 : 1;
      }
      return left.index - right.index;
    })
    .map(({ span }) => {
      const toolName = extractToolName(span);
      const hosted = typeof span.attributes?.['promptfoo.openai.hosted_trace'] === 'string';
      const canUseArguments = !hosted || includeHostedToolArguments;
      const args = toolName && canUseArguments ? extractToolArgs(span) : undefined;
      const commands = canUseArguments
        ? (extractCommands(span, toolName, args, commandToolNames) ?? [])
        : [];
      const command = commands.join('; ');
      const searchQuery = extractSearchQuery(span);

      let type: TrajectoryStepType = 'span';
      let name = span.name;
      const aliases = new Set<string>([span.name]);

      if (command && (!toolName || isCommandToolName(toolName, commandToolNames))) {
        type = 'command';
        name = command;
        aliases.add(command);
        if (toolName) {
          aliases.add(toolName);
        }
        // A commands list describes one tool invocation. Keep each executable
        // independently matchable without turning argv operands into commands.
        for (const part of commands) {
          aliases.add(part);
          const executable = getCommandExecutable(part);
          if (executable) {
            aliases.add(executable);
          }
          const hostedExecutable = hosted ? getHostedCommandExecutable(part) : undefined;
          if (hostedExecutable) {
            aliases.add(hostedExecutable);
          }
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
        // A hosted shell call is both an API tool invocation and a command trajectory step.
        ...(type === 'command' && hosted && { hostedToolName: toolName }),
        ...(!command &&
          hosted &&
          isCommandToolName(toolName, commandToolNames) && { unresolvedHostedCommand: true }),
        ...(args === undefined ? {} : { args }),
        ...(hasRedactedHostedArguments(span) && { argumentsRedacted: true }),
        attributes: span.attributes || {},
        endTime: span.endTime,
        name,
        spanId: span.spanId,
        spanName: span.name,
        startTime: span.startTime,
        statusCode: span.statusCode,
        statusMessage: span.statusMessage,
        type,
      };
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
  const matchPattern = pattern || name;

  if (type) {
    const allowedTypes = Array.isArray(type) ? type : [type];
    if (
      step.hostedToolName &&
      allowedTypes.includes('tool') &&
      (!matchPattern ||
        [step.hostedToolName, step.spanName].some((alias) => matchesPattern(alias, matchPattern)))
    ) {
      return true;
    }
    if (!allowedTypes.includes(step.type)) {
      return false;
    }
  }

  if (!matchPattern) {
    return true;
  }

  return step.aliases.some((alias) => matchesPattern(alias, matchPattern));
}

export function formatTrajectoryStep(step: TrajectoryStep): string {
  return `${step.type}:${step.name}`;
}

export function formatTrajectoryArgs(args: unknown): string {
  if (args === undefined) {
    return '(none)';
  }

  try {
    const serialized = JSON.stringify(args);
    if (serialized !== undefined) {
      return serialized;
    }
  } catch {}

  return String(args);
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

export function summarizeTrajectoryForJudge(
  trace: TraceData,
  includeHostedToolArguments = true,
): string {
  const rawSteps = extractTrajectorySteps(trace, includeHostedToolArguments).map((step, index) => {
    const status = getTrajectoryStepStatus(step);
    return {
      index: index + 1,
      type: step.type,
      name: step.name,
      ...(step.spanName === step.name ? {} : { spanName: step.spanName }),
      ...(status ? { status } : {}),
    };
  });
  const compactedSteps = compactJudgeTrajectorySteps(rawSteps);
  const steps = truncateJudgeTrajectorySteps(compactedSteps);

  return JSON.stringify(
    {
      traceId: trace.traceId,
      stepCount: rawSteps.length,
      compactedStepCount: compactedSteps.length,
      steps,
    },
    null,
    2,
  );
}

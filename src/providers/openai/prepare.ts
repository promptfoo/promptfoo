import { z } from 'zod';
import {
  maybeLoadFromExternalFile,
  maybeLoadToolsFromExternalFile,
  renderStructuredConfig,
} from '../../util/file';
import { renderVarsInObject } from '../../util/render';
import { parseResponsesPrompt } from '../responses/input';
import { waitForPromiseWithAbort } from '../shared';
import { OpenAiChatOnlyRequestError } from './routing';

import type { CallApiContextParams, VarValue } from '../../types/index';

// Loaded API fragments stay open for compatible endpoints. Validate the structure
// consumed locally without stripping vendor fields or imposing the SDK's model list.
const FunctionDefinition = z.looseObject({
  name: z.string().refine((name) => name.trim().length > 0, 'Expected a nonempty function name'),
  description: z.string().optional(),
  parameters: z.record(z.string(), z.unknown()).optional(),
  strict: z.boolean().nullable().optional(),
});
const ResponseFormat = z.looseObject({
  type: z.string(),
  name: z.string().optional(),
  schema: z.record(z.string(), z.unknown()).optional(),
  json_schema: z
    .looseObject({
      name: z.string().optional(),
      schema: z.record(z.string(), z.unknown()).optional(),
      strict: z.boolean().nullable().optional(),
    })
    .optional(),
});
const Tools = z.array(z.looseObject({ type: z.string() }));

export type PreparedOpenAiResponseFormat = z.output<typeof ResponseFormat>;

/** Chat applies these provider settings after passthrough, including explicit store: false. */
export function getChatRequestAttributes(config: {
  user?: string;
  metadata?: Record<string, string>;
  store?: boolean;
}) {
  return {
    ...(config.user && { user: config.user }),
    ...(config.metadata && { metadata: config.metadata }),
    ...(config.store !== undefined && { store: config.store }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isFileReference(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('file://');
}

/** Translate tool history carried in a Chat message into individual Responses input items. */
function expandChatToolHistory(message: unknown, customCalls: Set<string>): unknown[] {
  if (!isRecord(message) || (message.type !== undefined && message.type !== 'message')) {
    return [message];
  }
  if (message.role === 'tool' && typeof message.tool_call_id === 'string') {
    const type = customCalls.has(message.tool_call_id)
      ? 'custom_tool_call_output'
      : 'function_call_output';
    return [{ type, call_id: message.tool_call_id, output: message.content }];
  }
  if (
    message.role === 'function' ||
    ['function_call', 'name', 'audio', 'refusal'].some((key) => key in message)
  ) {
    throw new OpenAiChatOnlyRequestError();
  }
  if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) {
    return [message];
  }
  const { tool_calls, ...rest } = message;
  const items: unknown[] = message.content ? [rest] : [];
  for (const call of tool_calls) {
    if (!isRecord(call) || typeof call.id !== 'string') {
      throw new Error('Expected a tool call with an id.');
    }
    if (call.type === 'custom' && isRecord(call.custom)) {
      customCalls.add(call.id);
      items.push({
        type: 'custom_tool_call',
        call_id: call.id,
        name: call.custom.name,
        input: call.custom.input,
      });
    } else if (call.type === 'function' && isRecord(call.function)) {
      items.push({
        type: 'function_call',
        call_id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
      });
    } else {
      throw new OpenAiChatOnlyRequestError();
    }
  }
  return items;
}

export function prepareOpenAiResponsesInput(prompt: string, preserveChatDefaults: boolean) {
  const input = parseResponsesPrompt(prompt, preserveChatDefaults);
  if (!preserveChatDefaults || typeof input === 'string') {
    return input;
  }
  const customCalls = new Set<string>();
  return input.flatMap((message) => expandChatToolHistory(message, customCalls));
}

function loadDefinition(
  reference: string,
  vars?: Record<string, VarValue>,
  inserted?: WeakSet<object>,
) {
  const loaded: unknown = maybeLoadFromExternalFile(reference, undefined, {
    skipPathRendering: true,
  });
  // A script reference can be returned verbatim. Only fresh definitions get a render pass.
  return typeof loaded === 'object' ? renderStructuredConfig(loaded, vars, true, inserted) : loaded;
}

/** Render authored values once. Loaded files are new authored input, not rendered output. */
function loadAndRender(
  value: unknown,
  vars?: Record<string, VarValue>,
  inserted?: WeakSet<object>,
): unknown {
  const rendered = renderStructuredConfig(value, vars, true, inserted);
  return isFileReference(rendered) ? loadDefinition(rendered, vars, inserted) : rendered;
}

export function prepareOpenAiResponseFormat(value: unknown, vars: Record<string, VarValue> = {}) {
  const inserted = new WeakSet<object>();
  const loaded = loadAndRender(value, vars, inserted);
  if (loaded == null) {
    return undefined;
  }
  if (isRecord(loaded) && loaded.type === 'json_schema') {
    const nested = isRecord(loaded.json_schema) ? loaded.json_schema : undefined;
    const schema = loaded.schema ?? nested?.schema;
    // The format's single pass already rendered the path. Only render the newly
    // loaded document here; inline schema values must never be rendered twice.
    if (isFileReference(schema) && !inserted.has(loaded) && !(nested && inserted.has(nested))) {
      const resolved = loadDefinition(schema, vars);
      return ResponseFormat.parse(
        loaded.schema === undefined
          ? { ...loaded, json_schema: { ...nested, schema: resolved } }
          : { ...loaded, schema: resolved },
      );
    }
  }
  return ResponseFormat.parse(loaded);
}

export function getResponsesTextFormat(
  format: PreparedOpenAiResponseFormat | undefined,
  fromChat = false,
) {
  if (format?.type !== 'json_schema') {
    return { type: format?.type === 'json_object' ? 'json_object' : 'text' };
  }
  const nested = format.json_schema;
  return {
    type: 'json_schema',
    name: nested?.name || format.name || 'response_schema',
    schema: format.schema || nested?.schema,
    strict: fromChat && nested ? (nested.strict ?? false) : true,
    ...(fromChat && nested?.description !== undefined && { description: nested.description }),
  };
}

// Without vars, the tool assertion is validating definitions already rendered by the loader.
export function prepareOpenAiFunctions(value: unknown, vars?: Record<string, VarValue>) {
  const loaded = loadAndRender(value, vars);
  if (loaded !== undefined && !Array.isArray(loaded)) {
    throw new Error('Expected the loaded functions to be an array');
  }
  return loaded === undefined ? undefined : z.array(FunctionDefinition).parse(loaded);
}

export async function loadOpenAiToolDefinitions(
  value: unknown,
  vars: Record<string, VarValue>,
  abortSignal?: AbortSignal,
): Promise<unknown> {
  abortSignal?.throwIfAborted();
  const inserted = new WeakSet<object>();
  const rendered = renderStructuredConfig(value, vars, true, inserted);

  async function load(entry: unknown): Promise<unknown> {
    // Callback results can contain authored file paths. A list supplied by a
    // variable is data, not another set of references to resolve.
    if (Array.isArray(entry) && !inserted.has(entry)) {
      return (await Promise.all(entry.map(load))).flat();
    }
    if (!isFileReference(entry)) {
      return entry;
    }
    const definitions: unknown = await waitForPromiseWithAbort(
      maybeLoadToolsFromExternalFile(entry, undefined, abortSignal, { skipPathRendering: true }),
      abortSignal,
    );
    return renderStructuredConfig(definitions, vars);
  }

  return load(rendered);
}

export async function prepareOpenAiTools(
  value: unknown,
  vars: Record<string, VarValue> = {},
  abortSignal?: AbortSignal,
) {
  if (value == null) {
    return undefined;
  }
  const loaded = await loadOpenAiToolDefinitions(value, vars, abortSignal);
  return loaded == null ? undefined : Tools.parse(loaded);
}

export function prepareOpenAiReasoningEffort(value: unknown, vars: Record<string, VarValue> = {}) {
  return renderVarsInObject(value, vars);
}

export function prepareOpenAiReasoning(value: unknown, vars: Record<string, VarValue> = {}) {
  const rendered: unknown = renderVarsInObject(value, vars);
  return rendered == null ? undefined : z.record(z.string(), z.unknown()).parse(rendered);
}

/** Inspect the effective wire format, including a passthrough override. */
export function isOpenAiJsonSchemaFormat(value: unknown): boolean {
  return (
    value !== null && typeof value === 'object' && 'type' in value && value.type === 'json_schema'
  );
}

/** Resolve fallback routing in the request and list the candidate model IDs. */
export function prepareRouterModels(
  body: Record<string, unknown>,
  system: string,
  config: object,
  context?: CallApiContextParams,
): unknown[] {
  if (system !== 'openrouter' && system !== 'orcarouter') {
    return [body.model];
  }
  const routing = config as { models?: unknown; route?: unknown };
  // Prompt settings win. OpenRouter favors passthrough over provider routing.
  const [first, second] = system === 'openrouter' ? [body, routing] : [routing, body];
  for (const key of ['models', 'route'] as const) {
    const value = context?.prompt?.config?.[key] ?? first[key] ?? second[key];
    if (value !== undefined) {
      body[key] = renderVarsInObject(value, context?.vars);
    }
  }
  return Array.isArray(body.models) ? [body.model, ...body.models] : [body.model];
}

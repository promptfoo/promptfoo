import { z } from 'zod';
import { maybeLoadFromExternalFile, maybeLoadToolsFromExternalFile } from '../../util/file';
import { renderVarsInObject } from '../../util/render';
import { normalizeResponsesInput } from '../responses/input';
import { parseChatPrompt, waitForPromiseWithAbort } from '../shared';
import { OpenAiChatOnlyRequestError } from './routing';

import type { VarValue } from '../../types/shared';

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

/** Translate tool history carried in a Chat message into individual Responses input items. */
function expandChatToolHistory(message: unknown, customCalls: Set<string> | undefined): unknown[] {
  if (!isRecord(message) || (message.type !== undefined && message.type !== 'message')) {
    return [message];
  }
  if (!customCalls && (message.role === 'tool' || 'tool_calls' in message)) {
    throw new OpenAiChatOnlyRequestError();
  }
  if (message.role === 'tool' && typeof message.tool_call_id === 'string') {
    const type = customCalls?.has(message.tool_call_id)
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
      customCalls?.add(call.id);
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

export function prepareOpenAiResponsesInput(
  prompt: string,
  preserveChatDefaults: boolean,
  convertToolHistory = true,
) {
  let parsed: unknown;
  if (preserveChatDefaults) {
    parsed = parseChatPrompt(prompt, prompt);
  } else {
    try {
      parsed = JSON.parse(prompt);
    } catch {
      return prompt;
    }
  }
  if (!Array.isArray(parsed)) {
    return prompt;
  }
  const input = normalizeResponsesInput(parsed);
  if (!preserveChatDefaults) {
    return input;
  }
  const customCalls = convertToolHistory ? new Set<string>() : undefined;
  return input.flatMap((message) => expandChatToolHistory(message, customCalls));
}

/** Render authored values once. Loaded files are new authored input, not rendered output. */
function loadAndRender(value: unknown, vars: Record<string, VarValue>) {
  if (isFileReference(value)) {
    const reference = renderVarsInObject(value, vars);
    const loaded: unknown = maybeLoadFromExternalFile(reference);
    return renderVarsInObject(loaded, vars);
  }
  return renderVarsInObject(value, vars);
}

export function prepareOpenAiResponseFormat(value: unknown, vars: Record<string, VarValue> = {}) {
  const loaded = loadAndRender(value, vars);
  if (loaded == null) {
    return undefined;
  }
  if (isRecord(loaded) && loaded.type === 'json_schema') {
    const nested = isRecord(loaded.json_schema) ? loaded.json_schema : undefined;
    const schema = loaded.schema ?? nested?.schema;
    // The format's single pass already rendered the path. Only render the newly
    // loaded document here; inline schema values must never be rendered twice.
    if (isFileReference(schema)) {
      const document: unknown = maybeLoadFromExternalFile(schema);
      const resolved = renderVarsInObject(document, vars);
      return ResponseFormat.parse(
        loaded.schema === undefined
          ? { ...loaded, json_schema: { ...nested, schema: resolved } }
          : { ...loaded, schema: resolved },
      );
    }
  }
  return ResponseFormat.parse(loaded);
}

export function prepareOpenAiFunctions(value: unknown, vars: Record<string, VarValue> = {}) {
  const loaded = loadAndRender(value, vars);
  if (loaded !== undefined && !Array.isArray(loaded)) {
    throw new Error('Expected the loaded functions to be an array');
  }
  return loaded === undefined ? undefined : z.array(FunctionDefinition).parse(loaded);
}

async function loadToolDefinitions(
  value: unknown,
  vars: Record<string, VarValue>,
  abortSignal?: AbortSignal,
): Promise<unknown> {
  if (isFileReference(value)) {
    const reference = renderVarsInObject(value, vars);
    // The reference was rendered above. The loader must not render its output;
    // this pass belongs only to the fresh definitions returned by the file.
    const loaded: unknown = await waitForPromiseWithAbort(
      maybeLoadToolsFromExternalFile(reference, undefined, abortSignal),
      abortSignal,
    );
    return renderVarsInObject(loaded, vars);
  }
  if (Array.isArray(value)) {
    const loaded = await Promise.all(
      value.map((entry) => loadToolDefinitions(entry, vars, abortSignal)),
    );
    return loaded.every(Array.isArray) ? loaded.flat() : loaded;
  }
  return renderVarsInObject(value, vars);
}

export async function prepareOpenAiTools(
  value: unknown,
  vars: Record<string, VarValue> = {},
  abortSignal?: AbortSignal,
) {
  if (value == null) {
    return undefined;
  }
  abortSignal?.throwIfAborted();
  const loaded = await loadToolDefinitions(value, vars, abortSignal);
  return loaded == null ? undefined : Tools.parse(loaded);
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

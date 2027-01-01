import { z } from 'zod';
import { maybeLoadFromExternalFile, maybeLoadToolsFromExternalFile } from '../../util/file';
import { providerDeclarations } from '../../util/gradingProvider';
import { renderVarsInObject } from '../../util/render';
import { parseResponsesPrompt } from '../responses/input';
import { waitForPromiseWithAbort } from '../shared';
import { OpenAiChatOnlyRequestError } from './routing';

import type { ApiProvider, CallApiContextParams, VarValue } from '../../types/index';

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
const ResponsesStrict = z
  .union([z.boolean(), z.enum(['true', 'false']).transform((value) => value === 'true')], {
    error: 'Responses JSON schema strict must be a boolean',
  })
  .nullish();
const ResponsesFormat = ResponseFormat.extend({
  json_schema: ResponseFormat.shape.json_schema
    .unwrap()
    .extend({ strict: ResponsesStrict })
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

function loadDefinition(reference: string, vars: Record<string, VarValue>) {
  const loaded: unknown = maybeLoadFromExternalFile(reference, undefined, {
    skipPathRendering: true,
  });
  // A script reference can be returned verbatim. Only fresh definitions get a render pass.
  return typeof loaded === 'object' ? renderVarsInObject(loaded, vars) : loaded;
}

/** Render authored values once. Loaded files are new authored input, not rendered output. */
function loadAndRender(value: unknown, vars: Record<string, VarValue>) {
  const rendered = renderVarsInObject(value, vars);
  return isFileReference(rendered) ? loadDefinition(rendered, vars) : rendered;
}

export function prepareOpenAiResponseFormat(
  value: unknown,
  vars: Record<string, VarValue> = {},
  api: 'chat' | 'responses' = 'chat',
) {
  const loaded = loadAndRender(value, vars);
  if (loaded == null) {
    return undefined;
  }
  if (isRecord(loaded) && loaded.type === 'json_schema') {
    const parser = api === 'responses' ? ResponsesFormat : ResponseFormat;
    const nested = isRecord(loaded.json_schema) ? loaded.json_schema : undefined;
    const schema = loaded.schema ?? nested?.schema;
    if (isFileReference(schema)) {
      const resolved = loadDefinition(schema, vars);
      return parser.parse(
        loaded.schema === undefined
          ? { ...loaded, json_schema: { ...nested, schema: resolved } }
          : { ...loaded, schema: resolved },
      );
    }
    return parser.parse(loaded);
  }
  return ResponseFormat.parse(loaded);
}

export function getResponsesTextFormat(
  format: PreparedOpenAiResponseFormat | undefined,
  fromChat = false,
  input?: { provider: ApiProvider; source: unknown; vars?: Record<string, VarValue> },
) {
  if (format?.type !== 'json_schema') {
    return { type: format?.type === 'json_object' ? 'json_object' : 'text' };
  }
  const nested = format.json_schema;
  let strict = nested?.strict ?? format.strict;
  // Azure and xAI leave file flags and direct calls without vars unrendered.
  // A loaded provider may already contain substituted text. Never evaluate it again.
  if (
    input &&
    typeof strict === 'string' &&
    (typeof input.source === 'string' || (!input.vars && !providerDeclarations.has(input.provider)))
  ) {
    strict = renderVarsInObject(strict, input.vars ?? {});
  }
  return {
    type: 'json_schema',
    name: nested?.name || format.name || 'response_schema',
    schema: format.schema || nested?.schema,
    strict: ResponsesStrict.parse(strict) ?? !(fromChat && nested),
    ...(fromChat && nested?.description !== undefined && { description: nested.description }),
  };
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
  if (Array.isArray(value)) {
    const loaded = await Promise.all(
      value.map((entry) => loadToolDefinitions(entry, vars, abortSignal)),
    );
    return loaded.every(Array.isArray) ? loaded.flat() : loaded;
  }
  if (!isFileReference(value)) {
    return value;
  }
  // Treat the rendered path as data. Only the fresh file definitions get a render pass.
  const loaded: unknown = await waitForPromiseWithAbort(
    maybeLoadToolsFromExternalFile(value, undefined, abortSignal, { skipPathRendering: true }),
    abortSignal,
  );
  return renderVarsInObject(loaded, vars);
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
  const rendered = renderVarsInObject(value, vars);
  const loaded = await loadToolDefinitions(rendered, vars, abortSignal);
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

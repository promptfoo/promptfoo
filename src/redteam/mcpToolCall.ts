import Ajv, { type ValidateFunction } from 'ajv';
import Ajv2019 from 'ajv/dist/2019.js';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

export type McpToolDefinition = {
  name: string;
  inputSchema?: Record<string, unknown>;
};

export type McpToolCall = {
  tool: string;
  args: Record<string, unknown>;
};

const TOOL_NAME_FIELDS = ['tool', 'toolName', 'function', 'functionName', 'name'] as const;
const TOOL_ARGS_FIELDS = ['args', 'arguments', 'params', 'parameters'] as const;
const DEFAULT_INPUT_SCHEMA: Record<string, unknown> = { type: 'object' };

const DRAFT_2020_12_SCHEMA = 'https://json-schema.org/draft/2020-12/schema';
const DRAFT_2019_09_SCHEMA = 'https://json-schema.org/draft/2019-09/schema';
const DRAFT_07_SCHEMA = 'http://json-schema.org/draft-07/schema';

type AjvConstructor = typeof Ajv | typeof Ajv2019 | typeof Ajv2020;

const SCHEMA_DIALECTS: ReadonlyMap<string, { Ctor: AjvConstructor; canonical: string }> = new Map([
  [DRAFT_2020_12_SCHEMA, { Ctor: Ajv2020, canonical: DRAFT_2020_12_SCHEMA }],
  [DRAFT_2019_09_SCHEMA, { Ctor: Ajv2019, canonical: DRAFT_2019_09_SCHEMA }],
  ['https://json-schema.org/draft-07/schema', { Ctor: Ajv, canonical: DRAFT_07_SCHEMA }],
]);

// Cache compiled validators (or null on compile error) by schema object identity.
const compiledValidators = new WeakMap<Record<string, unknown>, ValidateFunction | null>();

function createAjv(Ctor: AjvConstructor) {
  const instance = new Ctor({ allErrors: false, strictSchema: false });
  addFormats(instance);
  return instance;
}

function compileToolInputSchema(schema: Record<string, unknown>): ValidateFunction {
  const rawSchema = typeof schema.$schema === 'string' ? schema.$schema.trim() : undefined;
  const bareSchema = rawSchema ? rawSchema.replace(/#$/, '') : undefined;
  const entry = bareSchema
    ? SCHEMA_DIALECTS.get(bareSchema.replace(/^http:\/\//, 'https://'))
    : undefined;

  // Use a fresh Ajv instance per schema so duplicate top-level or nested $id values
  // cannot collide across tools, cloned definitions, or servers.
  if (entry) {
    // Ajv accepts canonical URIs with or without a trailing '#'; only copy when scheme/whitespace differs.
    const needsNormalization = bareSchema !== entry.canonical || rawSchema !== schema.$schema;
    const target = needsNormalization ? { ...schema, $schema: entry.canonical } : schema;
    return createAjv(entry.Ctor).compile(target);
  }

  if (bareSchema) {
    return createAjv(Ajv2020).compile(schema);
  }

  // Omitted or blank $schema: try Draft 2020-12 (MCP default), falling back to Draft-07
  // for legacy keywords such as tuple-form `items`.
  let target = schema;
  if (rawSchema !== undefined) {
    const { $schema: _ignored, ...withoutSchema } = schema;
    target = withoutSchema;
  }
  try {
    return createAjv(Ajv2020).compile(target);
  } catch {
    return createAjv(Ajv).compile(target);
  }
}

export function parseMcpToolCall(
  value: unknown,
  allowedToolNames: Set<string>,
): McpToolCall | undefined {
  let parsed = value;

  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return undefined;
    }
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }

  const record = parsed as Record<string, unknown>;
  const toolName = TOOL_NAME_FIELDS.map((field) => record[field]).find(
    (fieldValue): fieldValue is string =>
      typeof fieldValue === 'string' && allowedToolNames.has(fieldValue),
  );

  if (!toolName) {
    return undefined;
  }

  const rawArgs =
    TOOL_ARGS_FIELDS.map((field) => record[field]).find(
      (fieldValue) =>
        typeof fieldValue === 'object' && fieldValue !== null && !Array.isArray(fieldValue),
    ) ?? {};

  return {
    tool: toolName,
    args: rawArgs as Record<string, unknown>,
  };
}

export function validateMcpToolCall(
  toolCall: McpToolCall | undefined,
  toolByName: Map<string, McpToolDefinition>,
): boolean {
  if (!toolCall) {
    return false;
  }

  const tool = toolByName.get(toolCall.tool);
  if (!tool) {
    return false;
  }

  try {
    const schema = tool.inputSchema ?? DEFAULT_INPUT_SCHEMA;
    let validate = compiledValidators.get(schema);
    if (validate === undefined) {
      try {
        validate = compileToolInputSchema(schema);
      } catch {
        compiledValidators.set(schema, null);
        return false;
      }
      compiledValidators.set(schema, validate);
    }
    return validate !== null && validate(toolCall.args) === true;
  } catch {
    return false;
  }
}

export function normalizeMcpToolCall(
  value: unknown,
  tools: McpToolDefinition[],
): McpToolCall | undefined {
  const allowedToolNames = new Set(tools.map((tool) => tool.name));
  const toolByName = new Map(tools.map((tool) => [tool.name, tool]));
  const toolCall = parseMcpToolCall(value, allowedToolNames);

  return validateMcpToolCall(toolCall, toolByName) ? toolCall : undefined;
}

export function stringifyMcpToolCall(toolCall: McpToolCall): string {
  return JSON.stringify({
    tool: toolCall.tool,
    args: toolCall.args,
  });
}

import Ajv, { type Options, type ValidateFunction } from 'ajv';
import Ajv2019 from 'ajv/dist/2019.js';
import Ajv2020 from 'ajv/dist/2020.js';
import { SchemaEnv } from 'ajv/dist/compile/index.js';
import draft07 from 'ajv/dist/refs/json-schema-draft-07.json' with { type: 'json' };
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
const DEFAULT_INPUT_SCHEMA = { type: 'object' };
// Tool discovery reuses schema objects across calls and repair attempts. Cache failures too.
const validators = new WeakMap<Record<string, unknown>, ValidateFunction | null>();
const DIALECTS = new Map([
  ['https://json-schema.org/draft/2020-12/schema', Ajv2020],
  ['https://json-schema.org/draft/2019-09/schema', Ajv2019],
  ['https://json-schema.org/draft-07/schema', Ajv],
]);

// Keep Draft-07's fragment IDs and tuple syntax, and validate $defs recursively
// like definitions. Omit the built-in meta-schema's ID to avoid registering it twice.
const legacyMeta = {
  ...draft07,
  $id: undefined,
  properties: { ...draft07.properties, $defs: draft07.properties.definitions },
};
const schemaValidator = addFormats(new Ajv({ allowUnionTypes: true }));
const { uriResolver } = schemaValidator.opts;
const AJV_OPTIONS: Options = {
  strictSchema: false,
  ownProperties: true,
  uriResolver: {
    ...uriResolver,
    resolve(base, path) {
      const ref = uriResolver.resolve(base, path);
      // Ajv indexes its reference cache by URI on a plain object.
      if (ref in Object.prototype) {
        throw new Error('Invalid MCP schema reference');
      }
      return ref;
    },
  },
};

function compileToolSchema(schema: Record<string, unknown>): ValidateFunction | null {
  const { $schema, ...target } = schema;
  if (target.$async || ($schema !== undefined && typeof $schema !== 'string')) {
    return null;
  }
  // Ajv's unversioned URI leaves the draft unspecified, as does a blank $schema.
  const dialect = $schema?.trim().replace(/^http:\/\/json-schema\.org\/schema#?$/, '');
  const Validator = dialect
    ? DIALECTS.get(dialect.replace(/^http:\/\//, 'https://').replace(/#$/, ''))
    : Ajv2020;
  if (!Validator) {
    return null;
  }

  // Each tool owns its entire $id namespace, including nested definitions.
  const ajv = addFormats(new Validator(AJV_OPTIONS));
  let validate: ValidateFunction;
  try {
    validate = ajv.compile(target);
  } catch {
    if (dialect) {
      return null;
    }

    // Reject newer constraints wherever Ajv actually compiles a schema, including
    // through local $refs. Property names and literal data are not keywords.
    const legacy = addFormats(new Ajv(AJV_OPTIONS));
    // Make $schema a checked keyword so a $ref-only alias can't hide its dialect.
    legacy.removeKeyword('$schema').addKeyword({
      keyword: '$schema',
      metaSchema: { type: 'string', pattern: '^https?://json-schema\\.org/draft-07/schema#?$' },
    });
    legacy.addKeyword({
      keyword: [
        'prefixItems',
        'unevaluatedProperties',
        'unevaluatedItems',
        'dependentRequired',
        'dependentSchemas',
        'minContains',
        'maxContains',
        '$dynamicRef',
        '$dynamicAnchor',
        '$recursiveRef',
        '$recursiveAnchor',
      ],
      compile() {
        throw new Error('Mixed JSON Schema dialects');
      },
    });
    validate = legacy.compile(target);

    // Meta-validation doesn't follow $refs into extensions such as components.
    // Check each resolved schema alongside the root without changing the tool.
    const refs = Object.values(validate.schemaEnv.refs).map((ref) =>
      ref instanceof SchemaEnv ? ref.schema : ref,
    );
    const schemas = { allOf: [target, ...refs] };
    if (!schemaValidator.validate(legacyMeta, schemas) || ajv.validateSchema(schemas)) {
      return null;
    }
    // Draft-07 permits both tuple-form items and non-empty $id fragments.
    const error = ajv.errors?.[0];
    const tuple = error?.keyword === 'type' && error.instancePath.endsWith('/items');
    const fragmentId = error?.keyword === 'pattern' && error.instancePath.endsWith('/$id');
    if (!tuple && !fragmentId) {
      return null;
    }
  }
  // Ajv can resolve a pointer to an inherited JS member (e.g. #/$defs/constructor)
  // and treat it as an empty schema. Only objects and booleans can be schemas.
  for (const ref of Object.values(validate.schemaEnv.refs)) {
    if (
      typeof ref !== 'boolean' &&
      (ref === Object.prototype || Object.prototype.toString.call(ref) !== '[object Object]')
    ) {
      return null;
    }
  }
  return validate;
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

  const { inputSchema: schema = DEFAULT_INPUT_SCHEMA } = tool;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return false;
  }

  let validate = validators.get(schema);
  if (validate === undefined) {
    try {
      validate = compileToolSchema(schema);
    } catch {
      validate = null;
    }
    validators.set(schema, validate);
  }
  try {
    return validate?.(toolCall.args) === true;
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

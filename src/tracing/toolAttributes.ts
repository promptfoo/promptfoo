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

export function isLangfuseTool(attributes: Record<string, unknown> | undefined): boolean {
  const type = attributes?.['langfuse.observation.type'];
  return typeof type === 'string' && type.toLowerCase() === 'tool';
}

export function getToolNameFromAttributes(
  attributes: Record<string, unknown> | undefined,
  spanName?: string,
): string | undefined {
  const direct = getFirstStringAttribute(attributes, TOOL_NAME_ATTRIBUTE_KEYS);
  if (direct || !attributes || spanName === undefined || !isLangfuseTool(attributes)) {
    return direct;
  }
  return getFallbackToolName(attributes, spanName) ?? (spanName.trim() || undefined);
}

// Flattened tool choices and advertised definitions can end in a valid call field.
export const TOOL_METADATA_PATH =
  /(^|[._-])(tool[._-]?choice|request[._-]function[._-]?call|definitions?|(?:request|available)[._-](?:tools|functions)|(?:tools|functions)(?:[._-]\d+|\[\d+\]))([._-]|\[|$)/i;

export function getFallbackToolName(
  attributes: Record<string, unknown>,
  spanName: string,
): string | undefined {
  const observation = isLangfuseTool(attributes);
  for (const [key, value] of Object.entries(attributes)) {
    const isNameKey = observation
      ? key !== 'code.function.name' &&
        !/result|output|definition/i.test(key) &&
        (/(^|[._-])(tool|(?:tool|function)(?:[._-]?call)?[._-]?name)$/i.test(key) ||
          /(?:Tool|Function)Name$/.test(key))
      : /tool.?name|function.?name/i.test(key) ||
        (/(^|[._])tool($|[._])/i.test(key) && !/result|output|definition/i.test(key));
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

  if (spanName.startsWith('mcp ')) {
    const slashIndex = spanName.lastIndexOf('/');
    if (slashIndex !== -1 && slashIndex < spanName.length - 1) {
      return spanName.slice(slashIndex + 1).trim();
    }
  }

  return undefined;
}

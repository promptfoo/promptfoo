import { z } from 'zod';
import {
  EnvironmentTemplateInputSchema,
  envExpression,
  FileReferenceInputSchema,
  LinkedTargetIdInputSchema,
  ProviderOptionsInputFieldsSchema,
} from './shared.js';

const executable = z.string().regex(/\S/);
const positiveInteger = z.union([
  z.int().positive(),
  FileReferenceInputSchema,
  EnvironmentTemplateInputSchema,
]);
const scriptConfig = z
  .object({
    basePath: z.string().optional(),
    linkedTargetId: LinkedTargetIdInputSchema.optional(),
  })
  .catchall(z.json());

// Zod strips __proto__ from objects, even inside z.json(). Escape it (and the
// escape prefix) while validating, then restore it as an own data property.
// Object.fromEntries never invokes the legacy __proto__ setter.
function mapKeys(value: unknown, rename: (key: string) => string): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => mapKeys(item, rename));
  }
  if (!z.util.isPlainObject(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [rename(key), mapKeys(item, rename)]),
  );
}

// Keep z.input<S> named: inlining its JSON index signature next to optional
// fields produces invalid declarations for consumers with strictNullChecks.
type ScriptConfig<S extends z.ZodType> = z.ZodPreprocess<S, z.input<S>>;

function preserveScriptKeys<S extends z.ZodType>(schema: S): ScriptConfig<S> {
  return z
    .preprocess(
      (input: z.input<S>) =>
        mapKeys(input, (key) => (key === '__proto__' || key.startsWith('$') ? `$${key}` : key)),
      schema,
    )
    .overwrite(
      (parsed) =>
        mapKeys(parsed, (key) => (key.startsWith('$') ? key.slice(1) : key)) as z.output<S>,
    );
}

export const JavaScriptConfigInputSchema = preserveScriptKeys(scriptConfig);
export const ExecConfigInputSchema = preserveScriptKeys(scriptConfig);
export const PythonConfigInputSchema = preserveScriptKeys(
  scriptConfig.extend({
    pythonExecutable: executable.optional(),
    workers: positiveInteger.optional().describe('Number of Python workers'),
    timeout: positiveInteger.optional().describe('Request timeout in milliseconds'),
  }),
);
export const GolangConfigInputSchema = preserveScriptKeys(
  scriptConfig.extend({ goExecutable: executable.optional() }),
);
export const RubyConfigInputSchema = preserveScriptKeys(
  scriptConfig.extend({ rubyExecutable: executable.optional() }),
);

// Keep the path and extension in the inferred ID type as well as the runtime
// pattern. Spell out case variants because JSON Schema drops regex flags.
const scriptPath = z.string().regex(/(?:[A-Za-z]:[\\/])?[^:\r\n]+/);
const moduleId = z.templateLiteral([
  z.enum(['', 'file://']),
  scriptPath,
  '.',
  z.enum(['', 'c', 'C', 'm', 'M']),
  z.enum(['j', 'J', 't', 'T']),
  z.enum(['s', 'S']),
]);

const entryPoint = String.raw`(?:[^:{}\s/\\]|${envExpression.source})+`;

function namedScriptId<P extends string, E extends string>(
  prefix: P,
  extension: E,
  earlierExtensions: string,
) {
  // file:// config files are loaded before the registry, then Go, Python,
  // and Ruby in that order. Explicit language prefixes have no such ambiguity.
  const fileEntryPoint = new RegExp(
    String.raw`(?![\s\S]*\.(?:json|ya?ml|${earlierExtensions})$)${entryPoint}`,
  );
  return z.union([
    z.templateLiteral([z.enum(['file://', prefix]), scriptPath, extension]),
    z.templateLiteral([
      prefix,
      scriptPath,
      extension,
      ':',
      z.string().regex(new RegExp(entryPoint)),
    ]),
    z.templateLiteral(['file://', scriptPath, extension, ':', z.string().regex(fileEntryPoint)]),
  ]);
}

// Name the shared shape so declaration emit doesn't inline the entire environment
// schema for every language and again for each branch of the union.
type Options<I extends z.ZodType, C extends z.ZodType> = z.ZodObject<
  typeof ProviderOptionsInputFieldsSchema.shape & { id: I; config: z.ZodOptional<C> },
  z.core.$strict
>;

function options<I extends z.ZodType, C extends z.ZodType>(id: I, config: C): Options<I, C> {
  return ProviderOptionsInputFieldsSchema.extend({ id, config: config.optional() });
}

export const JavaScriptProviderOptionsInputSchema = options(moduleId, JavaScriptConfigInputSchema);
export const PythonProviderOptionsInputSchema = options(
  namedScriptId('python:', '.py', 'go'),
  PythonConfigInputSchema,
);
export const GolangProviderOptionsInputSchema = options(
  z.templateLiteral([
    z.enum(['file://', 'golang:']),
    scriptPath,
    '.go',
    z.enum(['', ':CallApi', ':call_api']),
  ]),
  GolangConfigInputSchema,
);
export const RubyProviderOptionsInputSchema = options(
  namedScriptId('ruby:', '.rb', 'go|py'),
  RubyConfigInputSchema,
);
export const ExecProviderOptionsInputSchema = options(
  z.templateLiteral(['exec:', z.string().regex(/\s*\S[\s\S]*/)]),
  ExecConfigInputSchema,
);

const families = [
  JavaScriptProviderOptionsInputSchema,
  PythonProviderOptionsInputSchema,
  GolangProviderOptionsInputSchema,
  RubyProviderOptionsInputSchema,
  ExecProviderOptionsInputSchema,
] as const;
export const CustomCodeProviderOptionsInputSchema: z.ZodUnion<typeof families> = z.union(families);

const jsonOptions = { target: 'draft-07', io: 'input' } as const;
export type JavaScriptConfigInput = z.input<typeof JavaScriptConfigInputSchema>;
export type JavaScriptProviderOptionsInput = z.input<typeof JavaScriptProviderOptionsInputSchema>;
export type PythonConfigInput = z.input<typeof PythonConfigInputSchema>;
export type PythonProviderOptionsInput = z.input<typeof PythonProviderOptionsInputSchema>;
export type GolangConfigInput = z.input<typeof GolangConfigInputSchema>;
export type GolangProviderOptionsInput = z.input<typeof GolangProviderOptionsInputSchema>;
export type RubyConfigInput = z.input<typeof RubyConfigInputSchema>;
export type RubyProviderOptionsInput = z.input<typeof RubyProviderOptionsInputSchema>;
export type ExecConfigInput = z.input<typeof ExecConfigInputSchema>;
export type ExecProviderOptionsInput = z.input<typeof ExecProviderOptionsInputSchema>;
export type CustomCodeProviderOptionsInput = z.input<typeof CustomCodeProviderOptionsInputSchema>;
export const JavaScriptConfigInputJsonSchema: z.core.ZodStandardJSONSchemaPayload<
  typeof JavaScriptConfigInputSchema
> = z.toJSONSchema(JavaScriptConfigInputSchema, jsonOptions);
export const JavaScriptProviderOptionsInputJsonSchema: z.core.ZodStandardJSONSchemaPayload<
  typeof JavaScriptProviderOptionsInputSchema
> = z.toJSONSchema(JavaScriptProviderOptionsInputSchema, jsonOptions);
export const PythonConfigInputJsonSchema: z.core.ZodStandardJSONSchemaPayload<
  typeof PythonConfigInputSchema
> = z.toJSONSchema(PythonConfigInputSchema, jsonOptions);
export const PythonProviderOptionsInputJsonSchema: z.core.ZodStandardJSONSchemaPayload<
  typeof PythonProviderOptionsInputSchema
> = z.toJSONSchema(PythonProviderOptionsInputSchema, jsonOptions);
export const GolangConfigInputJsonSchema: z.core.ZodStandardJSONSchemaPayload<
  typeof GolangConfigInputSchema
> = z.toJSONSchema(GolangConfigInputSchema, jsonOptions);
export const GolangProviderOptionsInputJsonSchema: z.core.ZodStandardJSONSchemaPayload<
  typeof GolangProviderOptionsInputSchema
> = z.toJSONSchema(GolangProviderOptionsInputSchema, jsonOptions);
export const RubyConfigInputJsonSchema: z.core.ZodStandardJSONSchemaPayload<
  typeof RubyConfigInputSchema
> = z.toJSONSchema(RubyConfigInputSchema, jsonOptions);
export const RubyProviderOptionsInputJsonSchema: z.core.ZodStandardJSONSchemaPayload<
  typeof RubyProviderOptionsInputSchema
> = z.toJSONSchema(RubyProviderOptionsInputSchema, jsonOptions);
export const ExecConfigInputJsonSchema: z.core.ZodStandardJSONSchemaPayload<
  typeof ExecConfigInputSchema
> = z.toJSONSchema(ExecConfigInputSchema, jsonOptions);
export const ExecProviderOptionsInputJsonSchema: z.core.ZodStandardJSONSchemaPayload<
  typeof ExecProviderOptionsInputSchema
> = z.toJSONSchema(ExecProviderOptionsInputSchema, jsonOptions);
export const CustomCodeProviderOptionsInputJsonSchema: z.core.ZodStandardJSONSchemaPayload<
  typeof CustomCodeProviderOptionsInputSchema
> = z.toJSONSchema(CustomCodeProviderOptionsInputSchema, jsonOptions);

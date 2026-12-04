import { z } from 'zod';
import { ProviderOptionsInputFieldsSchema } from './shared.js';

// Scripts own their options. Check the fields consumed by Promptfoo, but preserve
// arbitrary JSON (including unresolved templates and file references) for the script.
const executable = z.string().regex(/\S/);
const scriptConfig = z.object({ basePath: z.string().optional() }).catchall(z.json());

export const JavaScriptConfigInputSchema = scriptConfig;
export const ExecConfigInputSchema = scriptConfig;
export const PythonConfigInputSchema = scriptConfig.extend({
  pythonExecutable: executable.optional(),
  workers: z.int().positive().optional().describe('Number of Python workers'),
  timeout: z.int().positive().optional().describe('Request timeout in milliseconds'),
});
export const GolangConfigInputSchema = scriptConfig.extend({ goExecutable: executable.optional() });
export const RubyConfigInputSchema = scriptConfig.extend({ rubyExecutable: executable.optional() });

// Keep these routes disjoint: a URL, command, or model ID ending in .js is
// not a module path. Spell out case variants because JSON Schema drops /i.
const moduleId = z
  .string()
  .regex(/^(?:file:\/\/)?(?:[A-Za-z]:[\\/])?[^:\r\n]+\.[cmCM]?[jtJT][sS]$/);

function scriptId(prefix: string, extension: string) {
  // Unlike Python and Ruby, src/golang/wrapper.go dispatches only to CallApi.
  const entryPoint = prefix === 'golang' ? '(?:CallApi|call_api)' : String.raw`[^:\s/\\]+`;
  return z
    .string()
    .regex(
      new RegExp(
        String.raw`^(?:file://|${prefix}:)(?:[A-Za-z]:[\\/])?[^:\r\n]+\.${extension}(?::${entryPoint})?$`,
      ),
    );
}

// Name the shared shape so declaration emit doesn't inline the entire environment
// schema for every language and again for each branch of the union.
type Options<C extends z.ZodType> = z.ZodObject<
  typeof ProviderOptionsInputFieldsSchema.shape & { id: z.ZodString; config: z.ZodOptional<C> },
  z.core.$strict
>;

function options<C extends z.ZodType>(id: z.ZodString, config: C): Options<C> {
  return ProviderOptionsInputFieldsSchema.extend({ id, config: config.optional() });
}

export const JavaScriptProviderOptionsInputSchema = options(moduleId, JavaScriptConfigInputSchema);
export const PythonProviderOptionsInputSchema = options(
  scriptId('python', 'py'),
  PythonConfigInputSchema,
);
export const GolangProviderOptionsInputSchema = options(
  scriptId('golang', 'go'),
  GolangConfigInputSchema,
);
export const RubyProviderOptionsInputSchema = options(
  scriptId('ruby', 'rb'),
  RubyConfigInputSchema,
);
export const ExecProviderOptionsInputSchema = options(
  z.string().regex(/^exec:\s*\S/),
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

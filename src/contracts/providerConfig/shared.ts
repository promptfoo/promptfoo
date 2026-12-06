import { z } from 'zod';
import { ProviderEnvOverridesSchema } from '../env.js';
import { InputsInputSchema } from '../shared.js';

/** Provider-owned configuration is closed; request payloads and schemas remain open JSON. */
export const JsonObjectInputSchema = z.record(z.string(), z.json());
export const FileReferenceInputSchema = z.templateLiteral(['file://', z.string().regex(/[\s\S]+/)]);

// The loader renders variables first. Any literal prefix before the expression
// must still be able to form a file:// URL; only the runtime knows the final path.
export const ToolFileReferenceInputSchema = z.union([
  FileReferenceInputSchema,
  z.string().regex(/^(?:f|fi|fil|file|file:|file:\/)?\{\{\s*[^\s}][\s\S]*?\}\}/),
]);

// Recognize references the loader can render before dispatch. Do not try to
// evaluate Nunjucks expressions or their filters during authoring.
export const envExpression = /\{\{(?=[^{}]*\benv(?:\.\w|\[['"]))[^{}]+\}\}/;
export const EnvironmentTemplateInputSchema = z
  .string()
  .regex(new RegExp(`^${envExpression.source}$`));

// A template can supply either the whole reference or just its target ID.
export const LinkedTargetIdInputSchema = z
  .union([
    z.string().regex(/^promptfoo:\/\/provider\/[^\s{}]+$/),
    z.string().regex(new RegExp(`^(?:promptfoo://provider/)?${envExpression.source}$`)),
  ])
  .describe('Cloud target reference (promptfoo://provider/<id>); supports environment templates');

/** Serializable metadata shared by typed provider options. No execution defaults are applied. */
export const ProviderOptionsInputFieldsSchema = z.strictObject({
  label: z.string().optional(),
  prompts: z.array(z.string()).optional(),
  transform: z.string().optional(),
  delay: z.number().optional(),
  env: ProviderEnvOverridesSchema.catchall(z.string()).optional(),
  inputs: InputsInputSchema.optional(),
});

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';
import { ProviderEnvOverridesSchema } from '../../contracts/env';
import { UnifiedConfigDraftSchema } from '../../types/configDraft';
import { isSecretEnvVarName, sanitizeObject } from '../sanitizer';
import { loadYaml } from '../yamlLoad';

// Automatic reads must never infer how arbitrary provider settings store credentials.
// Uploading YAML explicitly in the editor supports the full configuration language.
const text = z
  .string()
  .refine(
    (value) =>
      sanitizeObject({ value }, { sanitizeUrls: true, throwOnError: true }).value === value,
  );
const model = text.regex(/^[\w.-]+(?::[\w.-][\w./-]*)*$/);
const endpoint = z.string().regex(/^https?:\/\/[\w.-]+(?::\d+)?(?:\/v\d+)?\/?$/);
const env = z.record(z.string().regex(/^[A-Z_]\w*_URL$/), endpoint);
const provider = model.or(
  z.strictObject({
    id: model,
    label: text.optional(),
    env: env.optional(),
    config: z
      .strictObject({
        temperature: z.number(),
        max_tokens: z.number(),
        apiBaseUrl: endpoint.or(z.string().regex(/^{{\s*env\.[A-Z_]\w*_URL\s*}}$/)),
        apiKey: z.string().regex(/^{{\s*env\.[A-Z_]\w*(?:_KEY|_TOKEN)\s*}}$/),
        apiKeyEnvar: z.string().regex(/^[A-Z_]\w*(?:_KEY|_TOKEN)$/),
      })
      .partial()
      .optional(),
  }),
);
const prompt = text.or(z.strictObject({ raw: text, label: text.optional(), id: text.optional() }));
const scalar = z.union([text, z.number(), z.boolean(), z.null()]);
const test = z
  .strictObject({
    description: text,
    prompts: z.array(text),
    vars: z.record(
      text.refine((key) => !isSecretEnvVarName(key)),
      scalar,
    ),
    assert: z.array(
      z.strictObject({
        type: z.enum(['contains', 'icontains', 'equals', 'regex', 'is-json', 'llm-rubric']),
        value: scalar.optional(),
        threshold: z.number().optional(),
      }),
    ),
  })
  .partial();
const preload = z
  .strictObject({
    description: text,
    // Job validation drops unknown suite overrides but forwards provider overrides.
    env: env.pipe(ProviderEnvOverridesSchema.strict()),
    providers: provider.or(z.array(provider)),
    targets: provider.or(z.array(provider)),
    prompts: prompt.or(z.array(prompt)),
    tests: z.array(test),
    defaultTest: test,
  })
  .partial();

export async function readDefaultEvalDraft() {
  for (const extension of ['yaml', 'yml']) {
    let content: string;
    try {
      content = await readFile(path.resolve(`promptfooconfig.${extension}`), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        continue;
      }
      throw error;
    }

    try {
      const draft = preload.safeParse(loadYaml(content));
      if (draft.success && UnifiedConfigDraftSchema.safeParse(draft.data).success) {
        return { config: draft.data };
      }
    } catch {
      // Parser diagnostics can contain source lines. Leave them on the server.
    }
    return { config: null, uploadRequired: true };
  }
  return { config: null };
}

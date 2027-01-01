import { z } from 'zod';
import { ProviderEnvOverridesSchema } from '../contracts/env';
import { InputsSchema } from '../contracts/shared';
import { StringOrFunctionSchema } from '../contracts/validators/shared';

import type * as Providers from '../types/providers';

export const ProviderOptionsSchema = z.object({
  id: z.custom<Providers.ProviderId>().optional(),
  label: z.custom<Providers.ProviderLabel>().optional(),
  config: z.any().optional(),
  prompts: z.array(z.string()).optional(),
  transform: StringOrFunctionSchema.optional(),
  delay: z.number().optional(),
  env: ProviderEnvOverridesSchema.optional(),
  inputs: InputsSchema.optional(),
});

// Provider maps use provider IDs as keys, which can be confused with option names.
export function isProviderOptionKey(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(ProviderOptionsSchema.shape, key);
}

const CallApiFunctionSchema = z.custom<Providers.CallApiFunction & { label?: string }>(
  (v) => typeof v === 'function',
);

export const ApiProviderSchema = z.object({
  id: z.custom<() => string>((v) => typeof v === 'function'),
  callApi: z.custom<Providers.CallApiFunction>((v) => typeof v === 'function'),
  callEmbeddingApi: z
    .custom<(prompt: string) => Promise<Providers.ProviderEmbeddingResponse>>(
      (v) => typeof v === 'function',
    )
    .optional(),
  supportsEmbeddingCancellation: z.boolean().optional(),
  callClassificationApi: z
    .custom<(prompt: string) => Promise<Providers.ProviderClassificationResponse>>(
      (v) => typeof v === 'function',
    )
    .optional(),
  label: z.custom<Providers.ProviderLabel>().optional(),
  prompts: z.array(z.string()).optional(),
  transform: StringOrFunctionSchema.optional(),
  delay: z.number().optional(),
  config: z.any().optional(),
  inputs: InputsSchema.optional(),
});

export const ProvidersSchema = z.union([
  z.string(),
  CallApiFunctionSchema,
  z.array(
    z.union([
      z.string(),
      CallApiFunctionSchema,
      z.record(z.string(), ProviderOptionsSchema),
      ProviderOptionsSchema,
    ]),
  ),
]);

export const ProviderSchema = z.union([z.string(), ApiProviderSchema, ProviderOptionsSchema]);

import { z } from 'zod';
import { OpenAiResponsesConfigInputSchema } from './openai.js';
import { JsonObjectInputSchema, ProviderOptionsInputFieldsSchema } from './shared.js';
import {
  getVertexResponsesModelFromId,
  VERTEX_RESPONSES_SHORTHAND_IDS,
  vertexResponsesModelError,
} from './vertexResponsesModel.js';

import type { OpenAiResponsesConfigInput } from './openai.js';

const scopes = z.union([z.string(), z.array(z.string())]);

// SDK client objects and API-key auth are not part of the portable OAuth contract.
const googleAuthOptions = z.strictObject({
  credentials: JsonObjectInputSchema.optional(),
  keyFile: z.string().optional(),
  keyFilename: z.string().optional(),
  projectId: z.string().optional(),
  scopes: scopes.optional(),
});

const replacedOpenAiFields = {
  apiKey: true,
  apiKeyEnvar: true,
  apiKeyRequired: true,
  useDefaultApiKey: true,
  apiHost: true,
  apiBaseUrl: true,
  organization: true,
} as const;

const model = z.string().regex(/^[^\s]+$/);

const googleFields = z.strictObject({
  model: model.optional().describe('Required when the provider ID is vertex:responses'),
  projectId: z.string().optional().describe('Google Cloud project; may come from the environment'),
  credentials: z.string().optional().describe('Credential JSON string or file:// reference'),
  keyFilename: z.string().optional().describe('Path to a Google service account key file'),
  scopes: scopes.optional(),
  googleAuthOptions: googleAuthOptions.optional(),
});

const config = OpenAiResponsesConfigInputSchema.omit(replacedOpenAiFields).extend(
  googleFields.shape,
);

export type VertexResponsesConfigInput = Omit<
  OpenAiResponsesConfigInput,
  keyof typeof replacedOpenAiFields
> &
  z.input<typeof googleFields> &
  ({ apiBaseUrl?: never; region?: 'global' } | { apiBaseUrl: string; region?: string });

const globalConfig = config.extend({ region: z.literal('global').optional() });
const gatewayConfig = config.extend({
  apiBaseUrl: z.string().min(1).describe('Onboarding or gateway base URL before /responses'),
  region: z.string().optional(),
});

const optionalModelConfig = z.union([globalConfig, gatewayConfig]);

export const VertexResponsesConfigInputSchema: z.ZodType<
  VertexResponsesConfigInput,
  VertexResponsesConfigInput
> = optionalModelConfig
  .superRefine((config, ctx) => {
    if (config.model !== undefined) {
      const message = vertexResponsesModelError(config.model, config);
      if (message) {
        ctx.addIssue({ code: 'custom', path: ['passthrough', 'model'], message });
      }
    }
  })
  .describe('Serializable OpenAI Responses configuration for Google Cloud OAuth');

const modelId = z.union([
  z.templateLiteral(['vertex:responses:', model]),
  z.enum(VERTEX_RESPONSES_SHORTHAND_IDS),
]);

export type VertexResponsesProviderOptionsInput = z.input<typeof ProviderOptionsInputFieldsSchema> &
  (
    | { id: 'vertex:responses'; config: VertexResponsesConfigInput & { model: string } }
    | { id: z.input<typeof modelId>; config?: VertexResponsesConfigInput }
  );

export const VertexResponsesProviderOptionsInputSchema: z.ZodType<
  VertexResponsesProviderOptionsInput,
  VertexResponsesProviderOptionsInput
> = z
  .union([
    ProviderOptionsInputFieldsSchema.extend({
      id: z.literal('vertex:responses'),
      config: z.union([globalConfig.extend({ model }), gatewayConfig.extend({ model })]),
    }),
    ProviderOptionsInputFieldsSchema.extend({
      id: modelId,
      config: optionalModelConfig.optional(),
    }),
  ])
  .superRefine(({ id, config }, ctx) => {
    // Draft-07 validates each shape but cannot compare arbitrary sibling values.
    const selected = id === 'vertex:responses' ? config.model : getVertexResponsesModelFromId(id);
    const message = vertexResponsesModelError(selected, config);
    if (message) {
      ctx.addIssue({ code: 'custom', path: ['config'], message });
    }
  });

export const VertexResponsesConfigInputJsonSchema = z.toJSONSchema(
  VertexResponsesConfigInputSchema,
  { target: 'draft-07', io: 'input' },
);
export const VertexResponsesProviderOptionsInputJsonSchema = z.toJSONSchema(
  VertexResponsesProviderOptionsInputSchema,
  { target: 'draft-07', io: 'input' },
);

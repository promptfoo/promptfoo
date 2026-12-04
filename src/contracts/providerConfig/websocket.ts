import { z } from 'zod';
import { ProviderOptionsInputFieldsSchema } from './shared.js';

// The registry dispatches on the literal ID, but the provider renders config.url
// per call. A template can supply the entire URL only in the latter position.
const urlId = z.templateLiteral([
  z.enum(['ws', 'wss']),
  '://',
  z.string().regex(/[^\s/?#][\s\S]*/),
]);
const url = z
  .union([urlId, z.string().regex(/^\{(?:\{[\s\S]+\}\}|%[\s\S]+%\})/)])
  .describe('WebSocket URL or template, overriding the provider ID when supplied');

export const WebSocketProviderConfigInputSchema = z.strictObject({
  type: z.literal('websocket').optional().describe('WebSocket editor discriminator'),
  url: url.optional(),
  messageTemplate: z
    .string()
    .min(1)
    .describe('Outgoing message template rendered with prompt and test variables'),
  headers: z.record(z.string(), z.string()).optional().describe('HTTP upgrade request headers'),
  protocols: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe('Requested subprotocols, as a comma-separated string or list'),
  timeoutMs: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      'Request or stream inactivity timeout in milliseconds; zero uses the runtime default',
    ),
  maxRetries: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('Maximum retries; zero disables retries'),
  stateful: z.boolean().optional().describe('Whether the target maintains conversation history'),
  transformResponse: z
    .string()
    .optional()
    .describe('JavaScript expression extracting the output from data'),
  responseParser: z.string().optional().describe('Deprecated alias for transformResponse'),
  streamResponse: z
    .string()
    .optional()
    .describe(
      'Streaming JavaScript or file:// handler returning [accumulator, complete]; takes precedence over single-message transforms',
    ),
});

// Name the shared shape so declaration emit doesn't inline the full environment
// schema for every ID variant and JSON Schema export.
type Options<Id extends z.ZodType, Config extends z.ZodType> = z.ZodObject<
  typeof ProviderOptionsInputFieldsSchema.shape & { id: Id; config: Config },
  z.core.$strict
>;
const namedId = z.enum(['websocket', 'ws', 'wss']);
const namedConfig = WebSocketProviderConfigInputSchema.extend({ url });

// Express the destination requirement structurally so JSON Schema consumers
// reject the same incomplete named targets as Zod.
export const WebSocketProviderOptionsInputSchema: z.ZodUnion<
  readonly [
    Options<typeof urlId, typeof WebSocketProviderConfigInputSchema>,
    Options<typeof namedId, typeof namedConfig>,
  ]
> = z.union([
  ProviderOptionsInputFieldsSchema.extend({
    id: urlId,
    config: WebSocketProviderConfigInputSchema,
  }),
  ProviderOptionsInputFieldsSchema.extend({
    id: namedId,
    config: namedConfig,
  }),
]);

export type WebSocketProviderConfigInput = z.input<typeof WebSocketProviderConfigInputSchema>;
export type WebSocketProviderOptionsInput = z.input<typeof WebSocketProviderOptionsInputSchema>;

const jsonSchemaOptions = { target: 'draft-07', io: 'input' } as const;
export const WebSocketProviderConfigInputJsonSchema = z.toJSONSchema(
  WebSocketProviderConfigInputSchema,
  jsonSchemaOptions,
);
export const WebSocketProviderOptionsInputJsonSchema: z.core.ZodStandardJSONSchemaPayload<
  typeof WebSocketProviderOptionsInputSchema
> = z.toJSONSchema(WebSocketProviderOptionsInputSchema, jsonSchemaOptions);

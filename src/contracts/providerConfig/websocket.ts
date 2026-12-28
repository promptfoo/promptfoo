import { z } from 'zod';
import {
  EnvironmentTemplateInputSchema,
  LinkedTargetIdInputSchema,
  ProviderOptionsInputFieldsSchema,
} from './shared.js';

// The registry dispatches on the literal ID, but the provider renders config.url
// per call. A template can supply the entire URL only in the latter position.
const urlId = z.templateLiteral([
  z.enum(['ws', 'wss']),
  '://',
  z.string().regex(/[^\s/?#][\s\S]*/),
]);
// Before a template, any literal text must be a possible prefix of ws:// or wss://.
const templatedUrl = z
  .string()
  .regex(/^\s*(?:w|wss?(?::\/?)?)?\{(?:\{[\s\S]+\}\}|%[\s\S]+%\}|#[\s\S]*#\})/);
const url = z
  .union([urlId, templatedUrl])
  .describe('WebSocket URL or template, overriding the provider ID when supplied');

// The scheduler trims digit strings and ignores values above MAX_SAFE_INTEGER.
// Express the bound as a pattern so draft-07 enforces it without coercing strings.
const limit = String(Number.MAX_SAFE_INTEGER);
const retryCounts = [`\\d{1,${limit.length - 1}}`, limit];
for (const [i, digit] of [...limit].entries()) {
  if (digit !== '0') {
    retryCounts.push(`${limit.slice(0, i)}[0-${Number(digit) - 1}]\\d{${limit.length - i - 1}}`);
  }
}
const retryDigits = z.string().regex(new RegExp(`^\\s*0*(?:${retryCounts.join('|')})\\s*$`));

export const WebSocketProviderConfigInputSchema = z.strictObject({
  type: z.literal('websocket').optional().describe('WebSocket editor discriminator'),
  linkedTargetId: LinkedTargetIdInputSchema.optional(),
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
    .union([z.number().int().nonnegative(), retryDigits, EnvironmentTemplateInputSchema])
    .optional()
    .describe(
      'Maximum retries as an integer, digit string, or environment template; zero disables retries',
    ),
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

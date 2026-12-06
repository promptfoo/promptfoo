import { z } from 'zod';
import { ProviderEnvOverridesSchema } from '../env.js';
import { InputsInputSchema } from '../shared.js';
import { McpClientConfigInputSchema } from './mcp.js';
import { ToolFileReferenceInputSchema } from './shared.js';

const JsonObject = z.record(z.string(), z.json());
const ToolInputSchema = z.object({ type: z.literal('object') }).catchall(z.json());
// The converter supplies an empty object schema for no-argument tools.
const OptionalToolInput = z.union([ToolInputSchema, z.strictObject({})]).optional();
const NamedTool = z.strictObject({ name: z.string() });
const Tool = z.union([
  z.strictObject({
    toolSpec: z.strictObject({
      name: z.string(),
      description: z.string().optional(),
      inputSchema: z.strictObject({ json: ToolInputSchema }),
      strict: z.boolean().optional(),
    }),
  }),
  z.strictObject({
    type: z.literal('function'),
    function: z.strictObject({
      name: z.string(),
      description: z.string().optional(),
      parameters: OptionalToolInput,
      strict: z.boolean().optional(),
    }),
  }),
  z.strictObject({
    name: z.string(),
    description: z.string().optional(),
    input_schema: OptionalToolInput,
    parameters: OptionalToolInput,
  }),
]);
const ToolChoice = z.union([z.enum(['auto', 'any', 'none']), z.strictObject({ tool: NamedTool })]);
const OpenAiToolChoice = z.union([
  ToolChoice,
  z.enum(['none', 'required']),
  z.strictObject({ type: z.literal('function'), function: NamedTool }),
]);

export const BedrockConverseConfigInputSchema = z.strictObject({
  accessKeyId: z.string().optional(),
  apiKey: z.string().optional(),
  profile: z.string().optional(),
  region: z.string().optional(),
  secretAccessKey: z.string().optional(),
  sessionToken: z.string().optional(),
  endpoint: z.string().optional(),
  guardrailIdentifier: z.union([z.string(), z.number()]).optional(),
  guardrailVersion: z.union([z.string(), z.number()]).optional(),
  trace: z.enum(['enabled', 'disabled', 'enabled_full']).optional(),
  showThinking: z.boolean().optional(),
  maxTokens: z.number().optional(),
  max_tokens: z.number().optional(),
  temperature: z.number().optional(),
  topP: z.number().optional(),
  top_p: z.number().optional(),
  stopSequences: z.array(z.string()).optional(),
  stop: z.array(z.string()).optional(),
  inferenceModelType: z.literal('ergo').optional(),
  reasoning_effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  thinking: z
    .union([
      z.strictObject({
        type: z.literal('enabled'),
        budget_tokens: z.number(),
        display: z.enum(['summarized', 'omitted']).optional(),
      }),
      z.strictObject({
        type: z.literal('adaptive'),
        display: z.enum(['summarized', 'omitted']).optional(),
      }),
      z.strictObject({ type: z.literal('disabled') }),
      z.strictObject({ type: z.literal('between_tools') }),
    ])
    .optional(),
  reasoningConfig: z
    .strictObject({
      type: z.enum(['enabled', 'disabled']),
      maxReasoningEffort: z.enum(['low', 'medium', 'high']).optional(),
    })
    .optional(),
  performanceConfig: z.strictObject({ latency: z.enum(['standard', 'optimized']) }).optional(),
  serviceTier: z
    .strictObject({ type: z.enum(['priority', 'default', 'flex', 'reserved']) })
    .optional(),
  tools: z
    .union([z.array(Tool), ToolFileReferenceInputSchema, z.array(ToolFileReferenceInputSchema)])
    .optional(),
  toolChoice: ToolChoice.optional(),
  tool_choice: OpenAiToolChoice.optional(),
  mcp: McpClientConfigInputSchema.optional(),
  functionToolCallbacks: z.record(z.string(), z.string()).optional(),
  additionalModelRequestFields: JsonObject.optional(),
  additionalModelResponseFieldPaths: z.array(z.string()).optional(),
});

// Ergo requires a US or global inference profile. Application profile IDs are opaque.
const ergoProfile =
  /(?:arn:[^:]+:bedrock:[^:]+:[^:]*:inference-profile\/)?(?:us|global)\.amazon\.ergo-1\.0$/;
const ergoModel =
  /(?:arn:[^:]+:bedrock:[^:]*:[^:]*:(?:foundation-model|inference-profile)\/)?(?:[^:/]+\.)?amazon\.ergo-1\.0$/;

export const BedrockConverseProviderOptionsInputSchema = z.strictObject({
  id: z
    .string()
    .regex(new RegExp(`^bedrock:converse:(?:${ergoProfile.source}|(?!${ergoModel.source}))`))
    .regex(
      /^bedrock:converse:(?!openai\.(?![^:]*gpt-oss))(?!xai\.grok-)(?!anthropic\.claude-mythos-(?:5|preview)$)(?![^.]+\.anthropic\.claude-mythos-(?:5|preview)$)(?!(?!arn:|(?:us|global)\.xai\.grok-4\.[67]$).*\.xai\.)(?!(?:[^.]+\.)?amazon\.nova(?:-sonic-v1:0|-2-sonic-v1:0|-2-5-sonic)$).+$/,
    ),
  config: BedrockConverseConfigInputSchema.optional(),
  inputs: InputsInputSchema.optional(),
  label: z.string().optional(),
  prompts: z.array(z.string()).optional(),
  transform: z.string().optional(),
  delay: z.number().optional(),
  env: ProviderEnvOverridesSchema.catchall(z.string()).optional(),
});
export type BedrockConverseConfigInput = z.input<typeof BedrockConverseConfigInputSchema>;
export type BedrockConverseProviderOptionsInput = z.input<
  typeof BedrockConverseProviderOptionsInputSchema
>;
export const BedrockConverseConfigInputJsonSchema = z.toJSONSchema(
  BedrockConverseConfigInputSchema,
  { target: 'draft-07', io: 'input', unrepresentable: 'throw' },
);
export const BedrockConverseProviderOptionsInputJsonSchema = z.toJSONSchema(
  BedrockConverseProviderOptionsInputSchema,
  { target: 'draft-07', io: 'input', unrepresentable: 'throw' },
);

import { z } from 'zod';
import { ProviderEnvOverridesSchema } from '../env.js';
import { InputsInputSchema } from '../shared.js';
import { McpClientConfigInputSchema } from './mcp.js';
import { ToolFileReferenceInputSchema } from './shared.js';

const JsonObject = z.record(z.string(), z.json());
const ResponseSchema = z.union([z.string(), JsonObject]);
const Voice = z.strictObject({
  voice: z.string().optional(),
  prebuiltVoiceConfig: z.strictObject({ voiceName: z.string().optional() }).optional(),
});
const Speech = z.strictObject({
  voiceConfig: Voice.optional(),
  languageCode: z.string().optional(),
  multiSpeakerVoiceConfig: z
    .strictObject({
      speakerVoiceConfigs: z.array(z.strictObject({ speaker: z.string(), voiceConfig: Voice })),
    })
    .optional(),
});
const ExampleContext = {
  context: z.string().optional(),
  examples: z.array(z.strictObject({ input: z.string(), output: z.string() })).optional(),
};
const Sampling = z.strictObject({
  stopSequences: z.array(z.string()).optional(),
  temperature: z.number().optional(),
  maxOutputTokens: z.number().optional(),
  topP: z.number().optional(),
  topK: z.number().optional(),
});
// Model support varies (XHIGH is available on Gemini 4 Hydrogen and Neon); the Gemini API accepts either case.
const ThinkingLevel = z.enum([
  'MINIMAL',
  'LOW',
  'MEDIUM',
  'HIGH',
  'XHIGH',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
]);
// The runtime and the Gemini API accept either spelling in either container.
const ThinkingConfig = z.strictObject({
  thinkingBudget: z.number().optional(),
  thinking_budget: z.number().optional(),
  thinkingLevel: ThinkingLevel.optional(),
  thinking_level: ThinkingLevel.optional(),
  includeThoughts: z.boolean().optional(),
  include_thoughts: z.boolean().optional(),
});
const CallingMode = z.enum([
  'MODE_UNSPECIFIED',
  'AUTO',
  'VALIDATED',
  'ANY',
  'NONE',
  'auto',
  'validated',
  'any',
  'none',
]);
const FunctionDeclaration = z.strictObject({
  name: z.string(),
  description: z.string().optional(),
  behavior: z.enum(['BLOCKING', 'NON_BLOCKING']).optional(),
  parameters: JsonObject.optional(),
  response: JsonObject.optional(),
});
const GoogleSearchRetrieval = z.strictObject({
  dynamicRetrievalConfig: z.strictObject({
    mode: z.enum(['MODE_UNSPECIFIED', 'MODE_DYNAMIC']).optional(),
    dynamicThreshold: z.number().optional(),
  }),
});
const Tool = z.strictObject({
  functionDeclarations: z.array(FunctionDeclaration).optional(),
  function_declarations: z.array(FunctionDeclaration).optional(),
  googleSearchRetrieval: GoogleSearchRetrieval.optional(),
  code_execution: JsonObject.optional(),
  google_search: JsonObject.optional(),
  google_search_retrieval: GoogleSearchRetrieval.optional(),
  codeExecution: JsonObject.optional(),
  googleSearch: JsonObject.optional(),
  googleMaps: z.strictObject({ enableWidget: z.boolean().optional() }).optional(),
  urlContext: JsonObject.optional(),
  fileSearch: z
    .strictObject({
      fileSearchStoreNames: z.array(z.string()),
      metadataFilter: z.string().optional(),
    })
    .optional(),
  computerUse: z
    .strictObject({
      environment: z.enum(['ENVIRONMENT_BROWSER', 'ENVIRONMENT_MOBILE', 'ENVIRONMENT_DESKTOP']),
      enablePromptInjectionDetection: z.boolean().optional(),
      excludedPredefinedFunctions: z.array(z.string()).optional(),
      disabledSafetyPolicies: z.array(z.string()).optional(),
    })
    .optional(),
});

const OpenAiFunctionTool = z.strictObject({
  type: z.literal('function'),
  function: z.strictObject({
    name: z.string(),
    description: z.string().optional(),
    parameters: JsonObject.optional(),
    // Accepted for shared OpenAI tool lists; Gemini function declarations have no strict flag.
    strict: z.boolean().nullable().optional(),
  }),
});

export const GeminiSharedConfigInputSchema = Sampling.extend({
  apiKey: z.string().optional(),
  apiHost: z.string().optional(),
  apiVersion: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  cost: z.number().optional(),
  inputCost: z.number().optional(),
  outputCost: z.number().optional(),
  audioCost: z.number().optional(),
  audioInputCost: z.number().optional(),
  audioOutputCost: z.number().optional(),
  imageInputCost: z.number().optional(),
  service_tier: z.enum(['standard', 'priority', 'flex']).optional(),
  passthrough: JsonObject.optional(),
  safetySettings: z
    .array(
      z.strictObject({
        category: z.string(),
        threshold: z.string().optional(),
        probability: z.string().optional(),
      }),
    )
    .optional(),
  // Runtime spreads generationConfig into the request, so untyped Gemini fields stay open JSON.
  generationConfig: Sampling.extend({
    ...ExampleContext,
    response_mime_type: z.string().optional(),
    response_schema: JsonObject.optional(),
    response_modalities: z.array(z.string()).optional(),
    responseModalities: z.array(z.string()).optional(),
    speechConfig: Speech.optional(),
    thinkingConfig: ThinkingConfig.optional(),
    thinking_config: ThinkingConfig.optional(),
  })
    // Optional so typed keys still accept an explicit undefined in TypeScript.
    .catchall(z.json().optional())
    .optional(),
  responseSchema: ResponseSchema.optional(),
  toolConfig: z
    .strictObject({
      functionCallingConfig: z
        .strictObject({
          mode: CallingMode.optional(),
          allowedFunctionNames: z.array(z.string()).optional(),
          streamFunctionCallArguments: z.boolean().optional(),
        })
        .optional(),
      retrievalConfig: z
        .strictObject({
          latLng: z.strictObject({ latitude: z.number(), longitude: z.number() }).optional(),
          languageCode: z.string().optional(),
        })
        .optional(),
      includeServerSideToolInvocations: z.boolean().optional(),
    })
    .optional(),
  tool_config: z
    .strictObject({
      function_calling_config: z
        .strictObject({
          mode: CallingMode.optional(),
          allowed_function_names: z.array(z.string()).optional(),
          stream_function_call_arguments: z.boolean().optional(),
        })
        .optional(),
      retrieval_config: z
        .strictObject({
          lat_lng: z.strictObject({ latitude: z.number(), longitude: z.number() }).optional(),
          language_code: z.string().optional(),
        })
        .optional(),
      include_server_side_tool_invocations: z.boolean().optional(),
    })
    .optional(),
  tool_choice: z
    .union([
      z.enum(['auto', 'none', 'required']),
      z.strictObject({
        type: z.literal('function'),
        function: z.strictObject({ name: z.string() }),
      }),
    ])
    .optional(),
  tools: z
    .union([
      Tool,
      z.array(Tool),
      z.array(OpenAiFunctionTool),
      ToolFileReferenceInputSchema,
      z.array(ToolFileReferenceInputSchema),
    ])
    .optional(),
  functionToolCallbacks: z.record(z.string(), z.string()).optional(),
  systemInstruction: z
    .union([
      z.string(),
      z.strictObject({ role: z.string().optional(), parts: z.array(JsonObject) }),
    ])
    .optional(),
  mcp: McpClientConfigInputSchema.optional(),
  showThinking: z.boolean().optional(),
  useAssistantRole: z.boolean().optional(),
  streaming: z.boolean().optional(),
  store: z.boolean().optional(),
  previousInteractionId: z.string().optional(),
});

export const GoogleAiStudioConfigInputSchema = GeminiSharedConfigInputSchema.extend({
  apiBaseUrl: z.string().optional(),
});
export const VertexGeminiConfigInputSchema = GeminiSharedConfigInputSchema.extend({
  ...ExampleContext,
  projectId: z.string().optional(),
  region: z.string().optional(),
  publisher: z.string().optional(),
  credentials: z.string().optional(),
  expressMode: z.boolean().optional(),
  strictMutualExclusivity: z.boolean().optional(),
  keyFilename: z.string().optional(),
  scopes: z.union([z.string(), z.array(z.string())]).optional(),
  googleAuthOptions: JsonObject.optional(),
  modelArmor: z
    .strictObject({
      promptTemplate: z.string().optional(),
      responseTemplate: z.string().optional(),
    })
    .optional(),
});

const Model =
  'gemini-(?!(?:omni-flash-preview|omni-1\\.2-flash|decision-1|robotics-er-2-preview|3\\.5-live-translate-preview|3\\.5-transcribe-live)$)(?!robotics-er-2-streaming-)(?![^:]*-image)(?!nano-banana-(?:2\\.1|3)$)[^:]+';
const Options = z.strictObject({
  inputs: InputsInputSchema.optional(),
  label: z.string().optional(),
  prompts: z.array(z.string()).optional(),
  transform: z.string().optional(),
  delay: z.number().optional(),
  env: ProviderEnvOverridesSchema.catchall(z.string()).optional(),
});
// Live models use a separate WebSocket setup instead of GenerateContent options.
const GenerateContentModel = `(?!gemini-(?:transcribe-live-1|4-live(?:-translate)?)$)${Model}`;
export const GoogleAiStudioProviderOptionsInputSchema = Options.extend({
  // These IDs route to Interactions here but stay on GenerateContent for Vertex.
  id: z
    .string()
    .regex(
      new RegExp(
        `^(?:google|palm):(?:chat:)?(?!gemini-(?:omni-1\\.1-flash|3\\.5-transcribe|transcribe-1)$)${GenerateContentModel}$`,
      ),
    ),
  config: GoogleAiStudioConfigInputSchema.optional(),
});
export const VertexGeminiProviderOptionsInputSchema = Options.extend({
  // Vertex routes the Omni 1.1 preview to Interactions; AI Studio keeps it on GenerateContent.
  id: z
    .string()
    .regex(
      new RegExp(
        `^vertex:(?:chat:)?(?!gemini-omni-1\\.1-flash-preview$)(?:${GenerateContentModel}|gemini-robotics-er-2-preview)$`,
      ),
    ),
  config: VertexGeminiConfigInputSchema.optional(),
});
export const GeminiProviderOptionsInputSchema = z.union([
  GoogleAiStudioProviderOptionsInputSchema,
  VertexGeminiProviderOptionsInputSchema,
]);
export type GoogleAiStudioConfigInput = z.input<typeof GoogleAiStudioConfigInputSchema>;
export type VertexGeminiConfigInput = z.input<typeof VertexGeminiConfigInputSchema>;
export type GeminiProviderOptionsInput = z.input<typeof GeminiProviderOptionsInputSchema>;
export const GoogleAiStudioConfigInputJsonSchema = z.toJSONSchema(GoogleAiStudioConfigInputSchema, {
  target: 'draft-07',
  io: 'input',
  unrepresentable: 'throw',
});
export const VertexGeminiConfigInputJsonSchema = z.toJSONSchema(VertexGeminiConfigInputSchema, {
  target: 'draft-07',
  io: 'input',
  unrepresentable: 'throw',
});
export const GeminiProviderOptionsInputJsonSchema = z.toJSONSchema(
  GeminiProviderOptionsInputSchema,
  { target: 'draft-07', io: 'input', unrepresentable: 'throw' },
);

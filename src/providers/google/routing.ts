import { z } from 'zod';
import { GEMINI_4_MODELS } from './modelCatalog';

import type { GoogleProviderConfig } from './types';

/** Text models enabled for per-request API selection on both Google services. */
export const PREFER_INTERACTIONS_MODELS = new Set([
  ...GEMINI_4_MODELS.map(({ id }) => id),
  'gemini-3.8-flash',
]);

// Text models supported by both services. Keep platform-specific IDs separate.
// https://aistudio.google.com/docs/interactions-overview#supported-models-agents
// https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/capabilities/interactions
const SHARED_INTERACTIONS_MODELS = [
  ...PREFER_INTERACTIONS_MODELS,
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-pro-preview',
  'gemini-3.1-flash-lite',
];
export const AI_STUDIO_INTERACTIONS_TEXT_MODELS = new Set([
  ...SHARED_INTERACTIONS_MODELS,
  'gemini-3-flash-preview',
]);
export const VERTEX_INTERACTIONS_MODELS = new Set([
  ...SHARED_INTERACTIONS_MODELS,
  'gemini-4-carbon-cyber-permissive',
  'gemini-4-neon-cyber-permissive',
  'gemini-3.7-flash',
  'gemini-3.5-flash',
  'gemini-omni-1.2-flash',
  'gemini-omni-flash-preview',
  'gemini-omni-1.1-flash-preview',
]);

// The rendered GenerateContent body contains optional keys set to undefined.
// Reject other fields unless they can be represented losslessly in Interactions.
const fields = <T extends z.ZodRawShape>(shape: T) => z.object(shape).catchall(z.undefined());
const optionalValue = z.unknown().optional();
const textPart = fields({ text: z.string() });
const mimeType = z.string().regex(/^(image\/|audio\/|video\/|application\/pdf$)/);
const part = z.union([
  textPart,
  fields({ inlineData: fields({ mimeType, data: z.string() }) }),
  fields({ inline_data: fields({ mime_type: mimeType, data: z.string() }) }),
]);
const turn = fields({ role: z.enum(['user', 'model']), parts: z.array(part).nonempty() });
const instruction = fields({ role: optionalValue, parts: z.array(textPart) }).optional();
const thinking = fields({ thinkingLevel: optionalValue, thinking_level: optionalValue }).optional();
const compatibleTextRequest = fields({
  contents: z.array(turn).nonempty(),
  systemInstruction: instruction,
  system_instruction: instruction,
  generationConfig: fields({
    maxOutputTokens: optionalValue,
    max_output_tokens: optionalValue,
    thinkingConfig: thinking,
    thinking_config: thinking,
    stopSequences: optionalValue,
    stop_sequences: optionalValue,
    seed: optionalValue,
  }),
});

type Assertion = { type: string; assert?: Assertion[] };

function needsSafetyRatings(assertion: Assertion): boolean {
  return (
    assertion.type === 'guardrails' ||
    assertion.type === 'not-guardrails' ||
    (assertion.type === 'assert-set' && !!assertion.assert?.some(needsSafetyRatings))
  );
}

export function canUseTextInteractions(
  body: Record<string, unknown>,
  config: GoogleProviderConfig,
  assertions?: Assertion[],
) {
  // These settings affect the transport or response handling outside the rendered body.
  return (
    !config.streaming &&
    !config.apiVersion &&
    !config.service_tier &&
    !config.modelArmor &&
    !config.mcp?.enabled &&
    !config.functionToolCallbacks &&
    !Object.keys(config.headers ?? {}).length &&
    !Object.keys(config.passthrough ?? {}).length &&
    !assertions?.some(needsSafetyRatings) &&
    compatibleTextRequest.safeParse(body).success
  );
}

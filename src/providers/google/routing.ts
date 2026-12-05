/** Text models enabled for per-request API selection on both Google services. */
export const PREFER_INTERACTIONS_MODELS = new Set([
  'gemini-4-argon',
  'gemini-4-hydrogen',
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
  'gemini-3.7-flash',
  'gemini-3.5-flash',
  'gemini-omni-flash-preview',
  'gemini-omni-1.1-flash-preview',
]);

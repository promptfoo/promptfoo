import { GEMINI_4_LIVE_TRANSLATE_MODEL } from './liveModels';
import { isGeminiTranscribe1 } from './transcription';
import { isVertexLlama4Model } from './vertexLlama';

export const GEMINI_FLASH_MODELS = [
  { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
  { id: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash' },
  { id: 'gemini-3.6-flash', name: 'Gemini 3.6 Flash' },
  { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite' },
] as const;

export const GEMINI_4_MODELS = [
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
  { id: 'gemini-helium', name: 'Gemini Helium' },
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
  { id: 'gemini-4-argon', name: 'Gemini 4 Argon' },
] as const;

// Gemini 4 models that accept the XHIGH thinking level. The others cap at HIGH.
export const GEMINI_4_XHIGH_MODELS = [
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-helium',
] as const;

// Setup options shared by the CLI and web UI. All default to the global Vertex endpoint.
const GEMINI_TARGET_MODELS = [...GEMINI_4_MODELS, ...GEMINI_FLASH_MODELS] as const;

export function getGeminiTargetModels(provider: string) {
  // AI Studio redirects Argon to Carbon. Vertex serves both independently.
  return GEMINI_TARGET_MODELS.filter(({ id }) => provider === 'vertex' || id !== 'gemini-4-argon');
}

export const GEMINI_DECISION_MODELS = new Set(['gemini-decision-1', 'gemini-decision-2']);

// These Vertex Gemini IDs use the global endpoint by default. Their model pages list either
// global-only availability or global as the broadly available endpoint:
// https://docs.cloud.google.com/vertex-ai/generative-ai/docs/learn/locations#generative_ai_models
const VERTEX_GLOBAL_DEFAULT_MODELS = new Set([
  ...GEMINI_4_MODELS.map(({ id }) => id),
  ...GEMINI_FLASH_MODELS.map(({ id }) => id),
  'gemini-4-carbon-cyber-permissive',
  'gemini-4-neon-cyber-permissive',
  'gemini-robotics-er-2-preview',
  GEMINI_4_LIVE_TRANSLATE_MODEL,
  'gemini-4-argon-cyber-permissive',
  'gemini-3.5-transcribe',
  'gemini-3.5-transcribe-live',
  'gemini-3.8-flash-tts',
  'gemini-3.8-flash-lite-tts',
  'gemini-3.8-flash-cyber',
  'gemini-3.5-flash',
  'gemini-flash-latest',
  'gemini-3.1-pro-preview',
  'gemini-3.1-pro-preview-customtools',
  'gemini-3.1-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3-flash-preview',
]);

export function getVertexModelDefaultRegion(modelName: string): string | undefined {
  if (isGeminiTranscribe1(modelName)) {
    return 'us';
  }
  if (VERTEX_GLOBAL_DEFAULT_MODELS.has(modelName)) {
    return 'global';
  }
  if (isVertexLlama4Model(modelName)) {
    return 'us-east5';
  }
  return undefined;
}

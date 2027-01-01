const CURRENT_FLASH_MODELS = [
  { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
  { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite' },
] as const;

// Keep legacy IDs for request controls, Vertex routing and saved configurations.
export const LEGACY_GEMINI_FLASH_MODELS = [
  { id: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash' },
  { id: 'gemini-3.6-flash', name: 'Gemini 3.6 Flash' },
] as const;

export const GEMINI_FLASH_MODELS = [...CURRENT_FLASH_MODELS, ...LEGACY_GEMINI_FLASH_MODELS];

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
const GEMINI_TARGET_MODELS = [...GEMINI_4_MODELS, ...CURRENT_FLASH_MODELS] as const;

export function getGeminiTargetModels(provider: string) {
  // AI Studio redirects Argon to Carbon. Vertex serves both independently.
  return GEMINI_TARGET_MODELS.filter(({ id }) => provider === 'vertex' || id !== 'gemini-4-argon');
}

export const VERTEX_DECISION_MODEL = 'gemini-decision-2';
export const GEMINI_DECISION_MODELS = new Set(['gemini-decision-1', VERTEX_DECISION_MODEL]);
export const DECISIONS_ROUTE_ERROR = `For Decisions use google:decisions:${VERTEX_DECISION_MODEL} or vertex:decisions:${VERTEX_DECISION_MODEL}.`;

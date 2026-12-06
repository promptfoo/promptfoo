import { isGpt6Model } from './gpt6';

// These groups occupy their original positions in the Responses catalog. Unlike
// the shared Chat/Responses models, their implicit provider IDs select Responses.
export const OPENAI_RESPONSES_DEFAULT_MODEL_GROUPS = {
  gpt5Pro: ['gpt-5-pro', 'gpt-5-pro-2025-10-06'],
  gpt52Pro: ['gpt-5.2-pro', 'gpt-5.2-pro-2025-12-11'],
  gpt53Codex: ['gpt-5.3-codex'],
  gpt55Pro: ['gpt-5.5-pro', 'gpt-5.5-pro-2026-04-23'],
  gpt54Pro: ['gpt-5.4-pro', 'gpt-5.4-pro-2026-03-05'],
  o1Pro: ['o1-pro', 'o1-pro-2025-03-19'],
  o3Pro: ['o3-pro', 'o3-pro-2025-06-10'],
  gpt5CodexMini: ['gpt-5-codex-mini'],
} as const;

const OPENAI_RESPONSES_DEFAULT_MODELS = new Set<string>(
  Object.values(OPENAI_RESPONSES_DEFAULT_MODEL_GROUPS).flat(),
);

export function isOpenAiResponsesOnlyModel(modelName: string): boolean {
  return OPENAI_RESPONSES_DEFAULT_MODELS.has(modelName);
}

export function shouldDefaultToOpenAiResponses(modelName: string): boolean {
  // Some compatible gateways spell the legacy GPT-3.5 family as GPT-35.
  if (/^gpt-35(?:-|$)/.test(modelName)) {
    return false;
  }
  const version = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/.exec(modelName);
  if (!version) {
    return false;
  }
  const major = Number(version[1]);
  const minor = Number(version[2] ?? 0);
  return major > 5 || (major === 5 && minor >= 6);
}

export function isOpenAiGpt5Model(modelName: string): boolean {
  const model = modelName.replace(/(^|\/)ft:/, '$1');
  return model.startsWith('gpt-5') || model.includes('/gpt-5');
}

export function isOpenAiReasoningModel(modelName: string, isGpt5 = isOpenAiGpt5Model): boolean {
  const model = modelName.replace(/(^|\/)ft:/, '$1');
  return (
    model.startsWith('o1') ||
    model.startsWith('o3') ||
    model.startsWith('o4') ||
    model.includes('/o1') ||
    model.includes('/o3') ||
    model.includes('/o4') ||
    /(^|\/)gpt-daybreak-(?:blue|red)-latest$/.test(model) ||
    model === 'gpt-rosalind-research' ||
    isGpt5(model) ||
    isGpt6Model(model)
  );
}

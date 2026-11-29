import { isGpt6Model } from './gpt6';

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

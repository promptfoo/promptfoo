import { XAI_CHAT_MODELS } from './chat';

// Use canonical catalog entries and their existing aliases. Retired model
// families that redirect to another model have their own Chat request contract.
const responsesModels = new Set([
  'grok-4.7',
  'grok-4.6',
  'grok-4.5',
  'grok-4.3',
  'grok-4.20-0309-reasoning',
  'grok-4.20-0309-non-reasoning',
  'grok-4.20-multi-agent-0309',
  'grok-build-0.1',
]);

export function supportsXAIResponsesModel(modelName: string): boolean {
  return XAI_CHAT_MODELS.some(
    (model) =>
      responsesModels.has(model.id) &&
      (model.id === modelName || model.aliases?.includes(modelName)),
  );
}

export function isNativeXAIEndpoint(apiBaseUrl: string): boolean {
  try {
    const url = new URL(apiBaseUrl);
    return (
      url.protocol === 'https:' &&
      /^(?:[\w-]+\.)?api\.x\.ai$/.test(url.host) &&
      /^\/v1\/?$/.test(url.pathname) &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

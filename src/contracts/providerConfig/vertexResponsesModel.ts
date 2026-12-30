// https://developers.openai.com/api/docs/guides/google-cloud
export const VERTEX_RESPONSES_SHORTHAND_IDS = [
  'vertex:gpt-6.3-astra',
  'vertex:gpt-6.2-astra',
  'vertex:gpt-6.2-sol',
  'vertex:gpt-6.1-sol',
  'vertex:gpt-6.1-terra',
  'vertex:gpt-6-luna',
  'vertex:gpt-6-astra',
] as const;

/** Returns the selected model, an empty string for an incomplete route, or undefined for other providers. */
export function getVertexResponsesModel(id = '', configuredModel = '') {
  if (id === 'vertex:responses') {
    return configuredModel;
  }
  if (id.startsWith('vertex:responses:')) {
    return id.slice('vertex:responses:'.length);
  }
  if (VERTEX_RESPONSES_SHORTHAND_IDS.some((shorthand) => id === shorthand)) {
    return id.slice('vertex:'.length);
  }
  return undefined;
}

// The ID, capability checks and outgoing request must all refer to the same model.
export function vertexResponsesModelError(model: unknown, config?: object): string | null {
  if (typeof model !== 'string' || !model || /\s/.test(model)) {
    return 'Missing model name or invalid whitespace. Use vertex:responses with config.model or vertex:responses:<model>.';
  }
  if (config && 'model' in config && config.model !== undefined && config.model !== model) {
    return 'Vertex Responses config.model must match the provider model.';
  }
  const raw = config && 'passthrough' in config ? config.passthrough : undefined;
  if (raw && typeof raw === 'object' && 'model' in raw && raw.model !== model) {
    return 'Vertex Responses passthrough.model must match the provider model.';
  }
  return null;
}

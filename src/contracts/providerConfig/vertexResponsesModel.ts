export function vertexResponsesId(model: string): string {
  return `vertex:responses:${model}`;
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

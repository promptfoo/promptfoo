export const OPENAI_SHORTHAND_TOKEN_LIMIT_FIELDS = [
  'max_output_tokens',
  'max_completion_tokens',
  'max_tokens',
] as const;

/** Resolve aliases within each scope before applying the per-prompt override. */
export function resolveShorthandOutputLimit(provider?: object, prompt?: object, fallback?: number) {
  let passthroughReplaced = false;
  for (const config of [prompt, provider]) {
    if (!config) {
      continue;
    }
    const fields = config as Record<string, unknown>;
    const passthrough = passthroughReplaced
      ? undefined
      : (fields.passthrough as Record<string, unknown> | undefined);
    passthroughReplaced = Object.prototype.hasOwnProperty.call(fields, 'passthrough');
    for (const key of OPENAI_SHORTHAND_TOKEN_LIMIT_FIELDS) {
      const value = passthrough?.[key] === undefined ? fields[key] : passthrough[key];
      if (value !== undefined) {
        return value;
      }
    }
  }
  return fallback;
}

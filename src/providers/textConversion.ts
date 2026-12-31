// The marker follows prompt overrides through a config spread without
// becoming a serializable option or changing the provider's own defaults.
// A provider can be loaded separately from the code that built its prompt.
const assertionConversion = Symbol.for('promptfoo.assertionConversion');

export function conversionPromptConfig(config: Record<string, unknown>) {
  return { ...config, [assertionConversion]: true };
}

export function isAssertionConversion(config?: object): boolean {
  return typeof config === 'object' && config !== null && assertionConversion in config;
}

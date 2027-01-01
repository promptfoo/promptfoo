// Promptfoo consumes these test options before calling a provider.
const FRAMEWORK_PROMPT_OPTION_KEYS = new Set([
  'prefix',
  'suffix',
  'postprocess',
  'transform',
  'transformVars',
  'storeOutputAs',
  'rubricPrompt',
  'provider',
  'factuality',
  'disableVarExpansion',
  'disableConversationVar',
  'disableDefaultAsserts',
  'runSerially',
  'repeat',
  'redteamGraderExamples',
]);

export function getProviderPromptOptions(config?: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(config ?? {}).filter(([key]) => !FRAMEWORK_PROMPT_OPTION_KEYS.has(key)),
  );
}

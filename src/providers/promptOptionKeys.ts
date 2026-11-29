// Promptfoo consumes these test options before calling a provider.
export const FRAMEWORK_PROMPT_OPTION_KEYS = new Set([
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

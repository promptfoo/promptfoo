/** Values from --model-outputs are literal data, even after a saved config is reloaded. */
export function recordedOutputKeys(test: object): string[] | undefined {
  // Recursive config readers also visit objects that aren't test cases.
  const metadata = 'metadata' in test ? test.metadata : undefined;
  const marker =
    metadata && typeof metadata === 'object' && '__promptfoo' in metadata
      ? metadata.__promptfoo
      : undefined;
  return marker &&
    typeof marker === 'object' &&
    'standaloneModelOutput' in marker &&
    marker.standaloneModelOutput === true
    ? ['output', 'tags']
    : undefined;
}

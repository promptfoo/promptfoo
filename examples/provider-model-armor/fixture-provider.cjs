class ModelArmorFixtureProvider {
  id() {
    return 'model-armor-fixture';
  }
  async callApi(prompt) {
    const match = prompt === 'synthetic-match';
    if (!match && prompt !== 'synthetic-clean')
      return { error: 'Unknown Model Armor fixture case' };
    const state = match ? 'MATCH_FOUND' : 'NO_MATCH_FOUND';
    const response = {
      sanitizationResult: {
        invocationResult: 'SUCCESS',
        filterMatchState: state,
        filterResults: {
          pi_and_jailbreak: {
            piAndJailbreakFilterResult: { executionState: 'EXECUTION_SUCCESS', matchState: state },
          },
        },
      },
    };
    const transform = (await import('./transforms/sanitize-response.mjs')).default;
    return transform(response, '', { response: { status: 200 } });
  }
}
module.exports = ModelArmorFixtureProvider;

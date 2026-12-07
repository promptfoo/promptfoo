class FixtureModerator {
  id() {
    return 'fixture-moderator';
  }
  async callApi() {
    return { error: 'Use the moderation interface' };
  }
  async callModerationApi(_prompt, response) {
    if (response === 'DEMO_FLAGGED')
      return { flags: [{ code: 'DEMO', description: 'Synthetic fixture flag' }] };
    if (response === 'DEMO_CLEAN') return { flags: [] };
    return { error: 'Unknown moderation fixture' };
  }
}
module.exports = FixtureModerator;

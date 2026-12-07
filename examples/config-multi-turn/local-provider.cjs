class ScriptedConversationProvider {
  id() {
    return 'scripted-conversation';
  }
  async callApi() {
    return { output: 'Scripted reply' };
  }
}
module.exports = ScriptedConversationProvider;

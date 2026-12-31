module.exports = class CustomApiProvider {
  id() {
    return 'local-error-example';
  }

  async callApi(prompt) {
    if (prompt.includes('!ERROR!')) {
      throw new Error('Simulated provider error');
    }
    return { output: 'Scripted local response' };
  }
};

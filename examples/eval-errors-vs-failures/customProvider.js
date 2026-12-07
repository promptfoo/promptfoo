class CustomApiProvider {
  constructor(options = {}) {
    this.providerId = options.id || 'local-error-example';
  }

  id() {
    return this.providerId;
  }

  async callApi(prompt) {
    if (prompt.includes('!ERROR!')) {
      throw new Error('Simulated provider error');
    }
    return { output: 'Scripted local response' };
  }
}

module.exports = CustomApiProvider;

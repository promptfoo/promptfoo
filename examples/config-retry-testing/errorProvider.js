module.exports = class ErrorProneProvider {
  id() {
    return 'error-prone-provider';
  }

  async callApi(prompt) {
    if (Math.random() < 0.5) {
      throw new Error('Simulated request error');
    }
    return { output: prompt };
  }
};

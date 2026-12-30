module.exports = class ErrorProneProvider {
  id() {
    return 'error-prone-provider';
  }

  async callApi(prompt) {
    if (prompt === 'Remote lookup' && process.env.DEMO_SERVICE_ONLINE !== '1') {
      throw new Error('Simulated service outage');
    }
    return { output: prompt };
  }
};

// A deterministic provider fixture. The candidate gets the answer right
// but assigns less probability to the same token on one invoice.
module.exports = class FixtureProvider {
  id() {
    return 'invoice-fixture';
  }
  async callApi(prompt) {
    const yen = prompt.includes('Tokyo');
    const weaker = !yen && process.env.INVOICE_REVISION === 'candidate';
    return { output: yen ? 'JPY' : 'USD', logProbs: [weaker ? -0.7 : -0.05] };
  }
};

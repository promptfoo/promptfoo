// Both plans replay the same recorded decision and full report usage.
module.exports = class Replay {
  constructor({ config, label }) {
    this.label = label;
    this.inputRate = config.inputRate;
    this.outputRate = config.outputRate;
    if (![this.inputRate, this.outputRate].every((n) => Number.isFinite(n) && n >= 0)) {
      throw new Error('Set both rates in USD per million tokens');
    }
  }

  id() {
    return this.label;
  }

  async callApi(_prompt, { vars }) {
    const { inputTokens, outputTokens, observed } = vars;
    if (![inputTokens, outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0)) {
      throw new Error('Each replay needs non-negative integer input and output token counts');
    }

    return {
      output: observed,
      cost: (inputTokens * this.inputRate + outputTokens * this.outputRate) / 1_000_000,
      tokenUsage: {
        prompt: inputTokens,
        completion: outputTokens,
        total: inputTokens + outputTokens,
      },
    };
  }
};

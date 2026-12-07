class CustomEmbeddingProvider {
  constructor(options = {}) {
    this.providerId = options.id || 'local-character-counts';
  }

  id() {
    return this.providerId;
  }

  async callEmbeddingApi(text) {
    const counts = Array(26).fill(0);
    for (const letter of String(text).toLowerCase()) {
      const index = letter.charCodeAt(0) - 97;
      if (index >= 0 && index < counts.length) counts[index] += 1;
    }
    return { embedding: counts };
  }
}

module.exports = CustomEmbeddingProvider;

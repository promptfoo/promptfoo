// Both services bill separately. Do not follow redirects or automatically replay requests.
async function post(url, key, body, signal) {
  signal?.throwIfAborted();
  const res = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.json();
}

module.exports = class GptImageToQuiverPipeline {
  constructor(options = {}) {
    this.providerId = options.id || 'pipeline:gpt-image->quiverai-vectorize';
    this.config = options.config || {};
  }

  id() {
    return this.providerId;
  }

  async callApi(prompt, _context, { abortSignal } = {}) {
    const { OPENAI_API_KEY, QUIVERAI_API_KEY, OPENAI_API_BASE_URL, QUIVERAI_API_BASE_URL } =
      process.env;
    if (!OPENAI_API_KEY || !QUIVERAI_API_KEY) {
      return { error: 'Set both OPENAI_API_KEY and QUIVERAI_API_KEY before running the pipeline.' };
    }
    const {
      imageModel = 'gpt-image-2.6-flare',
      vectorizeModel = 'arrow-2.5',
      imageInstructions,
    } = this.config;
    if (typeof vectorizeModel !== 'string' || !/^\S+$/.test(vectorizeModel)) {
      return { error: 'Use a valid vectorizeModel ID.' };
    }
    if (/^arrow-(?:preview$|1(?:[.-]|$)|2(?:-telos)?$)/.test(vectorizeModel)) {
      return { error: 'This model is retired or retiring. Choose a supported vectorizeModel.' };
    }

    let step = 'OpenAI image';
    try {
      const raster = await post(
        `${OPENAI_API_BASE_URL || 'https://api.openai.com/v1'}/images/generations`,
        OPENAI_API_KEY,
        {
          model: imageModel,
          prompt: imageInstructions ? `${prompt}\n\n${imageInstructions}` : prompt,
          size: this.config.imageSize || '1024x1024',
          quality: this.config.imageQuality || 'high',
          background: this.config.imageBackground || 'auto',
          n: 1,
        },
        abortSignal,
      );
      const base64 = raster?.data?.[0]?.b64_json;
      if (typeof base64 !== 'string' || !base64) {
        throw new Error('Missing b64_json');
      }
      step = 'QuiverAI vectorize';
      const vector = await post(
        `${QUIVERAI_API_BASE_URL || 'https://api.quiver.ai/v1'}/svgs/vectorizations`,
        QUIVERAI_API_KEY,
        {
          model: vectorizeModel,
          image: { base64 },
          stream: false,
          auto_crop: this.config.autoCrop,
          target_size: this.config.targetSize,
        },
        abortSignal,
      );
      const output = vector?.data?.[0]?.svg;
      if (typeof output !== 'string' || !output) {
        throw new Error('Missing SVG');
      }
      return {
        output,
        metadata: {
          rasterModel: imageModel,
          rasterB64Length: base64.length,
          svgModel: vectorizeModel,
          vectorizeUsage: vector.usage,
          responseId: vector.id,
        },
      };
    } catch (err) {
      abortSignal?.throwIfAborted();
      return {
        metadata: { rateLimitRetryable: false },
        error: `${step} step failed: ${err.message}`,
      };
    }
  }
};

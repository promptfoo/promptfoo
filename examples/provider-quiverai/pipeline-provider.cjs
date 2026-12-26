// Generate a raster with OpenAI and vectorize it with QuiverAI.
// Both services bill separately. See promptfooconfig.pipeline.yaml for options.
const QUIVERAI_BASE_URL = process.env.QUIVERAI_API_BASE_URL || 'https://api.quiver.ai/v1';
const OPENAI_BASE_URL = process.env.OPENAI_API_BASE_URL || 'https://api.openai.com/v1';

async function post(url, key, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

class GptImageToQuiverPipeline {
  constructor(options = {}) {
    this.providerId = options.id || 'pipeline:gpt-image->quiverai-vectorize';
    this.config = options.config || {};
    this.imageModel = this.config.imageModel || 'gpt-image-2.6-flare';
    this.vectorizeModel = this.config.vectorizeModel || 'arrow-2.5';
    this.openaiKey = process.env.OPENAI_API_KEY;
    this.quiverKey = process.env.QUIVERAI_API_KEY;
  }

  id() {
    return this.providerId;
  }

  async callApi(prompt) {
    if (!this.openaiKey) {
      return { error: 'OPENAI_API_KEY is not set; required for the raster step.' };
    }
    if (!this.quiverKey) {
      return { error: 'QUIVERAI_API_KEY is not set; required for the vectorize step.' };
    }

    if (/^arrow-(?:preview$|1(?:[.-]|$))/.test(this.vectorizeModel)) {
      return { error: 'Arrow 1.x retired. Choose a supported vectorizeModel.' };
    }

    const fullPrompt = this.config.imageInstructions
      ? `${prompt}\n\n${this.config.imageInstructions}`
      : prompt;

    let rasterB64;
    try {
      rasterB64 = await this.generateRaster(fullPrompt);
    } catch (err) {
      return {
        error: `OpenAI image step failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    let vectorized;
    try {
      vectorized = await this.vectorize(rasterB64);
    } catch (err) {
      return {
        // Replaying the pipeline would generate and bill a second raster.
        metadata: { rateLimitRetryable: false },
        error: `QuiverAI vectorize step failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    return {
      output: vectorized.svg,
      raw: { rasterB64, svg: vectorized.svg },
      metadata: {
        rasterModel: this.imageModel,
        rasterB64Length: rasterB64.length,
        svgModel: this.vectorizeModel,
        vectorizeUsage: vectorized.usage,
        responseId: vectorized.responseId,
      },
    };
  }

  async generateRaster(prompt) {
    const body = {
      model: this.imageModel,
      prompt,
      size: this.config.imageSize || '1024x1024',
      quality: this.config.imageQuality || 'high',
      background: this.config.imageBackground || 'auto',
      n: 1,
    };
    const json = await post(`${OPENAI_BASE_URL}/images/generations`, this.openaiKey, body);
    const b64 = json?.data?.[0]?.b64_json;
    if (!b64) {
      throw new Error('OpenAI response missing b64_json');
    }
    return b64;
  }

  async vectorize(rasterB64) {
    const body = {
      model: this.vectorizeModel,
      image: { base64: rasterB64 },
      stream: false,
      ...(this.config.autoCrop !== undefined && { auto_crop: this.config.autoCrop }),
      ...(this.config.targetSize && { target_size: this.config.targetSize }),
    };
    const json = await post(`${QUIVERAI_BASE_URL}/svgs/vectorizations`, this.quiverKey, body);
    const svg = json?.data?.[0]?.svg;
    if (!svg) {
      throw new Error('QuiverAI response missing data[0].svg');
    }
    return { svg, usage: json.usage, responseId: json.id };
  }
}

module.exports = GptImageToQuiverPipeline;

const fs = require('node:fs');
const path = require('node:path');

function formatImagePrompt({ provider }) {
  const id = provider.id;
  const data = fs
    .readFileSync(path.join(__dirname, 'assets', 'synthetic-red.png'))
    .toString('base64');
  const question = 'What single color fills this image? Answer with exactly one lowercase word.';
  if (id.startsWith('anthropic:') || id.startsWith('bedrock:')) {
    return JSON.stringify([
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
          { type: 'text', text: question },
        ],
      },
    ]);
  }
  if (id.startsWith('openai:')) {
    return JSON.stringify([
      {
        role: 'user',
        content: [
          { type: 'input_image', image_url: `data:image/png;base64,${data}` },
          { type: 'input_text', text: question },
        ],
      },
    ]);
  }
  if (id.startsWith('google:')) {
    return JSON.stringify([
      {
        role: 'user',
        parts: [{ inlineData: { mimeType: 'image/png', data } }, { text: question }],
      },
    ]);
  }
  throw new Error('Unsupported image-comparison provider');
}
module.exports = { formatImagePrompt };

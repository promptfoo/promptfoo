const instruction = 'Describe the image in detail.';

const chatMessages = (image) => [
  { role: 'system', content: instruction },
  { role: 'user', content: [image] },
];

async function formatImagePrompt({ provider: { id }, vars: { image_url: url } }) {
  const { protocol, username, password } = new URL(url);
  if (!['http:', 'https:'].includes(protocol) || username || password) {
    throw new Error('Expected an HTTP(S) image URL without credentials');
  }
  if (id.startsWith('openai:')) {
    return chatMessages({ type: 'image_url', image_url: { url } });
  }
  const gemini = id.startsWith('google:gemini');
  if (!gemini && !/^(?:anthropic:|bedrock:(?:[\w-]+\.)?anthropic\.)/.test(id)) {
    throw new Error(`Unsupported provider: ${id}`);
  }

  // Gemini and Claude accept inline bytes, with different names for the MIME type.
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`Failed to fetch image: ${response.status}`);
  }
  const mediaType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (!mediaType?.startsWith('image/')) {
    throw new Error('Expected an image response');
  }
  const data = Buffer.from(await response.arrayBuffer()).toString('base64');
  if (gemini) {
    return [{ parts: [{ inline_data: { mime_type: mediaType, data } }, { text: instruction }] }];
  }
  const source = { type: 'base64', media_type: mediaType, data };
  return chatMessages({ type: 'image', source });
}

module.exports = { formatImagePrompt };

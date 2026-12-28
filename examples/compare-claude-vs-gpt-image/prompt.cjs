const instruction = 'Describe the image in detail.';

async function formatImagePrompt({ provider: { id }, vars: { image_url: url } }) {
  if (!['http:', 'https:'].includes(new URL(url).protocol)) {
    throw new Error('Expected an HTTP(S) image URL');
  }
  if (id.startsWith('openai:')) {
    return [
      { role: 'system', content: instruction },
      { role: 'user', content: [{ type: 'image_url', image_url: { url } }] },
    ];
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
  const mediaType = (response.headers.get('content-type') || 'image/jpeg').split(';')[0];
  const data = Buffer.from(await response.arrayBuffer()).toString('base64');
  if (gemini) {
    return [{ parts: [{ inline_data: { mime_type: mediaType, data } }, { text: instruction }] }];
  }
  const source = { type: 'base64', media_type: mediaType, data };
  return [
    { role: 'system', content: instruction },
    { role: 'user', content: [{ type: 'image', source }] },
  ];
}

module.exports = { formatImagePrompt };
